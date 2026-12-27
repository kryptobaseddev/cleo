/** Thin entrypoint for copy-only project/global store recovery. */
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { getProjectRoot, isMissingProjectError } from '@cleocode/core/project-scope';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/** Recover readable rows onto a validated snapshot and atomically publish the result. */
export const doctorRepairStoreCommand = defineCommand({
  meta: {
    name: 'repair-store',
    description: 'Losslessly repair a damaged cleo.db, preserving originals and a recovery receipt',
  },
  args: {
    global: {
      type: 'boolean',
      description: 'Select the global store for repair or loss acknowledgement',
      default: false,
    },
    'dry-run': {
      type: 'boolean',
      description: 'Salvage and validate temporary copies without writing to .cleo',
      default: false,
    },
    'acknowledge-loss': {
      type: 'boolean',
      description:
        'Record who checked the selected store for possible loss and when. Incompatible with --dry-run.',
      default: false,
    },
    'confirm-owner-store': {
      type: 'boolean',
      description: 'Allow a worktree invocation to repair its owning project store',
      default: false,
    },
  },
  async run({ args }): Promise<void> {
    if (args['dry-run'] && args['acknowledge-loss']) {
      cliError(
        '--dry-run cannot be combined with --acknowledge-loss.',
        ExitCode.VALIDATION_ERROR,
        {
          name: 'E_VALIDATION',
          fix: 'Use --dry-run alone to preview a repair. Acknowledge loss separately after checking the affected store.',
        },
        { command: 'doctor repair-store' },
      );
      process.exitCode = ExitCode.VALIDATION_ERROR;
      return;
    }
    let projectRoot = process.cwd();
    if (!args.global) {
      try {
        projectRoot = getProjectRoot();
      } catch (error) {
        if (!isMissingProjectError(error)) throw error;
      }
    }
    const { acknowledgeStoreLossFromDoctor, repairStoresFromDoctor } = await import(
      '@cleocode/core/store/repair-store.js'
    );
    const scope = args.global ? 'global' : 'project';
    if (args['acknowledge-loss']) {
      const acknowledged = await acknowledgeStoreLossFromDoctor({ projectRoot, scope });
      cliOutput({ acknowledged }, { command: 'doctor', operation: 'doctor.repair-store' });
      return;
    }
    const stores = await repairStoresFromDoctor({
      projectRoot,
      cwd: process.cwd(),
      scope,
      dryRun: args['dry-run'] === true,
      confirmOwnerStore: args['confirm-owner-store'] === true,
    });
    cliOutput({ stores }, { command: 'doctor', operation: 'doctor.repair-store' });
  },
});
