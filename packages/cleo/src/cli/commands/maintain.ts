/**
 * CLI command: cleo maintain — one bounded, locked BRAIN maintenance pass
 * across every NEXUS-registered project (D11255 steward, T14749).
 *
 * Thin dispatch: the pass, its store locks, attempt rows and budget live in
 * `@cleocode/core/memory/maintain`; the scheduler unit that runs it
 * (`--install-unit`, `--uninstall-unit`) in `@cleocode/core/memory/steward-unit`.
 *
 * @task T14749
 * @epic T14723
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/** Parse a positive integer flag; undefined when absent, NaN when invalid. */
function positiveInt(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : Number.NaN;
}

/** cleo maintain — run one maintenance pass. */
export const maintainCommand = defineCommand({
  meta: {
    name: 'maintain',
    description:
      "Check the integrity of CLEO itself and of every registered project store. Restores CLEO's own shipped schema and template files, with a backup, and reports everything else with its fix command. Changes no memory; this is what the scheduler runs. With --consolidate, run one bounded BRAIN maintenance pass instead: per store, take its dream lock, shared with every dream entry (a concurrent run skips it with E_MAINTAIN_LOCKED), record an attempt row before any change, run the reversible consolidation and close the attempt with success or a named failure. Never deletes from synced tables and never runs brain compact or purges.",
  },
  args: {
    'max-seconds': {
      type: 'string',
      description:
        'Time budget of the pass in seconds (default 300), checked between consolidation steps',
    },
    'max-projects': {
      type: 'string',
      description: 'Most stores visited by the pass (default 25)',
    },
    'max-rss-mb': {
      type: 'string',
      description: 'Memory ceiling in MB (default 1024), checked between consolidation steps',
    },
    consolidate: {
      type: 'boolean',
      description:
        'Also consolidate BRAIN memory in every visited store: merge, promote, decay and deactivate memories. Heavy, and hides merged memories from search (reversible); the scheduled pass never does it. Says what it would do; add --yes to start.',
    },
    yes: {
      type: 'boolean',
      description: 'Start --consolidate. Without it, --consolidate only says what it would do.',
    },
    'dry-run': {
      type: 'boolean',
      description:
        'Only run the integrity self-check and show what it finds and would repair. Changes nothing and visits no project.',
    },
    'install-unit': {
      type: 'boolean',
      description:
        'Install or re-pin the per-machine scheduler unit that runs cleo maintain (launchd on macOS, systemd user timer on Linux; Windows prints Task Scheduler steps), even after --uninstall-unit. Runs no pass.',
    },
    'uninstall-unit': {
      type: 'boolean',
      description:
        'Unload and remove the scheduler unit and record the opt-out, so cleo init and cleo upgrade leave it off until --install-unit. Runs no pass.',
    },
  },
  async run({ args, rawArgs }) {
    // A switch given a value ("--yes=false", "--yes 0") reads as on, so refuse it.
    const valued = rawArgs.find((arg) =>
      /^--(consolidate|yes|dry-?run|install-?unit|uninstall-?unit)=/i.test(arg),
    );
    if (valued !== undefined || args._.length > 0) {
      cliError(
        `maintain: ${valued ?? args._[0]}: --consolidate, --yes, --dry-run, --install-unit and --uninstall-unit take no value; leave one out to turn it off`,
        ExitCode.INVALID_INPUT,
        { name: 'E_VALIDATION', fix: 'cleo maintain' },
      );
      process.exit(ExitCode.INVALID_INPUT);
    }
    if (args['install-unit'] || args['uninstall-unit']) {
      const unit = await import('@cleocode/core/memory/steward-unit');
      const result = args['uninstall-unit']
        ? unit.uninstallStewardUnit()
        : unit.ensureStewardUnit({ force: true });
      cliOutput(result, { command: 'maintain', operation: 'maintain.unit' });
      if (result.status === 'failed') process.exit(ExitCode.GENERAL_ERROR);
      return;
    }
    const seconds = positiveInt(args['max-seconds']);
    const maxProjects = positiveInt(args['max-projects']);
    const rssMb = positiveInt(args['max-rss-mb']);
    if ([seconds, maxProjects, rssMb].some((v) => Number.isNaN(v))) {
      cliError(
        'maintain: --max-seconds, --max-projects and --max-rss-mb take positive integers',
        ExitCode.INVALID_INPUT,
        { name: 'E_VALIDATION', fix: 'cleo maintain --max-seconds 300 --max-projects 25' },
      );
      process.exit(ExitCode.INVALID_INPUT);
    }
    if (args.consolidate && !args.yes) {
      cliOutput(
        {
          started: false,
          changes: `merges, promotes, decays and deactivates memories in up to ${maxProjects ?? 25} registered project stores`,
          backup: 'none is taken; merges keep a rollback receipt, score and tier changes do not',
          modelCalls: 0,
          cost: 0,
          knownProblems: 'can overrun its time budget and hide verified memories (T15928)',
          start: 'cleo maintain --consolidate --yes',
        },
        { command: 'maintain', operation: 'maintain.plan' },
      );
      return;
    }
    const { runStewardChecks, STEWARD_CHECK_BUDGET_MS } = await import(
      '@cleocode/core/memory/steward-check'
    );
    if (args['dry-run']) {
      const selfCheck = await runStewardChecks({ dryRun: true });
      cliOutput({ selfCheck }, { command: 'maintain', operation: 'maintain.check' });
      return;
    }
    const { capStewardLog, isScheduledPass, recordStewardRun } = await import(
      '@cleocode/core/memory/steward-unit'
    );
    // Only the scheduler's own passes count, or one run by hand would hide a dead schedule.
    const recordRun = isScheduledPass() ? recordStewardRun : () => {};
    const startedAt = new Date().toISOString();
    // T15926: recorded before any work, so a pass that dies early is reported.
    recordRun({ startedAt });
    try {
      // T14750: keep the log the scheduler unit appends to bounded.
      capStewardLog();
      const { DEFAULT_MAINTAIN_BUDGET, runMaintain } = await import(
        '@cleocode/core/memory/maintain'
      );
      // T15925: CLEO's own integrity first, so a pass that then fails still
      // checked it. It never throws, and leaves the pass most of its time.
      const totalMs =
        seconds === undefined ? DEFAULT_MAINTAIN_BUDGET.maxDurationMs : seconds * 1000;
      const checkStarted = Date.now();
      const selfCheck = await runStewardChecks({
        budgetMs: Math.min(STEWARD_CHECK_BUDGET_MS, totalMs / 5),
      });
      const result = await runMaintain({
        checkOnly: !args.consolidate,
        budget: {
          maxDurationMs: Math.max(1, totalMs - (Date.now() - checkStarted)),
          ...(maxProjects !== undefined && { maxProjects }),
          ...(rssMb !== undefined && { maxRssBytes: rssMb * 1024 * 1024 }),
        },
      });
      const { total, failed, checked, succeeded } = result.summary;
      const ok = failed === 0 || checked + succeeded > 0;
      recordRun({
        startedAt,
        finishedAt: new Date().toISOString(),
        ok,
        ...(failed > 0 && { failed }),
        ...(!ok && { error: `none of the ${total} registered projects could be read` }),
      });
      cliOutput({ ...result, selfCheck }, { command: 'maintain', operation: 'maintain.run' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      recordRun({
        startedAt,
        finishedAt: new Date().toISOString(),
        ok: false,
        error: message,
      });
      cliError(`maintain failed: ${message}`, ExitCode.GENERAL_ERROR, { name: 'E_INTERNAL' });
      process.exit(ExitCode.GENERAL_ERROR);
    }
  },
});
