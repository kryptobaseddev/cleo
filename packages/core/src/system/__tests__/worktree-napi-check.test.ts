import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkDependency, checkWorktreeNapi, getDependencySpecs } from '../dependencies.js';

const FIX = 'pnpm --package=@napi-rs/cli@3.10.5 dlx napi build --cwd crates/worktree-napi';

describe('checkWorktreeNapi documentation (#3147 nit)', () => {
  it('has one JSDoc block, attached to the function, carrying the rationale and the @param/@returns tags', () => {
    const src = readFileSync(join(import.meta.dirname, '../dependencies.ts'), 'utf-8');
    const at = src.indexOf('export function checkWorktreeNapi(');
    expect(at).toBeGreaterThan(0);
    // Nothing but whitespace may sit between the JSDoc's end and the function.
    const before = src.slice(0, at);
    const end = before.lastIndexOf('*/');
    expect(before.slice(end + 2).trim()).toBe('');
    const start = before.lastIndexOf('/**', end);
    const doc = before.slice(start, end + 2);
    // A second block directly above would leave the first one detached from the function.
    expect(before.slice(0, start).trimEnd().endsWith('*/')).toBe(false);
    expect(doc).toContain('stays a "feature" dependency on purpose');
    expect(doc).toContain('@param status');
    expect(doc).toContain('@returns');
  });
});

describe('cleo doctor: worktree-napi (T14861)', () => {
  it('a stale addon without tryLockFile is unhealthy and names the rebuild command', () => {
    const r = checkWorktreeNapi({
      loaded: true,
      testFallback: false,
      missing: ['tryLockFile'],
      fix: FIX,
    });
    expect(r).toMatchObject({ name: 'worktree-napi', installed: true, healthy: false });
    expect(r.error).toContain('tryLockFile');
    expect(r.suggestedFix).toContain(FIX);
  });

  it('reports the macOS process identity failure even when worktree locks are available', () => {
    const result = checkWorktreeNapi({
      loaded: true,
      testFallback: false,
      missing: ['readProcessBsdInfo'],
      fix: FIX,
    });
    expect(result).toMatchObject({ installed: true, healthy: false, category: 'feature' });
    expect(result.error).toContain('readProcessBsdInfo');
    expect(result.error).toContain('process identity');
    expect(result.error).not.toContain('locks');
    expect(result.suggestedFix).toContain(FIX);
  });

  it('a current addon is healthy', () => {
    const r = checkWorktreeNapi({ loaded: true, testFallback: false, missing: [], fix: FIX });
    expect(r).toMatchObject({ installed: true, healthy: true, version: 'native' });
    expect(r.error).toBeUndefined();
  });

  it('an addon that does not load is unhealthy with the load error', () => {
    const r = checkWorktreeNapi({
      loaded: false,
      testFallback: false,
      missing: [],
      error: 'dlopen failed',
      fix: FIX,
    });
    expect(r).toMatchObject({ installed: false, healthy: false });
    expect(r.error).toContain('dlopen failed');
    expect(r.suggestedFix).toContain(FIX);
  });

  it('the test-runtime fallback is not reported as broken', () => {
    expect(
      checkWorktreeNapi({ loaded: false, testFallback: true, missing: [], fix: FIX }),
    ).toMatchObject({ healthy: true, version: 'test-fallback' });
  });

  it('is registered so cleo doctor runs it', async () => {
    expect(getDependencySpecs().some((s) => s.name === 'worktree-napi')).toBe(true);
    const r = await checkDependency('worktree-napi');
    expect(r.name).toBe('worktree-napi');
    expect(r.error ?? '').not.toContain('Unknown dependency');
  });
});
