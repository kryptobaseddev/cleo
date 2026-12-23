/**
 * Goal status and the Stop tick run in this process through the installed
 * runtime's own exports (T15534, T15563), and answer exactly what its spawned
 * bin prints. The in-process runtime here has a bin that only fails, so an
 * answer proves nothing was spawned; the older runtime has no exports.
 *
 * @task T15534
 * @task T15563
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import { taskList } from '../../tasks/list.js';
import { taskShow } from '../../tasks/show.js';
import {
  goalTickCommand,
  killDescendants,
  readGoalStatus,
  resolveGoalStartBin,
  runGoalTick,
} from '../runtime.js';
import { goalStatus } from '../status.js';

const DIST = dirname(createRequire(import.meta.url).resolve('@cleocode/goal/status'));
const STOP = JSON.stringify({ session_id: 's1', stop_hook_active: false });
const PROVIDER = 'claude-code';

let env: TestDbEnv;
let root: string;
/** Runtimes and copies, outside the project. */
let aux: string;

beforeEach(async () => {
  env = await createTestDb();
  process.env['CLEO_DIR'] = env.cleoDir;
  root = realpathSync(env.tempDir);
  aux = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-runtime-')));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  delete process.env['CLEO_DIR'];
  resetDbState();
  await env.cleanup();
  rmSync(aux, { recursive: true, force: true });
});

function script(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/** Install @cleocode/goal with a `cleo-goal` link on the returned environment's PATH. */
function runtime(kind: 'exports' | 'older', tick?: string): NodeJS.ProcessEnv {
  const pkg = join(aux, kind, 'node_modules', '@cleocode', 'goal');
  const bin = join(aux, kind, 'bin');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  mkdirSync(bin);
  const manifest = JSON.parse(readFileSync(join(DIST, '..', 'package.json'), 'utf8'));
  if (kind === 'older') delete manifest.exports;
  writeFileSync(join(pkg, 'package.json'), JSON.stringify(manifest));
  for (const file of ['status.js', 'tick.js', 'cli.js']) {
    copyFileSync(join(DIST, file), join(pkg, 'dist', file));
  }
  if (tick !== undefined) writeFileSync(join(pkg, 'dist', 'tick.js'), tick);
  const cli = join(pkg, 'dist', 'cli.js');
  if (kind === 'exports') script(cli, '#!/bin/sh\necho spawned >&2; exit 9\n');
  chmodSync(cli, 0o755);
  symlinkSync(cli, join(bin, 'cleo-goal'));
  const { OCGOAL_CLEO_BIN: _unset, ...base } = process.env;
  return { ...base, PATH: [bin, base.PATH].join(delimiter) };
}

/** A project with a live goal, started by the real runtime. */
function liveGoal(cleo = ''): void {
  const dir = join(root, '.opencode', 'goals', 'ship-a');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'goal.yaml'),
    [
      'schema: goal/v1',
      'id: ship-a',
      'title: Ship A',
      'intent: {verbatim: Ship A}',
      'outcome: done.txt exists',
      'non_goals: [anything else]',
      ...(cleo ? [cleo] : []),
      'criteria:',
      '  - {id: C1, statement: s, essential: true, check: {kind: command, run: "test -f done.txt"}}',
      '',
    ].join('\n'),
  );
  const run = (file: string, args: string[]) =>
    execFileSync(file, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, CLEO_HOOK_PROVIDER: PROVIDER },
    });
  writeFileSync(join(root, '.gitignore'), '*\n');
  run('git', ['init', '-q']);
  run('git', [
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    'commit',
    '--allow-empty',
    '-qm',
    'x',
  ]);
  run(process.execPath, [join(DIST, 'cli.js'), 'start', 'ship-a', '--session', 's1', '--json']);
}

describe('goal status in-process (T15534)', () => {
  it('reports the same JSON as the spawned bin, including the CLEO rollup read from core', async () => {
    await seedTasks(env.accessor, [
      { id: 'T1', title: 'Epic', type: 'epic', status: 'active' },
      { id: 'T2', title: 'Child', type: 'task', parentId: 'T1', acceptance: ['a', 'b'] },
      { id: 'T3', title: 'Loose', type: 'task', status: 'pending', acceptance: ['c'] },
    ]);
    liveGoal('cleo: {epics: [T1], tasks: [T2, T3]}');
    const older = runtime('older');
    // The spawned bin reads CLEO through a `cleo` on PATH: answer it from the same store.
    const replies = {
      'show T1': await taskShow(root, 'T1'),
      'show T3 --full': await taskShow(root, 'T3'),
      'list --parent T1 --full --limit 0': await taskList(root, { parent: 'T1', limit: 0 }),
    };
    writeFileSync(join(aux, 'replies.json'), JSON.stringify(replies));
    script(
      join(aux, 'older', 'bin', 'cleo'),
      `#!/usr/bin/env node
const r = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(join(aux, 'replies.json'))}, 'utf8'));
process.stdout.write(JSON.stringify(r[process.argv.slice(2).join(' ')] ?? { success: false }));
`,
    );
    const spawned = await goalStatus({ projectRoot: root, env: older });
    const inProcess = await goalStatus({ projectRoot: root, env: runtime('exports') });
    expect(JSON.stringify(inProcess)).toBe(JSON.stringify(spawned));
    expect(inProcess).toMatchObject({
      success: true,
      data: {
        live: {
          goal: 'ship-a',
          status: 'running',
          cleo: {
            epics: [{ id: 'T1', title: 'Epic', tasks: [{ id: 'T2', acs: { total: 2 } }] }],
            tasks: [{ id: 'T3', title: 'Loose' }],
            unread: [],
          },
        },
      },
    });
  });

  it('fails with the same error as the spawned bin', async () => {
    mkdirSync(join(root, '.opencode'));
    writeFileSync(join(root, '.opencode', 'goals'), 'not a directory');
    const code = async (kind: 'exports' | 'older') => {
      const r = await readGoalStatus(root, runtime(kind));
      if (r.success) throw new Error('expected a failure');
      return JSON.stringify(r.error).replaceAll(join(aux, kind), '');
    };
    expect(await code('exports')).toBe(await code('older'));
  });

  it('probes a goal start in-process with the answer of the spawned bin', async () => {
    liveGoal();
    const probe = async (kind: 'exports' | 'older', slug: string) => {
      const r = await resolveGoalStartBin(root, slug);
      return JSON.stringify(r).replaceAll(join(aux, kind), '');
    };
    const answers: Record<string, string[]> = {};
    for (const kind of ['exports', 'older'] as const) {
      vi.stubEnv('PATH', runtime(kind).PATH);
      const run = join(root, '.opencode', 'goals', 'ship-a', 'run.json');
      const saved = readFileSync(run, 'utf8');
      const live = await probe(kind, 'ship-a');
      const missing = await probe(kind, 'no-such-goal');
      const bad = await probe(kind, 'Not A Slug');
      writeFileSync(run, '{');
      const corrupt = await probe(kind, 'ship-a');
      writeFileSync(run, saved);
      answers[kind] = [live, missing, bad, corrupt];
    }
    expect(answers['exports']).toEqual(answers['older']);
    expect(answers['exports']).toEqual([
      expect.stringContaining('"success":true'),
      expect.stringContaining('"success":true'),
      expect.stringContaining('"E_STATUS"'),
      expect.stringContaining('"E_STATE_CORRUPT"'),
    ]);
  });

  it('looks through a mise shim to the runtime it runs', async () => {
    const real = runtime('exports');
    const shims = join(aux, 'shims');
    mkdirSync(shims);
    script(join(shims, 'mise'), '#!/bin/sh\nexit 9\n');
    symlinkSync(join(shims, 'mise'), join(shims, 'cleo-goal'));
    const PATH = [shims, real.PATH].join(delimiter);
    expect(await readGoalStatus(root, { ...real, PATH })).toMatchObject({
      success: true,
      data: { status: 'none' },
    });
  });
});

describe('goal tick in-process (T15563)', () => {
  it('returns the bytes the spawned bin prints; an older runtime is left to the spawn', async () => {
    liveGoal();
    const twin = join(aux, 'twin');
    cpSync(root, twin, { recursive: true });
    const opts = { timeoutMs: 20_000, provider: PROVIDER };
    const inProcess = await runGoalTick(STOP, {
      ...opts,
      projectRoot: root,
      env: runtime('exports'),
    });
    const older = runtime('older');
    expect(await runGoalTick(STOP, { ...opts, projectRoot: twin, env: older })).toBeNull();
    const spawned = execFileSync('/bin/sh', ['-c', goalTickCommand(older) ?? 'exit 1'], {
      cwd: twin,
      input: STOP,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...older, CLEO_HOOK_PROVIDER: PROVIDER },
    });
    expect(inProcess).toEqual({ status: 0, stdout: spawned });
    expect(JSON.parse(spawned)).toMatchObject({ decision: 'block' });
  });

  it('gives up at the deadline and kills what is left when the process exits', async () => {
    const before = process.listeners('exit');
    const run = await runGoalTick(STOP, {
      projectRoot: root,
      timeoutMs: 200,
      env: runtime('exports', 'export const tick = () => new Promise(() => {});'),
    });
    const added = process.listeners('exit').filter((l) => !before.includes(l));
    for (const listener of added) process.off('exit', listener);
    expect(run).toEqual({ status: null, stdout: '' });
    expect(added).toHaveLength(1);
  });

  it('killDescendants ends what a process started, not the process', async () => {
    const child = spawn('/bin/sh', ['-c', 'sleep 60 & echo up; wait; exit 7'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = new Promise((done) =>
      child.on('exit', (code, signal) => done({ code, signal })),
    );
    await new Promise((up) => child.stdout.once('data', up));
    killDescendants(child.pid ?? 0);
    expect(await exited).toEqual({ code: 7, signal: null });
  });
});
