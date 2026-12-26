/**
 * `cleo doctor workers`: read-only inventory of dispatched workers in flight
 * at the last unclean stop, with each worker's task, last reported SHA, last
 * heartbeat, git remote state, provider failure kind, and canonical outcome
 * (`done`, `failed`, `lost`, `unknown`) (T15780).
 *
 * Strictly read-only: mutates no store, session, claim, worktree, or Orca
 * dispatch. Core and adapter modules load lazily so `cleo doctor` startup
 * stays within the gate 39 module budget.
 *
 * @task T15780
 */

import { defineCommand } from '../lib/define-cli-command.js';
import { cliOutput } from '../renderers/index.js';

/**
 * `cleo doctor workers` subcommand.
 *
 * @task T15780
 */
export const doctorWorkersCommand = defineCommand({
  meta: {
    name: 'workers',
    description:
      'List every dispatched worker in flight at the last unclean stop with task, last reported SHA, last heartbeat, provider failure kind, and outcome (read-only).',
  },
  args: {
    all: {
      type: 'boolean',
      description:
        'Include all recorded workers, not only those in flight at the last unclean stop',
    },
    'skip-orca': {
      type: 'boolean',
      description: 'Skip passive Orca active-worker roster probe (local/offline mode)',
    },
    'skip-git': {
      type: 'boolean',
      description: 'Skip git worktree and remote ref probes (store-only mode)',
    },
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }) {
    const [{ inspectCrashWorkers }, { getProjectRoot, resolveStoreOwnerRoot }] = await Promise.all([
      import('@cleocode/core/sessions/crash-workers.js'),
      import('@cleocode/core/paths.js'),
    ]);
    const skipOrca = args['skip-orca'] === true;
    const readOrcaActiveWorkers = skipOrca
      ? undefined
      : async (root: string) => {
          const { OrcaExecutionBackend } = await import('@cleocode/adapters/orca-execution');
          return new OrcaExecutionBackend().activeWorkers(root);
        };
    const projectRoot = resolveStoreOwnerRoot(getProjectRoot());
    const report = await inspectCrashWorkers(projectRoot, {
      all: args.all === true,
      skipOrca,
      skipGit: args['skip-git'] === true,
      readOrcaActiveWorkers,
    });
    const { total, done, failed, lost, unknown, pushedWithoutReport } = report.summary;
    const pushPart =
      pushedWithoutReport > 0 ? `, ${pushedWithoutReport} pushed without reporting` : '';
    const message = `${total} worker(s): ${done} done, ${failed} failed, ${lost} lost, ${unknown} unknown${pushPart} (coverage: ${report.coverage}).`;
    const { duplicateSessions } = await import('@cleocode/core/sessions/role-guard.js');
    cliOutput(
      { ...report, ...(await duplicateSessions(projectRoot, true)) },
      { command: 'doctor', operation: 'doctor.workers.run', message },
    );
  },
});
