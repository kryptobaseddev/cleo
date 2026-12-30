/**
 * The receive inbox (T12344; journal spec §3.1, §3.2).
 *
 * Every received transaction is staged in `_sync_inbox` in stream order,
 * keyed by `(stream, seq, txn_idx)`, so a re-pull stages nothing twice. The
 * applier ({@link stagedTxns} → apply → {@link markTxns}) moves each through
 * its statuses:
 *
 * - `staged`: received, not yet tried;
 * - `pending`: waits for something it needs (a never-seen row or reference,
 *   or a pending transaction it depends on); retried on every pass;
 * - `held-skew`: its HLC is beyond the skew bound; retried, FIFO per replica;
 * - `applied`, `conflict`, `void`: tried; `conflict` and `void` carry their
 *   records in `_sync_conflict` and are revivable;
 * - `refused-schema`: written by a newer schema or format, or naming a table
 *   or column this store lacks; retried by every apply call
 *   ({@link reopenRefusedSchema}), so it applies once the schema has what it
 *   names (T13719), never skipped.
 *
 * A split transaction (`part: [i, n]`) is returned only once all n parts are
 * staged, as one transaction whose ops are the parts' ops in order (Q18).
 *
 * @module store/sync/inbox
 * @task T12344
 */

import type { DatabaseSync } from 'node:sqlite';
import { LEDGER_TXN_VERSION, LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { withImmediateTransaction } from './clock-store.js';
import { parseHlc } from './hlc.js';
import { hasTable } from './schema.js';

/** A transaction's apply status in the inbox. */
export type InboxStatus =
  | 'staged'
  | 'pending'
  | 'applied'
  | 'void'
  | 'conflict'
  | 'held-skew'
  | 'refused-schema';

/** The statuses the applier tries again. */
export const OPEN_INBOX_STATUSES: readonly InboxStatus[] = ['staged', 'pending', 'held-skew'];

/**
 * The statuses of a transaction not applied yet: the open ones and
 * `refused-schema`. A journal checkpoint lists them as pending and carries
 * their rows in its bundle (journal spec §2.11 §6; T12999).
 */
export const UNRESOLVED_INBOX_STATUSES: readonly InboxStatus[] = [
  ...OPEN_INBOX_STATUSES,
  'refused-schema',
];

/** One staged row's position in the stream. */
export interface InboxKey {
  readonly stream: string;
  readonly seq: number;
  readonly txnIdx: number;
}

/** One verified segment's transactions, as the receiver stages them. */
export interface InboxSegment {
  /** The segment's stream sequence number. */
  readonly seq: number;
  readonly replicaId: string;
  /** The origin replica's gap-free segment number. */
  readonly replicaSeq: number;
  readonly deviceId: string;
  /** The segment's `schemaVersion` (§2.9). */
  readonly schemaVersion: number;
  /** The decoded transactions, in segment order (secrets still inner-sealed). */
  readonly txns: readonly LedgerTxn[];
}

/** One transaction the applier may try, its parts joined. */
export interface StagedTxn {
  /** Position of its first part. */
  readonly key: InboxKey;
  /** Every part's position, in part order (one entry when not split). */
  readonly parts: readonly InboxKey[];
  readonly replicaId: string;
  readonly replicaSeq: number;
  readonly deviceId: string;
  readonly schemaVersion: number;
  /** The status it was staged under: `staged`, `pending` or `held-skew`. */
  readonly status: InboxStatus;
  /** The transaction, ops of every part in order, `hlc` the largest. */
  readonly txn: LedgerTxn;
  /** When only some of its ops apply (T16168): the index each had in the whole transaction. */
  readonly opIdx?: readonly number[];
}

type InboxRow = {
  stream: string;
  seq: number;
  txn_idx: number;
  replica_id: string;
  replica_seq: number;
  device_id: string;
  schema_version: number;
  txn_json: string;
  status: InboxStatus;
};

/**
 * Stage a verified segment's transactions. Rows already staged (same
 * stream, seq, index) are left alone, so a re-pull is idempotent.
 *
 * Exactly-once beyond the inbox's own rows is the receiver's: it stages only
 * segments past its persisted `_sync_cursor` and advances the cursor in the
 * same transaction (§3.1 step 3), so a segment whose applied rows were
 * pruned after a verified checkpoint is never staged again. Counter deltas
 * rely on it.
 *
 * @param db - The store (the journal schema applied); opens its own
 *   transaction unless the caller holds one.
 * @param stream - The stream id.
 * @param segment - The segment and its decoded transactions.
 * @param nowIso - The staging time.
 * @returns How many transactions were newly staged.
 */
export function stageTxns(
  db: DatabaseSync,
  stream: string,
  segment: InboxSegment,
  nowIso: string,
): number {
  const run = (): number => {
    const ins = db.prepare(
      `INSERT INTO _sync_inbox (stream, seq, txn_idx, replica_id, replica_seq, device_id,
         schema_version, txn_json, hlc, status, staged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?)
       ON CONFLICT (stream, seq, txn_idx) DO NOTHING`,
    );
    let staged = 0;
    segment.txns.forEach((txn, i) => {
      const r = ins.run(
        stream,
        segment.seq,
        i,
        segment.replicaId,
        segment.replicaSeq,
        segment.deviceId,
        segment.schemaVersion,
        JSON.stringify(txn),
        txn.hlc,
        nowIso,
      );
      staged += Number(r.changes);
    });
    return staged;
  };
  return db.isTransaction ? run() : withImmediateTransaction(db, run);
}

const keyOf = (r: InboxRow): InboxKey => ({ stream: r.stream, seq: r.seq, txnIdx: r.txn_idx });

/** The split-transaction marker a refused part's reason carries (T13242). */
const txnMarker = (txn: string): string => `[txn ${txn}]`;

/** A refused row's txn id, from its JSON or, when that is unreadable, its text. */
function txnIdOf(text: string): string | null {
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw === 'object' && raw !== null && 'txn' in raw && typeof raw.txn === 'string') {
      return raw.txn;
    }
  } catch {
    // not JSON: fall back to the text
  }
  return /"txn"\s*:\s*"([^"\\]+)"/.exec(text)?.[1] ?? null;
}

/**
 * A staged row's transaction, or why it cannot be read (T13234): a format
 * newer than this build (`E_SCHEMA_AHEAD`), or a malformed row.
 */
function parseStaged(r: InboxRow): LedgerTxn | string {
  let raw: unknown;
  try {
    raw = JSON.parse(r.txn_json);
  } catch {
    return 'malformed transaction: not JSON';
  }
  const ok = LedgerTxn.safeParse(raw);
  if (ok.success) return ok.data;
  const v =
    typeof raw === 'object' && raw !== null && 'v' in raw && typeof raw.v === 'number' ? raw.v : 0;
  if (v > LEDGER_TXN_VERSION || r.schema_version > SYNC_SCHEMA_VERSION) {
    return `E_SCHEMA_AHEAD: transaction format v${v} (segment schemaVersion ${r.schema_version}) is newer than this build; upgrade CLEO to apply it`;
  }
  return `malformed transaction: ${ok.error.issues[0]?.message ?? 'invalid'}`;
}

/** Per store and `stream|replica`: the HLCs of its own ops, read up to a seq. */
const ownWrites = new WeakMap<DatabaseSync, Map<string, { upTo: number; hlcs: Set<string> }>>();

/**
 * Whether the replica an HLC names sent the write itself: one of its own
 * transactions in the inbox has an op or field at it. The inbox is read once
 * per replica and then only where it grew, and only when a merge asks. False
 * when the row is no longer there.
 *
 * @param db - The store.
 * @param stream - The stream id.
 * @param hlc - The HLC of a write.
 * @returns Whether that write is proven to be on the stream.
 */
export function sentByItself(db: DatabaseSync, stream: string, hlc: string): boolean {
  const { replica } = parseHlc(hlc);
  const byKey = ownWrites.get(db) ?? new Map<string, { upTo: number; hlcs: Set<string> }>();
  ownWrites.set(db, byKey);
  const key = `${stream}|${replica}`;
  const seen = byKey.get(key) ?? { upTo: -1, hlcs: new Set<string>() };
  byKey.set(key, seen);
  if (seen.hlcs.has(hlc)) return true;
  const { last } = db
    .prepare('SELECT coalesce(max(seq), -1) AS last FROM _sync_inbox WHERE stream = ?')
    .get(stream) as { last: number };
  if (last <= seen.upTo) return false;
  const rows = db
    .prepare('SELECT txn_json FROM _sync_inbox WHERE stream = ? AND seq > ? AND replica_id = ?')
    .iterate(stream, seen.upTo, replica) as Iterable<{ txn_json: string }>;
  for (const r of rows) {
    let ops: LedgerTxn['ops'];
    try {
      ops = (JSON.parse(r.txn_json) as LedgerTxn).ops;
    } catch {
      continue; // malformed: it proves nothing
    }
    for (const op of ops ?? []) {
      seen.hlcs.add(op.h);
      for (const at of Object.values(op.fh ?? {})) seen.hlcs.add(at);
    }
  }
  seen.upTo = last;
  return seen.hlcs.has(hlc);
}

/**
 * The transactions the applier may try, in `(seq, txn_idx)` order: every
 * `staged`, `pending` and `held-skew` row, a split transaction once all of
 * its parts are staged.
 *
 * @param db - The store.
 * @param stream - The stream id.
 * @param limit - At most this many transactions; 0 for all.
 * @returns The transactions, parts joined.
 */
export function stagedTxns(db: DatabaseSync, stream: string, limit = 0): StagedTxn[] {
  const out: StagedTxn[] = [];
  for (const window of stagedWindows(db, stream)) {
    for (const st of window.read()) {
      out.push(st);
      if (limit > 0 && out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * Snapshot the open keys, not their bodies. Each read ends its SQLite statement
 * before apply takes the write lock. Pending rows stay behind the next range.
 * When looking for secrets, skip the pass if no candidate table occurs.
 */
export function stagedWindows(db: DatabaseSync, stream: string, tables?: ReadonlySet<string>) {
  const open = `stream = ? AND status IN (${OPEN_INBOX_STATUSES.map(() => '?').join(', ')})`;
  // stageTxns stores JSON.stringify output. Escaped names in older JSON
  // must still go through the full parser. False positives only cost a read.
  const candidates = [...(tables ?? [])].map((table) => JSON.stringify(table));
  const matches = candidates.map(() => 'instr(txn_json, ?)').join(' OR ') || '1';
  const keys = db
    .prepare(
      `SELECT seq, txn_idx, octet_length(txn_json) AS bytes,
            CASE WHEN instr(txn_json, '"part"') OR instr(txn_json, '\\u')
                 THEN CASE WHEN json_valid(txn_json) THEN json_type(txn_json, '$.part') END END AS part,
            (${matches} OR instr(txn_json, '\\u')) AS candidate
     FROM _sync_inbox WHERE ${open} ORDER BY seq, txn_idx`,
    )
    .all(...candidates, stream, ...OPEN_INBOX_STATUSES);
  if (!keys.some((key) => key.candidate)) return [];
  const range = db.prepare(
    `SELECT stream, seq, txn_idx, replica_id, replica_seq, device_id, schema_version, txn_json, status
     FROM _sync_inbox WHERE ${open} AND (seq, txn_idx) BETWEEN (?, ?) AND (?, ?) ORDER BY seq, txn_idx`,
  );
  // Noncontiguous parts and unreadable siblings must be decided together.
  const split = keys.some((k) => k.part !== null);
  const windows = [];
  for (let start = 0; start < keys.length; ) {
    let end = start;
    let bytes = 0;
    do {
      bytes += Number(keys[end]?.bytes);
      end++;
    } while (end < keys.length && (split || (end - start < 256 && bytes < 2_000_000)));
    const first = keys[start];
    const last = keys[end - 1];
    if (first && last)
      windows.push({
        remaining: keys.length - end,
        read: () =>
          parseRows(
            db,
            stream,
            range.all(
              stream,
              ...OPEN_INBOX_STATUSES,
              first.seq,
              first.txn_idx,
              last.seq,
              last.txn_idx,
            ) as InboxRow[],
          ),
      });
    start = end;
  }
  return windows;
}

function parseRows(db: DatabaseSync, stream: string, rows: InboxRow[]): StagedTxn[] {
  const parsed: Array<{ row: InboxRow; txn: LedgerTxn }> = [];
  const nowIso = new Date().toISOString();
  for (const r of rows) {
    const txn = parseStaged(r);
    if (typeof txn === 'string') {
      // One unreadable row (a newer writer's format) never stalls the stream:
      // it is refused, kept for replay after an upgrade, and the rest flows.
      // Its txn id rides in the reason, so its sibling parts are found even
      // when its JSON is unreadable.
      const id = txnIdOf(r.txn_json);
      const reason = id !== null ? `${txn} ${txnMarker(id)}` : txn;
      markTxns(db, [keyOf(r)], 'refused-schema', { reason, nowIso });
      continue;
    }
    parsed.push({ row: r, txn });
  }
  // A split transaction is refused whole (T13242): when one of its parts was
  // refused (now or in an earlier pass), its other parts can never complete.
  const refusedPart = db.prepare(
    `SELECT 1 FROM _sync_inbox WHERE stream = ? AND replica_id = ? AND status = 'refused-schema'
       AND ((json_valid(txn_json) AND json_extract(txn_json, '$.txn') = ?)
         OR instr(coalesce(reason, ''), ?) > 0) LIMIT 1`,
  );
  for (let i = parsed.length - 1; i >= 0; i--) {
    const p = parsed[i] as (typeof parsed)[number];
    if (!p.txn.part) continue;
    if (!refusedPart.get(stream, p.row.replica_id, p.txn.txn, txnMarker(p.txn.txn))) continue;
    markTxns(db, [keyOf(p.row)], 'refused-schema', {
      reason: `another part of split transaction ${p.txn.txn} was refused`,
      nowIso,
    });
    parsed.splice(i, 1);
  }
  // Parts of one split transaction: same origin replica and txn id.
  const groups = new Map<string, Array<(typeof parsed)[number]>>();
  for (const p of parsed) {
    if (!p.txn.part) continue;
    const g = `${p.row.replica_id}\u0000${p.txn.txn}`;
    groups.set(g, [...(groups.get(g) ?? []), p]);
  }
  const out: StagedTxn[] = [];
  for (const p of parsed) {
    const base = {
      key: keyOf(p.row),
      replicaId: p.row.replica_id,
      replicaSeq: p.row.replica_seq,
      deviceId: p.row.device_id,
      schemaVersion: p.row.schema_version,
      status: p.row.status,
    };
    const part = p.txn.part;
    if (!part) {
      out.push({ ...base, parts: [base.key], txn: p.txn });
      continue;
    }
    if (part[0] !== 1) continue; // returned at its first part
    const all = groups.get(`${p.row.replica_id}\u0000${p.txn.txn}`) ?? [];
    const byIndex = new Map(all.map((x) => [x.txn.part?.[0], x]));
    const ordered = Array.from({ length: part[1] }, (_, i) => byIndex.get(i + 1));
    const complete = ordered.filter((x): x is (typeof parsed)[number] => x !== undefined);
    if (complete.length !== part[1]) continue; // not every part staged yet
    const hlc = complete.reduce((m, x) => (x.txn.hlc > m ? x.txn.hlc : m), p.txn.hlc);
    const { part: _part, ...head } = p.txn;
    out.push({
      ...base,
      parts: complete.map((x) => keyOf(x.row)),
      txn: { ...head, hlc, ops: complete.flatMap((x) => x.txn.ops) },
    });
  }
  return out;
}

/**
 * Re-open a stream's `refused-schema` transactions for one apply call
 * (T13719). Each is planned again against the live schema: it applies once
 * the store has the table or column it names (an upgrade, or a lazily
 * migrated table brought current), and is refused again otherwise.
 * shortcut: a permanently refused row is re-planned, and counted in the
 * report's `refusedSchema`, on every apply call; gate the re-open on a schema
 * fingerprint if refused rows ever grow past a handful.
 *
 * @param db - The store, outside a transaction.
 * @param stream - The stream id.
 * @returns How many rows were re-opened.
 */
export function reopenRefusedSchema(db: DatabaseSync, stream: string): number {
  const r = db
    .prepare(
      `UPDATE _sync_inbox SET status = 'staged' WHERE stream = ? AND status = 'refused-schema'`,
    )
    .run(stream);
  return Number(r.changes);
}

/**
 * Set the status of a transaction's rows (every part of it).
 *
 * @param db - The store, inside the applier's transaction (or its own).
 * @param keys - The transaction's parts.
 * @param status - The new status.
 * @param opts - The apply frame, a reason, and the time (`applied_at` for a tried status).
 */
export function markTxns(
  db: DatabaseSync,
  keys: readonly InboxKey[],
  status: InboxStatus,
  opts: {
    readonly frame?: string | null;
    readonly reason?: string | null;
    readonly nowIso: string;
  },
): void {
  const tried = !OPEN_INBOX_STATUSES.includes(status) && status !== 'refused-schema';
  const up = db.prepare(
    `UPDATE _sync_inbox SET status = ?, applied_frame = ?, reason = ?, applied_at = ?
     WHERE stream = ? AND seq = ? AND txn_idx = ?`,
  );
  for (const k of keys) {
    up.run(
      status,
      opts.frame ?? null,
      opts.reason ?? null,
      tried ? opts.nowIso : null,
      k.stream,
      k.seq,
      k.txnIdx,
    );
  }
}

/**
 * Received transactions a store has not applied yet, on any stream. Read-only, and no
 * server is asked: what was not received yet is not counted.
 *
 * @param db - The store.
 * @returns Their number, 0 when the store has no journal.
 */
export function unappliedCount(db: DatabaseSync): number {
  if (!hasTable(db, '_sync_inbox')) return 0;
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM _sync_inbox
        WHERE status IN (${UNRESOLVED_INBOX_STATUSES.map(() => '?').join(', ')})`,
    )
    .get(...UNRESOLVED_INBOX_STATUSES);
  return Number(row?.n ?? 0);
}

/**
 * Inbox rows per status for a stream (doctor and tests).
 *
 * @param db - The store.
 * @param stream - The stream id.
 * @returns Status → row count; absent statuses omitted.
 */
export function inboxCounts(
  db: DatabaseSync,
  stream: string,
): Partial<Record<InboxStatus, number>> {
  const rows = db
    .prepare('SELECT status, count(*) AS n FROM _sync_inbox WHERE stream = ? GROUP BY status')
    .all(stream) as Array<{ status: InboxStatus; n: number }>;
  const out: Partial<Record<InboxStatus, number>> = {};
  for (const r of rows) out[r.status] = r.n;
  return out;
}
