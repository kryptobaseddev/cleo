/**
 * Where each stream of this store stands in readable sync (T15185; cleo-nexus
 * doc cloud-source-of-truth §6.6), and every step it may take.
 *
 * | State | Who decides |
 * |---|---|
 * | `old` (also: no row) | this device, over the encrypted path |
 * | `trial`, `closing` | this device; a failed comparison changes nothing |
 * | `open` | the server |
 * | `rejoining` | the server; push waits for a new replica id |
 *
 * A step records what the server already answered; nothing here makes a call.
 * It writes only `_sync_readable_*` tables: never a user row, never the
 * encrypted journal. Local reads and writes do not look at this state.
 *
 * @task T15185
 * @module store/sync/readable-stream
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  ReadableSyncComparison,
  ReadableSyncState,
  ReadableSyncStop,
} from '@cleocode/contracts';
import { ensureSyncSchema, hasTable } from './schema.js';

/** One stream's row (`_sync_readable_stream`). */
export interface ReadableStream {
  readonly stream: string;
  readonly state: ReadableSyncState;
  /** What the server stopped, or null. */
  readonly stop: ReadableSyncStop | null;
  /** Why this device cannot go on, or null. */
  readonly blocked: string | null;
  /** The server epoch this device pushes under. */
  readonly epoch: string | null;
  /** The new epoch while rejoining: pulls name it, pushes wait. */
  readonly rejoinEpoch: string | null;
  /** The replica the handshake and the outbox belong to. */
  readonly replicaId: string | null;
  readonly handshakeId: string | null;
  /** The closing point the server gave, while closing. */
  readonly closedAt: number | null;
  /** The server's `next`; null pulls from the beginning. */
  readonly pullCursor: string | null;
  /** The highest replicaSeq whose outcome is stored. */
  readonly confirmedSeq: number | null;
  /** The last comparison of the running or last handshake. */
  readonly comparison: ReadableSyncComparison | null;
}

/** One step, with what the server answered. */
export type ReadableStep =
  | {
      /** A trial handshake started; it replaces an earlier trial. */
      readonly kind: 'trial';
      readonly epoch: string;
      readonly replicaId: string;
      readonly handshakeId: string;
    }
  /** A comparison came back. The state stays, whatever it says. */
  | { readonly kind: 'compare'; readonly comparison: ReadableSyncComparison }
  /** The server closed the old log at `closedAt`. */
  | { readonly kind: 'close'; readonly closedAt: number }
  /** The server switched the streams of this handshake. */
  | { readonly kind: 'switch' }
  /** The close was taken back or ran out: the encrypted path is in charge again. */
  | { readonly kind: 'reopen' }
  /** Another device switched the stream; `cursor` is where the pull goes on. */
  | {
      readonly kind: 'join';
      readonly epoch: string;
      readonly replicaId: string;
      readonly cursor: string | null;
    }
  /** The server has a new epoch, or this store was copied or restored. */
  | { readonly kind: 'rejoin'; readonly epoch: string }
  /** The new replica id and what is to be offered are recorded (same transaction). */
  | { readonly kind: 'rejoined'; readonly replicaId: string };

/** From which states each step is allowed. Everything else throws. */
export const READABLE_STEP_FROM: Readonly<
  Record<ReadableStep['kind'], readonly ReadableSyncState[]>
> = {
  trial: ['old', 'trial'],
  compare: ['trial', 'closing'],
  close: ['trial'],
  switch: ['closing'],
  reopen: ['closing'],
  join: ['old', 'trial'],
  rejoin: ['open', 'rejoining'],
  rejoined: ['rejoining'],
};

/** A step the stream's state does not allow. Nothing was written. */
export class ReadableStepError extends Error {
  readonly code = 'E_SYNC_READABLE_STEP';

  constructor(
    readonly stream: string,
    readonly state: ReadableSyncState,
    readonly step: string,
    why: string,
  ) {
    super(`readable sync of ${stream}: step '${step}' is not allowed in state '${state}': ${why}`);
    this.name = 'ReadableStepError';
  }
}

/**
 * The stream after `step`. Pure.
 *
 * @param s - The stream now.
 * @param step - The step.
 * @returns The stream afterwards.
 * @throws {ReadableStepError} When the step is not allowed now.
 */
export function nextReadableStream(s: ReadableStream, step: ReadableStep): ReadableStream {
  const need = (ok: boolean, why: string): void => {
    // @sync-invariant none:local-only a caller's step out of order; the stream's row stays as it is
    if (!ok) throw new ReadableStepError(s.stream, s.state, step.kind, why);
  };
  const from = READABLE_STEP_FROM[step.kind];
  need(from.includes(s.state), `it needs ${from.join(' or ')}`);
  switch (step.kind) {
    case 'trial':
      return {
        ...s,
        state: 'trial',
        epoch: step.epoch,
        replicaId: step.replicaId,
        handshakeId: step.handshakeId,
        comparison: null,
      };
    case 'compare':
      need(step.comparison.closedAt === s.closedAt, 'the comparison is for another closing point');
      return { ...s, comparison: step.comparison };
    case 'close':
      need(s.comparison?.status === 'verified', 'the last comparison did not match');
      return { ...s, state: 'closing', closedAt: step.closedAt };
    case 'switch':
      need(
        s.comparison?.status === 'verified' &&
          s.comparison.maySwitch &&
          s.comparison.closedAt === s.closedAt,
        'no matching comparison since the close',
      );
      return { ...s, state: 'open', handshakeId: null, closedAt: null };
    case 'reopen':
      return { ...s, state: 'old', handshakeId: null, closedAt: null };
    case 'join':
      return {
        ...s,
        state: 'open',
        epoch: step.epoch,
        replicaId: step.replicaId,
        handshakeId: null,
        pullCursor: step.cursor,
      };
    case 'rejoin':
      return {
        ...s,
        state: 'rejoining',
        rejoinEpoch: step.epoch,
        // Another epoch does not know the old cursor. A copied store keeps it.
        pullCursor: step.epoch === pullEpoch(s) ? s.pullCursor : null,
      };
    case 'rejoined':
      need(step.replicaId !== s.replicaId, 'it needs a new replica id');
      return {
        ...s,
        state: 'open',
        epoch: s.rejoinEpoch,
        rejoinEpoch: null,
        replicaId: step.replicaId,
        confirmedSeq: null,
      };
  }
}

/** The epoch a pull names: the new one as soon as a rejoin began. */
function pullEpoch(s: ReadableStream): string | null {
  return s.rejoinEpoch ?? s.epoch;
}

/**
 * Take one step for the streams of one handshake or one replica: all of them
 * or none, in one transaction (a savepoint when the caller holds one, so a
 * caller can record its own work with the step).
 *
 * What belonged to a finished handshake (upload progress), an earlier epoch
 * (staged pages) or an earlier replica (number blocks) goes in the same
 * transaction. The outbox and the rows set aside are never dropped here.
 *
 * @param db - The store.
 * @param streams - The streams that take the step together.
 * @param step - The step.
 * @param now - The `updated_at` stamp.
 * @returns The streams afterwards, in the given order.
 * @throws {ReadableStepError} When a stream may not take it. Nothing is written.
 */
export function takeReadableStep(
  db: DatabaseSync,
  streams: readonly string[],
  step: ReadableStep,
  now: Date = new Date(),
): ReadableStream[] {
  return update(db, streams, now, (s) => {
    const next = nextReadableStream(s, step);
    if (next.handshakeId !== s.handshakeId) {
      db.prepare('DELETE FROM _sync_readable_upload WHERE handshake_id = ?').run(s.handshakeId);
      db.prepare('DELETE FROM _sync_readable_upload_row WHERE handshake_id = ?').run(s.handshakeId);
    }
    if (pullEpoch(next) !== pullEpoch(s)) {
      db.prepare('DELETE FROM _sync_readable_page WHERE stream = ?').run(s.stream);
    }
    if (next.replicaId !== s.replicaId) {
      db.prepare('DELETE FROM _sync_readable_numbers WHERE stream = ? AND replica_id = ?').run(
        s.stream,
        s.replicaId,
      );
    }
    return next;
  });
}

/**
 * Set or clear a stream's marks. They never change its state or any data; a
 * mark left out stays as it is.
 *
 * @param db - The store.
 * @param stream - The stream.
 * @param marks - `stop`: what the server stopped; `blocked`: why this device
 *   cannot go on. Null clears.
 * @param now - The `updated_at` stamp.
 * @returns The stream afterwards.
 */
export function markReadableStream(
  db: DatabaseSync,
  stream: string,
  marks: Partial<Pick<ReadableStream, 'stop' | 'blocked'>>,
  now: Date = new Date(),
): ReadableStream {
  return update(db, [stream], now, (s) => ({ ...s, ...marks }))[0] as ReadableStream;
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
      `SELECT stream, state, stop, blocked, epoch, rejoin_epoch AS rejoinEpoch,
              replica_id AS replicaId, handshake_id AS handshakeId, closed_at AS closedAt,
              pull_cursor AS pullCursor, confirmed_seq AS confirmedSeq,
              comparison_json AS comparisonJson
         FROM _sync_readable_stream ORDER BY stream`,
    )
    .all() as Array<Omit<ReadableStream, 'comparison'> & { comparisonJson: string | null }>;
  return rows.map(({ comparisonJson, ...row }) => ({
    ...row,
    comparison:
      comparisonJson === null ? null : (JSON.parse(comparisonJson) as ReadableSyncComparison),
  }));
}

/** A stream without a row: the encrypted path, nothing recorded. */
function untouched(stream: string): ReadableStream {
  return {
    stream,
    state: 'old',
    stop: null,
    blocked: null,
    epoch: null,
    rejoinEpoch: null,
    replicaId: null,
    handshakeId: null,
    closedAt: null,
    pullCursor: null,
    confirmedSeq: null,
    comparison: null,
  };
}

/** Read, change and write the rows of `streams` in one transaction. */
function update(
  db: DatabaseSync,
  streams: readonly string[],
  now: Date,
  change: (s: ReadableStream) => ReadableStream,
): ReadableStream[] {
  ensureSyncSchema(db);
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT readable_stream' : 'BEGIN IMMEDIATE');
  try {
    const known = new Map(readReadableStreams(db).map((s) => [s.stream, s]));
    const put = db.prepare(
      `INSERT INTO _sync_readable_stream
         (stream, state, stop, blocked, epoch, rejoin_epoch, replica_id, handshake_id, closed_at,
          pull_cursor, confirmed_seq, comparison_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (stream) DO UPDATE SET
         state = excluded.state, stop = excluded.stop, blocked = excluded.blocked,
         epoch = excluded.epoch, rejoin_epoch = excluded.rejoin_epoch,
         replica_id = excluded.replica_id, handshake_id = excluded.handshake_id,
         closed_at = excluded.closed_at, pull_cursor = excluded.pull_cursor,
         confirmed_seq = excluded.confirmed_seq, comparison_json = excluded.comparison_json,
         updated_at = excluded.updated_at`,
    );
    const out = streams.map((stream) => {
      const s = change(known.get(stream) ?? untouched(stream));
      put.run(
        s.stream,
        s.state,
        s.stop,
        s.blocked,
        s.epoch,
        s.rejoinEpoch,
        s.replicaId,
        s.handshakeId,
        s.closedAt,
        s.pullCursor,
        s.confirmedSeq,
        s.comparison === null ? null : JSON.stringify(s.comparison),
        now.toISOString(),
      );
      return s;
    });
    db.exec(nested ? 'RELEASE readable_stream' : 'COMMIT');
    return out;
  } catch (err) {
    db.exec(nested ? 'ROLLBACK TO readable_stream; RELEASE readable_stream' : 'ROLLBACK');
    throw err;
  }
}
