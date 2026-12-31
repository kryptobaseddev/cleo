/**
 * Goal reads a host serves (T16332): the run's progress and one drafted
 * contract, both read-only.
 *
 * @task T16332
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { goalDraftShow, goalProgress, hostedGoalStatus } from '../read.js';
import { goalStatus } from '../status.js';

// The local report with a field no host contract lists: a host must never get it.
vi.mock('../status.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../status.js')>();
  return {
    ...actual,
    goalStatus: async (...args: Parameters<typeof actual.goalStatus>) => {
      const r = await actual.goalStatus(...args);
      return r.success ? { ...r, data: { ...r.data, driver: { line: 'secret line' } } } : r;
    },
  };
});

let base: string;
let root: string;
let bin: string;

const YAML = [
  'schema: goal/v1',
  'id: ship-a',
  'title: Ship A',
  'cleo: {tasks: [T1]}',
  'criteria:',
  '  - {id: C1, statement: s, essential: true, check: {kind: verifier, ask: q}, proves: ["T3#AC1"]}',
  '',
].join('\n');

const criterion = (id: string, status: string, essential = true) => ({
  id,
  statement: `${id} holds`,
  status,
  essential,
  invariant: false,
  by: 'host',
  detail: 'secret detail',
});

const LIVE = {
  schemaVersion: 1,
  goal: 'ship-a',
  runId: 'r1',
  title: 'Ship A',
  status: 'running',
  turn: 4,
  reason: null,
  criteria: [
    criterion('C1', 'pass'),
    criterion('C2', 'unknown', false),
    criterion('C3', 'fail'),
    criterion('C4', 'unknown'),
  ],
  proven: 1,
  total: 4,
  budget: { ratio: 0.2, parts: [] },
  verdict: { passed: false, lines: ['secret verdict'], turn: 3 },
  blocker: null,
  updatedAt: 1700000000000,
};

/** A fake `cleo-goal` bin answering `status --json` with `body`. */
function fakeBin(body: object): void {
  const path = join(bin, 'cleo-goal');
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(body)}'\n`);
  chmodSync(path, 0o755);
}

async function progress(taskId?: string) {
  const r = await goalProgress({ projectRoot: root, taskId, env: { PATH: bin } });
  if (!r.success) throw new Error(r.error.message);
  return r.data;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cleo-goal-read-'));
  root = join(base, 'project');
  bin = join(base, 'bin');
  mkdirSync(join(root, '.opencode', 'goals', 'ship-a'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, '.opencode', 'goals', 'ship-a', 'goal.yaml'), YAML);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('hostedGoalStatus (T16332)', () => {
  it('keeps all valid drafts when no runtime is installed and skips backup folders', async () => {
    for (const name of ['other', 'ship-a.bak']) {
      const dir = join(root, '.opencode/goals', name);
      mkdirSync(dir);
      writeFileSync(join(dir, 'goal.yaml'), YAML.replaceAll('ship-a', name));
    }
    const result = await goalStatus({ projectRoot: root, env: { PATH: bin }, taskId: 'T1' });
    expect(result).toMatchObject({
      success: true,
      data: {
        runtime: 'not-installed',
        live: null,
        goals: [{ slug: 'other' }, { slug: 'ship-a' }],
      },
    });
  });

  function installReader(full: boolean) {
    // Exercise the installed-package boundary. The aggregate read names a different run.
    fakeBin({ schemaVersion: 1, error: 'the bin should not run' });
    writeFileSync(
      join(bin, 'package.json'),
      JSON.stringify({
        name: '@cleocode/goal',
        type: 'module',
        exports: { './status': './status.js' },
      }),
    );
    writeFileSync(
      join(bin, 'status.js'),
      `
      const a = ${JSON.stringify(LIVE)}
      const b = { ...a, goal: 'other', runId: 'r2' }
      export async function readStatus(root, {slug, env}) {
        if (!slug) return b
        const live = slug === a.goal || env.BOTH
        return {schema:'open-goal.status/v1', slug, state:live?'live':'missing',
          runId:live?(slug === a.goal ? a : b).runId:null, holds:[]}
      }
      ${full ? 'export' : ''} async function readStatusForGoal(root, slug, {env}) {
        if (env.WRONG) return b
        if (env.ARCHIVE) return { ...a, archived:true }
        if (env.DRAFT) return {schemaVersion:1, goal:null, runId:null, status:'none'}
        return slug === a.goal ? a : b
      }
    `,
    );
  }

  it('refuses to hide a live run on older runtimes and redacts the refusal on a host', async () => {
    installReader(false);
    const task = { projectRoot: root, env: { PATH: bin }, taskId: 'T1' };
    expect(await goalStatus(task)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_RUNTIME_FAILED',
        message: expect.stringContaining('ship-a'),
        fix: expect.stringMatching(/^Upgrade CLEO Goal/),
      },
    });
    for (const result of [await hostedGoalStatus(task), await goalProgress(task)]) {
      expect(result).toMatchObject({ success: false, error: { code: 'E_GOAL_RUNTIME_FAILED' } });
      expect(JSON.stringify(result)).not.toMatch(/ship-a|other|secret/);
    }
  });

  it('uses the task run on CLI and host, even when a different goal is current (T16691)', async () => {
    installReader(true);
    const opts = { projectRoot: root, env: { PATH: bin } };
    const task = { ...opts, taskId: 'T3' };
    expect(await goalStatus(opts)).toMatchObject({ data: { live: { runId: 'r2' } } });
    expect(await goalStatus(task)).toMatchObject({ data: { live: LIVE } });
    const hosted = await hostedGoalStatus(task);
    expect(hosted).toMatchObject({ data: { live: { runId: 'r1', proven: 1, total: 4 } } });
    expect(JSON.stringify(hosted)).not.toContain('secret');
    expect(await goalProgress(task)).toMatchObject({ data: { run: { runId: 'r1', next: 'C3' } } });
    expect(await goalProgress({ ...task, env: { ...opts.env, DRAFT: '1' } })).toMatchObject({
      data: { run: null },
    });
    const reused = { ...task, env: { ...opts.env, ARCHIVE: '1' } };
    expect(await goalStatus(reused)).toMatchObject({ data: { live: null } });
    expect(await hostedGoalStatus(reused)).toMatchObject({ data: { live: null } });
    expect(await goalProgress(reused)).toMatchObject({ data: { run: null } });
    expect(await goalStatus({ ...task, env: { ...opts.env, WRONG: '1' } })).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_RUNTIME_FAILED' },
    });
    const other = join(root, '.opencode', 'goals', 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'goal.yaml'), YAML.replaceAll('ship-a', 'other'));
    expect(await goalProgress(task)).toMatchObject({ data: { run: { runId: 'r1' } } });
    expect(await goalProgress({ ...task, env: { ...opts.env, BOTH: '1' } })).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_AMBIGUOUS' },
    });
    expect(readdirSync(other)).toEqual(['goal.yaml']);
    expect(readdirSync(join(root, '.opencode/goals/ship-a'))).toEqual(['goal.yaml']);
  });

  it('leaves out check output and fields the contract does not list, which the local status keeps', async () => {
    const bound = {
      harness: 'claude',
      sessionID: 'secret session',
      at: 1,
      stops: 2,
      seen: true,
      note: 'secret note',
    };
    const recovery = {
      reason: 'legacy-verify-start',
      since: null,
      note: 'left verifying',
      resume: '/goal resume ship-a',
      abort: '/goal abort ship-a',
    };
    fakeBin({ ...LIVE, priority: 'high', bound, recovery });
    const opts = { projectRoot: root, env: { PATH: bin } };
    const hosted = await hostedGoalStatus(opts);
    expect(hosted).toMatchObject({
      success: true,
      data: {
        runtime: 'installed',
        goals: [{ slug: 'ship-a' }],
        live: {
          goal: 'ship-a',
          criteria: [{ id: 'C1', status: 'pass', by: 'host' }, {}, {}, {}],
          verdict: { passed: false, turn: 3 },
          priority: 'high',
          recovery,
          budget: LIVE.budget,
        },
      },
    });
    expect(hosted).toHaveProperty('data.live.bound', { harness: 'claude', stops: 2, seen: true });
    expect(JSON.stringify(hosted)).not.toMatch(/secret|"detail"|"lines"|sessionID/);
    expect(hosted).not.toHaveProperty('data.driver');
    expect(await goalStatus(opts)).toMatchObject({
      data: {
        driver: { line: 'secret line' },
        live: {
          criteria: [{ detail: 'secret detail' }, {}, {}, {}],
          verdict: { lines: ['secret verdict'] },
          bound,
        },
      },
    });
  });
});

describe('goalProgress (T16332)', () => {
  it('names the tasks served, every criterion state and the first essential one open', async () => {
    fakeBin(LIVE);
    const { runtime, run } = await progress();
    expect(runtime).toBe('installed');
    expect(run).toMatchObject({
      goal: 'ship-a',
      runId: 'r1',
      tasks: ['T1', 'T3'],
      proven: 1,
      total: 4,
      next: 'C3',
      budgetRatio: 0.2,
    });
    expect(run?.criteria.map((c) => [c.id, c.status])).toEqual([
      ['C1', 'pass'],
      ['C2', 'unknown'],
      ['C3', 'fail'],
      ['C4', 'unknown'],
    ]);
    expect(JSON.stringify(run)).not.toContain('secret');
  });

  it('says when nothing proves yet that the harness continues the run', async () => {
    fakeBin({ ...LIVE, bound: { harness: 'claude', stops: 0, seen: false } });
    expect((await progress()).continuationWarning).toMatch(/ship-a is unproven: no Stop/);
    fakeBin({ ...LIVE, bound: { harness: 'claude', stops: 1, seen: true } });
    expect(await progress()).not.toHaveProperty('continuationWarning');
  });

  it('gives an ended run no next step', async () => {
    fakeBin({ ...LIVE, status: 'aborted' });
    expect((await progress()).run).toMatchObject({ status: 'aborted', next: null });
  });

  it('is null for a task the run does not serve, for no goal, and without a runtime', async () => {
    expect(await progress()).toEqual({ runtime: 'not-installed', run: null });
    fakeBin(LIVE);
    expect((await progress('T9')).run).toBeNull();
    expect((await progress('T3')).run?.goal).toBe('ship-a');
    fakeBin({ ...LIVE, goal: null, runId: null, status: 'none' });
    expect((await progress()).run).toBeNull();
  });

  it('passes on the refusal of an unknown status schema', async () => {
    fakeBin({ ...LIVE, schemaVersion: 99 });
    const r = await goalProgress({ projectRoot: root, env: { PATH: bin } });
    expect(r).toMatchObject({ success: false, error: { code: 'E_GOAL_RUNTIME_SCHEMA' } });
  });
});

describe('goalDraftShow (T16332)', () => {
  it('returns the lock, tasks and issues of a draft and writes nothing', async () => {
    const dir = join(root, '.opencode', 'goals', 'ship-a');
    const r = await goalDraftShow({ projectRoot: root, slug: 'ship-a' });
    if (!r.success) throw new Error(r.error.message);
    expect(r.data).toMatchObject({ slug: 'ship-a', tasks: ['T1', 'T3'], contract: null });
    expect(r.data.lock).toMatch(/^[0-9a-f]{64}$/);
    expect(r.data.issues.some((i) => i.level === 'error')).toBe(true);
    expect(readdirSync(dir)).toEqual(['goal.yaml']);
  });

  it('reads the draft that goal start would: .cleo/goals or the configured store first', async () => {
    const put = (store: string, title: string): void => {
      mkdirSync(join(root, store, 'ship-a'), { recursive: true });
      writeFileSync(join(root, store, 'ship-a', 'goal.yaml'), YAML.replace('Ship A', title));
    };
    const lock = async (): Promise<string> => {
      const r = await goalDraftShow({ projectRoot: root, slug: 'ship-a' });
      if (!r.success) throw new Error(r.error.message);
      return r.data.lock;
    };
    const sha = (title: string) =>
      createHash('sha256').update(YAML.replace('Ship A', title)).digest('hex');
    put('.cleo/goals', 'Current');
    expect(await lock()).toBe(sha('Current'));
    put('custom/goals', 'Pinned');
    writeFileSync(join(root, '.cleo', 'goal-store.json'), '{"goalsDir":"custom/goals"}');
    expect(await lock()).toBe(sha('Pinned'));
  });

  it('refuses an unreadable store without saying why', async () => {
    mkdirSync(join(root, '.cleo'));
    writeFileSync(join(root, '.cleo', 'goal-store.json'), 'hunter2');
    const opts = { projectRoot: root, env: { PATH: bin } };
    for (const r of [
      await hostedGoalStatus(opts),
      await goalProgress(opts),
      await goalDraftShow({ projectRoot: root, slug: 'ship-a' }),
    ]) {
      expect(r).toMatchObject({ success: false, error: { code: 'E_VALIDATION' } });
      expect(JSON.stringify(r)).not.toMatch(/hunter2|cleo-goal-read-/);
    }
  });

  it('gives the code of a runtime failure, not its output or the path it names', async () => {
    writeFileSync(join(bin, 'cleo-goal'), '#!/bin/sh\necho hunter2 >&2\nexit 2\n');
    chmodSync(join(bin, 'cleo-goal'), 0o755);
    const opts = { projectRoot: root, env: { PATH: bin } };
    expect(JSON.stringify(await goalStatus(opts))).toMatch(/hunter2/);
    for (const r of [await hostedGoalStatus(opts), await goalProgress(opts)]) {
      expect(r).toMatchObject({ success: false, error: { code: 'E_GOAL_RUNTIME_USAGE' } });
      expect(JSON.stringify(r)).not.toMatch(/hunter2|cleo-goal-read-/);
    }
  });

  it('refuses an unknown slug and one that is a path', async () => {
    writeFileSync(join(root, 'goal.yaml'), YAML);
    for (const slug of ['nope', '../..', '../goals/ship-a', '']) {
      const r = await goalDraftShow({ projectRoot: root, slug });
      expect(r, slug).toMatchObject({ success: false, error: { code: 'E_NOT_FOUND' } });
    }
  });

  // Does not parse as YAML, so a parse error would quote it.
  const ENV = 'TOKEN: "hunter2\n  - ]: {';
  it.each([
    ['a file outside the project', () => join(base, 'outside.env'), ENV],
    ['a file elsewhere in the project', () => join(root, 'inside.env'), ENV],
    [
      'a contract elsewhere in the project',
      () => join(root, 'other.yaml'),
      YAML.replace('Ship A', 'hunter2'),
    ],
  ])('neither read shows %s through a linked goal.yaml', async (_name, target, text) => {
    writeFileSync(target(), text);
    mkdirSync(join(root, '.opencode', 'goals', 'linked'));
    symlinkSync(target(), join(root, '.opencode', 'goals', 'linked', 'goal.yaml'));
    const status = await hostedGoalStatus({ projectRoot: root, env: { PATH: bin } });
    expect(status).toMatchObject({
      success: true,
      data: {
        goals: [
          { slug: 'linked', title: null, tasks: [], problem: 'goal.yaml cannot be read' },
          { slug: 'ship-a', tasks: ['T1', 'T3'] },
        ],
      },
    });
    const show = await goalDraftShow({ projectRoot: root, slug: 'linked' });
    expect(show).toMatchObject({ success: false, error: { code: 'E_NOT_FOUND' } });
    expect(JSON.stringify([status, show])).not.toMatch(/TOKEN|hunter2|cleo-goal-read-/);
  });

  it('shows nothing through a linked goals folder', async () => {
    const goals = join(root, '.opencode', 'goals');
    renameSync(goals, join(base, 'goals'));
    symlinkSync(join(base, 'goals'), goals);
    const show = await goalDraftShow({ projectRoot: root, slug: 'ship-a' });
    expect(show).toMatchObject({ success: false, error: { code: 'E_VALIDATION' } });
  });
});
