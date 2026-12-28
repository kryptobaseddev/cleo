/**
 * A sandbox names its own stores, so an unreleased build may migrate them and no others (T16107).
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sandboxEnv } from '../../../../../scripts/bench/hot-commands.mjs';
import { allowSandboxStores, sandboxEnvironment } from '../../../../../scripts/lib/sandbox-env.mjs';
import { schemaWriteRefusal } from '../worktree-build-guard.js';

const roots: string[] = [];
const sandbox = (): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-sandbox-env-')));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('T16107: a candidate build in a sandbox', () => {
  /** Judged as in the child: only its own TMPDIR counts as a temp folder there. */
  const refusal = (dbPath: string, env: NodeJS.ProcessEnv): string | null =>
    schemaWriteRefusal(dbPath, {
      env,
      codePath: '/opt/node_modules/@cleocode/core/dist/store/x.js',
      provenance: { linkedWorktree: null, release: false },
      honourTestSandbox: false,
      tempRoots: [env['TMPDIR'] ?? ''],
    });

  it('may migrate the stores of sandboxEnvironment, and no store beside them', () => {
    const env = sandboxEnvironment(sandbox());
    for (const folder of [env.CLEO_DIR, env.CLEO_HOME, env.NEXUS_HOME])
      expect(refusal(join(folder, 'cleo.db'), env)).toBeNull();
    const other = sandbox();
    expect(refusal(join(other, 'cleo.db'), env)).not.toBeNull();
    // What the scripts set before: the opt-in 1 does not reach a store beside TMPDIR.
    const old = { ...env, CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1' };
    expect(refusal(join(env.CLEO_DIR, 'cleo.db'), old)).not.toBeNull();
  });

  it('may migrate a moved project once it is named again', () => {
    const env = sandboxEnvironment(sandbox());
    const moved = { ...env, CLEO_DIR: join(sandbox(), '.cleo') };
    const store = join(moved.CLEO_DIR, 'cleo.db');
    expect(refusal(store, moved)).not.toBeNull();
    expect(refusal(store, { ...moved, ...allowSandboxStores(moved) })).toBeNull();
  });

  it('may migrate the stores of the hot-command bench', () => {
    const root = sandbox();
    const home = join(root, 'home');
    const env = sandboxEnv({ root, home });
    expect(refusal(join(root, 'project', '.cleo', 'cleo.db'), env)).toBeNull();
    expect(refusal(join(home, '.cleo', 'cleo.db'), env)).toBeNull();
  });
});
