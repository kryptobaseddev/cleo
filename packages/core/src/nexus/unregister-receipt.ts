/**
 * Reversible project unregister receipts for the global NEXUS registry (T15340).
 *
 * Captures the complete before-image of a single registered project across
 * `nexus_project_registry`, `nexus_project_locations`,
 * `nexus_project_git_state`, `nexus_project_paths`, and
 * `nexus_project_id_aliases` inside one IMMEDIATE transaction, deletes ONLY
 * that project's rows, persists an audit-log record plus a JSON receipt file,
 * and supports deterministic restoration via {@link restoreUnregisteredProject}.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module nexus/unregister-receipt
 * @task T15340
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { getCleoHome } from '../paths.js';
import { getNexusRegistryDb, getNexusRegistryDbPath } from '../store/nexus-sqlite.js';
import {
  nexusAuditLog,
  type ProjectGitStateRow,
  type ProjectIdAliasRow,
  type ProjectLocationRow,
  type ProjectPathRow,
  type ProjectRegistryRow,
  projectGitState,
  projectIdAliases,
  projectLocations,
  projectPaths,
  projectRegistry,
} from '../store/schema/nexus-schema.js';
import { toRegistryReadError } from './registry-errors.js';

/** Audit-log action written when a project is unregistered with a reversible receipt. */
export const UNREGISTER_RECEIPT_ACTION = 'project.unregister';

/** Audit-log action written when an unregister receipt is rolled back. */
export const UNREGISTER_ROLLBACK_ACTION = 'project.unregister.rollback';

/** Complete before-image of all global registry rows belonging to one project. */
export interface UnregisterProjectSnapshot {
  /** Primary `nexus_project_registry` row. */
  registry: ProjectRegistryRow;
  /** All `nexus_project_locations` rows for the project. */
  locations: ProjectLocationRow[];
  /** All `nexus_project_git_state` rows for the project. */
  gitState: ProjectGitStateRow[];
  /** All legacy `nexus_project_paths` rows for the project. */
  paths: ProjectPathRow[];
  /** All `nexus_project_id_aliases` rows pointing to the project. */
  aliases: ProjectIdAliasRow[];
}

/** Durable, reversible receipt returned when a project is unregistered. */
export interface UnregisterProjectReceipt {
  /** Unique receipt identifier (also stored as `nexus_audit_log.id`). */
  receiptId: string;
  /** Canonical action name. */
  action: typeof UNREGISTER_RECEIPT_ACTION;
  /** Immutable project id that was unregistered. */
  projectId: string;
  /** Project display name at the time of removal. */
  name: string;
  /** Registered project path at the time of removal. */
  projectPath: string;
  /** ISO-8601 UTC timestamp when removal occurred. */
  removedAt: string;
  /** Global registry database path the row was removed from. */
  storePath: string;
  /** Absolute path to the persisted JSON receipt file on disk. */
  receiptPath: string;
  /** Operator-friendly CLI command to re-register the project directory. */
  restoreCommand: string;
  /** Full before-image snapshot enabling exact restoration. */
  snapshot: UnregisterProjectSnapshot;
}

/** Options for {@link unregisterProjectWithReceipt}. */
export interface UnregisterWithReceiptOptions {
  /** Actor identifier recorded in the audit log (defaults to `'studio-admin'`). */
  actor?: string;
  /** Override directory where the JSON receipt file is written (defaults to `<cleoHome>/audit`). */
  receiptDir?: string;
}

/** Result returned by {@link restoreUnregisteredProject}. */
export interface RestoreUnregisteredProjectResult {
  /** Original unregister receipt id that was restored. */
  receiptId: string;
  /** Audit log id of the rollback entry itself. */
  rollbackReceiptId: string;
  /** Restored project id. */
  projectId: string;
  /** Counts of rows restored per table. */
  restored: {
    registry: number;
    locations: number;
    gitState: number;
    paths: number;
    aliases: number;
  };
}

/** Typed error raised by {@link unregisterProjectWithReceipt} and {@link restoreUnregisteredProject}. */
export class UnregisterReceiptError extends Error {
  /** Machine-readable error code. */
  readonly code:
    | 'E_MISSING_PROJECT_ID'
    | 'E_PROJECT_NOT_FOUND'
    | 'E_RECEIPT_NOT_FOUND'
    | 'E_RECEIPT_INVALID'
    | 'E_PROJECT_ALREADY_REGISTERED';

  /** @override */
  override readonly name = 'UnregisterReceiptError';

  constructor(
    code:
      | 'E_MISSING_PROJECT_ID'
      | 'E_PROJECT_NOT_FOUND'
      | 'E_RECEIPT_NOT_FOUND'
      | 'E_RECEIPT_INVALID'
      | 'E_PROJECT_ALREADY_REGISTERED',
    message: string,
  ) {
    super(message);
    this.code = code;
  }
}

/**
 * Atomically unregister a single project by exact `projectId` and persist a
 * reversible receipt containing its complete before-image snapshot.
 *
 * Deletes ONLY rows belonging to `projectId` across `nexus_project_registry`,
 * `nexus_project_locations`, `nexus_project_git_state`, `nexus_project_paths`,
 * and `nexus_project_id_aliases`. Never deletes or touches any other project.
 *
 * @param projectId - Exact immutable project id to unregister.
 * @param opts - Optional actor and receipt output directory overrides.
 * @returns The persisted reversible receipt.
 * @throws {UnregisterReceiptError} When `projectId` is blank or absent from the registry.
 * @example
 * ```ts
 * const receipt = await unregisterProjectWithReceipt('proj-123');
 * await restoreUnregisteredProject(receipt.receiptPath);
 * ```
 */
export async function unregisterProjectWithReceipt(
  projectId: string,
  opts: UnregisterWithReceiptOptions = {},
): Promise<UnregisterProjectReceipt> {
  const trimmedId = projectId.trim();
  if (!trimmedId) {
    // @sync-invariant none:input-shape empty projectId rejected before any DB write
    throw new UnregisterReceiptError('E_MISSING_PROJECT_ID', 'Project id is required');
  }

  const cleoHome = getCleoHome();
  const storePath = getNexusRegistryDbPath(cleoHome);
  const receiptId = randomUUID();
  const removedAt = new Date().toISOString();
  const actor = opts.actor ?? 'studio-admin';

  let db: Awaited<ReturnType<typeof getNexusRegistryDb>>;
  try {
    db = await getNexusRegistryDb(cleoHome);
  } catch (error) {
    // @sync-invariant none:local-only unreadable global store refuses unregister before any write
    throw toRegistryReadError('open registry to unregister project', error);
  }

  const receiptDir = opts.receiptDir ?? join(cleoHome, 'audit');
  const receiptPath = join(receiptDir, `unregister-receipt-${receiptId}.json`);

  const snapshot = db.transaction(
    // @sync-invariant none:local-only single-project unregister snapshots and deletes only the named projectId inside one IMMEDIATE transaction
    (tx): UnregisterProjectSnapshot => {
      const registry = tx
        .select()
        .from(projectRegistry)
        .where(eq(projectRegistry.projectId, trimmedId))
        .get();

      if (!registry) {
        // @sync-invariant none:input-shape unknown projectId rejected before any write
        throw new UnregisterReceiptError(
          'E_PROJECT_NOT_FOUND',
          `Project not found in registry: ${trimmedId}`,
        );
      }

      const locations = tx
        .select()
        .from(projectLocations)
        .where(eq(projectLocations.projectId, trimmedId))
        .all();
      const gitState = tx
        .select()
        .from(projectGitState)
        .where(eq(projectGitState.projectId, trimmedId))
        .all();
      const paths = tx
        .select()
        .from(projectPaths)
        .where(eq(projectPaths.projectId, trimmedId))
        .all();
      const aliases = tx
        .select()
        .from(projectIdAliases)
        .where(eq(projectIdAliases.canonicalId, trimmedId))
        .all();

      const before: UnregisterProjectSnapshot = {
        registry,
        locations,
        gitState,
        paths,
        aliases,
      };

      const restoreCommand = `cleo nexus register ${JSON.stringify(registry.projectPath)}`;

      tx.delete(projectRegistry).where(eq(projectRegistry.projectId, trimmedId)).run();
      tx.delete(projectLocations).where(eq(projectLocations.projectId, trimmedId)).run();
      tx.delete(projectGitState).where(eq(projectGitState.projectId, trimmedId)).run();
      tx.delete(projectPaths).where(eq(projectPaths.projectId, trimmedId)).run();
      tx.delete(projectIdAliases).where(eq(projectIdAliases.canonicalId, trimmedId)).run();

      tx.insert(nexusAuditLog)
        .values({
          id: receiptId,
          action: UNREGISTER_RECEIPT_ACTION,
          domain: 'nexus',
          operation: 'projects.remove',
          projectHash: registry.projectHash,
          projectId: trimmedId,
          success: 1,
          detailsJson: JSON.stringify({
            receiptId,
            actor,
            removedAt,
            receiptPath,
            restoreCommand,
            snapshot: before,
          }),
        })
        .run();

      return before;
    },
    { behavior: 'immediate' },
  );

  const receipt: UnregisterProjectReceipt = {
    receiptId,
    action: UNREGISTER_RECEIPT_ACTION,
    projectId: snapshot.registry.projectId,
    name: snapshot.registry.name,
    projectPath: snapshot.registry.projectPath,
    removedAt,
    storePath,
    receiptPath,
    restoreCommand: `cleo nexus register ${JSON.stringify(snapshot.registry.projectPath)}`,
    snapshot,
  };

  mkdirSync(receiptDir, { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  return receipt;
}

/** Validate and coerce a parsed receipt snapshot. */
function extractSnapshot(raw: unknown): {
  receiptId: string;
  snapshot: UnregisterProjectSnapshot;
} {
  if (!raw || typeof raw !== 'object') {
    // @sync-invariant none:input-shape malformed receipt object rejected before any write
    throw new UnregisterReceiptError('E_RECEIPT_INVALID', 'Unregister receipt payload is invalid');
  }
  const obj = raw as Partial<UnregisterProjectReceipt>;
  if (
    typeof obj.receiptId !== 'string' ||
    !obj.receiptId.trim() ||
    !obj.snapshot ||
    typeof obj.snapshot !== 'object' ||
    !obj.snapshot.registry ||
    typeof obj.snapshot.registry.projectId !== 'string'
  ) {
    // @sync-invariant none:input-shape receipt missing snapshot or registry row rejected
    throw new UnregisterReceiptError(
      'E_RECEIPT_INVALID',
      'Unregister receipt is missing required snapshot fields',
    );
  }
  const snap = obj.snapshot;
  return {
    receiptId: obj.receiptId,
    snapshot: {
      registry: snap.registry,
      locations: Array.isArray(snap.locations) ? snap.locations : [],
      gitState: Array.isArray(snap.gitState) ? snap.gitState : [],
      paths: Array.isArray(snap.paths) ? snap.paths : [],
      aliases: Array.isArray(snap.aliases) ? snap.aliases : [],
    },
  };
}

/**
 * Restore a project and all of its location, git-state, path, and alias rows
 * from a reversible unregister receipt (either the receipt object, its JSON
 * file path, or its `receiptId` in `nexus_audit_log`).
 *
 * Refuses to overwrite an existing registry row with the same `projectId`.
 *
 * @param receiptOrPathOrId - Receipt object, file path to a receipt JSON, or audit `receiptId`.
 * @returns Restoration summary with per-table counts and rollback audit id.
 * @throws {UnregisterReceiptError} When the receipt is missing/invalid or the project is already registered.
 * @example
 * ```ts
 * const restored = await restoreUnregisteredProject(receipt.receiptPath);
 * ```
 */
export async function restoreUnregisteredProject(
  receiptOrPathOrId: string | UnregisterProjectReceipt,
): Promise<RestoreUnregisteredProjectResult> {
  const cleoHome = getCleoHome();
  let db: Awaited<ReturnType<typeof getNexusRegistryDb>>;
  try {
    db = await getNexusRegistryDb(cleoHome);
  } catch (error) {
    // @sync-invariant none:local-only unreadable global store refuses restore before any write
    throw toRegistryReadError('open registry to restore unregistered project', error);
  }

  let resolved: { receiptId: string; snapshot: UnregisterProjectSnapshot };
  if (typeof receiptOrPathOrId === 'string') {
    if (existsSync(receiptOrPathOrId)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(receiptOrPathOrId, 'utf8'));
      } catch {
        // @sync-invariant none:input-shape unreadable receipt JSON rejected before any write
        throw new UnregisterReceiptError(
          'E_RECEIPT_INVALID',
          `Cannot parse unregister receipt JSON at ${receiptOrPathOrId}`,
        );
      }
      resolved = extractSnapshot(parsed);
    } else {
      const row = db
        .select()
        .from(nexusAuditLog)
        .where(eq(nexusAuditLog.id, receiptOrPathOrId))
        .get();
      if (!row || row.action !== UNREGISTER_RECEIPT_ACTION || !row.detailsJson) {
        // @sync-invariant none:input-shape unknown receipt id rejected before any write
        throw new UnregisterReceiptError(
          'E_RECEIPT_NOT_FOUND',
          `Unregister receipt not found: ${receiptOrPathOrId}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.detailsJson);
      } catch {
        // @sync-invariant none:input-shape corrupt audit details JSON rejected before any write
        throw new UnregisterReceiptError(
          'E_RECEIPT_INVALID',
          `Corrupt unregister receipt in nexus_audit_log: ${receiptOrPathOrId}`,
        );
      }
      resolved = extractSnapshot(parsed);
    }
  } else {
    resolved = extractSnapshot(receiptOrPathOrId);
  }

  const { receiptId, snapshot } = resolved;
  const targetId = snapshot.registry.projectId;
  const rollbackReceiptId = randomUUID();

  const restored = db.transaction(
    // @sync-invariant none:local-only single-project receipt rollback restores the exact before-image rows inside one IMMEDIATE transaction
    (tx) => {
      const existing = tx
        .select({ projectId: projectRegistry.projectId })
        .from(projectRegistry)
        .where(eq(projectRegistry.projectId, targetId))
        .get();
      if (existing) {
        // @sync-invariant none:local-only never overwrite a live project registration during restore
        throw new UnregisterReceiptError(
          'E_PROJECT_ALREADY_REGISTERED',
          `Project ${targetId} is already registered; refusing to overwrite existing row.`,
        );
      }

      tx.insert(projectRegistry).values(snapshot.registry).run();
      for (const loc of snapshot.locations) {
        tx.insert(projectLocations).values(loc).onConflictDoNothing().run();
      }
      for (const gs of snapshot.gitState) {
        tx.insert(projectGitState).values(gs).onConflictDoNothing().run();
      }
      for (const p of snapshot.paths) {
        tx.insert(projectPaths).values(p).onConflictDoNothing().run();
      }
      for (const alias of snapshot.aliases) {
        tx.insert(projectIdAliases).values(alias).onConflictDoNothing().run();
      }

      const counts = {
        registry: 1,
        locations: snapshot.locations.length,
        gitState: snapshot.gitState.length,
        paths: snapshot.paths.length,
        aliases: snapshot.aliases.length,
      };

      tx.insert(nexusAuditLog)
        .values({
          id: rollbackReceiptId,
          action: UNREGISTER_ROLLBACK_ACTION,
          domain: 'nexus',
          operation: 'projects.restore',
          projectHash: snapshot.registry.projectHash,
          projectId: targetId,
          success: 1,
          detailsJson: JSON.stringify({
            rolledBack: receiptId,
            projectId: targetId,
            restored: counts,
          }),
        })
        .run();

      return counts;
    },
    { behavior: 'immediate' },
  );

  return {
    receiptId,
    rollbackReceiptId,
    projectId: targetId,
    restored,
  };
}
