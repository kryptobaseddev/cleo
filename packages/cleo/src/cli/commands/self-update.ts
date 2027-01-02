/**
 * CLI `cleo self-update` command — upgrade the CLI BINARY itself via npm.
 *
 * Not to be confused with:
 *   - `cleo update <taskId>` (see update.ts) — edit a task's fields
 *   - `cleo upgrade` (see upgrade.ts) — repair current project's .cleo/ state
 *
 * Flow:
 *   1. Check current installed version vs. npm registry / GitHub releases
 *   2. If newer available, run `npm i -g @cleocode/cleo@<version>` (or equivalent)
 *   3. After CLI upgrade, delegate to `runUpgrade()` for project-state repair
 *      (same logic as `cleo upgrade`)
 *
 * Designed for LLM agents: structured JSON output, actionable fix commands.
 *
 * @task T4699
 * @epic T4454
 */

import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as readline from 'node:readline';
import { promisify } from 'node:util';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  BUILD_CONFIG,
  CleoError,
  checkAllRegisteredProjects,
  checkStorageMigration,
  type FullHealthReport,
  getCleoHome,
  getRuntimeDiagnostics,
  runUpgrade,
} from '@cleocode/core/internal';
import { defineCommand } from 'citty';
import { cantParses } from '../lib/cant-parses.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { createSelfUpdateProgress } from '../progress.js';
import { cliError, cliOutput, humanInfo, humanWarn } from '../renderers/index.js';
import { warnSkippedWithReason } from './upgrade.js';

const execAsync = promisify(execFile);

const GITHUB_REPO = BUILD_CONFIG.repository.fullName;

async function getCurrentVersion(): Promise<string> {
  const cleoHome = getCleoHome();
  try {
    const content = await readFile(join(cleoHome, 'VERSION'), 'utf-8');
    return (content.split('\n')[0] ?? 'unknown').trim();
  } catch {
    return 'unknown';
  }
}

async function getNpmInstalledVersion(): Promise<string | null> {
  try {
    const { stdout } = await execAsync('npm', [
      'ls',
      '-g',
      '@cleocode/cleo',
      '--depth=0',
      '--json',
    ]);
    const data = JSON.parse(stdout) as { dependencies?: Record<string, { version?: string }> };
    return data.dependencies?.['@cleocode/cleo']?.version ?? null;
  } catch {
    return null;
  }
}

async function getDistTagVersion(tag: 'latest' | 'beta'): Promise<string | null> {
  try {
    const { stdout } = await execAsync('npm', ['view', `@cleocode/cleo@${tag}`, 'version']);
    const v = stdout.trim();
    return v || null;
  } catch {
    // Fallback to GitHub latest for stable only
    if (tag === 'latest') {
      try {
        const { stdout } = await execAsync('curl', [
          '-sL',
          '--max-time',
          '10',
          `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
        ]);
        const data = JSON.parse(stdout);
        return (data.tag_name as string)?.replace(/^v/, '') ?? null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function writeRuntimeVersionMetadata(
  mode: 'prod-npm' | 'dev-ts',
  source: string,
  version: string,
): Promise<void> {
  const cleoHome = getCleoHome();
  const lines = [
    version,
    `mode=${mode}`,
    `source=${source}`,
    `installed=${new Date().toISOString()}`,
  ];
  await import('node:fs/promises').then(({ writeFile, mkdir }) =>
    mkdir(cleoHome, { recursive: true }).then(() =>
      writeFile(join(cleoHome, 'VERSION'), `${lines.join('\n')}\n`, 'utf-8'),
    ),
  );
}

/**
 * Native citty command for `cleo self-update`.
 *
 * Global output flags (--json, --human, --quiet) are declared in args so
 * citty parses them directly. This replaces the Commander.js optsWithGlobals()
 * pattern that is unavailable in native citty commands.
 */
export const selfUpdateCommand = defineCommand({
  meta: {
    name: 'self-update',
    description: 'Check for and install CLEO updates, then run post-update diagnostics',
  },
  args: {
    check: {
      type: 'boolean',
      description: 'Only check if update is available',
    },
    status: {
      type: 'boolean',
      description: 'Show current vs latest version',
    },
    version: {
      type: 'string',
      description: 'Update to specific version',
    },
    channel: {
      type: 'string',
      description: 'Update channel: stable|beta',
    },
    beta: {
      type: 'boolean',
      description: 'Shortcut for --channel beta',
    },
    force: {
      type: 'boolean',
      description: 'Force update even if same version',
    },
    'post-update': {
      type: 'boolean',
      description: 'Run post-update diagnostics and migration only',
    },
    'no-auto-upgrade': {
      type: 'boolean',
      description: 'Skip automatic upgrade after update',
    },
    'auto-migrate': {
      type: 'boolean',
      description: 'Automatically migrate storage without prompting',
    },
    'check-projects': {
      type: 'boolean',
      default: true,
      description:
        'Run cross-project health probe after upgrade (disable with --no-check-projects)',
    },
    // Global output format flags — read directly from args (no optsWithGlobals in citty)
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
    human: {
      type: 'boolean',
      description: 'Force human-readable output',
    },
    quiet: {
      type: 'boolean',
      description: 'Suppress non-essential output',
    },
  },
  async run({ args }) {
    const isHuman = args.human === true || (!!process.stdout.isTTY && args.json !== true);
    const progress = createSelfUpdateProgress(isHuman);

    try {
      const noAutoUpgrade = negatedFlag(args, 'auto-upgrade');

      const checkProjects = args['check-projects'] !== false;

      // --post-update: skip version check, just run diagnostics + upgrade
      if (args['post-update']) {
        progress.start();
        progress.step(4, 'Running post-update diagnostics');
        await runPostUpdateDiagnostics({
          skipUpgrade: noAutoUpgrade,
          autoMigrate: !!args['auto-migrate'] || !!args.force,
          checkProjects,
        });
        progress.complete('Post-update diagnostics complete');
        return;
      }

      progress.start();
      progress.step(0, 'Detecting installation type');
      const runtime = await getRuntimeDiagnostics();
      const script = runtime.invocation.script;
      const fromNodeModules =
        script.includes('/node_modules/@cleocode/cleo/') ||
        script.includes('\\node_modules\\@cleocode\\cleo\\');
      const isDev = runtime.channel === 'dev' && !fromNodeModules;

      progress.step(1, 'Checking current version');
      const currentVersion = isDev
        ? await getCurrentVersion()
        : ((await getNpmInstalledVersion()) ?? (await getCurrentVersion()));

      const rawChannel = (args.channel as string | undefined)?.toLowerCase();
      if (rawChannel && rawChannel !== 'stable' && rawChannel !== 'beta') {
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          `Invalid --channel '${rawChannel}'. Expected stable|beta`,
        );
      }

      const requestedChannel: 'stable' | 'beta' = args.beta
        ? 'beta'
        : ((rawChannel as 'stable' | 'beta' | undefined) ??
          (runtime.channel === 'beta' ? 'beta' : 'stable'));

      if (isDev && !args.force) {
        // For dev installs, still run post-update diagnostics
        progress.step(4, 'Running post-update checks');
        const preflight = checkStorageMigration();
        cliOutput(
          {
            devMode: true,
            channel: runtime.channel,
            currentVersion,
            message: 'Dev install detected. Use git pull to update.',
            storagePreflight: {
              migrationNeeded: preflight.migrationNeeded,
              summary: preflight.summary,
              fix: preflight.fix,
            },
          },
          { command: 'self-update' },
        );
        if (preflight.migrationNeeded) {
          progress.error(`Storage migration needed: ${preflight.summary}`);
          humanWarn(
            `\n⚠ Storage migration needed: ${preflight.summary}\n` +
              `  Fix: ${preflight.fix}\n` +
              `  Or run: cleo upgrade\n`,
          );
        } else {
          progress.complete('Dev environment check complete');
        }
        process.exit(ExitCode.NO_DATA);
        return;
      }

      if (args.status || args.check) {
        progress.step(2, 'Querying npm registry');
        const latest = await getDistTagVersion(requestedChannel === 'beta' ? 'beta' : 'latest');
        if (!latest) {
          throw new CleoError(
            ExitCode.DEPENDENCY_ERROR,
            'Failed to check latest version from GitHub',
          );
        }

        progress.step(3, 'Comparing versions');
        const updateAvailable = latest !== currentVersion;
        const preflight = checkStorageMigration();

        cliOutput(
          {
            currentVersion,
            latestVersion: latest,
            channel: requestedChannel,
            updateAvailable,
            storagePreflight: {
              migrationNeeded: preflight.migrationNeeded,
              summary: preflight.summary,
              fix: preflight.fix,
            },
          },
          { command: 'self-update' },
        );

        if (args.check && updateAvailable) {
          process.exit(1); // exit 1 means update available for scripting
        }
        return;
      }

      // Actual update - delegated to shell for file system operations
      progress.step(2, 'Querying npm registry');
      const latest =
        (args.version as string | undefined) ??
        (await getDistTagVersion(requestedChannel === 'beta' ? 'beta' : 'latest'));
      if (!latest) {
        throw new CleoError(
          ExitCode.DEPENDENCY_ERROR,
          'Failed to check latest version from GitHub',
        );
      }

      progress.step(3, 'Comparing versions');
      if (latest === currentVersion && !args.force) {
        // Up to date - still run post-update diagnostics
        progress.step(4, 'Running post-update checks');
        await runPostUpdateDiagnostics({
          skipUpgrade: noAutoUpgrade,
          autoMigrate: !!args['auto-migrate'] || !!args.force,
          checkProjects,
        });
        progress.complete('Already up to date');
        cliOutput(
          {
            currentVersion,
            upToDate: true,
          },
          { command: 'self-update', message: 'Already up to date' },
        );
        return;
      }

      const spec = args.version
        ? `@cleocode/cleo@${latest}`
        : requestedChannel === 'beta'
          ? '@cleocode/cleo@beta'
          : '@cleocode/cleo@latest';

      progress.step(4, `Installing ${spec}`);
      // Capture the managed server before npm can replace the running CLI's modules.
      const { findRunningStudio } = await import('../web-subsystem.js');
      const studio = await findRunningStudio();
      await execAsync('npm', ['install', '-g', spec], { maxBuffer: 10 * 1024 * 1024 });
      await writeRuntimeVersionMetadata('prod-npm', 'npm', latest);

      progress.step(5, 'Finalizing');
      const restart =
        studio?.host && /^[a-z0-9_.:-]+$/i.test(studio.host) && Number.isInteger(studio.port)
          ? `cleo web restart --host ${studio.host} --port ${studio.port}`
          : 'cleo web restart';
      if (studio && isHuman)
        humanWarn(`Studio (PID ${studio.pid}) needs a restart. Run ${restart}`);
      cliOutput(
        {
          currentVersion,
          targetVersion: latest,
          channel: requestedChannel,
          updated: true,
          ...(studio ? { studio: { pid: studio.pid, restart } } : {}),
          command: `npm install -g ${spec}`,
        },
        { command: 'self-update', message: `Updated to ${latest}` },
      );

      // T13489: maintenance runs in the CLI just installed, never in this process,
      // which still holds the previous version's code.
      const postUpdateExit = await runPostUpdateInInstalledCli([
        ...(noAutoUpgrade ? ['--no-auto-upgrade'] : []),
        ...(args['auto-migrate'] || args.force ? ['--auto-migrate'] : []),
        ...(checkProjects ? [] : ['--no-check-projects']),
        ...(args.json ? ['--json'] : []),
        ...(args.human ? ['--human'] : []),
      ]);
      if (postUpdateExit !== 0) {
        humanWarn(`\n⚠ Post-update maintenance exited ${postUpdateExit}. Run: cleo upgrade\n`);
        process.exitCode = postUpdateExit;
      }
      progress.complete(`Updated to ${latest}`);
    } catch (err) {
      if (err instanceof CleoError) {
        progress.error(err.message);
        cliError(
          err.message,
          err.code,
          { name: 'CleoError', fix: err.fix },
          { operation: 'self-update' },
        );
        process.exit(err.code);
      }
      progress.error('Unexpected error during update');
      throw err;
    }
  },
});

/**
 * Run `cleo self-update --post-update` in the CLI that `npm install -g` just
 * replaced (T13489).
 *
 * This process imported the previous version's core before the install, so
 * calling its `runUpgrade` ran the OLD maintenance: on 10.5 → 10.6 that reset
 * tracked `.gitignore`, `.worktreeinclude` and `project-context.json` files the
 * new version leaves alone. The new CLI sits at the same script path.
 *
 * @param flags - Flags forwarded to `self-update --post-update`.
 * @returns The child's exit code.
 */
function runPostUpdateInInstalledCli(flags: string[]): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const script = process.argv[1] ?? 'cleo';
    const child = spawn(process.execPath, [script, 'self-update', '--post-update', ...flags], {
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise(code ?? 1));
  });
}

/**
 * List every project file the upgrade changed, with its backup (T13409).
 *
 * @param changes - The upgrade result's file changes.
 */
function reportFileChanges(changes: Awaited<ReturnType<typeof runUpgrade>>['fileChanges']): void {
  if (changes.length === 0) return;
  humanInfo('Changed files (previous bytes backed up):');
  for (const change of changes) {
    humanInfo(
      `  ${change.path}${change.backupPath ? ` (backup: ${change.backupPath})` : ' (created)'}`,
    );
  }
  humanInfo('');
}

/**
 * Run post-update diagnostics and auto-upgrade.
 *
 * Called after a version update to detect and fix:
 *   - JSON→SQLite storage migration
 *   - Schema version mismatches
 *   - Structural data repairs
 *
 * @task T4699
 */
async function runPostUpdateDiagnostics(opts?: {
  skipUpgrade?: boolean;
  autoMigrate?: boolean;
  checkProjects?: boolean;
}): Promise<void> {
  const preflight = checkStorageMigration();

  if (preflight.migrationNeeded) {
    if (opts?.skipUpgrade) {
      humanWarn(
        `\n⚠ Storage migration detected: ${preflight.summary}\n` +
          `  Auto-upgrade skipped (--no-auto-upgrade).\n` +
          `  Run manually: cleo upgrade\n`,
      );
      cliOutput(
        {
          postUpdate: true,
          upgradeSkipped: true,
          storagePreflight: {
            migrationNeeded: true,
            summary: preflight.summary,
            fix: preflight.fix,
          },
        },
        { command: 'self-update', message: 'Post-update upgrade skipped.' },
      );
      return;
    }

    humanWarn(`\n⚠ Storage migration detected: ${preflight.summary}`);

    let shouldMigrate = !!opts?.autoMigrate;

    if (!shouldMigrate) {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      shouldMigrate = await new Promise<boolean>((resolve) => {
        rl.question('  Do you want to run the upgrade now? [Y/n] ', (answer) => {
          rl.close();
          const clean = answer.trim().toLowerCase();
          resolve(clean === '' || clean === 'y' || clean === 'yes');
        });
      });
    }

    if (!shouldMigrate) {
      humanWarn(`\n  Upgrade skipped. Run manually later: cleo upgrade\n`);
      return;
    }

    humanInfo(`  Running upgrade...\n`);

    const result = await runUpgrade({ autoMigrate: true, cantParses });

    // Show structured output of each action taken
    if (result.actions.length > 0) {
      humanInfo('Upgrade actions:');
      for (const action of result.actions) {
        const icon =
          action.status === 'applied' ? '  ✓' : action.status === 'error' ? '  ✗' : '  -';
        humanInfo(`${icon} ${action.action}: ${action.details}`);
      }
      humanInfo('');
    }
    reportFileChanges(result.fileChanges);

    cliOutput(
      {
        postUpdate: true,
        upgrade: {
          success: result.success,
          applied: result.applied,
          actions: result.actions,
          fileChanges: result.fileChanges,
          storageMigration: result.storageMigration,
          errors: result.errors.length > 0 ? result.errors : undefined,
        },
      },
      {
        command: 'self-update',
        message: result.success
          ? 'Post-update upgrade complete.'
          : 'Post-update upgrade had errors.',
      },
    );
    if (!result.success) {
      humanWarn(`\n⚠ Some upgrade steps failed. Manual fix:\n  ${preflight.fix}\n`);
    }
  } else {
    // No storage migration needed, but still run structural upgrade to ensure
    // all databases (brain.db, signaldock.db, conduit.db), adapters, schemas,
    // memory-bridge.md, and other scaffold items are up to date.
    if (!opts?.skipUpgrade) {
      const result = await runUpgrade({ autoMigrate: false, cantParses });
      const hasActionErrors = result.actions.some((action) => action.status === 'error');
      // T16897: a skip that says why (entries not in the store) is shown even when nothing was applied.
      warnSkippedWithReason(result.actions);

      if (result.applied > 0 || result.errors.length > 0 || !result.success || hasActionErrors) {
        // Show structured output of each action taken
        if (result.actions.length > 0) {
          humanInfo('Post-update maintenance:');
          for (const action of result.actions) {
            if (action.status === 'skipped') continue;
            const icon =
              action.status === 'applied' ? '  ✓' : action.status === 'error' ? '  ✗' : '  -';
            humanInfo(`${icon} ${action.action}: ${action.details}`);
          }
          humanInfo('');
        }
        reportFileChanges(result.fileChanges);

        cliOutput(
          {
            postUpdate: true,
            upgrade: {
              success: result.success,
              applied: result.applied,
              actions: result.actions,
              fileChanges: result.fileChanges,
              errors: result.errors.length > 0 ? result.errors : undefined,
            },
          },
          {
            command: 'self-update',
            message: result.success
              ? `Post-update maintenance complete (${result.applied} action(s) applied).`
              : 'Post-update maintenance had errors.',
          },
        );
        if (!result.success) {
          humanWarn(
            '\n⚠ Some post-update maintenance steps failed. Run `cleo upgrade --diagnose`.\n',
          );
        }
      } else {
        cliOutput(
          {
            postUpdate: true,
            storagePreflight: {
              migrationNeeded: false,
              summary: preflight.summary,
            },
          },
          { command: 'self-update', message: 'No post-update actions needed.' },
        );
      }
    } else {
      cliOutput(
        {
          postUpdate: true,
          storagePreflight: {
            migrationNeeded: false,
            summary: preflight.summary,
          },
        },
        { command: 'self-update', message: 'No post-update actions needed.' },
      );
    }
  }

  // ── Cross-project health probe (ADR: T-PROJECT-HEALTH) ──────────────
  // After the project-local upgrade finishes, iterate every project in
  // nexus.db and probe its DBs + config files. This catches drift in OTHER
  // projects that would not otherwise surface until the user cd's into them.
  //
  // Disabled via --no-check-projects. Never fatal — probe failures are
  // captured on the returned report, not thrown.
  if (opts?.checkProjects !== false) {
    try {
      const report: FullHealthReport = await checkAllRegisteredProjects({
        updateRegistry: true,
      });
      cliOutput(
        {
          crossProjectHealth: {
            summary: report.summary,
            global: report.global.overall,
            globalIssues: report.global.issues,
            degraded: report.projects
              .filter((p) => p.overall === 'degraded')
              .map((p) => ({
                hash: p.projectHash,
                path: p.projectPath,
                issues: p.issues,
              })),
            unreachable: report.projects
              .filter((p) => p.overall === 'unreachable')
              .map((p) => ({
                hash: p.projectHash,
                path: p.projectPath,
              })),
          },
        },
        {
          command: 'self-update',
          message:
            report.summary.degraded > 0 || report.summary.unreachable > 0
              ? `Cross-project health: ${report.summary.degraded} degraded, ${report.summary.unreachable} unreachable`
              : `Cross-project health: ${report.summary.totalProjects} project(s) healthy`,
        },
      );
    } catch (err) {
      // Non-fatal — the probe itself is instrumented to never throw, but we
      // belt-and-suspenders here in case the import path fails in a novel
      // installation state.
      humanWarn(
        `\n⚠ Cross-project health probe failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
