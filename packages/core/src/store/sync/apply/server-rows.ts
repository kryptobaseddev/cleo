/**
 * Take over rows a server decided (T16536; cleo-nexus contract
 * cloud-source-of-truth §6.5 point 4).
 *
 * Nothing is merged here: values, clocks and merge state become the server's.
 * Three things stay the device's own: columns that never travel, the parts of a
 * JSON value that never travel, and the place of a parked criterion.
 *
 * The order the rows come in means nothing. They are gone over until nothing
 * changes any more, so a row may name one that comes later, two rows may name
 * each other or trade a unique key, and a row whose number moved takes its
 * references with it. Deletes come last.
 *
 * A row this version or this store cannot hold whole is reported with its
 * reason, never dropped: the caller keeps it.
 *
 * @module store/sync/apply/server-rows
 * @task T16536
 */

import type { LedgerOp, LedgerWireValue } from '@cleocode/contracts/ledger';
import type { TravellingRow } from '@cleocode/contracts/readable-sync';
import { BIRTH_FP_COLUMN, displayKeyColumn, UID_COLUMN } from '../../row-identity-registry.js';
import type { CaptureTableDef } from '../capture.js';
import { clearFieldLeaves, restoreFieldState } from '../field-leave.js';
import { parseHlc } from '../hlc.js';
import { mergeGroupsOf } from '../merge/rules.js';
import { syncCatalogTable } from '../merge/sync-catalog.js';
import type { FieldState } from '../merge/types.js';
import { readRowMetaFull } from '../row-meta.js';
import { canonicalJson } from '../sealer-values.js';
import type { TouchedRow } from '../sequencing.js';
import { localizedValue } from '../strip-values.js';
import { recordUidAlias } from '../uid-alias.js';
import {
  followDisplayKey,
  isGuardRefusal,
  loadRowState,
  localValues,
  type OpContext,
  parkKeyHolders,
  rowExists,
  rowKey,
  settleTrade,
  tradeOf,
} from './applier.js';
import { resolveRef } from './refs.js';

/** Why a server row is kept aside. The first three are in the store as far as they can be. */
export type AsideReason =
  /** It names a row that is not here. */
  | 'reference-missing'
  /** It names a row of a personal stream that is not here: expected, that person's row is not sent to others. */
  | 'reference-not-visible'
  /** It has a column this version does not know. */
  | 'unknown-column'
  | 'unknown-table'
  /** A change of this device that could not be rewound is on the row. */
  | 'local-change'
  /** Another row has its uid here. */
  | 'other-row'
  /** A deleted row still has children here that cannot go with it. */
  | 'has-children'
  /** The store refused it: a constraint or a guard, with its message. */
  | `refused: ${string}`;

/** What {@link takeServerRows} did. */
export interface TakenRows {
  /** The rows it changed. */
  readonly wrote: readonly TouchedRow[];
  /** The rows to keep, by {@link rowKey} of the uid the server uses. */
  readonly aside: ReadonlyMap<string, AsideReason>;
}

/** What the caller knows of the rows. */
export interface ServerRowsOptions {
  /** Whether a local change that stands is on the row. */
  readonly blocked: (table: string, uid: string) => boolean;
  /** Whether a change the server has not decided writes the row. */
  readonly undecided: (table: string, uid: string) => boolean;
  readonly localUid: (table: string, uid: string) => string;
  /** The row before the unsent changes were rewound: what never travels is taken from it. */
  readonly before: (
    table: string,
    uid: string,
  ) => Readonly<Record<string, LedgerWireValue>> | undefined;
}

/** The columns of a table whose values the server never has. */
export function ownColumns(def: CaptureTableDef): string[] {
  return def.columns.filter((c) => def.secret.has(c) || def.strip?.get(c) === null);
}

interface ServerRow {
  readonly key: string;
  readonly row: TravellingRow;
  readonly def: CaptureTableDef;
  readonly uid: string;
}

/** Whether a reference leads from a shared table of a project to a personal one. */
const namesPersonal = (table: string, target: string): boolean =>
  syncCatalogTable('project', table)?.class === 'portable-project' &&
  syncCatalogTable('project', target)?.class === 'portable-personal';

const same = (a: unknown, b: unknown): boolean =>
  canonicalJson(a ?? null) === canonicalJson(b ?? null);

/**
 * Write the rows in the caller's apply frame.
 *
 * @param c - The frame, this replica and the stream.
 * @param rows - The newest state of each row, in any order; each row once.
 * @param o - {@link ServerRowsOptions}.
 * @returns What changed, and what the caller has to keep.
 */
export function takeServerRows(
  c: OpContext,
  rows: readonly TravellingRow[],
  o: ServerRowsOptions,
): TakenRows {
  const { db } = c;
  // References are whole again at the end of the frame, not after each row.
  db.exec('PRAGMA defer_foreign_keys = ON');
  const given = new Map<string, AsideReason>();
  const known: ServerRow[] = [];
  for (const row of rows) {
    const def = c.defs(row.tbl);
    const uid = o.localUid(row.tbl, row.uid);
    const key = rowKey(row.tbl, row.uid);
    if (!def?.identity.includes(UID_COLUMN)) given.set(key, 'unknown-table');
    else if (o.blocked(row.tbl, uid)) given.set(key, 'local-change');
    else known.push({ key, row, def, uid });
  }
  // A row that keeps the key another one gets makes the others start again without it.
  for (;;) {
    db.exec('SAVEPOINT server_rows');
    const pass = new Pass(c, o, given);
    const stuck = pass.run(known.filter((r) => !given.has(r.key)));
    if (stuck.size === 0) {
      db.exec('RELEASE server_rows');
      return { wrote: pass.wrote, aside: new Map([...given, ...pass.aside]) };
    }
    db.exec('ROLLBACK TO server_rows');
    db.exec('RELEASE server_rows');
    for (const [key, reason] of stuck) given.set(key, reason);
  }
}

class Pass {
  readonly wrote: TouchedRow[] = [];
  readonly aside = new Map<string, AsideReason>();
  private readonly c: OpContext;

  constructor(
    c: OpContext,
    private readonly o: ServerRowsOptions,
    private readonly given: ReadonlyMap<string, AsideReason>,
  ) {
    this.c = c;
  }

  /** Returns the rows left on a spare key, with why: nothing of this pass may stay then. */
  run(rows: readonly ServerRow[]): Map<string, AsideReason> {
    const moved = rows.filter((r) => r.row.movedTo !== null);
    const live = rows.filter((r) => r.row.movedTo === null && !r.row.deleted);
    const gone = new Map(
      rows
        .filter((r) => r.row.movedTo === null && r.row.deleted)
        .map((r) => [rowKey(r.def.table, r.uid), r] as const),
    );
    this.rekey(moved, gone);

    const trade = tradeOf(
      [
        ...live.map(
          (r): LedgerOp => ({ o: 'U', t: r.def.table, u: r.uid, h: r.row.hlc, a: this.changes(r) }),
        ),
        ...[...gone.values()].map(
          (r): LedgerOp => ({ o: 'D', t: r.def.table, u: r.uid, h: r.row.hlc }),
        ),
      ],
      'D',
    );
    const c: OpContext = { ...this.c, trade };
    const byLocal = new Map(live.map((r) => [rowKey(r.def.table, r.uid), r] as const));
    for (let changed = true; changed; ) {
      changed = false;
      const seen = new Set<string>();
      const visit = (r: ServerRow): void => {
        const at = rowKey(r.def.table, r.uid);
        if (seen.has(at)) return;
        seen.add(at);
        // A new row after the rows it names, as far as they do not name it too.
        if (!rowExists(c.api, r.def.table, r.uid)) {
          for (const [col, target] of r.def.refs) {
            const uid = r.row.data[col];
            const named =
              typeof uid === 'string'
                ? byLocal.get(rowKey(target.table, this.o.localUid(target.table, uid)))
                : undefined;
            if (named) visit(named);
          }
        }
        if (this.take(c, r)) changed = true;
      };
      for (const r of live) visit(r);
    }
    const done = new Set<string>();
    for (const at of gone.keys()) this.remove(c, gone, done, at);

    const stuck = new Map<string, AsideReason>();
    for (const at of trade.parked.keys()) {
      const r = byLocal.get(at) ?? gone.get(at);
      // Only a row of this pass is ever parked, and only its own write moves it.
      if (r) stuck.set(r.key, this.aside.get(r.key) ?? 'refused: its unique key stayed taken');
    }
    return stuck;
  }

  /** The server's fields of a row next to the row as it is here. */
  private fields(r: ServerRow): {
    readonly now: Readonly<Record<string, FieldState>> | null;
    readonly next: Record<string, FieldState>;
    readonly refKeys: Map<string, LedgerWireValue>;
    readonly missing: 'reference-missing' | 'reference-not-visible' | null;
    readonly unknown: boolean;
  } {
    const { def, row, uid } = r;
    const state = loadRowState(this.c.db, this.c.api, def, uid, this.c.replica);
    const now = state.live ? state.fields : null;
    const own = new Set([...ownColumns(def), UID_COLUMN, BIRTH_FP_COLUMN]);
    const columns = new Set(def.columns);
    const before = this.o.before(def.table, uid);
    const next: Record<string, FieldState> = {};
    const refKeys = new Map<string, LedgerWireValue>();
    let missing: 'reference-missing' | 'reference-not-visible' | null = null;
    let unknown = false;
    for (const [col, sent] of Object.entries(row.data)) {
      if (own.has(col)) continue;
      if (!columns.has(col)) {
        // A column of this device's own, or one it dropped, needs no value from elsewhere.
        if (!def.localOnly?.has(col) && !def.retired?.has(col)) unknown = true;
        continue;
      }
      let value: LedgerWireValue = localizedValue(
        def.strip?.get(col),
        sent,
        before?.[col] ?? now?.[col]?.value,
      );
      const target = def.refs.get(col);
      if (target && typeof value === 'string') {
        const ref = resolveRef(this.c.db, target, value);
        if (ref.kind === 'row') {
          refKeys.set(col, ref.key);
          value = ref.uid;
        } else {
          if (!namesPersonal(def.table, target.table)) missing = 'reference-missing';
          else missing ??= 'reference-not-visible';
          value = null;
        }
      }
      const { leave, frontier } = row.merge[col] ?? {};
      next[col] = {
        value,
        hlc: row.fhlc[col] ?? row.hlc,
        ...(leave !== undefined ? { leave } : {}),
        ...(frontier !== undefined ? { frontier } : {}),
      };
    }
    return { now, next, refKeys, missing, unknown };
  }

  /** The columns whose value the row takes over, for the trade of unique keys. */
  private changes(r: ServerRow): Record<string, LedgerWireValue> {
    const { now, next } = this.fields(r);
    return Object.fromEntries(
      Object.entries(next)
        .filter(([col, f]) => !same(now?.[col]?.value, f.value))
        .map(([col, f]) => [col, f.value]),
    );
  }

  /** Bring one live row to the server's state. Returns whether anything changed. */
  private take(c: OpContext, r: ServerRow): boolean {
    const { def, row, uid, key } = r;
    const { table } = def;
    const meta = c.api.rowMeta(table, uid);
    const { now, next, refKeys, missing, unknown } = this.fields(r);
    if (now !== null && meta?.bfp && row.birthFp !== null && meta.bfp !== row.birthFp) {
      this.aside.set(key, 'other-row');
      return false;
    }
    if (now === null && def.identity.includes(BIRTH_FP_COLUMN) && row.birthFp === null) {
      this.aside.set(key, 'refused: it has no birth fingerprint');
      return false;
    }
    const partly: AsideReason | null = unknown ? 'unknown-column' : missing;
    const differs = (col: string): boolean => !same(now?.[col]?.value, next[col]?.value);
    // A group is captured whole, so it is written whole: a part of it would be sealed as an own change.
    const groups = mergeGroupsOf(table, Object.keys(next));
    const cols = Object.keys(next).filter(
      (col) => differs(col) || groups.some((g) => g.includes(col) && g.some(differs)),
    );
    const clocks = Object.keys(next).some((col) => {
      const [a, b] = [now?.[col], next[col]];
      return !(
        def.identity.includes(col) ||
        (a?.hlc === b?.hlc && a?.leave === b?.leave && same(a?.frontier, b?.frontier))
      );
    });
    const settled = (): false => {
      if (partly) this.aside.set(key, partly);
      else this.aside.delete(key);
      settleTrade(c, c.trade, { o: 'U', t: table, u: uid, h: row.hlc });
      return false;
    };
    if (now !== null && meta && !meta.deleted && cols.length === 0 && !clocks) return settled();

    const { db } = c;
    db.exec('SAVEPOINT server_row');
    let parked: readonly string[] = [];
    try {
      const values = localValues(
        db,
        def,
        { live: true, tombstone: null, fields: next },
        now === null ? Object.keys(next) : cols,
        refKeys,
      );
      const oldest = Object.values(row.fhlc).reduce((m, h) => (h < m ? h : m), row.hlc);
      const fieldHlc: Record<string, string> = {};
      for (const [col, f] of Object.entries(next)) fieldHlc[col] = f.hlc;
      if (now === null) {
        const before = this.o.before(table, uid);
        for (const col of ownColumns(def))
          if (before && col in before) values[col] = before[col] ?? null;
        if (def.identity.includes(BIRTH_FP_COLUMN) && row.birthFp !== null) {
          values[BIRTH_FP_COLUMN] = row.birthFp;
        }
        // The server leaves out a column it has no value for. Any real write is newer.
        for (const col of def.columns) fieldHlc[col] ??= oldest;
      }
      parked = parkKeyHolders(c, c.trade, def, uid, values);
      if (now === null) c.api.insertRow(table, uid, values);
      else if (Object.keys(values).length > 0) c.api.writeFields(table, uid, values);
      restoreFieldState(db, table, uid, {
        leaves: only(next, (f) => f.leave),
        frontiers: only(next, (f) => f.frontier),
      });
      c.api.setMergedRowMeta(table, uid, {
        fieldHlc,
        tombstone: null,
        // The server names no writer; the newest clock does.
        origin: parseHlc(row.hlc).replica,
        actor: null,
        bfp: row.birthFp,
        ...(cols.length === 0 && meta ? { chash: meta.chash } : {}),
      });
      const column = displayKeyColumn(table);
      const from = column ? now?.[column]?.value : undefined;
      const to = column ? next[column]?.value : undefined;
      if (column && typeof from === 'string' && typeof to === 'string' && from !== to) {
        followDisplayKey({ ...c, replay: { actor: null } }, table, uid, { column, from, to });
      }
      db.exec('RELEASE server_row');
    } catch (err) {
      db.exec('ROLLBACK TO server_row');
      db.exec('RELEASE server_row');
      if (!isGuardRefusal(err)) throw err;
      for (const k of parked) c.trade?.parked.delete(k);
      this.aside.set(key, `refused: ${err.message.slice(0, 200)}`);
      return false;
    }
    this.wrote.push({ table, uid });
    settled();
    return true;
  }

  /** Give re-keyed rows their new uid, so that what is only here stays with them. */
  private rekey(moved: readonly ServerRow[], gone: Map<string, ServerRow>): void {
    const { c, o } = this;
    const { db, api } = c;
    const open = new Map(moved.map((r) => [r.key, r] as const));
    for (let changed = true; changed; ) {
      changed = false;
      for (const [key, r] of open) {
        const { def, row, uid } = r;
        const to = row.movedTo;
        if (to === null) continue;
        if (o.undecided(def.table, uid)) {
          this.aside.set(key, 'local-change');
          open.delete(key);
          continue;
        }
        if (row.birthFp !== null) {
          recordUidAlias(
            db,
            {
              table: def.table,
              oldUid: row.uid,
              oldBfp: row.birthFp,
              newUid: to,
              origin: parseHlc(row.hlc).replica,
              hlc: row.hlc,
            },
            c.nowIso,
          );
        }
        // Known by its new uid already, or never here.
        if (uid !== row.uid || !rowExists(api, def.table, uid)) continue;
        open.delete(key);
        if (rowExists(api, def.table, to)) {
          gone.set(rowKey(def.table, uid), r);
          continue;
        }
        api.rekeyRow(def.table, uid, to, null);
        this.wrote.push({ table: def.table, uid: to });
        changed = true;
      }
    }
  }

  /** Delete one row, after those of its children that the server deleted too. */
  private remove(
    c: OpContext,
    gone: ReadonlyMap<string, ServerRow>,
    done: Set<string>,
    at: string,
  ): void {
    const r = gone.get(at);
    if (!r || done.has(at)) return;
    done.add(at);
    const { def, row, uid, key } = r;
    const { table } = def;
    const { api, db } = c;
    const op: LedgerOp = { o: 'D', t: table, u: uid, h: row.hlc };
    if (rowExists(api, table, uid)) {
      for (const child of api.childRows(table, uid)) {
        this.remove(c, gone, done, rowKey(child.key.child, child.uid));
      }
      const stays = api
        .childRows(table, uid)
        .some(
          ({ key: k, uid: child }) =>
            k.onDelete !== 'SET NULL' &&
            (k.onDelete !== 'CASCADE' ||
              this.o.blocked(k.child, child) ||
              this.kept(rowKey(k.child, child))),
        );
      if (stays) {
        this.aside.set(key, 'has-children');
        return;
      }
      db.exec('SAVEPOINT server_row');
      try {
        api.deleteRow(table, uid);
        db.exec('RELEASE server_row');
      } catch (err) {
        db.exec('ROLLBACK TO server_row');
        db.exec('RELEASE server_row');
        if (!isGuardRefusal(err)) throw err;
        this.aside.set(key, `refused: ${err.message.slice(0, 200)}`);
        return;
      }
      this.wrote.push({ table, uid });
    }
    settleTrade(c, c.trade, op);
    if (row.movedTo !== null) return;
    const meta = readRowMetaFull(db, table, uid);
    if (meta?.deleted && meta.hlc === row.hlc) return;
    clearFieldLeaves(db, table, uid);
    api.setMergedRowMeta(table, uid, {
      fieldHlc: {},
      tombstone: row.hlc,
      origin: parseHlc(row.hlc).replica,
      actor: null,
      chash: meta?.chash ?? null,
      bfp: row.birthFp,
    });
  }

  /** Whether a deleted row stayed because the store refused to let it go. */
  private kept(at: string): boolean {
    return this.aside.has(at) || this.given.has(at);
  }
}

/** The fields that have a value for `of`. */
function only<V>(
  fields: Readonly<Record<string, FieldState>>,
  of: (field: FieldState) => V | undefined,
): Record<string, V> {
  const out: Record<string, V> = {};
  for (const [col, field] of Object.entries(fields)) {
    const value = of(field);
    if (value !== undefined) out[col] = value;
  }
  return out;
}
