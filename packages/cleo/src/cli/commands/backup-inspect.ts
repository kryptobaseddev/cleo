/**
 * `cleo backup inspect <bundle>` — bundle manifest or exact snapshot observation.
 *
 * Reads the manifest without extracting archived files. Encrypted bundles
 * are authenticated in a private temporary directory before inspection.
 *
 * SDK primitives (tar parsing, encryption detection, hash verification, byte
 * formatting) live in `@cleocode/core/internal` (`backup-inspect.ts`) per the
 * AGENTS.md Package-Boundary Check (T9985 / E8-CLI-LAYERING). This CLI file
 * retains only the orchestrator that wires those primitives to citty, the
 * stdout renderer, and `process.exitCode`.
 *
 * Spec: T311-backup-portability-spec.md §5.3
 *
 * @task T363
 * @task T9985
 * @epic T311
 * @module cli/commands/backup-inspect
 */

import fs from 'node:fs';
import path from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  BackupObservationInspectionError,
  detectEncryption,
  fmtBytes,
  inspectBackupObservation,
  summarizeBundleManifest,
  verifyManifestHash,
} from '@cleocode/core/store/backup-inspect.js';
import { isHumanFormat } from '../format-context.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput, humanLine } from '../renderers/index.js';

// ---------------------------------------------------------------------------
// Report renderer (CLI-bound — uses humanLine)
// ---------------------------------------------------------------------------

/**
 * Renders the structured inspect report to stdout as required by spec §5.3.
 *
 * Lives in the CLI package because it binds to {@link humanLine}; the
 * underlying numeric/string formatting is provided by `fmtBytes` from
 * `@cleocode/core/internal`.
 *
 * @param bundlePath - Path to the bundle file (for display).
 * @param bundleSize - Total byte size of the bundle file on disk.
 * @param encrypted - Whether the bundle is encrypted.
 * @param manifest - Parsed manifest object.
 * @param integrityOk - Result of the manifest hash check.
 * @task T363
 * @epic T311
 */
// cli-boundary-ok: pure stdout renderer using humanLine (CLI-only); no business logic moved
function printInspectReport(
  // cli-boundary-ok: pure stdout renderer; SDK formatting moved to core
  bundlePath: string,
  bundleSize: number,
  encrypted: boolean,
  manifest: Record<string, unknown>,
  integrityOk: boolean,
): void {
  const backup = (manifest['backup'] ?? {}) as Record<string, unknown>;
  const databases = (manifest['databases'] ?? []) as Array<Record<string, unknown>>;
  const jsonFiles = (manifest['json'] ?? []) as Array<Record<string, unknown>>;
  const manifestVersion = (manifest['manifestVersion'] as string | undefined) ?? 'unknown';
  const scope = (backup['scope'] as string | undefined) ?? 'unknown';
  const createdAt = (backup['createdAt'] as string | undefined) ?? 'unknown';
  const createdBy = (backup['createdBy'] as string | undefined) ?? 'unknown';
  const machineFingerprint = (backup['machineFingerprint'] as string | undefined) ?? 'unknown';
  const projectName = (backup['projectName'] as string | undefined) ?? '';
  const projectFingerprint = (backup['projectFingerprint'] as string | null | undefined) ?? null;

  // Determine if source machine matches current machine (best-effort via
  // env vars; we cannot access machine-key here without DB access).
  const machineSame = false; // Conservative: we do not read machine-key in inspect.

  const lines: string[] = [
    `Bundle:         ${bundlePath} (${fmtBytes(bundleSize)})`,
    `Format:         CLEO Backup Bundle v${manifestVersion}`,
    `Scope:          ${scope}`,
    `Created:        ${createdAt} by ${createdBy}`,
    `Encrypted:      ${encrypted ? 'yes' : 'no'}`,
    `Source machine: ${machineFingerprint} (${machineSame ? 'same' : 'different'} as this machine)`,
  ];

  if (projectName) {
    lines.push(
      `Project:        ${projectName}${projectFingerprint ? ` (${projectFingerprint})` : ''}`,
    );
  }

  if (databases.length > 0) {
    lines.push('');
    lines.push('Databases:');
    for (const db of databases) {
      const filename = (db['filename'] as string | undefined) ?? '';
      const basename = path.basename(filename);
      const size = (db['size'] as number | undefined) ?? 0;
      const schemaVersion = (db['schemaVersion'] as string | undefined) ?? 'unknown';
      const rowCounts = (db['rowCounts'] as Record<string, number> | undefined) ?? {};
      const rowSummary = Object.entries(rowCounts)
        .map(([tbl, count]) => `${tbl}: ${count}`)
        .join(', ');
      const rowPart = rowSummary ? `   ${rowSummary}` : '';
      lines.push(
        `  ${basename.padEnd(20)} ${fmtBytes(size).padEnd(10)} schema: ${schemaVersion}${rowPart}`,
      );
    }
  }

  if (jsonFiles.length > 0) {
    lines.push('');
    lines.push('JSON files:');
    for (const jf of jsonFiles) {
      const filename = (jf['filename'] as string | undefined) ?? '';
      const basename = path.basename(filename);
      const size = (jf['size'] as number | undefined) ?? 0;
      lines.push(`  ${basename.padEnd(30)} ${fmtBytes(size)}`);
    }
  }

  lines.push('');
  lines.push(`Manifest integrity: [${integrityOk ? 'OK' : 'TAMPERED'}]`);

  humanLine(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// Main action
// ---------------------------------------------------------------------------

/**
 * Action handler for `cleo backup inspect <bundle>`.
 *
 * Reads `manifest.json` from the bundle (decrypting if
 * `CLEO_BACKUP_PASSPHRASE` is set), verifies the manifest hash, and prints
 * a structured report to stdout. Never writes anything to disk.
 *
 * Exit codes:
 * - `0` — success (including encrypted-only report when no passphrase given)
 * - `4` — bundle file not found
 * - `71` — invalid compression or oversized manifest
 * - `74` — manifest not found inside tarball
 * - `70` — decryption failed (wrong passphrase)
 *
 * @param bundlePath - Path to the `.cleobundle.tar.gz` or
 *   `.enc.cleobundle.tar.gz` file.
 * @task T363
 * @epic T311
 */
async function inspectAction(bundlePath: string): Promise<void> {
  // cli-boundary-ok: orchestrator binds to cliError + process.exitCode; SDK primitives extracted to core
  const resolved = path.resolve(bundlePath);

  if (!fs.existsSync(resolved)) {
    cliError(`Bundle not found: ${bundlePath}`, 4, { name: 'E_NOT_FOUND' });
    process.exitCode = 4;
    return;
  }

  const encrypted = detectEncryption(resolved);

  if (encrypted) {
    const passphrase = process.env['CLEO_BACKUP_PASSPHRASE'];
    if (!passphrase) {
      // Spec §5.3 step 1: report encryption status, exit 0.
      humanLine(
        [
          `Bundle:    ${bundlePath}`,
          'Encrypted: yes',
          '',
          'Bundle is encrypted. Set the CLEO_BACKUP_PASSPHRASE environment variable',
          'to decrypt and inspect the manifest contents.',
          '',
          'Example:',
          `  CLEO_BACKUP_PASSPHRASE=<passphrase> cleo backup inspect ${bundlePath}`,
        ].join('\n'),
      );
      process.exitCode = 0;
      return;
    }

    const { detectBundleFormat } = await import('@cleocode/core/store/portable-bundle-import.js');
    const { decryptBundle, decryptFileStream } = await import(
      '@cleocode/core/store/backup-crypto.js'
    );
    const { allocateScratch, releaseScratch } = await import('@cleocode/core/paths.js');
    const dir = allocateScratch({ owner: 'store/backup-inspect', purpose: 'decrypt' });
    const tmpPath = path.join(dir, 'bundle.tar.gz');
    try {
      try {
        if ((await detectBundleFormat(resolved)) === 'v2') {
          await decryptFileStream(resolved, tmpPath, passphrase);
        } else {
          // Only legacy v1 used the in-memory encrypted format.
          fs.writeFileSync(tmpPath, decryptBundle(fs.readFileSync(resolved), passphrase), {
            mode: 0o600,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        cliError(`Decryption failed: ${msg}`, 70, {
          name: 'E_DECRYPT_FAILED',
          fix: 'Verify CLEO_BACKUP_PASSPHRASE matches the bundle.',
        });
        process.exitCode = 70;
        return;
      }
      await inspectTarball(tmpPath, resolved, encrypted);
    } finally {
      releaseScratch(dir);
    }
    return;
  }

  // Unencrypted bundle — inspect directly.
  await inspectTarball(resolved, resolved, false);
}

/**
 * Reads `manifest.json` from a (possibly decrypted) tar.gz file and prints
 * the formatted inspect report.
 *
 * @param tarPath - Absolute path to the `.tar.gz` file to read.
 * @param displayPath - Path shown in the report (original bundle path).
 * @param encrypted - Whether the original bundle was encrypted.
 * @task T363
 * @epic T311
 */
async function inspectTarball(
  // cli-boundary-ok: tar/manifest parsing now imported from core; this is the CLI wrapper
  tarPath: string,
  displayPath: string,
  encrypted: boolean,
): Promise<void> {
  const { hasGzipHeader, readBundleManifest } = await import(
    '@cleocode/core/store/portable-bundle-import.js'
  );
  const maxMiB = 128;
  let manifestContent: string | null;
  try {
    if (!hasGzipHeader(tarPath)) throw new Error('not a gzip bundle');
    manifestContent = await readBundleManifest(tarPath, maxMiB * 1024 * 1024);
  } catch (err) {
    const { PortableBundleError } = await import('@cleocode/core/store/portable-bundle.js');
    if (err instanceof PortableBundleError) {
      cliError(err.message, err.exitCode, {
        name: err.code,
        fix: `Inspect a bundle with a manifest of at most ${maxMiB} MiB. Export fewer projects or files together.`,
      });
      process.exitCode = err.exitCode;
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    cliError(`Failed to decompress bundle: ${msg}`, 71, { name: 'E_DECOMPRESS_FAILED' });
    process.exitCode = 71;
    return;
  }

  if (!manifestContent) {
    cliError('manifest.json not found in bundle', 74, { name: 'E_MANIFEST_MISSING' });
    process.exitCode = 74;
    return;
  }

  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(manifestContent) as Record<string, unknown>;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
      throw new Error('Expected a manifest object');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    cliError(`Failed to parse manifest.json: ${msg}`, 71, { name: 'E_MANIFEST_PARSE' });
    process.exitCode = 71;
    return;
  }

  const integrityOk = verifyManifestHash(manifestContent, manifest);

  const stat = fs.statSync(displayPath);
  if (manifest['format'] === 'cleo-portable-bundle' || !isHumanFormat()) {
    cliOutput(
      {
        ...summarizeBundleManifest(manifest),
        size: stat.size,
        encrypted,
        manifestHashMatches: integrityOk,
      },
      { command: 'backup', operation: 'backup.inspect' },
    );
  } else printInspectReport(displayPath, stat.size, encrypted, manifest, integrityOk);
  process.exitCode = 0;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/**
 * Resolve a user-supplied snapshot path with its DIRECTORY canonicalised.
 *
 * The core rejects any path whose realpath differs from itself, so on macOS
 * every snapshot under /tmp, /var or $TMPDIR (symlinks into /private) was
 * refused as a "symlink". Only the parent is resolved: a symlinked snapshot
 * file itself still reaches the core unchanged and is still rejected.
 *
 * @param input - Path as typed by the user.
 * @returns Absolute path with a canonical parent directory.
 */
function resolveSnapshotPath(input: string): string {
  const absolute = path.resolve(input);
  try {
    return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  } catch {
    // Missing parent: let the core report the source failure itself.
    return absolute;
  }
}

/**
 * `cleo backup inspect <bundle>` subcommand definition for citty.
 *
 * Stream-reads `manifest.json` from a `.cleobundle.tar.gz` (or encrypted
 * `.enc.cleobundle.tar.gz`) and prints a structured report without extracting
 * or modifying source content. With --record-id, delegates to the canonical
 * private-copy snapshot inspector and returns scoped provenance/diagnostics.
 *
 * Imported by `backup.ts` and mounted under `subCommands.inspect`.
 *
 * @task T363
 * @epic T311
 */
export const backupInspectSubCommand = defineCommand({
  meta: {
    name: 'inspect',
    description: 'Inspect a bundle manifest or an exact observation in a read-only SQLite snapshot',
  },
  args: {
    bundle: {
      type: 'positional',
      description: 'Path to a backup bundle, or SQLite snapshot when --record-id is supplied',
      required: true,
    },
    'record-id': {
      type: 'string',
      description: 'Exact observation ID to inspect in the supplied SQLite snapshot',
    },
    'expected-project-id': {
      type: 'string',
      description: 'Expected stable identity; absent historical provenance remains unknown',
    },
    label: {
      type: 'string',
      description: 'Advisory original snapshot label; does not establish ownership',
    },
    'max-snapshot-bytes': {
      type: 'string',
      description: 'Positive integer source byte ceiling (default 512 MiB, maximum 1 GiB)',
    },
    'max-payload-bytes': {
      type: 'string',
      description: 'Positive integer payload byte ceiling (default 1 MiB, maximum 16 MiB)',
    },
    json: { type: 'boolean', description: 'Output structured JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }) {
    const recordId = args['record-id'];
    if (recordId === undefined) {
      if (
        [
          args['expected-project-id'],
          args.label,
          args['max-snapshot-bytes'],
          args['max-payload-bytes'],
        ].some((value) => value !== undefined)
      ) {
        cliError(
          'Snapshot inspection flags require --record-id.',
          ExitCode.VALIDATION_ERROR,
          { name: 'E_BACKUP_INSPECT_INVALID_INPUT' },
          { operation: 'backup.inspect' },
        );
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }
      await inspectAction(args.bundle);
      return;
    }
    try {
      const result = await inspectBackupObservation({
        snapshotPath: resolveSnapshotPath(args.bundle),
        recordId,
        expectedProjectId: args['expected-project-id'],
        label: args.label,
        maxSnapshotBytes:
          args['max-snapshot-bytes'] === undefined ? undefined : Number(args['max-snapshot-bytes']),
        maxPayloadBytes:
          args['max-payload-bytes'] === undefined ? undefined : Number(args['max-payload-bytes']),
      });
      cliOutput(result, { command: 'backup', operation: 'backup.inspect' });
    } catch (error) {
      cliError(
        error instanceof Error ? error.message : String(error),
        ExitCode.VALIDATION_ERROR,
        {
          name:
            error instanceof BackupObservationInspectionError
              ? `E_BACKUP_INSPECT_${error.code}`
              : 'E_BACKUP_INSPECT_FAILED',
        },
        { operation: 'backup.inspect' },
      );
      process.exitCode = ExitCode.VALIDATION_ERROR;
    }
  },
});
