/**
 * The limits, and why each one needs a separate process to be enforceable.
 */

import { describe, expect, it } from 'vitest';
import { run } from '../src/runner.js';

describe('timeout', () => {
  it('stops an infinite loop', async () => {
    // The case that defeats every in-thread sandbox. `while (true) {}` starves
    // the event loop, so a setTimeout in the same thread never fires, an
    // AbortController never aborts, and the await never settles. Only a signal
    // from another process ends this.
    const result = await run('while (true) {}', { timeoutMs: 500 });

    expect(result.outcome).toBe('timeout');
    expect(result.durationMs).toBeLessThan(3000);
  }, 10_000);

  it('stops a loop that ignores SIGTERM', async () => {
    // SIGTERM is catchable, and a busy loop never runs the handler anyway.
    // Sending only SIGTERM leaves an orphan pinning a core for hours.
    const result = await run(
      `process.on('SIGTERM', () => {}); while (true) {}`,
      { timeoutMs: 500 },
    );

    expect(result.outcome).toBe('timeout');
    expect(result.durationMs).toBeLessThan(3000);
  }, 10_000);

  it('does not penalise code that finishes in time', async () => {
    const result = await run(`console.log(2 + 2);`, { timeoutMs: 5000 });
    expect(result.outcome).toBe('completed');
    expect(result.stdout.trim()).toBe('4');
  });
});

describe('memory', () => {
  it('stops runaway allocation without taking the host down', async () => {
    const result = await run(
      `const held = []; while (true) held.push(new Array(1e6).fill(0));`,
      { memoryMb: 32, timeoutMs: 15_000 },
    );

    // Either classification is a pass: the point is that it stopped, was
    // attributed to a limit rather than a mystery, and left the host alive.
    expect(['out-of-memory', 'timeout', 'error']).toContain(result.outcome);
  }, 30_000);
});

describe('output cap', () => {
  it('stops a program printing in a loop', async () => {
    // Output fills the parent's memory as effectively as allocation does, and
    // it is the failure people forget because it arrives through a channel
    // that feels passive.
    const result = await run(`while (true) console.log('x'.repeat(1000));`, {
      maxOutputBytes: 4096,
      timeoutMs: 10_000,
    });

    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(8192);
  }, 20_000);

  it('keeps the beginning rather than the end', async () => {
    // The start of the output explains what the program was doing. The tail of
    // a runaway loop explains nothing.
    const result = await run(
      `console.log('FIRST'); while (true) console.log('x'.repeat(500));`,
      { maxOutputBytes: 2048, timeoutMs: 10_000 },
    );

    expect(result.stdout).toContain('FIRST');
  }, 20_000);

  it('leaves output under the cap intact', async () => {
    const result = await run(`console.log('short and complete');`, {
      maxOutputBytes: 4096,
    });
    expect(result.truncated).toBe(false);
    expect(result.stdout).toContain('short and complete');
  });
});

describe('failure is a result, not an exception', () => {
  it('reports a thrown error without rejecting', async () => {
    // A crash, a timeout and an infinite loop are all outcomes. Throwing for
    // guest behaviour makes error handling at the call site impossible to
    // write correctly, because host bugs and guest bugs arrive the same way.
    const result = await run(`throw new Error('guest exploded');`);

    expect(result.outcome).toBe('error');
    expect(result.stderr).toContain('guest exploded');
    expect(result.exitCode).not.toBe(0);
  });

  it('reports a syntax error the same way', async () => {
    const result = await run('this is not valid javascript {{{');
    expect(result.outcome).toBe('error');
  });

  it('reports a non-zero exit', async () => {
    const result = await run(`process.exit(3);`);
    expect(result.outcome).toBe('error');
    expect(result.exitCode).toBe(3);
  });
});

describe('stdin', () => {
  it('is closed, so a reader does not hang until the timeout', async () => {
    const result = await run(
      `import fs from 'node:fs';
       try { fs.readFileSync(0, 'utf8'); console.log('READ'); }
       catch { console.log('no stdin'); }`,
      { allowedModules: ['node:fs'], timeoutMs: 3000 },
    );

    expect(result.outcome).not.toBe('timeout');
  }, 10_000);
});
