/**
 * CLI command: cleo gc
 *
 * Manual GC trigger and status reporting.
 *
 * Subcommands:
 *   cleo gc run         — manual GC trigger (blocking, for debugging/immediate need)
 *   cleo gc status      — show last run stats, disk%, escalation state
 *   cleo gc worktrees   — prune orphaned agent worktree directories
 *   cleo gc temp        — prune orphaned CLEO-generated temp directories
 *   cleo gc --report    — read-only disk, RAM and stale-state report with remedies (T15067)
 *
 * The GC engine checks disk pressure on `~/.cleo/` and prunes transcripts
 * under `~/.claude/projects/` based on the five-tier threshold model.
 *
 * @see packages/core/src/gc/runner.ts for GC logic
 * @see packages/core/src/gc/cleanup.ts for orphan cleanup logic
 * @see ADR-047 — Autonomous GC and Disk Safety
 * @task T731
 * @task T1724
 * @task T9043
 * @epic T726
 */

import { join } from 'node:path';
import {
  pruneOrphanTempDirs,
  pruneOrphanWorktrees,
  reclaimScratch,
  validateGcTempOptions,
} from '@cleocode/core/gc/cleanup.js';
import { runGC } from '@cleocode/core/gc/runner.js';
import { readGCState } from '@cleocode/core/gc/state.js';
import { getCleoWorktreesRoot, resolveLegacyCleoDir } from '@cleocode/paths';
import { formatBytes } from '@cleocode/utils';
import { defineCommand, showUsage } from 'citty';
import { cliError, cliOutput } from '../renderers/index.js';

/** cleo gc run — trigger GC immediately (blocking) */
const runCommand = defineCommand({
  meta: {
    name: 'run',
    description: 'Run GC immediately (blocking). Prunes old transcripts based on disk pressure.',
  },
  args: {
    'cleo-dir': {
      type: 'string',
      description: 'Override .cleo/ directory path',
    },
    'dry-run': {
      type: 'boolean',
      description: 'Report what would be pruned without deleting anything',
      default: false,
    },
    json: {
      type: 'boolean',
      description: 'Output result as JSON',
      default: false,
    },
  },
  async run({ args }) {
    const cleoDir = resolveLegacyCleoDir(args['cleo-dir'] as string | undefined);
    const dryRun = args['dry-run'];

    try {
      const gcResult = await runGC({ cleoDir, dryRun });
      const dryLabel = dryRun ? ' (dry run)' : '';
      const humanMsg =
        `GC run complete${dryLabel} — ` +
        `Disk: ${gcResult.diskUsedPct.toFixed(1)}% (${gcResult.threshold.toUpperCase()}), ` +
        `Pruned: ${gcResult.pruned.length} paths, ${formatBytes(gcResult.bytesFreed)} freed` +
        (gcResult.escalationSet && gcResult.escalationReason
          ? ` — WARNING: ${gcResult.escalationReason}`
          : '');
      cliOutput(gcResult, {
        command: 'gc',
        operation: 'gc.run',
        message: humanMsg,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(
        `GC run failed: ${message}`,
        'E_INTERNAL',
        { name: 'E_INTERNAL' },
        {
          operation: 'gc.run',
        },
      );
      process.exit(1);
    }
  },
});

/** cleo gc status — show last GC run stats, disk usage, and escalation state */
const statusCommand = defineCommand({
  meta: {
    name: 'status',
    description: 'Show last GC run stats, disk usage, and escalation state',
  },
  args: {
    'cleo-dir': {
      type: 'string',
      description: 'Override .cleo/ directory path',
    },
    json: {
      type: 'boolean',
      description: 'Output result as JSON',
      default: false,
    },
  },
  async run({ args }) {
    const cleoDir = resolveLegacyCleoDir(args['cleo-dir'] as string | undefined);
    const statePath = join(cleoDir, 'gc-state.json');

    try {
      const state = await readGCState(statePath);
      // T15069: the scheduled policy run (safe-auto classes, owner approvals).
      const { currentGcApprovals, describeScheduledGcRun, readScheduledGcState } = await import(
        '@cleocode/core/gc/scheduled.js'
      );
      const gc = readScheduledGcState();
      const scheduled = { ...gc, approvals: currentGcApprovals(gc.approvals) };
      const diskStr =
        state.lastDiskUsedPct !== null ? `${state.lastDiskUsedPct.toFixed(1)}%` : 'unknown';
      cliOutput(
        { ...state, scheduled },
        {
          command: 'gc',
          operation: 'gc.status',
          message:
            `Last run: ${state.lastRunAt ?? 'never'}, ` +
            `Disk: ${diskStr}, ` +
            `Escalation: ${state.escalationNeeded ? 'YES — run cleo gc run' : 'no'}; ` +
            describeScheduledGcRun(scheduled.lastRun),
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(
        `Error reading GC status: ${message}`,
        'E_INTERNAL',
        { name: 'E_INTERNAL' },
        {
          operation: 'gc.status',
        },
      );
      process.exit(1);
    }
  },
});

/** cleo gc worktrees — prune orphaned agent worktree directories */
const worktreesCommand = defineCommand({
  meta: {
    name: 'worktrees',
    description: 'Prune orphaned agent worktree directories (task IDs no longer active)',
  },
  args: {
    'worktrees-root': {
      type: 'string',
      description: 'Override the worktrees root directory',
    },
    'project-hash': {
      type: 'string',
      description: 'Scope pruning to a single project hash',
    },
    'preserve-tasks': {
      type: 'string',
      description: 'Comma-separated list of task IDs to preserve (default: none)',
    },
    'dry-run': {
      type: 'boolean',
      description: 'Report what would be pruned without deleting anything',
      default: false,
    },
    json: {
      type: 'boolean',
      description: 'Output result as JSON',
      default: false,
    },
  },
  async run({ args }) {
    const worktreesRoot = (args['worktrees-root'] as string | undefined) ?? getCleoWorktreesRoot();
    const projectHash = args['project-hash'] as string | undefined;
    const dryRun = args['dry-run'];

    // Build the preserve set from comma-separated --preserve-tasks.
    const preserveRaw = args['preserve-tasks'] as string | undefined;
    const activeTaskIds = new Set<string>(
      preserveRaw
        ? preserveRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    );

    try {
      const result = await pruneOrphanWorktrees({
        worktreesRoot,
        projectHash,
        activeTaskIds,
        dryRun,
      });

      const dryLabel = dryRun ? ' (dry run)' : '';
      const humanMsg =
        `GC worktrees${dryLabel} — ` +
        `${dryRun ? 'Would remove' : 'Removed'}: ${result.removed} director${result.removed === 1 ? 'y' : 'ies'}` +
        (result.quarantined > 0 ? `, ${result.quarantined} kept (dirty or unpushed)` : '') +
        (result.errors.length > 0 ? `, ${result.errors.length} error(s)` : '');

      cliOutput(result, {
        command: 'gc',
        operation: 'gc.worktrees',
        message: humanMsg,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(
        `GC worktrees failed: ${message}`,
        'E_INTERNAL',
        { name: 'E_INTERNAL' },
        { operation: 'gc.worktrees' },
      );
      process.exit(1);
    }
  },
});

/** cleo gc temp — prune orphaned CLEO-generated temp directories */
const tempCommand = defineCommand({
  meta: {
    name: 'temp',
    description:
      'Prune orphaned CLEO-generated temp directories from os.tmpdir(), and reclaim expired or dead-owner dirs in the CLEO scratch root',
  },
  args: {
    'max-age-hours': {
      type: 'string',
      description: 'Maximum age (hours) before a temp dir is eligible for pruning (default: 2)',
    },
    'temp-dir': {
      type: 'string',
      description:
        'Temp directory to scan (default: os.tmpdir(); e.g. /private/tmp for test sandboxes)',
    },
    'dry-run': {
      type: 'boolean',
      description: 'Report what would be pruned without deleting anything',
      default: false,
    },
    json: {
      type: 'boolean',
      description: 'Output result as JSON',
      default: false,
    },
  },
  async run({ args }) {
    const options = validateGcTempOptions({
      maxAgeHours: args['max-age-hours'] as string | undefined,
      tempDir: args['temp-dir'] as string | undefined,
    });
    if (!options.ok) {
      cliError(options.error, 'E_VALIDATION', { name: 'E_VALIDATION' }, { operation: 'gc.temp' });
      process.exitCode = 6;
      return;
    }
    const { maxAgeMs, tempDir } = options;
    const dryRun = args['dry-run'];

    try {
      const result = pruneOrphanTempDirs({
        maxAgeMs,
        tempDir,
        dryRun,
      });
      // T15068: expired and dead-owner scratch dirs, and dead-owner gate checkouts.
      const scratch = await reclaimScratch({ dryRun });
      const scratchCount = scratch.removed.length + scratch.disposedWorktrees.length;

      const dryLabel = dryRun ? ' (dry run)' : '';
      const humanMsg =
        `GC temp${dryLabel} — ` +
        `${dryRun ? 'Would remove' : 'Removed'}: ${result.removed} director${result.removed === 1 ? 'y' : 'ies'}, ` +
        `skipped: ${result.skipped}` +
        (result.errors.length > 0 ? `, ${result.errors.length} error(s)` : '') +
        `; scratch: ${dryRun ? 'would reclaim' : 'reclaimed'} ${scratchCount}, kept ${scratch.kept + scratch.keptWorktrees.length}` +
        (scratch.errors.length > 0 ? `, ${scratch.errors.length} error(s)` : '');

      cliOutput(
        { ...result, scratch },
        {
          command: 'gc',
          operation: 'gc.temp',
          message: humanMsg,
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(
        `GC temp failed: ${message}`,
        'E_INTERNAL',
        { name: 'E_INTERNAL' },
        { operation: 'gc.temp' },
      );
      process.exit(1);
    }
  },
});

/**
 * Root GC command group — transcript garbage collection manual trigger and status.
 *
 * Subcommands dispatch directly to the GC runner and state reader without
 * going through the dispatch layer (GC is a local utility, not a domain operation).
 */
export const gcCommand = defineCommand({
  meta: {
    name: 'gc',
    description:
      'Garbage collection: --report (read-only disk/RAM/stale report), run, status, worktrees, temp',
  },
  args: {
    report: {
      type: 'boolean',
      description:
        'Read-only report: disk, RAM and stale state, each item with its owner and dry-run-first remedy',
      default: false,
    },
    stale: {
      type: 'string',
      description: 'With --report: idle age before a session counts as stale (default: 24h)',
    },
    'budget-ms': {
      type: 'string',
      description:
        'With --report: time for measuring, in ms (default: 20000). Large agent scratch folders may need more',
    },
  },
  subCommands: {
    run: runCommand,
    status: statusCommand,
    worktrees: worktreesCommand,
    temp: tempCommand,
  },
  async run({ cmd, rawArgs, args }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    if (args.report !== true) {
      await showUsage(cmd);
      return;
    }
    const budget = args['budget-ms'];
    if (budget !== undefined && !/^[1-9]\d{0,8}$/.test(budget)) {
      cliError(
        '--budget-ms must be a whole number of milliseconds above 0',
        'E_VALIDATION',
        { name: 'E_VALIDATION', fix: 'cleo gc --report --budget-ms 300000' },
        { operation: 'gc.report' },
      );
      process.exit(6);
    }
    const { collectGcReport } = await import('@cleocode/core/gc/report.js');
    const { getProjectRoot } = await import('@cleocode/core/paths.js');
    let projectRoot: string | null = null;
    try {
      projectRoot = getProjectRoot();
    } catch {
      projectRoot = null;
    }
    const report = await collectGcReport({
      projectRoot,
      ...(typeof args.stale === 'string' ? { staleAge: args.stale } : {}),
      ...(budget === undefined ? {} : { budgetMs: Number(budget) }),
    });
    // T15069: the last scheduled GC run, what it removed and freed.
    const { describeScheduledGcRun, readScheduledGcState } = await import(
      '@cleocode/core/gc/scheduled.js'
    );
    const lastScheduledRun = readScheduledGcState().lastRun;
    cliOutput(
      { ...report, lastScheduledRun },
      {
        command: 'gc',
        operation: 'gc.report',
        message:
          `GC report (read-only) — disk ${formatBytes(report.disk.totalBytes)} in ${report.disk.items.length} items, ` +
          `RAM ${formatBytes(report.ram.totalBytes)} in ${report.ram.items.length}, ` +
          `stale ${report.stale.items.length}; ` +
          (report.scratch && report.scratch.duBytes > 0
            ? `agent scratch frees ${report.scratch.freesNow === null ? 'an unknown amount' : formatBytes(report.scratch.freesNow)} now (${formatBytes(report.scratch.duBytes)} by du); `
            : '') +
          `${describeScheduledGcRun(lastScheduledRun)}`,
      },
    );
  },
});
