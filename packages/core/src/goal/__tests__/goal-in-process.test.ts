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
  cpSync,
  existsSync,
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
import { runWithConnectionHandle } from '../../sessions/connection-session-handle.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { bindTerminalToSession } from '../../store/session-store.js';
import { resetDbState } from '../../store/sqlite.js';
import { taskList } from '../../tasks/list.js';
import { taskShow } from '../../tasks/show.js';
import { listProjectGoals } from '../read.js';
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
  // The whole folder: how the package splits its files is its own business.
  cpSync(DIST, join(pkg, 'dist'), { recursive: true });
  mkdirSync(bin);
  const manifest = JSON.parse(readFileSync(join(DIST, '..', 'package.json'), 'utf8'));
  if (kind === 'older') delete manifest.exports;
  writeFileSync(join(pkg, 'package.json'), JSON.stringify(manifest));
  if (tick !== undefined) writeFileSync(join(pkg, 'dist', 'tick.js'), tick);
  const cli = join(pkg, 'dist', 'cli.js');
  if (kind === 'exports') script(cli, '#!/bin/sh\necho spawned >&2; exit 9\n');
  chmodSync(cli, 0o755);
  symlinkSync(cli, join(bin, 'cleo-goal'));
  const { OCGOAL_CLEO_BIN: _unset, ...base } = process.env;
  return { ...base, PATH: [bin, base.PATH].join(delimiter) };
}

/** A project with a live goal, started by the real runtime. */
function liveGoal(cleo = '', statements = ['s']): void {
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
      ...statements.map(
        (statement, i) =>
          `  - {id: C${i + 1}, statement: ${JSON.stringify(statement)}, essential: true, check: {kind: command, run: "test -f done${i || ''}.txt"}}`,
      ),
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
  // `cleo goal start` wires this; the runtime alone does not (T16655).
  mkdirSync(join(root, '.claude'), { recursive: true });
  const Stop = [{ hooks: [{ type: 'command', command: 'cleo hook stop' }] }];
  writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop } }));
}

describe('T16416 project goals without a session', () => {
  it('distinguishes no goals, an absent runtime and an unreadable store', async () => {
    const env = runtime('exports');
    const read = () => listProjectGoals({ projectRoot: root, env });
    expect(await read()).toMatchObject({
      success: true,
      data: { view: 'project', goals: [], total: 0, truncated: false },
    });
    const older = runtime('older');
    expect(await listProjectGoals({ projectRoot: root, env: older })).toMatchObject({
      success: true,
      data: { total: 0, goals: [] },
    });
    liveGoal();
    expect(await listProjectGoals({ projectRoot: root, env: older })).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_RUNTIME_MISSING' },
    });
    const runPath = join(root, '.opencode/goals/ship-a/run.json');
    const run = JSON.parse(readFileSync(runPath, 'utf8'));
    rmSync(runPath);
    expect(await read()).toMatchObject({ success: true, data: { total: 0, goals: [] } });
    expect(await listProjectGoals({ projectRoot: root, env, slug: 'ship-a' })).toMatchObject({
      success: true,
      data: {
        total: 1,
        goals: [{ slug: 'ship-a', title: 'Ship A', state: 'draft', progress: null }],
      },
    });
    writeFileSync(runPath, JSON.stringify({ ...run, status: 'exec /private/check' }));
    const invalid = await read();
    expect(invalid.success).toBe(false);
    expect(JSON.stringify(invalid)).not.toContain('/private/check');
    writeFileSync(runPath, '{');
    const result = await read();
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).toContain('ship-a');
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it('keeps punctuation, strips controls and marks a clipped title', async () => {
    liveGoal();
    const env = runtime('exports');
    const dir = join(root, '.opencode/goals/ship-a');
    const file = join(dir, 'goal.yaml');
    const title = 'CI/CD & $5 | build; \\release\n' + '🚀'.repeat(90);
    writeFileSync(file, readFileSync(file, 'utf8').replace('Ship A', JSON.stringify(title)));
    rmSync(join(dir, 'run.json'));
    const result = await listProjectGoals({ projectRoot: root, env, slug: 'ship-a' });
    expect(result).toMatchObject({
      success: true,
      data: {
        goals: [
          {
            title: [...title.replace('\n', ' ')].slice(0, 79).join('') + '…',
          },
        ],
      },
    });
  });

  it('reads only the enrolled project and never exposes the host, session or evidence', async () => {
    liveGoal('cleo: {tasks: [T1]}');
    const env = {
      ...runtime('exports'),
      CLEO_SESSION_ID: 'secret-session',
      CLEO_AGENT_ID: 'host-persona',
    };
    const read = (projectRoot: string, slug?: string) =>
      listProjectGoals({ projectRoot, env, slug });
    const result = await read(root);
    if (!result.success) throw Error('expected a project listing');
    expect(result.data).toStrictEqual({
      version: 1,
      view: 'project',
      total: 1,
      truncated: false,
      goals: [
        {
          slug: 'ship-a',
          title: 'Ship A',
          state: 'running',
          progress: { proven: 0, total: 1 },
          harness: 'claude',
          startedBy: null,
          holder: null,
          driven: 'unknown',
          lastTurnAt: null,
          quietSince: expect.any(Number),
        },
      ],
    });
    expect(JSON.stringify(result.data)).not.toMatch(
      /secret-session|host-persona|runId|sessionID|criterion|done\.txt/,
    );
    expect(await read(aux, 'ship-a')).toMatchObject({
      success: false,
      error: { code: 'E_NOT_FOUND' },
    });
    expect(await read(root, '../ship-a')).toMatchObject({
      success: false,
      error: { code: 'E_NOT_FOUND' },
    });
    const linked = join(root, '.cleo/goals/linked-goal');
    mkdirSync(linked, { recursive: true });
    writeFileSync(join(aux, 'foreign.yaml'), 'title: Foreign');
    symlinkSync(join(aux, 'foreign.yaml'), join(linked, 'goal.yaml'));
    const expected = {
      slug: 'linked-goal',
      title: 'linked-goal',
      state: 'linked',
      progress: null,
      harness: null,
      startedBy: null,
      holder: null,
      driven: 'unknown',
      lastTurnAt: null,
      quietSince: null,
    };
    const both = await read(root);
    if (!both.success) throw Error('expected the other goal to remain visible');
    expect(both.data.goals).toStrictEqual([
      expected,
      expect.objectContaining({ slug: 'ship-a', state: 'running', title: 'Ship A' }),
    ]);
    expect(await read(root, 'linked-goal')).toMatchObject({ data: { goals: [expected] } });
    expect(JSON.stringify(both)).not.toContain('Foreign');
  });

  it('distinguishes the starter from a proven driver and withholds an ambiguous holder', async () => {
    liveGoal();
    const installed = runtime('exports');
    const file = join(root, '.opencode/goals/ship-a/run.json');
    const run = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...run, provenance: { agent: 'starter' } }));
    const bind = async (id: string, agentHandle: string, suffix: string) => {
      const at = new Date().toISOString();
      await env.accessor.upsertSingleSession({
        id,
        name: id,
        agentHandle,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: at,
        lastActivity: at,
      });
      await bindTerminalToSession(id, root, [
        {
          key: 'env:CLAUDE_CODE_SESSION_ID=s1' + suffix,
          kind: suffix ? 'agent' : 'provider',
          source: 'CLAUDE_CODE_SESSION_ID',
        },
      ]);
    };
    const list = () => listProjectGoals({ projectRoot: root, env: installed });
    await bind('ses_driver', 'driver', '');
    expect(await list()).toMatchObject({
      data: { goals: [{ startedBy: 'starter', holder: null, driven: 'unknown' }] },
    });
    await runGoalTick(STOP, {
      projectRoot: root,
      provider: PROVIDER,
      timeoutMs: 20_000,
      env: installed,
    });
    const active = await list();
    expect(active).toMatchObject({
      data: {
        goals: [
          {
            startedBy: 'starter',
            holder: 'driver',
            driven: 'yes',
            lastTurnAt: expect.any(Number),
            quietSince: expect.any(Number),
          },
        ],
      },
    });
    expect(JSON.stringify(active)).not.toMatch(/ses_driver|\bs1\b/);
    await bind('ses_helper', 'helper', '|agent:helper');
    expect(await list()).toMatchObject({
      data: { goals: [{ startedBy: 'starter', holder: null, driven: 'yes' }] },
    });
  }, 30_000);

  it('uses each named count and skips the aggregate scan when the runtime supplies counters', async () => {
    const installed = runtime('exports');
    const counts = {
      first: [0, 2],
      second: [3, 5],
      unavailable: [null, null],
      invalid: [8, 2],
    };
    for (const slug of Object.keys(counts)) {
      const dir = join(root, '.cleo/goals', slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'run.json'), '{}');
    }
    const log = join(aux, 'reads');
    writeFileSync(
      join(aux, 'exports/node_modules/@cleocode/goal/dist/status.js'),
      `
      import {appendFileSync} from 'node:fs'
      export async function readStatus(root, {slug}) {
        appendFileSync(${JSON.stringify(log)},(slug ?? 'aggregate')+'\\n')
        const [proven,total] = ${JSON.stringify(counts)}[slug]
        return {schema:'open-goal.status/v1', slug, state:'live', status:'running',
          runId:'private-'+slug, title:'Title '+slug, proven, total, holds:[],
          harness:'claude', updatedAt:1, lastTick:null, bound:null, provenance:null}
      }
    `,
    );
    const opts = { projectRoot: root, env: installed };
    const result = await listProjectGoals(opts);
    expect(result).toMatchObject({
      data: {
        goals: [
          { slug: 'first', title: 'Title first', progress: { proven: 0, total: 2 } },
          { slug: 'invalid', progress: null },
          { slug: 'second', title: 'Title second', progress: { proven: 3, total: 5 } },
          { slug: 'unavailable', progress: null },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain('private-');
    expect(await listProjectGoals({ ...opts, slug: 'second' })).toMatchObject({
      data: { goals: [{ slug: 'second', progress: { proven: 3, total: 5 } }] },
    });
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'first',
      'invalid',
      'second',
      'unavailable',
      'second',
    ]);
  });

  it('counts all live goals and finds a slug past the cap without borrowing progress', async () => {
    liveGoal();
    const env = runtime('exports');
    const original = join(root, '.opencode/goals/ship-a');
    const text = readFileSync(join(original, 'run.json'), 'utf8');
    const yaml = readFileSync(join(original, 'goal.yaml'), 'utf8');
    for (let i = 0; i < 28; i++) {
      const slug = 'job-' + i;
      const dir = join(root, '.cleo/goals', slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'goal.yaml'),
        yaml.replaceAll('ship-a', slug).replaceAll('Ship A', slug),
      );
      const run = JSON.parse(text);
      writeFileSync(
        join(dir, 'run.json'),
        JSON.stringify({
          ...run,
          slug,
          runId: slug,
          status: i === 0 ? 'complete' : 'running',
          provenance: { agent: 'worker-' + i, actor: 'secret-session' },
        }),
      );
    }
    const result = await listProjectGoals({ projectRoot: root, env });
    expect(result).toMatchObject({
      success: true,
      data: { view: 'project', total: 28, truncated: true },
    });
    if (!result.success) throw Error('expected a project listing');
    expect(result.data.goals).toHaveLength(25);
    expect(result.data.goals.filter((g) => g.progress !== null).length).toBeLessThanOrEqual(1);
    expect(result.data.goals.some((g) => g.slug === 'job-0')).toBe(false);
    expect(await listProjectGoals({ projectRoot: root, env, slug: 'job-0' })).toMatchObject({
      success: true,
      data: { total: 1, goals: [{ slug: 'job-0', state: 'complete', progress: null }] },
    });
    expect(result.data.goals.find((g) => g.slug === 'job-1')?.startedBy).toBe('worker-1');
    expect(await listProjectGoals({ projectRoot: root, env, slug: 'ship-a' })).toMatchObject({
      success: true,
      data: { total: 1, truncated: false, goals: [{ slug: 'ship-a' }] },
    });
    writeFileSync(join(root, '.cleo/goals/job-1/run.json'), '{');
    const damaged = await listProjectGoals({ projectRoot: root, env });
    expect(damaged).toMatchObject({
      success: true,
      data: {
        total: 28,
        goals: expect.arrayContaining([
          expect.objectContaining({ slug: 'job-1', state: 'unreadable' }),
          expect.objectContaining({ slug: 'job-2', state: 'running' }),
        ]),
      },
    });
    expect(JSON.stringify(damaged)).not.toContain(root);
  });

  it('respects a configured store, deduplicates legacy goals and refuses invalid settings', async () => {
    liveGoal();
    const env = runtime('exports');
    const config = join(root, '.cleo/goal-store.json');
    cpSync(join(root, '.opencode/goals'), join(root, 'plan/goals'), { recursive: true });
    writeFileSync(config, JSON.stringify({ goalsDir: 'plan/goals' }));
    symlinkSync(aux, join(root, 'plan/goals/foreign'));
    const read = () => listProjectGoals({ projectRoot: root, env });
    expect(await read()).toMatchObject({
      success: true,
      data: { total: 1, goals: [{ slug: 'ship-a' }] },
    });
    writeFileSync(config, JSON.stringify({ goalsDir: '../outside' }));
    expect((await read()).success).toBe(false);
  });
});

describe('goal status in-process (T15534)', () => {
  it('recovers project proof and the next criterion in briefing and resume without a rollup subprocess', async () => {
    const { computeBriefing } = await import('../../sessions/briefing.js');
    const { computeFittedResumeBoard } = await import('../../sessions/resume-board.js');
    liveGoal('cleo: {epics: [T1]}', ['Recover the release evidence', 'Second']);
    const installed = runtime('exports');
    vi.stubEnv('PATH', installed.PATH);
    const sentinel = join(aux, 'invoked');
    const external = join(aux, 'external');
    script(external, `#!/bin/sh\ntouch "${sentinel}"\nexit 1\n`);
    vi.stubEnv('OCGOAL_CLEO_BIN', external);
    const brief = await computeBriefing(root, { prs: false });
    const { board } = await computeFittedResumeBoard(root, {
      prs: false,
      mbx: false,
      reconcile: false,
    });
    expect(existsSync(sentinel)).toBe(false);
    expect(brief.resume?.goal).toMatchObject({
      goal: 'ship-a',
      selection: 'latest-live',
      runId: expect.any(String),
      status: 'running',
      proven: 0,
      total: 2,
      counts: { unknown: 2 },
      byCriterion: { C1: 'unknown', C2: 'unknown' },
      next: { id: 'C1', status: 'unknown', statement: 'Recover the release evidence' },
      read: 'cleo goal status',
    });
    expect(board.summary?.goal).toEqual(brief.resume?.goal);
  });

  it('T16655 shows a goal without a Stop hook as not driven in briefing and board', async () => {
    const { computeBriefing } = await import('../../sessions/briefing.js');
    const { computeFittedResumeBoard } = await import('../../sessions/resume-board.js');
    liveGoal();
    rmSync(join(root, '.claude'), { recursive: true });
    const { runId } = JSON.parse(
      readFileSync(join(root, '.opencode', 'goals', 'ship-a', 'run.json'), 'utf8'),
    );
    // The line of cleo goal start: without it another process cannot name the file.
    const hookFile = join(root, '.claude', 'settings.local.json');
    mkdirSync(join(root, '.cleo', 'audit'), { recursive: true });
    writeFileSync(
      join(root, '.cleo', 'audit', 'goal-start.jsonl'),
      `${JSON.stringify({ runId, harness: 'claude', harnessSessionId: 's1', hookFile })}\n`,
    );
    vi.stubEnv('HOME', aux);
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    vi.stubEnv('PATH', runtime('exports').PATH);
    const brief = await computeBriefing(root, { prs: false });
    const { board } = await computeFittedResumeBoard(root, {
      prs: false,
      mbx: false,
      reconcile: false,
    });
    for (const goal of [brief.resume?.goal, board.summary?.goal])
      expect(goal).toMatchObject({
        status: 'not-driven',
        selection: 'latest-open',
        line: expect.stringContaining('not driven: Claude Code has no CLEO Stop hook'),
      });
  });

  it('T16204 names each passing criterion and the remaining failure after a real tick', async () => {
    const { readResumeGoal } = await import('../runtime.js');
    liveGoal('', ['Build', 'Test', 'Review', 'Publish', 'Confirm']);
    for (const file of ['done.txt', 'done1.txt', 'done2.txt', 'done3.txt']) {
      writeFileSync(join(root, file), 'proof');
    }
    const env = runtime('exports');
    execFileSync(
      process.execPath,
      [join(DIST, 'cli.js'), 'claim', '--session', 's1', '--summary', 'Check all five files'],
      { cwd: root, env: { ...env, CLEO_HOOK_PROVIDER: PROVIDER } },
    );
    const result = await runGoalTick(STOP, {
      projectRoot: root,
      provider: PROVIDER,
      timeoutMs: 20_000,
      env,
    });
    expect(result?.status).toBe(0);
    expect(await readResumeGoal(root, env)).toMatchObject({
      proven: 4,
      total: 5,
      byCriterion: { C1: 'pass', C2: 'pass', C3: 'pass', C4: 'pass', C5: 'fail' },
      next: { id: 'C5', status: 'fail', statement: 'Confirm' },
    });
  }, 30_000);

  it('T16503 a goal whose host has gone is named in goal status, briefing and the lead board', async () => {
    const { readResumeGoal } = await import('../runtime.js');
    liveGoal();
    const env = runtime('exports');
    const started = await goalStatus({ projectRoot: root, env });
    expect(started).toMatchObject({
      data: { driver: { driven: 'unknown', lastTurnAt: null, quietSince: expect.any(Number) } },
    });
    await runGoalTick(STOP, { projectRoot: root, provider: PROVIDER, timeoutMs: 20_000, env });
    const driven = await goalStatus({ projectRoot: root, env });
    if (!driven.success) throw new Error(driven.error.message);
    const turnAt = driven.data.driver?.lastTurnAt;
    expect(driven.data.driver).toMatchObject({ driven: 'yes', hook: 'delivered' });
    expect(turnAt).toEqual(expect.any(Number));
    expect(await readResumeGoal(root, env)).not.toHaveProperty('stalledSince');

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
    try {
      expect(await goalStatus({ projectRoot: root, env })).toMatchObject({
        data: {
          live: { status: 'running' },
          driver: {
            driven: 'unknown',
            lastTurnAt: turnAt,
            line: expect.stringContaining('ship-a is quiet'),
            fix: expect.stringContaining('claude --resume s1'),
          },
        },
      });
      expect(await readResumeGoal(root, env)).toMatchObject({
        status: 'running',
        stalledSince: turnAt,
      });
    } finally {
      vi.restoreAllMocks();
    }
  }, 30_000);

  it('T16204 never presents a partial criterion list as the full run', async () => {
    const { readResumeGoal } = await import('../runtime.js');
    liveGoal(
      '',
      Array.from({ length: 20 }, (_, i) => `Check result ${i}`),
    );
    const goal = await readResumeGoal(root, runtime('exports'));
    expect(goal).toMatchObject({
      counts: { unknown: 20 },
      next: { id: 'C1', statement: 'Check result 0' },
      read: 'cleo goal status',
    });
    expect(goal).not.toHaveProperty('byCriterion');
    expect(Buffer.byteLength(JSON.stringify(goal))).toBeLessThanOrEqual(384);
  });

  it('keeps a long multibyte criterion recoverable without quoting a partial instruction', async () => {
    const { readResumeGoal } = await import('../runtime.js');
    liveGoal('', ['Δ'.repeat(260)]);
    const goal = await readResumeGoal(root, runtime('exports'));
    expect(goal).toMatchObject({ next: { id: 'C1', status: 'unknown' }, read: 'cleo goal status' });
    expect(goal).not.toHaveProperty('next.statement');
    expect(Buffer.byteLength(JSON.stringify(goal))).toBeLessThanOrEqual(384);
  });

  it('T15374 never recommends continuing an unfinished criterion of a terminal run', async () => {
    const { readResumeGoal } = await import('../runtime.js');
    liveGoal();
    const path = join(root, '.opencode', 'goals', 'ship-a', 'run.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const env = runtime('exports');
    for (const status of ['aborted', 'failed', 'superseded', 'complete']) {
      writeFileSync(path, JSON.stringify({ ...saved, status }));
      const goal = await readResumeGoal(root, env);
      expect(goal).toMatchObject({ status, selection: 'latest-finished', total: 1, proven: 0 });
      expect(goal).not.toHaveProperty('next');
    }
  });

  // T16589: an open goal is read from its own files, so an older runtime no longer hides it.
  it('distinguishes no project goal from an open one under a runtime with no in-process read', async () => {
    const { computeResumeSummary } = await import('../../sessions/resume-board.js');
    expect((await computeResumeSummary(root, false)).goal).toEqual({ status: 'none' });
    liveGoal();
    vi.stubEnv('PATH', runtime('older').PATH);
    expect((await computeResumeSummary(root, false)).goal).toMatchObject({
      status: 'running',
      goal: 'ship-a',
      line: expect.stringContaining('OWNER GOAL Ship A | ship-a | 0/1 | '),
      proven: 0,
      total: 1,
    });
    const path = join(root, '.opencode', 'goals', 'ship-a', 'run.json');
    writeFileSync(path, readFileSync(path, 'utf8').replace('"running"', '"complete"'));
    expect((await computeResumeSummary(root, false)).goal).toEqual({
      status: 'unknown',
      read: 'cleo goal status',
    });
  });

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

  it('starts no program for a served connection, and reads as before without one (T16332)', async () => {
    await seedTasks(env.accessor, [
      { id: 'T3', title: 'Loose', type: 'task', status: 'pending', acceptance: ['c'] },
    ]);
    liveGoal('cleo: {tasks: [T3]}');
    const started = join(aux, 'started');
    const cleo = join(aux, 'other-cleo');
    script(cleo, `#!/bin/sh\necho "$CLEO_SESSION_ID" >> '${started}'\necho '{}'\n`);
    const host = { CLEO_SESSION_ID: 'ses_20261228000001_aaaaaa' };
    const older = { ...runtime('older'), ...host };
    script(join(aux, 'older', 'bin', 'cleo'), readFileSync(cleo, 'utf8'));
    const exported = { ...runtime('exports'), ...host };
    const read = (e: NodeJS.ProcessEnv) => goalStatus({ projectRoot: root, env: e });
    const served = (e: NodeJS.ProcessEnv) =>
      runWithConnectionHandle('conn-1', () => read(e), 'ses_20261228000002_bbbbbb');

    for (const e of [older, { ...exported, OCGOAL_CLEO_BIN: cleo }]) {
      expect(await served(e)).toMatchObject({
        success: false,
        error: { code: 'E_GOAL_RUNTIME_FAILED', fix: expect.stringContaining('OCGOAL_CLEO_BIN') },
      });
    }
    expect(existsSync(started)).toBe(false);
    expect(await served(exported)).toMatchObject({
      data: { live: { goal: 'ship-a', cleo: { tasks: [{ id: 'T3' }], unread: [] } } },
    });
    expect(existsSync(started)).toBe(false);
    // Without a connection the older runtime is still started, as before.
    expect((await read(older)).success).toBe(true);
    expect(readFileSync(started, 'utf8')).toContain(host.CLEO_SESSION_ID);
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
  it('T15665: reads a large goal intact and times one Stop on a disposable copy', async () => {
    const statements = Array.from(
      { length: 117 },
      (_, i) =>
        `Keep directive ${i + 1} visible.${' Verify the original source and the recorded outcome.'.repeat(10)}`,
    );
    liveGoal('', statements);
    const copy = join(aux, 'rehearsal');
    cpSync(root, copy, { recursive: true });
    const runtimeEnv = runtime('exports');
    const before = await goalStatus({ projectRoot: copy, env: runtimeEnv });
    if (!before.success || !before.data.live) throw new Error('Expected a live goal');
    expect(Buffer.byteLength(JSON.stringify(before.data.live))).toBeGreaterThan(71_000);
    expect(before.data.live.criteria.map((c) => c.statement)).toEqual(statements);

    const trace = join(aux, 'git-events.jsonl');
    const started = performance.now();
    const result = await runGoalTick(STOP, {
      projectRoot: copy,
      provider: PROVIDER,
      timeoutMs: 30_000,
      env: { ...runtimeEnv, GIT_TRACE2_EVENT: trace },
    });
    const elapsed = performance.now() - started;
    const events = readFileSync(trace, 'utf8');
    const commands = [...events.matchAll(/"event":"cmd_name".*?"name":"([^"]+)"/g)].map(
      (m) => m[1],
    );
    const gitMs = [...events.matchAll(/"event":"exit".*?"t_abs":([\d.]+)/g)].reduce(
      (sum, m) => sum + Number(m[1]) * 1000,
      0,
    );
    const timing = `tick ${elapsed.toFixed()} ms, cumulative Git ${gitMs.toFixed()} ms (${commands.join(', ')})`;
    expect(result?.status, timing).toBe(0);
    expect(elapsed, timing).toBeLessThan(30_000);
    expect(commands, timing).toContain('worktree');
    const turn = before.data.live.turn;
    expect(await readGoalStatus(copy, runtimeEnv)).toMatchObject({ data: { turn: turn + 1 } });
    expect(await readGoalStatus(root, runtimeEnv)).toMatchObject({ data: { turn } });
  }, 45_000);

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

  it('T15665: a batch that exhausts the tick budget never starts its next store read', async () => {
    const before = process.listeners('exit');
    const tasks = await import('../../tasks/show.js');
    const missing = await tasks.taskShow(root, 'T1');
    const clock = vi.spyOn(Date, 'now');
    const show = vi.spyOn(tasks, 'taskShow').mockImplementationOnce(async () => {
      clock.mockReturnValue(Date.now() + 60_000);
      return missing;
    });
    try {
      const result = await runGoalTick(STOP, {
        projectRoot: root,
        timeoutMs: 30_000,
        env: runtime(
          'exports',
          `export async function tick(_, { cleo }) {
          try { await cleo.tasks(['T1', 'T2']); } catch { /* The host still owns the deadline. */ }
          return '{"final":true}';
        }`,
        ),
      });
      expect(show).toHaveBeenCalledTimes(1);
      // The runtime handled the refused second read and completed the tick.
      expect(result).toEqual({ status: 0, stdout: '{"final":true}' });
    } finally {
      for (const listener of process.listeners('exit')) {
        if (!before.includes(listener)) process.off('exit', listener);
      }
      show.mockRestore();
      clock.mockRestore();
    }
  });

  it('T15665: a completed tick wins even if synchronous execution crossed the deadline', async () => {
    const before = process.listeners('exit');
    const clock = vi.spyOn(Date, 'now');
    try {
      const env = runtime(
        'exports',
        `
        export async function tick() {
          Date.now.mockReturnValue(Date.now() + 60_000);
          return '{"final":true}';
        }
      `,
      );
      expect(await runGoalTick(STOP, { projectRoot: root, timeoutMs: 30_000, env })).toEqual({
        status: 0,
        stdout: '{"final":true}',
      });
      expect(process.listeners('exit')).toEqual(before);
    } finally {
      clock.mockRestore();
      for (const listener of process.listeners('exit')) {
        if (!before.includes(listener)) process.off('exit', listener);
      }
    }
  });

  it('T15665: an expired import never launches a late tick or requests a spawn', async () => {
    const marker = join(aux, 'late-tick');
    const env = runtime(
      'exports',
      `
      import { writeFileSync } from 'node:fs';
      await new Promise(resolve => setTimeout(resolve, 80));
      export async function tick() {
        writeFileSync(${JSON.stringify(marker)}, 'started');
        return '{"final":true}';
      }
    `,
    );
    expect(await runGoalTick(STOP, { projectRoot: root, timeoutMs: 5, env })).toEqual({
      status: null,
      stdout: '',
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(existsSync(marker)).toBe(false);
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
