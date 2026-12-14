import { describe, expect, it } from 'vitest';
import { checkDependency, checkWorktreeNapi, getDependencySpecs } from '../dependencies.js';

const FIX = 'pnpm --package=@napi-rs/cli@3.10.5 dlx napi build --cwd crates/worktree-napi';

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
