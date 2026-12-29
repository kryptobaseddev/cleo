/**
 * The store's full copy of a goal (T16589): every byte in, every byte back.
 *
 * @task T16589
 */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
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
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tasksGoalFile } from '../../store/schema/goal.js';
import { closeDb, getDb } from '../../store/sqlite.js';
import { copyGoals, restoreGoal } from '../copy.js';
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

let root: string;
let goal: string;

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

beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-copy-')));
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
});

describe('goal copy (T16589)', () => {
  it('brings a deleted goal folder back byte for byte', async () => {
    const before = folder();
    expect(await copyGoals(root)).toEqual([
      { slug: 'ship-a', id: ID, state: 'stored', notStored: [] },
    ]);
    rmSync(goal, { recursive: true });
    closeDb();
    const back = await restoreGoal(ID, root);
    expect(back?.differs).toEqual([]);
    expect(back?.restored.at(-1)).toBe('run.json');
    expect(folder()).toEqual(before);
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
  });

  it('writes nothing for an unchanged goal and only the last part of a grown ledger', async () => {
    await copyGoals(root);
    const first = await ledgerParts();
    expect(first).toHaveLength(3);
    expect((await copyGoals(root))[0]?.state).toBe('unchanged');
    expect((await stored()).revision).toBe(1);
    appendFileSync(join(goal, 'ledger.jsonl'), 'one more line\n');
    putRun({ revision: 4 });
    await copyGoals(root);
    expect((await stored()).revision).toBe(2);
    const second = await ledgerParts();
    expect(second.slice(0, 2)).toEqual(first.slice(0, 2));
    expect(second[2]).not.toEqual(first[2]);
  });

  it('never replaces a later state with an earlier one', async () => {
    await copyGoals(root);
    putRun({ revision: 2, turn: 1 });
    expect((await copyGoals(root))[0]?.state).toBe('older');
    expect((await stored()).turnsUsed).toBe(4);
  });

  it('keeps a file that is gone from the folder, and never changes one that differs', async () => {
    await copyGoals(root);
    rmSync(join(goal, 'evidence'), { recursive: true });
    putRun({ revision: 4 });
    await copyGoals(root);
    put('ledger.jsonl', 'edited by hand');
    const back = await restoreGoal(ID, root);
    expect(back?.restored).toEqual([
      'evidence/aaaaaaaaaaaa/empty.txt',
      'evidence/aaaaaaaaaaaa/shot.bin',
    ]);
    expect(back?.differs).toEqual(['ledger.jsonl']);
    expect(readFileSync(join(goal, 'ledger.jsonl'), 'utf8')).toBe('edited by hand');
  });

  it('writes nothing from a damaged copy', async () => {
    await copyGoals(root);
    (await getDb(root))
      .update(tasksGoalFile)
      .set({ body: Buffer.from('changed') })
      .where(eq(tasksGoalFile.path, 'goal.yaml'))
      .run();
    rmSync(goal, { recursive: true });
    await expect(restoreGoal(ID, root)).rejects.toThrow(/damaged at goal\.yaml/);
    expect(readdirSync(dirname(goal))).toEqual([]);
  });

  it('names a link it does not follow, and copies the other goals past an unreadable one', async () => {
    symlinkSync('/etc/hosts', join(goal, 'notes.txt'));
    const broken = join(root, '.opencode', 'goals', 'broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'run.json'), '{');
    const results = await copyGoals(root);
    expect(results).toMatchObject([
      { slug: 'ship-a', state: 'stored', notStored: [{ path: 'notes.txt' }] },
      { slug: 'broken', state: 'failed', id: null },
    ]);
  });

  it('does not count a run with a spent budget as active', async () => {
    putRun({ status: 'budget_limited' });
    await copyGoals(root);
    expect(await stored()).toMatchObject({ status: 'paused', pausedReason: 'budget_limited' });
  });
});
