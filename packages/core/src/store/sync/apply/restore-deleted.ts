/**
 * Bring back an entry that another computer deleted while it was edited here,
 * or the other way round (T16877, R18).
 *
 * A delete stays, also against an edit made without knowing of it: clocks do not
 * say who knew what. The edit is kept as an open conflict, and the delete's own
 * before-image holds the rest of the row. This puts both together and writes the
 * row, and the rows and links the same delete removed with it, as a NEW local
 * write. It is captured, sealed and synced like any command's write, so every
 * device takes the entry back, older CLEO versions too.
 *
 * @module store/sync/apply/restore-deleted
 * @task T16877
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp, LedgerWireValue } from '@cleocode/contracts/ledger';
import { BIRTH_FP_COLUMN } from '../../row-identity-registry.js';
import {
  type CaptureTableDef,
  captureTableDef,
  finishCaptureFrame,
  openCaptureFrame,
} from '../capture.js';
import { withImmediateTransaction } from '../clock-store.js';
import {
  type ConflictRecord,
  conflictIncomingOp,
  isDeleteConflict,
  listConflicts,
  receivedDelete,
  resolveConflict,
} from '../conflicts.js';
import { readRowMetaFull } from '../row-meta.js';
import { syncSetChildKeys } from './fk.js';
import { resolveRef } from './refs.js';
import { CONFLICT_RESOLVE_OP, ConflictResolveError } from './resolve-conflict.js';
import { type ApplyWriteApi, createApplyWriteApi } from './write-api.js';

/** What {@link restoreDeletedEntry} wrote. */
export interface RestoredEntry {
  readonly id: number;
  readonly table: string;
  readonly uid: string;
  /** Rows written, per table: the entry, what was deleted with it, and links set again. */
  readonly rows: Readonly<Record<string, number>>;
  /**
   * Columns where the deleted entry and the edit both had a newer value than the
   * edit started from. The deleted entry's value was kept.
   */
  readonly kept: readonly string[];
  /** Columns that could not come back: secrets, and references to rows that are gone. */
  readonly empty: readonly string[];
}

type Values = Record<string, LedgerWireValue>;

const same = (a: LedgerWireValue | undefined, b: LedgerWireValue | undefined): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const wire = (v: unknown): v is LedgerWireValue =>
  !(typeof v === 'object' && v !== null && '$inc' in v);

/** The edits of `conflicts` put over the deleted row's values. */
function withEdits(
  db: DatabaseSync,
  row: Values,
  conflicts: readonly ConflictRecord[],
  tombstone: string,
): { readonly values: Values; readonly kept: readonly string[] } {
  const values = { ...row };
  const kept: string[] = [];
  const at = (c: ConflictRecord): string =>
    (c.kind === 'delete-vs-edit' ? c.localHlc : c.opHlc) ?? '';
  for (const c of [...conflicts].sort((x, y) => (at(x) < at(y) ? -1 : 1))) {
    const op = c.kind === 'edit-vs-delete' ? conflictIncomingOp(db, c).op : undefined;
    const edit = c.kind === 'delete-vs-edit' ? c.local : (op?.a ?? c.incoming);
    for (const [col, v] of Object.entries(edit ?? {})) {
      if (!wire(v) || !c.columns.includes(col)) continue;
      // An edit older than the delete, of a value somebody else changed too.
      if (op?.b && op.h < tombstone && !same(op.b[col], row[col]) && !same(v, row[col])) {
        kept.push(col);
      } else {
        values[col] = v;
      }
    }
  }
  return { values, kept };
}

/** Insert one row from wire values, with references as this store's keys. */
function insert(
  db: DatabaseSync,
  api: ApplyWriteApi,
  def: CaptureTableDef,
  op: LedgerOp,
  from: Values,
): readonly string[] {
  const empty: string[] = [...def.secret];
  const values: Values = {};
  for (const [col, v] of Object.entries(from)) {
    if (!def.columns.includes(col) || def.identity.includes(col) || def.secret.has(col)) continue;
    const ref = def.refs.get(col);
    if (!ref || typeof v !== 'string') {
      values[col] = v;
      continue;
    }
    const target = resolveRef(db, ref, v);
    if (target.kind === 'row') values[col] = target.key;
    else empty.push(col);
  }
  for (const [col, src] of def.refSources ?? []) {
    const uid = values[src.uidColumn];
    const target = typeof uid === 'string' ? resolveRef(db, src, uid) : null;
    if (target?.kind === 'row') values[col] = target.key;
  }
  if (def.identity.includes(BIRTH_FP_COLUMN)) {
    values[BIRTH_FP_COLUMN] = op.bfp ?? readRowMetaFull(db, op.t, op.u)?.bfp ?? null;
  }
  api.insertRow(op.t, op.u, values);
  return empty;
}

/**
 * Restore the entry of one open delete conflict, and close every open delete
 * conflict of the rows written. All or nothing, in one immediate transaction.
 *
 * @param db - The store.
 * @param scope - The store's scope.
 * @param id - The conflict id.
 * @param nowIso - The time.
 * @returns What was written.
 * @throws {ConflictResolveError} When there is no such conflict, the entry is
 *   here already, or the store cannot take it back.
 */
export function restoreDeletedEntry(
  db: DatabaseSync,
  scope: TableScope,
  id: number,
  nowIso: string,
): RestoredEntry {
  const fail = (
    code: 'E_NOT_FOUND' | 'E_VALIDATION' | 'E_INVALID_STATE',
    message: string,
    fix: string,
  ): never => {
    // @sync-invariant none:input-shape a conflict that names no restorable entry is refused before any write
    throw new ConflictResolveError(code, message, fix);
  };
  return withImmediateTransaction(db, () => {
    const open = listConflicts(db, { open: true });
    const c =
      open.find((x) => x.id === id) ??
      fail('E_NOT_FOUND', `no open conflict ${id}`, 'list the open ones: `cleo cloud conflicts`');
    if (!isDeleteConflict(c)) {
      return fail(
        'E_VALIDATION',
        `conflict ${id} is not about a deleted entry (${c.kind})`,
        `settle it with \`cleo cloud conflicts resolve ${id} --keep mine|theirs\``,
      );
    }
    const api = createApplyWriteApi(db, scope, null, () => {});
    const defs = (table: string): CaptureTableDef | null =>
      captureTableDef(db, scope, table) ?? null;
    const def = defs(c.table);
    const found = receivedDelete(db, c);
    if (!def || !found?.op.b) {
      return fail(
        'E_INVALID_STATE',
        `conflict ${id}: this store no longer has the deleted entry`,
        'run the same command on another computer of the project, or make the entry again',
      );
    }
    if (api.readRow(c.table, c.uid) !== null) {
      return fail(
        'E_INVALID_STATE',
        `conflict ${id}: the entry is here again`,
        `acknowledge it: \`cleo cloud conflicts resolve ${id}\``,
      );
    }
    const key = (table: string, uid: string): string => `${table}\u0000${uid}`;
    const of = (table: string, uid: string): ConflictRecord[] =>
      open.filter((x) => x.table === table && x.uid === uid && isDeleteConflict(x));
    // What the same transaction deleted because it belonged to the entry, parents first.
    const children = syncSetChildKeys(db, scope);
    const wanted: LedgerOp[] = [found.op];
    const taken = new Set([key(c.table, c.uid)]);
    for (const parent of wanted) {
      for (const child of children.get(parent.t) ?? []) {
        if (child.onDelete !== 'CASCADE') continue;
        for (const op of found.ops) {
          if (op.o !== 'D' || op.t !== child.child || taken.has(key(op.t, op.u))) continue;
          if ((op.b?.[child.from] ?? op.k?.[child.from]) !== parent.u) continue;
          taken.add(key(op.t, op.u));
          wanted.push(op);
        }
      }
    }
    const rows: Record<string, number> = {};
    const count = (table: string): void => {
      rows[table] = (rows[table] ?? 0) + 1;
    };
    const { values, kept } = withEdits(db, found.op.b as Values, of(c.table, c.uid), found.op.h);
    let empty: readonly string[] = [];
    const frame = openCaptureFrame(db, 'write', JSON.stringify({ op: CONFLICT_RESOLVE_OP }));
    try {
      for (const op of wanted) {
        const rowDef = defs(op.t);
        if (!rowDef || api.readRow(op.t, op.u) !== null) continue;
        const main = op === found.op;
        const edited = main
          ? values
          : withEdits(db, { ...op.k, ...op.b } as Values, of(op.t, op.u), op.h).values;
        const left = insert(db, api, rowDef, op, { ...op.k, ...edited } as Values);
        if (main) empty = left.filter((col) => col in values || rowDef.secret.has(col));
        count(op.t);
      }
      // References the delete emptied on rows that stayed, unless they point elsewhere by now.
      for (const op of found.ops) {
        const rowDef = op.o === 'U' ? defs(op.t) : null;
        if (!rowDef) continue;
        const now = api.readRow(op.t, op.u);
        const back: Values = {};
        for (const [col, ref] of rowDef.refs) {
          const was = op.b?.[col];
          if (typeof was !== 'string' || op.a?.[col] !== null || now?.[col] !== null) continue;
          if (!taken.has(key(ref.table, was))) continue;
          const target = resolveRef(db, ref, was);
          if (target.kind === 'row') back[col] = target.key;
        }
        if (Object.keys(back).length === 0) continue;
        api.writeFields(op.t, op.u, back);
        count(op.t);
      }
    } catch (err) {
      if (!(err instanceof Error) || !('errcode' in err)) throw err;
      return fail(
        'E_INVALID_STATE',
        `conflict ${id}: this store cannot take the entry back (${err.message})`,
        'nothing was written; free what it names, for example a number another entry has now, then run it again',
      );
    }
    finishCaptureFrame(db, frame);
    for (const op of wanted) {
      for (const x of of(op.t, op.u)) resolveConflict(db, x.id, nowIso);
    }
    return { id, table: c.table, uid: c.uid, rows, kept, empty };
  });
}
