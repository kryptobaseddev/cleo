/**
 * The audit log of `cleo migrate agents-v2`, and the conflicts in it that are
 * still open. `cleo doctor` reports those as a failing check (T1938, T16481).
 *
 * @task T1938
 * @task T16481
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Outcome classification for a single .cant file processed by the walker. */
export type MigrationOutcome = 'registered' | 'skipped' | 'conflict';

/** A single entry in the migration audit log (.cleo/audit/migration-agents-v2.jsonl). */
export interface MigrationAuditEntry {
  /** ISO 8601 timestamp when this entry was written. */
  timestamp: string;
  /** Outcome of processing this agent. */
  type: MigrationOutcome;
  /** Declared agent name extracted from the .cant manifest. */
  agentName: string;
  /** Project-relative file path of the scanned .cant file. */
  filePath: string;
  /** SHA-256 hex digest of the EXISTING registry row (only present for 'conflict'). */
  existingSha256?: string;
  /** SHA-256 hex digest of the file on disk (only present for 'conflict'). */
  newSha256?: string;
  /** Human-readable action taken. */
  action: string;
  /**
   * Stable diagnostic ID consumed by `cleo doctor` to surface unresolved
   * conflicts.
   */
  doctor_diagnostic_id?: string;
}

/** Audit log path, relative to the project root. */
export const AGENT_MIGRATION_AUDIT_LOG = '.cleo/audit/migration-agents-v2.jsonl';

/** Diagnostic ID that marks a content conflict in the audit log. */
export const AGENT_MIGRATION_CONFLICT_ID = 'MIGRATE-AGENTS-V2-CONFLICT';

/**
 * Read the open conflicts from the migration audit log, one per file. The log
 * is append-only, so a conflict is closed by a later `registered` or `skipped`
 * entry for the same file, or when the file is gone.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns The latest conflict entry of every file still in conflict.
 */
export function readMigrationConflicts(projectRoot: string): MigrationAuditEntry[] {
  const auditPath = join(projectRoot, AGENT_MIGRATION_AUDIT_LOG);
  if (!existsSync(auditPath)) return [];

  const open = new Map<string, MigrationAuditEntry>();
  for (const line of readFileSync(auditPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as MigrationAuditEntry;
      if (entry.type !== 'conflict') open.delete(entry.filePath);
      else if (entry.doctor_diagnostic_id === AGENT_MIGRATION_CONFLICT_ID)
        open.set(entry.filePath, entry);
    } catch {
      // Malformed line: skip.
    }
  }
  return [...open.values()].filter((entry) => existsSync(join(projectRoot, entry.filePath)));
}
