import { describe, expect, it, vi } from 'vitest';
import { stagingOnly } from '../staging-readable-trial.mjs';

describe('the staging trial script', () => {
  it.each([
    'https://api.cleocode.dev/v1/projects',
    'http://api.staging.cleocode.dev/v1/projects',
    'https://api.staging.cleocode.dev:8443/v1/projects',
    'https://api.staging.cleocode.dev.example.com/v1/projects',
    'https://api.staging.cleocode.dev@example.com/v1/projects',
    'http://localhost:8787/v1/projects',
  ])('makes no call to %s', (url) => {
    const base = vi.fn();
    expect(() => stagingOnly(base)(url)).toThrow(/^refused/);
    expect(base).not.toHaveBeenCalled();
  });

  it('calls the staging API and follows no redirect', () => {
    const base = vi.fn();
    stagingOnly(base)('https://api.staging.cleocode.dev/v1/projects', { method: 'POST' });
    expect(base.mock.calls[0]?.[1]).toEqual({ method: 'POST', redirect: 'error' });
  });
});
