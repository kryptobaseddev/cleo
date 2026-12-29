/**
 * Where this store and its streams stand in readable sync (T15185; cleo-nexus
 * doc cloud-source-of-truth §6.6), and every step they may take.
 *
 * | State | Who is in charge |
 * |---|---|
 * | `old` (also: no row) | this device, over the encrypted path |
 * | `trial`, `closing` | this device; a failed comparison changes nothing |
 * | `open`, `push-stopped`, `stopped` | the server |
 * | `rejoining` | the server; push waits for a new replica id |
 * | `before-switch` | nobody: the server was restored to before the switch; wait |
 *
 * The server decides the state, by its own clock. The device stores what it is
 * about to ask ({@link intendHandshake}), and after the answer, a lost answer
 * or a restart it takes over what the server says ({@link takeServerState}).
 * No timer here changes a state, and nothing here makes a call.
 *
 * Writes go only to `_sync_readable_*` tables and, when a stream opens, to
 * the store's minimum writer version: never to a user row or the encrypted
 * journal. Local reads and writes do not look at this state.
 *
 * @task T15185
 * @module store/sync/readable-stream
 */

import type { DatabaseSync } from 'node:sqlite';
import type { ReadableSyncComparison, ReadableSyncState } from '@cleocode/contracts';
import { ensureGlobalReplica, ensureProjectReplica, type SyncOpenOptions } from './replica.js';
import { ensureSyncSchema, hasTable } from './schema.js';
import { raiseMinWriterVersion } from './writer-version.js';

/** One stream's row (`_sync_readable_stream`). */
export interface ReadableStream {
  readonly stream: string;
  readonly state: ReadableSyncState;
  /** Why this device cannot go on, or null. Never changes the state. */
  readonly blocked: string | null;
  /** The epoch this device may push under; null until the stream first opened here. */
  readonly epoch: string | null;
  /** The epoch the server has. It differs from `epoch` until a rejoin is finished. */
  readonly serverEpoch: string | null;
  readonly handshakeId: string | null;
  /** The closing point the server gave. */
  readonly closedAt: number | null;
  /** The handshake call that is out and not answered yet. */
  readonly intent: HandshakeIntent | null;
  /** The server's `next`; null pulls from the beginning. */
  readonly pullCursor: string | null;
  /** The highest replicaSeq whose outcome is stored. */
  readonly confirmedSeq: number | null;
  /** The last comparison of the running or last handshake. */
  readonly comparison: ReadableSyncComparison | null;
}

/** The store's own record (`_sync_readable_store`): the replica id belongs to it, not to a stream. */
export interface ReadableStore {
  readonly replicaId: string;
  /** The new id while a change is under way, else null. */
  readonly nextReplicaId: string | null;
  /** The streams whose waiting transactions are settled for that change. */
  readonly settled: readonly string[];
}

/** A handshake call that changes something on the server. */
export type HandshakeIntent = 'trial' | 'close' | 'switch' | 'reopen';

/** What `GET …/handshake` says, as far as the state needs it. */
export interface HandshakeFacts {
  readonly epoch: string;
  readonly state: 'old' | 'closing' | 'open' | 'push-stopped' | 'stopped';
  readonly closedAt: number | null;
  readonly running: {
    readonly handshakeId: string;
    readonly replicaId: string;
    readonly status: string;
  } | null;
  /** How the last handshake of this store's own replica stands. */
  readonly replica: { readonly status: string | null };
}

/** The states a handshake call may be made from. */
export const HANDSHAKE_FROM: Readonly<Record<HandshakeIntent, readonly ReadableSyncState[]>> = {
  trial: ['old', 'trial', 'before-switch'],
  close: ['trial'],
  switch: ['closing'],
  reopen: ['closing'],
};

/** A step the stream's or the store's state does not allow. Nothing was written. */
export class ReadableStepError extends Error {
  readonly code = 'E_SYNC_READABLE_STEP';

  constructor(subject: string, step: string, why: string) {
    super(`readable sync of ${subject}: '${step}' is not allowed now: ${why}`);
    this.name = 'ReadableStepError';
  }
}

/** The store file is a copy or was restored: it has another replica id than its readable streams. */
export class ReadableCopyError extends Error {
  readonly code = 'E_SYNC_READABLE_COPY';

  constructor(
    readonly recorded: string,
    readonly active: string,
  ) {
    super(
      `this store was copied or restored: its readable streams belong to replica ${recorded}, it is now ${active}. Its replica id has to change before any call.`,
    );
    this.name = 'ReadableCopyError';
  }
}

function need(ok: boolean, subject: string, step: string, why: string): void {
  // @sync-invariant none:local-only a caller's step out of order; no row was written
  if (!ok) throw new ReadableStepError(subject, step, why);
}

/** Whether the server is in charge of a stream in this state. */
const serving = (state: string): state is 'open' | 'push-stopped' | 'stopped' =>
  state === 'open' || state === 'push-stopped' || state === 'stopped';

/** Where a stream without a handshake stands. One that was open never goes back to the encrypted path. */
const home = (s: ReadableStream): ReadableSyncState => (s.epoch === null ? 'old' : 'before-switch');

/**
 * The stream after the server said where it stands. Pure, and total: the
 * server's word is taken over in every state.
 *
 * @param s - The stream now.
 * @param facts - What the server says.
 * @param replicaId - The store's replica id, by which its own handshake is known.
 * @returns The stream afterwards. `old` with an open server means that another
 *   device switched it: then {@link joinReadableStreams}.
 */
export function followServer(
  s: ReadableStream,
  facts: HandshakeFacts,
  replicaId: string,
): ReadableStream {
  const base: ReadableStream = {
    ...s,
    intent: null,
    serverEpoch: facts.epoch,
    // Another epoch does not know the old cursor.
    pullCursor: facts.epoch === s.serverEpoch ? s.pullCursor : null,
  };
  const ended: ReadableStream = { ...base, handshakeId: null, closedAt: null };

  if (serving(s.state) || s.state === 'rejoining') {
    if (!serving(facts.state)) return { ...ended, state: 'before-switch' };
    if (s.state === 'rejoining' || facts.epoch !== s.epoch) return { ...ended, state: 'rejoining' };
    return { ...ended, state: facts.state };
  }
  const own = facts.running?.replicaId === replicaId ? facts.running : null;
  if (own !== null) {
    return {
      ...base,
      state: own.status === 'closing' ? 'closing' : 'trial',
      handshakeId: own.handshakeId,
      closedAt: own.status === 'closing' ? facts.closedAt : null,
      comparison: own.handshakeId === s.handshakeId ? s.comparison : null,
    };
  }
  if (serving(facts.state)) {
    // Opened before, and open again: what this device still has is offered under a new replica id.
    if (s.epoch !== null) return { ...ended, state: 'rejoining' };
    if (s.state === 'closing' && facts.replica.status === 'switched')
      return { ...ended, state: facts.state, epoch: facts.epoch };
  }
  return { ...ended, state: home(s) };
}

/**
 * The replica id to name in the next call, after checking that this file is
 * still the store that id was given to. Run it before every network call, in
 * every state: a copy that spoke with the original's id would answer for it.
 *
 * It runs the store's bind check, so a copied, restored or foreign file gets
 * its new replica id here, as at any canonical open.
 *
 * @param db - The store, outside a transaction.
 * @param open - The store file and its scope.
 * @returns The store's active replica id.
 * @throws {ReadableCopyError} When the id changed: {@link beginReplicaChange} first.
 */
export function checkReadableStore(db: DatabaseSync, open: SyncOpenOptions): string {
  const { replicaId } =
    open.scope === 'project' ? ensureProjectReplica(db, open) : ensureGlobalReplica(db, open);
  const known = readReadableStore(db);
  if (known === null) {
    write(db, () => {
      putStore(db, { replicaId, nextReplicaId: null, settled: [] }, new Date());
    });
  } else if (replicaId !== (known.nextReplicaId ?? known.replicaId)) {
    // @sync-invariant none:local-only this device's own file identity; nothing was sent or written
    throw new ReadableCopyError(known.replicaId, replicaId);
  }
  return replicaId;
}

/**
 * Store what the next handshake call asks, before it is made. Until the server
 * said where the stream stands, no other handshake call may follow.
 *
 * @param db - The store.
 * @param streams - Every stream of the handshake.
 * @param intent - The call.
 * @param open - For {@link checkReadableStore}, which runs first.
 * @param now - The `updated_at` stamp.
 * @returns The streams afterwards, in the given order.
 * @throws {ReadableStepError} When the call may not be made now.
 * @throws {ReadableCopyError} When this file is a copy.
 */
export function intendHandshake(
  db: DatabaseSync,
  streams: readonly string[],
  intent: HandshakeIntent,
  open: SyncOpenOptions,
  now: Date = new Date(),
): ReadableStream[] {
  checkReadableStore(db, open);
  return update(db, streams, now, (s, store) => {
    const check = (ok: boolean, why: string): void => need(ok, s.stream, intent, why);
    const from = HANDSHAKE_FROM[intent];
    check(store.nextReplicaId === null, 'the replica id of the store is changing');
    check(from.includes(s.state), `the state is ${s.state}, it needs ${from.join(' or ')}`);
    check(s.intent === null, `ask the server first what became of '${s.intent}'`);
    const c = s.comparison;
    if (intent === 'close') check(c?.status === 'verified', 'the last comparison did not match');
    // Proven but not yet `maySwitch`: the server stores the base, answers
    // `base-waiting` until it has it, and the switch is asked again.
    if (intent === 'switch')
      check(
        c?.status === 'verified' && (c.proven ?? c.maySwitch) && c.closedAt === s.closedAt,
        'no matching comparison since the close',
      );
    return { ...s, intent };
  });
}

/**
 * Take over what the server says about the streams of one handshake: after an
 * answer, a lost answer, a restart, or a refusal that names another state or
 * epoch. All of them or none.
 *
 * @param db - The store.
 * @param streams - The streams the facts are about.
 * @param facts - What the server says.
 * @param now - The `updated_at` stamp.
 * @returns The streams afterwards, in the given order.
 */
export function takeServerState(
  db: DatabaseSync,
  streams: readonly string[],
  facts: HandshakeFacts,
  now: Date = new Date(),
): ReadableStream[] {
  return update(db, streams, now, (s, store) => followServer(s, facts, store.replicaId));
}

/**
 * Store a comparison of the running handshake. The state stays, whatever it
 * says. Null after a new page went up: an earlier comparison counts no more.
 *
 * @param db - The store.
 * @param streams - The streams of the handshake.
 * @param handshakeId - The handshake the comparison was made in.
 * @param comparison - The comparison, or null.
 * @param now - The `updated_at` stamp.
 * @returns The streams afterwards, in the given order.
 * @throws {ReadableStepError} When it is for another handshake or closing point.
 */
export function recordComparison(
  db: DatabaseSync,
  streams: readonly string[],
  handshakeId: string,
  comparison: ReadableSyncComparison | null,
  now: Date = new Date(),
): ReadableStream[] {
  return update(db, streams, now, (s) => {
    need(s.handshakeId === handshakeId, s.stream, 'compare', 'another handshake is running');
    need(
      comparison === null || comparison.closedAt === s.closedAt,
      s.stream,
      'compare',
      'the comparison is for another closing point',
    );
    return { ...s, comparison };
  });
}

/**
 * Open streams that another device switched, once this one has the old log up
 * to the closing point and the base (the caller's own work, in the same
 * transaction).
 *
 * @param db - The store.
 * @param streams - The streams.
 * @param at - The server's epoch and state, and the cursor to pull from.
 * @param now - The `updated_at` stamp.
 * @returns The streams afterwards, in the given order.
 * @throws {ReadableStepError} When a stream is not `old`.
 */
export function joinReadableStreams(
  db: DatabaseSync,
  streams: readonly string[],
  at: {
    readonly epoch: string;
    readonly state: 'open' | 'push-stopped' | 'stopped';
    readonly cursor: string | null;
  },
  now: Date = new Date(),
): ReadableStream[] {
  return update(db, streams, now, (s, store) => {
    need(store.nextReplicaId === null, s.stream, 'join', 'the replica id of the store is changing');
    need(s.state === 'old' && s.intent === null, s.stream, 'join', `the state is ${s.state}`);
    return {
      ...s,
      state: at.state,
      epoch: at.epoch,
      serverEpoch: at.epoch,
      pullCursor: at.cursor,
    };
  });
}

/**
 * Move a stream's pull on, in the transaction that applied its staged pages.
 * The pages go with it.
 *
 * @param db - The store.
 * @param stream - The stream.
 * @param to - The server's `next` and the highest replicaSeq whose outcome is stored.
 * @param now - The `updated_at` stamp.
 * @throws {ReadableStepError} When the stream is not pulled now.
 */
export function finishPull(
  db: DatabaseSync,
  stream: string,
  to: { readonly cursor: string; readonly confirmedSeq: number | null },
  now: Date = new Date(),
): void {
  write(db, () => {
    const s = pullingStream(db, stream);
    replaceStream(db, s, { ...s, pullCursor: to.cursor, confirmedSeq: to.confirmedSeq }, now, true);
  });
}

/**
 * The stream, when its pages may be stored and applied now. Read-only.
 *
 * @param db - The store.
 * @param stream - The stream.
 * @returns The stream.
 * @throws {ReadableStepError} When the server is not in charge of it, it is stopped, or it rejoins.
 */
export function pullingStream(db: DatabaseSync, stream: string): ReadableStream {
  const s = readReadableStreams(db).find((k) => k.stream === stream) ?? untouched(stream);
  need(
    (s.state === 'open' || s.state === 'push-stopped') && s.epoch === s.serverEpoch,
    stream,
    'pull',
    `the state is ${s.state}`,
  );
  return s;
}

/**
 * Set or clear why this device cannot go on. The state and all data stay.
 *
 * @param db - The store.
 * @param stream - The stream.
 * @param reason - The reason, or null.
 * @param now - The `updated_at` stamp.
 * @returns The stream afterwards.
 */
export function blockReadableStream(
  db: DatabaseSync,
  stream: string,
  reason: string | null,
  now: Date = new Date(),
): ReadableStream {
  return update(db, [stream], now, (s) => ({ ...s, blocked: reason }))[0] as ReadableStream;
}

/**
 * Start changing the store's replica id (contract "Changing the replica id"):
 * every stream the server is in charge of rejoins, so nothing is pushed until
 * {@link finishReplicaChange}. Again with the same id: nothing changes.
 *
 * Their pull starts at the base again, also within the same epoch: after a
 * restore the rows are older than the cursor, and what lies between would
 * never be pulled. The outbox stays.
 *
 * @param db - The store.
 * @param nextReplicaId - The new id.
 * @param now - The `updated_at` stamp.
 * @returns The store record.
 * @throws {ReadableStepError} When the store has that id already.
 */
export function beginReplicaChange(
  db: DatabaseSync,
  nextReplicaId: string,
  now: Date = new Date(),
): ReadableStore {
  return changeStore(db, now, (store, streams) => {
    need(nextReplicaId !== store.replicaId, 'this store', 'replica change', 'it needs a new id');
    if (store.nextReplicaId === nextReplicaId) return store;
    for (const s of streams) {
      if (serving(s.state) || s.state === 'rejoining')
        replaceStream(db, s, { ...s, state: 'rejoining', pullCursor: null }, now, true);
    }
    return { ...store, nextReplicaId, settled: [] };
  });
}

/**
 * Record that the waiting transactions of a stream are settled against the
 * outcomes of the old replica id (in the caller's transaction that settles them).
 *
 * @param db - The store.
 * @param stream - The stream.
 * @param now - The `updated_at` stamp.
 * @returns The store record.
 * @throws {ReadableStepError} When no change is under way.
 */
export function settleForReplicaChange(
  db: DatabaseSync,
  stream: string,
  now: Date = new Date(),
): ReadableStore {
  return changeStore(db, now, (store) => {
    need(store.nextReplicaId !== null, stream, 'settle', 'no replica change is under way');
    return { ...store, settled: [...new Set([...store.settled, stream])].sort() };
  });
}

/**
 * Take the new replica id for the whole store and open the streams that
 * rejoined, in the transaction in which the caller records what is signed or
 * offered again. The number blocks of the old id go; a handshake ends, because
 * the server bound it to the old id. The outbox stays for the caller.
 *
 * @param db - The store.
 * @param now - The `updated_at` stamp.
 * @returns The store record.
 * @throws {ReadableStepError} Before every rejoining stream is settled.
 */
export function finishReplicaChange(db: DatabaseSync, now: Date = new Date()): ReadableStore {
  return changeStore(db, now, (store, streams) => {
    const { replicaId, nextReplicaId, settled } = store;
    const waiting = streams.filter((s) => s.state === 'rejoining' && !settled.includes(s.stream));
    need(
      nextReplicaId !== null && waiting.length === 0,
      'this store',
      'finish replica change',
      nextReplicaId === null
        ? 'none is under way'
        : `not settled: ${waiting.map((s) => s.stream).join(', ')}`,
    );
    for (const s of streams) {
      const next: ReadableStream = { ...s, confirmedSeq: null };
      if (s.state === 'rejoining') {
        // A stop the server still has comes back with its next answer.
        replaceStream(db, s, { ...next, state: 'open', epoch: s.serverEpoch }, now);
      } else {
        replaceStream(
          db,
          s,
          { ...next, state: home(s), handshakeId: null, closedAt: null, intent: null },
          now,
        );
      }
    }
    db.prepare('DELETE FROM _sync_readable_numbers WHERE replica_id = ?').run(replicaId);
    return { replicaId: nextReplicaId as string, nextReplicaId: null, settled: [] };
  });
}

/**
 * Why the readable-sync tables may not be dropped: they can hold the only copy
 * of a change or a row, and without them an open stream would look like one on
 * the encrypted path. Read-only.
 *
 * @param db - The store.
 * @returns The reasons; empty when nothing would be lost.
 */
export function readableSyncKeeps(db: DatabaseSync): string[] {
  if (!hasTable(db, '_sync_readable_stream')) return [];
  const count = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
  const unsent = count('SELECT count(*) AS n FROM _sync_readable_outbox WHERE outcome IS NULL');
  const aside = count('SELECT count(*) AS n FROM _sync_readable_aside');
  const opened = readReadableStreams(db).filter((s) => s.epoch !== null);
  return [
    ...(unsent > 0 ? [`${unsent} change(s) the server has not decided`] : []),
    ...(aside > 0 ? [`${aside} row(s) set aside`] : []),
    ...opened.map((s) => `${s.stream} is ${s.state}`),
  ];
}

/** The store's readable-sync record, or null before the first call. Read-only. */
export function readReadableStore(db: DatabaseSync): ReadableStore | null {
  if (!hasTable(db, '_sync_readable_store')) return null;
  const row = db
    .prepare(
      'SELECT replica_id AS replicaId, next_replica_id AS nextReplicaId, settled FROM _sync_readable_store',
    )
    .get() as (Omit<ReadableStore, 'settled'> & { settled: string }) | undefined;
  return row === undefined ? null : { ...row, settled: JSON.parse(row.settled) as string[] };
}

/**
 * Every stream of this store that ever started readable sync, by name.
 * Read-only; empty when there is none.
 *
 * @param db - The store.
 * @returns The streams.
 */
export function readReadableStreams(db: DatabaseSync): ReadableStream[] {
  if (!hasTable(db, '_sync_readable_stream')) return [];
  const rows = db
    .prepare(
      `SELECT stream, state, blocked, epoch, server_epoch AS serverEpoch,
              handshake_id AS handshakeId, closed_at_seq AS closedAt, intent,
              pull_cursor AS pullCursor, confirmed_seq AS confirmedSeq, comparison
         FROM _sync_readable_stream ORDER BY stream`,
    )
    .all() as Array<Omit<ReadableStream, 'comparison'> & { comparison: string | null }>;
  return rows.map((row) => ({
    ...row,
    comparison:
      row.comparison === null ? null : (JSON.parse(row.comparison) as ReadableSyncComparison),
  }));
}

/** A stream without a row: the encrypted path, nothing recorded. */
function untouched(stream: string): ReadableStream {
  return {
    stream,
    state: 'old',
    blocked: null,
    epoch: null,
    serverEpoch: null,
    handshakeId: null,
    closedAt: null,
    intent: null,
    pullCursor: null,
    confirmedSeq: null,
    comparison: null,
  };
}

/** Run `fn` in one transaction, or in a savepoint when the caller holds one. */
function write<T>(db: DatabaseSync, fn: () => T): T {
  ensureSyncSchema(db);
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT readable_stream' : 'BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec(nested ? 'RELEASE readable_stream' : 'COMMIT');
    return out;
  } catch (err) {
    db.exec(nested ? 'ROLLBACK TO readable_stream; RELEASE readable_stream' : 'ROLLBACK');
    throw err;
  }
}

/** The store record, which {@link checkReadableStore} made before the first call. */
function storeRecord(db: DatabaseSync): ReadableStore {
  const store = readReadableStore(db);
  need(store !== null, 'this store', 'any step', 'its replica id is not recorded yet');
  return store as ReadableStore;
}

function changeStore(
  db: DatabaseSync,
  now: Date,
  change: (store: ReadableStore, streams: readonly ReadableStream[]) => ReadableStore,
): ReadableStore {
  return write(db, () => {
    const next = change(storeRecord(db), readReadableStreams(db));
    putStore(db, next, now);
    return next;
  });
}

/** Change `streams` together. The streams of one handshake never part. */
function update(
  db: DatabaseSync,
  streams: readonly string[],
  now: Date,
  change: (s: ReadableStream, store: ReadableStore) => ReadableStream,
): ReadableStream[] {
  return write(db, () => {
    const store = storeRecord(db);
    const known = readReadableStreams(db);
    const out = streams.map((stream) => {
      const s = known.find((k) => k.stream === stream) ?? untouched(stream);
      const next = change(s, store);
      const left = known.find(
        (k) =>
          s.handshakeId !== null && k.handshakeId === s.handshakeId && !streams.includes(k.stream),
      );
      need(
        left === undefined ||
          (next.state === s.state &&
            next.intent === s.intent &&
            next.handshakeId === s.handshakeId),
        stream,
        'a step alone',
        `${left?.stream} is in the same handshake`,
      );
      replaceStream(db, s, next, now);
      return next;
    });
    return out;
  });
}

/** Write a stream and drop what its change made void. Outbox and set-aside rows are never dropped. */
function replaceStream(
  db: DatabaseSync,
  s: ReadableStream,
  next: ReadableStream,
  now: Date,
  dropPages = next.serverEpoch !== s.serverEpoch,
): void {
  if (dropPages) {
    db.prepare('DELETE FROM _sync_readable_page WHERE stream = ?').run(s.stream);
  }
  if (next.serverEpoch !== s.serverEpoch || next.handshakeId !== s.handshakeId) {
    db.prepare('DELETE FROM _sync_readable_upload WHERE handshake_id = ?').run(s.handshakeId);
    db.prepare('DELETE FROM _sync_readable_upload_item WHERE handshake_id = ?').run(s.handshakeId);
  }
  // From here on an older CLEO would write what the readable path does not see.
  if (s.epoch === null && next.epoch !== null) raiseMinWriterVersion(db);
  putStream(db, next, now);
}

function putStream(db: DatabaseSync, s: ReadableStream, now: Date): void {
  db.prepare(
    `INSERT INTO _sync_readable_stream
       (stream, state, blocked, epoch, server_epoch, handshake_id, closed_at_seq, intent,
        pull_cursor, confirmed_seq, comparison, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (stream) DO UPDATE SET
       state = excluded.state, blocked = excluded.blocked, epoch = excluded.epoch,
       server_epoch = excluded.server_epoch, handshake_id = excluded.handshake_id,
       closed_at_seq = excluded.closed_at_seq, intent = excluded.intent,
       pull_cursor = excluded.pull_cursor, confirmed_seq = excluded.confirmed_seq,
       comparison = excluded.comparison, updated_at = excluded.updated_at`,
  ).run(
    s.stream,
    s.state,
    s.blocked,
    s.epoch,
    s.serverEpoch,
    s.handshakeId,
    s.closedAt,
    s.intent,
    s.pullCursor,
    s.confirmedSeq,
    s.comparison === null ? null : JSON.stringify(s.comparison),
    now.toISOString(),
  );
}

function putStore(db: DatabaseSync, s: ReadableStore, now: Date): void {
  db.prepare(
    `INSERT INTO _sync_readable_store (id, replica_id, next_replica_id, settled, updated_at)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       replica_id = excluded.replica_id, next_replica_id = excluded.next_replica_id,
       settled = excluded.settled, updated_at = excluded.updated_at`,
  ).run(s.replicaId, s.nextReplicaId, JSON.stringify(s.settled), now.toISOString());
}
