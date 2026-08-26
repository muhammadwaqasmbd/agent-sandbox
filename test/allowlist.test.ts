/**
 * The module allowlist, and the three ways a source-scanning version fails.
 */

import { describe, expect, it } from 'vitest';
import { run } from '../src/runner.js';

describe('module allowlist', () => {
  it('blocks a static import of a module not on the list', async () => {
    const result = await run(`import fs from 'node:fs'; console.log('LEAKED');`);
    expect(result.stdout).not.toContain('LEAKED');
    expect(result.stderr).toContain('not in the sandbox allowlist');
  });

  it('blocks a dynamic import', async () => {
    const result = await run(`await import('node:fs'); console.log('LEAKED');`);
    expect(result.stdout).not.toContain('LEAKED');
  });

  it('blocks a specifier built from string concatenation', async () => {
    // This is why enforcement is a resolve hook and not a regex over the
    // source. A scanner sees no 'node:fs' anywhere in this program.
    const result = await run(`await import('n' + 'ode:' + 'fs'); console.log('LEAKED');`);
    expect(result.stdout).not.toContain('LEAKED');
    expect(result.stderr).toContain('not in the sandbox allowlist');
  });

  it('allows a module that is on the list', async () => {
    const result = await run(
      `import assert from 'node:assert'; assert.ok(true); console.log('OK');`,
      { allowedModules: ['node:assert'] },
    );
    expect(result.outcome).toBe('completed');
    expect(result.stdout).toContain('OK');
  });

  it('still blocks everything else when the list is non-empty', async () => {
    const result = await run(`await import('node:child_process'); console.log('LEAKED');`, {
      allowedModules: ['node:assert'],
    });
    expect(result.stdout).not.toContain('LEAKED');
  });
});

describe('process.binding, which walks past the allowlist entirely', () => {
  it('cannot reach the filesystem binding', async () => {
    // process.binding('fs') returns the internal filesystem binding without
    // importing anything, so the module allowlist never sees it. The prologue
    // deletes it before any guest statement runs.
    const result = await run(`
      try {
        const fs = process.binding('fs');
        console.log('BINDING REACHED', typeof fs.open);
      } catch (e) {
        console.log('blocked');
      }
    `);
    expect(result.stdout).not.toContain('BINDING REACHED');
    expect(result.stdout).toContain('blocked');
  });

  it('cannot capture a reference before the prologue deletes it', async () => {
    // The prologue is prepended, so there is no guest statement that runs
    // first. This asserts that ordering rather than trusting it.
    const result = await run(`
      console.log('binding is', typeof process.binding);
      console.log('dlopen is', typeof process.dlopen);
    `);
    expect(result.stdout).toContain('binding is undefined');
    expect(result.stdout).toContain('dlopen is undefined');
  });
});

describe('environment isolation', () => {
  it('does not inherit the parent environment', async () => {
    // Inheriting it hands the child every API key this process holds.
    process.env.SANDBOX_CANARY = 'leaked';
    try {
      const result = await run(`console.log('canary:', process.env.SANDBOX_CANARY);`);
      expect(result.stdout).toContain('canary: undefined');
    } finally {
      delete process.env.SANDBOX_CANARY;
    }
  });

  it('passes through only what the policy names', async () => {
    const result = await run(`console.log('value:', process.env.ALLOWED);`, {
      env: { ALLOWED: 'yes' },
    });
    expect(result.stdout).toContain('value: yes');
  });
});
