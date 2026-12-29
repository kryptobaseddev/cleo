/**
 * What a user is told about numbers two devices both gave out (T16060): the
 * rows that took a new number, and the rows that wait for one. Read by
 * `cleo cloud sync` (through the apply report) and by the briefing. Also the
 * tasks whose evidence an update of CLEO put right, or could not (T16357).
 *
 * @module store/sync/number-collisions
 * @task T16060
 */

import type { DatabaseSync } from 'node:sqlite';
import type { CloudEvidenceReport, CloudNumberReport } from '@cleocode/contracts';
import type { LedgerOp } from '@cleocode/contracts/ledger';
import {
  BIRTH_FP_COLUMN,
  DISPLAY_KEYS,
  displayKeyColumn,
  HELD_KEY_SUFFIX,
  UID_COLUMN,
} from '../row-identity-registry.js';
import { EVIDENCE_REDONE_KEY_PREFIX, lostEvidence } from './conflicts.js';
import { listHeldOps } from './held.js';
import { type StagedTxn, stagedTxns } from './inbox.js';
import { hasTable } from './schema.js';

/** How long the briefing names a new number, in days. */
export const RENUMBERED_DAYS = 7;

/** The number and title an insert of a numbered row carries, or null. */
function numbered(op: LedgerOp | undefined): { id: string; title: string | null } | null {
  const col = op ? displayKeyColumn(op.t) : null;
  const id = col ? op?.a?.[col] : undefined;
  if (typeof id !== 'string') return null;
  return { id, title: typeof op?.a?.title === 'string' ? op.a.title : null };
}

/**
 * The Nexus device that must give its row a new number before `op` of `st`
 * fits: of the two rows, the one with the greater birth fingerprint moves, and
 * only its own device moves it. Null when that is this device, or not known.
 */
function movingDevice(db: DatabaseSync, st: StagedTxn, op: LedgerOp): string | null {
  const col = displayKeyColumn(op.t);
  const key = col ? op.a?.[col] : undefined;
  if (!col || typeof key !== 'string' || !op.bfp) return null;
  const holder = db
    .prepare(
      `SELECT "${UID_COLUMN}" AS uid, "${BIRTH_FP_COLUMN}" AS fp FROM main."${op.t}" WHERE "${col}" = ?`,
    )
    .get(key) as { uid: string | null; fp: string | null } | undefined;
  if (!holder?.uid || !holder.fp || holder.uid === op.u) return null;
  if (holder.fp < op.bfp) return st.deviceId;
  const sent = db
    .prepare(
      `SELECT i.device_id AS device FROM _sync_inbox i, json_each(i.txn_json, '$.ops') e
        WHERE i.stream = ? AND json_valid(i.txn_json) AND instr(i.txn_json, ?) > 0
          AND json_extract(e.value, '$.o') = 'I' AND json_extract(e.value, '$.u') = ?
          AND NOT EXISTS (SELECT 1 FROM _sync_txn t WHERE t.txn = json_extract(i.txn_json, '$.txn'))
        LIMIT 1`,
    )
    .get(st.key.stream, holder.uid, holder.uid) as { device: string } | undefined;
  return sent?.device ?? null;
}

/**
 * The rows of a store that took a new number since `since`, on any device,
 * and those that wait: an own row a sync holds or has not renumbered yet, and
 * an incoming row whose number, or another key it brings, a row here has.
 *
 * @param db - The store.
 * @param since - Only new numbers given at or after this time (ISO).
 * @returns The report.
 */
export function numberReport(db: DatabaseSync, since: string): CloudNumberReport {
  const out: CloudNumberReport = { renumbered: [], waiting: [] };
  if (hasTable(db, 'tasks_display_id_aliases')) {
    const aliases = db
      .prepare(
        `SELECT entity_table AS tbl, display_id AS id, entity_uid AS uid FROM main.tasks_display_id_aliases
          WHERE reason = 'collision-remint' AND julianday(created_at) >= julianday(?)
          ORDER BY created_at, display_id`,
      )
      .all(since) as Array<{ tbl: string; id: string; uid: string }>;
    for (const a of aliases) {
      const col = displayKeyColumn(a.tbl);
      if (!col) continue;
      const row = db
        .prepare(
          `SELECT "${col}" AS id${a.tbl === 'tasks_tasks' ? ', title' : ''} FROM main."${a.tbl}" WHERE "${UID_COLUMN}" = ?`,
        )
        .get(a.uid) as { id: string; title?: string } | undefined;
      if (row && row.id !== a.id) {
        out.renumbered.push({ from: a.id, to: row.id, title: row.title ?? null });
      }
    }
  }
  for (const h of listHeldOps(db)) {
    if (displayKeyColumn(h.tbl) === null || h.effect !== 1) continue;
    const row = db
      .prepare('SELECT body FROM _sync_op WHERE txn = ? AND idx = ?')
      .get(h.txn, h.idx) as { body: string } | undefined;
    const item = numbered(row ? (JSON.parse(row.body) as LedgerOp) : undefined);
    if (item) out.waiting.push({ ...item, own: true, reason: h.reason, device: null });
  }
  for (const [table, { column }] of Object.entries(DISPLAY_KEYS)) {
    if (!hasTable(db, table)) continue;
    const rows = db
      .prepare(
        `SELECT "${column}" AS id${table === 'tasks_tasks' ? ', title' : ''} FROM main."${table}" WHERE substr("${column}", -${HELD_KEY_SUFFIX.length}) = ?`,
      )
      .all(HELD_KEY_SUFFIX) as Array<{ id: string; title?: string }>;
    for (const r of rows) {
      out.waiting.push({
        id: r.id.slice(0, -HELD_KEY_SUFFIX.length),
        title: r.title ?? null,
        own: true,
        reason: 'another device has its number, it gets a new one',
        device: null,
      });
    }
  }
  if (!hasTable(db, '_sync_conflict') || !hasTable(db, '_sync_inbox')) return out;
  const open = db
    .prepare(
      `SELECT stream, seq, txn_idx AS txnIdx, min(op_idx) AS opIdx FROM _sync_conflict
        WHERE kind = 'key-collision' AND resolved_at IS NULL
        GROUP BY stream, seq, txn_idx ORDER BY min(id)`,
    )
    .all() as Array<{ stream: string; seq: number; txnIdx: number; opIdx: number }>;
  for (const stream of new Set(open.map((c) => c.stream))) {
    const staged = stagedTxns(db, stream);
    for (const c of open.filter((o) => o.stream === stream)) {
      const st = staged.find((s) => s.key.seq === c.seq && s.key.txnIdx === c.txnIdx);
      const op = [st?.txn.ops[c.opIdx], ...(st?.txn.ops ?? [])].find((o) => numbered(o) !== null);
      const item = numbered(op);
      if (st && op && item) {
        const reason = 'its number is taken on this device';
        out.waiting.push({ ...item, own: false, reason, device: movingDevice(db, st, op) });
      }
    }
  }
  return out;
}

/**
 * The report as lines for a person: one per row, new numbers first.
 *
 * @param report - What {@link numberReport} found.
 * @returns The lines, none when there is nothing to say.
 */
export function numberReportLines(report: CloudNumberReport): string[] {
  const name = (id: string, title: string | null): string => (title ? `${id} "${title}"` : id);
  return [
    ...report.renumbered.map(
      (r) => `${name(r.from, r.title)} is now ${r.to}: two devices had both used ${r.from}.`,
    ),
    ...report.waiting.map((w) =>
      w.own
        ? `${name(w.id, w.title)} from this device is held by sync (${w.reason || 'the stream refused it'}); nothing is lost. Run cleo cloud sync, then cleo cloud conflicts if it stays.`
        : `${name(w.id, w.title)} from another device waits: ${w.reason}. ${
            w.device
              ? `Device ${w.device} must give its ${w.id} a new number: update CLEO there and run cleo cloud sync (cleo cloud devices lists the names).`
              : 'Run cleo cloud sync here; if it stays, update CLEO on every device and sync each.'
          }`,
    ),
  ];
}

/**
 * The tasks that got back evidence an earlier release dropped, and those whose
 * dropped evidence this store holds nowhere any more (T16357).
 *
 * @param db - The store.
 * @param since - Only tasks put right at or after this time (ISO).
 * @returns Their numbers, or null when there are none.
 */
export function evidenceReport(db: DatabaseSync, since: string): CloudEvidenceReport | null {
  if (!hasTable(db, '_sync_meta') || !hasTable(db, '_sync_conflict')) return null;
  const idOf = db.prepare(`SELECT id FROM main.tasks_tasks WHERE "${UID_COLUMN}" = ?`);
  const ids = (uids: readonly string[]): string[] =>
    [...new Set(uids)].flatMap((uid) => {
      const row = idOf.get(uid) as { id: string } | undefined;
      return row ? [row.id] : [];
    });
  const redone = db
    .prepare(
      'SELECT value FROM _sync_meta WHERE substr(key, 1, length(?)) = ? AND julianday(updated_at) >= julianday(?)',
    )
    .all(EVIDENCE_REDONE_KEY_PREFIX, EVIDENCE_REDONE_KEY_PREFIX, since) as Array<{
    value: string;
  }>;
  const restored = ids(redone.flatMap((r) => JSON.parse(r.value) as string[]));
  const lost = ids(lostEvidence(db).map((c) => c.uid));
  return restored.length + lost.length > 0 ? { restored, lost } : null;
}

/**
 * The evidence report as lines for a person.
 *
 * @param report - What {@link evidenceReport} found.
 * @returns The lines, none when there is nothing to say.
 */
export function evidenceReportLines(report: CloudEvidenceReport | null): string[] {
  if (!report) return [];
  const { restored, lost } = report;
  return [
    ...(restored.length > 0
      ? [
          `${restored.join(', ')}: newer evidence is back. An earlier CLEO release had dropped it during a sync.`,
        ]
      : []),
    ...(lost.length > 0
      ? [
          `${lost.join(', ')}: an earlier CLEO release dropped newer evidence during a sync, and this device no longer has it. Another device may still show it; compare with cleo show <id> --full, then record it again if needed. Run cleo cloud conflicts to see and close the records.`,
        ]
      : []),
  ];
}
