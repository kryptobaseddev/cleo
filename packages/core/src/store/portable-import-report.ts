/** Private, lossless CLI receipts for large portable imports (T15900). */
import { hash, randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { PortableImportResult } from '@cleocode/contracts';
import { getCleoHome } from '../paths.js';
import { atomicWrite } from './atomic.js';

/**
 * Keep small reports inline. Summarize only after saving the exact JSON under
 * the device's local backups, which portable exports exclude.
 *
 * @param result - Placement and verification evidence from the original import.
 * @returns The report, or totals and a path to all original fields.
 */
export async function projectPortableImport(result: PortableImportResult) {
  const json = JSON.stringify(result);
  const bytes = Buffer.byteLength(json);
  if (bytes <= 8192) return result;

  let path: string;
  try {
    const dir = join(getCleoHome(), 'backups');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) {
      // @sync-invariant none:local-only A private restore receipt cannot follow a linked backup directory.
      throw new Error('Unsafe backup directory');
    }
    path = join(dir, `import-${randomUUID()}.json`);
    await atomicWrite(path, json, { mode: 0o600 });
  } catch {
    // The import already wrote data. Never turn a receipt failure into a reason to retry it.
    return {
      receiptError:
        'Could not save a private receipt. Retain this full report. Do not repeat the import.',
      ...result,
    };
  }

  const registry = {
    registered: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    'not-in-registry': 0,
  };
  const totals = {
    sections: result.sections.length,
    filesWritten: 0,
    databasesWritten: 0,
    tablesCompared: 0,
    mismatches: 0,
    hashesCompared: 0,
    hashSkipped: 0,
    hashMismatches: 0,
    legacyProjects: 0,
    rewritten: 0,
    leftUnderOldRoot: 0,
    leftOutsideRoot: 0,
    rewrittenTargetMissing: 0,
    requiresReentry: result.requiresReentry.length,
    credentialsRestored: result.credentials?.restored.length ?? 0,
    credentialsToReenter: result.credentials?.reentry.length ?? 0,
  };
  for (const section of result.sections) {
    for (const key of [
      'filesWritten',
      'databasesWritten',
      'tablesCompared',
      'hashesCompared',
    ] as const)
      totals[key] += section[key];
    for (const key of ['mismatches', 'hashSkipped', 'hashMismatches'] as const)
      totals[key] += section[key].length;
    if (section.unmigratedLegacyData?.detected) totals.legacyProjects++;
    if (section.registry) registry[section.registry.status]++;
    for (const key of [
      'rewritten',
      'leftUnderOldRoot',
      'leftOutsideRoot',
      'rewrittenTargetMissing',
    ] as const) {
      for (const finding of section.relocation?.[key] ?? []) totals[key] += finding.count;
    }
  }
  return {
    scope: result.scope,
    lossless: result.lossless,
    secretsIncluded: result.secretsIncluded,
    ...(registry.failed && { registrationFailed: true as const }),
    registry,
    totals,
    receipt: { path, bytes, sha256: hash('sha256', json) },
    next: 'Read receipt.path as JSON for exact sections, registry details and credential remedies. Do not repeat the import.',
  };
}
