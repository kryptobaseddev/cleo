/**
 * `cleo backup prune` — bounded snapshot retention and receipted operator prune.
 *
 * Thin citty wrapper around {@link runBackupPrune} in
 * `@cleocode/core/store/backup-prune.js`. Defaults to read-only `--dry-run`
 * listing every snapshot set and legacy `.cleo/cleo.db.bak-*` file that would
 * be removed with exact byte sizes and covering snapshots. With `--apply`,
 * unlinks eligible files and writes a durable JSON receipt under
 * `.cleo/backups/sqlite/prune-receipts/`.
 *
 * Never deletes the newest verified snapshot of any store role or any file
 * held by an open OS process.
 *
 * @task T15784
 */

import type { BackupPruneResult } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { runBackupPrune } from '@cleocode/core/store/backup-prune.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { cliError, cliOutput, humanInfo } from '../renderers/index.js';

/** Parse a byte budget flag (positive integer bytes, or `<n>(K|M|G|KB|MB|GB|KiB|MiB|GiB)`). */
function parseByteBudget(raw: string): number | null {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/i.exec(trimmed);
  if (!match?.[1]) return null;
  const amount = Number.parseFloat(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] ?? 'b').toLowerCase();
  const factor =
    unit === 'b'
      ? 1
      : unit === 'k' || unit === 'kb' || unit === 'kib'
        ? 1024
        : unit === 'm' || unit === 'mb' || unit === 'mib'
          ? 1024 * 1024
          : 1024 * 1024 * 1024;
  const bytes = Math.floor(amount * factor);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

/** Format bytes into a concise human-readable label. */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/**
 * `cleo backup prune` subcommand definition for citty.
 *
 * Mounted under `backupCommand.subCommands.prune` in `backup.ts`.
 *
 * @task T15784
 */
export const backupPruneSubCommand = defineCommand({
  meta: {
    name: 'prune',
    description:
      'Prune old SQLite snapshots and covered legacy .bak files by count, age spacing, and byte budget (--dry-run previews with sizes; --apply removes with a receipt)',
  },
  args: {
    'dry-run': {
      type: 'boolean',
      description: 'List what would be pruned with sizes without deleting any files (default)',
    },
    apply: {
      type: 'boolean',
      description: 'Remove planned snapshots and write a durable prune receipt',
      default: false,
    },
    'plan-hash': {
      type: 'string',
      description: 'Required with --apply. Use the planHash from --dry-run with the same options.',
    },
    'max-bytes': {
      type: 'string',
      description:
        'Override total byte budget (integer bytes or suffix like 2GB, 512MB; default: backup.maxBytes or 5x live store capped at 10 GiB)',
    },
    'max-count': {
      type: 'string',
      description:
        'Override maximum retained snapshot set count (non-negative integer; default: backup.maxCount or 10)',
    },
    'include-legacy': {
      type: 'boolean',
      description:
        'Include covered legacy .cleo/cleo.db.bak-* and .cleo/backups/snapshot/* files (default: true; pass --no-include-legacy to skip)',
      default: true,
    },
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }): Promise<void> {
    const argsBag: Record<string, unknown> = args;
    const explicitDryRun = argsBag['dry-run'] === true;
    const apply = argsBag['apply'] === true;

    if (explicitDryRun && apply) {
      cliError(
        'Cannot combine --dry-run and --apply.',
        ExitCode.VALIDATION_ERROR,
        {
          name: 'E_VALIDATION',
          fix: 'Run `cleo backup prune --dry-run` to preview, then use --apply with --plan-hash.',
        },
        { operation: 'backup.prune' },
      );
      process.exitCode = ExitCode.VALIDATION_ERROR;
      return;
    }

    const planHash = argsBag['plan-hash'];
    if (apply && (typeof planHash !== 'string' || !/^[a-f0-9]{64}$/.test(planHash))) {
      // @sync-invariant none:input-shape a local prune requires a preview hash
      cliError(
        'Missing or invalid --plan-hash for --apply.',
        ExitCode.VALIDATION_ERROR,
        {
          name: 'E_VALIDATION',
          fix: 'Run `cleo backup prune --dry-run` and pass its planHash with --apply --plan-hash.',
        },
        { operation: 'backup.prune' },
      );
      process.exitCode = ExitCode.VALIDATION_ERROR;
      return;
    }

    let maxBytes: number | undefined;
    const rawMaxBytes = argsBag['max-bytes'];
    if (typeof rawMaxBytes === 'string' && rawMaxBytes.trim().length > 0) {
      const parsed = parseByteBudget(rawMaxBytes);
      if (parsed === null) {
        cliError(
          `Invalid --max-bytes value: ${rawMaxBytes}`,
          ExitCode.VALIDATION_ERROR,
          {
            name: 'E_VALIDATION',
            fix: 'Provide a positive byte count or size (e.g. --max-bytes 2GB or --max-bytes 1073741824).',
          },
          { operation: 'backup.prune' },
        );
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }
      maxBytes = parsed;
    }

    let maxCount: number | undefined;
    const rawMaxCount = argsBag['max-count'];
    if (typeof rawMaxCount === 'string' && rawMaxCount.trim().length > 0) {
      const parsed = Number.parseInt(rawMaxCount, 10);
      if (!/^\d+$/.test(rawMaxCount.trim()) || !Number.isSafeInteger(parsed) || parsed < 0) {
        cliError(
          `Invalid --max-count value: ${rawMaxCount}`,
          ExitCode.VALIDATION_ERROR,
          {
            name: 'E_VALIDATION',
            fix: 'Provide a non-negative integer (e.g. --max-count 5).',
          },
          { operation: 'backup.prune' },
        );
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }
      maxCount = parsed;
    }

    const dryRun = !apply;
    const includeLegacy = !negatedFlag(argsBag, 'include-legacy');

    let result: BackupPruneResult;
    try {
      result = await runBackupPrune({
        ...(typeof planHash === 'string' && { planHash }),
        projectRoot: getProjectRoot(),
        dryRun,
        includeLegacy,
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(maxCount !== undefined ? { maxCount } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(
        message,
        ExitCode.GENERAL_ERROR,
        { name: 'E_BACKUP_PRUNE_FAILED' },
        { operation: 'backup.prune' },
      );
      process.exitCode = ExitCode.GENERAL_ERROR;
      return;
    }

    const message = result.dryRun
      ? `Dry run: would remove ${result.summary.removeCount} set(s) (${formatBytes(result.summary.reclaimableBytes)}), ` +
        `keeping ${result.summary.keepCount} set(s) (${formatBytes(result.summary.totalAfterBytes)} / ${formatBytes(result.policy.maxBytes)} budget).`
      : `Pruned ${result.summary.removeCount} set(s), reclaimed ${formatBytes(result.summary.reclaimedBytes)} ` +
        `(${formatBytes(result.summary.totalAfterBytes)} remaining). Receipt: ${result.receiptPath ?? 'none'}.`;

    cliOutput(result, {
      command: 'backup',
      operation: 'backup.prune',
      message,
    });

    if (result.dryRun && result.summary.removeCount > 0) {
      humanInfo(
        `Re-run with the same options, replacing --dry-run with --apply --plan-hash ${result.planHash}.`,
      );
    }

    if (result.errors.length > 0 && (process.exitCode === undefined || process.exitCode === 0)) {
      process.exitCode = ExitCode.GENERAL_ERROR;
    }
  },
});
