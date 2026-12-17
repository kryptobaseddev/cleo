/**
 * Nexus analyze orchestrator — business logic extracted from `cleo nexus analyze`.
 *
 * Stages a replacement code graph and publishes it atomically,
 * refreshes the nexus-bridge, updates the multi-project registry, and sweeps
 * the git log for task–symbol links. Post-publication hooks are best-effort.
 *
 * @module nexus/analyze-orchestrator
 * @epic T9833
 * @task T10062
 */

import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  GraphIndexAssessment,
  GraphIndexFileReport,
  GraphIndexRunSummary,
  GraphParseCacheEntry,
  GraphParseCacheUpdate,
  GraphPublicationRows,
  ParserExecutionLimits,
} from '@cleocode/contracts';
import type { GraphSourceRootAssessment } from '@cleocode/contracts/graph';
import type { ScannedFile } from '@cleocode/nexus/pipeline';
import { resolveProjectByCwd } from '@cleocode/paths';
import { sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { z } from 'zod';
import { resolveCleoDir, worktreeScope } from '../paths.js';
import { getProjectInfo } from '../project-info.js';
import { createParserExecutionPort } from '../resources/spawn-wrapper.js';
import { nexusNodes, nexusRelations } from '../store/schema/cleo-project/nexus-graph.js';
import {
  assessmentSummary,
  storedAssessmentHasAbsoluteRoots,
  writeAssessment,
} from './assessment-store.js';
import {
  buildFileManifest,
  clearFileManifest,
  type GraphFileManifest,
  readRunCost,
  writeFileManifest,
  writeRunCost,
} from './graph-manifest.js';
import { generateProjectHash } from './hash.js';
import { readKnowledgeIndexAssessment } from './knowledge.js';
import { resolveSourceRoots } from './source-roots.js';
import {
  canonicalProjectRoot,
  DROP_MISSING_REPOSITORIES_FLAG,
  describeGraphOwnershipMismatch,
  type GraphOwnershipMismatch,
  nexusRebindCommand,
  portableSourceRoots,
  shellQuoteArg,
} from './stored-roots.js';

/**
 * Compare ownership and observed revisions without treating observation time as a change.
 *
 * Paths are compared project-relative (T12474): moving the project changes no
 * ownership, so it must not change the fingerprint.
 */
function rootFingerprint(roots: GraphSourceRootAssessment): string {
  const portable = portableSourceRoots(roots);
  return JSON.stringify({
    projectId: portable.projectId,
    projectRoot: portable.projectRoot,
    sourceRoot: portable.sourceRoot,
    roots: portable.roots.map((root) => ({
      requestedPath: root.requestedPath,
      canonicalPath: root.canonicalPath,
      graphPrefix: root.graphPrefix,
      explicitlyIncluded: root.explicitlyIncluded,
      revision: root.revision,
      status: root.status,
      diagnostics: root.diagnostics,
    })),
  });
}

/**
 * Compare source OWNERSHIP only — never the observed revision.
 *
 * Reusing a file's extraction depends on its bytes (content hash), not on which
 * commit produced them, so a new commit must not by itself force a full
 * rebuild (T12315). The revision is still recorded as provenance and still
 * guards against concurrent change via {@link rootFingerprint}.
 *
 * No absolute root enters the fingerprint (T12474): every path is taken
 * relative to the project root, so relocating the project keeps its graph
 * incrementally reusable.
 */
function ownershipFingerprint(roots: GraphSourceRootAssessment): string {
  const portable = portableSourceRoots(roots);
  return JSON.stringify({
    projectId: portable.projectId,
    projectRoot: portable.projectRoot,
    sourceRoot: portable.sourceRoot,
    roots: portable.roots.map((root) => ({
      requestedPath: root.requestedPath,
      canonicalPath: root.canonicalPath,
      graphPrefix: root.graphPrefix,
      explicitlyIncluded: root.explicitlyIncluded,
      status: root.status,
    })),
  });
}

/** Read the parse cache committed with the current generation (T12315). */
export function readNexusParseCache(db: NodeSQLiteDatabase): GraphParseCacheEntry[] {
  return db
    .values(
      sql`SELECT path, content_hash, fingerprint, generation, payload FROM main._nexus_parse_cache`,
    )
    .map((row) => {
      const [path, contentHash, fingerprint, generation, payload] = row;
      if (
        typeof path !== 'string' ||
        typeof contentHash !== 'string' ||
        typeof fingerprint !== 'string' ||
        typeof generation !== 'string' ||
        !(payload instanceof Uint8Array)
      )
        throw new Error('Invalid nexus parse cache row');
      return { path, contentHash, fingerprint, generation, payload };
    });
}

/** Upsert one parse-cache entry (inside the caller's transaction). */
function upsertParseCacheEntry(tx: NodeSQLiteDatabase, entry: GraphParseCacheEntry): void {
  tx.run(sql`INSERT INTO main._nexus_parse_cache (path, content_hash, fingerprint, generation, payload)
    VALUES (${entry.path}, ${entry.contentHash}, ${entry.fingerprint}, ${entry.generation}, ${entry.payload})
    ON CONFLICT(path) DO UPDATE SET content_hash = excluded.content_hash,
      fingerprint = excluded.fingerprint, generation = excluded.generation, payload = excluded.payload`);
}

/**
 * Persist a batch of parsed extractions outside the graph publication
 * (T14009), so an aborted or killed analysis keeps its parse work. Entries are
 * exact by path, content hash and extractor fingerprint; the next run reuses
 * them, and the publication keeps only its own generation's files.
 *
 * @param db - Project graph database.
 * @param entries - Extractions parsed since the last checkpoint.
 */
export function checkpointNexusParseCache(
  db: NodeSQLiteDatabase,
  entries: readonly GraphParseCacheEntry[],
): void {
  if (entries.length === 0) return;
  db.transaction((tx) => {
    for (const entry of entries) upsertParseCacheEntry(tx, entry);
  });
}

/** Apply a parse-cache mutation inside the caller's publication transaction. */
function applyParseCacheUpdate(tx: NodeSQLiteDatabase, update: GraphParseCacheUpdate): void {
  if (update.reset) tx.run(sql`DELETE FROM main._nexus_parse_cache`);
  if (update.retainPaths)
    tx.run(
      sql`DELETE FROM main._nexus_parse_cache WHERE path NOT IN (SELECT value FROM json_each(${JSON.stringify(update.retainPaths)}))`,
    );
  for (let offset = 0; offset < update.deletePaths.length; offset += 500) {
    const batch = update.deletePaths.slice(offset, offset + 500);
    tx.run(
      sql`DELETE FROM main._nexus_parse_cache WHERE path IN (${sql.join(
        batch.map((path) => sql`${path}`),
        sql`, `,
      )})`,
    );
  }
  for (const entry of update.upserts) {
    if (entry.fingerprint !== update.fingerprint)
      throw new Error(`Parse cache entry ${entry.path} carries a foreign extractor fingerprint`);
    upsertParseCacheEntry(tx, entry);
  }
}

/** Fail closed when a required root observation did not finish successfully. */
function requireObservedRoots(roots: GraphSourceRootAssessment): void {
  const failed = roots.roots.filter(
    (root) => root.status !== 'available' && root.status !== 'unversioned',
  );
  if (failed.length)
    throw new Error(
      `Source-root observation incomplete; previous graph retained: ${failed.map((root) => `${root.requestedPath}: ${root.diagnostics.join('; ')}`).join(' | ')}`,
    );
}

/** Verified analysis identity, and the root a moved graph is being re-bound from. */
interface AnalysisIdentity {
  /** Verified project id the analysis publishes under. */
  projectId: string;
  /** Recorded root of a same-id graph being re-bound to the live root, else null. */
  reboundFrom: string | null;
}

/**
 * Verify persisted parent identity without promoting a legacy path hash into authority.
 *
 * A stored graph whose recorded root differs from the live root is refused —
 * previous graph retained — unless `allowRebind` (a `--full` run) is set AND
 * the stored project id equals the live `projectId` read from project-info (a
 * path-derived projectHash never qualifies). That is a
 * moved project: the full rebuild re-binds the graph to the live root (T12659).
 * Every refusal names the recorded vs live root and id and the exact remedy.
 */
async function readAnalysisIdentity(
  projectRoot: string,
  previousRoots: GraphSourceRootAssessment | undefined,
  projectIdOverride: string | undefined,
  allowRebind: boolean,
): Promise<AnalysisIdentity> {
  const canonicalParent = await realpath(projectRoot);
  let projectId: string | undefined;
  let verified = false;
  try {
    const info = await getProjectInfo(projectRoot);
    projectId = info.projectId || info.projectHash;
    // Only a real projectId can authorize a re-bind: a projectHash is derived
    // from the path, so after a move it would describe the NEW root.
    verified = Boolean(info.projectId);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    projectId = previousRoots?.projectId;
  }
  let reboundFrom: string | null = null;
  if (previousRoots) {
    const rootMismatch = previousRoots.projectRoot !== canonicalParent;
    const idMismatch = projectId !== undefined && previousRoots.projectId !== projectId;
    if (rootMismatch || idMismatch) {
      const mismatch: GraphOwnershipMismatch = {
        recordedRoot: previousRoots.projectRoot,
        recordedProjectId: previousRoots.projectId,
        liveRoot: canonicalParent,
        liveProjectId: verified ? projectId : undefined,
      };
      if (rootMismatch && !idMismatch && verified && allowRebind) {
        reboundFrom = previousRoots.projectRoot;
      } else {
        throw new Error(
          `${
            rootMismatch
              ? 'Stored graph ownership differs from the current project root'
              : 'Stored graph identity differs from the current project identity'
          }; previous graph retained: ${describeGraphOwnershipMismatch(mismatch)}`,
        );
      }
    }
  }
  if (!projectId)
    throw new Error(
      'Stable project identity is unavailable; initialize this project or restore its verified project identity.',
    );
  if (projectIdOverride !== undefined && projectIdOverride !== projectId)
    throw new Error('Explicit analysis identity differs from the verified project identity.');
  return { projectId, reboundFrom };
}

/** Receipt of a graph re-bound from a moved project's recorded root to its live root (T12659). */
export interface NexusGraphRebind {
  /** Project root the previous graph was recorded under. */
  oldRoot: string;
  /** Live project root the rebuilt graph is bound to. */
  newRoot: string;
  /** Project id, identical before and after. */
  projectId: string;
  /** Graph generation published by the re-binding rebuild. */
  generation: string | null;
  /** Included repositories dropped because they were missing (only with `dropMissingRepositories`). */
  droppedRepositories: string[];
}

/** Included repositories an analysis dropped because they were missing on disk (T12659). */
export interface NexusDroppedRepositories {
  /** Relative paths dropped from the index scope. */
  paths: string[];
  /** Command that re-includes every dropped path once it exists again. */
  restoreCommand: string;
}

/**
 * Preserve explicitly selected nested repository scope on routine reindexing.
 *
 * Reads the decoded previous assessment rather than raw `_nexus_meta` JSON,
 * because the stored source root is project-relative since T12474.
 */
function includedRepositoryScope(
  previous: GraphIndexAssessment | null,
  repoPath: string,
): string[] {
  if (!previous || previous.sourceRoot !== repoPath) return [];
  return [...(previous.includedRepositories ?? [])];
}

/** Read the extractor fingerprint recorded with the committed generation (T12315). */
function publishedExtractorFingerprint(db: NodeSQLiteDatabase): string | null {
  const value = db.values(
    sql`SELECT value FROM main._nexus_meta WHERE key = 'graph_extractor_fingerprint'`,
  )[0]?.[0];
  return typeof value === 'string' ? value : null;
}

/** Read the last committed graph generation without opening a write transaction. */
function graphGeneration(db: NodeSQLiteDatabase): string | null {
  const value = db.values(
    sql`SELECT value FROM main._nexus_meta WHERE key = 'graph_generation'`,
  )[0]?.[0];
  return typeof value === 'string' ? value : null;
}

/**
 * Page-cache ceiling for a graph write transaction, in KiB (T12348).
 *
 * A one-shot CLI open gets an 8 MB cache (T11829). A publication dirties every
 * row, index and FTS page of the graph — ~290 MB on this repository — so with
 * 8 MB SQLite spills pages to the WAL mid-transaction and reads them back,
 * repeatedly: replacing the rows cost 340k read and 328k write syscalls at
 * 8 MB, 124k/223k at 256 MB, and 40k/146k (the floor: each page written once)
 * at 512 MB. On a FUSE mount every syscall costs ~0.5–1.5 ms. This is a
 * ceiling, not an allocation: SQLite grows the cache only as pages are
 * touched, and the previous size is restored when the transaction ends.
 */
const GRAPH_WRITE_CACHE_KIB = 524_288;

/**
 * Run a graph write in a transaction that write-locks the PROJECT store only.
 *
 * The project handle carries the global `cleo.db` ATTACHed as `nexus_global`
 * (see `ensureGlobalRegistryAttached`), and `BEGIN IMMEDIATE` takes the write
 * lock of EVERY attached database. An immediate publication therefore held the
 * global store's write lock for its whole duration — while it ran, a
 * concurrent `cleo nexus projects clean` gave up with "database is locked"
 * after 180 s. A deferred transaction whose first statement writes `main`
 * acquires main's lock alone, with the same busy handling and a fresh snapshot,
 * so the generation check that follows still reads under the write lock (T12348).
 *
 * @param db - Owning project graph database.
 * @param write - Transaction body; every statement in it must target `main`.
 */
function writeGraphTransaction(
  db: NodeSQLiteDatabase,
  write: Parameters<NodeSQLiteDatabase['transaction']>[0],
): void {
  const previous = db.values(sql`PRAGMA main.cache_size`)[0]?.[0];
  db.run(sql.raw(`PRAGMA main.cache_size = -${GRAPH_WRITE_CACHE_KIB}`));
  try {
    db.transaction(
      (tx) => {
        // A write that matches no row still takes main's RESERVED lock, and only main's.
        tx.run(sql`DELETE FROM main._nexus_meta WHERE 0`);
        return write(tx);
      },
      { behavior: 'deferred' },
    );
  } finally {
    if (typeof previous === 'number') db.run(sql.raw(`PRAGMA main.cache_size = ${previous}`));
  }
}

/** Pass rows to `insert` 500 at a time, never holding more; returns how many there were. */
function insertInChunks<T>(rows: Iterable<T>, insert: (chunk: T[]) => void): number {
  let chunk: T[] = [];
  let count = 0;
  for (const row of rows) {
    chunk.push(row);
    if (++count % 500 === 0) {
      insert(chunk);
      chunk = [];
    }
  }
  if (chunk.length > 0) insert(chunk);
  return count;
}

/**
 * Atomically publish staged rows if the graph has not changed since assessment.
 * Failed inserts, FTS repair, or stale generations roll back the entire replacement.
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 * @param db - Owning project graph database with the canonical schema installed.
 * @param rows - Validated staged nodes, relations and source assessment to publish.
 * @param expectedGeneration - Previously observed generation; null for the first publication.
 * @returns The number of node and relation rows written.
 * @remarks The transaction rejects stale generation preconditions and restores the
 * prior live rows on failure. Successful replacement does not itself retain an
 * independently recoverable historical generation.
 * @example
 * ```ts
 * publishNexusGraph(db, stagedRows, expectedGeneration);
 * ```
 */
export function publishNexusGraph(
  db: NodeSQLiteDatabase,
  rows: GraphPublicationRows,
  expectedGeneration: string | null,
): { nodeCount: number; relationCount: number } {
  let nodeCount = 0;
  let relationCount = 0;
  const generation = rows.generation ?? randomUUID();
  if (rows.generation !== undefined) {
    z.uuid().parse(generation);
    if (generation === expectedGeneration)
      throw new Error('Publication generation must be a fresh immutable identity');
    if (rows.assessment?.generation !== generation)
      throw new Error('Staged assessment publication generation does not match rows');
    if (
      rows.assessment.references?.some(
        (reference) =>
          reference.publicationGeneration !== undefined &&
          reference.publicationGeneration !== generation,
      )
    )
      throw new Error('Staged reference publication generation does not match rows');
  }
  writeGraphTransaction(db, (tx) => {
    if (graphGeneration(tx) !== expectedGeneration) {
      throw new Error('Nexus graph changed during indexing; discard staged generation and retry.');
    }
    // The optional FTS shadow can contain orphaned rowids; reset it inside
    // the same transaction so trigger failures restore the previous generation.
    // Reset it FIRST (T12348): the per-row delete trigger then finds nothing
    // to remove, instead of re-tokenizing every old node's text to delete it.
    if (
      tx.values(sql`SELECT name FROM main.sqlite_master WHERE name = 'nexus_symbols_fts'`).length >
      0
    ) {
      tx.run(sql`DELETE FROM main.nexus_symbols_fts`);
    }
    tx.delete(nexusRelations).run();
    tx.delete(nexusNodes).run();
    // Rows may be serialized lazily (T13656): consume them 500 at a time.
    nodeCount = insertInChunks(rows.nodes, (chunk) => tx.insert(nexusNodes).values(chunk).run());
    relationCount = insertInChunks(rows.relations, (chunk) =>
      tx.insert(nexusRelations).values(chunk).run(),
    );
    if (
      rows.generation !== undefined &&
      tx.values(sql`
        SELECT id FROM main.nexus_nodes
        WHERE json_extract(meta_json, '$.lexicalCapability') = 'typescript-javascript'
          AND json_extract(meta_json, '$.publicationGeneration') IS NOT ${generation}
        LIMIT 1
      `).length > 0
    ) {
      throw new Error('Staged lexical declaration publication generation does not match rows');
    }
    if (rows.parseCache) applyParseCacheUpdate(tx, rows.parseCache);
    // The fingerprint names the extractor build that produced these rows; a
    // publisher without a parse cache leaves the build unproven.
    if (rows.parseCache?.fingerprint) {
      tx.run(sql`INSERT INTO main._nexus_meta (key, value) VALUES ('graph_extractor_fingerprint', ${rows.parseCache.fingerprint})
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = strftime('%s', 'now')`);
    } else {
      tx.run(sql`DELETE FROM main._nexus_meta WHERE key = 'graph_extractor_fingerprint'`);
    }
    if (rows.assessment)
      writeFileManifest(
        tx,
        buildFileManifest(rows.assessment, rows.assessment.files),
        rows.assessment.sourceRoots?.projectRoot,
      );
    else clearFileManifest(tx);
    // T12348: summary and reference list are written together, separately.
    if (rows.assessment) writeAssessment(tx, rows.assessment, rows.references);
    tx.run(sql`INSERT INTO main._nexus_meta (key, value) VALUES ('graph_generation', ${generation})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = strftime('%s', 'now')`);
  });
  return { nodeCount, relationCount };
}

/**
 * Re-record source provenance for a generation whose files were just verified
 * byte-identical to the current tree, without replacing any graph rows.
 * @param db - Owning project graph database.
 * @param assessment - The previous assessment with current roots and revision, or
 *   `null` when only the file manifest needs re-recording.
 * @param manifest - File manifest re-observed from the verified tree.
 * @param expectedGeneration - Generation the verification was performed against.
 * @param projectRoot - Canonical project root the manifest's source root is stored against.
 * @returns The recorded assessment, or `null` when none was re-recorded.
 * @throws When the generation changed since verification.
 */
function recordVerifiedProvenance(
  db: NodeSQLiteDatabase,
  assessment: GraphIndexAssessment | null,
  manifest: GraphFileManifest,
  expectedGeneration: string | null,
  projectRoot: string | undefined,
): GraphIndexAssessment | null {
  writeGraphTransaction(db, (tx) => {
    if (graphGeneration(tx) !== expectedGeneration)
      throw new Error('Nexus graph changed during verification; provenance not updated.');
    // A re-recorded summary keeps the stored reference list of this generation.
    if (assessment) writeAssessment(tx, assessment);
    writeFileManifest(tx, manifest, projectRoot);
  });
  return assessment;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for {@link runNexusAnalysis}. */
export interface NexusAnalysisParams {
  /** Per-file parser bounds and cancellation; native RSS containment is unverified. */
  parserLimits?: ParserExecutionLimits;
  /**
   * Epoch milliseconds at which the run's budget ends (T14016): uninterruptible
   * phases start only when their estimate fits what is left.
   */
  deadlineAt?: number;
  /** Absolute path to the repository to analyze. */
  repoPath: string;
  /** Stable identity parent; defaults to repoPath and can differ from the analyzed source. */
  projectRoot?: string;
  /** Explicit existing identity override; otherwise require persisted parent identity. */
  projectIdOverride?: string;
  /**
   * Parse every file instead of reusing the previous generation's extractions.
   * When omitted, an analysis reuses what is provably current (T12315) and
   * falls back to a full parse — reporting why — when it cannot.
   */
  full?: boolean;
  /**
   * @deprecated Incremental reuse is the default since T12315; this flag is
   * accepted for compatibility and has no effect. Use `full` to force a rebuild.
   */
  incremental?: boolean;
  /** Explicit relative paths of nested repositories authorized for source inclusion. */
  includedRepositories?: readonly string[];
  /** Refuse a run that would be a full rebuild (T13523: inline refresh from a read query). */
  requireIncremental?: boolean;
  /**
   * Drop included repositories (explicit or carried over) that are missing on
   * disk instead of refusing. Off by default: a missing inclusion refuses and
   * keeps the previous graph (T12659). Dropped paths are reported with a
   * restore command in {@link NexusAnalysisResult.droppedRepositories}.
   */
  dropMissingRepositories?: boolean;
  /**
   * Progress callback invoked every 50 files (and on completion).
   * Omit for JSON output mode.
   */
  onProgress?: (current: number, total: number, filePath: string) => void;
}

/** Result of a successful {@link runNexusAnalysis} call. */
export interface NexusAnalysisResult {
  projectId: string;
  repoPath: string;
  /** Whether this run reused previous extractions (mode `incremental` or `unchanged`). */
  incremental: boolean;
  /** Mode, reason, per-file counts and phase costs of this run. */
  summary: GraphIndexRunSummary;
  nodeCount: number;
  relationCount: number;
  fileCount: number;
  durationMs: number;
  /**
   * Committed per-file outcomes and source provenance, as a summary: the
   * reference list is reported as `referenceCount` (T12348).
   */
  assessment: GraphIndexAssessment | null;
  /**
   * Present when a `--full` run re-bound a moved project's graph (same project
   * id, different recorded root) to the live root (T12659).
   */
  rebind?: NexusGraphRebind;
  /**
   * Included repositories dropped because they were missing on disk, only with
   * `dropMissingRepositories` (T12659), and the one command that restores them
   * once they are back.
   */
  droppedRepositories?: NexusDroppedRepositories;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Where an analysis of a path would be written, when that is not the path's own project. */
export interface AnalysisStoreMismatch {
  /** The `.cleo/` whose store the analysis would write (the database's resolver). */
  readonly storeDir: string;
  /** The project the path belongs to (walk-up from it), or `null` when none. */
  readonly pathProjectRoot: string | null;
}

/** `realpath` when the path exists, else the resolved path (comparison only). */
function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Whether analyzing `repoPath` would write the code graph into a store that is
 * not `repoPath`'s own project store (T14153). The graph lives in the PROJECT
 * `cleo.db`, opened through `resolveCleoDir(repoPath)`: under a `CLEO_DIR` pin
 * that is the pinned store whatever the path, so analyzing another project's
 * path would attribute its graph to the pinned project. With no pin the
 * resolver walks up from the path itself, so a path inside a CLEO project
 * writes that project's own store and is not a mismatch.
 *
 * Compares the store that would actually be written with the path's project,
 * never merely whether a pin is set.
 *
 * @param repoPath - The path to analyze.
 * @returns The mismatch, or `null` when the store written is the path's own.
 * @task T14153
 */
export function analysisStoreMismatch(repoPath: string): AnalysisStoreMismatch | null {
  let storeDir: string;
  try {
    storeDir = resolveCleoDir(repoPath);
  } catch {
    return { storeDir: '(unresolved)', pathProjectRoot: null };
  }
  const project = resolveProjectByCwd(repoPath);
  if (project === null) return { storeDir, pathProjectRoot: null };
  return realOrResolved(storeDir) === realOrResolved(join(project.projectRoot, '.cleo'))
    ? null
    : { storeDir, pathProjectRoot: project.projectRoot };
}

/**
 * Run the nexus code-intelligence pipeline on a repository.
 *
 * This function:
 * 1. Captures the existing parent identity and explicit source roots.
 * 2. Captures the current graph generation for concurrent-write detection.
 * 3. Stages and atomically publishes the `@cleocode/nexus` pipeline output.
 * 4. Best-effort: refreshes `nexus-bridge.md`.
 * 5. Best-effort: updates the multi-project registry.
 * 6. Best-effort: sweeps the git log for task–symbol links.
 *
 * @param params - Analysis configuration
 * @returns Pipeline result with node/relation/file counts and duration
 * @throws {Error} When identity, source preconditions or the pipeline fail.
 * @remarks Root revisions and file hashes are optimistic preconditions, not a
 * filesystem lock. Publication uses the owning store's synchronous generation CAS;
 * optional post-publication hooks cannot replace its committed result.
 * @example
 * ```ts
 * const result = await runNexusAnalysis({ repoPath: '/identity', includedRepositories: ['app'] });
 * ```
 */
export async function runNexusAnalysis(params: NexusAnalysisParams): Promise<NexusAnalysisResult> {
  const captured = {
    ...params,
    parserLimits: params.parserLimits ? { ...params.parserLimits } : undefined,
    includedRepositories: params.includedRepositories
      ? [...params.includedRepositories]
      : undefined,
  };
  const projectRoot = resolve(captured.projectRoot ?? captured.repoPath);
  const inherited = worktreeScope.getStore();
  if (inherited?.execution && resolve(inherited.execution.identity.projectRoot) !== projectRoot)
    throw new Error('Analysis project differs from captured execution scope.');
  return worktreeScope.run(
    { ...inherited, worktreeRoot: projectRoot, projectHash: generateProjectHash(projectRoot) },
    () => runScopedNexusAnalysis(captured, projectRoot),
  );
}

/** Keep the entire asynchronous analysis bound to its captured identity parent. */
async function runScopedNexusAnalysis(
  params: NexusAnalysisParams,
  projectRoot: string,
): Promise<NexusAnalysisResult> {
  const { projectIdOverride, full = false, onProgress } = params;
  const execution = worktreeScope.getStore()?.execution;
  execution?.assertActive();
  const signals = [params.parserLimits?.signal, execution?.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  signal?.throwIfAborted();
  const startTime = Date.now();

  // SSoT-EXEMPT:pipeline-progress — requires direct DB handle access and a
  // progress callback that is CLI-only. Extracted here to keep the core
  // runnable without the CLI layer, but the DB/pipeline imports still happen
  // via dynamic imports so the CLI controls when heavy deps are loaded.
  const [{ getNexusDb, nexusSchema }, { runPipeline, walkRepositoryPaths }] = await Promise.all([
    import('@cleocode/core/store/nexus-sqlite' as string),
    import('@cleocode/nexus/pipeline' as string),
  ]);

  const db = await getNexusDb(projectRoot);
  const expectedGeneration = graphGeneration(db);
  const previousAssessment = await readKnowledgeIndexAssessment(projectRoot);
  const identity = await readAnalysisIdentity(
    projectRoot,
    previousAssessment?.sourceRoots,
    projectIdOverride,
    full,
  );
  const { projectId, reboundFrom } = identity;
  if (execution && execution.identity.projectId !== projectId)
    throw new Error('Analysis identity differs from captured execution scope.');
  const tables = {
    nexusNodes: nexusSchema.nexusNodes,
    nexusRelations: nexusSchema.nexusRelations,
  };

  const requestedSource = resolve(params.repoPath);
  // Inclusions in effect: the explicit list, else those carried over from the
  // previous generation (on a re-bind, by their recorded relative path). An
  // inclusion missing on disk — a moved or re-rooted project, an unmounted
  // volume, a sub-repo mid-reclone — REFUSES, even on `--full` and on a
  // re-bind, and the previous graph is kept. It is dropped only with the
  // explicit `dropMissingRepositories` opt-in, and the result then carries a
  // one-command restore (T12659).
  const effective =
    params.includedRepositories !== undefined
      ? [...params.includedRepositories]
      : reboundFrom !== null
        ? [...(previousAssessment?.includedRepositories ?? [])]
        : includedRepositoryScope(previousAssessment, requestedSource);
  const missing = effective.filter((rel) => !existsSync(join(requestedSource, rel)));
  if (missing.length > 0 && params.dropMissingRepositories !== true) {
    const liveRoot = canonicalProjectRoot(projectRoot);
    const remedy =
      reboundFrom !== null || full
        ? nexusRebindCommand(liveRoot, [DROP_MISSING_REPOSITORIES_FLAG])
        : `cleo nexus analyze ${shellQuoteArg(liveRoot)} ${DROP_MISSING_REPOSITORIES_FLAG}`;
    throw new Error(
      `Included repositories are missing under ${requestedSource}: ${missing.join(', ')}; previous graph retained. ` +
        `Restore them (re-clone, mount), or rebuild without them — they stay recorded for a one-command restore: ${remedy}`,
    );
  }
  const droppedRepositories = missing;
  const includedRepositories = effective.filter((rel) => !droppedRepositories.includes(rel));
  const rootRequest = {
    projectId,
    projectRoot,
    sourceRoot: requestedSource,
    includedRepositories,
    signal,
    ...(execution ? { deadline: execution.deadlineAt } : {}),
  };
  const sourceRoots = await resolveSourceRoots(rootRequest);
  requireObservedRoots(sourceRoots);
  execution?.assertActive();
  const repoPath = sourceRoots.sourceRoot;
  const assessedRevision = sourceRoots.roots[0]?.revision ?? null;
  const unchangedOwnership =
    previousAssessment?.sourceRoots !== undefined &&
    ownershipFingerprint(previousAssessment.sourceRoots) === ownershipFingerprint(sourceRoots);
  const fullReason = reboundFrom
    ? `full rebuild requested (--full), re-binding the graph from ${reboundFrom} to ${sourceRoots.projectRoot}`
    : full
      ? 'full rebuild requested (--full)'
      : expectedGeneration === null
        ? 'no previous generation to reuse'
        : previousAssessment?.sourceRoots === undefined
          ? 'the previous generation predates source-root provenance'
          : !unchangedOwnership
            ? 'source ownership (project root, source root or included repositories) changed since the previous generation'
            : undefined;
  const useIncremental = fullReason === undefined;
  let committedAssessment: GraphIndexAssessment | null = null;

  const recheckRoots = async (): Promise<void> => {
    execution?.assertActive();
    if (
      (
        await readAnalysisIdentity(
          projectRoot,
          previousAssessment?.sourceRoots,
          projectIdOverride,
          full,
        )
      ).projectId !== projectId
    )
      throw new Error('Project identity changed during indexing; previous graph retained.');
    const currentRoots = await resolveSourceRoots(rootRequest);
    requireObservedRoots(currentRoots);
    execution?.assertActive();
    signal?.throwIfAborted();
    if (rootFingerprint(currentRoots) !== rootFingerprint(sourceRoots))
      throw new Error(
        'Source ownership or revision changed during indexing; previous graph retained.',
      );
  };
  const recheckFiles = async (assessment: GraphIndexAssessment): Promise<ScannedFile[]> => {
    // Git observation yields. Reuse the full walker after it so an edit,
    // addition, rename or deletion during that await cannot publish stale bytes.
    const failures: string[] = [];
    const currentFiles = await walkRepositoryPaths(
      repoPath,
      undefined,
      (report: GraphIndexFileReport) => {
        if (report.status === 'failed') failures.push(report.path);
      },
      includedRepositories,
    );
    const recorded = new Map(
      assessment.files
        .filter((file) => file.contentHash)
        .map((file) => [file.path, file.contentHash]),
    );
    if (
      failures.length ||
      currentFiles.length !== recorded.size ||
      currentFiles.some(
        (file: ScannedFile) => !file.contentHash || recorded.get(file.path) !== file.contentHash,
      )
    )
      throw new Error('Source files changed before publication; previous graph retained.');
    return currentFiles;
  };

  // T14016: the last measured community phase, the estimate a budgeted run checks.
  const previousCommunityMs = readRunCost(db)?.summary.phaseMs['communities'];
  const result = await runPipeline(repoPath, projectId, db, tables, onProgress, {
    parserExecution: createParserExecutionPort(),
    parserLimits: { ...params.parserLimits, signal },
    ...(params.deadlineAt !== undefined
      ? {
          deadlineAt: params.deadlineAt,
          communityEstimateMs: previousCommunityMs,
        }
      : {}),
    incremental: useIncremental,
    ...(fullReason ? { fullReason } : {}),
    ...(params.requireIncremental ? { requireIncremental: true } : {}),
    loadParseCache: () => readNexusParseCache(db),
    // T14009: a rebuild resumes provably exact cached extractions (this build's
    // fingerprint, same content hash) unless the owner asked for --full or the
    // graph is being re-bound to a new root.
    resumeParseCache: !full && !reboundFrom,
    checkpointParseCache: (entries: readonly GraphParseCacheEntry[]) =>
      checkpointNexusParseCache(db, entries),
    publishedFingerprint: publishedExtractorFingerprint(db),
    assessedRevision,
    sourceRoots,
    includedRepositories,
    publishGraph: async (rows: GraphPublicationRows) => {
      const recheckStart = Date.now();
      await recheckRoots();
      if (
        !rows.assessment?.sourceRoots ||
        rootFingerprint(rows.assessment.sourceRoots) !== rootFingerprint(sourceRoots)
      )
        throw new Error('Staged source ownership does not match the assessed roots.');
      await recheckFiles(rows.assessment);
      execution?.assertActive();
      signal?.throwIfAborted();
      const commitStart = Date.now();
      const written = publishNexusGraph(db, rows, expectedGeneration);
      const timing =
        `[nexus] Publication: source recheck ${commitStart - recheckStart}ms, atomic commit of ` +
        `${written.nodeCount} nodes + ${written.relationCount} relations ${Date.now() - commitStart}ms\n`;
      process.stderr.write(timing); // json-stream-hygiene-allowed: analyze progress telemetry on stderr, same channel as the pipeline phase log
      committedAssessment = rows.assessment ? assessmentSummary(rows.assessment) : null;
    },
  });

  if (!committedAssessment && previousAssessment) {
    // Incremental no-op still needs current provenance: Git or source bytes can
    // change while the pipeline scans without ever invoking the publisher.
    await recheckRoots();
    const verifiedFiles = await recheckFiles(previousAssessment);
    execution?.assertActive();
    signal?.throwIfAborted();
    // T12315: a new commit with byte-identical sources no longer forces a full
    // rebuild, so the unchanged graph must still record the revision it was
    // just verified against — otherwise knowledge coverage would report it
    // stale forever. The files were re-hashed above, so the claim is exact.
    // T12474: a record still holding pre-move absolute roots is rewritten in
    // its portable form even when nothing else changed.
    const provenance =
      previousAssessment.sourceRoots &&
      (rootFingerprint(previousAssessment.sourceRoots) !== rootFingerprint(sourceRoots) ||
        storedAssessmentHasAbsoluteRoots(db))
        ? {
            ...previousAssessment,
            sourceRoots,
            assessedRevision,
            assessedAt: new Date().toISOString(),
          }
        : null;
    // T12316: re-record current mtimes as well, so freshness checks keep taking
    // the metadata fast path after a checkout or `touch` that changed no bytes.
    committedAssessment =
      recordVerifiedProvenance(
        db,
        provenance,
        // T15043: the tree was just verified, so the manifest's age restarts
        // now; otherwise an unchanged index would age past maxAgeDays forever.
        buildFileManifest(
          provenance ?? { ...previousAssessment, assessedAt: new Date().toISOString() },
          verifiedFiles,
        ),
        expectedGeneration,
        sourceRoots.projectRoot,
      ) ?? committedAssessment;
  }

  // Advisory: remember what a publishing run cost, so a later freshness check
  // can estimate a refresh before starting one (T12316).
  if (result.summary.mode !== 'unchanged') {
    try {
      // T14016: a skipped community phase measured nothing; keep the last real
      // measurement so the next budgeted run's estimate is not ~0.
      const summary =
        result.summary.communitiesSkipped && previousCommunityMs !== undefined
          ? {
              ...result.summary,
              phaseMs: {
                ...result.summary.phaseMs,
                communities: Math.max(
                  result.summary.phaseMs['communities'] ?? 0,
                  previousCommunityMs,
                ),
              },
            }
          : result.summary;
      writeRunCost(db, {
        summary,
        durationMs: Date.now() - startTime,
        recordedAt: new Date().toISOString(),
      });
    } catch {
      // non-fatal: estimates degrade to "unknown cost"
    }
  }

  // Best-effort: refresh nexus-bridge.md
  try {
    const { refreshNexusBridge } = await import('./nexus-bridge.js');
    await refreshNexusBridge(repoPath, projectId);
  } catch {
    // non-fatal
  }

  // Best-effort: update multi-project registry
  try {
    const { nexusUpdateIndexStats } = await import('./registry.js');
    await nexusUpdateIndexStats(repoPath, {
      nodeCount: result.nodeCount,
      relationCount: result.relationCount,
      fileCount: result.fileCount,
    });
  } catch {
    // non-fatal
  }

  // Best-effort: sweep git log for task–symbol links
  try {
    const { runGitLogTaskLinker } = await import('@cleocode/core/nexus' as string);
    const sweeperResult = await runGitLogTaskLinker(repoPath);
    if (sweeperResult.commitsProcessed > 0) {
      process.stderr.write(
        `[nexus] Task-symbol sweep: ${sweeperResult.commitsProcessed} commit(s), ${sweeperResult.tasksFound} task(s), ${sweeperResult.linked} edge(s) linked.\n`,
      );
    }
  } catch {
    // non-fatal
  }

  const reportedAssessment = committedAssessment ?? previousAssessment;
  return {
    projectId,
    repoPath,
    incremental: result.summary.mode !== 'full',
    summary: result.summary,
    nodeCount: result.nodeCount,
    relationCount: result.relationCount,
    fileCount: result.fileCount,
    durationMs: Date.now() - startTime,
    // T12348: the summary; the reference list is detail (`nexus status --references`).
    assessment: reportedAssessment ? assessmentSummary(reportedAssessment) : null,
    ...(droppedRepositories.length
      ? {
          droppedRepositories: {
            paths: droppedRepositories,
            restoreCommand: `cleo nexus analyze ${shellQuoteArg(canonicalProjectRoot(projectRoot))} --include-repositories ${shellQuoteArg(effective.join(','))}`,
          },
        }
      : {}),
    ...(reboundFrom !== null && committedAssessment !== null
      ? {
          rebind: {
            oldRoot: reboundFrom,
            newRoot: sourceRoots.projectRoot,
            projectId,
            generation: graphGeneration(db),
            droppedRepositories,
          },
        }
      : {}),
  };
}
