/**
 * A store read for its first upload to a readable stream: the pages that go up
 * and the report the server compares them with (cleo-nexus contract
 * cloud-source-of-truth §6.6, version 3).
 *
 * Read only, and without a network call. Pages and report come from one read
 * snapshot, so a write made meanwhile is in neither.
 *
 * What stays behind is counted, never silent: in a project store the personal
 * rows of other people and those whose author is not known, and in every store
 * the rows the journal does not vouch for yet.
 *
 * @module store/sync/upload-read
 * @task T16500
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TableClass, TableScope } from '@cleocode/contracts';
import type { LedgerValue, LedgerWireValue } from '@cleocode/contracts/ledger';
import {
  type PruneCutoff,
  READABLE_SYNC_LIMITS,
  type SyncListSum,
  type SyncReport,
  type TravellingConflictValues,
  type UploadPageItems,
} from '@cleocode/contracts/readable-sync';
import { highestDeletedNumber, pruneCutoffsOf } from '../gone-rows.js';
import {
  BIRTH_FP_COLUMN,
  rowIdentitySpec,
  syncedRowsWhere,
  UID_COLUMN,
} from '../row-identity-registry.js';
import { loadRowState } from './apply/applier.js';
import { createApplyWriteApi } from './apply/write-api.js';
import { captureTableDef } from './capture.js';
import { type ConflictRecord, conflictIncomingOp, listConflicts } from './conflicts.js';
import { parseHlc } from './hlc.js';
import { SYNC_CATALOG, type SyncRowsTable } from './merge/sync-catalog.js';
import type { RowState } from './merge/types.js';
import { readRowAuthors } from './row-author.js';
import { hasTable, UID_ALIAS_JOURNAL_TABLE } from './schema.js';
import { canonicalJson } from './sealer-values.js';
import { type StripRules, sharedValue } from './strip-values.js';
import {
  checksumText,
  type SyncRow,
  syncRowMergeText,
  syncRowOf,
  syncRowValuesText,
} from './sync-row.js';

/** Why something of the store is in no page. */
export type LeftOutReason =
  /** A personal row that another person inserted. */
  | 'other-person'
  /** A personal row whose insert is not known, or came from a replica nobody can name. */
  | 'unknown-author'
  /** Its last change is not sealed, so it has no clock yet. */
  | 'unsealed'
  /** A sync holds it back. */
  | 'held'
  /** It should have a uid and has none. */
  | 'no-uid'
  /** A conflict about a secret, about a table that does not travel, or about a row that is in no page. */
  | 'conflict';

/** The two digests of a row, as the server has them. */
export interface RowDigests {
  readonly rows: string;
  readonly merge: string;
}

/** One page, and the digests to remember once the server has it. */
export interface UploadPage {
  readonly stream: string;
  readonly items: UploadPageItems;
  /** In the order of `items.rows`. */
  readonly rowDigests: readonly RowDigests[];
  /** In the order of `items.conflicts`. */
  readonly conflictDigests: readonly string[];
}

/** What earlier pages of the same handshake brought to the server. */
export interface SentBefore {
  readonly pages: number;
  /** The highest number sent of a table. */
  highest(stream: string, table: string): number | undefined;
  /** The prune cutoff sent of a table, as its clock. */
  cutoff(stream: string, table: string): string | undefined;
  row(stream: string, table: string, uid: string): RowDigests | undefined;
  conflict(stream: string, conflictId: string): string | undefined;
}

export interface UploadReadOptions {
  readonly scope: TableScope;
  /** This store's replica. */
  readonly replica: string;
  /** The stream of each class; null when this handshake does not move it. */
  readonly streams: {
    readonly 'portable-project': string | null;
    readonly 'portable-personal': string | null;
  };
  /**
   * Whether a personal row is the uploader's, by the replica that inserted it;
   * null when nobody can tell. The replica is null when no insert is known: only
   * in a project that never had a second member is such a row the uploader's.
   */
  readonly isMine: (replica: string | null) => boolean | null;
  /** Only what changed since goes into pages. The report always covers everything. */
  readonly before?: SentBefore;
  /** Takes each page. It must not write to `db`: the read ends in a rollback. */
  readonly onPage: (page: UploadPage) => void;
}

export interface UploadReading {
  readonly report: SyncReport;
  /** By table. */
  readonly leftOut: Readonly<Record<string, Readonly<Partial<Record<LeftOutReason, number>>>>>;
  /**
   * Captured changes that wait for their seal, by table. Their rows are read with
   * the new value and the old clock, so a store with any is not ready to close.
   */
  readonly waiting: Readonly<Record<string, number>>;
}

type UploadConflict = UploadPageItems['conflicts'][number];

interface TakenRow {
  readonly live: boolean;
  readonly cls: TableClass;
  readonly birthFp: string | null;
}

const q = (id: string): string => `"${id.replaceAll('"', '""')}"`;
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const listSum = (entries: ReadonlyArray<{ key: string; value: string }>): SyncListSum => ({
  count: entries.length,
  rows: sha256(checksumText(entries)),
});

/** The pages of one stream, cut at the limits of the server. */
class StreamPages {
  readonly tables = new Map<
    string,
    { rows: { key: string; value: string }[]; merge: { key: string; value: string }[] }
  >();
  readonly conflicts: { key: string; value: string }[] = [];
  readonly pruned: { key: string; value: string }[] = [];
  /** Goes with the first page. */
  highest: Record<string, number> = {};
  /** Go with the first page too. */
  cutoffs: PruneCutoff[] = [];
  pages = 0;
  private rows: UploadPageItems['rows'][number][] = [];
  private rowDigests: RowDigests[] = [];
  private open: UploadConflict[] = [];
  private conflictDigests: string[] = [];
  private bytes = 0;

  constructor(
    readonly stream: string,
    private readonly onPage: UploadReadOptions['onPage'],
  ) {}

  /** Start a new page when `item` does not fit into this one. */
  private makeRoom(item: UploadPageItems['rows'][number] | UploadConflict): void {
    const size = Buffer.byteLength(canonicalJson(item), 'utf8') + 1;
    const count = this.rows.length + this.open.length;
    const { pageItems, pageBytes } = READABLE_SYNC_LIMITS;
    if (count > 0 && (count >= pageItems || this.frame() + this.bytes + size > pageBytes)) {
      this.flush();
    }
    this.bytes += size;
  }

  private frame(): number {
    const { cutoffs, highest } = this;
    return Buffer.byteLength(canonicalJson({ rows: [], conflicts: [], cutoffs, highest }));
  }

  addRow(tbl: string, uid: string, row: SyncRow, digests: RowDigests): void {
    const item = { tbl, uid, ...row };
    this.makeRoom(item);
    this.rows.push(item);
    this.rowDigests.push(digests);
  }

  /** Into the report always, into a page only when it is later than the one sent. */
  addCutoff(cutoff: PruneCutoff, sent = ''): void {
    if (cutoff.cutoffHlc > sent) this.cutoffs.push(cutoff);
    this.pruned.push({ key: cutoff.tbl, value: cutoff.cutoffHlc });
  }

  addConflict(conflict: UploadConflict, digest: string): void {
    this.makeRoom(conflict);
    this.open.push(conflict);
    this.conflictDigests.push(digest);
  }

  flush(): void {
    const { rows, open: conflicts, cutoffs, highest, rowDigests, conflictDigests } = this;
    if (rows.length + conflicts.length + cutoffs.length + Object.keys(highest).length === 0) return;
    this.rows = [];
    this.open = [];
    this.rowDigests = [];
    this.conflictDigests = [];
    this.cutoffs = [];
    this.highest = {};
    this.bytes = 0;
    this.pages += 1;
    const items = { rows, conflicts, cutoffs, highest };
    this.onPage({ stream: this.stream, items, rowDigests, conflictDigests });
  }

  sums(): SyncReport['streams'][string] {
    return {
      tables: Object.fromEntries(
        [...this.tables].map(([table, { rows, merge }]) => [
          table,
          { ...listSum(rows), merge: sha256(checksumText(merge)) },
        ]),
      ),
      cutoffs: listSum(this.pruned),
      conflicts: listSum(this.conflicts),
    };
  }
}

/** The columns of a table that may be in a page. */
function travellingColumns(table: SyncRowsTable, strip: StripRules | undefined): Set<string> {
  return new Set(
    Object.entries(table.columns)
      .filter(
        ([name, column]) =>
          name !== UID_COLUMN &&
          name !== BIRTH_FP_COLUMN &&
          column.onWire !== false &&
          column.class !== 'portable-secret' &&
          column.class !== 'local-only' &&
          strip?.get(name) !== null,
      )
      .map(([name]) => name),
  );
}

/** `state` without the JSON parts that stay on the device. */
function withoutLocalParts(state: RowState, strip: StripRules | undefined): RowState {
  if (!strip) return state;
  const fields = Object.fromEntries(
    Object.entries(state.fields).map(([column, field]) => {
      const shared = (value: LedgerWireValue) => sharedValue(strip.get(column), value);
      const { frontier } = field;
      return [
        column,
        {
          ...field,
          value: shared(field.value),
          ...(frontier
            ? { frontier: frontier.map((f) => ({ ...f, value: shared(f.value) })) }
            : {}),
        },
      ];
    }),
  );
  return { ...state, fields };
}

/** The highest number the store knows of a table with counted ids. */
function highestNumber(db: DatabaseSync, name: string, table: SyncRowsTable): number {
  const id = table.identity.displayId;
  if (!id) return 0;
  let highest = highestDeletedNumber(db, name);
  const ids = db.prepare(`SELECT ${q(id.column)} AS id FROM main.${q(name)}`).iterate();
  for (const row of ids) {
    if (typeof row.id !== 'string' || !row.id.startsWith(id.prefix)) continue;
    const digits = row.id.slice(id.prefix.length);
    if (/^\d{1,12}$/.test(digits)) highest = Math.max(highest, Number(digits));
  }
  // Tasks have a counter, which also knows the numbers of rows that are gone.
  if (name === 'tasks_tasks' && hasTable(db, 'tasks_schema_meta')) {
    const counter = db
      .prepare(
        "SELECT json_extract(value, '$.counter') AS n FROM tasks_schema_meta WHERE key = 'task_id_sequence'",
      )
      .get()?.n;
    if (typeof counter === 'number') highest = Math.max(highest, counter);
  }
  return highest;
}

/** The id of a local conflict on the server: the same on every read of this store. */
function conflictIdOf(replica: string, id: number): string {
  const h = sha256(`${replica}:${id}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Both sides of a conflict, with only what may travel. */
function conflictValues(
  db: DatabaseSync,
  c: ConflictRecord,
  columns: readonly string[],
  strip: StripRules | undefined,
): TravellingConflictValues {
  const { op } = conflictIncomingOp(db, c);
  const incoming: Record<string, LedgerValue> = {};
  const present: Record<string, LedgerWireValue> = {};
  for (const column of columns) {
    const theirs = op?.a?.[column] ?? op?.k?.[column] ?? c.incoming?.[column];
    // A step of a counter is no value.
    const isStep = typeof theirs === 'object' && theirs !== null && '$inc' in theirs;
    if (theirs !== undefined && !isStep) incoming[column] = sharedValue(strip?.get(column), theirs);
    const mine = c.local?.[column];
    if (mine !== undefined) present[column] = sharedValue(strip?.get(column), mine);
  }
  return {
    columns: [...columns],
    incoming,
    present,
    ...(c.rule !== null ? { rule: c.rule } : {}),
    resolution: c.resolution,
    incomingHlc: c.opHlc,
    ...(c.localHlc !== null ? { presentHlc: c.localHlc } : {}),
  };
}

/**
 * Read the store into upload pages and the report that goes with them, from one
 * read snapshot. Writes nothing.
 *
 * @param db - The store.
 * @param opts - {@link UploadReadOptions}.
 * @returns The report, and by table what is in no page.
 * @throws {Error} When the store has no change journal.
 */
export function readForUpload(db: DatabaseSync, opts: UploadReadOptions): UploadReading {
  if (!hasTable(db, '_sync_row_meta')) {
    // @sync-invariant none:local-only a store without a journal has no clocks to upload; nothing is read
    throw new Error('this store keeps no change journal, so its rows have no clocks to upload');
  }
  if (db.isTransaction) return read(db, opts);
  db.exec('BEGIN');
  try {
    return read(db, opts);
  } finally {
    db.exec('ROLLBACK');
  }
}

function read(db: DatabaseSync, opts: UploadReadOptions): UploadReading {
  const { scope, replica, before, isMine } = opts;
  const api = createApplyWriteApi(db, scope, null, () => {});
  const streams = new Map<string, StreamPages>();
  for (const id of Object.values(opts.streams)) {
    if (id !== null && !streams.has(id)) streams.set(id, new StreamPages(id, opts.onPage));
  }
  const pagesOf = (cls: TableClass | undefined): StreamPages | undefined =>
    cls === 'portable-project' || cls === 'portable-personal'
      ? streams.get(opts.streams[cls] ?? '')
      : undefined;
  const leftOut: Record<string, Partial<Record<LeftOutReason, number>>> = {};
  const leave = (table: string, reason: LeftOutReason, count = 1): void => {
    if (count === 0) return;
    leftOut[table] ??= {};
    leftOut[table][reason] = (leftOut[table][reason] ?? 0) + count;
  };

  const waiting: Record<string, number> = {};
  if (hasTable(db, '_sync_capture')) {
    const rows = db
      .prepare(
        "SELECT tbl, count(*) AS n FROM _sync_capture WHERE state = 'live' GROUP BY tbl ORDER BY tbl",
      )
      .all();
    for (const { tbl, n } of rows) waiting[String(tbl)] = Number(n);
  }

  const catalog = Object.entries(SYNC_CATALOG[scope]).filter(
    (entry): entry is [string, SyncRowsTable] => entry[1].sync === 'rows' && hasTable(db, entry[0]),
  );
  const classOf = (table: SyncRowsTable, routed: unknown): TableClass => {
    if (typeof routed !== 'string' || !table.rowRouting) return table.class;
    const { routes, otherwise } = table.rowRouting;
    const own = Object.hasOwn(routes, routed) ? routes[routed] : otherwise;
    return own ?? table.class;
  };
  const authorOf = readRowAuthors(
    db,
    new Set(
      catalog
        .filter(([, { class: cls, rowRouting }]) =>
          [cls, ...Object.values(rowRouting?.routes ?? {})].includes('portable-personal'),
        )
        .map(([name]) => name),
    ),
  );
  /** Why this person may not upload a personal row. A home store has one person only. */
  const notMine = (inserter: string | null): LeftOutReason | null => {
    if (scope !== 'project') return null;
    const mine = isMine(inserter);
    if (mine === true) return null;
    return mine === false ? 'other-person' : 'unknown-author';
  };
  for (const [name, table] of catalog) {
    const pages = pagesOf(table.class);
    const highest = pages ? highestNumber(db, name, table) : 0;
    // Only when it rose: every page makes the last comparison void.
    if (pages && highest > (before?.highest(pages.stream, name) ?? 0)) {
      pages.highest[name] = highest;
    }
    if (!pages || !table.appendOnly) continue;
    let own: PruneCutoff | undefined;
    for (const cutoff of pruneCutoffsOf(db, name)) {
      // Its clock is the insert of a pruned row, so it has that row's author.
      const reason =
        table.class === 'portable-personal' ? notMine(parseHlc(cutoff.cutoffHlc).replica) : null;
      if (reason) leave(name, reason);
      else own = cutoff;
    }
    // The latest one: a stream has one cutoff for each table.
    if (own) pages.addCutoff(own, before?.cutoff(pages.stream, name));
  }

  /** The rows that are in the report, by table. */
  const taken = new Map<string, Map<string, TakenRow>>();
  const conflicts = listConflicts(db);
  for (const [name, table] of catalog) {
    const def = captureTableDef(db, scope, name);
    const spec = rowIdentitySpec(scope, name);
    if (!def || !spec) continue;
    const columns = travellingColumns(table, def.strip);
    const inTable = new Map<string, TakenRow>();
    taken.set(name, inTable);
    const take = (uid: string, row: SyncRow): void => {
      const cls = classOf(table, row.data[table.rowRouting?.column ?? '']);
      const pages = pagesOf(cls);
      if (!pages) return;
      const reason = cls === 'portable-personal' ? notMine(authorOf(name, uid, row.birthFp)) : null;
      if (reason) {
        leave(name, reason);
        return;
      }
      const digests = {
        rows: sha256(syncRowValuesText(row.data)),
        merge: sha256(syncRowMergeText(row)),
      };
      const sums = pages.tables.get(name) ?? { rows: [], merge: [] };
      pages.tables.set(name, sums);
      if (!row.deleted) sums.rows.push({ key: uid, value: digests.rows });
      sums.merge.push({ key: uid, value: digests.merge });
      inTable.set(uid, { live: !row.deleted, cls, birthFp: row.birthFp });
      const sent = before?.row(pages.stream, name, uid);
      if (sent?.rows === digests.rows && sent.merge === digests.merge) return;
      pages.addRow(name, uid, row, digests);
    };

    const meta = new Map(
      db
        .prepare('SELECT uid, hlc, deleted, held, bfp FROM _sync_row_meta WHERE tbl = ?')
        .all(name)
        .map((m) => [
          String(m.uid),
          {
            hlc: String(m.hlc),
            deleted: m.deleted === 1,
            held: m.held === 1,
            bfp: typeof m.bfp === 'string' ? m.bfp : null,
          },
        ]),
    );
    const synced = syncedRowsWhere(spec);
    const uids = db
      .prepare(
        `SELECT ${q(UID_COLUMN)} AS uid FROM main.${q(name)}${synced === null ? '' : ` WHERE ${synced}`} ORDER BY 1`,
      )
      .all();
    const live = new Set<string>();
    for (const { uid } of uids) {
      if (typeof uid !== 'string') {
        leave(name, 'no-uid');
        continue;
      }
      live.add(uid);
      const m = meta.get(uid);
      if (!m || m.deleted) leave(name, 'unsealed');
      else if (m.held) leave(name, 'held');
      else {
        const state = loadRowState(db, api, def, uid, replica);
        const own = state.fields[BIRTH_FP_COLUMN]?.value;
        const birthFp = m.bfp ?? (typeof own === 'string' ? own : null);
        const row = syncRowOf(withoutLocalParts(state, def.strip), columns, {
          birthFp,
          movedTo: null,
        });
        take(uid, row);
      }
    }
    for (const [uid, m] of meta) {
      if (live.has(uid)) continue;
      if (m.held) leave(name, 'held');
      else if (!m.deleted) leave(name, 'unsealed');
      else {
        const gone: RowState = { live: false, tombstone: m.hlc, fields: {} };
        take(uid, syncRowOf(gone, columns, { birthFp: m.bfp, movedTo: null }));
      }
    }
    if (hasTable(db, UID_ALIAS_JOURNAL_TABLE)) {
      const moves = db
        .prepare(
          `SELECT old_uid, old_bfp, new_uid, hlc FROM ${UID_ALIAS_JOURNAL_TABLE} WHERE tbl = ? ORDER BY old_uid, old_bfp`,
        )
        .all(name);
      for (const move of moves) {
        const uid = String(move.old_uid);
        // Another row has the old uid now, or had it last.
        if (live.has(uid) || meta.has(uid) || inTable.has(uid) || move.new_uid === uid) continue;
        const gone: RowState = { live: false, tombstone: String(move.hlc), fields: {} };
        const identity = { birthFp: String(move.old_bfp), movedTo: String(move.new_uid) };
        take(uid, syncRowOf(gone, columns, identity));
      }
    }
  }

  const tables = new Map(catalog);
  for (const c of conflicts) {
    const conflictId = conflictIdOf(replica, c.id);
    // The server needs to hear of a settled one only when it knows it as open.
    if (
      c.resolvedAt !== null &&
      ![...streams.keys()].some((stream) => before?.conflict(stream, conflictId) !== undefined)
    ) {
      continue;
    }
    const table = tables.get(c.table);
    const row = taken.get(c.table)?.get(c.uid);
    const strip = captureTableDef(db, scope, c.table)?.strip;
    const travelling = table ? travellingColumns(table, strip) : new Set<string>();
    const columns = c.columns.filter((column) => travelling.has(column));
    const values = conflictValues(db, c, columns, strip);
    const routing = table?.rowRouting?.column ?? '';
    const routed = values.present[routing] ?? values.incoming[routing];
    const cls = row?.cls ?? (table && classOf(table, routed));
    const pages = pagesOf(cls);
    if (table && !pages) continue;
    const sent = pages && before?.conflict(pages.stream, conflictId);
    if (c.resolvedAt !== null && sent === undefined) continue;
    if (!table || !pages || (columns.length === 0 && c.columns.length > 0)) {
      leave(c.table, 'conflict');
      continue;
    }
    // Of a personal row that stays behind, both sides stay behind.
    const personal = scope === 'project' && cls === 'portable-personal';
    // Without the routing value the server looks at the row itself.
    if ((personal && !row) || (routing !== '' && routed === undefined && !row?.live)) {
      leave(c.table, 'conflict');
      continue;
    }
    // An insert, or a change of another row born under this uid, brought values of its own row.
    const { op } = conflictIncomingOp(db, c);
    const sameRow = op !== undefined && op.o !== 'I' && (op.bfp ?? null) === row?.birthFp;
    const reason = personal && !sameRow ? notMine(c.origin) : null;
    if (reason) {
      leave(c.table, reason);
      continue;
    }
    const facts = { type: c.kind, tbl: c.table, uid: c.uid, values };
    const digest = sha256(canonicalJson(facts));
    if (c.resolvedAt !== null) {
      pages.addConflict({ conflictId, ...facts, resolved: true }, digest);
      continue;
    }
    pages.conflicts.push({ key: conflictId, value: digest });
    if (sent !== digest) pages.addConflict({ conflictId, ...facts }, digest);
  }

  let pages = before?.pages ?? 0;
  for (const stream of streams.values()) {
    stream.flush();
    pages += stream.pages;
  }
  const report = {
    pages,
    streams: Object.fromEntries([...streams.values()].map((s) => [s.stream, s.sums()])),
  };
  return { report, leftOut, waiting };
}
