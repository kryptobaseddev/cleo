/**
 * A vitest run leaves no `cleo-vitest-fork-*` sandbox behind (T15062).
 *
 * vitest.setup.ts creates one sandbox per test file. Vitest stops its forks
 * with SIGTERM, so an `exit` hook alone never ran and every run leaked one
 * (8,824 under /private/tmp). This runs a real vitest child with a passing
 * and a failing file; each records the sandbox it ran in, and every recorded
 * sandbox must be gone once the run ends.
 *
 * @task T15062
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const vitestBin = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
const SANDBOX_PREFIX = 'cleo-vitest-fork-';

describe('vitest.setup.ts fork sandbox cleanup (T15062)', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'cleo-fork-cleanup-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('removes every sandbox after a run, including a failing file', () => {
    const seen = join(root, 'seen');
    writeFileSync(
      join(root, 'fixture.config.mjs'),
      `export default { test: { globals: true, pool: 'forks', include: ['*.test.mjs'], setupFiles: [${JSON.stringify(join(repoRoot, 'vitest.setup.ts'))}] } };\n`,
    );
    const record = `require('node:fs').appendFileSync(${JSON.stringify(seen)}, process.env.CLEO_HOME + '\\n');`;
    writeFileSync(join(root, 'pass.test.mjs'), `it('passes', () => { ${record} });\n`);
    writeFileSync(
      join(root, 'fail.test.mjs'),
      `it('fails', () => { ${record} throw new Error('planted failure'); });\n`,
    );

    const env = { ...process.env };
    // This fork's own sandbox would otherwise be read as the child's "real"
    // data root, refusing the fixture's writes.
    for (const name of ['CLEO_TEST_PROTECTED_DATA_ROOTS', 'CLEO_HOME', 'AGENTS_HOME'])
      delete env[name];
    const child = spawnSync(
      process.execPath,
      [vitestBin, 'run', '--config', 'fixture.config.mjs'],
      {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 90000,
      },
    );
    const output = `${child.stdout}\n${child.stderr}`;

    // The planted failure ran and failed: the run is not vacuous.
    expect(child.status, output).toBe(1);
    expect(output).toMatch(/1 failed/);
    expect(output).toMatch(/1 passed/);

    const homes = readFileSync(seen, 'utf8').trim().split('\n');
    expect(homes).toHaveLength(2);
    expect(new Set(homes).size).toBe(2);
    for (const home of homes) {
      expect(basename(home).startsWith(SANDBOX_PREFIX), home).toBe(true);
      expect(existsSync(home), home).toBe(false);
    }
  }, 120000);
});
