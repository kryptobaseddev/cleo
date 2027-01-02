/**
 * System cleanup core module.
 * @task T4783
 */

import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { AdminCleanupResult } from '@cleocode/contracts/operations/admin';
import { pruneAuditLog } from '../audit-prune.js';
import { loadConfig } from '../config.js';
import { CleoError } from '../errors.js';
import { readHeldBackups } from '../store/backup-sidecar.js';

/** Cleanup outcome including backups protected by their contents. */
export interface CleanupResult extends AdminCleanupResult {
  /** Backups old enough to go that stay, because no newer one holds their tasks (T16817). */
  kept?: { id: string; reason: string }[];
}

// SSoT-EXEMPT:engine-migration-T1571
/** Cleanup stale data (sessions, backups, logs). */
export async function cleanupSystem(
  projectRoot: string,
  params: { target: string; olderThan?: string; dryRun?: boolean },
): Promise<CleanupResult> {
  if (!params.target) {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      'target is required (sessions|backups|logs|archive)',
    );
  }

  const cleoDir = join(projectRoot, '.cleo');
  const dryRun = params.dryRun ?? false;
  const items: string[] = [];

  let prunedRows: number | undefined;
  let archivedRows: number | undefined;
  let archivePath: string | undefined;
  let pruneError: AdminCleanupResult['pruneError'];
  const kept: { id: string; reason: string }[] = [];

  switch (params.target) {
    case 'sessions': {
      const sessPath = join(cleoDir, 'sessions.json');
      if (existsSync(sessPath)) {
        try {
          const data = JSON.parse(readFileSync(sessPath, 'utf-8'));
          const sessions = data.sessions ?? [];
          const stale = sessions.filter(
            (s: { status: string; lastActivity?: string; id: string }) => {
              if (s.status !== 'active') return false;
              if (params.olderThan && s.lastActivity) {
                return s.lastActivity < params.olderThan;
              }
              const cutoff = new Date(Date.now() - 86400000).toISOString();
              return s.lastActivity && s.lastActivity < cutoff;
            },
          );
          for (const s of stale) {
            items.push((s as { id: string }).id);
          }
          if (!dryRun && stale.length > 0) {
            const staleIds = new Set(stale.map((s: { id: string }) => s.id));
            data.sessions = sessions.filter((s: { id: string }) => !staleIds.has(s.id));
            writeFileSync(sessPath, JSON.stringify(data, null, 2), 'utf-8');
          }
        } catch {
          // skip
        }
      }
      break;
    }
    case 'backups': {
      const backupBaseDir = join(cleoDir, 'backups');
      if (existsSync(backupBaseDir)) {
        for (const typeDir of readdirSync(backupBaseDir)) {
          const fullDir = join(backupBaseDir, typeDir);
          try {
            const held = readHeldBackups(fullDir);
            for (const file of readdirSync(fullDir)) {
              if (file.endsWith('.meta.json')) {
                const metaFilePath = join(fullDir, file);
                try {
                  const meta = JSON.parse(readFileSync(metaFilePath, 'utf-8'));
                  // T16713: a kept backup stays until it is released.
                  if (meta.pinned === true || held.reason(meta.backupId) !== null) continue;
                  if (params.olderThan && meta.timestamp < params.olderThan) {
                    const last = readdirSync(fullDir)
                      .filter((name) => name.endsWith(`.${meta.backupId}`))
                      .map((name) => held.lastContent(name))
                      .find((reason) => reason !== null);
                    if (last) {
                      kept.push({ id: meta.backupId, reason: last });
                      continue;
                    }
                    items.push(file.replace('.meta.json', ''));
                    if (!dryRun) {
                      unlinkSync(metaFilePath);
                      for (const bf of readdirSync(fullDir)) {
                        // Not `includes`: `<id>-2` is another backup, which may be the one to keep.
                        if (bf.endsWith(`.${meta.backupId}`)) {
                          try {
                            unlinkSync(join(fullDir, bf));
                          } catch {
                            /* skip */
                          }
                        }
                      }
                    }
                  }
                } catch {
                  /* skip */
                }
              }
            }
          } catch {
            /* skip */
          }
        }
      }
      break;
    }
    case 'logs': {
      if (!dryRun) {
        const config = await loadConfig(projectRoot);
        const pruneResult = await pruneAuditLog(cleoDir, config.logging);
        prunedRows = pruneResult.rowsDeleted;
        archivedRows = pruneResult.rowsArchived;
        archivePath = pruneResult.archivePath;
        pruneError = pruneResult.pruneError;
        if (pruneError) break;
      }

      // Remove legacy rotated JSON audit files
      const auditPattern = /^audit-log-.*\.json$/;
      if (existsSync(cleoDir)) {
        for (const file of readdirSync(cleoDir)) {
          if (auditPattern.test(file)) {
            items.push(file);
            if (!dryRun) {
              try {
                unlinkSync(join(cleoDir, file));
              } catch {
                /* skip */
              }
            }
          }
        }
      }
      break;
    }
    default:
      throw new CleoError(ExitCode.INVALID_INPUT, `Invalid cleanup target: ${params.target}`);
  }

  return {
    target: params.target,
    deleted: dryRun ? 0 : items.length,
    items,
    dryRun,
    prunedRows,
    archivedRows,
    archivePath,
    ...(pruneError && { pruneError }),
    ...(kept.length > 0 ? { kept } : {}),
  };
}
