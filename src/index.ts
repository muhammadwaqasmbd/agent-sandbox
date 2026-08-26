/**
 * Run model-generated code without handing it your machine.
 *
 * The one thing to take away: **`node:vm` is not a security boundary**, and
 * `vm2` was abandoned in 2023 after escapes its author judged unfixable. The
 * boundary this package gives you is a separate process you can kill, with
 * limits that boundary makes enforceable. Above that, use a container.
 *
 * `test/escape.test.ts` demonstrates the vm escape rather than asserting it.
 */

export { run, type Outcome, type RunResult } from './runner.js';
export {
  DEFAULT_POLICY,
  PolicyError,
  resolvePolicy,
  type SandboxPolicy,
} from './policy.js';
