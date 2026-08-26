/**
 * Running code in a process you can actually kill.
 *
 * The whole design follows from one fact: **a runaway script cannot be stopped
 * from inside its own thread.** `while (true) {}` starves the event loop, so
 * the `setTimeout` meant to interrupt it never fires, `AbortController` never
 * aborts, and the promise you are awaiting never settles. The only thing that
 * works is another process sending a signal.
 *
 * Everything else here is a consequence of that choice.
 */

import { spawn } from 'node:child_process';
import { PolicyError, resolvePolicy, type SandboxPolicy } from './policy.js';

/** Why a run ended. */
export type Outcome =
  | 'completed'
  /** Killed at the wall-clock limit. */
  | 'timeout'
  /** Exceeded the heap cap. */
  | 'out-of-memory'
  /** Produced more output than the cap allowed and was stopped. */
  | 'output-limit'
  /** Ran to completion but exited non-zero, or threw. */
  | 'error';

export interface RunResult {
  outcome: Outcome;
  stdout: string;
  stderr: string;
  /** Null when the process was killed rather than exiting on its own. */
  exitCode: number | null;
  /** Signal used to kill it, when it was killed. */
  signal: NodeJS.Signals | null;
  durationMs: number;
  /** True when output was cut short by the cap. */
  truncated: boolean;
}

/**
 * How long to wait after SIGTERM before escalating to SIGKILL.
 *
 * SIGTERM is catchable: `process.on('SIGTERM', () => {})` ignores it entirely,
 * and a busy loop never runs the handler in the first place. Sending only
 * SIGTERM and trusting it is how a "sandbox" ends up with orphaned processes
 * pinning a core for hours.
 */
const SIGKILL_GRACE_MS = 250;

/**
 * Execute JavaScript source in an isolated child process.
 *
 * The code runs with `--max-old-space-size`, an empty environment by default,
 * and no stdin. It cannot import anything outside `policy.allowedModules`,
 * because the loader shim in the child rejects everything else.
 *
 * This never throws for anything the sandboxed code does — a crash, a timeout
 * and an infinite loop are all *results*, not exceptions. Only a policy the
 * host got wrong throws, because that is the host's bug rather than the guest's
 * behaviour, and conflating the two makes error handling at the call site
 * impossible to write correctly.
 *
 * @throws {PolicyError} if the policy is invalid.
 */
export async function run(
  source: string,
  overrides: Partial<SandboxPolicy> = {},
): Promise<RunResult> {
  if (typeof source !== 'string') {
    throw new PolicyError('source must be a string');
  }
  const policy = resolvePolicy(overrides);
  const startedAt = Date.now();

  const child = spawn(
    process.execPath,
    [
      `--max-old-space-size=${policy.memoryMb}`,
      // Suppress the experimental-loader notice. It would otherwise land on
      // stderr, count against the output cap and confuse OOM classification.
      '--no-warnings',
      // Install the module allowlist before any guest code resolves.
      '--import',
      buildLoaderBootstrap(policy.allowedModules),
      '--input-type=module',
      '-e',
      buildHarness(source),
    ],
    {
      // Not `{ ...process.env, ... }`. Inheriting the parent's environment
      // hands the child every API key this process holds, turning a
      // code-execution feature into a credential-exfiltration feature.
      env: { ...policy.env },
      // No stdin. A script blocking on input would otherwise sit there until
      // the timeout, burning a slot and looking like a hang.
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  let bytes = 0;
  let truncated = false;
  let outcome: Outcome | null = null;

  const capture = (chunk: Buffer, target: 'out' | 'err') => {
    if (truncated) return;
    bytes += chunk.length;
    if (bytes > policy.maxOutputBytes) {
      // Keep the prefix: the beginning of the output is what explains what the
      // program was doing, and the tail of a runaway loop explains nothing.
      const keep = chunk.length - (bytes - policy.maxOutputBytes);
      const text = chunk.subarray(0, Math.max(0, keep)).toString('utf8');
      if (target === 'out') stdout += text;
      else stderr += text;
      truncated = true;
      outcome ??= 'output-limit';
      kill(child);
      return;
    }
    const text = chunk.toString('utf8');
    if (target === 'out') stdout += text;
    else stderr += text;
  };

  child.stdout.on('data', (c: Buffer) => capture(c, 'out'));
  child.stderr.on('data', (c: Buffer) => capture(c, 'err'));

  const timer = setTimeout(() => {
    outcome ??= 'timeout';
    kill(child);
  }, policy.timeoutMs);
  // Do not hold the parent's event loop open just to wait for this timer.
  timer.unref?.();

  const { code, signal } = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once('error', () => resolve({ code: null, signal: null }));
    child.once('close', (c, s) => resolve({ code: c, signal: s }));
  });

  clearTimeout(timer);

  return {
    outcome: outcome ?? classify(code, stderr),
    stdout,
    stderr,
    exitCode: code,
    signal,
    durationMs: Date.now() - startedAt,
    truncated,
  };
}

/**
 * Terminate a child, escalating if it does not go quietly.
 *
 * The escalation is the point. A process that ignores SIGTERM, or is too busy
 * to run its handler, is exactly the process that most needs stopping.
 */
function kill(child: ReturnType<typeof spawn>): void {
  if (child.killed || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const escalation = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, SIGKILL_GRACE_MS);
  escalation.unref?.();
}

/**
 * Distinguish an out-of-memory death from an ordinary failure.
 *
 * V8 announces heap exhaustion on stderr rather than through the exit code, so
 * without this every OOM is reported as a generic error and the operator tunes
 * the wrong limit.
 */
function classify(code: number | null, stderr: string): Outcome {
  if (
    stderr.includes('JavaScript heap out of memory') ||
    stderr.includes('Allocation failed')
  ) {
    return 'out-of-memory';
  }
  return code === 0 ? 'completed' : 'error';
}

/**
 * Build the `--import` bootstrap that installs the module allowlist.
 *
 * Enforcement lives in an ESM `resolve` hook, which is the only place it holds.
 * Scanning the source for `import` or `require` is defeated by
 * `await import('n' + 'ode:fs')`, and any number of other ways to build a
 * string — it gives the appearance of a control and none of the substance. A
 * resolve hook sees the specifier after it has been computed, so how it was
 * spelled does not matter.
 *
 * Verified against static imports, dynamic imports and string-built specifiers
 * in `test/allowlist.test.ts`.
 */
function buildLoaderBootstrap(allowedModules: readonly string[]): string {
  const loader = `
const allowed = new Set(${JSON.stringify(allowedModules)});
export async function resolve(specifier, context, next) {
  if (!allowed.has(specifier)) {
    throw new Error('module "' + specifier + '" is not in the sandbox allowlist');
  }
  return next(specifier, context);
}
`;
  const bootstrap = `
import { register } from 'node:module';
register(${JSON.stringify(toDataUrl(loader))});
`;
  return toDataUrl(bootstrap);
}

function toDataUrl(source: string): string {
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

/**
 * Prefix guest source with the prologue that closes `process.binding`.
 *
 * `process.binding('fs')` returns the internal filesystem binding and reaches
 * the disk **without importing anything**, so it walks straight past the module
 * allowlist. It is long-deprecated and still present. `dlopen` loads native
 * addons; `_linkedBinding` is the same idea by another name.
 *
 * The prologue runs before any guest statement, so guest code cannot capture a
 * reference ahead of the deletion — a test asserts exactly that ordering.
 *
 * **This is defence in depth, not the boundary.** Node's surface is large and
 * this closes the hatches that are known and cheap to close. The boundary is
 * the process, and above it the container. Anyone treating a prologue as the
 * security model has misread the table in `policy.ts`.
 */
function buildHarness(source: string): string {
  return `
delete process.binding;
delete process.dlopen;
delete process._linkedBinding;
${source}
`;
}
