/**
 * Readable sync, the device's side (T15185): what each step may do, what a
 * stop at any write or a lost answer leaves, and that a failed comparison
 * changes nothing for local work. Synthetic stores only; no network.
 *
 * @task T15185
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ReadableSyncComparison, ReadableSyncState } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VAULT_CLEARED_JOURNAL_TABLES } from '../../../cloud/nexus-vault.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../capture.js';
import { setSyncFlag } from '../flags.js';
import { dropSyncMachinery } from '../machinery.js';
import {
  beginReplicaChange,
  blockReadableStream,
  checkReadableStore,
  finishReplicaChange,
  HANDSHAKE_FROM,
  type HandshakeFacts,
  type HandshakeIntent,
  intendHandshake,
  joinReadableStreams,
  ReadableCopyError,
  ReadableStepError,
  readReadableStore,
  readReadableStreams,
  recordComparison,
  settleForReplicaChange,
  takeServerState,
} from '../readable-stream.js';
import { activeReplica, rebindReplica, type SyncOpenOptions } from '../replica.js';
import { sealPending } from '../sealer.js';
import { readMinWriterVersion } from '../writer-version.js';

const SHARED = 'project:p1';
const PERSONAL = 'personal:p1:u1';
const BOTH = [SHARED, PERSONAL];

type State = ReadableSyncState;
const STATES: readonly State[] = [
  'old',
  'trial',
  'closing',
  'open',
  'push-stopped',
  'stopped',
  'rejoining',
  'before-switch',
];

const compared = (
  status: ReadableSyncComparison['status'],
  closedAt: number | null,
  found: Partial<ReadableSyncComparison> = {},
): ReadableSyncComparison => ({
  status,
  maySwitch: status === 'verified' && closedAt !== null,
  closedAt,
  differences: [],
  missingFiles: [],
  ...found,
});
const ROW_DIFFERS = { differences: [{ stream: SHARED, table: 'tasks_tasks', what: 'rows' }] };
const FILE_MISSING = { missingFiles: [{ stream: SHARED, table: 'docs_attachments', count: 1 }] };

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
    replica: activeReplica(db, 'project')?.replicaId ?? '',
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
      .map((t) => {
        const rows = db.prepare(`SELECT * FROM "${t.name}"`);
        rows.setReadBigInts(true);
        return [t.name, rows.all()];
      }),
    (_k, v) => (typeof v === 'bigint' ? String(v) : v),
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

const open = (): SyncOpenOptions => ({ dbPath, scope: 'project', mode: 'live' });
const mine = (db: DatabaseSync): string => activeReplica(db, 'project')?.replicaId ?? '';
const stateOf = (db: DatabaseSync, stream = SHARED): State | undefined =>
  readReadableStreams(db).find((s) => s.stream === stream)?.state;
const all = (db: DatabaseSync) => ({
  store: readReadableStore(db),
  streams: readReadableStreams(db),
});

/** What the server says; `running` and `last` are about `replicaId`. */
function says(
  state: HandshakeFacts['state'],
  o: { epoch?: string; running?: [string, string]; status?: string; last?: string } = {},
): HandshakeFacts {
  const [handshakeId, replicaId] = o.running ?? [];
  return {
    epoch: o.epoch ?? 'e1',
    state,
    closedAt: state === 'old' ? null : 9,
    running:
      handshakeId === undefined || replicaId === undefined
        ? null
        : {
            handshakeId,
            replicaId,
            status: o.status ?? (state === 'closing' ? 'closing' : 'trial'),
          },
    replica: { status: o.last ?? null },
  };
}

/** Bring a fresh store's streams to `state`, as the later steps will: ask, answer, take over. */
function reach(db: DatabaseSync, state: State, streams: readonly string[] = [SHARED]): void {
  checkReadableStore(db, open());
  takeServerState(db, streams, says('old'));
  if (state === 'old') return;
  intendHandshake(db, streams, 'trial', open());
  takeServerState(db, streams, says('old', { running: ['h1', mine(db)] }));
  recordComparison(db, streams, 'h1', compared('verified', null));
  if (state === 'trial') return;
  intendHandshake(db, streams, 'close', open());
  takeServerState(db, streams, says('closing', { running: ['h1', mine(db)] }));
  recordComparison(db, streams, 'h1', compared('verified', 9));
  if (state === 'closing') return;
  intendHandshake(db, streams, 'switch', open());
  takeServerState(db, streams, says('open', { last: 'switched' }));
  if (state === 'open') return;
  if (state === 'rejoining') takeServerState(db, streams, says('open', { epoch: 'e2' }));
  else if (state === 'before-switch') takeServerState(db, streams, says('old', { epoch: 'e2' }));
  else takeServerState(db, streams, says(state));
}

/**
 * Run `step` with a stop at its 1st, 2nd, … write until it gets through. After
 * each stop, and in the file as a kill leaves it, everything is as before.
 *
 * @returns How many writes it has.
 */
function stopAtEachWrite(db: DatabaseSync, step: () => unknown): number {
  const before = all(db);
  const run = StatementSync.prototype.run;
  for (let at = 1; ; at++) {
    let n = 0;
    const spy = vi.spyOn(StatementSync.prototype, 'run').mockImplementation(function (
      this: StatementSync,
      ...args: Parameters<StatementSync['run']>
    ) {
      n += 1;
      if (n === at) {
        expect(killed(all)).toEqual(before);
        throw new Error('stopped here');
      }
      return run.apply(this, args);
    });
    let stopped = false;
    try {
      step();
    } catch (err) {
      expect(String(err)).toContain('stopped here');
      stopped = true;
    } finally {
      spy.mockRestore();
    }
    if (!stopped) {
      expect(killed(all)).toEqual(all(db));
      return at - 1;
    }
    expect(db.isTransaction).toBe(false);
    expect(all(db)).toEqual(before);
  }
}

describe('the server decides (T15185)', () => {
  it.each(STATES)('from %s: only the listed handshake calls may be made', async (state) => {
    const db = await store();
    reach(db, state);
    const before = all(db);
    for (const intent of Object.keys(HANDSHAKE_FROM) as HandshakeIntent[]) {
      db.exec('SAVEPOINT t');
      const ask = () => intendHandshake(db, [SHARED], intent, open());
      // The comparison that allows a switch does not allow a second close.
      if (HANDSHAKE_FROM[intent].includes(state)) expect(ask()[0]?.intent, intent).toBe(intent);
      else expect(ask, intent).toThrow(ReadableStepError);
      expect(stateOf(db)).toBe(state);
      db.exec('ROLLBACK TO t; RELEASE t');
      expect(all(db)).toEqual(before);
    }
    const base = { epoch: 'e1', state: 'open', cursor: null } as const;
    const running = state === 'trial' || state === 'closing';
    const refused: Array<() => unknown> = [
      () => recordComparison(db, [SHARED], 'h1', compared('verified', running ? 8 : null)),
      () => recordComparison(db, [SHARED], 'h0', null),
      () => settleForReplicaChange(db, SHARED),
      () => finishReplicaChange(db),
      () => beginReplicaChange(db, mine(db)),
      ...(state === 'old' ? [] : [() => joinReadableStreams(db, [SHARED], base)]),
    ];
    for (const step of refused) {
      expect(step).toThrow(ReadableStepError);
      expect(all(db)).toEqual(before);
    }
  });

  /** From, what the server says, and the state afterwards. `me` is this store, `x` another. */
  const TOLD: ReadonlyArray<readonly [State, string, (me: string) => HandshakeFacts, State]> = [
    ['old', 'nothing runs', () => says('old'), 'old'],
    ['old', 'my trial runs', (me) => says('old', { running: ['h1', me] }), 'trial'],
    ['old', 'another trial runs', () => says('old', { running: ['h9', 'x'] }), 'old'],
    [
      'old',
      'my close came through late',
      (me) => says('closing', { running: ['h1', me] }),
      'closing',
    ],
    ['old', 'another device switched', () => says('open'), 'old'],
    ['trial', 'it was replaced', () => says('old', { running: ['h9', 'x'] }), 'old'],
    ['trial', 'it ran out', () => says('old', { last: 'expired' }), 'old'],
    ['trial', 'it closed', (me) => says('closing', { running: ['h1', me] }), 'closing'],
    ['closing', 'it still runs', (me) => says('closing', { running: ['h1', me] }), 'closing'],
    ['closing', 'it ran out', () => says('old', { last: 'expired' }), 'old'],
    ['closing', 'it switched', () => says('open', { last: 'switched' }), 'open'],
    ['closing', 'it switched and stopped', () => says('stopped', { last: 'switched' }), 'stopped'],
    [
      'closing',
      'it ran out, another device switched',
      () => says('open', { last: 'expired' }),
      'old',
    ],
    ['open', 'pushes stopped', () => says('push-stopped'), 'push-stopped'],
    ['open', 'a new epoch', () => says('open', { epoch: 'e2' }), 'rejoining'],
    ['open', 'restored to before the switch', () => says('old', { epoch: 'e2' }), 'before-switch'],
    ['push-stopped', 'all stopped', () => says('stopped'), 'stopped'],
    ['stopped', 'it goes on', () => says('open'), 'open'],
    ['stopped', 'a new epoch', () => says('open', { epoch: 'e2' }), 'rejoining'],
    ['rejoining', 'still open', () => says('open', { epoch: 'e2' }), 'rejoining'],
    ['rejoining', 'restored again', () => says('closing', { epoch: 'e3' }), 'before-switch'],
    ['before-switch', 'nothing runs', () => says('old', { epoch: 'e2' }), 'before-switch'],
    [
      'before-switch',
      'my new trial runs',
      (me) => says('old', { epoch: 'e2', running: ['h2', me] }),
      'trial',
    ],
    [
      'before-switch',
      'another device switched again',
      () => says('open', { epoch: 'e2' }),
      'rejoining',
    ],
  ];
  it.each(TOLD)('%s, %s', async (from, _what, facts, to) => {
    const db = await store();
    reach(db, from);
    stopAtEachWrite(db, () => {
      expect(takeServerState(db, [SHARED], facts(mine(db)), new Date(1))[0]?.state).toBe(to);
    });
    expect(stateOf(await restart())).toBe(to);
  });

  it('a stream that was open never returns to the encrypted path, and reopens only through a rejoin', async () => {
    const db = await store();
    reach(db, 'before-switch');
    intendHandshake(db, [SHARED], 'trial', open());
    takeServerState(db, [SHARED], says('old', { epoch: 'e2', running: ['h2', mine(db)] }));
    takeServerState(db, [SHARED], says('old', { epoch: 'e2', last: 'expired' }));
    expect(stateOf(db)).toBe('before-switch');
    takeServerState(db, [SHARED], says('closing', { epoch: 'e2', running: ['h3', mine(db)] }));
    takeServerState(db, [SHARED], says('open', { epoch: 'e2', last: 'switched' }));
    expect(readReadableStreams(db)[0]).toMatchObject({
      state: 'rejoining',
      epoch: 'e1',
      serverEpoch: 'e2',
    });
  });

  it('after a lost answer no further call is made before the server was asked', async () => {
    let db = await store();
    reach(db, 'closing');
    expect(
      stopAtEachWrite(db, () => intendHandshake(db, [SHARED], 'switch', open())),
    ).toBeGreaterThan(0);
    db = await restart();
    expect(readReadableStreams(db)[0]).toMatchObject({ state: 'closing', intent: 'switch' });
    expect(() => intendHandshake(db, [SHARED], 'reopen', open())).toThrow(/ask the server first/);
    takeServerState(db, [SHARED], says('open', { last: 'switched' }));
    expect(readReadableStreams(db)[0]).toMatchObject({ state: 'open', intent: null, epoch: 'e1' });
  });

  it('asks to close and to switch only after a matching comparison, for a switch one since the close', async () => {
    const db = await store();
    reach(db, 'trial');
    for (const c of [null, compared('mismatch', null), compared('incomplete', null)]) {
      recordComparison(db, [SHARED], 'h1', c);
      expect(() => intendHandshake(db, [SHARED], 'close', open())).toThrow(/did not match/);
    }
    recordComparison(db, [SHARED], 'h1', compared('verified', null));
    takeServerState(db, [SHARED], says('closing', { running: ['h1', mine(db)] }));
    expect(() => intendHandshake(db, [SHARED], 'switch', open())).toThrow(/since the close/);
    expect(() => recordComparison(db, [SHARED], 'h1', compared('verified', null))).toThrow(
      /closing point/,
    );
    expect(() => recordComparison(db, [SHARED], 'h0', compared('verified', 9))).toThrow(
      /another handshake/,
    );
    for (const no of [{ maySwitch: false }, { proven: false, maySwitch: true }]) {
      recordComparison(db, [SHARED], 'h1', compared('verified', 9, no));
      expect(() => intendHandshake(db, [SHARED], 'switch', open())).toThrow(/since the close/);
    }
  });

  it('a proven project asks to switch again and again while the server stores the base', async () => {
    const db = await store();
    reach(db, 'closing');
    recordComparison(
      db,
      [SHARED],
      'h1',
      compared('verified', 9, { proven: true, maySwitch: false }),
    );
    const waiting = says('closing', { running: ['h1', mine(db)] });
    for (let i = 0; i < 2; i++) {
      intendHandshake(db, [SHARED], 'switch', open());
      takeServerState(db, [SHARED], waiting);
      expect(readReadableStreams(db)[0]).toMatchObject({ state: 'closing', intent: null });
    }
    intendHandshake(db, [SHARED], 'switch', open());
    takeServerState(db, [SHARED], says('open', { last: 'switched' }));
    expect(stateOf(db)).toBe('open');
  });

  it('the streams of one handshake move together or not at all', async () => {
    const db = await store();
    reach(db, 'closing', BOTH);
    const switched = says('open', { last: 'switched' });
    expect(() => takeServerState(db, [SHARED], switched)).toThrow(/same handshake/);
    expect(() => intendHandshake(db, [PERSONAL], 'switch', open())).toThrow(/same handshake/);
    expect(stopAtEachWrite(db, () => takeServerState(db, BOTH, switched))).toBeGreaterThan(2);
    expect(readReadableStreams(db).map((s) => s.state)).toEqual(['open', 'open']);
  });

  it('a stream another device switched opens with the base; an older CLEO may write no more', async () => {
    const db = await store();
    reach(db, 'old');
    db.exec("DELETE FROM _sync_meta WHERE key = 'min_writer_version'");
    const at = { epoch: 'e1', state: 'open', cursor: 'c' } as const;
    expect(stopAtEachWrite(db, () => joinReadableStreams(db, [SHARED], at))).toBeGreaterThan(1);
    expect(readReadableStreams(db)[0]).toMatchObject({
      state: 'open',
      epoch: 'e1',
      pullCursor: 'c',
    });
    expect(readMinWriterVersion(db)).toBeDefined();
    expect(() => joinReadableStreams(db, [SHARED], at)).toThrow(ReadableStepError);
  });
});

describe('the replica id belongs to the store (T15185)', () => {
  it.each(STATES)('in %s: a copied file makes no call before its id changed', async (state) => {
    reach(await store(), state);
    const before = all(await restart());
    _resetDualScopeDbCache();
    const original = `${dbPath}.original`;
    renameSync(dbPath, original);
    copyFileSync(original, dbPath);
    const db = await store();
    expect(() => checkReadableStore(db, open())).toThrow(ReadableCopyError);
    for (const i of Object.keys(HANDSHAKE_FROM) as HandshakeIntent[]) {
      expect(() => intendHandshake(db, [SHARED], i, open())).toThrow(ReadableCopyError);
    }
    expect(all(db)).toEqual(before);
    beginReplicaChange(db, mine(db));
    expect(checkReadableStore(db, open())).toBe(mine(db));
  });

  it('changes for both streams in one step, after both are settled, with a stop at every write', async () => {
    let db = await store();
    reach(db, 'open', BOTH);
    const old = mine(db);
    expect(() => beginReplicaChange(db, old)).toThrow(/new id/);
    rebindReplica(db, open());
    const id = mine(db);
    expect(id).not.toBe(old);
    expect(() => settleForReplicaChange(db, SHARED)).toThrow(/no replica change/);
    expect(() => finishReplicaChange(db)).toThrow(/none is under way/);
    expect(stopAtEachWrite(db, () => beginReplicaChange(db, id))).toBe(5);
    expect(readReadableStreams(db).map((s) => s.state)).toEqual(['rejoining', 'rejoining']);
    stopAtEachWrite(db, () => settleForReplicaChange(db, SHARED));
    db = await restart();
    expect(beginReplicaChange(db, id)).toEqual({
      replicaId: old,
      nextReplicaId: id,
      settled: [SHARED],
    });
    expect(() => finishReplicaChange(db)).toThrow(`not settled: ${PERSONAL}`);
    settleForReplicaChange(db, PERSONAL);
    stopAtEachWrite(db, () => finishReplicaChange(db));
    expect(readReadableStore(db)).toEqual({ replicaId: id, nextReplicaId: null, settled: [] });
    expect(readReadableStreams(db).map((s) => s.state)).toEqual(['open', 'open']);
  });

  it('a member who may not push goes on pulling under the new epoch and keeps the old one for pushing', async () => {
    const db = await store();
    reach(db, 'rejoining');
    db.exec("UPDATE _sync_readable_stream SET pull_cursor = 'c2'");
    takeServerState(db, [SHARED], says('open', { epoch: 'e2' }));
    expect(readReadableStreams(db)[0]).toMatchObject({
      state: 'rejoining',
      epoch: 'e1',
      serverEpoch: 'e2',
      pullCursor: 'c2',
    });
    beginReplicaChange(db, 'r2');
    expect(readReadableStreams(db)[0]?.pullCursor).toBeNull();
    db.exec("UPDATE _sync_readable_stream SET pull_cursor = 'c3'");
    settleForReplicaChange(db, SHARED);
    finishReplicaChange(db);
    expect(readReadableStreams(db)[0]).toMatchObject({
      state: 'open',
      epoch: 'e2',
      pullCursor: 'c3',
    });
  });
});

describe('local work (T15185 AC4, AC5)', () => {
  it.each([
    ['a row', 'trial', ROW_DIFFERS],
    ['a file', 'trial', FILE_MISSING],
    ['a row', 'closing', ROW_DIFFERS],
    ['a file', 'closing', FILE_MISSING],
  ] as const)('a failed comparison of %s in %s leaves reads, writes and unsent work as they were', async (_what, state, found) => {
    let db = await store();
    addTask(db, 'T1');
    seal(db);
    addTask(db, 'T2');
    reach(db, state);
    const before = everythingElse(db);
    const failed = compared('mismatch', state === 'trial' ? null : 9, found);
    stopAtEachWrite(db, () => recordComparison(db, [SHARED], 'h1', failed));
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

  it.each(
    STATES,
  )('on the way to %s nothing but its own tables is written, and local writes go on', async (state) => {
    const db = await store();
    addTask(db, 'T0');
    checkReadableStore(db, open());
    const before = everythingElse(db);
    reach(db, state);
    blockReadableStream(db, SHARED, 'server update needed');
    expect(readReadableStreams(db)[0]).toMatchObject({ state, blocked: 'server update needed' });
    expect(everythingElse(db)).toBe(before);
    const n = sealed(db);
    addTask(db, 'T1');
    seal(db);
    expect(sealed(db)).toBeGreaterThan(n);
    expect(tasks(db)).toBe(2);
  });
});

describe('what a step makes void, and what stays (T15185)', () => {
  const rows = (db: DatabaseSync, table: string): number =>
    count(db, `SELECT count(*) AS n FROM _sync_readable_${table}`);
  const fill = (db: DatabaseSync, r: string): void =>
    db.exec(`
      INSERT INTO _sync_readable_upload VALUES ('h1', 'e1', 0, 'x', NULL);
      INSERT INTO _sync_readable_upload_item VALUES ('h1', 'e1', '${SHARED}', 'row', 't', 'u', 'd', 0);
      INSERT INTO _sync_readable_outbox VALUES ('${SHARED}', '${r}', 0, 'r:1', 0, 1, '{}', '["x"]', NULL, 'now');
      INSERT INTO _sync_readable_aside VALUES ('${SHARED}', 't', 'u', '{}', 'unknown column', 'now');
      INSERT INTO _sync_readable_page VALUES ('${SHARED}', 0, '{}');
      INSERT INTO _sync_readable_numbers VALUES ('${SHARED}', '${r}', 'tasks_tasks', 500, 699, 500);
    `);

  it('uploads go with their handshake or epoch, pages with their epoch, numbers with their replica; outbox and set-aside rows stay', async () => {
    const db = await store();
    reach(db, 'closing');
    fill(db, mine(db));
    takeServerState(db, [SHARED], says('closing', { running: ['h1', mine(db)] }));
    expect([rows(db, 'upload'), rows(db, 'upload_item')]).toEqual([1, 1]);
    takeServerState(db, [SHARED], says('open', { last: 'switched' }));
    expect([rows(db, 'upload'), rows(db, 'upload_item'), rows(db, 'page')]).toEqual([0, 0, 1]);
    takeServerState(db, [SHARED], says('open', { epoch: 'e2' }));
    expect([rows(db, 'page'), rows(db, 'numbers')]).toEqual([0, 1]);
    beginReplicaChange(db, 'r2');
    settleForReplicaChange(db, SHARED);
    finishReplicaChange(db);
    expect([rows(db, 'numbers'), rows(db, 'outbox'), rows(db, 'aside')]).toEqual([0, 1, 1]);
  });

  it.each([
    'open',
    'push-stopped',
    'stopped',
    'rejoining',
  ] as const)('a cloud restore over a store in %s: the pull starts at the base, unsent changes stay', async (state) => {
    const db = await store();
    reach(db, state);
    fill(db, mine(db));
    db.exec("UPDATE _sync_readable_stream SET pull_cursor = 'c5'");
    const { serverEpoch } = readReadableStreams(db)[0] ?? {};
    rebindReplica(db, open());
    beginReplicaChange(db, mine(db));
    expect(readReadableStreams(db)[0]).toMatchObject({
      state: 'rejoining',
      epoch: 'e1',
      serverEpoch,
      pullCursor: null,
    });
    expect([rows(db, 'page'), rows(db, 'outbox'), rows(db, 'aside')]).toEqual([0, 1, 1]);
  });

  it('the sync tables are not dropped while they hold the only copy of something, or a stream was open', async () => {
    const db = await store();
    reach(db, 'trial');
    fill(db, mine(db));
    const drop = () => dropSyncMachinery(db);
    expect(drop).toThrow(/1 change\(s\) the server has not decided; 1 row\(s\) set aside/);
    db.exec('DELETE FROM _sync_readable_outbox');
    expect(drop).toThrow(/1 row\(s\) set aside/);
    addTask(db, 'T1');
    expect(rows(db, 'aside')).toBe(1);
    db.exec('DELETE FROM _sync_readable_aside; SAVEPOINT t');
    expect(drop().tables).toContain('_sync_readable_stream');
    db.exec('ROLLBACK TO t; RELEASE t');
    takeServerState(db, [SHARED], says('closing', { running: ['h1', mine(db)] }));
    takeServerState(db, [SHARED], says('open', { last: 'switched' }));
    expect(drop).toThrow(/project:p1 is open/);
  });

  it('a vault snapshot empties every readable-sync table; a new one has to be listed', async () => {
    const db = await store();
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_sync\\_readable%' ESCAPE '\\' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(names).toHaveLength(8);
    expect(
      names.map((n) => n.name).filter((n) => !VAULT_CLEARED_JOURNAL_TABLES.includes(n)),
    ).toEqual([]);
  });
});
