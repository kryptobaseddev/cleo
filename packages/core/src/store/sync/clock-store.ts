/**
 * The persisted HLC clock (journal spec §1.4).
 *
 * `_sync_clock(replica_id, phys, ctr)` is local-only. It is read and written
 * only inside the caller's `BEGIN IMMEDIATE` transaction (every seal and every
 * apply), so two processes serialize on the SQLite write lock and no clock
 * state lives in process memory across transactions.
 *
 * @task T12342
 * @module store/sync/clock-store
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  encodeHlc,
  genesisHlc,
  type Hlc,
  isWithinSkew,
  MAX_DRIFT_MS,
  maxHlc,
  parseHlc,
  receive,
  tick,
} from './hlc.js';
import { hasTable } from './schema.js';

/**
 * Journal tables whose `hlc` column can hold this replica's timestamps. The
 * clock heals to their maximum on open, which covers a store restored from a
 * copy taken between a seal and its clock write. They arrive with the sealer
 * (S3); a missing table is skipped.
 */
export const CLOCK_HEAL_SOURCES: ReadonlyArray<{ table: string; column: string }> = [
  { table: '_sync_op', column: 'hlc' },
  { table: '_sync_row_meta', column: 'hlc' },
];

/**
 * `_sync_meta` key: the server's clock as push last observed it (§1.3), JSON
 * `{offsetMs, atMs}` — `offsetMs` is the server's date minus this device's
 * clock, `atMs` this device's clock when it was observed.
 */
export const SERVER_CLOCK_KEY = 'sync.server_clock';

/** How long an observed server date bounds sealing (§1.3: "a server date from the last 24 h"). */
export const SERVER_CLOCK_TTL_MS = 24 * 60 * 60 * 1000;

/** The stored server clock record: exactly `{offsetMs, atMs}`, both finite numbers. */
export interface ServerClockJson {
  readonly offsetMs: number;
  readonly atMs: number;
}

/**
 * Whether `value` is a {@link ServerClockJson} with no other keys. Exported
 * for the zod-equivalence test (T15077).
 *
 * @param value - A parsed clock record.
 * @returns True when it is exactly `{offsetMs, atMs}` with finite numbers.
 */
export function isServerClockJson(value: unknown): value is ServerClockJson {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const record = value as Record<string, unknown>;
  return keys.length === 2 && Number.isFinite(record.offsetMs) && Number.isFinite(record.atMs);
}

/**
 * The highest physical candidate a seal may use now (journal spec §1.3, local
 * clock ahead): the server's date, estimated from the last observed offset,
 * plus `MAX_DRIFT`. Null when no server date from the last 24 h is known, the
 * record is unreadable, or this clock was set back since the observation (a
 * corrected clock: the offset no longer holds): sealing is then unclamped.
 * Read-only.
 *
 * @param db - The store.
 * @param nowMs - This device's clock.
 * @param maxDriftMs - The bound; defaults to {@link MAX_DRIFT_MS}.
 */
export function sealWallCeiling(
  db: DatabaseSync,
  nowMs: number,
  maxDriftMs: number = MAX_DRIFT_MS,
): number | null {
  if (!hasTable(db, '_sync_meta')) return null;
  const row = db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(SERVER_CLOCK_KEY) as
    | { value: string }
    | undefined;
  if (row === undefined) return null;
  let parsed: ServerClockJson;
  try {
    const r: unknown = JSON.parse(row.value);
    if (!isServerClockJson(r)) return null;
    parsed = r;
  } catch {
    return null;
  }
  // A clock now earlier than when the offset was observed was set back since
  // (the correction of a clock that ran ahead): the offset is stale, and
  // using it would stamp seals in the past. Wait for the next server date.
  if (nowMs < parsed.atMs) return null;
  if (nowMs - parsed.atMs > SERVER_CLOCK_TTL_MS) return null;
  return nowMs + parsed.offsetMs + maxDriftMs;
}

/** Offset of the replica id inside an encoded HLC (13 + 1 + 6 + 1). */
const REPLICA_OFFSET = 21;

function assertInTransaction(db: DatabaseSync, what: string): void {
  if (!db.isTransaction) {
    // @sync-invariant none:local-only a caller bug (clock bookkeeping outside its transaction); the clock is per-store state, not a synced row
    throw new Error(`${what} must run inside the caller's BEGIN IMMEDIATE transaction`);
  }
}

/**
 * The stored clock of a replica, or its genesis when none is stored.
 */
export function loadClock(db: DatabaseSync, replica: string): Hlc {
  const row = db.prepare('SELECT phys, ctr FROM _sync_clock WHERE replica_id = ?').get(replica) as
    | { phys: number; ctr: number }
    | undefined;
  return row ? { phys: row.phys, ctr: row.ctr, replica } : genesisHlc(replica);
}

/** Store a clock value. Caller holds the transaction. */
export function storeClock(db: DatabaseSync, h: Hlc): void {
  assertInTransaction(db, 'storeClock');
  db.prepare(
    'INSERT INTO _sync_clock (replica_id, phys, ctr) VALUES (?, ?, ?) ' +
      'ON CONFLICT(replica_id) DO UPDATE SET phys = excluded.phys, ctr = excluded.ctr',
  ).run(h.replica, h.phys, h.ctr);
}

/**
 * Issue the next local HLC and persist the clock. Caller holds the
 * transaction.
 *
 * @param wallMs - The physical candidate (§1.2).
 * @returns The issued timestamp, encoded.
 */
export function tickClock(db: DatabaseSync, replica: string, wallMs: number): string {
  assertInTransaction(db, 'tickClock');
  const next = tick(loadClock(db, replica), wallMs);
  storeClock(db, next);
  return encodeHlc(next);
}

/**
 * Merge a received HLC into the persisted clock, unless it is beyond the skew
 * bound: then nothing is written and the caller must hold the transaction
 * (see `SkewHold`). Caller holds the transaction.
 *
 * @returns `{ held: false, clock }` after a merge, `{ held: true }` otherwise.
 */
export function receiveClock(
  db: DatabaseSync,
  replica: string,
  remote: string,
  nowMs: number,
  maxDriftMs: number = MAX_DRIFT_MS,
): { held: false; clock: string } | { held: true } {
  assertInTransaction(db, 'receiveClock');
  const r = parseHlc(remote);
  if (!isWithinSkew(r, nowMs, maxDriftMs)) return { held: true };
  const next = receive(loadClock(db, replica), r, nowMs);
  storeClock(db, next);
  return { held: false, clock: encodeHlc(next) };
}

/**
 * A replica's stored clock and the largest HLC it is known to have issued:
 * the stored clock, or the maximum of {@link CLOCK_HEAL_SOURCES}. Read-only.
 *
 * Only an HLC above the clock can move it, and encoded HLCs sort in clock
 * order, so each source is read as an index range above the best so far: this
 * runs on every store open (T15613).
 */
function issuedClock(
  db: DatabaseSync,
  replica: string,
  sources: ReadonlyArray<{ table: string; column: string }>,
): { stored: Hlc; best: Hlc } {
  const stored = loadClock(db, replica);
  let best = stored;
  for (const { table, column } of sources) {
    if (!/^[a-z_][a-z0-9_]*$/.test(table) || !/^[a-z_][a-z0-9_]*$/.test(column)) {
      // @sync-invariant none:local-only a heal source is a compiled-in identifier, not row data; the clock is per-store state
      throw new Error(`invalid clock heal source ${table}.${column}`);
    }
    if (!hasTable(db, table)) continue;
    const row = db
      .prepare(
        `SELECT MAX(${column}) AS h FROM ${table} WHERE ${column} > ? AND substr(${column}, ?) = ?`,
      )
      .get(encodeHlc(best), REPLICA_OFFSET + 1, replica) as { h: string | null } | undefined;
    if (row?.h) best = maxHlc(best, { ...parseHlc(row.h), replica });
  }
  return { stored, best };
}

const clockBehind = (c: { stored: Hlc; best: Hlc }): boolean =>
  c.best.phys !== c.stored.phys || c.best.ctr !== c.stored.ctr;

/**
 * Whether {@link healClock} would move the replica's clock. Read-only, needs
 * no transaction; a seal committing between its reads can only answer true.
 *
 * @param db - The store.
 * @param replica - The replica id.
 * @returns True when the stored clock is behind an HLC the replica issued.
 * @task T15633
 */
export function clockHealDue(db: DatabaseSync, replica: string): boolean {
  return clockBehind(issuedClock(db, replica, CLOCK_HEAL_SOURCES));
}

/**
 * Heal a replica's clock to the largest HLC it is known to have issued
 * ({@link issuedClock}). Caller holds the transaction.
 *
 * @returns The healed clock.
 */
export function healClock(
  db: DatabaseSync,
  replica: string,
  sources: ReadonlyArray<{ table: string; column: string }> = CLOCK_HEAL_SOURCES,
): Hlc {
  assertInTransaction(db, 'healClock');
  const clock = issuedClock(db, replica, sources);
  if (clockBehind(clock)) storeClock(db, clock.best);
  return clock.best;
}

/**
 * Run `fn` inside `BEGIN IMMEDIATE`, committing on return and rolling back
 * on a throw. The clock primitives above require such a transaction.
 */
export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}
