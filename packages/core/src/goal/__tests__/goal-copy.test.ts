/**
 * The store's full copy of a goal (T16589): every byte in, every byte back.
 *
 * @task T16589
 */

import { createHash } from 'node:crypto';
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLock } from '../../store/lock.js';
import { tasksGoalFile } from '../../store/schema/goal.js';
import { closeDb, getDb } from '../../store/sqlite.js';
import { createBackup } from '../../system/backup.js';
import { copyGoals, isGoalStored, restoreGoal } from '../copy.js';
import { copyGoalsNow, goalCopyLock } from '../copy-stamp.js';
import { getActiveGoal, getGoalById, listGoals } from '../store.js';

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
const ID = 'ship-a:aaaaaaaaaaaa';
/** A caller without a session or an agent id. */
const NOBODY = { sessionId: null, agentId: null };

/**
 * A stand-in for the runtime: `export --json --slug` as open-goal 0.14 answers it,
 * and the agreed `import <file>`, which open-goal has not released yet.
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
    goals.push({ slug, rootKind, dir, primary, files });
  }
  process.stdout.write(JSON.stringify({ schemaVersion: 1, format: 'cleo-goal-export', scope: { slug }, roots: [], goals }));
} else if (verb === 'import') {
  for (const goal of JSON.parse(fs.readFileSync(args[0], 'utf8')).goals) {
    const held = path.join(goal.dir, 'run.json');
    const incoming = JSON.parse(Buffer.from(goal.primary['run.json'].base64, 'base64'));
    if (fs.existsSync(held) && JSON.parse(fs.readFileSync(held)).revision > incoming.revision) {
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
}
`;

let root: string;
let goal: string;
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
const stored = async () => {
  const row = await getGoalById(ID, root);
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

beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-copy-')));
  bin = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-bin-')));
  writeFileSync(join(bin, 'cleo-goal'), RUNTIME, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  vi.stubEnv('GOAL_TRACE', join(bin, 'trace'));
  goal = join(root, '.cleo', 'goals', 'ship-a');
  put('goal.yaml', YAML);
  putRun();
  put('ledger.jsonl', `${'x'.repeat(99)}\n`.repeat(1500));
  put('evidence/aaaaaaaaaaaa/shot.bin', Buffer.from([0, 255, 128, 10, 13, 0]));
  put('evidence/aaaaaaaaaaaa/empty.txt', '');
});

afterEach(() => {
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
    expect(await isGoalStored(root, 'ship-a', 'bbbbbbbbbbbb', 1)).toBe(false);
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
    expect(await restoreGoal(ID, root)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_IMPORT_REFUSED', message: expect.stringContaining('E_IMPORT_NEWER') },
    });
    expect(JSON.parse(readFileSync(join(goal, 'run.json'), 'utf8')).turn).toBe(8);
  });

  it('says plainly when the runtime cannot import yet', async () => {
    await copyGoals(root);
    writeFileSync(join(bin, 'cleo-goal'), '#!/bin/sh\necho usage: a long page >&2\nexit 2\n');
    expect(await restoreGoal(ID, root)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_IMPORT_REFUSED',
        message: expect.stringContaining('cannot import a goal yet'),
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
    putRun({ runId: 'bbbbbbbbbbbb', revision: 1 });
    await copyGoals(root);
    expect((await stored()).run?.engineRevision).toBe(4);
    expect((await getGoalById('ship-a:bbbbbbbbbbbb', root))?.run?.engineRevision).toBe(1);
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
    putRun({ runId: 'bbbbbbbbbbbb', revision: 1, createdAt: RUN.createdAt + 1 });
    await copyGoals(root);
    writeFileSync(join(archive, 'run.json'), JSON.stringify({ ...RUN, revision: 5 }));
    await copyGoals(root);
    expect((await stored()).status).toBe('abandoned');
    expect((await stored()).run?.engineRevision).toBe(5);
    expect((await getGoalById('ship-a:bbbbbbbbbbbb', root))?.status).toBe('active');
  });

  it('writes no stored run into a folder that holds another run or another contract', async () => {
    await copyGoals(root);
    const refused = { success: false, error: { code: 'E_GOAL_FOLDER_TAKEN' } };
    putRun({ runId: 'bbbbbbbbbbbb' });
    expect(await restoreGoal(ID, root)).toMatchObject(refused);
    rmSync(join(goal, 'run.json'));
    put('goal.yaml', YAML.replace('Ship A', 'Something else'));
    expect(await restoreGoal(ID, root)).toMatchObject(refused);
    expect(existsSync(join(goal, 'run.json'))).toBe(false);
    expect(calls()).toEqual(['export']);
  });

  it('restores into the main checkout, and not while a worktree still has the goal', async () => {
    const linked = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-linked-')));
    try {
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
      expect((await copyGoals(linked))?.[0]?.state).toBe('stored');
      expect((await stored()).goalKind).toMatchObject({ root: linked });
      expect(await restoreGoal(ID, root)).toMatchObject({
        success: false,
        error: { code: 'E_GOAL_FOLDER_TAKEN', message: expect.stringContaining(there) },
      });
      rmSync(there, { recursive: true });
      expect(await restoreGoal(ID, linked)).toMatchObject({ success: true, data: { dir: goal } });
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
