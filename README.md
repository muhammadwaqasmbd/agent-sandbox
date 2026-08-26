# agent-sandbox

Run model-generated code without handing it your machine.

```bash
npm install agent-sandbox
npm run demo
```

```ts
import { run } from 'agent-sandbox';

const result = await run(generatedCode, {
  timeoutMs: 5_000,
  memoryMb: 128,
  maxOutputBytes: 64 * 1024,
  allowedModules: ['node:assert'],
});

result.outcome;  // 'completed' | 'timeout' | 'out-of-memory' | 'output-limit' | 'error'
```

---

## Start here: `node:vm` is not a security boundary

Node's own documentation says so. It is repeated constantly and believed
rarely, so this repo **demonstrates it** rather than asserting it —
`test/escape.test.ts` is a passing test suite of working escapes:

```ts
vm.runInNewContext(`
  this.constructor.constructor('globalThis.__escaped = "guest was here"')();
`);
// the HOST global is now set
```

Three lines. No exploit chain, no CVE, no clever gadget — the guest's own object
constructor reaches the host's `Function` constructor, which evaluates in the
host realm. From there it reads `process.env`, reaches `process.binding('fs')`,
and does anything your process can do.

`vm2` was the package most people reached for instead. It was **abandoned in
2023** after a series of escapes its author concluded were not fixable within
the design.

So this package does not pretend to sandbox code in-process.

---

## What is actually enforceable

| Layer | Stops | Here? |
|---|---|---|
| `node:vm` | Nothing. Not a boundary | demonstrated, not used |
| **Child process + limits** | Runaway CPU, memory, output, wall clock, env, imports | **yes** |
| OS user / seccomp | Filesystem and syscall access | your deployment |
| Container | Most of the above, by default | your deployment |
| microVM (Firecracker, gVisor) | Kernel exploits | your deployment |

**Know which threat you have.** Code your own model wrote is untrusted in the
sense that it may be *wrong* or *prompt-injected*. Code from the open internet
is untrusted in the sense that a motivated attacker wrote it specifically to
escape. This package is a defensible boundary for the first. For the second you
want at least a container and probably a microVM.

Being clear about which one you have is most of the security work.

---

## The four limits, and why each needs a separate process

### Timeout — the one that defeats in-thread sandboxes

```js
while (true) {}
```

A `setTimeout` in the same thread never fires: the event loop is exactly what
the loop is starving. `AbortController` never aborts. The promise never settles.
**The only thing that works is another process sending a signal.**

And the signal must escalate. `SIGTERM` is catchable —
`process.on('SIGTERM', () => {})` ignores it outright, and a busy loop never
reaches the handler anyway. Sending only `SIGTERM` and trusting it is how a
"sandbox" ends up with orphans pinning a core for hours. There is a test for the
loop that ignores it; it dies in about 750 ms.

### Memory

`--max-old-space-size` on the child. Without it,
`while (true) held.push(new Array(1e6))` takes the whole machine down rather
than just the run.

### Output

A program printing in a loop fills the parent's memory as effectively as one
allocating in a loop. It is the failure people forget, because it arrives
through a channel that feels passive. The **beginning** of the output is kept,
not the end — the start explains what the program was doing, and the tail of a
runaway loop explains nothing.

### Imports — enforced at resolution, not by scanning

The allowlist is an ESM `resolve` hook. Scanning source for `import` or
`require` is defeated by:

```js
await import('n' + 'ode:' + 'fs');   // a scanner sees no 'node:fs' anywhere
```

A resolve hook sees the specifier *after* it is computed, so how it was spelled
does not matter. Tested against static imports, dynamic imports and
string-built specifiers.

**`process.binding` walks past all of it.** `process.binding('fs')` returns the
internal filesystem binding without importing anything, so the allowlist never
sees it. It is long-deprecated and still present. The harness deletes it —
along with `dlopen` and `_linkedBinding` — in a prologue that runs before any
guest statement, and a test asserts guest code cannot capture a reference first.

That is defence in depth, not the boundary. Node's surface is large; this closes
the hatches that are known and cheap to close.

---

## Two decisions worth explaining

**The environment is empty by default.** Not `{ ...process.env }`. Inheriting the
parent's environment hands the child every API key this process holds, which
turns a code-execution feature into a credential-exfiltration feature.

**Guest failure is a result, never an exception.** A crash, a timeout and an
infinite loop are all `outcome` values. `run()` only throws `PolicyError`, and
only when the *host* passed something impossible. Conflating host bugs with
guest behaviour makes error handling at the call site impossible to write
correctly — you end up catching everything and losing the distinction that
matters.

Policies **reject rather than clamp** for the same reason. Asking for a
ten-minute timeout on a sandbox capped at five throws here, instead of silently
granting five and letting you discover it when a job mysteriously truncates.

---

## What the demo prints

```
1  node:vm is not a security boundary
   guest code wrote to the HOST global: "guest was here"

2  limits that only a separate process can enforce
   infinite loop                  timeout
   loop ignoring SIGTERM          timeout
   printing in a loop             output-limit
   reading a secret               completed      undefined
   importing the filesystem       error          module "node:fs" is not in the allowlist
   process.binding escape hatch   error          TypeError: process.binding is not a function

3  what still works
   completed: fib(20) = 6765  (64ms)
```

---

## Testing

```bash
npm test
```

35 tests, zero runtime dependencies. The load-bearing ones: four working `vm`
escapes, an infinite loop stopped, a loop *ignoring SIGTERM* stopped, a
string-built import specifier blocked, `process.binding` unreachable and
uncapturable, the parent environment not inherited, and a policy error
distinguished from every guest failure.

---

## Licence

MIT. Built by [Muhammad Waqas](https://muhammadwaqas.pages.dev/) — a decade of
enterprise engineering in banking, healthcare and compliance, where "it is
sandboxed" was always a question about which layer.
