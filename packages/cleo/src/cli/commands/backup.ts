/**
 * CLI backup command — add, list, export, import, and inspect backups.
 *
 * @task T4454
 * @task T4903
 * @task T306 — added --global flag to backup add; --scope filter to backup list (epic T299)
 * @task T359 — added `cleo backup export` subcommand (epic T311)
 * @task T361 — added `cleo backup import` subcommand with A/B restore and conflict report (epic T311)
 * @task T363 — added `backup inspect` subcommand (epic T311)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { PortableImportResult } from '@cleocode/contracts';
import { resolveErrorRecovery } from '@cleocode/core/errors';
import { defineCommand } from 'citty';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { allowsCompactProjection } from '../field-context.js';
import { isSubCommandDispatch } from '../lib/subcommand-guard.js';
import {
  CLEO_DIR_NAME,
  CLI_GLOBAL_BACKUP_FILES,
  CLI_PROJECT_BACKUP_FILES,
  CONFIG_JSON,
  PROJECT_INFO_JSON,
  RESTORE_CONFLICTS_MD,
  RESTORE_IMPORTED_SUBDIR,
} from '../paths.js';
import { cliError, cliOutput, humanInfo } from '../renderers/index.js';
import { backupInspectSubCommand } from './backup-inspect.js';
import { backupRecoverSubCommand } from './backup-recover.js';
import { backupVerifySubCommand } from './backup-verify.js';

// ---------------------------------------------------------------------------
// Internal helper — passphrase prompt (TTY only; agents use env var)
// ---------------------------------------------------------------------------

/**
 * Prompt for a passphrase on stdin (TTY) without echoing input.
 *
 * Agents MUST set `CLEO_BACKUP_PASSPHRASE` instead of relying on this prompt
 * because they typically run without a TTY.
 *
 * @returns The trimmed passphrase string entered by the user.
 * @throws {Error} When stdin is not a TTY (non-interactive / agent context).
 *
 * @task T359
 * @epic T311
 */
async function promptPassphrase(): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      'Cannot prompt for passphrase: stdin is not a TTY. ' +
        'Set the CLEO_BACKUP_PASSPHRASE environment variable for non-interactive use.',
    );
  }
  return new Promise<string>((resolve) => {
    // Interactive TTY-only passphrase prompt — must reach the user regardless of
    // --json/--quiet because the function early-returns on !isTTY. Agents set
    // CLEO_BACKUP_PASSPHRASE instead. raw-cr-allowed.
    process.stdout.write('Passphrase: ');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('', (answer: string) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

/**
 * `cleo backup add` — snapshot all CLEO data files.
 *
 * Also aliased as `cleo backup create` via the duplicate `subCommands.create`
 * key on the root backup command.
 *
 * @task T306
 * @task T13724 — exposed `--note` (createBackup already accepted it; only the
 *   CLI surface was missing).
 * @epic T299
 */
const addCommand = defineCommand({
  meta: {
    name: 'add',
    description:
      'Add a new backup of all CLEO data files (backup create is an alias for backup add)',
  },
  args: {
    destination: {
      type: 'string',
      description:
        'Write the backup into this directory (global copy under <dir>/global) instead of the rotating backup dirs; it never rotates or is rotated (T13209)',
    },
    note: {
      type: 'string',
      description: 'Attach a human-readable note to the backup (recorded in the meta sidecar)',
    },
    keep: {
      type: 'string',
      description:
        'Keep this backup from every rotation until cleo backup release, and say why (T16713)',
    },
    global: {
      type: 'boolean',
      description:
        'Also back up the global store (<CLEO_HOME>/cleo.db: global brain, nexus, agent registry); restore it with cleo restore backup --scope global --id <id>',
    },
  },
  async run({ args }) {
    if (args.keep !== undefined && args.keep.trim() === '') {
      cliError('--keep needs the reason why the backup is kept', 6, { name: 'E_VALIDATION' });
      process.exitCode = 6;
      return;
    }
    await dispatchFromCli(
      'mutate',
      'admin',
      'backup',
      {
        type: 'snapshot',
        note: args.note ?? (args.destination ? `destination:${args.destination}` : undefined),
        includeGlobal: args.global === true,
        ...(args.keep !== undefined ? { keep: args.keep } : {}),
        ...(typeof args.destination === 'string' ? { destination: args.destination } : {}),
      },
      { command: 'backup' },
    );
  },
});

/** The arguments `cleo backup keep` and `cleo backup release` share. */
const keepArgs = {
  id: {
    type: 'positional',
    description: 'Backup id, as cleo backup list shows it',
    required: true,
  },
  reason: { type: 'string', description: 'Why', required: true },
  scope: {
    type: 'string',
    description: 'project (default) or global: which store the backup is of',
    default: 'project',
  },
} as const;

/** Dispatch `keep` or `release` of one backup (T16713). */
async function dispatchKeep(
  action: 'keep' | 'release',
  args: { id: string; reason: string; scope: string },
): Promise<void> {
  await dispatchFromCli(
    'mutate',
    'admin',
    'backup',
    { action, backupId: args.id, reason: args.reason, scope: args.scope },
    { command: 'backup' },
  );
}

/**
 * `cleo backup keep <id> --reason "<why>"` — keep a backup from every rotation.
 *
 * @task T16713
 */
const keepCommand = defineCommand({
  meta: {
    name: 'keep',
    description: 'Keep a backup from every rotation until cleo backup release',
  },
  args: keepArgs,
  async run({ args }) {
    await dispatchKeep('keep', args);
  },
});

/**
 * `cleo backup release <id> --reason "<why>"` — give a kept backup back to the rotation.
 *
 * @task T16713
 */
const releaseCommand = defineCommand({
  meta: {
    name: 'release',
    description: 'Give a kept backup back to the rotation; deletes nothing itself',
  },
  args: keepArgs,
  async run({ args }) {
    await dispatchKeep('release', args);
  },
});

/**
 * `cleo backup list` — list available backups.
 *
 * @task T306
 * @epic T299
 */
const listCommand = defineCommand({
  meta: {
    name: 'list',
    description: 'List available backups',
  },
  args: {
    scope: {
      type: 'string',
      description: 'Filter by backup scope: project, global, or all (default: all)',
      default: 'all',
    },
    rotation: {
      type: 'boolean',
      description:
        'Preview the backup byte cap: every snapshot set it would remove, with its covering snapshot per store role. Read-only (T14278)',
      default: false,
    },
  },
  async run({ args }) {
    if (args.rotation === true) {
      // T14278: a read-only plan of the byte cap the next snapshot applies.
      const [{ getProjectRoot }, { resolveStoreCleoDir }, { applyBackupByteCap }] =
        await Promise.all([
          import('@cleocode/core/project-scope'),
          import('@cleocode/core/paths.js'),
          import('@cleocode/core/store/backup-sidecar'),
        ]);
      const backupDir = path.join(resolveStoreCleoDir(getProjectRoot()), 'backups', 'sqlite');
      const plan = fs.existsSync(backupDir)
        ? applyBackupByteCap(backupDir, { dryRun: true })
        : null;
      if (plan === null) {
        cliError(`No byte cap could be computed for ${backupDir} (no store or no backups).`, 1);
        process.exit(1);
        return;
      }
      cliOutput(
        { backupDir, ...plan },
        {
          command: 'backup',
          operation: 'backup.rotation',
          message:
            `Byte cap ${plan.maxBytes} bytes; ${plan.totalBefore} now. Would remove ` +
            `${plan.removed.length} set(s) (${plan.totalBefore - plan.totalAfter} bytes)` +
            (plan.kept.length > 0 ? `; ${plan.kept.length} older set(s) kept with a reason.` : '.'),
        },
      );
      return;
    }
    const scope = args.scope || 'all';
    await dispatchFromCli(
      'query',
      'admin',
      'backup',
      {
        type: 'list',
        scope,
      },
      { command: 'backup' },
    );
  },
});

/**
 * `cleo backup export <name>` — export CLEO state to a portable bundle (manifest v2).
 *
 * Delegates to `exportPortableBundle` in `@cleocode/core`. Scopes: `project`
 * (this project's `.cleo/`), `global` (CLEO home + config home), `all`
 * (both), `machine` (global + every registered live project, temp paths
 * skipped). A missing primary store fails the export — it never reports
 * success for an empty bundle. When `--encrypt` is requested the passphrase
 * is read from `CLEO_BACKUP_PASSPHRASE` or prompted on a TTY; only encrypted
 * bundles carry secrets.
 *
 * @task T359
 * @task T12318
 * @epic T311
 */
const exportCommand = defineCommand({
  meta: {
    name: 'export',
    description:
      'Export CLEO state to a portable .cleobundle.tar.gz (scopes: project | global | all | machine)',
  },
  args: {
    name: {
      type: 'positional',
      description: 'Bundle name (used as filename stem)',
      required: true,
    },
    scope: {
      type: 'string',
      description: 'project | global | all | machine',
      default: 'project',
    },
    encrypt: {
      type: 'boolean',
      description:
        'Encrypt bundle with passphrase (AES-256-GCM via scrypt); required to carry secrets',
    },
    out: {
      type: 'string',
      description: 'Output bundle path (default: ./<name>[.enc].cleobundle.tar.gz)',
    },
  },
  async run({ args }): Promise<void> {
    const scope = args.scope;
    if (scope !== 'project' && scope !== 'global' && scope !== 'all' && scope !== 'machine') {
      cliError(`--scope must be project, global, all or machine (got "${scope}")`, 6, {
        name: 'E_VALIDATION',
      });
      process.exitCode = 6;
      return;
    }
    const { exportPortableBundle } = await import('@cleocode/core/store/portable-bundle.js');
    const { getProjectRoot } = await import('@cleocode/core');
    const passphrase = args.encrypt === true ? await resolvePassphrase() : undefined;
    if (args.encrypt === true && passphrase === undefined) return;
    const encSuffix = args.encrypt === true ? 'enc.' : '';
    try {
      const result = await exportPortableBundle({
        scope,
        projectRoot: scope === 'project' || scope === 'all' ? getProjectRoot() : undefined,
        outputPath: args.out ?? `./${args.name}.${encSuffix}cleobundle.tar.gz`,
        encrypt: args.encrypt === true,
        passphrase,
        label: args.name,
      });
      cliOutput(result, { command: 'backup', operation: 'backup.export' });
      humanInfo(`Bundle written to ${result.bundlePath} (${result.size} bytes)`);
      humanInfo(result.memory.notice);
    } catch (err) {
      await reportBundleError(err, 'E_EXPORT_FAILED');
    }
  },
});

/**
 * `cleo backup import <bundle>` — import a `.cleobundle.tar.gz` into the current project.
 *
 * Flow (spec §5.2):
 *   1. Pre-check for existing live data files (unless --force).
 *   2. Detect encryption from bundle header bytes.
 *   3. Unpack + verify all 6 integrity layers via `unpackBundle`.
 *   4. Copy DBs atomically to target paths; clear WAL sidecars.
 *   5. Run A/B regenerate-and-compare for each JSON file.
 *   6. Write .cleo/restore-conflicts.md.
 *   7. Move raw imported JSON files to .cleo/restore-imported/.
 *   8. Log completion.
 *
 * @task T361
 * @epic T311
 */
const importCommand = defineCommand({
  meta: {
    name: 'import',
    description: 'Import a .cleobundle.tar.gz into the current project (and/or global tier)',
  },
  args: {
    bundle: {
      type: 'positional',
      description: 'Path to the .cleobundle.tar.gz file',
      required: true,
    },
    force: {
      type: 'boolean',
      description: 'Overwrite existing live data at target without aborting',
    },
    target: {
      type: 'string',
      description:
        'Portable bundles: place a single-project bundle at this project root (paths are relocated)',
    },
    map: {
      type: 'string',
      description:
        'Portable bundles: rewrite project paths <oldPrefix>=<newPrefix> (repeatable; longest prefix wins)',
    },
    'confirm-owner-store': {
      type: 'boolean',
      description:
        "From inside a git worktree: allow overwriting the owning project's LIVE store (refused without it)",
      default: false,
    },
  },
  async run({ args, rawArgs }): Promise<void> {
    const bundlePath = args.bundle;
    const confirmOwnerStore = args['confirm-owner-store'] === true;
    const { detectBundleFormat } = await import('@cleocode/core/store/portable-bundle-import.js');
    if ((await detectBundleFormat(bundlePath)) === 'v2') {
      await portableImport(
        bundlePath,
        args.target,
        collectFlagValues(rawArgs, 'map'),
        args.force,
        confirmOwnerStore,
      );
      return;
    }
    const { getProjectRoot, getCleoHome, getCleoVersion } = await import('@cleocode/core');
    const { BundleError, cleanupStaging, unpackBundle } = await import(
      '@cleocode/core/store/backup-unpack.js'
    );
    const { regenerateConfigJson, regenerateProjectContextJson, regenerateProjectInfoJson } =
      await import('@cleocode/core/store/regenerators.js');
    const { regenerateAndCompare } = await import('@cleocode/core/store/restore-json-merge.js');
    const { buildConflictReport, writeConflictReport } = await import(
      '@cleocode/core/store/restore-conflict-report.js'
    );

    const projectRoot = getProjectRoot();

    // T12708: a legacy import replaces the project's whole store.
    const { assertOwnerStoreRewriteConfirmed } = await import(
      '@cleocode/core/store/worktree-isolation-guard.js'
    );
    try {
      assertOwnerStoreRewriteConfirmed('backup import', path.join(projectRoot, '.cleo'), {
        cwd: process.cwd(),
        confirmOwnerStore,
      });
    } catch (err) {
      await reportBundleError(err, 'E_IMPORT_FAILED');
      return;
    }

    // -----------------------------------------------------------------------
    // Step 1: Pre-check existing data (skip when --force)
    // -----------------------------------------------------------------------
    if (args.force !== true) {
      const existing = checkForExistingData(projectRoot, getCleoHome());
      if (existing.length > 0) {
        // T14867: no fix. Agents run a fix verbatim, and no single command
        // here protects every store the import replaces (`cleo backup add`
        // does not capture all of them, and exits 0 when a capture fails), so
        // the message names the data at risk and the manual steps instead.
        writeBackupError(
          78,
          'E_DATA_EXISTS',
          `Target has existing data that this import would overwrite and that no automatic snapshot fully covers: ${existing.join(', ')}. ` +
            'To import anyway, stop every cleo process, copy each of those files (with any -wal/-shm file beside it) somewhere outside .cleo/ and the CLEO home, ' +
            'check every copy exists and is non-empty, then rerun this import with --force. ' +
            'Without --force nothing is changed.',
        );
        process.exitCode = 78;
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Step 2: Detect encryption from bundle header
    // -----------------------------------------------------------------------
    let passphrase: string | undefined;
    if (isBundleEncrypted(bundlePath)) {
      passphrase = process.env['CLEO_BACKUP_PASSPHRASE'];
      if (!passphrase) {
        try {
          passphrase = await promptPassphrase();
        } catch (promptErr) {
          const msg = promptErr instanceof Error ? promptErr.message : String(promptErr);
          writeBackupError(6, undefined, msg);
          process.exitCode = 6;
          return;
        }
      }
    }

    // -----------------------------------------------------------------------
    // Step 3: Unpack + verify (layers 1–6 delegated to unpackBundle)
    // -----------------------------------------------------------------------
    let result: Awaited<ReturnType<typeof unpackBundle>>;
    try {
      result = await unpackBundle({ bundlePath, passphrase });
    } catch (err) {
      if (err instanceof BundleError) {
        writeBackupError(err.code, err.codeName, err.message);
        process.exitCode = err.code;
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      writeBackupError(1, undefined, message);
      process.exitCode = 1;
      return;
    }

    const { stagingDir, manifest, warnings } = result;

    try {
      // -----------------------------------------------------------------------
      // Step 4: Atomic DB restore — copy + clear WAL sidecars
      // -----------------------------------------------------------------------
      for (const dbEntry of manifest.databases) {
        const src = path.join(stagingDir, dbEntry.filename);
        if (!fs.existsSync(src)) continue;
        const dst = resolveDbTarget(projectRoot, dbEntry.name, getCleoHome());
        fs.mkdirSync(path.dirname(dst), { recursive: true });

        // Atomic: write to tmp then rename
        const tmpDst = `${dst}.import-tmp-${Date.now()}`;
        fs.copyFileSync(src, tmpDst);
        fs.renameSync(tmpDst, dst);

        // Clear stale WAL sidecars
        for (const sidecar of [`${dst}-wal`, `${dst}-shm`]) {
          if (fs.existsSync(sidecar)) {
            try {
              fs.unlinkSync(sidecar);
            } catch {
              // best-effort
            }
          }
        }
      }

      // -----------------------------------------------------------------------
      // Step 5: A/B regenerate-and-compare for JSON files
      // -----------------------------------------------------------------------
      const jsonReports: Array<ReturnType<typeof regenerateAndCompare>> = [];

      for (const jsonEntry of manifest.json) {
        const importedPath = path.join(stagingDir, jsonEntry.filename);
        if (!fs.existsSync(importedPath)) continue;

        const imported: unknown = JSON.parse(fs.readFileSync(importedPath, 'utf-8'));

        // manifest json filenames may include a path prefix (e.g. "json/config.json").
        // Extract only the basename to match the FilenameForRestore constraint.
        const basename = path.basename(jsonEntry.filename) as
          | typeof CONFIG_JSON
          | typeof PROJECT_INFO_JSON
          | 'project-context.json';

        let localGenerated: unknown;
        if (basename === CONFIG_JSON) {
          localGenerated = regenerateConfigJson(projectRoot).content;
        } else if (basename === PROJECT_INFO_JSON) {
          localGenerated = regenerateProjectInfoJson(projectRoot).content;
        } else {
          localGenerated = regenerateProjectContextJson(projectRoot).content;
        }

        const report = regenerateAndCompare({
          filename: basename,
          imported,
          localGenerated,
        });
        jsonReports.push(report);

        // Write the applied merge to disk (always to .cleo/<basename>)
        const targetPath = path.join(projectRoot, CLEO_DIR_NAME, basename);
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, JSON.stringify(report.applied, null, 2), 'utf-8');
      }

      // -----------------------------------------------------------------------
      // Step 6: Write .cleo/restore-conflicts.md
      // -----------------------------------------------------------------------
      const cleoVersion = getCleoVersion();
      const conflictMd = buildConflictReport({
        reports: jsonReports,
        bundlePath,
        sourceMachineFingerprint: manifest.backup.machineFingerprint,
        targetMachineFingerprint: sha256OfMachineKey(getCleoHome()),
        cleoVersion,
        schemaWarnings: warnings.map((w) => ({
          db: w.db,
          bundleVersion: w.bundleVersion,
          localVersion: w.localVersion,
          severity: w.severity,
        })),
      });
      writeConflictReport(projectRoot, conflictMd);

      // -----------------------------------------------------------------------
      // Step 7: Move raw imported JSON files to .cleo/restore-imported/
      // -----------------------------------------------------------------------
      const importedDir = path.join(projectRoot, CLEO_DIR_NAME, RESTORE_IMPORTED_SUBDIR);
      fs.mkdirSync(importedDir, { recursive: true });
      for (const jsonEntry of manifest.json) {
        const src = path.join(stagingDir, jsonEntry.filename);
        if (!fs.existsSync(src)) continue;
        // Preserve the bundle-relative path inside restore-imported/ so that
        // multiple imports with different prefixes do not collide.
        const dst = path.join(importedDir, jsonEntry.filename);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }

      // -----------------------------------------------------------------------
      // Step 8: Log completion
      // -----------------------------------------------------------------------
      const totalConflicts = jsonReports.reduce((sum, r) => sum + r.conflictCount, 0);
      const conflictReportPath = path.join(projectRoot, CLEO_DIR_NAME, RESTORE_CONFLICTS_MD);

      cliOutput(
        {
          imported: bundlePath,
          dbsRestored: manifest.databases.length,
          jsonReports: jsonReports.map((r) => ({
            filename: r.filename,
            conflicts: r.conflictCount,
          })),
          totalConflicts,
          conflictReportPath,
        },
        { command: 'backup', operation: 'backup.import' },
      );

      if (totalConflicts > 0) {
        humanInfo(
          `Restore complete with ${totalConflicts} unresolved conflict(s). ` +
            `Run 'cleo restore finalize' after resolving ${conflictReportPath}`,
        );
      } else {
        humanInfo(`Restore complete. Review ${conflictReportPath} for details.`);
      }
    } catch (restoreErr) {
      // Surface mid-restore errors with exit code 79 (E_RESTORE_PARTIAL)
      const message = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
      writeBackupError(79, 'E_RESTORE_PARTIAL', message);
      process.exitCode = 79;
    } finally {
      // Always clean up staging dir regardless of success or failure
      cleanupStaging(stagingDir);
    }
  },
});

// ---------------------------------------------------------------------------
// Root backup command
// ---------------------------------------------------------------------------

/**
 * Write a `cleo backup import` error envelope to stderr, carrying `retryable`
 * and `fix` like every other CLI JSON error (T14867 AC1). The stream stays
 * stderr, where this command has always written its errors.
 *
 * @param code - Exit code of the refusal.
 * @param codeName - Symbolic error code, when the refusal has one.
 * @param message - What went wrong.
 * @param fix - The exact next command; omitted, it resolves from the code tables or `null`.
 */
function writeBackupError(
  code: number,
  codeName: string | undefined,
  message: string,
  fix?: string,
): void {
  const recovery = resolveErrorRecovery({ code, codeName, fix });
  process.stderr.write(
    JSON.stringify({
      success: false,
      error: {
        code,
        ...(codeName !== undefined ? { codeName } : {}),
        message,
        retryable: recovery.retryable,
        fix: recovery.fix,
      },
    }) + '\n',
  );
}

/**
 * Root backup command group — add, list, export, import, and inspect backups.
 *
 * The `create` key duplicates `add` to preserve backward-compatible alias behaviour.
 * The `bak` key provides the top-level alias.
 *
 * Default action (no subcommand): snapshot all CLEO data files.
 *
 * @task T4454
 * @task T4903
 */
export const backupCommand = defineCommand({
  meta: {
    name: 'backup',
    description: 'Add backup of todo files or list available backups',
  },
  subCommands: {
    add: addCommand,
    // 'create' is an alias for 'add' (citty duplicate-key pattern)
    create: addCommand,
    list: listCommand,
    keep: keepCommand,
    release: releaseCommand,
    export: exportCommand,
    import: importCommand,
    inspect: backupInspectSubCommand,
    recover: backupRecoverSubCommand,
    verify: backupVerifySubCommand,
  },
  async run({ cmd, rawArgs }) {
    // Parent run() fires after subcommand per citty@0.2.x — skip default
    // dispatch so `cleo backup list` doesn't also run `backup add`. T1187-followup.
    if (isSubCommandDispatch(rawArgs, cmd.subCommands)) return;
    await dispatchFromCli('mutate', 'admin', 'backup', {}, { command: 'backup' });
  },
});

// ---------------------------------------------------------------------------
// T12318 portable-bundle helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the bundle passphrase from `CLEO_BACKUP_PASSPHRASE` or a TTY prompt.
 * Emits a LAFS error and sets the exit code when none is available.
 *
 * @returns The passphrase, or undefined after reporting the failure.
 *
 * @task T12318
 */
async function resolvePassphrase(): Promise<string | undefined> {
  let passphrase = process.env['CLEO_BACKUP_PASSPHRASE'];
  if (!passphrase) {
    try {
      passphrase = await promptPassphrase();
    } catch (promptErr) {
      passphrase = undefined;
      cliError(promptErr instanceof Error ? promptErr.message : String(promptErr), 6, {
        name: 'E_PASSPHRASE_REQUIRED',
      });
    }
  }
  if (!passphrase) {
    if (process.exitCode === undefined) cliError('a passphrase is required', 6);
    process.exitCode = 6;
    return undefined;
  }
  return passphrase;
}

/**
 * Collect every value of a repeatable `--<flag> <v>` / `--<flag>=<v>` option.
 *
 * @param rawArgs - Raw argv of the subcommand.
 * @param flag - Flag name without dashes.
 * @returns Values in order.
 *
 * @task T12318
 */
function collectFlagValues(rawArgs: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] ?? '';
    if (arg === `--${flag}` && i + 1 < rawArgs.length) values.push(rawArgs[++i] ?? '');
    else if (arg.startsWith(`--${flag}=`)) values.push(arg.slice(flag.length + 3));
  }
  return values;
}

/**
 * Import a portable (manifest v2) bundle and emit the per-section report.
 * Exits non-zero on any integrity failure or row-count mismatch.
 *
 * @param bundlePath - Bundle file.
 * @param target - Optional single-project destination root.
 * @param mapValues - Raw `--map` values.
 * @param force - Overwrite existing live data.
 * @param confirmOwnerStore - From a worktree, allow overwriting the owner's live store (T12708).
 *
 * @task T12318
 */
async function portableImport(
  bundlePath: string,
  target: string | undefined,
  mapValues: string[],
  force: boolean | undefined,
  confirmOwnerStore: boolean,
): Promise<void> {
  const core = await import('@cleocode/core/store/portable-bundle-import.js');
  try {
    const needsPass = isBundleEncrypted(bundlePath);
    const passphrase = needsPass ? await resolvePassphrase() : undefined;
    if (needsPass && passphrase === undefined) return;
    const result = await core.importPortableBundle({
      bundlePath,
      passphrase,
      target,
      maps: core.parsePathMappings(mapValues),
      force: force === true,
      requireLossless: true,
      registerProject: core.registerRelocatedProject,
      // T12708: the invocation directory; core never falls back to it.
      cwd: process.cwd(),
      confirmOwnerStore,
    });
    cliOutput(await importReport(result), { command: 'backup', operation: 'backup.import' });
  } catch (err) {
    await reportBundleError(err, 'E_IMPORT_FAILED');
  }
}

async function importReport(result: PortableImportResult) {
  if (!allowsCompactProjection()) return result;
  const { projectPortableImport } = await import('@cleocode/core/store/portable-import-report.js');
  return projectPortableImport(result);
}

/**
 * Emit a LAFS error for a failed export/import and set the exit code.
 *
 * @param err - The thrown value.
 * @param fallbackName - Code name for unexpected errors.
 *
 * @task T12318
 */
async function reportBundleError(err: unknown, fallbackName: string): Promise<void> {
  const { PortableBundleError } = await import('@cleocode/core/store/portable-bundle.js');
  const bundleErr = err instanceof PortableBundleError ? err : null;
  const exitCode = bundleErr?.exitCode ?? 1;
  const details = bundleErr?.details && (await importReport(bundleErr.details));
  const message =
    details && 'receipt' in details
      ? 'Restored data differs from the bundle. Read details.receipt.path for mismatches.'
      : err instanceof Error
        ? err.message
        : String(err);
  cliError(message, exitCode, {
    name: bundleErr?.code ?? fallbackName,
    ...(details && { details }),
  });
  process.exitCode = exitCode;
}

// ---------------------------------------------------------------------------
// T361 private helpers
// ---------------------------------------------------------------------------

/**
 * Returns the list of live CLEO data files that already exist at the target.
 *
 * Checks both project-tier files (`.cleo/<name>`) and global-tier databases
 * (`$XDG_DATA_HOME/cleo/<name>.db`). An empty array means the target is fresh.
 *
 * @param projectRoot - Absolute path to the current project root.
 * @param cleoHome    - Absolute path to the global CLEO home directory.
 * @returns Array of relative (project) or absolute (global) paths that exist.
 *
 * @task T361
 * @epic T311
 */
function checkForExistingData(projectRoot: string, cleoHome: string): string[] {
  const projectFiles: readonly string[] = CLI_PROJECT_BACKUP_FILES;
  const globalFiles: readonly string[] = CLI_GLOBAL_BACKUP_FILES;

  const found: string[] = [];
  for (const f of projectFiles) {
    if (fs.existsSync(path.join(projectRoot, f))) found.push(f);
  }
  for (const f of globalFiles) {
    const abs = path.join(cleoHome, f);
    if (fs.existsSync(abs)) found.push(abs);
  }
  return found;
}

/**
 * Resolve the absolute destination path for a named database.
 *
 * Global-tier databases (`nexus`, `signaldock`) are stored under `cleoHome`.
 * All other databases are stored under `<projectRoot>/.cleo/`.
 *
 * @param projectRoot - Absolute path to the current project root.
 * @param name        - Logical database name from the manifest (e.g. `"tasks"`).
 * @param cleoHome    - Absolute path to the global CLEO home directory.
 * @returns Absolute path for the destination `.db` file.
 *
 * @task T361
 * @epic T311
 */
function resolveDbTarget(projectRoot: string, name: string, cleoHome: string): string {
  if (name === 'nexus' || name === 'signaldock') {
    return path.join(cleoHome, `${name}.db`);
  }
  return path.join(projectRoot, CLEO_DIR_NAME, `${name}.db`);
}

/**
 * Detect whether a bundle file is encrypted by inspecting its first 8 bytes.
 *
 * Reads the 8-byte magic header from the bundle file on disk and delegates to
 * the same detection logic used inside `unpackBundle`.
 *
 * Magic: `CLEOENC1` (ASCII) at offset 0 indicates an encrypted bundle.
 *
 * @param bundlePath - Absolute path to the bundle file.
 * @returns `true` when the bundle header matches the CLEOENC1 magic string.
 *
 * @task T361
 * @epic T311
 */
function isBundleEncrypted(bundlePath: string): boolean {
  try {
    const header = Buffer.alloc(8);
    const fd = fs.openSync(bundlePath, 'r');
    fs.readSync(fd, header, 0, 8, 0);
    fs.closeSync(fd);
    return header.toString('utf8') === 'CLEOENC1';
  } catch {
    // If the file cannot be read, treat as unencrypted — unpackBundle will
    // surface any real errors during the full verification pass.
    return false;
  }
}

/**
 * Compute SHA-256 of the local machine-key file at `<cleoHome>/machine-key`.
 *
 * Returns a placeholder hash of all zeros when the machine-key file does not
 * yet exist (fresh installation, no key generated).
 *
 * @param cleoHome - Absolute path to the global CLEO home directory.
 * @returns 64-character lowercase hex SHA-256 string.
 *
 * @task T361
 * @epic T311
 */
function sha256OfMachineKey(cleoHome: string): string {
  const keyPath = path.join(cleoHome, 'machine-key');
  if (!fs.existsSync(keyPath)) {
    return '0'.repeat(64);
  }
  return crypto.createHash('sha256').update(fs.readFileSync(keyPath)).digest('hex');
}
