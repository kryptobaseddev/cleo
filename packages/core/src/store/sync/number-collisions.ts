/**
 * What a user is told about numbers two devices both gave out (T16060): the
 * rows that took a new number, and the rows that wait for one. Read by
 * `cleo cloud sync` (through the apply report) and by the briefing.
 *
 * @module store/sync/number-collisions
 * @task T16060
 */

import type { DatabaseSync } from 'node:sqlite';
import type { CloudNumberReport } from '@cleocode/contracts';
import type { LedgerOp } from '@cleocode/contracts/ledger';
import {
  DISPLAY_KEYS,
  displayKeyColumn,
  HELD_KEY_SUFFIX,
  UID_COLUMN,
} from '../row-identity-registry.js';
import { listHeldOps } from './held.js';
import { stagedTxns } from './inbox.js';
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
    if (item) out.waiting.push({ ...item, own: true, reason: h.reason });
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
      const number = numbered(st?.txn.ops[c.opIdx]);
      const item = number ?? st?.txn.ops.map(numbered).find((n) => n !== null);
      if (item) {
        const reason = `its ${number ? 'number' : 'place on its parent'} is taken on this device`;
        out.waiting.push({ ...item, own: false, reason });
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
        : `${name(w.id, w.title)} from another device waits: ${w.reason}. It arrives once that device syncs.`,
    ),
  ];
}
