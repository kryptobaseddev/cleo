/**
 * The store's full copy of a goal (T16589): every byte in, every byte back.
 *
 * @task T16589
 */

import { type SpawnSyncOptions, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readProcessEntry, TERMINAL_KEY_SOURCES } from '../../sessions/terminal-identity.js';
import { seedTasks } from '../../store/__tests__/test-db-helper.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { acquireLock } from '../../store/lock.js';
import { tasksGoal, tasksGoalFile } from '../../store/schema/goal.js';
import { bindTerminalToSession } from '../../store/session-store.js';
import { closeDb, getDb } from '../../store/sqlite.js';
import { createBackup } from '../../system/backup.js';
import { checkGoalStopHooks } from '../../system/health.js';
import { taskShow } from '../../tasks/show.js';
import { copyGoals, copyGoalsEverywhere, isGoalStored, restoreGoal } from '../copy.js';
import {
  copyGoalsNow,
  copyHolder,
  goalCopyLock,
  hasLostFolder,
  storeMark,
  unreadGoals,
} from '../copy-stamp.js';
import { currentGoal, goalTexts, listOpenGoals, sessionGoalHook } from '../current.js';
import { endGoal, markEndsShown } from '../end.js';
import { noteSession } from '../harness-goal.js';
import { resumeGoal } from '../resume.js';
import { goalRowId, minuteOf } from '../run-file.js';
import { readResumeGoal } from '../runtime.js';
import { getActiveGoal, getGoalById, listGoals } from '../store.js';

/** Upper bound on a blocking child of this process, where a test shortens CLEO's own. */
const limit = vi.hoisted(() => ({ ms: Number.POSITIVE_INFINITY }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const spawnSync = (file: string, args: string[], options: SpawnSyncOptions = {}) =>
    real.spawnSync(file, args, {
      ...options,
      ...(options.timeout && { timeout: Math.min(options.timeout, limit.ms) }),
    });
  return { ...real, spawnSync };
});

const OWNER_TEXT = 'Make the shop fast: "really" fast,\n  not just faster. Ünïcode & all.';
const YAML = [
  'schema: goal/v1',
  'id: ship-a',
  'title: Ship A',
  `intent: {verbatim: ${JSON.stringify(OWNER_TEXT)}}`,
  'outcome: The shop answers in 100 ms.',
  'non_goals: [A new design]',
  'cleo: {tasks: [T1]}',
  'criteria:',
  '  - {id: C1, statement: It is fast., check: {kind: verifier, ask: q}, proves: ["T3#AC1"]}',
  '  - {id: C2, statement: It is safe., check: {kind: verifier, ask: q}}',
  '',
].join('\n');

const RUN = {
  version: 1,
  slug: 'ship-a',
  title: 'Ship A',
  runId: 'aaaaaaaaaaaa',
  revision: 3,
  status: 'running',
  createdAt: 1700000000000,
  updatedAt: 1700000001000,
  turn: 4,
  sessionID: 'native-1',
  bound: { harness: 'claude', sessionID: 'native-1', at: 1 },
  criteria: { C1: { status: 'pass' }, C2: { status: 'unknown' } },
  progress: { note: 'half way', next: 'Measure the cart', at: 1, turn: 4 },
};
const SECOND = 'bbbbbbbbbbbb';
/** A caller without a session or an agent id. */
const NOBODY = { sessionId: null, agentId: null };

/**
 * A stand-in for the runtime: `export --json --slug` as open-goal 0.14 answers it,
 * and the head, `import <file>` and `takeover` of 0.15, which is not released yet.
 */
const RUNTIME = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const { createHash } = require('node:crypto');
const [verb, ...args] = process.argv.slice(2);
fs.appendFileSync(process.env.GOAL_TRACE, verb + '\\n');
const raw = (file) => {
  const data = fs.readFileSync(file);
  return { base64: data.toString('base64'), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
};
const primaryNames = ['decisions.jsonl', 'goal.yaml', 'ledger.jsonl', 'run.json'];
if (verb === 'export') {
  const slug = args[2], goals = [];
  for (const [rootKind, rel] of [['canonical', '.cleo/goals'], ['legacy', '.opencode/goals'], ['canonical-archive', '.cleo/goals-archive']]) {
    const dir = path.join(rel, slug);
    if (!fs.existsSync(path.join(dir, 'goal.yaml'))) continue;
    const primary = Object.fromEntries(primaryNames.map((n) => [n, fs.existsSync(path.join(dir, n)) ? raw(path.join(dir, n)) : null]));
    const files = [];
    const walk = (sub) => {
      for (const e of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
        const p = sub ? sub + '/' + e.name : e.name;
        if (e.isSymbolicLink()) files.push({ path: p, symlink: fs.readlinkSync(path.join(dir, p)) });
        else if (e.isDirectory()) walk(p);
        else if (!primaryNames.includes(p)) files.push({ path: p, ...raw(path.join(dir, p)) });
      }
    };
    walk('');
    const endedBy = process.env.GOAL_ENDED_BY ?? null, damage = process.env.GOAL_DAMAGE ?? null;
    const ran = primary['run.json'] !== null;
    const head = ran ? { endedBy, endReason: endedBy && 'why it ended', damage, dir } : undefined;
    goals.push({ slug, rootKind, dir, primary, files, head });
  }
  process.stdout.write(JSON.stringify({ schemaVersion: 1, format: 'cleo-goal-export', scope: { slug }, roots: [], goals }));
} else if (verb === 'import') {
  for (const goal of JSON.parse(fs.readFileSync(args[0], 'utf8')).goals) {
    const held = path.join(goal.dir, 'run.json');
    const incoming = JSON.parse(Buffer.from(goal.primary['run.json'].base64, 'base64'));
    const there = fs.existsSync(held) ? JSON.parse(fs.readFileSync(held)) : incoming;
    if (there.runId !== incoming.runId || there.revision > incoming.revision) {
      process.stderr.write('E_IMPORT_NEWER: the project holds a newer revision');
      process.exit(1);
    }
    const all = [...goal.files, ...Object.entries(goal.primary).filter(([, f]) => f).map(([p, f]) => ({ path: p, ...f }))];
    for (const f of all) {
      const target = path.join(goal.dir, f.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (f.symlink) fs.symlinkSync(f.symlink, target);
      else fs.writeFileSync(target, Buffer.from(f.base64, 'base64'));
    }
  }
} else if (verb === 'takeover') {
  const named = (flag) => args[args.indexOf(flag) + 1];
  const file = path.join(named('--project'), '.cleo/goals', args[0], 'run.json');
  const run = JSON.parse(fs.readFileSync(file));
  if (process.env.GOAL_CALLER_UNKNOWN && !args.includes('--harness')) {
    console.log(JSON.stringify({ ok: false, code: 'E_TAKEOVER_CALLER', reason: 'cannot tell which harness this is; add --harness <claude|codex>' }));
    process.exit(1);
  }
  const from = args.includes('--from') ? named('--from') : null;
  if (process.env.GOAL_HOLDER_LIVE && from !== run.bound.sessionID) {
    const reason = 'claude session ' + run.bound.sessionID + ' may still be working. If that session has ended, or you mean to replace it: cleo-goal takeover ' + args[0] + ' --from ' + run.bound.sessionID;
    console.log(JSON.stringify({ ok: false, code: 'E_TAKEOVER_HOLDER_LIVE', reason, holder: run.bound }));
    process.exit(1);
  }
  run.bound = { harness: 'claude', ...run.bound, sessionID: 'native-2' };
  run.bound.harness = process.env.GOAL_HARNESS ?? run.bound.harness;
  run.revision++;
  fs.writeFileSync(file, JSON.stringify(run));
  const more = process.env.GOAL_HANDOVER ? JSON.parse(fs.readFileSync(process.env.GOAL_HANDOVER)) : {};
  console.log(JSON.stringify({ ok: true, slug: args[0], runId: run.runId, next: 'Go on', ...more }));
}
`;

let root: string;
let goal: string;
/** The row of the goal folder in the main checkout. */
let ID: string;
let bin: string;

const put = (path: string, body: string | Buffer): void => {
  mkdirSync(dirname(join(goal, path)), { recursive: true });
  writeFileSync(join(goal, path), body);
};
const putRun = (over: object = {}): void => put('run.json', JSON.stringify({ ...RUN, ...over }));
const folder = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(goal, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [
        path.slice(goal.length + 1),
        createHash('sha256').update(readFileSync(path)).digest('hex'),
      ]),
  );
const rowId = (runId = RUN.runId, folder = goal): string => goalRowId('ship-a', runId, folder);
const stored = async (id = ID) => {
  const row = await getGoalById(id, root);
  if (!row) throw new Error('no stored goal');
  return row;
};
const ledgerParts = async () =>
  (await getDb(root))
    .select({ id: tasksGoalFile.id, sha256: tasksGoalFile.sha256 })
    .from(tasksGoalFile)
    .where(eq(tasksGoalFile.path, 'ledger.jsonl'))
    .all();

const calls = (): string[] =>
  existsSync(join(bin, 'trace')) ? readFileSync(join(bin, 'trace'), 'utf8').trim().split('\n') : [];

/** Claude Code's Stop hook of CLEO, as `cleo goal start` leaves it in the checkout of a goal. */
function wireClaude(at: string): void {
  mkdirSync(join(at, '.claude'), { recursive: true });
  const Stop = [{ hooks: [{ type: 'command', command: 'cleo hook stop' }] }];
  writeFileSync(join(at, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop } }));
}

/** Another git worktree of the project, which holds the goal instead of the main checkout. */
function moveToWorktree(): { linked: string; there: string } {
  const linked = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-linked-')));
  const meta = join(root, '.git', 'worktrees', 'linked');
  mkdirSync(meta, { recursive: true });
  writeFileSync(join(meta, 'commondir'), '../..\n');
  writeFileSync(join(meta, 'gitdir'), `${join(linked, '.git')}\n`);
  writeFileSync(join(linked, '.git'), `gitdir: ${meta}\n`);
  writeFileSync(
    join(root, '.cleo', 'project-info.json'),
    JSON.stringify({ projectId: 'b4dc1054-2283-40e9-9adf-534bb17791be' }),
  );
  const there = join(linked, '.cleo', 'goals', 'ship-a');
  mkdirSync(dirname(there), { recursive: true });
  renameSync(goal, there);
  wireClaude(linked);
  return { linked, there };
}

/** Goal folders that begin so: the name of an adopted goal ends in a digest of its text. */
const goalsNamed = (start: string): string[] => {
  const folder = join(root, '.cleo', 'goals');
  return existsSync(folder) ? readdirSync(folder).filter((name) => name.startsWith(start)) : [];
};

const lineOf = async (): Promise<string> => {
  const shown = await currentGoal(root);
  if (!shown || !('line' in shown) || !shown.line) throw new Error('no goal line');
  return shown.line;
};

beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-copy-')));
  bin = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-bin-')));
  writeFileSync(join(bin, 'cleo-goal'), RUNTIME, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  vi.stubEnv('GOAL_TRACE', join(bin, 'trace'));
  goal = join(root, '.cleo', 'goals', 'ship-a');
  ID = rowId();
  wireClaude(root);
  put('goal.yaml', YAML);
  putRun();
  put('ledger.jsonl', `${'x'.repeat(99)}\n`.repeat(1500));
  put('evidence/aaaaaaaaaaaa/shot.bin', Buffer.from([0, 255, 128, 10, 13, 0]));
  put('evidence/aaaaaaaaaaaa/empty.txt', '');
});

afterEach(() => {
  limit.ms = Number.POSITIVE_INFINITY;
  closeDb();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

describe('goal copy (T16589)', () => {
  it('gives a deleted goal folder back byte for byte, through the runtime', async () => {
    const before = folder();
    expect(await copyGoals(root)).toEqual([
      { slug: 'ship-a', id: ID, state: 'stored', notStored: [], kept: [] },
    ]);
    rmSync(goal, { recursive: true });
    closeDb();
    expect(await restoreGoal(ID, root)).toMatchObject({
      success: true,
      data: { dir: goal, notStored: [] },
    });
    expect(folder()).toEqual(before);
    expect(calls()).toEqual(['export', 'import']);
  });

  it('keeps the owner text word for word, the tasks, each criterion and the holder', async () => {
    await copyGoals(root);
    expect(await stored()).toMatchObject({
      title: 'Ship A',
      intent: OWNER_TEXT,
      status: 'active',
      turnsUsed: 4,
      revision: 1,
      goalKind: { kind: 'contract', slug: 'ship-a', runId: 'aaaaaaaaaaaa', tasks: ['T1', 'T3'] },
      run: {
        status: 'running',
        engineRevision: 3,
        harness: 'claude',
        harnessSessionId: 'native-1',
        next: 'Measure the cart',
        criteria: [
          { id: 'C1', statement: 'It is fast.', status: 'pass' },
          { id: 'C2', statement: 'It is safe.', status: 'unknown' },
        ],
      },
    });
    // It belongs to the harness that drives it, not to a caller without a session.
    expect(await getActiveGoal(root, NOBODY)).toBeNull();
    expect(await isGoalStored(root, 'ship-a', 'aaaaaaaaaaaa', 3)).toBe(true);
    expect(await isGoalStored(root, 'ship-a', 'aaaaaaaaaaaa', 4)).toBe(false);
    expect(await isGoalStored(root, 'ship-a', SECOND, 1)).toBe(false);
  });

  it('asks the runtime nothing for an unchanged goal, and rewrites only the end of a grown ledger', async () => {
    await copyGoals(root);
    const first = await ledgerParts();
    expect(first).toHaveLength(3);
    expect(await copyGoals(root)).toEqual([]);
    expect(calls()).toEqual(['export']);
    appendFileSync(join(goal, 'ledger.jsonl'), 'one more line\n');
    putRun({ revision: 4 });
    await copyGoals(root);
    expect((await stored()).revision).toBe(2);
    const second = await ledgerParts();
    expect(second.slice(0, 2)).toEqual(first.slice(0, 2));
    expect(second[2]).not.toEqual(first[2]);
  });

  it('never replaces a later state with an earlier one, in the store or on disk', async () => {
    await copyGoals(root);
    putRun({ revision: 2, turn: 1 });
    expect((await copyGoals(root))?.[0]?.state).toBe('older');
    expect((await stored()).turnsUsed).toBe(4);
    putRun({ revision: 9, turn: 8 });
    rmSync(join(goal, 'goal.yaml'));
    // CLEO sees it before anything is handed over.
    expect(await restoreGoal(ID, root)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_FOLDER_TAKEN',
        message: expect.stringMatching(/revision 9 there.*revision 3/),
      },
    });
    expect(calls()).not.toContain('import');
    expect(JSON.parse(readFileSync(join(goal, 'run.json'), 'utf8')).turn).toBe(8);
  });

  it.each(['complete', 'aborted', 'superseded'])('gives no run back that is %s', async (status) => {
    putRun({ status });
    await copyGoals(root);
    rmSync(goal, { recursive: true });
    expect(await restoreGoal(ID, root)).toMatchObject({
      error: { code: 'E_GOAL_FOLDER_TAKEN', message: expect.stringContaining(`run is ${status}`) },
    });
    expect(calls()).toEqual(['export']);
  });

  it('gives no run back that is archived or that a later one replaced', async () => {
    await copyGoals(root);
    const archive = join(root, '.cleo', 'goals-archive', 'ship-a');
    mkdirSync(dirname(archive), { recursive: true });
    renameSync(goal, archive);
    expect(await restoreGoal(ID, root)).toMatchObject({
      error: { code: 'E_GOAL_FOLDER_TAKEN', message: expect.stringContaining(archive) },
    });
    rmSync(archive, { recursive: true });
    put('goal.yaml', YAML);
    putRun({ runId: SECOND, createdAt: RUN.createdAt + 1 });
    await copyGoals(root);
    rmSync(goal, { recursive: true });
    expect(await restoreGoal(ID, root)).toMatchObject({
      error: { message: expect.stringContaining('a later run replaced it') },
    });
    expect(calls()).not.toContain('import');
  });

  it('T16661: checks the current run after a competing restore', async () => {
    await copyGoals(root);
    rmSync(goal, { recursive: true });
    writeFileSync(join(bin, 'cleo-goal'), '#!/bin/sh\necho "ENOTEMPTY: rename" >&2\nexit 1\n');
    const result = await restoreGoal(ID, root);
    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_IMPORT_REFUSED',
        message: 'ENOTEMPTY: rename',
        fix: expect.stringContaining('cleo goal status --open'),
      },
    });
    if (!result.success) expect(result.error.fix).not.toContain('npm i');
  });

  it('says plainly when the runtime cannot import yet', async () => {
    await copyGoals(root);
    rmSync(goal, { recursive: true });
    writeFileSync(join(bin, 'cleo-goal'), '#!/bin/sh\necho usage: a long page >&2\nexit 2\n');
    expect(await restoreGoal(ID, root)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_IMPORT_REFUSED',
        message: expect.stringContaining('cannot import a goal yet: it needs CLEO Goal 0.15.0'),
        fix: expect.stringContaining('npm i -g @cleocode/goal'),
      },
    });
  });

  it('keeps every run of a goal, and a file that is gone from the folder', async () => {
    await copyGoals(root);
    rmSync(join(goal, 'evidence'), { recursive: true });
    putRun({ revision: 4 });
    await copyGoals(root);
    expect((await stored()).files.map((file) => file.path)).toContain(
      'evidence/aaaaaaaaaaaa/shot.bin',
    );
    putRun({ runId: SECOND, revision: 1 });
    await copyGoals(root);
    expect((await stored()).run?.engineRevision).toBe(4);
    expect((await getGoalById(rowId(SECOND), root))?.run?.engineRevision).toBe(1);
  });

  it('keeps the owner text, title, criteria and tasks when no contract can be read', async () => {
    await copyGoals(root);
    put('goal.yaml', 'schema: [');
    putRun({ revision: 4, turn: 5 });
    const [result] = (await copyGoals(root)) ?? [];
    expect(result).toMatchObject({ state: 'stored', kept: ['goal.yaml'] });
    expect(result?.problem).toContain('contract cannot be read');
    expect(await stored()).toMatchObject({
      title: 'Ship A',
      intent: OWNER_TEXT,
      criteria: ['It is fast.', 'It is safe.'],
      turnsUsed: 5,
      goalKind: { tasks: ['T1', 'T3'] },
    });
    // Still behind at the next turn end, without a new copy.
    expect(await copyGoalsNow(root)).toContain('contract cannot be read');
    rmSync(goal, { recursive: true });
    await restoreGoal(ID, root);
    expect(readFileSync(join(goal, 'goal.yaml'), 'utf8')).toBe(YAML);
  });

  it('names both revisions, and keeps the copy, when the export fails later', async () => {
    await copyGoals(root);
    putRun({ revision: 7 });
    writeFileSync(join(bin, 'cleo-goal'), '#!/bin/sh\necho broken >&2\nexit 1\n');
    expect(await copyGoalsNow(root)).toContain('copy behind (stored revision 3, on disk 7)');
    expect(await stored()).toMatchObject({ intent: OWNER_TEXT, run: { engineRevision: 3 } });
  });

  it('judges an amended run by the contract it locked last, never by an edited goal.yaml', async () => {
    const amended = YAML.replace('It is safe.', 'It is safe for all.');
    const lock = createHash('sha256').update(amended).digest('hex');
    put('evidence/aaaaaaaaaaaa/contract.yaml', YAML);
    put(`evidence/aaaaaaaaaaaa/contract-${lock}.yaml`, amended);
    put('goal.yaml', YAML.replace('Ship A', 'Something else'));
    putRun({ lock });
    await copyGoals(root);
    const locked = { title: 'Ship A', criteria: ['It is fast.', 'It is safe for all.'] };
    expect(await stored()).toMatchObject(locked);
    rmSync(join(goal, 'evidence'), { recursive: true });
    putRun({ lock, revision: 4 });
    await copyGoals(root);
    expect(await stored()).toMatchObject({ ...locked, revision: 2 });
  });

  it.each([
    ['ledger.jsonl', 3],
    ['decisions.jsonl', 3],
    ['ledger.jsonl', 9],
  ])('keeps a fuller %s when the one on disk was cut (revision %i)', async (path, revision) => {
    const full = 'one\ntwo\nthree\n';
    put(path, full);
    await copyGoals(root);
    put(path, 'one\n');
    putRun({ revision });
    expect((await copyGoals(root))?.[0]?.kept).toEqual([path]);
    // Emptied and started again: the store keeps the old one and the new one.
    put(path, 'other\n');
    putRun({ revision: revision + 1 });
    expect((await copyGoals(root))?.[0]?.kept).toEqual([path]);
    expect((await stored()).files.filter((file) => file.variantOf === path)).toHaveLength(1);
    rmSync(goal, { recursive: true });
    expect(await restoreGoal(ID, root)).toMatchObject({ data: { otherVersions: [path] } });
    expect(readFileSync(join(goal, path), 'utf8')).toBe(full);
  });

  it('stores only the draft the runtime reads, and each owner text of it', async () => {
    rmSync(join(goal, 'run.json'));
    const legacy = join(root, '.opencode', 'goals', 'ship-a');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'goal.yaml'), YAML.replace('Make the shop', 'Make the old shop'));
    expect((await copyGoals(root))?.map((r) => r.state).sort()).toEqual(['shadowed', 'stored']);
    // The draft that is not copied is named at every turn end, not only once.
    expect(await copyGoalsNow(root)).toContain('.opencode/goals/ship-a is not copied');
    put('goal.yaml', YAML.replace('Make the shop', 'Make the new shop'));
    await copyGoals(root);
    expect((await listGoals(root, NOBODY)).map((row) => row.intent).sort()).toEqual([
      OWNER_TEXT.replace('Make the shop', 'Make the new shop'),
      OWNER_TEXT,
    ]);
  });

  it('ends an earlier run when a new one starts, and not when an archived one is copied later', async () => {
    await copyGoals(root);
    const archive = join(root, '.cleo', 'goals-archive', 'ship-a');
    mkdirSync(dirname(archive), { recursive: true });
    renameSync(goal, archive);
    put('goal.yaml', YAML);
    putRun({ runId: SECOND, revision: 1, createdAt: RUN.createdAt + 1 });
    await copyGoals(root);
    writeFileSync(join(archive, 'run.json'), JSON.stringify({ ...RUN, revision: 5 }));
    await copyGoals(root);
    expect((await stored()).status).toBe('abandoned');
    expect(await stored(rowId(RUN.runId, archive))).toMatchObject({
      status: 'abandoned',
      run: { engineRevision: 5 },
    });
    expect((await getGoalById(rowId(SECOND), root))?.status).toBe('active');
  });

  it('lets two checkouts drive a run each, and ends the earlier one once it is archived', async () => {
    const { linked, there } = moveToWorktree();
    const theirs = rowId(RUN.runId, there);
    try {
      await copyGoals(linked);
      put('goal.yaml', YAML);
      putRun({ runId: SECOND, createdAt: RUN.createdAt + 1 });
      await copyGoals(root);
      expect((await stored(theirs)).status).toBe('active');
      expect((await listOpenGoals(root)).map((row) => row.folder)).toEqual([goal, there]);
      const archive = join(linked, '.cleo', 'goals-archive', 'ship-a');
      mkdirSync(dirname(archive), { recursive: true });
      renameSync(there, archive);
      // Seen in the other checkout's archive before it is copied again.
      expect((await listOpenGoals(root)).map((row) => row.runId)).toEqual([SECOND]);
      await copyGoals(linked);
      expect((await stored(theirs)).status).toBe('abandoned');
      expect((await stored(rowId(SECOND))).status).toBe('active');
      expect((await listOpenGoals(root)).map((row) => row.runId)).toEqual([SECOND]);
    } finally {
      closeDb();
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('orders no run that has no start time', async () => {
    putRun({ createdAt: undefined });
    await copyGoals(root);
    putRun({ runId: SECOND });
    await copyGoals(root);
    expect((await stored()).status).toBe('active');
  });

  it('keeps a row per checkout of one run, each with its own bytes, and shows the longer first', async () => {
    put('ledger.jsonl', 'one\n');
    const { linked, there } = moveToWorktree();
    const theirs = rowId(RUN.runId, there);
    try {
      await copyGoals(linked);
      put('goal.yaml', YAML);
      const mine = JSON.stringify({ ...RUN, turn: 5 });
      put('run.json', mine);
      put('ledger.jsonl', 'one\ntwo\n');
      await copyGoals(root);
      const ledger = async (id: string) =>
        (await stored(id)).files.filter((file) => file.path.startsWith('ledger'));
      expect(await ledger(ID)).toMatchObject([{ bytes: 8 }]);
      expect(await ledger(theirs)).toMatchObject([{ bytes: 4 }]);
      const updatedAt = RUN.updatedAt;
      expect(await listOpenGoals(root)).toMatchObject([
        { folder: goal, revision: 3, updatedAt },
        { folder: there, revision: 3, updatedAt },
      ]);
      expect(await currentGoal(root)).toMatchObject({
        line: expect.stringContaining('1 other open goal, this one in two checkouts'),
      });
      // Both folders are lost, and either row gives its own state back.
      for (const [id, run] of [
        [ID, mine],
        [theirs, JSON.stringify(RUN)],
      ] as const) {
        for (const folder of [goal, there]) rmSync(folder, { recursive: true, force: true });
        expect(await restoreGoal(id, root)).toMatchObject({ success: true, data: { dir: goal } });
        expect(readFileSync(join(goal, 'run.json'), 'utf8')).toBe(run);
      }
    } finally {
      closeDb();
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('keeps files the runtime calls damaged beside the good copy, and gives the good one back', async () => {
    await copyGoals(root);
    const before = folder();
    const damage = 'run.json cannot be read as a run';
    vi.stubEnv('GOAL_DAMAGE', damage);
    put('run.json', '{');
    put('ledger.jsonl', 'broken\n');
    const [result] = (await copyGoals(root)) ?? [];
    expect(result).toMatchObject({ id: ID, state: 'stored' });
    expect(result?.problem).toContain(damage);
    // Also at a later revision, when the run itself can be read.
    putRun({ revision: 9, turn: 9 });
    await copyGoals(root);
    expect(await stored()).toMatchObject({ turnsUsed: 4, run: { engineRevision: 3 } });
    expect(await copyGoalsNow(root)).toContain(damage);
    rmSync(goal, { recursive: true });
    expect(await restoreGoal(ID, root)).toMatchObject({
      data: { otherVersions: ['ledger.jsonl', 'run.json'] },
    });
    expect(folder()).toEqual(before);
  });

  it('hands nothing over when only damaged files were ever stored', async () => {
    vi.stubEnv('GOAL_DAMAGE', 'ledger.jsonl does not hold the start of the run');
    expect(await copyGoals(root)).toMatchObject([{ state: 'stored' }]);
    renameSync(goal, `${goal}-aside`);
    expect(await restoreGoal(ID, root)).toMatchObject({ error: { code: 'E_GOAL_COPY_DAMAGED' } });
    renameSync(`${goal}-aside`, goal);
    // A good export of the same run becomes the copy.
    vi.stubEnv('GOAL_DAMAGE', undefined);
    putRun({ revision: 4 });
    await copyGoals(root);
    const before = folder();
    rmSync(goal, { recursive: true });
    expect(await restoreGoal(ID, root)).toMatchObject({ success: true });
    expect(folder()).toEqual(before);
  });

  it('writes no stored run into a folder that holds another run or another contract', async () => {
    await copyGoals(root);
    const refused = { success: false, error: { code: 'E_GOAL_FOLDER_TAKEN' } };
    putRun({ runId: SECOND });
    expect(await restoreGoal(ID, root)).toMatchObject(refused);
    rmSync(join(goal, 'run.json'));
    put('goal.yaml', YAML.replace('Ship A', 'Something else'));
    expect(await restoreGoal(ID, root)).toMatchObject(refused);
    expect(existsSync(join(goal, 'run.json'))).toBe(false);
    expect(calls()).toEqual(['export']);
  });

  it('restores into the main checkout, and not while a worktree still has the goal', async () => {
    const { linked, there } = moveToWorktree();
    const theirs = rowId(RUN.runId, there);
    const refused = (what: string) => ({
      success: false,
      error: { code: 'E_GOAL_FOLDER_TAKEN', message: expect.stringContaining(`${there} ${what}`) },
    });
    try {
      expect((await copyGoals(linked))?.[0]?.state).toBe('stored');
      expect((await stored(theirs)).goalKind).toMatchObject({ root: linked });
      expect(await restoreGoal(theirs, root)).toMatchObject(refused('still has this goal'));
      // A session can still drive a folder that lost its contract.
      renameSync(join(there, 'goal.yaml'), join(linked, 'goal.yaml'));
      expect(await resumeGoal(root)).toMatchObject(refused('still has this goal'));
      expect(calls()).toEqual(['export']);
      renameSync(join(linked, 'goal.yaml'), join(there, 'goal.yaml'));
      // A newer run that no copy has seen yet: the stored one was replaced.
      writeFileSync(join(there, 'run.json'), JSON.stringify({ ...RUN, runId: SECOND }));
      expect(await restoreGoal(theirs, root)).toMatchObject(refused('still has another run'));
      expect(await listOpenGoals(root)).toMatchObject([{ runId: SECOND, folder: there }]);
      expect(await resumeGoal(root)).toMatchObject({ error: { code: 'E_TAKEOVER_ELSEWHERE' } });
      expect(calls()).toEqual(['export']);
      rmSync(there, { recursive: true });
      expect(await restoreGoal(theirs, linked)).toMatchObject({
        success: true,
        data: { dir: goal },
      });
      expect(existsSync(there)).toBe(false);
      expect(existsSync(join(goal, 'run.json'))).toBe(true);
    } finally {
      closeDb();
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('hands nothing over from a damaged copy', async () => {
    await copyGoals(root);
    (await getDb(root))
      .update(tasksGoalFile)
      .set({ body: Buffer.from('changed') })
      .where(eq(tasksGoalFile.path, 'goal.yaml'))
      .run();
    rmSync(goal, { recursive: true });
    expect(await restoreGoal(ID, root)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_COPY_DAMAGED', message: expect.stringContaining('goal.yaml') },
    });
    expect(existsSync(goal)).toBe(false);
  });

  it('keeps a link as a link, and names a file that is too large instead of cutting it', async () => {
    symlinkSync('/etc/hosts', join(goal, 'notes.txt'));
    const size = 32 * 1024 * 1024 + 1;
    put('evidence/aaaaaaaaaaaa/trace.bin', Buffer.alloc(size));
    const large = { path: 'evidence/aaaaaaaaaaaa/trace.bin', bytes: size };
    expect(await copyGoals(root)).toMatchObject([{ state: 'stored', notStored: [large] }]);
    expect((await stored()).files.find((file) => file.path === 'notes.txt')?.symlink).toBe(
      '/etc/hosts',
    );
    rmSync(goal, { recursive: true });
    expect(await restoreGoal(ID, root)).toMatchObject({ data: { notStored: [large] } });
    expect(existsSync(join(goal, large.path))).toBe(false);
  }, 60_000);

  it('copies the other goals past an unreadable one, which stays marked as changed', async () => {
    const broken = join(root, '.cleo', 'goals', 'broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'goal.yaml'), YAML);
    writeFileSync(join(broken, 'run.json'), '{');
    const bySlug = async () =>
      Object.fromEntries((await copyGoals(root))?.map((r) => [r.slug, r.state]) ?? []);
    expect(await bySlug()).toEqual({ broken: 'failed', 'ship-a': 'stored' });
    expect(await bySlug()).toEqual({ broken: 'failed' });
    expect(await copyGoalsNow(root)).toMatch(/^broken: /);
  });

  it('takes the copy lock of a dead process at once, and names a holder it cannot judge (T16656)', async () => {
    const lock = `${goalCopyLock(root)}.lock`;
    mkdirSync(lock);
    const { ino, birthtimeMs } = statSync(lock);
    const held = { host: hostname(), since: Date.now(), lock: `${ino}:${birthtimeMs}` };
    const note = (holder: object): void =>
      writeFileSync(`${goalCopyLock(root)}.holder.json`, JSON.stringify({ ...held, ...holder }));
    // Alive here, or on another computer: only its age frees the lock.
    for (const holder of [{ pid: process.pid }, { pid: 1, host: 'elsewhere' }]) {
      note(holder);
      expect(await copyGoals(root)).toBeNull();
      expect(copyHolder(root)).toMatchObject({ holder });
      expect(copyHolder(root)?.freeInSeconds).toBeLessThanOrEqual(90);
    }
    const { pid } = spawnSync(process.execPath, ['--version']);
    note({ pid });
    expect((await copyGoals(root))?.[0]?.state).toBe('stored');
    expect(copyHolder(root)).toBeNull();
    // The note goes with its lock, so the next lock cannot match it.
    expect(existsSync(`${goalCopyLock(root)}.holder.json`)).toBe(false);
  });

  it('waits for a copy of another checkout, which does nothing for this one (T16656)', async () => {
    const { linked, there } = moveToWorktree();
    try {
      const release = await acquireLock(goalCopyLock(root));
      const waiting = copyGoals(linked, { wait: 10_000 });
      setTimeout(() => void release(), 500);
      expect((await waiting)?.[0]?.id).toBe(rowId(RUN.runId, there));
    } finally {
      closeDb();
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('leaves the work to a copy that already runs', async () => {
    const release = await acquireLock(goalCopyLock(root));
    try {
      expect(await copyGoals(root)).toBeNull();
      expect(calls()).toEqual([]);
    } finally {
      await release();
    }
    expect((await copyGoals(root))?.[0]?.state).toBe('stored');
  });

  it('puts the newest state into a backup, and copies again into another store file', async () => {
    const { backupId, path } = await createBackup(root);
    const saved = new DatabaseSync(join(path, `cleo.db.${backupId}`), { readOnly: true });
    try {
      expect(saved.prepare('SELECT idempotency_key AS id FROM tasks_goal').all()).toEqual([
        { id: ID },
      ]);
      expect(saved.prepare('SELECT count(*) AS n FROM tasks_goal_file').get()).toMatchObject({
        n: 6,
      });
    } finally {
      saved.close();
    }
    closeDb();
    for (const end of ['', '-wal', '-shm'])
      rmSync(join(root, '.cleo', `cleo.db${end}`), { force: true });
    expect((await copyGoals(root))?.[0]?.state).toBe('stored');
  });

  it.each([
    'budget_limited',
    'backstop_limited',
    'failed',
  ])('keeps a goal open when its run is %s, but never as active', async (status) => {
    putRun({ status });
    await copyGoals(root);
    expect(await stored()).toMatchObject({ status: 'paused', pausedReason: status });
  });
});

describe('the current goal on resume and briefing (T16589)', () => {
  const other = (over: object): void => {
    const dir = join(root, '.cleo', 'goals', 'lead-continuity');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'goal.yaml'), YAML.replace('ship-a', 'lead-continuity'));
    writeFileSync(
      join(dir, 'run.json'),
      JSON.stringify({ ...RUN, slug: 'lead-continuity', runId: 'cccccccccccc', ...over }),
    );
  };

  it('names the goal, its counts, its next step and its holder, stored or not', async () => {
    const shown = {
      status: 'running',
      selection: 'latest-live',
      goal: 'ship-a',
      line: 'OWNER GOAL Ship A | ship-a | 1/2 | claude | cleo goal status',
      proven: 1,
      total: 2,
      counts: { pass: 1, unknown: 1 },
      next: { id: 'C2', status: 'unknown', statement: 'It is safe.' },
    };
    expect(await currentGoal(root)).toMatchObject(shown);
    await copyGoals(root);
    expect(await currentGoal(root)).toMatchObject(shown);
  });

  it.each([
    'budget_limited',
    'backstop_limited',
  ])('keeps a goal whose run is %s, and says that nobody drives it', async (status) => {
    putRun({ status });
    expect(await currentGoal(root)).toMatchObject({
      status,
      goal: 'ship-a',
      line: 'OWNER GOAL Ship A | ship-a | 1/2 | its run is used up, nobody drives it | cleo goal resume ship-a',
    });
  });

  // Before T16692 the goal set last came first, whoever read it: often one that was not theirs.
  it('puts the goal with the newest turn that nobody drives first, and names the others', async () => {
    other({ status: 'budget_limited', createdAt: RUN.createdAt - 1, updatedAt: RUN.updatedAt + 9 });
    expect(await lineOf()).toBe(
      'OWNER GOAL Ship A | lead-continuity | 1/2 | its run is used up, nobody drives it | cleo goal resume lead-continuity | 1 other open goal: ship-a; all: cleo goal status --open',
    );
    // One another session drives right now is not the one to pick up. "cleo goal status" would show
    // that one, since it was written last, so the line names the list.
    other({ createdAt: RUN.createdAt - 1 });
    putRun({ updatedAt: Date.now() });
    expect(await currentGoal(root)).toMatchObject({
      goal: 'lead-continuity',
      status: 'running',
      read: 'cleo goal status --open',
      line: expect.stringMatching(
        /\| lead-continuity \|.* \| cleo goal status --open \| 1 other open goal: ship-a/,
      ),
    });
    // One whose run was aborted comes after both.
    other({ status: 'aborted', updatedAt: RUN.updatedAt + 9 });
    expect(await currentGoal(root)).toMatchObject({ goal: 'ship-a' });
    other({ status: 'budget_limited', createdAt: RUN.createdAt - 1, updatedAt: RUN.updatedAt + 9 });
    putRun();
    expect((await listOpenGoals(root)).map((row) => [row.goal, row.status])).toEqual([
      ['ship-a', 'running'],
      ['lead-continuity', 'budget_limited'],
    ]);
    other({ createdAt: RUN.createdAt + 1, bound: { ...RUN.bound, sessionID: 'native-9' } });
    expect(await currentGoal(root)).toMatchObject({ goal: 'lead-continuity' });
    // T16630: the goal this session holds comes before one set later.
    const holder = { ...process.env, CLAUDE_CODE_SESSION_ID: RUN.bound.sessionID };
    expect(await currentGoal(root, holder)).toMatchObject({
      goal: 'ship-a',
      line: expect.stringContaining('1 other open goal: lead-continuity; all: '),
    });
  });

  it('names the goal of the task in focus before one with a newer turn (T16692)', async () => {
    other({ status: 'budget_limited', updatedAt: RUN.updatedAt + 9 });
    const file = join(root, '.cleo', 'goals', 'lead-continuity', 'goal.yaml');
    writeFileSync(file, readFileSync(file, 'utf8').replace('[T1]', '[T7]').replace('T3#', 'T7#'));
    const accessor = await getTaskAccessor(root);
    await seedTasks(accessor, [{ id: 'T1', title: 'Of ship-a', status: 'pending' }]);
    const id = 'ses_20260929000001_aaaaaa';
    const at = new Date().toISOString();
    await accessor.upsertSingleSession({
      id,
      name: id,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: 'T1', setAt: at },
      startedAt: at,
      lastActivity: at,
    });
    vi.stubEnv('CLEO_SESSION_ID', id);
    expect(await lineOf()).toMatch(/\| ship-a \|.*1 other open goal: lead-continuity; all: /);
    // Of two that serve the task, the one that can go on, though the other has the newer turn.
    other({ status: 'aborted', updatedAt: RUN.updatedAt + 9 });
    expect(await currentGoal(root)).toMatchObject({ goal: 'ship-a' });
    // The goal this session holds itself still comes first.
    other({ bound: { ...RUN.bound, sessionID: 'native-9' } });
    writeFileSync(file, readFileSync(file, 'utf8').replace('[T1]', '[T7]').replace('T3#', 'T7#'));
    const holder = { ...process.env, CLAUDE_CODE_SESSION_ID: 'native-9' };
    expect(await currentGoal(root, holder)).toMatchObject({ goal: 'lead-continuity' });
  });

  it('names as many of many goals as fit, and counts the rest (T16630)', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `goal-number-${String(i).padStart(2, '0')}`);
    for (const slug of many) {
      const dir = join(root, '.cleo', 'goals', slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'goal.yaml'), YAML.replace('ship-a', slug));
      writeFileSync(
        join(dir, 'run.json'),
        JSON.stringify({ ...RUN, slug, runId: slug, createdAt: RUN.createdAt - 1 }),
      );
    }
    const line = await lineOf();
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(768);
    const named = many.filter((slug) => line.includes(slug)).length;
    expect(named).toBeGreaterThan(5);
    expect(line).toContain('| 30 other open goals: goal-number-');
    expect(line).toContain(` and ${30 - named} more; all: cleo goal status --open`);
  });

  it('never shows a goal that is met, given up by the owner or replaced', async () => {
    vi.stubEnv('GOAL_ENDED_BY', 'owner');
    putRun({ status: 'aborted' });
    await copyGoals(root);
    expect(await stored()).toMatchObject({ status: 'abandoned' });
    expect(await currentGoal(root)).toBeNull();
    vi.stubEnv('GOAL_ENDED_BY', undefined);
    for (const status of ['complete', 'superseded']) {
      putRun({ status });
      expect(await currentGoal(root)).toBeNull();
    }
    // Archived, and a later run of the same goal took its place.
    putRun({ status: 'budget_limited' });
    const archive = join(root, '.cleo', 'goals-archive', 'ship-a');
    mkdirSync(dirname(archive), { recursive: true });
    renameSync(goal, archive);
    expect(await currentGoal(root)).toBeNull();
    put('goal.yaml', YAML);
    putRun({ runId: SECOND, createdAt: RUN.createdAt + 1 });
    await copyGoals(root);
    expect((await listOpenGoals(root)).map((row) => row.runId)).toEqual([SECOND]);
  });

  it.each([
    'session-gone',
    'lead',
    'engine',
    'unknown',
    undefined,
  ])('keeps a goal open whose run was aborted, ended by %s', async (endedBy) => {
    vi.stubEnv('GOAL_ENDED_BY', endedBy);
    putRun({ status: 'aborted' });
    const shown = {
      status: 'aborted',
      line: 'OWNER GOAL Ship A | ship-a | 1/2 | its run was aborted, nobody drives it | cleo goal start ship-a; to end it: cleo goal end ship-a',
    };
    expect(await currentGoal(root)).toMatchObject(shown);
    await copyGoals(root);
    expect(await stored()).toMatchObject({ status: 'paused' });
    expect(await currentGoal(root)).toMatchObject(shown);
  });

  it('keeps a goal open whose run is in a state CLEO does not know, and names it', async () => {
    putRun({ status: 'hibernating' });
    await copyGoals(root);
    expect(await stored()).toMatchObject({ status: 'paused' });
    expect(await currentGoal(root)).toMatchObject({
      status: 'unrecognized',
      line: expect.stringContaining('| its run is hibernating, nobody drives it |'),
    });
  });

  it('says why a run stopped, and gives the command that continues it (T16651)', async () => {
    const reason = 'stalled: no change the host could see for 4 turns';
    putRun({ status: 'paused', reason });
    const said = `paused (${reason})`;
    expect(await lineOf()).toContain(`| ${said} | cleo goal resume ship-a`);
    expect(await listOpenGoals(root)).toMatchObject([
      { status: 'paused', state: said, continue: 'cleo goal resume ship-a' },
    ]);
    await copyGoals(root);
    expect((await stored()).run?.reason).toBe(reason);
  });

  it('shows where a split goal came from and what it became, also on its task (T16624)', async () => {
    await seedTasks(await getTaskAccessor(root), [
      { id: 'T1', title: 'Ship A', status: 'pending' },
    ]);
    putRun({
      status: 'paused',
      reason: 'waits for its first session (from ship-all)',
      sessionID: 'unheld:m1',
      bound: undefined,
      harness: { name: 'claude' },
      criteria: {
        C1: { status: 'pass', from: { goal: 'ship-all', run: 'r0', criterion: 'C4' } },
        C2: { status: 'unknown', from: { goal: 'ship-all', run: 'r0', criterion: 'C5' } },
      },
    });
    const waits = 'waits for its first session';
    expect(await lineOf()).toContain(`| ${waits} | cleo goal resume ship-a`);
    expect(await currentGoal(root)).toMatchObject({ from: ['ship-all'] });
    const moves = { from: ['ship-all'], trace: 'cleo trace ship-a' };
    expect(await listOpenGoals(root)).toMatchObject([{ state: waits, harness: null, moves }]);
    await copyGoals(root);
    const shown = async () => {
      const result = await taskShow(root, 'T1');
      return result.success ? result.data.task.goalMoves : result.error;
    };
    expect(await shown()).toEqual([{ goal: 'ship-a', status: 'paused', from: ['ship-all'] }]);
    // Also when its files are gone, and in the answer that brings them back.
    rmSync(goal, { recursive: true });
    expect(await listOpenGoals(root)).toMatchObject([{ status: 'files-missing', moves }]);
    expect(await resumeGoal(root)).toMatchObject({
      success: true,
      data: { restored: true, moves },
    });

    // A goal that was split up is over, and still says what it became.
    putRun({
      revision: 9,
      status: 'superseded',
      became: [
        { move: 'm2', goal: 'ship-b', run: 'r1', criteria: { C1: 'C1' } },
        { move: 'm2', goal: 'ship-c', run: 'r2', criteria: { C2: 'C1' } },
      ],
    });
    await copyGoals(root);
    expect(await listOpenGoals(root)).toEqual([]);
    expect(await shown()).toEqual([
      { goal: 'ship-a', status: 'superseded', became: ['ship-b', 'ship-c'] },
    ]);

    // The archive has a row of its own; the run is still one goal, with its last state.
    putRun({
      revision: 12,
      status: 'complete',
      criteria: { C1: { status: 'pass', from: { goal: 'ship-all' } }, C2: { status: 'pass' } },
    });
    const archive = join(root, '.cleo', 'goals-archive', 'ship-a');
    mkdirSync(dirname(archive), { recursive: true });
    renameSync(goal, archive);
    await copyGoals(root);
    expect(await listGoals(root, NOBODY)).toHaveLength(2);
    expect(await shown()).toEqual([{ goal: 'ship-a', status: 'complete', from: ['ship-all'] }]);
  });

  it('says on the task that a goal was ended, also after its archive was copied (T16685)', async () => {
    await seedTasks(await getTaskAccessor(root), [
      { id: 'T1', title: 'Ship A', status: 'pending' },
    ]);
    putRun({
      status: 'paused',
      criteria: { C1: { status: 'pass', from: { goal: 'ship-all' } }, C2: { status: 'pass' } },
    });
    await copyGoals(root);
    expect(await endGoal(root, { slug: 'ship-a' })).toMatchObject({ success: true });
    const archive = join(root, '.cleo', 'goals-archive', 'ship-a');
    mkdirSync(dirname(archive), { recursive: true });
    renameSync(goal, archive);
    await copyGoals(root);
    expect(await taskShow(root, 'T1')).toMatchObject({
      success: true,
      data: { task: { goalMoves: [{ goal: 'ship-a', status: 'ended', from: ['ship-all'] }] } },
    });
  });

  it('gives the full words of the owner in one read, with and without the files (T16651)', async () => {
    const said = [{ goal: 'ship-a', folder: goal, text: OWNER_TEXT }];
    expect(await listOpenGoals(root)).toMatchObject([{ text: 'cleo goal status --text ship-a' }]);
    expect(await goalTexts(root, 'ship-a')).toEqual(said);
    await copyGoals(root);
    rmSync(goal, { recursive: true });
    expect(await goalTexts(root, 'ship-a')).toEqual(said);
    // A take-over that was killed before it wrote anything leaves it in the list.
    expect(hasLostFolder(root)).toBe(true);
    expect(await listOpenGoals(root)).toMatchObject([
      { status: 'files-missing', continue: 'cleo goal resume ship-a' },
    ]);
    expect(await copyGoalsEverywhere(root, { slug: 'ship-a' })).toMatchObject([
      { slug: 'ship-a', state: 'unchanged' },
    ]);
    expect(await goalTexts(root, 'ship-b')).toEqual([]);
    // An archived goal is not lost.
    putRun({ status: 'complete' });
    const archive = join(root, '.cleo', 'goals-archive');
    put('goal.yaml', YAML);
    mkdirSync(archive);
    renameSync(goal, join(archive, 'ship-a'));
    await copyGoals(root);
    expect(hasLostFolder(root)).toBe(false);
  });

  it('shows the stored state when the files are behind it', async () => {
    putRun({ revision: 9, status: 'paused' });
    await copyGoals(root);
    putRun();
    expect(await currentGoal(root)).toMatchObject({
      status: 'paused',
      selection: 'latest-open',
      line: expect.stringContaining('| its files are behind: revision 3, stored 9 |'),
    });
    putRun({ revision: 9, status: 'complete' });
    await copyGoals(root);
    putRun();
    expect(await currentGoal(root)).toBeNull();
  });

  it('says that a restore was interrupted, and gives the command that finishes it', async () => {
    await copyGoals(root);
    // A folder an import once replaced, and a stage beside a goal that is there, mean nothing.
    mkdirSync(join(root, '.cleo', 'goals-archive', '.replaced', '1', 'ship-a'), {
      recursive: true,
    });
    const stage = join(root, '.cleo', '.goal-import-ready-canonical-1-2-ship-a');
    mkdirSync(stage);
    expect(await lineOf()).toContain('| claude |');
    rmSync(goal, { recursive: true });
    const finish = 'cleo-goal import --finish ship-a';
    expect(await lineOf()).toContain(`| a restore was interrupted, nobody drives it | ${finish}`);
    expect(await resumeGoal(root)).toMatchObject({
      error: { code: 'E_GOAL_RESTORE_INTERRUPTED', fix: finish },
    });
    rmSync(stage, { recursive: true });
    expect(await lineOf()).toContain('| stored, files missing, nobody drives it |');
  });

  it('says when the store has the text of a goal but not its files', async () => {
    await copyGoals(root);
    (await getDb(root)).delete(tasksGoalFile).run();
    rmSync(goal, { recursive: true });
    expect(await lineOf()).toBe(
      'OWNER GOAL Ship A | ship-a | 1/2 | readable here, its files are on another device or in a backup | cleo goal status',
    );
    expect(await listOpenGoals(root)).toMatchObject([{ state: expect.stringContaining('backup') }]);
    expect(await resumeGoal(root)).toMatchObject({ error: { code: 'E_GOAL_FILES_NOT_HERE' } });
  });

  it('says when a project has goals but no runtime', async () => {
    const none = { PATH: '' };
    const state = expect.stringContaining('cleo-goal is not on PATH');
    expect(await currentGoal(root, none)).toMatchObject({ goal: 'ship-a', line: state });
    rmSync(join(goal, 'run.json'));
    expect(await readResumeGoal(root, none)).toMatchObject({ status: 'unknown', state });
  });

  it('never calls a run live when its folder is gone', async () => {
    await copyGoals(root);
    rmSync(join(root, '.cleo', 'goals'), { recursive: true });
    expect(await currentGoal(root)).toMatchObject({
      status: 'files-missing',
      selection: 'latest-open',
      line: 'OWNER GOAL Ship A | ship-a | 1/2 | stored, files missing, nobody drives it | cleo goal resume ship-a',
      proven: 1,
      total: 2,
    });
  });

  it('shortens a long title, leaves a long step out whole, and never drops the line', async () => {
    putRun({
      title: `${'Ä'.repeat(300)}\n`,
      progress: { note: 'n', next: 'y'.repeat(300), at: 1, turn: 4 },
    });
    const line = `OWNER GOAL ${'Ä'.repeat(30)}… | ship-a | 1/2 | claude | cleo goal status`;
    const shown = await currentGoal(root);
    expect(shown).toMatchObject({ goal: 'ship-a', proven: 1, line });
    expect(shown).not.toHaveProperty('step');
    expect(Buffer.byteLength(JSON.stringify({ ...shown, line: undefined }))).toBeLessThanOrEqual(
      384,
    );
    const criteria = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`C${i}`, { status: `state-${i}` }]),
    );
    putRun({ criteria });
    expect(await currentGoal(root)).toMatchObject({
      status: 'running',
      line: expect.stringContaining('| ship-a | 0/60 |'),
    });
  });

  it.each([
    ['one\nother\n', true],
    ['one\n', false],
  ])('of a deleted worktree, lists the ledger %j beside "one, two": %s', async (ledger, listed) => {
    put('ledger.jsonl', ledger);
    const { linked, there } = moveToWorktree();
    try {
      await copyGoals(linked);
      put('goal.yaml', YAML);
      putRun();
      put('ledger.jsonl', 'one\ntwo\n');
      await copyGoals(root);
      const folders = async () => (await listOpenGoals(root)).map((row) => row.folder).sort();
      const both = [goal, there].sort();
      rmSync(there, { recursive: true });
      expect(await folders()).toEqual(listed ? both : [goal]);
      // The same when both folders are gone.
      rmSync(goal, { recursive: true });
      expect(await folders()).toEqual(listed ? both : [goal]);
      const theirs = { slug: 'ship-a', folder: there };
      expect(await resumeGoal(root, theirs)).toMatchObject({ success: listed });
      if (listed) expect(readFileSync(join(goal, 'ledger.jsonl'), 'utf8')).toBe(ledger);
    } finally {
      closeDb();
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('shows a goal of another worktree with the state of its files, and is resumed there only', async () => {
    const { linked, there } = moveToWorktree();
    try {
      await copyGoals(linked);
      writeFileSync(join(there, 'run.json'), JSON.stringify({ ...RUN, revision: 4, turn: 9 }));
      expect(await listOpenGoals(root)).toMatchObject([
        { status: 'running', folder: there, revision: 4 },
      ]);
      expect(await resumeGoal(root)).toMatchObject({
        success: false,
        error: {
          code: 'E_TAKEOVER_ELSEWHERE',
          message: expect.stringContaining(linked),
          fix: `Start a session there: cd ${linked} && cleo goal resume ship-a`,
        },
      });
      expect(calls()).toEqual(['export']);
      expect(await resumeGoal(linked)).toMatchObject({
        success: true,
        data: { dir: there, restored: false },
      });
      expect(existsSync(goal)).toBe(false);
    } finally {
      closeDb();
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('drives a goal in one of two checkouts only when its folder is named and the other is quiet', async () => {
    const { linked, there } = moveToWorktree();
    try {
      await copyGoals(linked);
      put('goal.yaml', YAML);
      putRun();
      expect(await resumeGoal(root, { slug: 'ship-a' })).toMatchObject({
        error: {
          code: 'E_GOAL_AMBIGUOUS',
          message: expect.stringMatching(
            /ship-a in .*\(revision 3, last active 2023.*ship-a in .*\(revision 3/,
          ),
          fix: expect.stringContaining('--folder '),
        },
      });
      const active = JSON.stringify({ ...RUN, updatedAt: Date.now() });
      writeFileSync(join(there, 'run.json'), active);
      const named = { slug: 'ship-a', folder: goal };
      const refused = await resumeGoal(root, named);
      expect(refused).toMatchObject({ error: { code: 'E_GOAL_ACTIVE_ELSEWHERE' } });
      if (!refused.success)
        for (const each of [goal, there]) expect(refused.error.message).toContain(each);
      expect(calls()).not.toContain('takeover');
      writeFileSync(join(there, 'run.json'), JSON.stringify(RUN));
      expect(await resumeGoal(root, named)).toMatchObject({ success: true, data: { dir: goal } });
    } finally {
      closeDb();
      rmSync(linked, { recursive: true, force: true });
    }
  });
});

describe('what a takeover brings along (T16618)', () => {
  it('names the plan, the finished steps and the next one', async () => {
    const plan = '{ref: reader-plan, version: x, task: T1, title: The reader plan}';
    put('goal.yaml', `${YAML}meta: {plan: ${plan}}\n`);
    try {
      expect(await resumeGoal(root)).toMatchObject({
        success: true,
        data: {
          // The document is not in this store; the goal still says which plan it is.
          plans: [{ ref: 'reader-plan', title: 'The reader plan', tasks: ['T1'], state: null }],
          steps: { finished: ['C1'], next: { id: 'C2', statement: 'It is safe.' } },
        },
      });
    } finally {
      closeDb();
    }
  });
});

describe('a goal set in Claude Code itself (T16589)', () => {
  const SESSION = '11111111-2222-4333-8444-555555555555';
  const NEWER = 'Ship the café by "Friday"\nand no later.';
  let config: string;
  let session: string;
  let clock: number;

  const say = (attachment: object): void =>
    appendFileSync(
      session,
      `${JSON.stringify({ type: 'attachment', sessionId: SESSION, timestamp: new Date(clock++).toISOString(), attachment })}\n`,
    );
  const set = (condition: string): void =>
    say({ type: 'goal_status', met: false, sentinel: true, condition });
  const judged = (met: boolean, reason: string, more: object = {}): void =>
    say({ type: 'goal_status', met, condition: OWNER_TEXT, reason, ...more });
  const rows = async () =>
    (await listGoals(root, NOBODY)).filter((row) => row.goalKind.kind === 'harness');

  beforeEach(() => {
    rmSync(goal, { recursive: true });
    clock = Date.now();
    config = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-claude-')));
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    const files = join(config, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(files, { recursive: true });
    session = join(files, `${SESSION}.jsonl`);
    // Text of the session that only quotes such a record is no goal.
    const quoted = JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status' } });
    writeFileSync(
      session,
      `${JSON.stringify({ type: 'user', message: { content: quoted, secret: 'not for the store' } })}\n`,
    );
  });

  afterEach(() => rmSync(config, { recursive: true, force: true }));

  /** The same project in another session, whose file was last written so many hours ago. */
  function another(id: string, hours: number, text: string): void {
    session = join(dirname(session), `${id}.jsonl`);
    clock = Date.now() - hours * 3_600_000;
    const at = new Date(clock);
    writeFileSync(session, '');
    set(text);
    utimesSync(session, at, at);
  }

  it('is stored by the name the list gives it (T16651)', async () => {
    await getDb(root);
    set(OWNER_TEXT);
    const slug = 'claude:11111111';
    expect(await listOpenGoals(root)).toMatchObject([{ goal: slug }]);
    expect(await copyGoalsEverywhere(root, { slug })).toMatchObject([{ slug, state: 'stored' }]);
    expect(await copyGoalsEverywhere(root, { slug })).toMatchObject([{ slug, state: 'unchanged' }]);
    expect(await copyGoalsEverywhere(root, { slug: 'claude:none' })).toEqual([]);
    expect(await rows()).toHaveLength(1);
  });

  it('is one entry for all sessions with the same text, and hides no other goal (T16651)', async () => {
    another('aaaaaaaa-1', 5, OWNER_TEXT);
    another('bbbbbbbb-1', 3, OWNER_TEXT);
    another('cccccccc-1', 4, OWNER_TEXT);
    another('dddddddd-1', 6, `${OWNER_TEXT} And safe.`);
    await copyGoals(root);
    const list = await listOpenGoals(root);
    expect(list).toHaveLength(2);
    expect(list).toMatchObject([
      {
        goal: 'claude:bbbbbbbb',
        title: OWNER_TEXT,
        state: expect.stringContaining('; also in 2 other sessions'),
        sameText: { count: 2, goals: ['claude:cccccccc', 'claude:aaaaaaaa'] },
      },
      { goal: 'claude:dddddddd' },
    ]);
    expect(list[1]).not.toHaveProperty('sameText');
    // Any of the names means the entry, and its end is the end of all of them.
    expect(await goalTexts(root, 'claude:aaaaaaaa')).toMatchObject([{ text: OWNER_TEXT }]);
    expect(await endGoal(root, { slug: 'claude:cccccccc' })).toMatchObject({ success: true });
    expect(await listOpenGoals(root)).toMatchObject([{ goal: 'claude:dddddddd' }]);
  });

  it('ends for quiet sessions only by an end, not by a newer goal of one of them (T16651)', async () => {
    another('aaaaaaaa-1', 5, OWNER_TEXT);
    // Active later than the one that was set last: this one speaks.
    utimesSync(session, new Date(), new Date(Date.now() - 3_600_000));
    another('bbbbbbbb-1', 3, OWNER_TEXT);
    set(NEWER);
    utimesSync(session, new Date(clock), new Date(clock));
    another('cccccccc-1', 2, OWNER_TEXT);
    await copyGoals(root);
    expect(await listOpenGoals(root)).toMatchObject([
      { goal: 'claude:bbbbbbbb', title: NEWER },
      { goal: 'claude:aaaaaaaa', sameText: { goals: ['claude:cccccccc'] } },
    ]);
    expect(await endGoal(root, { slug: 'claude:aaaaaaaa' })).toMatchObject({ success: true });
    expect(await listOpenGoals(root)).toMatchObject([{ title: NEWER }]);
  });

  it('names two sessions whose ids begin alike by their whole ids (T16651)', async () => {
    another('01a2c39a-0155', 3, OWNER_TEXT);
    another('01a2c39a-0277', 2, NEWER);
    await copyGoals(root);
    expect(await listOpenGoals(root)).toMatchObject([
      { goal: 'claude:01a2c39a-0277' },
      { goal: 'claude:01a2c39a-0155' },
    ]);
    // The short name means both, and the refusal gives the names that work.
    const slug = 'claude:01a2c39a';
    expect(await endGoal(root, { slug })).toMatchObject({
      error: {
        code: 'E_GOAL_AMBIGUOUS',
        message: expect.stringMatching(/claude:01a2c39a-0277 .*claude:01a2c39a-0155 /),
        fix: 'Name one: cleo goal end <slug>',
      },
    });
    expect(await endGoal(root, { slug: `${slug}-0155` })).toMatchObject({ success: true });
    expect(await listOpenGoals(root)).toMatchObject([{ title: NEWER }]);
  });

  it('is found in the sessions of another worktree, and goes on there (T16651)', async () => {
    await getDb(root);
    mkdirSync(goal, { recursive: true });
    const { linked } = moveToWorktree();
    try {
      const files = join(config, 'projects', linked.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(files, { recursive: true });
      session = join(files, 'x.jsonl');
      another('eeeeeeee-1', 2, OWNER_TEXT);
      expect(await listOpenGoals(root)).toMatchObject([
        {
          folder: linked,
          continue: expect.stringContaining(`: cd ${linked} && claude --resume eeeeeeee-1`),
        },
      ]);
      expect(await copyGoalsNow(root)).toBeNull();
      expect(await rows()).toMatchObject([{ intent: OWNER_TEXT }]);
    } finally {
      closeDb();
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('takes the full text and the last judgement into the store, and nothing else', async () => {
    expect(await copyGoals(root)).toEqual([]);
    set(OWNER_TEXT);
    judged(false, 'The cart is still slow');
    expect(await copyGoals(root)).toMatchObject([{ state: 'stored' }]);
    const [row] = await rows();
    expect(row).toMatchObject({
      intent: OWNER_TEXT,
      status: 'active',
      goalKind: { kind: 'harness', harness: 'claude', harnessSessionId: SESSION },
      run: { status: 'running', next: 'The cart is still slow', harnessSessionId: SESSION },
    });
    expect(JSON.stringify(row)).not.toContain('not for the store');
    // Read to the end: nothing new, and no second row after a lost read mark.
    expect(await copyGoals(root)).toEqual([]);
    rmSync(join(root, '.cleo', 'cache', 'harness-goals.json'));
    expect(await copyGoals(root)).toEqual([]);
    expect(await rows()).toHaveLength(1);
  });

  it('ends it when it is met, not when it is cleared, and keeps the one a newer goal replaced', async () => {
    set(OWNER_TEXT);
    await copyGoals(root);
    set(NEWER);
    await copyGoals(root);
    const byText = async () => Object.fromEntries((await rows()).map((r) => [r.intent, r.status]));
    expect(await byText()).toEqual({ [OWNER_TEXT]: 'abandoned', [NEWER]: 'active' });
    const cleared = `cleared in Claude Code at ${minuteOf(clock)}, not known by whom`;
    say({ type: 'goal_status', met: true, sentinel: true, condition: NEWER });
    await copyGoals(root);
    expect(await byText()).toEqual({ [OWNER_TEXT]: 'abandoned', [NEWER]: 'paused' });
    expect(await lineOf()).toContain(`| ${cleared} | to end it: cleo goal end claude:11111111`);
    // The same session shows it active again.
    set(NEWER);
    await copyGoals(root);
    expect(await byText()).toEqual({ [OWNER_TEXT]: 'abandoned', [NEWER]: 'active' });
    set(OWNER_TEXT);
    judged(true, 'It is fast', { iterations: 3, tokens: 10, durationMs: 5 });
    await copyGoals(root);
    expect(await byText()).toEqual({ [OWNER_TEXT]: 'satisfied', [NEWER]: 'abandoned' });
    expect((await rows()).find((r) => r.intent === OWNER_TEXT)?.turnsUsed).toBe(3);
  });

  it('shows it on resume, says when it is not stored, and gives the full text in the list', async () => {
    await getDb(root);
    set(OWNER_TEXT);
    judged(false, 'The cart is still slow');
    expect(await currentGoal(root)).toMatchObject({
      status: 'running',
      goal: 'claude:11111111',
      line: expect.stringMatching(
        /^OWNER GOAL Make the shop fast: .*… \| claude:11111111 \| 0\/0 \| judged by claude itself, its session was active in the last 30 minutes; not stored: cleo goal store \| cleo goal status --open$/,
      ),
      read: 'cleo goal status --open',
    });
    await copyGoals(root);
    expect(await currentGoal(root)).toMatchObject({
      line: expect.stringContaining('in the last 30 minutes | cleo goal status --open'),
    });
    expect(await listOpenGoals(root)).toMatchObject([{ title: OWNER_TEXT }]);
    // Its session may still work: nothing is started (T16662).
    expect(await resumeGoal(root)).toMatchObject({
      error: {
        code: 'E_TAKEOVER_HOLDER_LIVE',
        fix: expect.stringContaining(`cleo goal resume claude:11111111 --from ${SESSION}`),
      },
    });
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
    expect(await resumeGoal(root)).toMatchObject({ error: { code: 'E_GOAL_HELD_HERE' } });
    expect(goalsNamed('claude-')).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it('offers to go on in the session only when it is quiet, also when a long turn writes no record', async () => {
    const old = new Date(Date.now() - 3_600_000);
    clock = old.getTime();
    set(OWNER_TEXT);
    utimesSync(session, old, old);
    await copyGoals(root);
    const go = `cleo goal resume claude:11111111; or in Claude Code: claude --resume ${SESSION}`;
    expect(await lineOf()).toContain(
      `| judged by claude itself, no judged turn since ${minuteOf(old.getTime())} | ${go}`,
    );
    say({ type: 'goal_status', met: true, sentinel: true, condition: OWNER_TEXT });
    utimesSync(session, old, old);
    expect(await lineOf()).toContain(`| ${go}; to end it: cleo goal end claude:11111111`);
    appendFileSync(session, '{"type":"assistant"}\n');
    expect(await lineOf()).not.toContain(go);
  });

  it('is not offered to another harness when CLEO Goal cannot start in its own (T16662)', async () => {
    another('aaaaaaaa-1', 3, OWNER_TEXT);
    await copyGoals(root);
    const [row] = await rows();
    if (!row?.run) throw new Error('no stored goal');
    const run = { ...row.run, harness: 'other' };
    (await getDb(root)).update(tasksGoal).set({ run }).run();
    expect((await listOpenGoals(root))[0]).not.toHaveProperty('continue');
    expect(await resumeGoal(root)).toMatchObject({
      error: { code: 'E_GOAL_NOT_MOVABLE', fix: 'Open other session aaaaaaaa-1 again' },
    });
    expect(goalsNamed('other-')).toEqual([]);
  });

  it('skips no goal that stands before a long turn', async () => {
    const limit = 1000;
    set(OWNER_TEXT);
    appendFileSync(session, '{"type":"assistant"}\n'.repeat(limit));
    expect(noteSession(root, session, limit)).toBe(true);
    await getDb(root);
    const unread = (whole: boolean) =>
      unreadGoals(root, storeMark(root), whole, process.env, limit);
    // The end of the file alone says that more is unread, and marks nothing.
    expect(unread(false)).toMatchObject([{ records: [] }]);
    expect(unread(true)).toMatchObject([{ records: [{ text: OWNER_TEXT, event: 'set' }] }]);
    expect(await copyGoals(root)).toMatchObject([{ state: 'stored' }]);
    expect(unread(false)).toEqual([]);
  });

  it('is ended by an agent with cleo goal end, until the session sets it again', async () => {
    vi.stubEnv('CLEO_AGENT_ID', 'agent-one');
    set(OWNER_TEXT);
    await getDb(root);
    expect(await endGoal(root, { slug: 'claude:11111111', reason: 'done' })).toMatchObject({
      success: true,
      data: { by: 'agent-one', reason: 'done' },
    });
    expect(await rows()).toMatchObject([{ status: 'abandoned', intent: OWNER_TEXT }]);
    // The harness may judge one more turn: that is no new goal.
    clock = Date.now() + 1000;
    judged(false, 'Not yet');
    await copyGoals(root);
    expect(await listOpenGoals(root)).toEqual([]);
    expect(await lineOf()).toContain('| ended by agent-one at ');
    set(OWNER_TEXT);
    await copyGoals(root);
    expect(await rows()).toMatchObject([{ status: 'active' }]);
    expect(await lineOf()).not.toContain('ended by');
  });

  it('reads at a turn end only what the session added, wherever the harness keeps it', async () => {
    const elsewhere = join(bin, `${SESSION}.jsonl`);
    renameSync(session, elsewhere);
    session = elsewhere;
    expect(noteSession(root, session)).toBe(false);
    // Half a line is no record yet.
    const line = JSON.stringify({
      type: 'attachment',
      attachment: { type: 'goal_status', met: false, sentinel: true, condition: OWNER_TEXT },
    });
    appendFileSync(session, line);
    expect(noteSession(root, session)).toBe(false);
    appendFileSync(session, '\n');
    expect(noteSession(root, session)).toBe(true);
    await copyGoals(root);
    expect(await rows()).toMatchObject([{ intent: OWNER_TEXT }]);
    expect(noteSession(root, session)).toBe(false);
  });
});

describe('cleo goal resume (T16589)', () => {
  const holder = (): string =>
    JSON.parse(readFileSync(join(goal, 'run.json'), 'utf8')).bound.sessionID;

  it('T16661: a missing reply after the holder changed requires a read before retry', async () => {
    const runtime = join(bin, 'cleo-goal');
    renameSync(runtime, runtime + '-original');
    writeFileSync(runtime, '#!/bin/sh\nexec "$0-original" "$@" >/dev/null\n', { mode: 0o755 });
    const result = await resumeGoal(root, { from: 'native-1' });
    expect(holder()).toBe('native-2');
    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_TAKEOVER_FAILED',
        fix: expect.stringContaining('cleo goal status --open'),
      },
    });
    if (!result.success) expect(result.error.fix).not.toMatch(/Nothing was taken over|npm i/);
    expect(calls().filter((call) => call === 'takeover')).toHaveLength(1);
  });

  /** Ends on SIGKILL only, or by itself after 20 seconds. */
  const HANGS = "trap '' TERM\ni=0\nwhile [ $i -lt 40 ]; do sleep 0.5; i=$((i+1)); done\n";

  it('T16775: an engine that never answers ends the resume at the limit, with nothing changed', async () => {
    writeFileSync(join(bin, 'cleo-goal'), `#!/bin/sh\n${HANGS}`, { mode: 0o755 });
    const before = folder();
    limit.ms = 1_000;
    const start = Date.now();
    const result = await resumeGoal(root, { from: 'native-1' });
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_TAKEOVER_FAILED',
        message: expect.stringMatching(/ship-a.* did not answer within/),
        fix: expect.stringContaining('cleo goal status --open'),
      },
    });
    expect(folder()).toEqual(before);
  }, 60_000);

  it('T16775: an import that never answers names the goal and the next command', async () => {
    await copyGoals(root);
    rmSync(goal, { recursive: true });
    closeDb();
    writeFileSync(join(bin, 'cleo-goal'), `#!/bin/sh\n${HANGS}`, { mode: 0o755 });
    limit.ms = 1_000;
    expect(await resumeGoal(root, { slug: 'ship-a' })).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_IMPORT_REFUSED',
        message: expect.stringMatching(/ship-a.* did not answer within/),
        fix: expect.stringMatching(/^(?!Another session).*cleo goal status --open/),
      },
    });
    expect(existsSync(goal)).toBe(false);
  }, 60_000);

  it.each([
    ['{"ok":true}', { success: true, data: { restored: true } }],
    [
      '{"ok":false,"reason":"a newer run"}',
      { success: false, error: { message: expect.stringContaining('a newer run') } },
    ],
  ])(
    'T16775: an import that answered %s counts so, though the engine then never exits',
    async (answer, expected) => {
      await copyGoals(root);
      rmSync(goal, { recursive: true });
      closeDb();
      const runtime = join(bin, 'cleo-goal');
      renameSync(runtime, `${runtime}-original`);
      const hangs = `"$0-original" "$@"\necho '${answer}'\n${HANGS}`;
      writeFileSync(runtime, `#!/bin/sh\n[ "$1" = import ] || exec "$0-original" "$@"\n${hangs}`, {
        mode: 0o755,
      });
      limit.ms = 4_000;
      expect(await resumeGoal(root, { slug: 'ship-a' })).toMatchObject(expected);
    },
    60_000,
  );

  it('T16775: a take-over that was answered counts, though the engine then never exits', async () => {
    const runtime = join(bin, 'cleo-goal');
    renameSync(runtime, `${runtime}-original`);
    writeFileSync(runtime, `#!/bin/sh\n"$0-original" "$@"\n${HANGS}`, { mode: 0o755 });
    limit.ms = 4_000;
    const start = Date.now();
    const result = await resumeGoal(root, { from: 'native-1' });
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(holder()).toBe('native-2');
    expect(result).toMatchObject({
      success: true,
      data: { gap: expect.stringMatching(/ship-a.* did not answer within/) },
    });
  }, 90_000);

  it('T16670 warns on briefing, lost files and transfer without revising the contract or proofs', async () => {
    const ref = 'T3#aaaaaaaa-1111-4111-8111-111111111111';
    const yaml = YAML.replace('T3#AC1', ref);
    put('goal.yaml', yaml);
    const before = folder();
    const warning = `1 missing (${ref})`;
    expect(await currentGoal(root)).toMatchObject({ line: expect.stringContaining(warning) });
    expect(folder()).toEqual(before);
    await copyGoals(root);
    rmSync(goal, { recursive: true });
    closeDb();
    expect(await currentGoal(root)).toMatchObject({ line: expect.stringContaining(warning) });
    expect(await resumeGoal(root, { slug: 'ship-a' })).toMatchObject({
      success: true,
      data: { criterionChanges: expect.stringContaining(warning) },
    });
    expect(readFileSync(join(goal, 'goal.yaml'), 'utf8')).toBe(yaml);
    expect(JSON.parse(readFileSync(join(goal, 'run.json'), 'utf8')).criteria).toEqual(RUN.criteria);
  });

  it('brings a deleted folder back, binds it to the new session and stores that', async () => {
    await copyGoals(root);
    rmSync(goal, { recursive: true });
    expect(await resumeGoal(root, { slug: 'ship-a' })).toMatchObject({
      success: true,
      data: { dir: goal, restored: true, notStored: [], handover: { next: 'Go on' } },
    });
    expect(calls()).toEqual(['export', 'import', 'takeover', 'export']);
    expect(holder()).toBe('native-2');
    expect((await stored()).run).toMatchObject({ engineRevision: 4, harnessSessionId: 'native-2' });
  });

  /** A goal with 254 criteria, 100 of them proven, and one invariant that holds. */
  function largeGoal(more: readonly string[] = [], over: object = {}) {
    const criteria = Array.from({ length: 254 }, (_, i) => ({
      id: `C${i + 1}`,
      statement: `${'The order page shows the right state '.repeat(4)}${i}`,
      status: i < 100 ? 'pass' : 'fail',
      ...(i === 100 && { detail: 'd'.repeat(9000) }),
    }));
    const line = ({ id, statement }: { id: string; statement: string }) =>
      `  - {id: ${id}, statement: ${statement}, check: {kind: verifier, ask: q}}`;
    const invariant = { id: 'I1', statement: 'No order is lost', status: 'pass' };
    const head = YAML.split('\n').filter((row) => row && !row.startsWith('  - {id: '));
    put(
      'goal.yaml',
      [
        ...head.map((row) => (row.startsWith('cleo:') ? 'cleo: {tasks: [T1, T2]}' : row)),
        ...criteria.map(line),
        'invariants:',
        '  - {id: I1, statement: No order is lost, check: {kind: file, path: orders.txt}}',
        'protect: [packages/secret]',
        'autonomy: {level: standard, decide: [stuck], launch: {decision: D1, question: Start?}}',
        'review_by: {who: the owner}',
        ...more,
      ].join('\n'),
    );
    const protocol = '<goal_protocol>\n- Never edit the contract.\n</goal_protocol>';
    const full = {
      ownerText: OWNER_TEXT.repeat(200),
      outcome: 'The shop answers in 100 ms.',
      criteria: [...criteria, invariant],
      brief: `<goal_contract>\n${JSON.stringify(criteria)}\n</goal_contract>\n\n${protocol}`,
      progress: { note: 'half way', next: 'Measure the cart' },
      next: 'Go on with: Measure the cart',
      ...over,
    };
    vi.stubEnv('GOAL_HANDOVER', join(bin, 'handover.json'));
    writeFileSync(join(bin, 'handover.json'), JSON.stringify(full));
    return { full, criteria, invariant, protocol };
  }
  /** The short hand-over, checked for its size. */
  const shortOf = async (owner: string) => {
    const taken = await resumeGoal(root);
    if (!taken.success) throw new Error(taken.error.message);
    const { ownerText, ...rest } = taken.data.handover;
    expect(ownerText).toBe(owner);
    expect(Buffer.byteLength(JSON.stringify(rest))).toBeLessThanOrEqual(8192);
    return rest;
  };

  it('hands a goal with 254 criteria over within 8192 bytes, and prints all of it on demand (T16639)', async () => {
    const { full, criteria, invariant, protocol } = largeGoal();
    const short = await shortOf(full.ownerText);
    const shown = short.criteria ?? [];
    expect(shown.length).toBeGreaterThan(5);
    // Open ones first and in order; one with a detail of 9,000 bytes is there without it.
    const { detail: _long, ...first } = criteria[100]!;
    expect(shown).toEqual([first, ...criteria.slice(101, 100 + shown.length)]);
    expect(short).toMatchObject({
      next: full.next,
      outcome: full.outcome,
      progress: full.progress,
      protocol,
      rules: {
        protect: ['packages/secret'],
        // It holds, and still binds from the first step.
        invariants: [invariant],
        nonGoals: ['A new design'],
        autonomy: [
          expect.stringMatching(/^Autonomy level \(owner-set\): standard\./),
          expect.stringMatching(
            /^Decided inside the system \(owner-set\): stuck\..*stop for the owner/,
          ),
        ],
        tasks: { ids: ['T1', 'T2'], commits: expect.stringContaining('all of these tasks') },
      },
      counts: { pass: 101, fail: 154 },
      omitted: {
        openCriteria: 154 - shown.length,
        parts: ['plan', 'checks', 'details'],
        read: 'cleo goal resume ship-a --full',
        // CLEO does not know these, and says so.
        unread: ['autonomy.launch', 'review_by'],
      },
    });
    expect(short).not.toHaveProperty('omitted.first');
    expect(await resumeGoal(root, { full: true })).toMatchObject({ data: { handover: full } });
  });

  it('reads the hand-over of CLEO Goal 0.15.4, where each criterion says how it is checked', async () => {
    const { criteria, protocol } = largeGoal();
    const rows = criteria.map((row, i) => ({
      ...row,
      check: i === 101 ? 'c'.repeat(9000) : `runs test ${i}`,
      ...(i === 102 && { proves: ['T1#AC1'], optional: true }),
    }));
    const brief = `<goal_contract>\nCriteria (254): the rows under "criteria"\n</goal_contract>\n\n${protocol}`;
    const { full } = largeGoal([], { criteria: rows, brief });
    const short = await shortOf(full.ownerText);
    const { detail: _long, ...first } = rows[100]!;
    const { check: _check, ...second } = rows[101]!;
    expect(short.criteria?.slice(0, 3)).toEqual([first, second, rows[102]]);
    expect(short).toMatchObject({ protocol, omitted: { parts: ['plan', 'details', 'checks'] } });
    expect(await resumeGoal(root, { full: true })).toMatchObject({ data: { handover: full } });
    // One that fits stays as it is.
    largeGoal([], { criteria: rows.slice(102, 104), brief });
    expect(await resumeGoal(root)).toMatchObject({
      data: { handover: { criteria: rows.slice(102, 104), brief } },
    });
  });

  it('names each rule that finds no room, and keeps the others (T16639)', async () => {
    const { full } = largeGoal(
      [`assumptions: [{id: A1, text: ${'a'.repeat(9000)}, status: assumed}]`],
      { outcome: 'o'.repeat(9000), title: 't'.repeat(9000), turn: 0 },
    );
    expect(await shortOf(full.ownerText)).toMatchObject({
      turn: 0,
      next: full.next,
      rules: { protect: ['packages/secret'], invariants: [{ id: 'I1' }] },
      omitted: {
        parts: ['title', 'outcome', 'assumptions', 'plan', 'checks', 'details'],
        first: expect.stringContaining('before your first step'),
      },
    });
  });

  it('names the protection that keeps a goal from finishing, and the way out (T16662)', async () => {
    const file = join(goal, 'goal.yaml');
    // As CLEO wrote it.
    put('goal.yaml', `${YAML}protect:\n  - .cleo/**\nassumptions: []\n`);
    const named = await resumeGoal(root);
    const [limit = ''] = (named.success && named.data.limits) || [];
    const [, repair = ''] = /run: (grep .*) \| cleo-goal amend ship-a --file - /.exec(limit) ?? [];
    const { stdout } = spawnSync('sh', ['-c', repair], { encoding: 'utf8' });
    expect(stdout).toBe(`${YAML}protect:\nassumptions: []\n`);
    expect(readFileSync(file, 'utf8')).toContain('.cleo/**');
    put('goal.yaml', `${YAML}protect: [packages/secret]\n`);
    const taken = await resumeGoal(root, { from: 'native-2' });
    expect(taken.success && taken.data).not.toHaveProperty('limits');
  });

  it('names the first open criterion when only later ones find room (T16639)', async () => {
    const { criteria } = largeGoal();
    const long = criteria.map((row, i) =>
      i === 100 ? { ...row, statement: 's'.repeat(9000) } : row,
    );
    const { full } = largeGoal([], {
      criteria: long,
      next: 'Go on with the first criterion below',
    });
    const short = await shortOf(full.ownerText);
    expect(short.criteria?.[0]?.id).toBe('C102');
    expect(short).toMatchObject({
      omitted: {
        before: ['C101'],
        openCriteria: 154 - (short.criteria?.length ?? 0),
        first: expect.stringContaining('before your first step'),
      },
    });
    // A next step without room is not cut either.
    largeGoal([], { next: 'n'.repeat(9000) });
    expect(await shortOf(full.ownerText)).toMatchObject({
      next: 'Read the next step first: cleo goal resume ship-a --full',
      omitted: { parts: expect.arrayContaining(['next']) },
    });
  });

  it('names cleo goal resume in a refusal of the runtime, and takes the session it names', async () => {
    vi.stubEnv('GOAL_HOLDER_LIVE', '1');
    expect(await resumeGoal(root)).toMatchObject({
      success: false,
      error: {
        code: 'E_TAKEOVER_HOLDER_LIVE',
        message: expect.stringMatching(/replace it: cleo goal resume ship-a --from native-1$/),
        fix: expect.stringMatching(
          /^First confirm that claude session native-1 is lost: .* cleo goal resume ship-a --from native-1$/,
        ),
        details: { holder: { sessionID: 'native-1' } },
      },
    });
    // The folder the caller named stays part of the command.
    expect(await resumeGoal(root, { folder: goal })).toMatchObject({
      error: { fix: expect.stringContaining(`ship-a --folder ${goal} --from native-1`) },
    });
    expect(holder()).toBe('native-1');
    expect(await resumeGoal(root, { from: 'native-1' })).toMatchObject({ success: true });
    expect(holder()).toBe('native-2');
  });

  it('passes the harness of the caller on, and names the option when it is needed (T16656)', async () => {
    vi.stubEnv('GOAL_CALLER_UNKNOWN', '1');
    expect(await resumeGoal(root, { from: 'native-1' })).toMatchObject({
      error: {
        code: 'E_TAKEOVER_CALLER',
        fix: expect.stringContaining('cleo goal resume ship-a --from native-1 --harness <'),
      },
    });
    expect(await resumeGoal(root, { from: 'native-1', harness: 'codex' })).toMatchObject({
      success: true,
    });
  });

  it('refuses files that are behind the store, and says when the runtime has no take-over', async () => {
    putRun({ revision: 9 });
    await copyGoals(root);
    putRun();
    expect(await resumeGoal(root)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_FOLDER_BEHIND', message: expect.stringContaining('revision 9') },
    });
    expect(calls()).toEqual(['export']);
    putRun({ revision: 9 });
    writeFileSync(join(bin, 'cleo-goal'), '#!/bin/sh\necho usage: a long page >&2\nexit 2\n');
    expect(await resumeGoal(root)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_TAKEOVER_FAILED',
        message: expect.stringContaining('cannot take a goal over yet'),
        fix: expect.stringContaining('npm i -g @cleocode/goal'),
      },
    });
  });

  it('takes the id of a task for the goal that serves it, in either case (T16683)', async () => {
    for (const slug of ['T1', 't1'])
      expect(await resumeGoal(root, { slug })).toMatchObject({
        success: true,
        data: { dir: goal },
      });
    // A criterion that proves another task links it too, as in cleo goal status --task.
    expect(await resumeGoal(root, { slug: 't3' })).toMatchObject({ data: { dir: goal } });
    expect(await resumeGoal(root, { slug: 'T9' })).toMatchObject({
      error: { code: 'E_NOT_FOUND' },
    });
    const draft = join(root, '.cleo', 'goals', 'ship-c');
    mkdirSync(draft);
    writeFileSync(
      join(draft, 'goal.yaml'),
      YAML.replace('ship-a', 'ship-c').replace('[T1]', '[T7]').replace('T3#', 'T7#'),
    );
    expect(await resumeGoal(root, { slug: 'T7' })).toMatchObject({
      error: {
        message: expect.stringContaining('ship-c is drafted'),
        fix: 'cleo goal start ship-c',
      },
    });
  });

  it('asks for a name when several goals are open, and finds none that is met', async () => {
    const second = join(root, '.cleo', 'goals', 'ship-b');
    mkdirSync(second, { recursive: true });
    writeFileSync(join(second, 'goal.yaml'), YAML.replace('ship-a', 'ship-b'));
    writeFileSync(join(second, 'run.json'), JSON.stringify({ ...RUN, runId: SECOND }));
    expect(await resumeGoal(root)).toMatchObject({ error: { code: 'E_GOAL_AMBIGUOUS' } });
    putRun({ status: 'complete' });
    expect(await resumeGoal(root, { slug: 'ship-a' })).toMatchObject({
      error: { code: 'E_NOT_FOUND' },
    });
  });
});

describe('a goal whose harness has no Stop hook (T16655)', () => {
  const CLEO_STOP = { hooks: [{ type: 'command', command: 'cleo hook stop' }] };
  const JSON_HOOK = JSON.stringify({ hooks: { Stop: [CLEO_STOP] } });
  const HARNESSES = [
    ['claude', 'Claude Code', '.claude/settings.local.json', JSON_HOOK, 'CLAUDE_CODE_SESSION_ID'],
    ['codex', 'Codex', 'homes/codex/hooks.json', JSON_HOOK, 'CODEX_THREAD_ID'],
    [
      'kimi',
      'Kimi',
      'homes/kimi/config.toml',
      '[[hooks]]\ncommand = "cleo hook stop --provider kimi"\n',
      'KIMI_CODE_SESSION_ID',
    ],
    ['antigravity', 'Antigravity', '.agents/hooks.json', JSON_HOOK, 'ANTIGRAVITY_CONVERSATION_ID'],
  ] as const;

  beforeEach(() => {
    rmSync(join(root, '.claude'), { recursive: true });
    vi.stubEnv('HOME', join(root, 'homes'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    vi.stubEnv('CODEX_HOME', join(root, 'homes', 'codex'));
    vi.stubEnv('KIMI_CODE_HOME', join(root, 'homes', 'kimi'));
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
  });

  it.each(
    HARNESSES,
  )('says so first when %s takes it over, and never shows it as running', async (harness, name, path, body, session) => {
    vi.stubEnv('GOAL_HARNESS', harness);
    const at = join(root, path);
    const missing = await resumeGoal(root);
    if (!missing.success) throw new Error(missing.error.message);
    expect(Object.keys(missing.data)[0]).toBe('driver');
    expect(missing.data.driver).toMatchObject({
      driven: 'no',
      harness,
      line: expect.stringMatching(new RegExp(`^NOT DRIVEN: ${name} has no CLEO Stop hook`)),
      fix: expect.stringContaining(`cleo goal install --harness ${harness}`),
    });
    // CLEO writes nothing into the harness: that is the step of the person.
    expect(existsSync(at)).toBe(false);
    // From any other process, which knows the file from the journal.
    const holder = `not driven: ${name} has no CLEO Stop hook`;
    // This stand-in runtime cannot be asked for turns. Without them a missing file proves nothing
    // for Claude Code; goal-in-process.test.ts has that case with the real runtime.
    if (harness !== 'claude') {
      const status = 'not-driven';
      expect(await readResumeGoal(root)).toMatchObject({
        status,
        selection: 'latest-open',
        line: `OWNER GOAL Ship A | ship-a | 1/2 | ${holder} | cleo goal status`,
      });
      expect(await listOpenGoals(root)).toMatchObject([{ status, state: holder }]);
    }
    // The session starts in that harness, with the goal open.
    vi.stubEnv(session, 'native-3');
    expect(await sessionGoalHook(root)).toMatchObject({ driven: 'no', harness });

    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, body);
    expect(await resumeGoal(root)).toMatchObject({
      data: { driver: { driven: 'unknown', hook: 'installed', file: at } },
    });
    expect(await readResumeGoal(root)).toMatchObject({
      status: 'running',
      selection: 'latest-live',
      line: `OWNER GOAL Ship A | ship-a | 1/2 | ${harness} | cleo goal status`,
    });
    expect((await listOpenGoals(root))[0]).not.toHaveProperty('state');
    expect(await sessionGoalHook(root)).toMatchObject({ driven: 'unknown', hook: 'installed' });
    expect(readFileSync(at, 'utf8')).toBe(body);
  });

  it('names the limits of the runtime right after the driver, and moves the claim of the killed old holder', async () => {
    const limits = ['Codex has no CLEO Stop hook: this goal stops after each turn.'];
    vi.stubEnv('GOAL_HANDOVER', join(bin, 'handover.json'));
    // Too long to be handed over whole, so the short one is printed.
    const more = { limits, ownerText: OWNER_TEXT, brief: 'x'.repeat(9000) };
    writeFileSync(join(bin, 'handover.json'), JSON.stringify(more));
    const accessor = await getTaskAccessor(root);
    await seedTasks(accessor, [{ id: 'T1', title: 'Of the goal', status: 'pending' }]);
    const gone = 'ses_20260929000001_aaaaaa';
    const here = 'ses_20260929000002_bbbbbb';
    // The old holder of the goal, last seen 10 minutes ago in a process that was killed.
    const now = new Date(Date.now() - 10 * 60_000).toISOString();
    for (const id of [gone, here])
      await accessor.upsertSingleSession({
        id,
        name: id,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: now,
        lastActivity: now,
      });
    const child = spawn('sleep', ['120'], { stdio: 'ignore' });
    await once(child, 'spawn');
    const entry = readProcessEntry(child.pid as number);
    // As resolveTerminalKeys writes them: the process stands under the conversation it runs.
    const conversation = 'env:CLAUDE_CODE_SESSION_ID=native-1';
    await bindTerminalToSession(gone, root, [
      { key: conversation, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
      {
        key: `harness:claude:${entry?.pid}@${entry?.startedAt}|${conversation}`,
        source: 'process',
        kind: 'harness',
      },
    ]);
    await accessor.claimTask('T1', { sessionId: gone, agentId: null, mode: 'acquire', now });
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    vi.stubEnv('CLEO_SESSION_ID', here);
    const taken = await resumeGoal(root);
    if (!taken.success) throw new Error(taken.error.message);
    expect(Object.keys(taken.data).slice(0, 3)).toEqual(['driver', 'limits', 'claims']);
    expect(taken.data.limits).toEqual(limits);
    expect(taken.data.claims).toEqual({ moved: [{ taskId: 'T1', from: gone }], kept: [] });
    expect((await accessor.loadSingleTask('T1'))?.claim?.sessionId).toBe(here);
  });

  it('is silent at a session start without an open goal, or outside a harness', async () => {
    expect(await sessionGoalHook(root)).toBeUndefined();
    vi.stubEnv('CODEX_THREAD_ID', 'native-3');
    putRun({ status: 'complete' });
    expect(await sessionGoalHook(root)).toBeUndefined();
  });

  it('is named by cleo doctor for each installed harness, as a warning while a goal is open', async () => {
    const ids = ['claude-code', 'codex', 'kimi', 'antigravity', 'cursor'];
    const check = await checkGoalStopHooks(root, ids);
    expect(check).toMatchObject({ check: 'goal_stop_hooks', status: 'warning' });
    for (const [harness, name] of HARNESSES) {
      expect(check.message).toContain(`NOT DRIVEN: ${name} `);
      expect(check.fix).toContain(`cleo goal install --harness ${harness}`);
    }
    // Only what is installed.
    expect((await checkGoalStopHooks(root, ['codex'])).message).not.toContain('Kimi');
    for (const [, , path, body] of HARNESSES) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    const wired = await checkGoalStopHooks(root, ids);
    expect(wired).toMatchObject({ status: 'ok' });
    expect(wired).not.toHaveProperty('fix');
    rmSync(join(root, '.agents'), { recursive: true });
    putRun({ status: 'complete' });
    expect(await checkGoalStopHooks(root, ids)).toMatchObject({
      status: 'ok',
      message: expect.stringMatching(/^No open goal\. .*NOT DRIVEN: Antigravity/),
    });
  });
});

describe('cleo goal end (T16589)', () => {
  it.each([
    { status: 'paused', updatedAt: Date.now() },
    { status: 'running' },
  ])('ends a goal nobody works on, and names the harness session that did (T16656): %o', async (over) => {
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
    vi.stubEnv('CODEX_THREAD_ID', 'thread-1');
    putRun(over);
    expect(await endGoal(root, { slug: 'ship-a' })).toMatchObject({
      success: true,
      data: { by: 'codex session thread-1' },
    });
    expect(await listOpenGoals(root)).toEqual([]);
  });

  it('takes a goal off resume, says once who ended it, and opens it again when its run goes on', async () => {
    vi.stubEnv('CLEO_AGENT_ID', 'agent-one');
    // Refused while its session may still work. T16656: one that was quiet for long can end.
    for (const over of [{ updatedAt: Date.now() }, { status: 'waiting' }]) {
      putRun(over);
      expect(await endGoal(root, { slug: 'ship-a' })).toMatchObject({
        error: { code: 'E_GOAL_DRIVEN' },
      });
    }
    putRun({ status: 'budget_limited' });
    const before = folder();
    expect(await endGoal(root, { slug: 'ship-a' })).toMatchObject({
      success: true,
      data: { goal: 'ship-a', by: 'agent-one', revision: 3 },
    });
    expect(folder()).toEqual(before);
    expect(await listOpenGoals(root)).toEqual([]);
    const ended = expect.stringMatching(
      /^OWNER GOAL Ship A \| ship-a \| 1\/2 \| ended by agent-one at .*Z \| cleo goal status$/,
    );
    // An end that came after a resume had started is still news.
    await markEndsShown(root, 0);
    expect(await currentGoal(root)).toMatchObject({ line: ended });
    await markEndsShown(root, Date.now() + 1);
    expect(await currentGoal(root)).toEqual({ status: 'none' });
    // Copied again, it stays ended, and it is not given back.
    put('decisions.jsonl', '{}\n');
    await copyGoals(root);
    expect(await currentGoal(root)).toEqual({ status: 'none' });
    rmSync(goal, { recursive: true });
    expect(await restoreGoal(ID, root)).toMatchObject({
      error: { message: expect.stringContaining('it was ended by agent-one') },
    });
    put('goal.yaml', YAML);
    putRun({ revision: 4 });
    expect(await lineOf()).toContain('| claude |');
    await copyGoals(root);
    expect((await stored()).status).toBe('active');
  });
});
