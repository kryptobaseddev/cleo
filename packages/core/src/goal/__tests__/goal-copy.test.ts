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
import { getGoalById } from '../store.js';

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
  for (const [rootKind, rel] of [['canonical', '.cleo/goals'], ['canonical-archive', '.cleo/goals-archive']]) {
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
      { slug: 'ship-a', id: ID, state: 'stored', notStored: [] },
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
