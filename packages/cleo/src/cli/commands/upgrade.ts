/**
 * CLI `cleo upgrade` command — unified PROJECT maintenance.
 *
 * Not to be confused with:
 *   - `cleo update <taskId>` (see update.ts) — edit a task's fields
 *   - `cleo self-update` (see self-update.ts) — upgrade the CLI binary via npm
 *
 * This command repairs the CURRENT project's `.cleo/` state in place, and the
 * global data with it. Outside every CLEO project it runs the global part
 * alone and says so (T16902). It does NOT fetch a new CLI version — only
 * `cleo self-update` does that.
 *
 * Delegates to core upgrade logic. Handles:
 *   - Storage migration (JSON -> SQLite, automatic)
 *   - Schema version upgrades
 *   - Structural repairs (checksums, missing fields)
 *   - Global `{cleoHome}` data checks (via --include-global)
 *   - Deep diagnostics via --diagnose
 *
 * Subcommands:
 *   - `cleo upgrade workflows` (T9536) — re-render the four shipped
 *     `release-*.yml` workflow templates and report drift against the
 *     project's `.github/workflows/` directory. Supports `--dry-run`,
 *     `--check` (exit-code contract), and `--force` (overwrite drift).
 *
 * Global output flags (--json, --human, --quiet) are declared in args so
 * citty parses them directly. This replaces the Commander.js optsWithGlobals()
 * pattern that is unavailable in native citty commands.
 *
 * @task T4699
 * @task T5243
 * @task T131
 * @task T9536 — `workflows` subcommand
 * @epic T4454
 */

import { resolve } from 'node:path';
import { CleoError, diagnoseUpgrade, runUpgrade, upgradeWorkflows } from '@cleocode/core/internal';
import { pushWarning } from '@cleocode/core/output';
import { defineCommand } from 'citty';
import { cantParses } from '../lib/cant-parses.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { isCiEnv } from '../lib/prompt-allowed.js';
import { terminalSafe } from '../lib/terminal-safe.js';
import { createUpgradeProgress } from '../progress.js';
import { cliError, cliOutput, humanInfo, humanWarn } from '../renderers/index.js';
import { getWorkflowTemplatesDir } from './init.js';

/**
 * `cleo upgrade workflows` — Phase 4 / 4 of T9497.
 *
 * Re-renders the four shipped `*.yml.tmpl` workflow templates against
 * the project's current `.cleo/release-config.json` + ADR-061 tool
 * state, compares against the on-disk `.github/workflows/release-*.yml`
 * files, and reports per-template drift.
 *
 * Flags:
 *   - `--dry-run`  Print the per-template diff/status without writing.
 *   - `--check`    Exit 0 if every file is current (`unchanged` or
 *                  `override-kept`); exit 1 if ANY drift is detected.
 *                  Implies `--dry-run` semantics for the on-disk state.
 *   - `--force`    Overwrite drifted files with the rendered output.
 *                  Files with a key in `.workflow-overrides.yml` are
 *                  STILL preserved (operator-declared customization).
 *                  Audit row lands in `.cleo/audit/upgrade-workflows.jsonl`.
 *
 * Exit codes:
 *   - 0   every outcome was `unchanged` / `override-kept` / `updated` /
 *         `dry-run` (i.e. no actionable drift remains).
 *   - 1   at least one outcome reports `drift-detected` or `missing`
 *         and `--force` was NOT supplied.
 *
 * @task T9536
 */
const workflowsSubcommand = defineCommand({
  meta: {
    name: 'workflows',
    description: 'Re-render the four release-pipeline workflow templates and report drift (T9536).',
  },
  args: {
    'dry-run': {
      type: 'boolean',
      description: 'Print the per-template diff without writing.',
      default: false,
    },
    check: {
      type: 'boolean',
      description: 'Exit 1 if drift is detected. Implies --dry-run for write semantics.',
      default: false,
    },
    force: {
      type: 'boolean',
      description: 'Overwrite drifted files (excluding `.workflow-overrides.yml` keys).',
      default: false,
    },
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }) {
    try {
      const dryRun = args['dry-run'] === true || args.check === true;
      const force = args.force === true && !dryRun;

      const result = await upgradeWorkflows({
        projectRoot: resolve(process.cwd()),
        templatesDir: getWorkflowTemplatesDir(),
        dryRun,
        force,
      });

      cliOutput(
        {
          outcomes: result.outcomes.map((o) => ({
            template: o.template,
            targetPath: o.targetPath,
            status: o.status,
            overrideDeclared: o.overrideDeclared,
          })),
          resolvedTools: result.resolvedTools,
          hasDrift: result.hasDrift,
          ...(dryRun
            ? {
                rendered: result.outcomes.map((o) => ({
                  template: o.template,
                  rendered: o.rendered,
                })),
              }
            : {}),
        },
        { command: 'upgrade', operation: 'upgrade.workflows' },
      );

      // --check contract: exit 1 when drift remains.
      if (args.check === true && result.hasDrift) {
        process.exit(1);
      }
    } catch (err) {
      if (err instanceof CleoError) {
        cliError(err.message, err.code, { name: 'CleoError', fix: err.fix });
        process.exit(err.code);
      }
      throw err;
    }
  },
});

/**
 * `cleo upgrade agentmbx` (T14980, ADR-100 section 2.2): adopt the host's one
 * AgentMBX install. In CLEO's tested range it runs `agentmbx setup --yes`
 * then reads `agentmbx doctor --json`; below the range an npm install is
 * upgraded in place first. It never installs a second copy and never removes
 * the agentmbx store, keys or registrations. `--dry-run` prints the plan.
 * Exits 1 when a step failed or the install needs a manual upgrade; an
 * install above the range is left alone and exits 0.
 *
 * @task T14980
 */
const agentmbxSubcommand = defineCommand({
  meta: {
    name: 'agentmbx',
    description:
      "Adopt the host's AgentMBX: upgrade it in place when below CLEO's tested range, then agentmbx setup and doctor. Never installs a second copy.",
  },
  args: {
    'dry-run': {
      type: 'boolean',
      description: 'Print the plan without running it.',
      default: false,
    },
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }) {
    const { adoptHostAgentMbx } = await import('@cleocode/core/orchestrate/agentmbx-host');
    const result = await adoptHostAgentMbx({ dryRun: args['dry-run'] === true });
    cliOutput(result, { command: 'upgrade', operation: 'upgrade.agentmbx' });
    if (!result.dryRun && !result.ok && result.plan.action !== 'absent') process.exitCode = 1;
  },
});

/**
 * Print, for a person, the skipped upgrade actions that say why they were
 * skipped: those are warnings, not routine skips (T16897). The storage
 * pre-flight's reason is its routine explanation and is left out.
 *
 * @param actions - The upgrade result's actions.
 */
export function warnSkippedWithReason(
  actions: Awaited<ReturnType<typeof runUpgrade>>['actions'],
): void {
  for (const action of actions) {
    if (action.status !== 'skipped' || action.reason === undefined) continue;
    if (action.action === 'storage_preflight') continue;
    humanWarn(
      `  ! ${action.action}: ${action.reason}${action.fix ? ` (next: ${action.fix})` : ''}`,
    );
  }
}

/**
 * Upgrade command — project and global data maintenance (storage migration,
 * schema repair, structural fixes). A failed run prints a failure envelope and
 * exits 1; a run outside every project upgrades the global data alone (T16902).
 */
export const upgradeCommand = defineCommand({
  meta: {
    name: 'upgrade',
    description:
      'Update project and global CLEO data (storage migration, schema repair, structural fixes, doc refresh); outside a project only the global part runs. The CLI itself is updated with `cleo self-update`',
  },
  subCommands: {
    workflows: workflowsSubcommand,
    agentmbx: agentmbxSubcommand,
  },
  args: {
    status: {
      type: 'boolean',
      description: 'Show what needs updating without making changes',
    },
    'dry-run': {
      type: 'boolean',
      description: 'Preview changes without applying',
    },
    diagnose: {
      type: 'boolean',
      description: 'Deep inspection of schema, columns, and migration journals',
    },
    'include-global': {
      type: 'boolean',
      description: 'Also check global ~/.cleo data',
    },
    'no-auto-migrate': {
      type: 'boolean',
      description: 'Skip automatic JSON->SQLite migration',
    },
    detect: {
      type: 'boolean',
      description: 'Force re-detection of project type (ignores staleness)',
    },
    'map-codebase': {
      type: 'boolean',
      description: 'Run full codebase analysis and store findings to brain.db',
    },
    'migrate-hierarchy-defaults': {
      type: 'boolean',
      description:
        'Back up config and remove zero sibling caps, including explicit unlimited overrides, to restore profile defaults',
    },
    name: {
      type: 'string',
      description: 'Update project name in project-info and nexus registry',
    },
    'track-cleo-files': {
      type: 'boolean',
      description:
        "Remove the project's own .gitignore rule for .cleo/, so project-id, project.json and the other shared CLEO files can be tracked. Without it that rule is left alone",
    },
    'clear-false-completed-at': {
      type: 'boolean',
      description:
        'Also clear the completion time an older upgrade stamped on cancelled tasks (later than their cancellation). Backs up the store first; preview with --dry-run',
    },
    'github-templates': {
      type: 'boolean',
      description: 'Write the missing GitHub issue and pull request templates under .github/',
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
  async run({ args, cmd, rawArgs }) {
    // Citty subcommand routing: if the first positional argument matches a
    // declared subcommand (e.g. `workflows`), let citty dispatch to the
    // subcommand handler instead of running the legacy maintenance flow.
    const firstPositional = rawArgs?.find((a: string) => !a.startsWith('-'));
    if (firstPositional && cmd.subCommands && firstPositional in cmd.subCommands) return;

    const isHuman = args.human === true || (!!process.stdout.isTTY && args.json !== true);
    let progress = createUpgradeProgress(isHuman);

    try {
      if (args.diagnose) {
        progress.start();
        progress.step(0, 'Running deep schema/migration diagnostics');

        const result = await diagnoseUpgrade();

        progress.step(4, 'Diagnostics complete');

        if (!result.success) {
          const failed = result.findings.find((f) => f.status === 'error');
          progress.error(`${result.summary.errors} error(s) found`);
          for (const f of result.findings) {
            humanInfo(
              `  ${f.status === 'ok' ? '✓' : f.status === 'error' ? '✗' : '!'} ${f.check}: ${f.details}`,
            );
          }
          // T16902: a failed diagnosis prints a failure envelope, so stdout and the exit code agree.
          process.exit(
            cliError(
              failed ? `${failed.check}: ${failed.details}` : 'Upgrade diagnostics found errors',
              1,
              { name: 'E_UPGRADE_DIAGNOSE_FAILED', fix: failed?.fix, details: result },
              { operation: 'upgrade.diagnose' },
            ) ?? 1,
          );
        }

        cliOutput(result, { command: 'upgrade', operation: 'upgrade.diagnose' });

        progress.complete(
          `Diagnostics complete: ${result.summary.ok} ok, ${result.summary.warnings} warning(s), ${result.summary.errors} error(s)`,
        );
        return;
      }

      const isDryRun = !!args['dry-run'] || !!args.status;
      const includeGlobal = !!args['include-global'];
      const autoMigrate = !negatedFlag(args, 'auto-migrate');
      const forceDetect = !!args.detect;
      const mapCodebase = !!args['map-codebase'];
      const projectName = args.name as string | undefined;

      const clearFalseCompletedAt = args['clear-false-completed-at'] === true;
      // T16902: a flag that asks for project work is refused by name outside a project.
      const projectOnlyFlags = [
        projectName !== undefined && '--name',
        forceDetect && '--detect',
        mapCodebase && '--map-codebase',
        !autoMigrate && '--no-auto-migrate',
        args['migrate-hierarchy-defaults'] === true && '--migrate-hierarchy-defaults',
        args['track-cleo-files'] === true && '--track-cleo-files',
        args['github-templates'] === true && '--github-templates',
        clearFalseCompletedAt && '--clear-false-completed-at',
      ].filter((flag) => typeof flag === 'string');

      // T16902: each step is shown when core starts it, so a run that stops
      // early, or has no project, never lists a step it did not run.
      const projectSteps = { storage: 1, repairs: 2, maintenance: 3, global: 1 } as const;
      let started = false;
      let reachedMaintenance = false;
      const result = await runUpgrade({
        dryRun: isDryRun,
        includeGlobal,
        autoMigrate,
        forceDetect,
        mapCodebase,
        projectName,
        migrateHierarchyDefaults: args['migrate-hierarchy-defaults'] === true,
        cantParses,
        trackCleoFiles: args['track-cleo-files'] === true,
        githubTemplates: args['github-templates'] === true,
        globalWhenNoProject: true,
        projectOnlyFlags,
        clearFalseCompletedAt,
        onStep: (step) => {
          if (!started) {
            started = true;
            progress = createUpgradeProgress(isHuman, step.scope);
            progress.start();
            progress.step(0);
          }
          if (step.phase === 'maintenance' || step.phase === 'global') reachedMaintenance = true;
          progress.step(projectSteps[step.phase]);
        },
      });
      const globalOnly = result.scope === 'global';

      // T14750: install or re-pin this machine's steward unit (cleo maintain).
      // T16902: not after a run that failed before its maintenance step (no
      // project for a flag that needs one, an unreadable store, a held lock).
      const stewardUnit =
        isDryRun || (!result.success && !reachedMaintenance)
          ? undefined
          : (await import('@cleocode/core/memory/steward-unit')).ensureStewardUnit();

      if (!result.success) {
        const failed = result.actions.find((a) => a.status === 'error');
        const message = failed?.details ?? result.errors[0] ?? 'Upgrade failed with errors';
        progress.error('Upgrade failed with errors');
        // The envelope carries the actions; a person gets them, and every backup, as lines.
        for (const action of result.actions) {
          if (action.status === 'skipped') continue;
          humanInfo(
            `  ${action.status === 'error' ? '✗' : action.status === 'applied' ? '✓' : '-'} ${action.action}: ${action.details}`,
          );
        }
        warnSkippedWithReason(result.actions);
        for (const change of result.fileChanges) {
          humanInfo(
            `  changed ${change.path}${change.backupPath ? ` (backup: ${change.backupPath})` : ' (created)'}`,
          );
        }
        // T16902: a failed upgrade prints a failure envelope, so stdout and the exit code agree.
        const exitCode = cliError(
          message,
          1,
          {
            name: 'E_UPGRADE_FAILED',
            fix: failed?.fix,
            details: {
              scope: result.scope,
              dryRun: result.dryRun,
              actions: result.actions,
              errors: result.errors,
              summary: result.summary,
              fileChanges: result.fileChanges,
              stewardUnit,
            },
          },
          { operation: 'upgrade' },
        );
        process.exit(exitCode ?? 1);
      }

      if (!isDryRun) progress.step(globalOnly ? 2 : 4);

      // `cleo upgrade` is the explicit maintenance entrypoint; existing installs below
      // the managed floor are updated in place, never fresh-installed here.
      // T16902: a global-only run leaves AgentMBX alone, as a run outside a project always did.
      const agentmbxMaintenance =
        !isDryRun && !globalOnly && !isCiEnv(process.env)
          ? await (
              await import('@cleocode/core/orchestrate/agentmbx-host')
            ).maintainExistingAgentMbx({
              confirm: async () => true,
              onStart: () =>
                pushWarning({
                  code: 'W_AGENTMBX_MAINTENANCE_STARTED',
                  message: 'Updating AgentMBX in place.',
                  severity: 'info',
                }),
            })
          : null;
      if (agentmbxMaintenance) {
        if (agentmbxMaintenance.state === 'done') {
          pushWarning({
            code: 'W_AGENTMBX_MAINTENANCE_DONE',
            message: `AgentMBX updated in place to ${terminalSafe(agentmbxMaintenance.version ?? 'unknown')}; no new policy requested. Restart affected harness sessions if needed.`,
            severity: 'info',
          });
        } else {
          pushWarning({
            code: 'W_AGENTMBX_MAINTENANCE_INCOMPLETE',
            message: `AgentMBX maintenance incomplete: ${terminalSafe(agentmbxMaintenance.reason ?? 'unknown')}. Next: ${terminalSafe(agentmbxMaintenance.fix ?? 'agentmbx doctor')}`,
            severity: 'warn',
          });
        }
      }
      const projectNotice = `${
        result.actions.find((a) => a.action === 'project_upgrade')?.details ??
        'No CLEO project found here, so only the global part ran'
      }. AgentMBX was not touched. To upgrade a project, cd into it and run \`cleo upgrade\`.`;
      if (globalOnly) {
        pushWarning({ code: 'W_UPGRADE_NO_PROJECT', message: projectNotice, severity: 'info' });
      }
      cliOutput(
        {
          scope: result.scope,
          upToDate: result.upToDate,
          dryRun: result.dryRun,
          actions: result.actions,
          applied: result.applied,
          errors: result.errors.length > 0 ? result.errors : undefined,
          summary: result.summary,
          storageMigration: result.storageMigration,
          // T13409: every changed project file with the backup of its previous bytes.
          fileChanges: result.fileChanges,
          stewardUnit,
          ...(agentmbxMaintenance && { agentmbxMaintenance }),
        },
        { command: 'upgrade' },
      );

      const done = isDryRun
        ? 'Preview complete'
        : agentmbxMaintenance?.state === 'failed'
          ? 'Upgrade complete; AgentMBX needs attention'
          : 'Upgrade complete';
      progress.complete(globalOnly ? `${done}. ${projectNotice}` : done);
    } catch (err) {
      if (err instanceof CleoError) {
        progress.error(err.message);
        cliError(
          err.message,
          err.code,
          { name: 'CleoError', fix: err.fix },
          { operation: 'upgrade' },
        );
        process.exit(err.code);
      }
      progress.error('Unexpected error during upgrade');
      throw err;
    }
  },
});
