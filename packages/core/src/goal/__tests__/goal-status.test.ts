/**
 * `cleo goal status` (T13821): drafted goals come from their goal.yaml; the
 * live run comes only from `cleo-goal status --json` (an unknown schema
 * version is refused); a missing bin reports `not-installed` with the install
 * commands; a matching run file supplies only the clock for linked criteria.
 *
 * @task T13821
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../../store/sqlite.js';
import { draftedGoals, goalStatus } from '../status.js';

let base: string;
let root: string;
let bin: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cleo-goal-status-'));
  root = join(base, 'project');
  bin = join(base, 'bin');
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function goal(slug: string, yaml: string, store = '.opencode/goals'): void {
  const dir = join(root, store, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'goal.yaml'), yaml);
  // A runtime-internal file CLEO must never read.
  writeFileSync(join(dir, 'run.json'), '{"status":"from-run-json"}');
}

/** A fake `cleo-goal` bin answering `status --json` with `body`. */
function fakeBin(body: object): void {
  const path = join(bin, 'cleo-goal');
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(body)}'\n`);
  chmodSync(path, 0o755);
}

const LIVE = {
  schemaVersion: 1,
  goal: 'ship-a',
  runId: 'r1',
  title: 'Ship A',
  status: 'running',
  turn: 4,
  reason: null,
  criteria: [],
  proven: 1,
  total: 3,
  budget: { ratio: 0.2, parts: [] },
  verdict: null,
  blocker: null,
  updatedAt: 1700000000000,
};

describe('goalStatus (T13821)', () => {
  beforeEach(() => {
    goal(
      'ship-a',
      [
        'schema: goal/v1',
        'id: ship-a',
        'title: Ship A',
        'cleo: {tasks: [T1, {id: T2}]}',
        'criteria:',
        '  - {id: C1, statement: s, essential: true, check: {kind: verifier, ask: q}, proves: ["T3#AC1"]}',
        '',
      ].join('\n'),
    );
    goal('later', 'schema: goal/v1\nid: later\ntitle: Later\ncleo: {tasks: [T9]}\n');
  });

  it('T16670 compares only the selected running goal using its proof links, never the working draft', async () => {
    const ref = 'T3#aaaaaaaa-1111-4111-8111-111111111111';
    const live = { ...LIVE, cleo: { goal: [{ statement: 'Old', proves: [ref] }] } };
    writeFileSync(
      join(root, '.opencode', 'goals', 'ship-a', 'run.json'),
      JSON.stringify({
        runId: LIVE.runId,
        status: 'aborted',
        createdAt: LIVE.updatedAt - 2000,
        updatedAt: LIVE.updatedAt,
        turn: 0,
        criteria: {},
      }),
    );
    fakeBin(live);
    try {
      const opts = { projectRoot: root, env: { PATH: bin } };
      expect(await goalStatus({ ...opts, taskId: 'T3' })).toMatchObject({
        success: true,
        data: { live, criterionChanges: expect.stringContaining(`1 missing (${ref})`) },
      });
      expect(await goalStatus({ ...opts, taskId: 'T9' })).not.toHaveProperty(
        'data.criterionChanges',
      );
      fakeBin({ ...live, status: 'complete' });
      expect(await goalStatus(opts)).not.toHaveProperty('data.criterionChanges');
    } finally {
      closeDb();
    }
  });

  it('drafted goals list the tasks from cleo.tasks and proves', async () => {
    expect(await draftedGoals(root)).toEqual([
      { slug: 'later', title: 'Later', tasks: ['T9'] },
      { slug: 'ship-a', title: 'Ship A', tasks: ['T1', 'T2', 'T3'] },
    ]);
  });

  it('finds a .cleo draft and its live run for the primary, additional and proves-only tasks', async () => {
    goal(
      'ship-a',
      'title: Current\ncleo: {tasks: [{id: T366}, {id: T364}, {id: T365}]}\ncriteria: [{proves: ["T360#AC1"]}]',
      '.cleo/goals',
    );
    fakeBin(LIVE);
    const status = (taskId: string) =>
      goalStatus({ projectRoot: root, taskId, env: { PATH: bin } });
    for (const taskId of ['T366', 'T364', 'T365', 'T360']) {
      expect(await status(taskId)).toMatchObject({
        success: true,
        data: { goals: [{ slug: 'ship-a', title: 'Current' }], live: LIVE },
      });
    }
    expect(await status('T1')).toMatchObject({ data: { goals: [], live: null } });
    expect((await draftedGoals(root)).map((g) => g.slug)).toEqual(['later', 'ship-a']);
  });

  it('uses the configured store before legacy goals, including when pinned to the legacy store', async () => {
    goal('ignored', 'title: Wrong store', '.cleo/goals');
    goal('ship-a', 'title: Pinned\ncleo: {tasks: [T42]}', 'custom/goals');
    const config = join(root, '.cleo/goal-store.json');
    writeFileSync(config, JSON.stringify({ goalsDir: 'custom/goals' }));
    expect(await draftedGoals(root)).toEqual([
      { slug: 'later', title: 'Later', tasks: ['T9'] },
      { slug: 'ship-a', title: 'Pinned', tasks: ['T42'] },
    ]);
    writeFileSync(config, JSON.stringify({ goalsDir: '.opencode/goals' }));
    expect((await draftedGoals(root)).map((g) => g.slug)).toEqual(['later', 'ship-a']);
  });

  it('does not attach a legacy draft to a current run missing its contract', async () => {
    const dir = join(root, '.cleo/goals/ship-a');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'run.json'), '{}');
    expect((await draftedGoals(root)).map((g) => g.slug)).toEqual(['later']);
  });

  it('refuses a store outside the project', async () => {
    mkdirSync(join(root, '.cleo'));
    writeFileSync(join(root, '.cleo/goal-store.json'), JSON.stringify({ goalsDir: '../other' }));
    expect(await goalStatus({ projectRoot: root })).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
  });

  it('does not read a linked contract outside the project', async () => {
    const dir = join(root, '.cleo/goals/linked');
    mkdirSync(dir, { recursive: true });
    const other = join(base, 'outside.yaml');
    writeFileSync(other, 'title: Outside\ncleo: {tasks: [T99]}');
    symlinkSync(other, join(dir, 'goal.yaml'));
    expect(await draftedGoals(root)).toContainEqual({
      slug: 'linked',
      title: null,
      tasks: [],
      problem: expect.any(String),
    });
  });

  it('reads the live run only through cleo-goal status --json; --task scopes it', async () => {
    fakeBin(LIVE);
    const r = await goalStatus({ projectRoot: root, env: { PATH: bin } });
    if (!r.success) throw new Error(r.error.message);
    expect(r.data.runtime).toBe('installed');
    expect(r.data.live).toEqual(LIVE);
    expect(JSON.stringify(r.data)).not.toContain('from-run-json');
    const scoped = await goalStatus({ projectRoot: root, taskId: 'T9', env: { PATH: bin } });
    if (!scoped.success) throw new Error(scoped.error.message);
    expect(scoped.data.goals.map((g) => g.slug)).toEqual(['later']);
    expect(scoped.data.live).toBeNull();
  });

  it('surfaces the Kimi continuation limit only for a relevant running goal without continuation', async () => {
    const harness = { name: 'kimi', version: null, capabilities: ['record'], continuationLimit: 1 };
    const status = (taskId?: string) =>
      goalStatus({ projectRoot: root, env: { PATH: bin }, taskId });
    fakeBin({ ...LIVE, harness });
    expect(await status()).toMatchObject({
      data: {
        live: { harness },
        continuationWarning: expect.stringMatching(/Kimi.*ship-a.*only once.*prompt/),
      },
    });
    expect(await status('T9')).not.toHaveProperty('data.continuationWarning');
    fakeBin({ ...LIVE, harness, status: 'complete' });
    expect(await status()).not.toHaveProperty('data.continuationWarning');
    fakeBin({ ...LIVE, harness: { ...harness, capabilities: ['continuation'] } });
    expect(await status()).not.toHaveProperty('data.continuationWarning');
  });

  it.each([
    'paused',
    'waiting',
    'blocked',
  ])('shows the recorded Kimi refusal while %s', async (status) => {
    const refusal = {
      harness: 'kimi',
      goal: LIVE.goal,
      limit: 3,
      remedy: 'Resume in another harness.',
    };
    fakeBin({ ...LIVE, status, refusal });
    const env = { PATH: bin };
    expect(await goalStatus({ projectRoot: root, env })).toMatchObject({
      data: {
        continuationWarning: expect.stringMatching(/Kimi.*ship-a.*3.*Resume in another harness/),
      },
    });
    expect(await goalStatus({ projectRoot: root, env, taskId: 'T9' })).not.toHaveProperty(
      'data.continuationWarning',
    );
  });

  it('uses the declared Kimi capability when status only includes the harness profile', async () => {
    const harness = {
      name: 'kimi',
      version: null,
      capabilities: ['transcript'],
      continuationLimit: 2,
    };
    fakeBin({ ...LIVE, status: 'paused', harness });
    expect(await goalStatus({ projectRoot: root, env: { PATH: bin } })).toMatchObject({
      data: { continuationWarning: expect.stringMatching(/Kimi.*ship-a.*2.*prompt/) },
    });
  });

  it('calls the continuation unproven until a first Stop has arrived (T16352)', async () => {
    const status = async (extra: object) => {
      fakeBin({ ...LIVE, ...extra });
      const r = await goalStatus({ projectRoot: root, env: { PATH: bin } });
      if (!r.success) throw new Error(r.error.message);
      return r.data;
    };
    const none = (harness: string) => ({ bound: { harness, stops: 0, seen: false } });

    const codex = await status(none('codex'));
    expect(codex.continuationWarning).toMatch(/ship-a is unproven: no Stop from codex.*\/hooks/);
    expect(codex.live?.status).toBe('running');
    const claude = await status(none('claude'));
    expect(claude.continuationWarning).toMatch(/ship-a is unproven: no Stop from claude/);
    expect(claude.continuationWarning).not.toContain('/hooks');

    const quiet = [
      { bound: { harness: 'codex', stops: 1, seen: true } },
      ...['complete', 'failed', 'aborted'].map((s) => ({ ...none('codex'), status: s })),
      { bound: { harness: 'codex' } },
      { bound: null },
      {},
    ];
    for (const extra of quiet)
      expect(await status(extra)).not.toHaveProperty('continuationWarning');
  });

  it('keeps trust, the first Stop and a held goal apart (T16686)', async () => {
    const file = join(base, 'codex', 'hooks.json');
    mkdirSync(dirname(file));
    const Stop = [{ hooks: [{ type: 'command', command: 'cleo hook stop --provider codex' }] }];
    writeFileSync(file, JSON.stringify({ hooks: { Stop } }));
    const trust = (text: string) =>
      writeFileSync(
        join(dirname(file), 'config.toml'),
        `[hooks.state.${JSON.stringify(`${file}:stop:0:0`)}]\n${text}\n[other]\ntrusted_hash = "y"\n`,
      );
    const status = async (stops: number, trusted: 'recorded' | 'awaiting', extra: object = {}) => {
      fakeBin({
        ...LIVE,
        // Bound just now: a goal that is quiet for longer gets a step of its own.
        bound: { harness: 'codex', at: Date.now(), stops, seen: stops > 0 },
        stopHook: { state: 'installed', trust: trusted, file },
        ...extra,
      });
      const r = await goalStatus({ projectRoot: root, env: { PATH: bin } });
      if (!r.success) throw new Error(r.error.message);
      const { continuationWarning: warning, driver } = r.data;
      return { warning, driver };
    };
    const ask = /trust the "cleo hook stop" entry/;

    trust('trusted_hash = "x"');
    const waiting = await status(0, 'recorded');
    expect(waiting.driver?.hook).toBe('installed');
    expect(waiting.warning).toMatch(/no Stop from codex has arrived.*has a trust record.*normal/);
    expect(waiting.warning).not.toMatch(ask);
    expect(waiting.driver).not.toHaveProperty('fix');

    const going = await status(1, 'recorded');
    expect(going.driver?.hook).toBe('delivered');
    expect(going.warning).toBeUndefined();

    // Without a journal line the file is only what the reader sees, so nothing is claimed.
    for (const record of ['', 'trusted_hash = "x"\nenabled = false']) {
      trust(record);
      const untrusted = await status(0, 'awaiting');
      expect(untrusted.warning).toMatch(ask);
      expect(untrusted.warning).not.toContain('has a trust record');
    }

    trust('trusted_hash = "x"');
    const paused = await status(0, 'recorded', { status: 'paused' });
    expect(paused.warning).toBeUndefined();
    expect(paused.driver).toMatchObject({
      driven: 'held',
      line: expect.stringContaining('ship-a is paused, so no host is driving it'),
    });

    // No turn of its session has ended yet: trust is not what is missing.
    const unbound = await status(0, 'recorded', { bound: undefined });
    expect(unbound.warning).toMatch(/is not bound to a session yet.*cleo goal resume ship-a$/);
  });

  it('never calls an unfinished goal running without saying who drives it (T16503)', async () => {
    const env = { PATH: bin };
    fakeBin({ ...LIVE, bound: { harness: 'codex', at: 1700000000000, stops: 0, seen: false } });
    expect(await goalStatus({ projectRoot: root, env })).toMatchObject({
      data: {
        live: { status: 'running' },
        driver: {
          driven: 'unknown',
          lastTurnAt: null,
          quietSince: 1700000000000,
          line: expect.stringContaining('No Stop from codex has arrived since 2023-11-14'),
        },
      },
    });
    fakeBin({ ...LIVE, status: 'waiting' });
    expect(await goalStatus({ projectRoot: root, env })).toMatchObject({
      data: { driver: { driven: 'held', line: expect.stringContaining('ship-a is waiting') } },
    });
    fakeBin({ ...LIVE, status: 'complete' });
    expect(await goalStatus({ projectRoot: root, env })).not.toHaveProperty('data.driver');
  });

  it('refuses a status schema version it does not recognise', async () => {
    fakeBin({ ...LIVE, schemaVersion: 2 });
    const r = await goalStatus({ projectRoot: root, env: { PATH: bin } });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.code).toBe('E_GOAL_RUNTIME_SCHEMA');
  });

  it('a missing bin reports not-installed with the install commands', async () => {
    const r = await goalStatus({ projectRoot: root, env: { PATH: bin } });
    if (!r.success) throw new Error(r.error.message);
    expect(r.data).toMatchObject({
      runtime: 'not-installed',
      install: ['npm i -g @cleocode/goal@latest'],
      live: null,
    });
    expect(r.data.goals).toHaveLength(2);
  });
});
