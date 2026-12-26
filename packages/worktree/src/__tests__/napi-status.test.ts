import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTestFallbackNativeModule,
  missingWorktreeNapiBindings,
  REQUIRED_WORKTREE_NAPI_BINDINGS,
  WORKTREE_NAPI_REBUILD_COMMAND,
  worktreeNapiStatus,
} from '../napi-binding.js';

/** A module exporting every required binding, optionally without some. */
function addon(without: string[] = []): Record<string, () => void> {
  const out: Record<string, () => void> = {};
  for (const name of REQUIRED_WORKTREE_NAPI_BINDINGS)
    if (!without.includes(name)) out[name] = () => {};
  return out;
}

describe('worktree-napi staleness (T14861)', () => {
  it('names tryLockFile missing from an addon built before T14491', () => {
    expect(missingWorktreeNapiBindings(addon(['tryLockFile']))).toEqual(['tryLockFile']);
    expect(missingWorktreeNapiBindings(addon())).toEqual([]);
  });

  it('reports a stale addon with the rebuild command, and a current one as clean', () => {
    const stale = worktreeNapiStatus(() => addon(['tryLockFile']));
    expect(stale).toMatchObject({ loaded: true, testFallback: false, missing: ['tryLockFile'] });
    expect(stale.fix).toBe(WORKTREE_NAPI_REBUILD_COMMAND);
    expect(worktreeNapiStatus(() => addon())).toMatchObject({ loaded: true, missing: [] });
  });

  it('checks for the kernel start time binding on macOS only (T15621)', () => {
    const stale = worktreeNapiStatus(() => addon(['readProcessBsdInfo']));
    expect(stale.missing).toEqual(process.platform === 'darwin' ? ['readProcessBsdInfo'] : []);
    expect(stale.fix).toBe(WORKTREE_NAPI_REBUILD_COMMAND);
    expect(worktreeNapiStatus(() => addon()).missing).toEqual([]);
  });

  it('never throws when the addon does not load', () => {
    const failed = worktreeNapiStatus(() => {
      throw new Error('dlopen failed');
    });
    expect(failed).toMatchObject({ loaded: false, missing: [], error: 'dlopen failed' });
  });

  it('marks the test-runtime fallback as a fallback, not a stale addon (deterministic)', () => {
    const status = worktreeNapiStatus(() => createTestFallbackNativeModule());
    expect(status).toMatchObject({ loaded: false, testFallback: true, missing: [] });
  });

  it('index.cjs load errors name the rebuild command that runs, not the old napi CLI form', () => {
    const loader = readFileSync(
      join(__dirname, '..', '..', '..', '..', 'crates', 'worktree-napi', 'index.cjs'),
      'utf8',
    );
    expect(loader).not.toContain('dlx @napi-rs/cli@3 build');
    expect(loader.split(WORKTREE_NAPI_REBUILD_COMMAND).length - 1).toBe(2);
  });

  it('the rebuild command runs napi build with the pinned CLI and leaves tracked files alone', () => {
    // pnpm dlx @napi-rs/cli@3 build no longer runs: the package has two binaries (napi, napi-raw).
    expect(WORKTREE_NAPI_REBUILD_COMMAND).toMatch(
      /^pnpm --package=@napi-rs\/cli@\d+\.\d+\.\d+ dlx napi build /,
    );
    expect(WORKTREE_NAPI_REBUILD_COMMAND).toContain('--cwd crates/worktree-napi');
    expect(WORKTREE_NAPI_REBUILD_COMMAND).toContain('--no-js');
    expect(WORKTREE_NAPI_REBUILD_COMMAND).toContain('--dts ../../target/');
    const cant = JSON.parse(
      readFileSync(join(__dirname, '..', '..', '..', 'cant', 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    const pinned = /@napi-rs\/cli@(\d+\.\d+\.\d+)/.exec(cant.scripts['build:napi'] ?? '')?.[1];
    expect(WORKTREE_NAPI_REBUILD_COMMAND).toContain(`@napi-rs/cli@${pinned} `);
  });
});
