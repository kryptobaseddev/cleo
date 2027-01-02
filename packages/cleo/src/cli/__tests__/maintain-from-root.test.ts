/**
 * The scheduled `cleo maintain` runs in `/`, where no project resolves: launchd
 * and systemd give the unit no working directory. On the built CLI it must
 * still visit the registered projects and record its outcome (T15926).
 *
 * @task T15926
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStewardRun } from '@cleocode/core/memory/steward-unit.js';
import { afterEach, beforeEach, expect, it } from 'vitest';

const CLI = resolve(fileURLToPath(new URL('../../../bin/cleo.js', import.meta.url)));
const BUILT = existsSync(fileURLToPath(new URL('../../../dist/cli/index.js', import.meta.url)));
/** The self-check part of the `cleo maintain` output. */
type SelfCheck = { checks: Array<{ id: string; status: string }>; error?: string };

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t15926-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Run the built CLI with every CLEO path inside the temp directory. */
function cleo(cwd: string, args: string[], scheduler?: 'launchd' | 'systemd') {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(dir, 'home'),
    CLEO_HOME: join(dir, 'cleo-home'),
    XDG_STATE_HOME: join(dir, 'state'),
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    CLEO_STEWARD_UNIT_DISABLE: '1',
  };
  // What launchd and systemd set for the process they start; `exec` keeps the pid.
  const marks = {
    launchd: 'export XPC_SERVICE_NAME=io.cleocode.maintain; ',
    systemd: 'export SYSTEMD_EXEC_PID=$$; ',
  };
  return spawnSync(
    'sh',
    ['-c', `${scheduler ? marks[scheduler] : ''}exec "$@"`, 'sh', process.execPath, CLI, ...args],
    {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
}

it.skipIf(!BUILT || process.platform === 'win32')(
  'maintains a registered project when started in /',
  () => {
    const project = join(dir, 'project');
    for (const path of [project, join(dir, 'home')]) mkdirSync(path);
    expect(spawnSync('git', ['init', '-q'], { cwd: project }).status).toBe(0);
    const init = cleo(project, ['init']);
    expect(init.status, init.stderr + init.stdout).toBe(0);

    const state = process.platform === 'darwin' ? join(dir, 'cleo-home') : join(dir, 'state');
    const stewardDir = join(state, process.platform === 'darwin' ? 'state' : 'cleo', 'steward');
    const manual = cleo('/', ['maintain']);
    expect(manual.status, manual.stderr + manual.stdout).toBe(0);
    // T15925: the first pass checked this project's store too; it is due again in a week.
    const { selfCheck } = (JSON.parse(manual.stdout) as { data: { selfCheck: SelfCheck } }).data;
    expect(selfCheck.error).toBeUndefined();
    expect(selfCheck.checks).toContainEqual({
      id: `store_integrity:${join(project, '.cleo', 'cleo.db')}`,
      status: 'healthy',
    });
    // A pass run by hand must not hide a schedule that never runs.
    expect(readStewardRun(stewardDir)).toBeNull();

    // Consolidation says what it would do and does not start by itself.
    const plan = cleo('/', ['maintain', '--consolidate']);
    expect(JSON.parse(plan.stdout)).toMatchObject({ data: { started: false, modelCalls: 0 } });

    // A switch with a value is refused, never read as "on".
    for (const flags of [
      ['--consolidate', '--yes=false'],
      ['--consolidate', '--yes=0'],
      ['--consolidate=false', '--yes'],
      ['--consolidate', '--yes', 'false'],
      ['--uninstall-unit=false'],
      ['--dry-run=false'],
    ]) {
      const refused = cleo('/', ['maintain', ...flags]);
      expect(refused.status, flags.join(' ')).toBe(2);
      expect(refused.stdout + refused.stderr).toContain('E_VALIDATION');
    }

    for (const scheduler of ['launchd', 'systemd'] as const) {
      rmSync(join(stewardDir, 'last-run.json'), { force: true });
      const run = cleo('/', ['maintain'], scheduler);
      expect(run.status, run.stderr + run.stdout).toBe(0);
      const { data } = JSON.parse(run.stdout) as {
        data: { projects: Array<{ path: string; status: string }> };
      };
      expect(data.projects).toEqual([
        expect.objectContaining({ path: project, status: 'checked' }),
      ]);
      expect(readStewardRun(stewardDir), scheduler).toMatchObject({ ok: true });
    }
  },
  240_000,
);
