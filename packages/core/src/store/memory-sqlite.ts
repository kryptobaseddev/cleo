/**
 * SQLite store for the project-scope BRAIN domain via drizzle-orm/node-sqlite +
 * node:sqlite (DatabaseSync).
 *
 * ## E6-L2 — thin-facade migration (T11522)
 *
 * `getBrainDb()` is now a thin facade that delegates the database open to
 * {@link openDualScopeDb}('project', cwd) — the canonical dual-scope chokepoint
 * introduced by E3/E4 (T11512/T11517) and already adopted by the tasks domain
 * (E6-L1, T11521). This ensures:
 *
 * - Every brain-domain open flows through the single pragma SSoT (ADR-068/069).
 * - The brain tables now live inside the consolidated project `cleo.db` — NOT a
 *   separate `brain.db` file — co-existing with `tasks_*` / `conduit_*` / etc.
 * - DB Open Guard Gate 3 (`scripts/lint-no-direct-db-open.mjs`) stays green: the
 *   only native open is inside `dual-scope-db.ts`.
 *
 * The legacy `drizzle-brain` migrations are still applied to this handle during
 * the E3→E6 transition (every brain migration is `CREATE TABLE IF NOT EXISTS` /
 * additive `ALTER TABLE`, so re-applying onto the consolidated `cleo.db` is
 * idempotent). This creates the legacy runtime-queried physical tables — most
 * notably `deriver_queue` (unprefixed; the consolidated schema carries the
 * prefixed `brain_deriver_queue`) — alongside the consolidated `brain_*` tables.
 * The exodus migration (T11248) renames them; E6-L7/L8 remove the legacy ones.
 *
 * ## Post-hoc DDL removal (T11522 acceptance criteria)
 *
 * Every `ensureColumns` band-aid (~15) and raw `CREATE TABLE IF NOT EXISTS`
 * (~8) that previously lived in {@link runBrainMigrations} has been removed. All
 * of them were redundant safety-nets fully covered by the `drizzle-brain`
 * migration files (the journal reconciler `probeAndMarkApplied` is robust enough
 * to detect already-applied DDL — see migration-manager.ts, T632). The ONE table
 * with no migration anywhere — `brain_task_observations` (T1615, a runtime-only
 * join cache mapped to `null` by exodus) — was converted to a forward Drizzle
 * migration under `migrations/drizzle-cleo-project/20260601000002_t11522-brain-task-observations`,
 * matching the T9179 precedent (ensureColumns → forward migration).
 *
 * @epic T5149
 * @task T5128
 * @task T11522 - E6-L2: route getBrainDb through openDualScopeDb (SG-DB-SUBSTRATE-V2)
 */

// Type-only import for annotations. The runtime node:sqlite loading is handled
// by openDualScopeDb() / openNativeDatabase() in their respective leaf modules.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
// drizzle's node-sqlite factory loads lazily (./drizzle-node-sqlite.ts):
// drizzle-orm/node-sqlite statically imports node:sqlite, so a top-level value
// import would pull the native binding at module-load. The type import is erased.
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
// E6-L2 (T11522): dual-scope chokepoint — the brain domain now opens the
// consolidated project `cleo.db` through here. openDualScopeDb manages the
// DatabaseSync lifecycle, pragmas, and consolidated migrations. We extract the
// native handle and re-wrap it with the legacy brain-schema drizzle instance so
// existing callers (brainSchema.* queries) compile and run without change.
import { CleoError } from '../errors.js';
import { getLogger } from '../logger.js';
import { tryResolveCleoDir } from '../paths.js';
import { loadNodeSqliteDrizzle } from './drizzle-node-sqlite.js';
import { type ProjectStore, resolveDualScopeDbPath } from './dual-scope-db.js';
import { readMigrationFilesCached } from './migration-files.js';
import {
  createSafetyBackup,
  lineageFullyJournaled,
  migrateWithRetry,
  reconcileBrainMigrationsForConsolidatedDb,
  reconcileJournal,
  tableExists,
} from './migration-manager.js';
// T12038: the brain domain no longer owns a singleton — the path-keyed binding
// registry does. This module contributes only its schema reconciliation.
import {
  bindProjectDomain,
  boundProjectNative,
  type DomainBinding,
  peekProjectDomain,
  releaseDomainBindings,
} from './ports/domain-binding.js';
import { resolveCorePackageMigrationsFolder } from './resolve-migrations-folder.js';
import * as brainSchema from './schema/memory-schema.js';
import { loadSqliteVecExtension } from './sqlite-native.js';
import { collapseTwinTables, twinTablesCurrent } from './twin-collapse.js';
import { assertNoPendingMigrationsForWorktreeBuild } from './worktree-build-guard.js';

/** Schema version for newly created brain databases. Single source of truth. */
export const BRAIN_SCHEMA_VERSION = '1.0.0';

// ── No singleton state (E6-L14 · T12038) ─────────────────────────────────────
// This module used to own `_db` / `_nativeDb` / `_dbPath` / `_initPromise` /
// `_vecLoaded`. All five are gone. Caching, path keying, single-flight, and
// handle liveness belong to the path-keyed binding registry in
// `ports/domain-binding.ts`; `_vecLoaded` is now per-binding state on
// {@link BrainDomainHandle}, so two projects can differ on vec availability
// instead of racing one process-wide boolean.

/**
 * The brain domain's bound value: its Drizzle handle plus the per-database
 * `sqlite-vec` availability flag.
 *
 * @task T12038 (E6-L14)
 */
export interface BrainDomainHandle {
  /** Drizzle instance typed against the legacy brain schema. */
  readonly drizzle: NodeSQLiteDatabase;
  /** Whether the `sqlite-vec` extension loaded for THIS database. */
  readonly vecLoaded: boolean;
}

/**
 * Get the path to the brain-domain SQLite database file.
 *
 * ## E6-L2 (T11522)
 *
 * After the dual-scope migration, `getBrainDb()` opens the consolidated project
 * `cleo.db` via {@link openDualScopeDb} — not the legacy standalone `brain.db`.
 * This function therefore returns the dual-scope `cleo.db` path so that callers
 * checking for the file `getBrainDb()` created (existence / backup / health
 * probes) point at the correct file.
 */
export function getBrainDbPath(cwd?: string): string {
  return resolveDualScopeDbPath('project', cwd);
}

/**
 * Resolve the absolute path to the drizzle-brain migrations folder inside
 * @cleocode/core, using ESM-native module resolution (T1177).
 *
 * Delegates to {@link resolveCorePackageMigrationsFolder} which handles
 * bundled dist/, workspace dev, and global-install layouts uniformly via
 * `import.meta.resolve()` + `createRequire().resolve()` fallback.
 */
export function resolveBrainMigrationsFolder(): string {
  return resolveCorePackageMigrationsFolder('drizzle-brain');
}

// tableExists — delegated to migration-manager.ts (T132)
//
// E6-L2 (T11522): the legacy `runBrainMigrations` helper that ran the
// `drizzle-brain` migration folder (with ~15 ensureColumns + ~8 raw CREATE TABLE
// band-aids). After getBrainDb() routes through openDualScopeDb('project'), the
// brain domain is served from the consolidated `cleo.db`. See
// `establishLegacyBrainSchema` below for why the runtime keeps the LEGACY brain
// table shape during the E3→E6 transition.

/**
 * The set of brain-domain physical tables the T11363 consolidation migration
 * creates in the project `cleo.db`. Each is dropped + recreated in its LEGACY
 * runtime shape by {@link establishLegacyBrainSchema} (see that function for the
 * rationale). `deriver_queue` is included because the legacy `t1145` migration
 * creates it (unprefixed) and we must clear any prior shape first.
 *
 * @internal
 * @task T11522
 */
const CONSOLIDATED_BRAIN_TABLES = [
  'brain_attention',
  'brain_backfill_runs',
  'brain_consolidation_events',
  'brain_decisions',
  'brain_deriver_queue',
  'brain_embeddings',
  'brain_learnings',
  'brain_memory_links',
  'brain_memory_trees',
  'brain_modulators',
  'brain_observations',
  'brain_observations_staging',
  'brain_page_edges',
  'brain_page_nodes',
  'brain_patterns',
  'brain_plasticity_events',
  'brain_promotion_log',
  'brain_retrieval_log',
  'brain_schema_meta',
  'brain_session_narrative',
  'brain_sticky_notes',
  'brain_sticky_tags',
  'brain_transcript_events',
  'brain_usage_log',
  'brain_weight_history',
] as const;

/**
 * Detect whether the brain tables in the open handle carry the CONSOLIDATED
 * (exodus-target) shape rather than the LEGACY runtime shape.
 *
 * The consolidation migration (T11363) types `brain_attention.created_at` as
 * `text` (ISO-8601, with a GLOB CHECK constraint); the legacy runtime schema
 * (`memory-schema.ts`) types it as `integer` (epoch-ms, `unixepoch() * 1000`).
 * The column affinity is therefore a reliable, cheap discriminator.
 *
 * @internal
 * @task T11522
 */
function brainTablesAreConsolidatedShape(nativeDb: DatabaseSync): boolean {
  if (!tableExists(nativeDb, 'brain_attention')) return false;
  const cols = nativeDb.prepare('PRAGMA table_info(brain_attention)').all() as Array<{
    name: string;
    type: string;
  }>;
  const createdAt = cols.find((c) => c.name === 'created_at');
  // Legacy = INTEGER; consolidated target = TEXT. Anything non-INTEGER means we
  // are looking at the consolidated target shape and must rebuild to legacy.
  return createdAt !== undefined && createdAt.type.toUpperCase() !== 'INTEGER';
}

/**
 * Establish the LEGACY brain-domain schema inside the consolidated project
 * `cleo.db`, replacing the consolidated (exodus-target) brain tables.
 *
 * ## Why (T11522 · E6-L2)
 *
 * Routing `getBrainDb()` through {@link openDualScopeDb} runs the T11363
 * consolidation migration, which creates every `brain_*` table in its
 * **exodus-target** shape: ISO-8601 `text` timestamps and enum/format `CHECK`
 * constraints (e.g. `brain_attention.created_at GLOB '[0-9][0-9][0-9][0-9]-…'`,
 * `brain_page_nodes.node_type IN (…)`). The runtime brain writers and the
 * `brainSchema` (`memory-schema.ts`) still use the **legacy** shape — epoch-ms
 * `integer` timestamps and no enum CHECKs — exactly as the tasks domain keeps
 * using the legacy `tasks` table after E6-L1.
 *
 * Unlike tasks (legacy `tasks` ≠ consolidated `tasks_tasks`, so both co-exist),
 * the brain tables were already domain-prefixed, so legacy and consolidated
 * share the SAME physical names — they cannot co-exist. The runtime must win, so
 * on first open we drop the consolidated brain tables and run the legacy
 * `drizzle-brain` migrations to recreate them in the runtime shape. The
 * consolidated-target cutover (epoch→ISO conversion, CHECK constraints) is the
 * exodus's job — see T11248 / exodus-on-open T11553, which migrate the standalone
 * legacy `brain.db` into `cleo.db`.
 *
 * Idempotent: after the first rebuild the tables are already legacy-shaped, so
 * {@link brainTablesAreConsolidatedShape} returns `false` and this is a no-op
 * (the `drizzle-brain` journal is reconciled, nothing is dropped).
 *
 * @internal
 * @task T11522
 */
function establishLegacyBrainSchema(
  nativeDb: DatabaseSync,
  db: NodeSQLiteDatabase,
  dbPath: string,
): void {
  const log = getLogger('brain-schema');
  const migrationsFolder = resolveBrainMigrationsFolder();
  // T16107: before the drop below; the consolidated path has no other check.
  assertNoPendingMigrationsForWorktreeBuild(nativeDb, readMigrationFilesCached(migrationsFolder));

  if (brainTablesAreConsolidatedShape(nativeDb)) {
    // Drop the consolidated (exodus-target) brain tables so the legacy
    // `drizzle-brain` migrations can recreate them in the runtime shape.
    // `brain_embeddings` is a vec0 virtual table once the extension is loaded;
    // DROP TABLE handles both regular and virtual tables when sqlite-vec is
    // present. Disable FKs during the drop so cross-table references do not
    // block the teardown — then RESTORE the prior pragma state (the dual-scope
    // pragma SSoT enables foreign_keys; leaving it OFF would break the
    // idempotent-pragma contract, T10314).
    const fkRow = nativeDb.prepare('PRAGMA foreign_keys').get() as
      | { foreign_keys?: number }
      | undefined;
    const fkWasOn = fkRow?.foreign_keys === 1;
    nativeDb.exec('PRAGMA foreign_keys=OFF');
    try {
      for (const table of CONSOLIDATED_BRAIN_TABLES) {
        try {
          nativeDb.exec(`DROP TABLE IF EXISTS \`${table}\``);
        } catch (err) {
          log.warn(
            { table, err },
            'Failed to drop consolidated brain table during legacy rebuild.',
          );
        }
      }
    } finally {
      // Restore the pragma to its pre-drop state (ON under the dual-scope SSoT).
      nativeDb.exec(`PRAGMA foreign_keys=${fkWasOn ? 'ON' : 'OFF'}`);
    }
    log.debug(
      { count: CONSOLIDATED_BRAIN_TABLES.length },
      'Dropped consolidated (exodus-target) brain tables — rebuilding in legacy runtime shape.',
    );
  }

  // T11647 — CONSOLIDATED `cleo.db` path. The consolidated `drizzle-cleo-project`
  // / `drizzle-cleo-global` migration already created every DOMAIN-PREFIXED
  // `brain_*` table in the LEGACY RUNTIME shape (the exodus target was aligned to
  // the runtime shape — see `cleo-shared/brain.ts`), so `brain_decisions` exists
  // and `brainTablesAreConsolidatedShape` is false (no DROP fired above). The
  // standalone `drizzle-brain` migrations must NOT be re-run wholesale: their
  // non-`IF NOT EXISTS` `CREATE TABLE`s / table-rebuilds for already-present
  // prefixed tables (e.g. `brain_observations_staging`) and their ALTER-ADD-COLUMN
  // for already-present columns would collide.
  if (tableExists(nativeDb, 'brain_decisions') && !brainTablesAreConsolidatedShape(nativeDb)) {
    // Additive reconcile-and-apply: for each not-yet-journaled `drizzle-brain`
    // migration, mark-applied-without-running when its net effect is already
    // present (the prefixed `brain_*` tables + their final columns the
    // consolidated migration created), else exec it directly (the UNPREFIXED
    // runtime tables `deriver_queue`/`sticky_tags`/`session_narrative`/
    // `brain_task_observations` the consolidated migration omits but the runtime
    // queries). This NEVER deletes a journal row and never engages drizzle's
    // shared-handle transaction, so it cannot corrupt the tasks-domain journal
    // entries that share this consolidated `cleo.db`'s `__drizzle_migrations` —
    // see reconcileBrainMigrationsForConsolidatedDb for the full rationale. The
    // exodus-migrated rows in the prefixed tables survive untouched (the
    // data-loss fix).
    const { marked, applied } = reconcileBrainMigrationsForConsolidatedDb(
      nativeDb,
      migrationsFolder,
    );
    log.debug(
      { marked, applied },
      'brain consolidated cleo.db reconcile (T11647) — marked already-present migrations applied + executed the missing unprefixed-table migrations directly.',
    );
    return;
  }

  // LEGACY standalone `brain.db` (or brand-new DB) path: no prefixed brain tables
  // pre-created, so run the full `drizzle-brain` migrate via the generic
  // reconcile (its Scenario-2 orphan-delete is safe here — a standalone brain.db
  // journal contains only brain hashes).
  // `dbPath` is passed explicitly (T12038) — it used to be read from the
  // module-global `_dbPath`, which was still `null` on the first open because
  // it was assigned AFTER this reconcile ran, so the safety backup never fired
  // on the very path that needed it.
  if (tableExists(nativeDb, 'brain_decisions')) {
    createSafetyBackup(dbPath);
  }
  reconcileJournal(nativeDb, migrationsFolder, 'brain_decisions', 'brain');
  migrateWithRetry(db, migrationsFolder, nativeDb, 'brain_decisions', 'brain');
  // The `drizzle-brain` set now includes `brain_task_observations` (T1615) via
  // the forward migration `20260601000001_t11522-brain-task-observations`, so the
  // previous post-hoc `CREATE TABLE IF NOT EXISTS` band-aid for it is no longer
  // needed here (T11522 AC: post-hoc DDL → forward Drizzle migration).
}

/**
 * Create the vec0 virtual table for brain embeddings.
 * Called after migrations complete and sqlite-vec extension is loaded.
 *
 * The vec0 table is not managed by Drizzle (virtual tables are not
 * supported by drizzle-orm's SQLite schema). Created via raw SQL.
 *
 * T13740: every vector carries the `model` that produced it. vec0 cannot add a
 * column, so a table from before the tag is dropped and recreated: its vectors
 * name no model, would never be compared, and are local derived data that the
 * backfill rebuilds from the memory text.
 *
 * A store whose table is already tagged takes no lock: the bind of every
 * brain read stays lock-free.
 *
 * @param nativeDb - Brain handle with sqlite-vec loaded.
 * @internal Exported for tests.
 * @task T5157
 * @task T13740
 */
export function initializeBrainVec(nativeDb: DatabaseSync): void {
  const shape = (): 'tagged' | 'untagged' | 'missing' => brainEmbeddingsShape(nativeDb);
  // Fast path, no lock: every bind of a current store ends here, so reads
  // never queue for the write lock.
  if (shape() === 'tagged') return;
  // Re-check, drop and create under one write lock, so two processes opening
  // an old store at once cannot both see the old shape and race the rebuild.
  const own = !nativeDb.isTransaction;
  if (own) nativeDb.prepare('BEGIN IMMEDIATE').run();
  try {
    const current = shape();
    if (current === 'untagged') {
      nativeDb.prepare('DROP TABLE IF EXISTS main.brain_embeddings').run();
    }
    nativeDb
      .prepare(
        'CREATE VIRTUAL TABLE IF NOT EXISTS brain_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[384], model TEXT)',
      )
      .run();
    if (own) nativeDb.prepare('COMMIT').run();
  } catch (err) {
    if (own && nativeDb.isTransaction) nativeDb.prepare('ROLLBACK').run();
    throw err;
  }
}

/** The embeddings table's shape: model-tagged (T13740), untagged, or missing. */
function brainEmbeddingsShape(nativeDb: DatabaseSync): 'tagged' | 'untagged' | 'missing' {
  const columns = nativeDb.prepare('PRAGMA main.table_info(brain_embeddings)').all();
  if (columns.length === 0) return 'missing';
  return columns.some((c) => c.name === 'model') ? 'tagged' : 'untagged';
}

/**
 * Check whether the `sqlite-vec` extension is loaded for a project's brain
 * database.
 *
 * ## E6-L14 (T12038) — now per-database
 *
 * This used to read a single process-wide boolean, so a project whose vec
 * extension failed to load could report `true` because a DIFFERENT project
 * had loaded it. The flag is now per-binding.
 *
 * Returns `false` when the brain domain is not bound for `cwd` yet — callers
 * must `await getBrainDb(cwd)` / {@link bindBrainDomain} first.
 *
 * @param cwd - Project working directory. Defaults to the ambient project.
 */
export function isBrainVecLoaded(cwd?: string): boolean {
  return peekProjectDomain<BrainDomainHandle>('brain', cwd)?.db.vecLoaded ?? false;
}

/**
 * Initialize the default embedding provider when brain.embedding.enabled is true.
 *
 * Called asynchronously after getBrainDb() completes its synchronous setup.
 * Uses dynamic import to avoid circular dependencies and keep the heavy
 * @huggingface/transformers bundle out of the critical startup path.
 *
 * Best-effort: errors are swallowed by the caller so DB access is never blocked.
 *
 * @task T539
 */
async function initEmbeddingProvider(cwd?: string): Promise<void> {
  try {
    const { loadConfig } = await import('../config.js');
    const config = await loadConfig(cwd);
    if (config.brain?.embedding?.enabled) {
      const { initDefaultProvider } = await import('../memory/brain-embedding.js');
      await initDefaultProvider();
    }
  } catch {
    // Config load or provider init failed — non-fatal, embedding stays unavailable
  }
}

/**
 * Bring the brain tables of a project `cleo.db` handle to this build's schema
 * and return the legacy brain-schema drizzle instance over it.
 *
 * The brain lineage (`drizzle-brain`) is applied lazily, when the brain domain
 * binds, not by the dual-scope open. The sync apply and genesis paths call
 * this too (T13719), so a store that never opened brain neither refuses
 * brain ops for columns this build knows nor snapshots stale brain tables.
 * Idempotent: on a current store it only reconciles the journal.
 *
 * @param nativeDb - The consolidated project `cleo.db` handle.
 * @param dbPath - Its file (safety backups and twin collapse).
 * @returns The brain-schema drizzle instance over `nativeDb`.
 *
 * @task T11522
 * @task T13719
 */
export function establishBrainSchema(nativeDb: DatabaseSync, dbPath: string): NodeSQLiteDatabase {
  // Wrap the native handle with the legacy brain-schema drizzle instance so
  // existing callers (brainSchema.* queries) continue to work unchanged.
  const drizzle = loadNodeSqliteDrizzle()({ client: nativeDb });

  // Reconcile the LEGACY brain-domain schema inside the consolidated cleo.db.
  // Since T11647 the consolidated `cleo.db` migration already creates every
  // `brain_*` table in the LEGACY RUNTIME shape, so this marks the
  // `drizzle-brain` lineage applied and executes only what is missing. The
  // legacy standalone-`brain.db` path still runs the full `drizzle-brain`
  // migrate; the pre-T11647 DROP+recreate path is a defensive fallback.
  // (T11522 · T11647)
  establishLegacyBrainSchema(nativeDb, drizzle, dbPath);

  // T12535: bring the prefixed twins (brain_sticky_tags among them) up to
  // date with their bare tables before the accessor reads them. A no-op when
  // the tasks bind already did it in this open.
  collapseTwinTables(nativeDb, dbPath, { onFailure: 'degrade' });

  // Seed schema version for new databases (no-op if already set). Read first
  // (T14210): an INSERT OR IGNORE takes the write lock even when it inserts nothing.
  if (!brainSchemaVersionSeeded(nativeDb))
    nativeDb
      .prepare(
        `INSERT OR IGNORE INTO brain_schema_meta (key, value) VALUES ('schemaVersion', '${BRAIN_SCHEMA_VERSION}')`,
      )
      .run();
  return drizzle;
}

/** Whether `brain_schema_meta` holds a key. */
function brainMetaHas(nativeDb: DatabaseSync, key: string): boolean {
  return (
    tableExists(nativeDb, 'brain_schema_meta') &&
    nativeDb.prepare('SELECT 1 AS found FROM main.brain_schema_meta WHERE key = ?').get(key) !==
      undefined
  );
}

/** Whether `brain_schema_meta` already holds its `schemaVersion` seed. */
function brainSchemaVersionSeeded(nativeDb: DatabaseSync): boolean {
  return brainMetaHas(nativeDb, 'schemaVersion');
}

/** `brain_schema_meta` key set once the stored memory links have their graph edges (T16478). */
export const MEMORY_LINK_EDGES_KEY = 'memory_link_edges';

/**
 * Whether this store's memory links were given their graph edges (T16478).
 *
 * @param nativeDb - The project `cleo.db` connection.
 * @returns True once the one-time fill has committed.
 * @example
 * ```ts
 * memoryLinkEdgesFilled(db); // false on a store last opened by an older release
 * ```
 */
export function memoryLinkEdgesFilled(nativeDb: DatabaseSync): boolean {
  return brainMetaHas(nativeDb, MEMORY_LINK_EDGES_KEY);
}

/** Run the one-time memory link fill. A failure is logged and the next open retries it. */
async function fillStoredMemoryLinks(nativeDb: DatabaseSync): Promise<void> {
  try {
    // Lazy: needed once per store, and memory-accessor imports this module.
    const { fillMemoryLinkEdges } = await import('./memory-accessor.js');
    fillMemoryLinkEdges(nativeDb);
  } catch (err) {
    getLogger('brain-schema').warn({ err }, 'Stored memory links could not be added to the graph');
  }
}

/**
 * Whether the brain bind's establish would write nothing on this store
 * (T14210), decided by reads from the same sources it uses: the consolidated
 * `cleo.db` path of {@link establishLegacyBrainSchema} (legacy-shaped brain
 * tables, every `drizzle-brain` migration journaled), the twin-collapse state
 * ({@link twinTablesCurrent}), the schema-version seed, the memory link fill, and, when sqlite-vec
 * loads on this connection, the model-tagged embeddings table
 * {@link initializeBrainVec} keeps. A standalone `brain.db` or a store needing
 * its legacy rebuild answers false, as does any doubt: the bind then takes the
 * leased path unchanged. Read-only; never throws.
 *
 * @param nativeDb - The project `cleo.db` connection.
 * @returns True when the brain schema needs no work.
 * @task T14210
 */
export function brainSchemaAtHead(nativeDb: DatabaseSync): boolean {
  try {
    return (
      tableExists(nativeDb, 'brain_decisions') &&
      !brainTablesAreConsolidatedShape(nativeDb) &&
      lineageFullyJournaled(nativeDb, resolveBrainMigrationsFolder()) &&
      twinTablesCurrent(nativeDb) &&
      brainSchemaVersionSeeded(nativeDb) &&
      memoryLinkEdgesFilled(nativeDb) &&
      // The same load establish runs; loading sqlite-vec again is a no-op.
      (!loadSqliteVecExtension(nativeDb) || brainEmbeddingsShape(nativeDb) === 'tagged')
    );
  } catch {
    return false;
  }
}

/**
 * Initialize the project-scope BRAIN domain SQLite database (lazy, singleton).
 *
 * ## E6-L2 façade (T11522)
 *
 * Delegates the physical DB open to {@link openDualScopeDb}('project', cwd) —
 * the canonical dual-scope chokepoint. The returned `NodeSQLiteDatabase` wraps
 * the same `DatabaseSync` handle as the consolidated project `cleo.db` but is
 * typed against the legacy brain schema (`brainSchema`, physical tables
 * `brain_decisions`, …) so all existing brain callers compile and run without
 * change. The legacy `drizzle-brain` migrations are still applied to this handle
 * during the E3→E6 transition (additive / `IF NOT EXISTS` — idempotent on the
 * consolidated DB) so the runtime-queried legacy physical tables (notably
 * `deriver_queue`) co-exist with the consolidated `brain_*` tables.
 *
 * Brain-specific malformation auto-recovery (T10303 / Saga T10281) previously
 * ran here against the standalone `brain.db` file. That file no longer backs the
 * brain domain after this leaf — the brain tables live inside `cleo.db`, whose
 * malformation recovery is a dual-scope-level concern (the brain-only
 * quarantine/snapshot-restore pipeline would corrupt the co-resident `tasks_*` /
 * `conduit_*` domains). The recovery primitive itself (`recoverMalformedBrainDb`)
 * is retained for `doctor` use; only its wiring into this chokepoint is removed.
 *
 * Uses a promise guard so concurrent callers wait for the same initialization to
 * complete (migrations are async).
 */
export async function getBrainDb(cwd?: string): Promise<NodeSQLiteDatabase> {
  return (await bindBrainDomain(cwd)).db.drizzle;
}

/**
 * Bind the legacy brain schema to the {@link ProjectStore} for `cwd` and
 * return the full binding (store + native handle + {@link BrainDomainHandle}).
 *
 * ## E6-L14 cutover (T12038)
 *
 * The ProjectStore-bound typed port that replaces this module's singleton
 * quintet (`_db` / `_nativeDb` / `_dbPath` / `_initPromise` / `_vecLoaded`).
 *
 * The brain domain shares ONE `DatabaseSync` with the tasks domain (both are
 * tables inside the same consolidated `cleo.db`). Under the old design that
 * sharing was implicit and fragile: the tasks side could close the connection
 * while the brain singleton still referenced it, and `observeBrain`'s
 * cross-domain write-guard swallowed the resulting `database is not open` as
 * "session absent" — silently nulling `sourceSessionId` (T12019/T12020).
 * Binding both domains to the SAME store instance makes the sharing explicit:
 * an eviction invalidates both bindings at once, by identity.
 *
 * Prefer this over {@link getBrainDb} when you also need the native handle,
 * the per-database vec flag, or an explicit store for a cross-domain
 * transaction with the tasks domain.
 *
 * @param cwd - Project working directory.
 * @returns The live brain-domain binding.
 *
 * @task T12038 (E6-L14)
 */
export async function bindBrainDomain(
  cwd?: string,
): Promise<DomainBinding<BrainDomainHandle, ProjectStore>> {
  // T1906: guard against prod-DB writes in test mode.
  const { assertTestEnv } = await import('./data-accessor.js');
  assertTestEnv(getBrainDbPath(cwd));

  return bindProjectDomain(
    'brain',
    cwd,
    (nativeDb, store) => {
      // Load the sqlite-vec extension for vector similarity search (T5157). The
      // dual-scope handle is opened with `allowExtension: true`, so loading is
      // permitted, except on a SQLite built without extension loading, where the
      // handle is plain (T15378). Non-fatal if unavailable — vec0 tables simply
      // won't be created.
      const vecLoaded = loadSqliteVecExtension(nativeDb);

      const drizzle = establishBrainSchema(nativeDb, store.dbPath);

      // Create the vec0 virtual table for embeddings if the extension is loaded
      // (T5157). Must run after migrations so the schema is consistent.
      if (vecLoaded) {
        initializeBrainVec(nativeDb);
      }

      // Wire the default embedding provider when vec is loaded and embedding is
      // enabled. Best-effort, async, never blocks DB access. (T539)
      if (vecLoaded) {
        setImmediate(() => {
          initEmbeddingProvider(cwd).catch(() => {
            // Non-fatal — embedding will be unavailable until next startup.
          });
        });
      }

      const handle = { drizzle, vecLoaded };
      return memoryLinkEdgesFilled(nativeDb)
        ? handle
        : fillStoredMemoryLinks(nativeDb).then(() => handle);
    },
    brainSchemaAtHead,
  );
}

/**
 * Close the brain-domain database connection and release resources.
 *
 * ## E6-L2 (T11522)
 *
 * The brain domain now SHARES the consolidated project `cleo.db` handle with the
 * tasks domain (both open it via {@link openDualScopeDb}, same cache key). This
 * function therefore must NOT close the underlying `DatabaseSync` nor evict the
 * dual-scope cache — doing so would break in-flight tasks-domain queries with
 * "database is not open". It only drops the brain-domain singleton references;
 * the shared handle's lifecycle is owned by `openDualScopeDb` and torn down by a
 * coordinated reset (`closeAllDatabases` → `closeDb` → `_resetDualScopeDbCache`).
 */
export function closeBrainDb(): void {
  // Drop only the brain-domain binding. Do NOT close the connection — it is
  // the shared dual-scope handle, possibly still in use by the tasks domain.
  releaseDomainBindings({ scope: 'project', domain: 'brain' });
}

/**
 * Reset brain-domain singleton state without saving.
 * Used during tests or when the database file is recreated.
 * Safe to call multiple times.
 *
 * ## E6-L2 (T11522)
 *
 * Drops only the brain-domain singleton references — does NOT close the shared
 * dual-scope `cleo.db` handle nor evict the dual-scope cache (that handle is
 * shared with the tasks domain). Mirrors {@link closeBrainDb}.
 */
export function resetBrainDbState(): void {
  releaseDomainBindings({ scope: 'project', domain: 'brain' });
}

/**
 * Get the underlying node:sqlite DatabaseSync instance for brain.db.
 * Useful for direct PRAGMA calls or raw SQL operations.
 * Returns null if the database hasn't been initialized.
 */
export function getBrainNativeDb(cwd?: string): DatabaseSync | null {
  return boundProjectNative('brain', cwd);
}

/**
 * Fail `E_BRAIN_STORE_MISSING` when the named project has no store, without
 * opening or creating one.
 *
 * Opening a store that does not exist creates an empty one, after which every
 * step reports "nothing to do". Multi-step background entries (brain
 * maintenance, consolidation, the dream trigger, the sentient tick) call this
 * once before their first step, so a missing store fails before any step can
 * create it.
 *
 * A project with no `cleo.db` passes only when opening it would migrate its
 * legacy store files (`tasks.db`, `brain.db`, `conduit.db`): exodus-on-open's
 * own gate (`assessLegacyMigrationGate`) says `pending`. Legacy files that hold
 * no copyable rows, or a completion marker that seals the scope, would leave
 * the open an empty store, so those are refused like no store at all; a marker
 * beside legacy files that still hold rows names the reconcile remedy.
 *
 * @param projectRoot - Absolute path of the project whose store is probed.
 * @throws {CleoError} `E_BRAIN_STORE_MISSING` (exit 4) naming the project and
 *   the store path when opening it would not find or migrate a store, or when
 *   `projectRoot` resolves to no CLEO project at all.
 *
 * @task T14748
 */
export async function assertProjectBrainStore(projectRoot: string): Promise<void> {
  // A root that resolves to no project at all has no store either: name the
  // root it was given instead of failing project resolution's generic error.
  if (tryResolveCleoDir(projectRoot) === null) {
    // @sync-invariant none:local-only no store handle, so nothing is read or written
    throw brainStoreMissing(projectRoot, join(projectRoot, '.cleo', 'cleo.db'));
  }
  const dbPath = getBrainDbPath(projectRoot);
  if (existsSync(dbPath)) return;
  // A legacy-only project the open would migrate has a store; refusing it, or
  // creating an empty cleo.db beside it, would strand its data.
  const { assessLegacyMigrationGate } = await import('./exodus/on-open.js');
  const gate = await assessLegacyMigrationGate('project', projectRoot, dbPath);
  if (gate.kind === 'pending') return;
  const stranded = gate.kind === 'sealed' ? gate.stranded : [];
  // @sync-invariant none:local-only no store handle, so nothing is read or written
  throw brainStoreMissing(projectRoot, dbPath, stranded);
}

/**
 * Open the brain store of the named project and return its native handle, or
 * fail naming the project.
 *
 * For background callers that act on a project they were handed (the sentient
 * tick, brain maintenance, the dream cycle, usage tracking). The ambient
 * lookup is null, or another project's store, when more than one project is
 * open (the daemon), and opening a store that does not exist creates an empty
 * one, so either way the caller would report "nothing to do". This refuses
 * instead (see {@link assertProjectBrainStore}), and the caller records the
 * failure against the project.
 *
 * @param projectRoot - Absolute path of the project whose store is opened.
 * @returns The live native handle of that project's brain store.
 * @throws {CleoError} `E_BRAIN_STORE_MISSING` (exit 4) when the project has no
 *   store, or its store could not be bound.
 *
 * @task T14748
 */
export async function openProjectBrainNativeDb(projectRoot: string): Promise<DatabaseSync> {
  await assertProjectBrainStore(projectRoot);
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (nativeDb) return nativeDb;
  // @sync-invariant none:local-only no store handle, so nothing is read or written
  throw brainStoreMissing(projectRoot, getBrainDbPath(projectRoot));
}

/**
 * Build the `E_BRAIN_STORE_MISSING` refusal for {@link assertProjectBrainStore}.
 * `stranded` names legacy sources that hold rows behind a completion marker:
 * their remedy is the reconcile, never a restore or an empty store.
 */
function brainStoreMissing(
  projectRoot: string,
  dbPath: string,
  stranded: readonly string[] = [],
): CleoError {
  // @sync-invariant none:local-only no store handle, so nothing is read or written
  // The message leads with the code: background callers record only it.
  return new CleoError(
    ExitCode.NOT_FOUND,
    stranded.length > 0
      ? `E_BRAIN_STORE_MISSING: no brain store for project ${projectRoot} (${dbPath}); its exodus completion marker is set while legacy ${stranded.join(', ')} still hold rows`
      : `E_BRAIN_STORE_MISSING: no brain store for project ${projectRoot} (${dbPath})`,
    {
      codeName: 'E_BRAIN_STORE_MISSING',
      fix:
        stranded.length > 0
          ? `In ${projectRoot}: cleo doctor superseded-store --reconcile --dry-run, then --reconcile, to copy the legacy rows in`
          : `In ${projectRoot}: restore its store with cleo restore backup --id <id> ` +
            '(ids from cleo backup list), or create an empty one with cleo init. If the ' +
            'project moved or was removed, unregister it: cleo nexus projects clean --orphans --dry-run',
    },
  );
}

export type { NodeSQLiteDatabase };
/**
 * Re-export brain schema for external use.
 */
export { brainSchema };
