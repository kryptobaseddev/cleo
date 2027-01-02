/**
 * Doctor check: when a syncing store last got a full copy in the cloud (T16874).
 *
 * @module doctor/cloud-copy
 * @task T16874
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudVaultScope } from '@cleocode/contracts';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { AUTOMATIC_COPIES_LOCKED, cloudCopyWarning, readCopyState } from '../cloud/daily-copy.js';
import { readNexusProjectLink } from '../cloud/nexus-link-file.js';
import { getCleoHome } from '../paths.js';
import { openCleoDbSnapshot } from '../store/open-cleo-db.js';
import { isSyncFlagOn } from '../store/sync/flags.js';
import type { CheckResult } from '../validation/doctor/checks.js';

/** Whether a store sends its changes, read only. One that is absent or unreadable does not. */
function syncs(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  try {
    const snap = openCleoDbSnapshot(dbPath, { readOnly: true, applyPragmas: false });
    try {
      return isSyncFlagOn(snap.db, 'sync.push');
    } finally {
      snap.close();
    }
  } catch {
    return false;
  }
}

/**
 * Report the last full copy of the project and of the system level, from this computer's records.
 *
 * @param projectRoot - Project root.
 * @param locked - Whether automatic copies are locked; see {@link AUTOMATIC_COPIES_LOCKED}.
 * @returns `warning` when a syncing store has none that is known here, or the last one failed.
 */
export function checkCloudCopies(
  projectRoot: string,
  locked: boolean = AUTOMATIC_COPIES_LOCKED,
): CheckResult {
  const home = getCleoHome();
  const api = process.env['CLEO_NEXUS_API_URL'] ?? NEXUS_DEFAULT_API_URL;
  const stores: [CloudVaultScope, string, boolean][] = [
    [
      'project',
      projectRoot,
      readNexusProjectLink(projectRoot, api) !== null && syncs(join(projectRoot, '.cleo/cleo.db')),
    ],
    ['global', home, syncs(join(home, 'cleo.db'))],
  ];
  const lines: string[] = [];
  const warnings: string[] = [];
  const details: Record<string, string | null> = {};
  for (const [scope, root, on] of stores) {
    if (!on) continue;
    const state = readCopyState({ scope, root }, home);
    details[scope] = state.copyAt ?? null;
    lines.push(
      `${scope === 'global' ? 'system level' : 'project'}: ${state.copyAt ?? 'none known here'}`,
    );
    const warning = cloudCopyWarning(scope, state, locked);
    if (warning) warnings.push(warning.message);
  }
  const base = { id: 'cloud_full_copy', category: 'configuration' as const, details };
  if (lines.length === 0)
    return { ...base, status: 'passed', message: 'Nothing here syncs to the cloud', fix: null };
  const message = `Last full copy in the cloud, ${lines.join('; ')}`;
  return warnings.length > 0
    ? {
        ...base,
        status: 'warning',
        message: `${message}. ${warnings.join('. ')}`,
        fix: 'cleo cloud push',
      }
    : { ...base, status: 'passed', message, fix: null };
}
