/**
 * Readable sync, the device's side (T15185): the allowed steps, what a kill
 * leaves in every state, and that a failed comparison changes nothing for
 * local work. Synthetic stores only; no network.
 *
 * @task T15185
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ReadableSyncComparison, ReadableSyncState } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../capture.js';
import { setSyncFlag } from '../flags.js';
import {
  markReadableStream,
  type ReadableStep,
  ReadableStepError,
  readReadableStreams,
  takeReadableStep,
} from '../readable-stream.js';
import { sealPending } from '../sealer.js';

const SHARED = 'project:p1';
const PERSONAL = 'personal:p1:u1';
const BOTH = [SHARED, PERSONAL];
const REPLICA = '01929a3e-7f00-7000-8000-000000000001';

const compared = (
  status: ReadableSyncComparison['status'],
  closedAt: number | null,
  found: Partial<ReadableSyncComparison> = {},
): ReadableStep => ({
  kind: 'compare',
  comparison: {
    status,
    maySwitch: status === 'verified' && closedAt !== null,
    closedAt,
    differences: [],
    missingFiles: [],
    ...found,
  },
});
const ROW_DIFFERS = {
  differences: [{ stream: SHARED, table: 'tasks_tasks', what: 'rows' }],
};
const FILE_MISSING = {
  missingFiles: [{ stream: SHARED, table: 'docs_attachments', count: 1 }],
};

const trial: ReadableStep = { kind: 'trial', epoch: 'e1', replicaId: 'r1', handshakeId: 'h1' };
const close: ReadableStep = { kind: 'close', closedAt: 9 };
const rejoin: ReadableStep = { kind: 'rejoin', epoch: 'e2' };
const TO_CLOSING = [trial, compared('verified', null), close];
const TO_OPEN = [...TO_CLOSING, compared('verified', 9), { kind: 'switch' } as const];
/** The steps that lead to each state. */
const PATH: Record<ReadableSyncState, readonly ReadableStep[]> = {
  old: [...TO_CLOSING, { kind: 'reopen' }],
  trial: [trial, compared('verified', null)],
  closing: [...TO_CLOSING, compared('verified', 9)],
  open: TO_OPEN,
  rejoining: [...TO_OPEN, rejoin],
};
const STATES = Object.keys(PATH) as ReadableSyncState[];

/** Every step, valid in itself, and the only states it may start from. */
const STEPS: ReadonlyArray<
  readonly [ReadableStep, Partial<Record<ReadableSyncState, ReadableSyncState>>]
> = [
  [
    { ...trial, handshakeId: 'h2' },
    { old: 'trial', trial: 'trial' },
  ],
  [compared('mismatch', null), { trial: 'trial' }],
  [compared('mismatch', 9), { closing: 'closing' }],
  [close, { trial: 'closing' }],
  [{ kind: 'switch' }, { closing: 'open' }],
  [{ kind: 'reopen' }, { closing: 'old' }],
  [
    { kind: 'join', epoch: 'e1', replicaId: 'r1', cursor: 'c' },
    { old: 'open', trial: 'open' },
  ],
  [rejoin, { open: 'rejoining', rejoining: 'rejoining' }],
  [{ kind: 'rejoined', replicaId: 'r2' }, { rejoining: 'open' }],
];

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-readable-'));
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  mkdirSync(join(dir, 'p', '.cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  dbPath = join(dir, 'p', '.cleo', 'cleo.db');
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** The project store, on the encrypted path: capture and seal on. */
async function store(): Promise<DatabaseSync> {
  const db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', dbPath));
  setCaptureEnabled(db, 'project', true);
  setSyncFlag(db, 'sync.seal', true, { allowUnreleased: true });
  return db;
}

/** The store as the next process finds it. */
async function restart(): Promise<DatabaseSync> {
  _resetDualScopeDbCache();
  return store();
}

const walk = (db: DatabaseSync, steps: readonly ReadableStep[], streams = [SHARED]): void => {
  for (const s of steps) takeReadableStep(db, streams, s);
};
const stateOf = (db: DatabaseSync): string | undefined =>
  readReadableStreams(db).find((s) => s.stream === SHARED)?.state;

function addTask(db: DatabaseSync, id: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', 'test');
  db.prepare(
    `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
     VALUES (?, ?, 'task', 'pending', 'medium', ?, ?)`,
  ).run(id, `title ${id}`, `uid-${id}`, `fp-${id}`);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
}

let clock = 1_790_000_000_000;
const seal = (db: DatabaseSync) =>
  sealPending(db, {
    scope: 'project',
    replica: REPLICA,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });

const count = (db: DatabaseSync, sql: string): number => (db.prepare(sql).get() as { n: number }).n;
const tasks = (db: DatabaseSync): number => count(db, 'SELECT count(*) AS n FROM tasks_tasks');
const sealed = (db: DatabaseSync): number =>
  count(db, "SELECT count(*) AS n FROM _sync_txn WHERE state = 'sealed'");

/** Every row of every table readable sync does not own. */
function everythingElse(db: DatabaseSync): string {
  const names = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return JSON.stringify(
    names
      .filter((t) => !t.name.startsWith('_sync_readable_'))
      .map((t) => [t.name, db.prepare(`SELECT * FROM "${t.name}"`).all()]),
  );
}

/** The store file as a kill at this moment leaves it. */
function killed<T>(read: (db: DatabaseSync) => T): T {
  const image = join(dir, 'image.db');
  for (const ext of ['', '-wal', '-shm']) rmSync(image + ext, { force: true });
  copyFileSync(dbPath, image);
  if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${image}-wal`);
  const db = new DatabaseSync(image);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

describe('the steps (T15185)', () => {
  it.each(
    STATES,
  )('from %s: the listed steps only; any other throws and writes nothing', async (state) => {
    const db = await store();
    for (const [step, to] of STEPS) {
      db.exec('BEGIN');
      walk(db, PATH[state]);
      expect(stateOf(db)).toBe(state);
      const before = readReadableStreams(db);
      const want = to[state];
      if (want === undefined) {
        expect(() => takeReadableStep(db, [SHARED], step), step.kind).toThrow(ReadableStepError);
        expect(readReadableStreams(db)).toEqual(before);
      } else {
        expect(takeReadableStep(db, [SHARED], step)[0]?.state, step.kind).toBe(want);
      }
      db.exec('ROLLBACK');
    }
  });

  it('closes and switches only on a matching comparison, and switches only on one since the close', async () => {
    const db = await store();
    walk(db, [trial]);
    expect(() => walk(db, [close])).toThrow(/did not match/);
    walk(db, [compared('incomplete', null)]);
    expect(() => walk(db, [close])).toThrow(/did not match/);
    walk(db, [compared('verified', null), close]);
    expect(() => walk(db, [{ kind: 'switch' }])).toThrow(/since the close/);
    expect(() => walk(db, [compared('verified', null)])).toThrow(/another closing point/);
    walk(db, [compared('verified', 9, { maySwitch: false })]);
    expect(() => walk(db, [{ kind: 'switch' }])).toThrow(/since the close/);
    expect(stateOf(db)).toBe('closing');
  });

  it('takes a step for both streams or for none', async () => {
    const db = await store();
    walk(db, TO_CLOSING, BOTH);
    walk(db, [compared('verified', 9)]);
    expect(() => walk(db, [{ kind: 'switch' }], BOTH)).toThrow(ReadableStepError);
    expect(readReadableStreams(db).map((s) => s.state)).toEqual(['closing', 'closing']);
    walk(db, [compared('verified', 9)], [PERSONAL]);
    walk(db, [{ kind: 'switch' }], BOTH);
    expect(readReadableStreams(db).map((s) => s.state)).toEqual(['open', 'open']);
  });

  it('marks change neither the state nor each other', async () => {
    const db = await store();
    walk(db, TO_OPEN);
    markReadableStream(db, SHARED, { blocked: 'server update needed' });
    const s = markReadableStream(db, SHARED, { stop: 'push-stopped' });
    expect(s).toMatchObject({
      state: 'open',
      stop: 'push-stopped',
      blocked: 'server update needed',
    });
    expect(markReadableStream(db, SHARED, { blocked: null })).toMatchObject({
      state: 'open',
      stop: 'push-stopped',
      blocked: null,
    });
  });
});

describe('a kill and a restart (T15185)', () => {
  it.each(STATES)('in %s: a step is there whole or not at all', async (state) => {
    const db = await store();
    walk(db, PATH[state]);
    const before = readReadableStreams(db);
    const [step] = STEPS.filter(([, to]) => to[state] !== undefined).at(
      -1,
    ) as (typeof STEPS)[number];

    db.exec('BEGIN IMMEDIATE');
    takeReadableStep(db, [SHARED], step);
    expect(killed(readReadableStreams)).toEqual(before);
    db.exec('COMMIT');
    const after = readReadableStreams(db);
    expect(after).not.toEqual(before);
    expect(killed(readReadableStreams)).toEqual(after);
    expect(readReadableStreams(await restart())).toEqual(after);
  });
});

describe('local work (T15185 AC4, AC5)', () => {
  it.each([
    ['a row', ROW_DIFFERS, 'trial'],
    ['a file', FILE_MISSING, 'trial'],
    ['a row', ROW_DIFFERS, 'closing'],
    ['a file', FILE_MISSING, 'closing'],
  ] as const)('a failed comparison of %s (%o) in %s leaves reads, writes and unsent work as they were', async (_what, found, state) => {
    let db = await store();
    addTask(db, 'T1');
    seal(db);
    addTask(db, 'T2');
    walk(db, state === 'trial' ? [trial] : TO_CLOSING);
    const before = everythingElse(db);
    const failed = compared('mismatch', state === 'trial' ? null : 9, found);
    walk(db, [failed]);
    expect(everythingElse(db)).toBe(before);

    db = await restart();
    expect(readReadableStreams(db)[0]).toMatchObject({ state, comparison: found });
    expect(tasks(db)).toBe(2);
    const unsent = sealed(db);
    addTask(db, 'T3');
    seal(db);
    expect(tasks(db)).toBe(3);
    expect(sealed(db)).toBeGreaterThan(unsent);
  });

  it('no step and no mark writes anything but its own tables, and local writes go on in every state', async () => {
    const db = await store();
    addTask(db, 'T0');
    // The first step installs nothing more: the journal schema is already there.
    for (const state of STATES) {
      const before = everythingElse(db);
      db.exec('DELETE FROM _sync_readable_stream');
      walk(db, PATH[state]);
      markReadableStream(db, SHARED, { stop: 'stopped', blocked: 'x' });
      expect(everythingElse(db), state).toBe(before);
      const n = sealed(db);
      addTask(db, `T-${state}`);
      seal(db);
      expect(sealed(db), state).toBeGreaterThan(n);
    }
    expect(tasks(db)).toBe(1 + STATES.length);
  });
});

describe('what goes with a step (T15185)', () => {
  const rows = (db: DatabaseSync, table: string): number =>
    count(db, `SELECT count(*) AS n FROM _sync_readable_${table}`);

  it('upload progress goes with its handshake; pages with their epoch; numbers with their replica; the outbox and set-aside rows stay', async () => {
    const db = await store();
    walk(db, TO_CLOSING);
    db.exec(`
      INSERT INTO _sync_readable_upload VALUES ('h1', 0, 'x', NULL);
      INSERT INTO _sync_readable_upload_row VALUES ('h1', '${SHARED}', 't', 'u', 'd', 0);
      INSERT INTO _sync_readable_outbox VALUES ('${SHARED}', 'r1', 0, 'r1:1', 0, 1, '{}', 'x', NULL, 'now');
      INSERT INTO _sync_readable_aside VALUES ('${SHARED}', 't', 'u', '{}', 'unknown column', 'now');
      INSERT INTO _sync_readable_page VALUES ('${SHARED}', 0, '{}');
      INSERT INTO _sync_readable_numbers VALUES ('${SHARED}', 'r1', 'tasks_tasks', 500, 699, 500);
    `);
    walk(db, [compared('verified', 9)]);
    expect([rows(db, 'upload'), rows(db, 'upload_row')]).toEqual([1, 1]);
    walk(db, [{ kind: 'switch' }]);
    expect([rows(db, 'upload'), rows(db, 'upload_row')]).toEqual([0, 0]);

    db.exec("UPDATE _sync_readable_stream SET pull_cursor = 'c', confirmed_seq = 4");
    // A copied store: same epoch, so its cursor and pages still count.
    walk(db, [{ kind: 'rejoin', epoch: 'e1' }]);
    expect(rows(db, 'page')).toBe(1);
    expect(readReadableStreams(db)[0]).toMatchObject({ pullCursor: 'c', epoch: 'e1' });
    walk(db, [rejoin]);
    expect(rows(db, 'page')).toBe(0);
    // The old epoch stays its own until the rejoin ends.
    expect(readReadableStreams(db)[0]).toMatchObject({
      pullCursor: null,
      epoch: 'e1',
      rejoinEpoch: 'e2',
    });
    expect(rows(db, 'numbers')).toBe(1);
    expect(() => walk(db, [{ kind: 'rejoined', replicaId: 'r1' }])).toThrow(/new replica id/);
    walk(db, [{ kind: 'rejoined', replicaId: 'r2' }]);
    expect(rows(db, 'numbers')).toBe(0);
    expect([rows(db, 'outbox'), rows(db, 'aside')]).toEqual([1, 1]);
    expect(readReadableStreams(db)[0]).toMatchObject({
      state: 'open',
      epoch: 'e2',
      rejoinEpoch: null,
      replicaId: 'r2',
      confirmedSeq: null,
    });
  });
});
