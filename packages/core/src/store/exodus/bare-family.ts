/**
 * The live store's own bare legacy family as a reconcile source.
 *
 * A `cleo.db` from before consolidation can hold rows in bare tables
 * (`tasks`, `task_labels`, `sessions`, …) that the runtime no longer reads.
 * Two reconcile modes carry them into the prefixed tables:
 *
 * - full mode, while `tasks_tasks` is still EMPTY (the project never ran on
 *   the consolidated store): every bare row (T12346);
 * - bare-strands mode (T13309), once `tasks_tasks` is populated: only bare
 *   rows whose key the prefixed twin lacks. A bare task whose live row of the
 *   same id has the same title is an older copy of it, and live wins; one
 *   whose id a DIFFERENT live task took is a conflict, listed for the owner
 *   and never renumbered (T15013). A row that is, or
 *   refers to, a task the live store recorded as deleted is skipped and named,
 *   never resurrected, and so is a row referring to a task neither side holds.
 *
 * @module
 * @task T12346
 * @task T13309
 */

import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SupersededStoreBareAccount, SupersededStoreConflict } from '@cleocode/contracts';
import { openCleoDbSnapshot } from '../open-cleo-db.js';
import { bareTableDigest } from '../sync/flags.js';
import { taskReferenceColumns } from '../task-reference-columns.js';
import { legacyRowProjection } from './column-transforms.js';
import { EXODUS_RECEIPTS_TABLE, identityImageSql } from './recovery.js';
import type { TargetResolver } from './runtime-targets.js';
import { resolveConsolidatedTableName } from './table-name-map.js';
import { countRows, hasTable, ident } from './table-order.js';
import { remapCollidingTaskIds, type TaskIdRemapResult } from './task-id-remap.js';
import { BARE_SOURCE_NAME, BARE_STRANDS_SOURCE_NAME, type LegacyDbDescriptor } from './types.js';

/**
 * Whether a bare legacy table in the live `cleo.db` is one the runtime NO LONGER
 * reads — i.e. its runtime target is a different (prefixed) table. Derived from
 * the runtime's own table bindings via `resolveTarget`, never a hand-kept list:
 * `tasks` → `tasks_tasks` is dead-bare; `audit_log` → `audit_log` is live.
 *
 * @task T12346
 */
function isRuntimeDeadBare(resolveTarget: TargetResolver, table: string): boolean {
  const target = resolveTarget('tasks', table);
  return target.kind !== 'skip' && target.targetName !== table;
}

/** The dead bare tables of the live store that hold rows, with their DDL. */
function deadBareTables(
  live: DatabaseSync,
  resolveTarget: TargetResolver,
): Array<{ name: string; sql: string }> {
  return (
    live
      .prepare("SELECT name, sql FROM main.sqlite_master WHERE type='table' AND sql IS NOT NULL")
      .all() as Array<{ name: string; sql: string }>
  ).filter((t) => isRuntimeDeadBare(resolveTarget, t.name) && countRows(live, 'main', t.name) > 0);
}

/** Whether `tasks_tasks` holds a row (the project has run on the consolidated store). */
function liveTaskGraphPopulated(live: DatabaseSync): boolean {
  return hasTable(live, 'main', 'tasks_tasks') && countRows(live, 'main', 'tasks_tasks') > 0;
}

/**
 * The live store's own dead bare task-core family as a reconcile source — item
 * 2 of T12319, found real by the T12346 sweep: a stranded `cleo.db` can hold
 * rows in bare tables the runtime no longer reads that exist in NO legacy file
 * (llmtxt: 1,972 `task_labels`; versionguard: 20 `task_dependencies`).
 *
 * Offered ONLY while the prefixed `tasks_tasks` is still empty — i.e. the
 * project never ran on the consolidated store. Once it has, a bare row missing
 * from the prefixed family may be one the runtime deliberately removed; the
 * bare-strands mode ({@link bareStrandSource}) handles that case.
 *
 * @returns The descriptor (path = the materialised file), or `null`.
 */
export async function bareTaskCoreSource(
  liveStorePath: string,
  resolveTarget: TargetResolver,
  outDir: string,
): Promise<LegacyDbDescriptor | null> {
  const live = openCleoDbSnapshot(liveStorePath, { readOnly: true });
  let tables: Array<{ name: string; sql: string }>;
  try {
    if (liveTaskGraphPopulated(live.db)) return null;
    tables = deadBareTables(live.db, resolveTarget);
  } finally {
    live.close();
  }
  if (tables.length === 0) return null;
  const path = join(outDir, 'cleo-bare-task-core.db');
  const kept = await materializeBareTables(liveStorePath, tables, path, outDir);
  return kept > 0 ? { name: BARE_SOURCE_NAME, path, targetScope: 'project' } : null;
}

/**
 * Copy `tables` (rows and DDL) out of the live store into a standalone file at
 * `path`, minus rows a FRESH project store already holds.
 *
 * Built table by table from the live file's own DDL (a whole-file copy cannot
 * be pruned: sqlite-vec `vec0` tables cannot be dropped without their module).
 * Rows a fresh project store already holds (e.g. the lineage's 18 backfilled
 * `commits`) are not project data and are excluded — measured by building such
 * a store, not by guessing — so a reconciled project ends up with exactly what
 * a fresh one has there, the same as exodus-on-open. Tables left empty are
 * dropped, so the post-copy verification judges exactly what was copied.
 *
 * @returns The rows kept.
 */
async function materializeBareTables(
  liveStorePath: string,
  tables: ReadonlyArray<{ name: string; sql: string }>,
  path: string,
  outDir: string,
): Promise<number> {
  const seedPath = await buildFreshProjectStore(join(outDir, 'fresh-project-seed.db'));
  const snap = openCleoDbSnapshot(path, { readOnly: false });
  let kept = 0;
  try {
    snap.db.exec('PRAGMA foreign_keys=OFF');
    snap.db.exec(`ATTACH DATABASE '${liveStorePath.replace(/'/g, "''")}' AS live`);
    snap.db.exec(`ATTACH DATABASE '${seedPath.replace(/'/g, "''")}' AS seed`);
    for (const t of tables) {
      snap.db.exec(t.sql);
      snap.db.exec(`INSERT INTO main.${ident(t.name)} SELECT * FROM live.${ident(t.name)}`);
      if (hasTable(snap.db, 'seed', t.name)) {
        const seedCols = new Set(
          (
            snap.db.prepare(`PRAGMA seed.table_info(${ident(t.name)})`).all() as Array<{
              name: string;
            }>
          ).map((c) => c.name),
        );
        const cols = snap.db.prepare(`PRAGMA main.table_info(${ident(t.name)})`).all() as Array<{
          name: string;
          pk: number;
        }>;
        // A seed row is identified by its KEY: seeded rows carry the time they
        // were seeded (e.g. `commits.created_at`), so whole-row equality never
        // matches a seed written on another day. Keyless tables compare rows.
        const pk = cols.filter((c) => c.pk > 0 && seedCols.has(c.name)).map((c) => c.name);
        const match = (pk.length > 0 ? pk : cols.map((c) => c.name).filter((c) => seedCols.has(c)))
          .map((c) => `s.${ident(c)} IS m.${ident(c)}`)
          .join(' AND ');
        if (match.length > 0)
          snap.db.exec(
            `DELETE FROM main.${ident(t.name)} AS m WHERE EXISTS (SELECT 1 FROM seed.${ident(t.name)} s WHERE ${match})`,
          );
      }
      const n = countRows(snap.db, 'main', t.name);
      if (n === 0) snap.db.exec(`DROP TABLE main.${ident(t.name)}`);
      kept += n;
    }
    snap.db.exec('DETACH DATABASE live');
    snap.db.exec('DETACH DATABASE seed');
  } finally {
    snap.close();
  }
  return kept;
}

/**
 * Build a FRESH project store — consolidated schema plus the tasks-domain
 * lineage, exactly as a brand-new project gets it — and return its path. Its
 * rows are, by construction, only what CLEO seeds (e.g. the 18 backfilled
 * `commits`), never project data.
 */
async function buildFreshProjectStore(path: string): Promise<string> {
  const { getDualScopeNativeDb, openDualScopeDbAtPath } = await import('../dual-scope-db.js');
  const { ensureTasksDomainTables, seedTasksMeta } = await import('../sqlite.js');
  const handle = await openDualScopeDbAtPath('project', path, undefined, {
    dedicated: true,
    syncMode: 'off',
  });
  try {
    const native = getDualScopeNativeDb(handle);
    ensureTasksDomainTables(native, path);
    seedTasksMeta(native);
  } finally {
    handle.close();
  }
  return path;
}

/**
 * Audit actions that record a task's deletion, the whole vocabulary as of
 * T13309: `cleo delete` writes `task_deleted` (archiving keeps the row, so
 * `tasks_archived` is no deletion). Sessions have none — session GC and
 * cleanup remove rows without an audit record — so a bare session row is
 * copied unless its key is present.
 */
const TASK_DELETION_ACTIONS: readonly string[] = ['task_deleted'];

/**
 * Bare tables keyed by `task_id` whose rows record events, never mutable state
 * (T15013): a row of a live task here that the live store lacks is history the
 * live store never received, so it is copied. Every other bare row a live task
 * owns, through `task_id` or a foreign-key chain from such a row
 * ({@link liveOwnedWhere}), is state the live task holds, and live wins.
 * `pipeline_manifest` is state: the live store updates and deletes its rows by
 * id, so a row a live task owns is never copied back.
 */
const BARE_HISTORY_TABLES: ReadonlySet<string> = new Set([
  'task_commits',
  'task_work_history',
  'release_changes',
  'pr_tasks',
  'audit_log',
  'token_usage',
]);

/** Foreign-key chains deeper than this are not followed (the bare family has 3). */
const MAX_OWNERSHIP_DEPTH = 6;

/** Primary-key columns of a table, in key order. */
function primaryKeyColumns(db: DatabaseSync, schema: string, table: string): string[] {
  return (
    db.prepare(`PRAGMA ${schema}.table_info(${ident(table)})`).all() as Array<{
      name: string;
      pk: number;
    }>
  )
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
}

/**
 * SQL condition: the row `alias` of the bare `table` is owned by a live task
 * (T15013). A row is owned when its `task_id` names a task in
 * `temp.strand_owner`, or a declared foreign key of it points at an owned row
 * of a non-history parent table (a lifecycle stage of an owned pipeline, a
 * binding of an owned criterion). The parent is looked up both as the run
 * found it before any row was judged (schema `orig`) and in its live twin, so
 * a bare stage of a pipeline only the live store holds is owned too. A
 * reference to a task by another column (`depends_on`, `parent_id`) is not
 * ownership. `null` when no row of the table can be owned.
 *
 * @param db - The strands connection, with `orig` and `live` attached.
 * @param table - The bare table name.
 * @param alias - The alias its row has in the enclosing query.
 * @param twinOf - The live twin of a bare table.
 * @param ancestors - Tables already on this chain (cycle guard).
 */
function liveOwnedWhere(
  db: DatabaseSync,
  table: string,
  alias: string,
  twinOf: (bare: string) => string,
  ancestors: ReadonlySet<string> = new Set(),
): string | null {
  const inOrig = hasTable(db, 'orig', table);
  const twin = twinOf(table);
  const meta = inOrig ? 'orig' : hasTable(db, 'live', twin) ? 'live' : null;
  if (meta === null) return null;
  const info = db
    .prepare(`PRAGMA ${meta}.table_info(${ident(meta === 'orig' ? table : twin)})`)
    .all() as Array<{ name: string }>;
  const parts: string[] = [];
  if (info.some((c) => c.name === 'task_id')) {
    parts.push(`${alias}."task_id" IN (SELECT id FROM temp.strand_owner)`);
  }
  // The bare schema declares the chain; a live twin's keys name live tables.
  if (inOrig && ancestors.size < MAX_OWNERSHIP_DEPTH) {
    const fks = db.prepare(`PRAGMA orig.foreign_key_list(${ident(table)})`).all() as Array<{
      id: number;
      table: string;
      from: string;
      to: string | null;
    }>;
    const chain = new Set([...ancestors, table]);
    for (const id of [...new Set(fks.map((f) => f.id))]) {
      const cols = fks.filter((f) => f.id === id);
      const parent = cols[0]?.table ?? '';
      if (parent === 'tasks' || chain.has(parent) || BARE_HISTORY_TABLES.has(parent)) continue;
      const from = `(${cols.map((c) => `${alias}.${ident(c.from)}`).join(', ')})`;
      const sides: Array<[string, string]> = [['orig', parent]];
      const parentTwin = twinOf(parent);
      if (parentTwin !== parent || !hasTable(db, 'orig', parent)) sides.push(['live', parentTwin]);
      for (const [schema, name] of sides) {
        if (!hasTable(db, schema, name)) continue;
        const parentAlias = `${schema === 'orig' ? 'o' : 'l'}${chain.size}`;
        const inner = liveOwnedWhere(db, parent, parentAlias, twinOf, chain);
        if (inner === null) continue;
        const pk = primaryKeyColumns(db, schema, name);
        const to = cols.map((c, i) => c.to ?? pk[i] ?? 'id');
        parts.push(
          `${from} IN (SELECT ${to.map((c) => `${parentAlias}.${ident(c)}`).join(', ')} ` +
            `FROM ${schema}.${ident(name)} AS ${parentAlias} WHERE ${inner})`,
        );
      }
    }
  }
  return parts.length === 0 ? null : parts.map((p) => `(${p})`).join(' OR ');
}

/** Result of {@link bareStrandSource}. */
export interface BareStrandSource {
  /** The materialised stranded rows, or `null` when none is left to copy. */
  readonly source: LegacyDbDescriptor | null;
  /** Rows deliberately left uncopied, per table and reason. */
  readonly skipped: SupersededStoreConflict[];
  /** Every bare table with rows, as the run found it (recorded on success). */
  readonly accounted: SupersededStoreBareAccount[];
  /** `false` when the live task graph is empty: full mode's case, not this one. */
  readonly populated: boolean;
  /**
   * The renumbering of bare tasks a different live task shadows, applied
   * BEFORE any row was judged present or skipped (T13333), so each row is
   * judged by the key it is copied under. Its `sources` is `source`.
   */
  readonly remap: TaskIdRemapResult;
  /**
   * Every stranded row the run did NOT list in `skipped`, renumbered: the
   * rows it copies plus those it judged already present. Each must be in the
   * live store once the run is over, or the run is refused (T13333).
   * `null` when the live task graph is empty or no bare table holds rows.
   */
  readonly accountingPath: string | null;
}

/** A renumbering that changes nothing (no shadowed bare task, or no source). */
const NO_REMAP: TaskIdRemapResult = {
  sources: [],
  remaps: [],
  undecided: null,
  remappedPath: null,
};

/**
 * How a bare row (alias `s`) produces the twin's primary key: `match` joins it
 * to a twin row (alias `t`), `exprs` are the key values in key order. `null`
 * when the bare table cannot produce every key column.
 */
function twinKey(
  db: DatabaseSync,
  bareSchema: string,
  bare: string,
  twinSchema: string,
  twin: string,
): { readonly match: string; readonly exprs: string[] } | null {
  const pk = (
    db.prepare(`PRAGMA ${ident(twinSchema)}.table_info(${ident(twin)})`).all() as Array<{
      name: string;
      pk: number;
    }>
  )
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  const bareCols = new Set(
    (
      db.prepare(`PRAGMA ${ident(bareSchema)}.table_info(${ident(bare)})`).all() as Array<{
        name: string;
      }>
    ).map((c) => c.name),
  );
  // Compared in the PROJECTED form the copy writes (T12346), as countMissing does.
  const projection = legacyRowProjection(twin, bare);
  const keyOf = (c: string): string | null => {
    const project = projection.get(c);
    if (project) return project((name) => `s.${ident(name)}`);
    return bareCols.has(c) ? `s.${ident(c)}` : null;
  };
  const exprs = pk.map(keyOf);
  if (pk.length === 0 || !exprs.every((e): e is string => e !== null)) return null;
  return {
    match: pk.map((c, i) => `t.${ident(c)} = ${exprs[i]}`).join(' AND '),
    exprs,
  };
}

/**
 * The live store's stranded bare rows as a reconcile source (T13309): for a
 * project already running on the consolidated store, the bare rows whose key
 * the prefixed twin lacks.
 *
 * A bare task whose id a different live task holds (a different title and
 * creation time) is a true conflict (T15013): it and every row referring to it
 * are skipped as `id-conflict`, before any row is judged present, so a child
 * is never matched to the live holder's child (T13333), and listed for the
 * owner, never renumbered. Only a task an earlier run already recovered is
 * renumbered to that recovery. A bare task whose live row of the same id has
 * the same title is an older copy of it, so live wins and nothing is copied.
 * An undecided collision is not renumbered: the caller withholds the task graph.
 *
 * Skipped, and named in `skipped`: a row that is, or whose task reference
 * points at, a task the live store recorded as deleted (`tasks_audit_log`
 * action `task_deleted`), a row whose task reference neither the live store
 * nor the copy holds (`parent-absent`), and, to a fixed point, a row whose
 * task reference is a bare task this run skipped (`parent-skipped`, T13334).
 * A deletion record of a shadowed id, or of a fresh id a renumbering took,
 * belongs to another task and skips nothing. A table whose twin key the bare
 * table cannot produce keeps every row, and the post-copy verification judges
 * it.
 *
 * @param liveStorePath - The live project `cleo.db` (read only).
 * @param resolveTarget - Runtime target resolver.
 * @param outDir - Scratch directory for the materialised file.
 * @param cleoDir - The project's `.cleo`, where earlier receipts live.
 */
export async function bareStrandSource(
  liveStorePath: string,
  resolveTarget: TargetResolver,
  outDir: string,
  cleoDir: string,
): Promise<BareStrandSource> {
  const live = openCleoDbSnapshot(liveStorePath, { readOnly: true });
  let tables: Array<{ name: string; sql: string }>;
  let deleted: string[] = [];
  let accounted: SupersededStoreBareAccount[];
  const none = { source: null, skipped: [], remap: NO_REMAP, accountingPath: null };
  try {
    if (!liveTaskGraphPopulated(live.db)) return { ...none, accounted: [], populated: false };
    tables = deadBareTables(live.db, resolveTarget);
    accounted = tables.map((t) => bareTableDigest(live.db, 'main', t.name));
    if (hasTable(live.db, 'main', 'tasks_audit_log')) {
      deleted = (
        live.db
          .prepare(
            `SELECT DISTINCT task_id AS id FROM main.tasks_audit_log WHERE action IN (${TASK_DELETION_ACTIONS.map(() => '?').join(', ')})`,
          )
          .all(...TASK_DELETION_ACTIONS) as Array<{ id: string }>
      ).map((r) => r.id);
    }
  } finally {
    live.close();
  }
  if (tables.length === 0) return { ...none, accounted, populated: true };

  const materialized = join(outDir, 'cleo-bare-strands.db');
  await materializeBareTables(liveStorePath, tables, materialized, outDir);
  // Renumber BEFORE judging any row (T13333): a child of a shadowed task keyed
  // by the shadowed id would otherwise match the live holder's child. Only an
  // earlier run's recovery is renumbered; a new collision is a conflict (T15013).
  const remap = remapCollidingTaskIds(
    liveStorePath,
    [{ name: 'tasks', path: materialized, targetScope: 'project' }],
    outDir,
    cleoDir,
    { recoverNew: false },
  );
  const conflicting = remap.conflicting ?? [];
  // An undecided collision withholds the whole task graph, so the caller
  // reads the rows as they are (as a full run reads its original files).
  const path = remap.undecided === null ? (remap.remappedPath ?? materialized) : materialized;
  const shadowed = [
    ...remap.remaps.map((r) => r.legacyId),
    ...(remap.undecided?.ids ?? []),
    ...conflicting,
  ];
  // A fresh id is new to this store: a deletion record of it is another task's.
  const fresh =
    remap.undecided === null
      ? remap.remaps.filter((r) => !r.alreadyRecovered).map((r) => r.newId)
      : [];
  // Everything not listed as skipped, renumbered (T13333).
  const accountingPath = join(outDir, 'cleo-bare-strands-accounting.db');
  // The rows as found, before any is judged: ownership is decided on them (T15013).
  const originalPath = join(outDir, 'cleo-bare-strands-original.db');
  const skipped: SupersededStoreConflict[] = [];
  const snap = openCleoDbSnapshot(path, { readOnly: false, applyPragmas: false });
  let kept = 0;
  try {
    const db = snap.db;
    db.exec(`VACUUM INTO '${accountingPath.replace(/'/g, "''")}'`);
    db.exec(`VACUUM INTO '${originalPath.replace(/'/g, "''")}'`);
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec(`ATTACH DATABASE '${liveStorePath.replace(/'/g, "''")}' AS live`);
    db.exec(`ATTACH DATABASE '${accountingPath.replace(/'/g, "''")}' AS acct`);
    db.exec(`ATTACH DATABASE '${originalPath.replace(/'/g, "''")}' AS orig`);
    db.exec('CREATE TEMP TABLE strand_shadowed (id TEXT PRIMARY KEY)');
    db.exec('CREATE TEMP TABLE strand_deleted (id TEXT PRIMARY KEY)');
    const addShadowed = db.prepare('INSERT OR IGNORE INTO temp.strand_shadowed VALUES (?)');
    for (const id of shadowed) addShadowed.run(id);
    const addDeleted = db.prepare('INSERT OR IGNORE INTO temp.strand_deleted VALUES (?)');
    for (const id of deleted) addDeleted.run(id);
    // A shadowed id's deletion record is the LIVE holder's, a different task;
    // a fresh id's is a task deleted before the renumbering took its id.
    db.exec('DELETE FROM temp.strand_deleted WHERE id IN (SELECT id FROM temp.strand_shadowed)');
    const dropFresh = db.prepare('DELETE FROM temp.strand_deleted WHERE id = ?');
    for (const id of fresh) dropFresh.run(id);
    const present = (): string[] =>
      tables.map((t) => t.name).filter((name) => hasTable(db, 'main', name));
    const twinOf = (bare: string): string => {
      const r = resolveTarget('tasks', bare);
      return r.kind === 'skip' ? bare : r.targetName;
    };

    const localName = localNameOf(db);
    // A JSON array of task ids is history, never a dangling reference (T13377).
    const refs = taskReferenceColumns(db, localName).filter((r) => !r.jsonArray);
    const drop = (
      table: string,
      column: string,
      where: string,
      reason: SupersededStoreConflict['reason'],
    ): void => {
      const ids = (
        db
          .prepare(
            `SELECT DISTINCT ${ident(column)} AS id FROM main.${ident(table)} AS s WHERE ${where} ORDER BY 1`,
          )
          .all() as Array<{ id: string }>
      ).map((r) => String(r.id));
      if (ids.length === 0) return;
      // Every skipped row by its key, so the plan names each one (T13309).
      const info = db.prepare(`PRAGMA main.table_info(${ident(table)})`).all() as Array<{
        name: string;
        pk: number;
      }>;
      const pk = info
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      const keyNames = pk.length > 0 ? pk : info.map((c) => c.name);
      const keyCols = keyNames.map(ident).join(', ');
      const keys = (
        db
          .prepare(`SELECT ${keyCols} FROM main.${ident(table)} AS s WHERE ${where} ORDER BY 1`)
          .all() as Array<Record<string, string | number | null>>
      ).map((row) => JSON.stringify(Object.values(row)));
      // A listed row leaves the accounting copy too: only it may go uncopied.
      if (hasTable(db, 'acct', table)) {
        const same = keyNames.map((c) => `a.${ident(c)} IS s.${ident(c)}`).join(' AND ');
        db.exec(
          `DELETE FROM acct.${ident(table)} AS a WHERE EXISTS (SELECT 1 FROM main.${ident(table)} AS s WHERE (${where}) AND ${same})`,
        );
      }
      const rows = db.prepare(`DELETE FROM main.${ident(table)} AS s WHERE ${where}`).run().changes;
      // One entry per table and reason, however many passes found its rows.
      const prior = skipped.find((c) => c.sourceTable === table && c.reason === reason);
      if (prior) {
        prior.rows += Number(rows);
        prior.ids = [...new Set([...(prior.ids ?? []), ...ids])].sort();
        prior.keys = [...(prior.keys ?? []), ...keys];
        return;
      }
      skipped.push({
        sourceDb: BARE_STRANDS_SOURCE_NAME,
        sourceTable: table,
        targetTable: twinOf(table),
        rows: Number(rows),
        reason,
        ids,
        keys,
      });
    };
    // Every bare task before any is judged: a reference to one this run then
    // skips is `parent-skipped`, to one no side ever held `parent-absent`.
    db.exec(
      `CREATE TEMP TABLE strand_tasks AS SELECT id FROM ${hasTable(db, 'main', 'tasks') ? 'main.tasks' : '(SELECT NULL AS id WHERE 0)'}`,
    );
    // 0. A true conflict (T15013): a bare task whose id a different live task
    //    holds, and every row referring to it, is listed for the owner, never
    //    renumbered, and never judged present by the live holder's key.
    if (conflicting.length > 0) {
      db.exec('CREATE TEMP TABLE strand_conflict (id TEXT PRIMARY KEY)');
      const addConflict = db.prepare('INSERT OR IGNORE INTO temp.strand_conflict VALUES (?)');
      for (const id of conflicting) addConflict.run(id);
      if (hasTable(db, 'main', 'tasks')) {
        drop('tasks', 'id', 'id IN (SELECT id FROM temp.strand_conflict)', 'id-conflict');
      }
      for (const ref of refs) {
        if (!hasTable(db, 'main', ref.table)) continue;
        drop(
          ref.table,
          ref.column,
          `${ident(ref.column)} IN (SELECT id FROM temp.strand_conflict)`,
          'id-conflict',
        );
      }
    }
    // 1. Rows the twin already holds by key are not stranded (an undecided
    //    shadowed task, left unrenumbered, is not the live holder). A row an earlier reconcile
    //    copied into the twin (its committed copy receipt, in the store) that
    //    the twin no longer holds was deleted since: copying it again would
    //    resurrect it.
    const receipts = hasTable(db, 'live', EXODUS_RECEIPTS_TABLE);
    for (const bare of present()) {
      const twin = twinOf(bare);
      if (!hasTable(db, 'live', twin)) continue;
      const key = twinKey(db, 'main', bare, 'live', twin);
      if (key === null) continue;
      const keep = bare === 'tasks' ? ' AND s.id NOT IN (SELECT id FROM temp.strand_shadowed)' : '';
      db.exec(
        `DELETE FROM main.${ident(bare)} AS s WHERE EXISTS (SELECT 1 FROM live.${ident(twin)} t WHERE ${key.match})${keep}`,
      );
      if (receipts && hasTable(db, 'main', bare)) {
        drop(
          bare,
          firstKeyColumn(db, bare),
          `${identityImageSql(key.exprs)} IN (SELECT identity_json FROM live.${ident(EXODUS_RECEIPTS_TABLE)} ` +
            `WHERE target_table = '${twin.replace(/'/g, "''")}' AND source_table = '${bare.replace(/'/g, "''")}' ` +
            `AND state = 'committed')${keep}`,
          'carried-then-deleted',
        );
      }
    }

    // 2. A deleted task, or a row referring to one, would be resurrected.
    if (hasTable(db, 'main', 'tasks')) {
      drop('tasks', 'id', 'id IN (SELECT id FROM temp.strand_deleted)', 'deleted-live');
    }
    for (const ref of refs) {
      if (!hasTable(db, 'main', ref.table)) continue;
      drop(
        ref.table,
        ref.column,
        `${ident(ref.column)} IN (SELECT id FROM temp.strand_deleted)`,
        'deleted-live',
      );
    }

    // 2b. Live wins (T15013): a task the live store holds under its id (not a
    //    different task shadowing it), with or without a bare tasks row, owns
    //    its state there, so a bare row of its state the live store lacks was
    //    removed live and is never copied back, nor is any row hanging off it
    //    by a foreign key. Append-only history of it still copies.
    db.exec(
      'CREATE TEMP TABLE strand_owner (id TEXT PRIMARY KEY); ' +
        'INSERT OR IGNORE INTO temp.strand_owner SELECT id FROM live.tasks_tasks ' +
        'WHERE id NOT IN (SELECT id FROM temp.strand_shadowed)',
    );
    for (const bare of present()) {
      if (bare === 'tasks' || BARE_HISTORY_TABLES.has(bare)) continue;
      const owned = liveOwnedWhere(db, bare, 's', twinOf);
      if (owned === null) continue;
      const cols = db.prepare(`PRAGMA main.table_info(${ident(bare)})`).all() as Array<{
        name: string;
      }>;
      const idColumn = cols.some((c) => c.name === 'task_id')
        ? 'task_id'
        : firstKeyColumn(db, bare);
      drop(bare, idColumn, owned, 'older-copy-skipped');
    }

    // 3. A reference to a task neither side holds would dangle. Repeated to a
    //    fixed point (T13334): skipping a task strands every row referring to
    //    it, whatever the order of the reference columns.
    const copiesTasks = hasTable(db, 'main', 'tasks');
    let grew: boolean;
    do {
      grew = false;
      for (const ref of refs) {
        if (!hasTable(db, 'main', ref.table)) continue;
        const c = ident(ref.column);
        const inCopy = copiesTasks ? ` AND ${c} NOT IN (SELECT id FROM main.tasks)` : '';
        const dangling = `${c} IS NOT NULL AND ${c} NOT IN (SELECT id FROM live.tasks_tasks)${inCopy}`;
        const before = skipped.reduce((n, s) => n + s.rows, 0);
        drop(
          ref.table,
          ref.column,
          `${dangling} AND ${c} IN (SELECT id FROM temp.strand_tasks)`,
          'parent-skipped',
        );
        drop(
          ref.table,
          ref.column,
          `${dangling} AND ${c} NOT IN (SELECT id FROM temp.strand_tasks)`,
          'parent-absent',
        );
        if (skipped.reduce((n, s) => n + s.rows, 0) > before) grew = true;
      }
    } while (grew);

    for (const bare of present()) {
      const n = countRows(db, 'main', bare);
      if (n === 0) db.exec(`DROP TABLE main.${ident(bare)}`);
      kept += n;
    }
    db.exec('DETACH DATABASE orig');
    db.exec('DETACH DATABASE acct');
    db.exec('DETACH DATABASE live');
  } finally {
    snap.close();
  }
  const source: LegacyDbDescriptor | null =
    kept > 0 ? { name: BARE_STRANDS_SOURCE_NAME, path, targetScope: 'project' } : null;
  return {
    source,
    skipped,
    // A table holding an unresolved conflict is never accounted (T15013): the
    // sync refusal stands until the owner settles it.
    accounted: accounted.filter(
      (a) => !skipped.some((s) => s.reason === 'id-conflict' && s.sourceTable === a.table),
    ),
    populated: true,
    // Under the strands source name, which the receipt and later runs read.
    remap: {
      sources: source ? [source] : [],
      remaps: remap.remaps.map((r) => ({ ...r, sourceDb: BARE_STRANDS_SOURCE_NAME })),
      undecided: remap.undecided && { ...remap.undecided, sourceDb: BARE_STRANDS_SOURCE_NAME },
      remappedPath: path === materialized ? null : path,
    },
    accountingPath,
  };
}

/**
 * Task references in the copied strands source that the live store cannot
 * resolve after the copy: `table.column -> id` for each (T13334). Empty when
 * every reference a copied row carries names a live task.
 *
 * Only scalar references are judged. A JSON array of task ids (a session's
 * `tasks_completed_json`, `tasks_created_json`) is history: an id in it whose
 * task is gone is valid, as the runtime keeps it (deleting a task leaves it
 * listed) and the sync wire drops it rather than rejecting the row (T12798).
 * A copied session listing a deleted task is therefore copied (T13377).
 *
 * @param liveStorePath - The live project `cleo.db` (read only).
 * @param sourcePath - The strands source the run copied from.
 */
export function danglingStrandReferences(liveStorePath: string, sourcePath: string): string[] {
  const snap = openCleoDbSnapshot(sourcePath, { readOnly: true, applyPragmas: false });
  try {
    const db = snap.db;
    db.exec(`ATTACH DATABASE '${liveStorePath.replace(/'/g, "''")}' AS live`);
    const out: string[] = [];
    try {
      for (const ref of taskReferenceColumns(db, localNameOf(db))) {
        if (ref.jsonArray || !hasTable(db, 'main', ref.table)) continue;
        const c = ident(ref.column);
        const ids = db
          .prepare(
            `SELECT DISTINCT ${c} AS id FROM main.${ident(ref.table)} WHERE ${c} IS NOT NULL AND ${c} NOT IN (SELECT id FROM live.tasks_tasks) ORDER BY 1`,
          )
          .all() as Array<{ id: string }>;
        for (const { id } of ids) out.push(`${ref.table}.${ref.column} -> ${String(id)}`);
      }
    } finally {
      db.exec('DETACH DATABASE live');
    }
    return out;
  } finally {
    snap.close();
  }
}

/** The first primary-key column of a bare-family table (its first column if keyless). */
function firstKeyColumn(db: DatabaseSync, table: string): string {
  const info = db.prepare(`PRAGMA main.table_info(${ident(table)})`).all() as Array<{
    name: string;
    pk: number;
  }>;
  return (info.find((c) => c.pk === 1) ?? info[0])?.name ?? 'rowid';
}

/** Consolidated table name → its name in a bare-family file, by the exodus map. */
function localNameOf(db: DatabaseSync): (consolidated: string) => string | null {
  const byConsolidated = new Map<string, string>();
  const tables = db
    .prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const r = resolveConsolidatedTableName('tasks', name);
    if (r.kind !== 'skip') byConsolidated.set(r.targetName, name);
  }
  return (consolidated) => byConsolidated.get(consolidated) ?? null;
}
