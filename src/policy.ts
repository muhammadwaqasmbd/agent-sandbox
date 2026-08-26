/**
 * What a sandboxed run is allowed to do.
 *
 * ## Read this before using anything here
 *
 * **`node:vm` is not a security boundary.** Node's own documentation says so,
 * and `test/escape.test.ts` demonstrates a working escape in three lines rather
 * than asserting it. `vm2`, the package most people reached for instead, was
 * abandoned in 2023 after a series of sandbox escapes its author concluded were
 * not fixable within the design.
 *
 * So this package does not pretend to sandbox code in-process. It gives you the
 * boundary Node can actually enforce — a **separate process you can kill** —
 * with the limits that boundary makes possible, and it is explicit about where
 * that stops:
 *
 * | Layer | Stops | Available here |
 * |---|---|---|
 * | `node:vm` | Nothing. Not a boundary | demonstrated, not used |
 * | Child process + limits | Runaway CPU, memory, output, wall clock | **yes** |
 * | OS user / seccomp | Filesystem and syscall access | your deployment |
 * | Container | Most of the above, by default | your deployment |
 * | microVM (Firecracker, gVisor) | Kernel exploits | your deployment |
 *
 * If you are running genuinely untrusted code from the open internet, you want
 * at least a container and probably a microVM. This gets you a defensible
 * boundary for the common case — code your own model wrote, which is untrusted
 * in the sense that it may be *wrong* or *prompt-injected*, not in the sense
 * that a motivated attacker authored it specifically to escape.
 *
 * Being clear about which of those two you have is most of the security work.
 */

/** Limits applied to one run. All of them are enforceable; none are advisory. */
export interface SandboxPolicy {
  /**
   * Wall-clock limit in milliseconds.
   *
   * Enforced by killing the process, which is the only thing that works. A
   * `setTimeout` in the same thread as `while (true) {}` never fires — the
   * event loop is exactly what the loop is starving. This is the single most
   * common bug in home-made sandboxes and the reason a child process is not
   * optional.
   */
  timeoutMs: number;

  /**
   * Heap cap in megabytes, passed to the child as `--max-old-space-size`.
   *
   * Without it, `const a = []; while (true) a.push(new Array(1e6));` takes the
   * whole machine down, not just the run.
   */
  memoryMb: number;

  /**
   * Maximum bytes captured from stdout and stderr combined.
   *
   * A program printing in a loop fills the parent's memory just as effectively
   * as one allocating in a loop, and it is the failure people forget because it
   * arrives through a channel that feels passive.
   */
  maxOutputBytes: number;

  /**
   * Modules the code may import. Deny by default.
   *
   * An allowlist rather than a blocklist, because a blocklist has to be right
   * about every module that exists now and every one added later. The default
   * is empty: most generated snippets are pure computation, and anything
   * needing `node:fs` deserves a decision rather than a default.
   */
  allowedModules: readonly string[];

  /**
   * Environment variables passed through.
   *
   * Empty by default. Inheriting the parent's environment hands the child every
   * API key the process holds, which converts a code-execution feature into a
   * credential-exfiltration feature.
   */
  env: Readonly<Record<string, string>>;
}

/**
 * Conservative defaults: short, small, quiet and offline.
 *
 * Deliberately tight enough to be annoying. A sandbox whose defaults are
 * comfortable is one whose limits were never tested, and the first time they
 * matter is in production.
 */
export const DEFAULT_POLICY: SandboxPolicy = {
  timeoutMs: 5_000,
  memoryMb: 128,
  maxOutputBytes: 64 * 1024,
  allowedModules: [],
  env: {},
};

/** Thrown when a policy could not be satisfied — never a silent clamp. */
export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

/**
 * Validate and normalise a partial policy.
 *
 * Rejects rather than clamps. A caller asking for a 10-minute timeout on a
 * sandbox capped at 60 seconds has a wrong assumption, and silently giving them
 * 60 means they find out when a job mysteriously truncates instead of here.
 */
export function resolvePolicy(overrides: Partial<SandboxPolicy> = {}): SandboxPolicy {
  const policy = { ...DEFAULT_POLICY, ...overrides };

  if (!Number.isFinite(policy.timeoutMs) || policy.timeoutMs <= 0) {
    throw new PolicyError(`timeoutMs must be a positive number, got ${policy.timeoutMs}`);
  }
  if (policy.timeoutMs > 300_000) {
    throw new PolicyError(
      `timeoutMs of ${policy.timeoutMs} exceeds the 300000ms ceiling; ` +
        'a longer job belongs in a queue, not in a request',
    );
  }
  if (!Number.isInteger(policy.memoryMb) || policy.memoryMb < 16) {
    throw new PolicyError(`memoryMb must be an integer of at least 16, got ${policy.memoryMb}`);
  }
  if (!Number.isInteger(policy.maxOutputBytes) || policy.maxOutputBytes < 1) {
    throw new PolicyError(
      `maxOutputBytes must be a positive integer, got ${policy.maxOutputBytes}`,
    );
  }
  for (const name of policy.allowedModules) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new PolicyError('allowedModules entries must be non-empty strings');
    }
  }
  return policy;
}
