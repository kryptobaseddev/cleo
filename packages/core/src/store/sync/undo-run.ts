/**
 * Undo one unframed run of BRAIN writes from the change journal (T16063).
 *
 * A consolidation that was killed, or never wanted, leaves two things behind:
 * changed memory rows, and one unsealed capture per write that a later push
 * would send as a transaction of its own. While push is on, every capture has
 * its before and after image in `_sync_undo`, so the run can be taken back
 * exactly, without a new op:
 *
 * 1. {@link planRunUndo} folds the run's images per row and compares them with
 *    the live row. A column still holding the run's value goes back; a column
 *    another writer changed since stays. A row the run inserted is deleted,
 *    unless another writer touched or references it: then the row and its
 *    captures are kept. A live value that neither the run nor a later capture
 *    explains refuses the whole undo.
 * 2. {@link applyRunUndo} plans again under the write lock, writes the net
 *    change with capture suspended and deletes exactly the undone captures and
 *    undo rows, in one `BEGIN IMMEDIATE`.
 * 3. {@link redoRunUndo} puts an undone run back from its export.
 *
 * Nothing of the run may be sealed: the caller names the expected capture count
 * and digest (from the dry run), and a sealed or missing capture changes both.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T16063
 * @module store/sync/undo-run
 */

import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { resolveCleoDir } from '../../paths.js';
import { type CaptureTableDef, captureTableDef, enc } from './capture.js';
import { withImmediateTransaction } from './clock-store.js';
import { readSyncFlags } from './flags.js';
import { bindable, keyValues, keyWhere } from './repair.js';
import { hasTable } from './schema.js';
import { decodeEnc } from './sealer-values.js';
import { withTriggersSuspended } from './trigger-classes.js';

/** The tables a BRAIN consolidation writes; captures of any other table are never touched. */
export const RUN_UNDO_TABLES = [
  'brain_decisions',
  'brain_learnings',
  'brain_observations',
  'brain_page_edges',
  'brain_patterns',
  'brain_plasticity_events',
  'brain_weight_history',
] as const;

/** Which captures are the run: unframed ones of {@link RUN_UNDO_TABLES} in this seq range. */
export interface RunRange {
  readonly fromSeq: number;
  readonly toSeq: number;
}

/** Why an undo was refused; nothing was written. */
export class RunUndoError extends Error {
  /**
   * @param code - Stable error code.
   * @param message - What was found and what to do.
   */
  constructor(
    readonly code: 'E_RUN_UNDO_REFUSED' | 'E_RUN_UNDO_DRIFT' | 'E_RUN_UNDO_CHECK',
    message: string,
  ) {
    super(message);
    this.name = 'RunUndoError';
  }
}

/** One row to change, by its table and local key (`rk`). */
interface RowRef {
  readonly tbl: string;
  readonly rk: string;
}

/** A column of a run row that another writer changed since, so it keeps its value. */
export interface KeptColumn extends RowRef {
  readonly column: string;
}

/** A row the run inserted that stays, with every capture of it, and why. */
export interface KeptRow extends RowRef {
  readonly reason: string;
}

/** What undoing a run changes. */
export interface RunUndoPlan {
  readonly range: RunRange;
  /** Captures of the run still in the queue, and the digest of their identity. */
  readonly captures: number;
  readonly digest: string;
  /** Net column values (`enc()` text) to write back, per row. */
  readonly restore: ReadonlyArray<RowRef & { readonly set: Readonly<Record<string, string>> }>;
  /** Rows the run inserted, to delete. */
  readonly remove: readonly RowRef[];
  readonly keptColumns: readonly KeptColumn[];
  readonly keptRows: readonly KeptRow[];
  /** Captures of {@link keptRows}: they stay in the queue. */
  readonly keptSeqs: readonly number[];
  /** Observations whose uncaptured `prune_candidate` flag the run set. */
  readonly unflag: readonly string[];
}

interface RunCapture {
  readonly seq: number;
  readonly tbl: string;
  readonly op: string;
  readonly rk: string;
  readonly uid: string | null;
  readonly before_full: string | null;
  readonly after_full: string | null;
  readonly undo_seq: number | null;
}

type Images = Record<string, string>;

const q = (id: string): string => `"${id.replaceAll('"', '""')}"`;
const TABLE_LIST = RUN_UNDO_TABLES.map((t) => `'${t}'`).join(', ');
const IS_RUN = `c.seq BETWEEN ? AND ? AND c.frame IS NULL AND c.state = 'live' AND c.tbl IN (${TABLE_LIST})`;
const keyOf = (r: RowRef): string => `${r.tbl}\0${r.rk}`;
const encoded = (text: string): SQLInputValue => bindable(decodeEnc(text));

/** Statements per SQL text: the same few shapes run once per row. */
function preparer(db: DatabaseSync): (sql: string) => StatementSync {
  const cache = new Map<string, StatementSync>();
  return (sql) => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
}

function definitions(db: DatabaseSync): ReadonlyMap<string, CaptureTableDef> {
  const defs = new Map<string, CaptureTableDef>();
  for (const t of RUN_UNDO_TABLES) {
    const def = captureTableDef(db, 'project', t);
    if (def) defs.set(t, def);
  }
  return defs;
}

/** Later captures of other writers, per row: the columns they wrote (null = the whole row). */
function foreignWrites(db: DatabaseSync, range: RunRange): Map<string, Set<string> | null> {
  const out = new Map<string, Set<string> | null>();
  const rows = db
    .prepare(
      `SELECT c.tbl, c.rk, c.op, c.img FROM _sync_capture c
       WHERE c.seq > ? AND c.tbl IN (${TABLE_LIST}) AND NOT (${IS_RUN})`,
    )
    .iterate(range.fromSeq, range.fromSeq, range.toSeq) as Iterable<
    RowRef & { op: string; img: string }
  >;
  for (const r of rows) {
    const key = keyOf(r);
    const known = out.get(key);
    if (r.op !== 'U' || known === null) {
      out.set(key, null);
      continue;
    }
    const cols = known ?? new Set<string>();
    for (const c of Object.keys(JSON.parse(r.img) as object)) cols.add(c);
    out.set(key, cols);
  }
  return out;
}

/** Whether a row outside the run points at an observation the run inserted. */
function referencedBy(
  prepare: (sql: string) => StatementSync,
  id: string,
  runRows: ReadonlySet<string>,
): string | null {
  const node = `observation:${id}`;
  const edges = prepare(
    `SELECT json_array(${enc('from_id')}, ${enc('to_id')}, ${enc('edge_type')}) AS rk
     FROM main.brain_page_edges WHERE from_id = ? OR to_id = ?`,
  ).all(node, node) as Array<{ rk: string }>;
  if (edges.some((e) => !runRows.has(keyOf({ tbl: 'brain_page_edges', rk: e.rk })))) {
    return 'a graph edge of another writer references it';
  }
  if (prepare('SELECT 1 FROM main.brain_memory_links WHERE memory_id = ? LIMIT 1').get(id)) {
    return 'a memory link references it';
  }
  const superseded = prepare(
    `SELECT json_array(${enc('id')}) AS rk FROM main.brain_observations WHERE superseded_by = ?`,
  ).all(id) as Array<{ rk: string }>;
  return superseded.some((o) => !runRows.has(keyOf({ tbl: 'brain_observations', rk: o.rk })))
    ? 'another observation was superseded by it later'
    : null;
}

/** The run's flag writes the journal does not capture: 0 in `before`, 1 now, on a run row. */
function flaggedByRun(
  db: DatabaseSync,
  before: DatabaseSync,
  range: RunRange,
  runRows: ReadonlySet<string>,
): string[] {
  const newest = before.prepare('SELECT max(seq) AS n FROM _sync_capture').get() as {
    n: number | null;
  };
  if ((newest.n ?? 0) >= range.fromSeq) {
    // @sync-invariant none:input-shape the named file is not a snapshot from before the run
    throw new RunUndoError(
      'E_RUN_UNDO_REFUSED',
      `the before snapshot holds capture ${newest.n}: it was not taken before the run`,
    );
  }
  const was = before.prepare(
    'SELECT 1 FROM main.brain_observations WHERE id = ? AND COALESCE(prune_candidate, 0) = 0',
  );
  return (
    db
      .prepare(
        `SELECT id, json_array(${enc('id')}) AS rk FROM main.brain_observations WHERE prune_candidate = 1`,
      )
      .all() as Array<{ id: string; rk: string }>
  )
    .filter(
      (r) =>
        runRows.has(keyOf({ tbl: 'brain_observations', rk: r.rk })) && was.get(r.id) !== undefined,
    )
    .map((r) => r.id);
}

/**
 * Plan the undo of a run. Read-only.
 *
 * @param db - The project store.
 * @param range - The run's capture range.
 * @param before - A snapshot from before the run, for the one flag the journal
 *   does not capture; without it `prune_candidate` is left alone.
 * @returns The net change per row; empty when no capture of the run is left.
 * @throws {RunUndoError} `E_RUN_UNDO_DRIFT` when a row holds a value no capture explains.
 */
export function planRunUndo(db: DatabaseSync, range: RunRange, before?: DatabaseSync): RunUndoPlan {
  const prepare = preparer(db);
  const defs = definitions(db);
  const hash = createHash('sha256');
  const rows = new Map<string, RunCapture[]>();
  let captures = 0;
  for (const c of db
    .prepare(
      `SELECT c.seq, c.tbl, c.op, c.rk, c.uid, u.seq AS undo_seq, u.before_full, u.after_full
       FROM _sync_capture c LEFT JOIN _sync_undo u ON u.seq = c.seq WHERE ${IS_RUN} ORDER BY c.seq`,
    )
    .iterate(range.fromSeq, range.toSeq) as unknown as Iterable<RunCapture>) {
    captures += 1;
    hash.update(`${c.seq}|${c.tbl}|${c.op}|${c.rk}\n`);
    const list = rows.get(keyOf(c));
    if (list) list.push(c);
    else rows.set(keyOf(c), [c]);
  }
  const runRows = new Set(rows.keys());
  const foreign = foreignWrites(db, range);
  const drift = (r: RunCapture, what: string): RunUndoError =>
    new RunUndoError(
      'E_RUN_UNDO_DRIFT',
      `${r.tbl} ${r.rk} (capture ${r.seq}): ${what}; nothing was changed`,
    );

  const restore: Array<RowRef & { set: Images }> = [];
  const remove: RowRef[] = [];
  const keptColumns: KeptColumn[] = [];
  const keptRows: KeptRow[] = [];
  const keptSeqs: number[] = [];

  for (const [key, list] of rows) {
    const first = list[0];
    if (!first) continue;
    const { tbl, rk } = first;
    const def = defs.get(tbl);
    for (const c of list) {
      const images =
        def?.appendOnly || (c.after_full !== null && (c.op === 'I' || c.before_full !== null));
      if (!def || c.undo_seq === null || !images || (c.op !== 'I' && c.op !== 'U')) {
        // @sync-invariant none:local-only the undo is refused before any write
        throw drift(c, `no usable undo image for op ${c.op}`);
      }
    }
    if (!def) continue;
    const others = foreign.get(key);
    const live = (cols: readonly string[]): Record<string, string> | undefined =>
      prepare(
        `SELECT ${cols.map((c) => `${enc(`x.${q(c)}`)} AS ${q(c)}`).join(', ')} FROM ${q(tbl)} x WHERE ${keyWhere(def)}`,
      ).get(...keyValues(rk)) as Record<string, string> | undefined;

    if (first.op === 'I') {
      const reason =
        others !== undefined
          ? 'another writer changed it later'
          : tbl === 'brain_observations'
            ? referencedBy(prepare, String(keyValues(rk)[0]), runRows)
            : null;
      if (reason !== null) {
        keptRows.push({ tbl, rk, reason });
        for (const c of list) keptSeqs.push(c.seq);
        continue;
      }
      const expected: Images = { uid: first.uid === null ? 'NULL' : `'${first.uid}'` };
      if (!def.appendOnly) {
        for (const c of list) Object.assign(expected, JSON.parse(c.after_full ?? '{}') as Images);
      }
      const now = live(Object.keys(expected).sort());
      const differs = Object.keys(expected).find((c) => now?.[c] !== expected[c]);
      // @sync-invariant none:local-only the undo is refused before any write
      if (differs !== undefined) throw drift(first, `column ${differs} is not what the run wrote`);
      remove.push({ tbl, rk });
      continue;
    }

    const touched = new Set(
      list.flatMap((c) => Object.keys(JSON.parse(c.after_full ?? '{}') as Images)),
    );
    const now = live([...touched].sort());
    if (!now) {
      // A later delete by another writer stands; the run's updates of the row go.
      if (others === null) continue;
      // @sync-invariant none:local-only the undo is refused before any write
      throw drift(first, 'the row is gone');
    }
    const value: Images = { ...now };
    const kept = new Set<string>();
    for (const c of [...list].reverse()) {
      const was = JSON.parse(c.before_full ?? '{}') as Images;
      for (const [col, after] of Object.entries(JSON.parse(c.after_full ?? '{}') as Images)) {
        if (kept.has(col)) continue;
        const old = was[col];
        if (value[col] === after && old !== undefined) {
          value[col] = old;
        } else if (others === null || others?.has(col)) {
          kept.add(col);
        } else {
          // @sync-invariant none:local-only the undo is refused before any write
          throw drift(c, `column ${col} is not what the run wrote`);
        }
      }
    }
    for (const column of kept) keptColumns.push({ tbl, rk, column });
    const set = Object.fromEntries(Object.entries(value).filter(([c, v]) => now[c] !== v));
    if (Object.keys(set).length > 0) restore.push({ tbl, rk, set });
  }
  return {
    range,
    captures,
    digest: hash.digest('hex'),
    restore,
    remove,
    keptColumns,
    keptRows,
    keptSeqs: keptSeqs.sort((a, b) => a - b),
    unflag: before && captures > keptSeqs.length ? flaggedByRun(db, before, range, runRows) : [],
  };
}

/** One line of the export: a capture of the run with its undo images. */
interface ExportedCapture {
  readonly seq: number;
  readonly tbl: string;
  readonly op: string;
  readonly rk: string;
  readonly uid: string | null;
  readonly img: string;
  readonly at_ms: number;
  readonly conn: string | null;
  readonly kind: string | null;
  readonly pin_json: string | null;
  readonly before_full: string | null;
  readonly after_full: string | null;
}

/**
 * Write every capture of the run with its undo images to a gzip JSONL file.
 *
 * @param db - The project store.
 * @param range - The run's capture range.
 * @param path - A file that does not exist yet.
 * @returns The rows written and the file's SHA-256.
 */
export function exportRun(
  db: DatabaseSync,
  range: RunRange,
  path: string,
): { rows: number; sha256: string } {
  const fd = openSync(path, 'wx', 0o600);
  const hash = createHash('sha256');
  let rows = 0;
  let chunk: string[] = [];
  const flush = (): void => {
    if (chunk.length === 0) return;
    const block = gzipSync(`${chunk.join('\n')}\n`);
    hash.update(block);
    writeSync(fd, block);
    chunk = [];
  };
  try {
    for (const r of db
      .prepare(
        `SELECT c.seq, c.tbl, c.op, c.rk, c.uid, c.img, c.at_ms, c.conn, c.kind, c.pin_json,
                u.before_full, u.after_full
         FROM _sync_capture c JOIN _sync_undo u ON u.seq = c.seq WHERE ${IS_RUN} ORDER BY c.seq`,
      )
      .iterate(range.fromSeq, range.toSeq)) {
      chunk.push(JSON.stringify(r));
      rows += 1;
      if (chunk.length === 5000) flush();
    }
    flush();
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { rows, sha256: hash.digest('hex') };
}

/**
 * The store of a project, refused when CLEO resolves the project to another
 * folder. The dream lock follows an absolute `CLEO_DIR`: with that naming
 * another store, the undo would lock one store and write the other.
 *
 * @param projectRoot - Project whose store to undo in.
 * @returns The path of its `cleo.db`.
 * @throws RunUndoError (`E_RUN_UNDO_REFUSED`) when the two folders differ.
 */
export function runUndoStorePath(projectRoot: string): string {
  const own = join(projectRoot, '.cleo');
  const resolved = resolveCleoDir(projectRoot);
  const real = (path: string): string | undefined => {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  };
  if (real(own) === undefined || real(own) !== real(resolved)) {
    // @sync-invariant none:local-only the undo is refused before a store is opened
    throw new RunUndoError(
      'E_RUN_UNDO_REFUSED',
      `the project's store folder is ${own}, but CLEO resolves it to ${resolved}: set CLEO_DIR to the project's own .cleo, or unset it`,
    );
  }
  return join(own, 'cleo.db');
}

/** Refuse unless sealing, pushing and pulling are off and no maintain run is live. */
function assertQuiet(db: DatabaseSync, now: number): void {
  const flags = readSyncFlags(db);
  const on = (['sync.seal', 'sync.push', 'sync.pull'] as const).filter((f) => flags[f]);
  if (on.length > 0) {
    // @sync-invariant none:local-only the undo is refused before any write
    throw new RunUndoError(
      'E_RUN_UNDO_REFUSED',
      `${on.join(', ')} still on: run 'cleo sync disable' first`,
    );
  }
  if (!hasTable(db, 'background_jobs')) return;
  const job = db
    .prepare(
      "SELECT id FROM background_jobs WHERE operation = 'brain.maintain' AND status = 'running' AND lease_expires_at > ? LIMIT 1",
    )
    .get(now) as { id: string } | undefined;
  // @sync-invariant none:local-only the undo is refused before any write
  if (job) throw new RunUndoError('E_RUN_UNDO_REFUSED', `maintain attempt ${job.id} is running`);
}

/** Digest and count of every capture that is not the run's: an undo must not change it. */
function otherCaptures(db: DatabaseSync, range: RunRange): string {
  const hash = createHash('sha256');
  let n = 0;
  for (const c of db
    .prepare(
      `SELECT c.seq, c.tbl, c.op, c.rk, c.uid, c.img, c.frame, c.state FROM _sync_capture c WHERE NOT (${IS_RUN}) ORDER BY c.seq`,
    )
    .iterate(range.fromSeq, range.toSeq)) {
    hash.update(JSON.stringify(c));
    n += 1;
  }
  return `${n}:${hash.digest('hex')}`;
}

const RUN_LEFT = `SELECT count(*) AS n FROM _sync_capture c WHERE ${IS_RUN}`;

/** What {@link applyRunUndo} needs besides the store. */
export interface ApplyRunUndoOptions {
  readonly range: RunRange;
  /** Capture count and digest of the approved dry run. */
  readonly expect: { readonly captures: number; readonly digest: string };
  /** A snapshot from before the run ({@link planRunUndo}). */
  readonly before?: DatabaseSync;
  /** Called with the final plan under the write lock, before the first write. */
  readonly onPlan?: (plan: RunUndoPlan) => void;
  readonly now?: () => number;
}

/**
 * Undo a run in one `BEGIN IMMEDIATE`; any refusal rolls everything back.
 *
 * @param db - The project store, outside a transaction.
 * @param options - {@link ApplyRunUndoOptions}.
 * @returns The plan that was applied and how long the write lock was held.
 * @throws {RunUndoError} When a precondition or a check fails.
 */
export function applyRunUndo(
  db: DatabaseSync,
  options: ApplyRunUndoOptions,
): { plan: RunUndoPlan; lockMs: number } {
  const { range, expect } = options;
  const now = options.now ?? Date.now;
  let started = 0;
  const plan = withImmediateTransaction(db, () => {
    started = performance.now();
    assertQuiet(db, now());
    const p = planRunUndo(db, range, options.before);
    if (p.captures !== expect.captures || p.digest !== expect.digest) {
      // @sync-invariant none:local-only the undo is refused before any write
      throw new RunUndoError(
        'E_RUN_UNDO_REFUSED',
        `the queue holds ${p.captures} captures of the run (digest ${p.digest}), not the ${expect.captures} of the dry run: some were sealed or changed`,
      );
    }
    options.onPlan?.(p);
    const others = otherCaptures(db, range);
    const prepare = preparer(db);
    const defs = definitions(db);
    const where = (tbl: string): string => {
      const def = defs.get(tbl);
      // @sync-invariant none:local-only programming-error guard: a planned table always has a definition
      if (!def) throw new RunUndoError('E_RUN_UNDO_CHECK', `${tbl} has no capture definition`);
      return keyWhere(def);
    };
    withTriggersSuspended(db, ['capture', 'side-effect'], 'undo', () => {
      const one = (changes: number | bigint, r: RowRef): void => {
        // @sync-invariant none:local-only the caller's transaction rolls back
        if (Number(changes) !== 1)
          throw new RunUndoError('E_RUN_UNDO_CHECK', `${r.tbl} ${r.rk}: ${changes} rows changed`);
      };
      for (const r of p.restore) {
        const cols = Object.keys(r.set).sort();
        const sql = `UPDATE ${q(r.tbl)} AS x SET ${cols.map((c) => `${q(c)} = ?`).join(', ')} WHERE ${where(r.tbl)}`;
        one(
          prepare(sql).run(...cols.map((c) => encoded(r.set[c] ?? 'NULL')), ...keyValues(r.rk))
            .changes,
          r,
        );
      }
      for (const r of p.remove) {
        one(
          prepare(`DELETE FROM ${q(r.tbl)} AS x WHERE ${where(r.tbl)}`).run(...keyValues(r.rk))
            .changes,
          r,
        );
      }
      setPruneFlag(db, p.unflag, 0);
    });
    const kept = JSON.stringify(p.keptSeqs);
    const mine = `SELECT c.seq FROM _sync_capture c WHERE ${IS_RUN} AND c.seq NOT IN (SELECT value FROM json_each(?))`;
    db.prepare(`DELETE FROM _sync_undo WHERE seq IN (${mine})`).run(
      range.fromSeq,
      range.toSeq,
      kept,
    );
    db.prepare(`DELETE FROM _sync_capture WHERE seq IN (${mine})`).run(
      range.fromSeq,
      range.toSeq,
      kept,
    );
    const left = (db.prepare(RUN_LEFT).get(range.fromSeq, range.toSeq) as { n: number }).n;
    if (left !== p.keptSeqs.length || otherCaptures(db, range) !== others) {
      // @sync-invariant none:local-only the transaction rolls back
      throw new RunUndoError(
        'E_RUN_UNDO_CHECK',
        'the queue is not what the plan left; rolled back',
      );
    }
    return p;
  });
  return { plan, lockMs: Math.round(performance.now() - started) };
}

function setPruneFlag(db: DatabaseSync, ids: readonly string[], flag: 0 | 1): void {
  // A store that never ran the drizzle-brain lineage has no such column (T13719).
  if (ids.length === 0) return;
  db.prepare(
    `UPDATE ${q('brain_observations')} SET prune_candidate = ? WHERE id IN (SELECT value FROM json_each(?))`,
  ).run(flag, JSON.stringify(ids));
}

/** The non-empty lines of a buffer, one at a time (the whole text can exceed the string limit). */
function* lines(data: Buffer): Generator<string> {
  for (let at = 0; at < data.length; ) {
    const end = data.indexOf(10, at);
    const stop = end === -1 ? data.length : end;
    if (stop > at) yield data.toString('utf8', at, stop);
    at = stop + 1;
  }
}

/** Insert a row from its I capture: absent columns were NULL, a reference is `[local key, uid]`. */
function insertCaptured(
  prepare: (sql: string) => StatementSync,
  def: CaptureTableDef,
  c: ExportedCapture,
): void {
  const img = JSON.parse(c.img) as Record<string, string | [string, string | null] | null>;
  const values = new Map<string, SQLInputValue>();
  for (const col of def.columns) {
    const v = img[col];
    const text = Array.isArray(v) ? v[0] : v;
    values.set(col, encoded(text ?? 'NULL'));
  }
  const key = keyValues(c.rk);
  def.key.forEach((col, i) => {
    values.set(col, key[i] ?? null);
  });
  const cols = [...values.keys()];
  prepare(
    `INSERT INTO ${q(def.table)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
  ).run(...values.values());
}

/**
 * Put an undone run back from its export, in one `BEGIN IMMEDIATE`: the way
 * back of {@link applyRunUndo}. A row changed since the undo refuses the redo.
 *
 * @param db - The project store, outside a transaction.
 * @param plan - The applied plan (from the receipt).
 * @param exportPath - The file {@link exportRun} wrote.
 * @param sha256 - Its digest (from the receipt).
 * @returns Captures put back.
 */
export function redoRunUndo(
  db: DatabaseSync,
  plan: Pick<RunUndoPlan, 'range' | 'keptColumns' | 'keptSeqs' | 'unflag'>,
  exportPath: string,
  sha256: string,
): number {
  const packed = readFileSync(exportPath);
  if (createHash('sha256').update(packed).digest('hex') !== sha256) {
    // @sync-invariant none:input-shape a changed export is refused before any write
    throw new RunUndoError('E_RUN_UNDO_REFUSED', 'the export differs from its receipt');
  }
  const kept = new Set(plan.keptSeqs);
  const keptColumns = new Set(plan.keptColumns.map((k) => `${keyOf(k)}\0${k.column}`));
  return withImmediateTransaction(db, () => {
    assertQuiet(db, Date.now());
    const left = (db.prepare(RUN_LEFT).get(plan.range.fromSeq, plan.range.toSeq) as { n: number })
      .n;
    // @sync-invariant none:local-only the redo is refused before any write
    if (left !== kept.size) throw new RunUndoError('E_RUN_UNDO_REFUSED', 'the run is not undone');
    const prepare = preparer(db);
    const defs = definitions(db);
    let count = 0;
    withTriggersSuspended(db, ['capture', 'side-effect'], 'undo', () => {
      for (const line of lines(gunzipSync(packed))) {
        const c = JSON.parse(line) as ExportedCapture;
        const def = defs.get(c.tbl);
        if (kept.has(c.seq) || !def) continue;
        if (c.op === 'I') insertCaptured(prepare, def, c);
        else {
          const was = JSON.parse(c.before_full ?? '{}') as Images;
          const cols = Object.entries(JSON.parse(c.after_full ?? '{}') as Images).filter(
            ([col]) => !keptColumns.has(`${keyOf(c)}\0${col}`),
          );
          for (const [col, after] of cols) {
            const done = prepare(
              `UPDATE ${q(c.tbl)} AS x SET ${q(col)} = ? WHERE ${keyWhere(def)} AND x.${q(col)} IS ?`,
            ).run(encoded(after), ...keyValues(c.rk), encoded(was[col] ?? 'NULL'));
            if (Number(done.changes) !== 1) {
              // @sync-invariant none:local-only the transaction rolls back
              throw new RunUndoError(
                'E_RUN_UNDO_DRIFT',
                `${c.tbl} ${c.rk}: ${col} changed since the undo`,
              );
            }
          }
        }
        prepare(
          `INSERT INTO _sync_capture (seq, tbl, op, rk, uid, img, at_ms, conn, kind, pin_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(c.seq, c.tbl, c.op, c.rk, c.uid, c.img, c.at_ms, c.conn, c.kind, c.pin_json);
        prepare(
          `INSERT INTO _sync_undo (seq, kind, tbl, rk, uid, op, before_full, after_full) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(c.seq, c.kind, c.tbl, c.rk, c.uid, c.op, c.before_full, c.after_full);
        count += 1;
      }
      setPruneFlag(db, plan.unflag, 1);
    });
    return count;
  });
}
