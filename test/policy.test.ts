/**
 * Policies reject rather than clamp.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, PolicyError, resolvePolicy } from '../src/policy.js';
import { run } from '../src/runner.js';

describe('resolvePolicy', () => {
  it('applies conservative defaults', () => {
    const policy = resolvePolicy();
    expect(policy).toEqual(DEFAULT_POLICY);
    expect(policy.allowedModules).toHaveLength(0);
    expect(Object.keys(policy.env)).toHaveLength(0);
  });

  it('rejects a timeout above the ceiling rather than clamping it', () => {
    // Silently giving a caller 60s when they asked for 10 minutes means they
    // discover the truth when a job mysteriously truncates, not here.
    expect(() => resolvePolicy({ timeoutMs: 600_000 })).toThrow(PolicyError);
  });

  it('rejects a non-positive timeout', () => {
    expect(() => resolvePolicy({ timeoutMs: 0 })).toThrow(PolicyError);
    expect(() => resolvePolicy({ timeoutMs: -1 })).toThrow(PolicyError);
  });

  it('rejects a memory limit too small for the runtime to start', () => {
    expect(() => resolvePolicy({ memoryMb: 4 })).toThrow(PolicyError);
  });

  it('rejects a non-integer memory limit', () => {
    expect(() => resolvePolicy({ memoryMb: 64.5 })).toThrow(PolicyError);
  });

  it('rejects a non-positive output cap', () => {
    expect(() => resolvePolicy({ maxOutputBytes: 0 })).toThrow(PolicyError);
  });

  it('rejects an empty module name', () => {
    expect(() => resolvePolicy({ allowedModules: [''] })).toThrow(PolicyError);
  });

  it('keeps overrides that are valid', () => {
    const policy = resolvePolicy({ timeoutMs: 1000, memoryMb: 64 });
    expect(policy.timeoutMs).toBe(1000);
    expect(policy.memoryMb).toBe(64);
    expect(policy.maxOutputBytes).toBe(DEFAULT_POLICY.maxOutputBytes);
  });
});

describe('run rejects host mistakes distinctly from guest failures', () => {
  it('throws PolicyError for an invalid policy', async () => {
    // The host got this wrong. It is not a sandbox outcome.
    await expect(run('1 + 1', { timeoutMs: -5 })).rejects.toThrow(PolicyError);
  });

  it('throws PolicyError for a non-string source', async () => {
    await expect(run(undefined as unknown as string)).rejects.toThrow(PolicyError);
  });
});
