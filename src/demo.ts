/**
 * A demonstration in three acts: the escape, the limits, the boundary.
 *
 * Run with `npm run demo`.
 */

import vm from 'node:vm';
import { run } from './runner.js';

const rule = '='.repeat(70);

async function main(): Promise<void> {
  console.log(rule);
  console.log('1  node:vm is not a security boundary');
  console.log(rule);

  vm.runInNewContext(`
    this.constructor.constructor('globalThis.__escaped = "guest was here"')();
  `);
  const escaped = (globalThis as Record<string, unknown>).__escaped;
  console.log(`   guest code wrote to the HOST global: ${JSON.stringify(escaped)}`);
  console.log('   three lines, no exploit chain, no CVE. This is documented behaviour.');
  console.log('   vm2 was the popular alternative; it was abandoned in 2023.');
  delete (globalThis as Record<string, unknown>).__escaped;

  console.log();
  console.log(rule);
  console.log('2  limits that only a separate process can enforce');
  console.log(rule);

  const cases: Array<[string, string, Parameters<typeof run>[1]]> = [
    ['infinite loop', 'while (true) {}', { timeoutMs: 500 }],
    [
      'loop ignoring SIGTERM',
      `process.on('SIGTERM', () => {}); while (true) {}`,
      { timeoutMs: 500 },
    ],
    [
      'printing in a loop',
      `while (true) console.log('x'.repeat(1000));`,
      { maxOutputBytes: 4096, timeoutMs: 5000 },
    ],
    ['reading a secret', `console.log(process.env.OPENAI_API_KEY);`, {}],
    ['importing the filesystem', `await import('node:fs');`, {}],
    ['process.binding escape hatch', `process.binding('fs');`, {}],
  ];

  for (const [label, source, policy] of cases) {
    const result = await run(source, policy);
    const detail =
      result.outcome === 'error'
        ? firstLine(result.stderr)
        : result.stdout.trim().slice(0, 40) || '(no output)';
    console.log(`   ${label.padEnd(30)} ${result.outcome.padEnd(14)} ${detail}`);
  }

  console.log();
  console.log(rule);
  console.log('3  what still works');
  console.log(rule);

  const ok = await run(
    `import assert from 'node:assert';
     const fib = (n) => (n < 2 ? n : fib(n - 1) + fib(n - 2));
     assert.equal(fib(10), 55);
     console.log('fib(20) =', fib(20));`,
    { allowedModules: ['node:assert'] },
  );
  console.log(`   ${ok.outcome}: ${ok.stdout.trim()}  (${ok.durationMs}ms)`);

  console.log();
  console.log('   The boundary is the process. Above it: a container, then a microVM.');
  console.log('   Being clear about which one you have is most of the security work.');
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.includes('Error')) ?? text.split('\n')[0] ?? '';
  return line.trim().slice(0, 52);
}

await main();
