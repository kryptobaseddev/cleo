/**
 * A vitest run leaves no `cleo-vitest-fork-*` sandbox behind (T15062).
 *
 * vitest.setup.ts creates one sandbox per test file. Vitest stops its forks
 * with SIGTERM, so an `exit` hook alone never ran and every run leaked one
 * (8,824 under /private/tmp). This runs a real vitest child with a passing
 * and a failing file; each records the sandbox it ran in, and every recorded
 * sandbox must be gone once the run ends.
 *
 * A run that is killed in the middle leaves no process of the start-race
 * fixture either, and the next run removes its sandbox (T16384).
 *
 * @task T15062
 * @task T16384
 */

import { spawn, spawnSync } from 'node:child_process';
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const vitestBin = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
const SANDBOX_PREFIX = 'cleo-vitest-fork-';
const processGroups = join(repoRoot, 'packages/cleo/src/cli/__tests__/helpers/process-groups.ts');

/** Whether a process (or, negative, a group) still runs. */
function runs(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The environment of a child vitest: this fork's sandbox is not its "real" data root. */
function childEnv() {
  const env = { ...process.env };
  for (const name of ['CLEO_TEST_PROTECTED_DATA_ROOTS', 'CLEO_HOME', 'AGENTS_HOME'])
    delete env[name];
  return env;
}

describe('vitest.setup.ts fork sandbox cleanup (T15062)', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'cleo-fork-cleanup-'));
    writeFileSync(
      join(root, 'fixture.config.mjs'),
      `export default { test: { globals: true, pool: 'forks', include: ['*.test.mjs'], setupFiles: [${JSON.stringify(join(repoRoot, 'vitest.setup.ts'))}] } };\n`,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('removes every sandbox after a run, including a failing file', () => {
    const seen = join(root, 'seen');
    const record = `require('node:fs').appendFileSync(${JSON.stringify(seen)}, process.env.CLEO_HOME + '\\n');`;
    writeFileSync(join(root, 'pass.test.mjs'), `it('passes', () => { ${record} });\n`);
    writeFileSync(
      join(root, 'fail.test.mjs'),
      `it('fails', () => { ${record} throw new Error('planted failure'); });\n`,
    );

    const child = spawnSync(
      process.execPath,
      [vitestBin, 'run', '--config', 'fixture.config.mjs'],
      {
        cwd: root,
        env: childEnv(),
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

  it('a killed run leaves no fixture process, and the next run removes its sandbox (T16384)', async () => {
    const seen = join(root, 'seen.json');
    // Like the fixture: the group's leader exits, its program runs on below init.
    writeFileSync(
      join(root, 'stuck.test.mjs'),
      `import { renameSync, writeFileSync } from 'node:fs';
import { guardGroups, spawnGroup } from ${JSON.stringify(processGroups)};
it('hangs', async () => {
  guardGroups(${JSON.stringify(join(root, 'groups'))});
  const group = spawnGroup('/bin/sh', ['-c', '/bin/sh -c "sleep 300; :" &'], { stdio: 'ignore' });
  await new Promise((done) => group.once('close', done));
  const seen = { group: group.pid, worker: process.pid, home: process.env.CLEO_HOME };
  writeFileSync(${JSON.stringify(`${seen}.tmp`)}, JSON.stringify(seen));
  renameSync(${JSON.stringify(`${seen}.tmp`)}, ${JSON.stringify(seen)});
  await new Promise(() => {});
}, 90000);
`,
    );
    const args = [vitestBin, 'run', '--config', 'fixture.config.mjs'];
    const runner = spawn(process.execPath, [...args, 'stuck'], {
      cwd: root,
      env: childEnv(),
      stdio: 'ignore',
    });
    let stuck;
    try {
      await vi.waitFor(() => expect(existsSync(seen)).toBe(true), {
        timeout: 60000,
        interval: 100,
      });
      stuck = JSON.parse(readFileSync(seen, 'utf8'));
      expect(runs(-stuck.group)).toBe(true);
      expect(basename(stuck.home).startsWith(SANDBOX_PREFIX), stuck.home).toBe(true);
      expect(existsSync(stuck.home)).toBe(true);
    } finally {
      runner.kill('SIGKILL');
      if (stuck) process.kill(stuck.worker, 'SIGKILL');
    }
    await vi.waitFor(() => expect(runs(-stuck.group)).toBe(false), {
      timeout: 20000,
      interval: 100,
    });

    writeFileSync(join(root, 'next.test.mjs'), "it('passes', () => {});\n");
    const next = spawnSync(process.execPath, [...args, 'next'], {
      cwd: root,
      env: childEnv(),
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(existsSync(stuck.home)).toBe(false);
  }, 150000);
});
