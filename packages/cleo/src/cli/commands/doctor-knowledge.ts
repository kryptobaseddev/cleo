/**
 * Foreground project knowledge assessment and sourced repair CLI.
 *
 * Code placed in `packages/cleo/` per Package-Boundary Check — verified
 * against AGENTS.md. Domain logic remains in the core doctor service.
 */

import { readFile } from 'node:fs/promises';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import type { KnowledgeRepairPreparation } from '@cleocode/contracts/knowledge-health';
import {
  applyPreparedKnowledgeRepair,
  cancelPreparedKnowledgeRepair,
  createKnowledgeRepairInvocation,
  fixKnowledge,
  inspectPreparedKnowledgeRepair,
  KnowledgeRepairError,
  listPreparedKnowledgeRepairs,
  parseKnowledgeRepairProposal,
  prepareKnowledgeRepair,
  prepareKnowledgeRollback,
  resumePreparedKnowledgeRepair,
  runKnowledgeDoctor,
} from '@cleocode/core/doctor/knowledge.js';
import { getProjectRoot } from '@cleocode/core/paths.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/** Assess knowledge, preview repairs, submit sourced resolutions, or restore a receipt. */
export const doctorKnowledgeSubcommand = defineCommand({
  meta: {
    name: 'knowledge',
    description: 'Assess project knowledge and apply bounded, sourced, reversible repairs',
  },
  args: {
    fix: {
      type: 'boolean',
      description:
        'Apply every deterministic repair to confirmed derived defects, each with its own receipt',
    },
    'dry-run': { type: 'boolean', description: 'Preview findings and proposals without mutations' },
    resolve: { type: 'string', description: 'Apply a sourced repair proposal from a JSON file' },
    prepare: { type: 'string', description: 'Persist a sourced JSON proposal without applying it' },
    apply: {
      type: 'string',
      description: 'Apply an immutable prepared job under a fresh bounded attempt',
    },
    jobs: {
      type: 'boolean',
      description: 'Discover durable repairs for an explicit original actor',
    },
    cursor: { type: 'string', description: 'Exact JSON nextCursor from the preceding --jobs page' },
    inspect: {
      type: 'string',
      description: 'Inspect a prepared job, retained receipts and lifecycle ledger',
    },
    cancel: {
      type: 'string',
      description: 'Request cancellation; committed repair effects are preserved',
    },
    resume: {
      type: 'string',
      description: 'Explicitly retry recoverable work while retaining prior attempts',
    },
    actor: {
      type: 'string',
      description: 'Explicit stable repair actor; must match prepared work',
    },
    links: {
      type: 'string',
      description:
        'Preview your choice for each observation whose successor is missing or loops: ' +
        '<id>=restore (bring back), <id>=end (keep hidden with an end date) or <id>=<successor id>, ' +
        'separated by commas. Or all=end-date: give every observation that has a valid successor ' +
        'but no end date the date its successor was created. Rows that ended long ago may lose their embedding at the ' +
        'next cleo brain compact --apply; it can be made again. --fix applies all or none; cleo memory supersede-rollback undoes it. ' +
        'A missing successor may not have synced yet: check cleo cloud status first',
    },
    'confirm-missing': {
      type: 'boolean',
      description:
        'With --links: restore although the successor is missing and received sync changes still wait',
    },
    scope: { type: 'string', description: 'Store of --links: project (default) or global' },
    'proposal-id': {
      type: 'string',
      description: 'Immutable proposal identity for job operations or new rollback',
    },
    limit: {
      type: 'string',
      description: 'Page size: --jobs 1–100 (default 25); inspection 1–1000 (default 100)',
    },
    offset: { type: 'string', default: '0', description: 'Inspection ledger page offset' },
    rollback: {
      type: 'string',
      description: 'Restore a prior repair receipt after checking its post-state',
    },
    decision: {
      type: 'string',
      description:
        'Assess explicit decision-to-task-to-code evidence and supported linking actions',
    },
    task: {
      type: 'string',
      description: 'Include evidence-derived footprint findings for one task',
    },
    'budget-ms': {
      type: 'string',
      default: '2000',
      description:
        'Shared invocation budget in milliseconds (1–120000), default 2000; synchronous work is cooperative',
    },
    json: { type: 'boolean', description: 'Output one structured envelope' },
  },
  async run({ args }) {
    // Capture both before proposal-file I/O or any other asynchronous boundary.
    const startedAt = Date.now();
    const root = getProjectRoot();
    let context: OperationExecutionContext | undefined;
    let pending: KnowledgeRepairPreparation | undefined;
    try {
      const budgetMs = Number(args['budget-ms']);
      if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 120000)
        throw new KnowledgeRepairError(
          'E_REPAIR_INPUT',
          '--budget-ms must be an integer between 1 and 120000.',
        );
      const deadlineAt = startedAt + budgetMs;
      const actions = [
        args.fix,
        args.resolve,
        args.rollback,
        args.prepare,
        args.apply,
        args.inspect,
        args.cancel,
        args.resume,
        args.jobs,
      ];
      if (actions.filter(Boolean).length > 1)
        throw new KnowledgeRepairError(
          'E_REPAIR_INPUT',
          'Select exactly one repair lifecycle action.',
        );
      if (
        args['dry-run'] &&
        (args.prepare ||
          args.apply ||
          args.inspect ||
          args.cancel ||
          args.resume ||
          args.rollback ||
          args.jobs)
      )
        throw new KnowledgeRepairError(
          'E_REPAIR_INPUT',
          '--dry-run cannot execute a repair lifecycle action.',
        );
      const lifecycle = actions.some(Boolean) && !args['dry-run'];
      if (lifecycle && !args.actor?.trim())
        throw new KnowledgeRepairError(
          'E_REPAIR_ACTOR',
          '--actor explicitly identifies the stable repair caller.',
        );
      if (
        (args.apply || args.inspect || args.cancel || args.resume || args.rollback) &&
        !args['proposal-id']?.trim()
      )
        throw new KnowledgeRepairError(
          'E_REPAIR_INPUT',
          '--proposal-id must identify the immutable prepared input or new rollback.',
        );
      if ((args.scope !== undefined || args['confirm-missing']) && args.links === undefined)
        throw new KnowledgeRepairError(
          'E_REPAIR_INPUT',
          '--scope and --confirm-missing require --links.',
        );
      if (args.links !== undefined) {
        const store = args.scope ?? 'project';
        if (store !== 'project' && store !== 'global')
          throw new KnowledgeRepairError('E_REPAIR_INPUT', '--scope is project or global.');
        if (actions.filter(Boolean).length > (args.fix ? 1 : 0) || args.task || args.decision)
          throw new KnowledgeRepairError(
            'E_REPAIR_INPUT',
            '--links combines only with --scope, --confirm-missing, --fix, --actor and --dry-run.',
          );
        const { parseObservationLinkChoices } = await import(
          '@cleocode/core/memory/supersede-repair'
        );
        const parsed = parseObservationLinkChoices(args.links);
        if (!parsed.ok) throw new KnowledgeRepairError('E_REPAIR_INPUT', parsed.reason);
        const { repairObservationLinks } = await import(
          '@cleocode/core/memory/observation-supersede'
        );
        cliOutput(
          await repairObservationLinks(root, {
            store,
            choices: parsed.choices,
            actor: lifecycle ? args.actor : undefined,
            confirmMissing: args['confirm-missing'],
          }),
          { command: 'doctor', operation: 'doctor.knowledge' },
        );
        return;
      }
      if (args.cursor && !args.jobs)
        throw new KnowledgeRepairError('E_REPAIR_INPUT', '--cursor requires --jobs.');
      if (args.jobs) {
        if (args['proposal-id'] || Number(args.offset) !== 0)
          throw new KnowledgeRepairError(
            'E_REPAIR_INPUT',
            '--jobs uses its returned cursor, not proposal identity or offset.',
          );
        // The inventory key names this read invocation; it never impersonates a stored proposal.
        context = await createKnowledgeRepairInvocation(
          root,
          args.actor!,
          'knowledge-inventory',
          deadlineAt,
        );
        cliOutput(
          await listPreparedKnowledgeRepairs(context, {
            limit: Number(args.limit ?? '25'),
            after: args.cursor === undefined ? undefined : JSON.parse(args.cursor),
          }),
          { command: 'doctor', operation: 'doctor.knowledge' },
        );
        return;
      }
      const proposal =
        args.prepare || args.resolve
          ? parseKnowledgeRepairProposal(await readFile((args.prepare || args.resolve)!, 'utf8'))
          : undefined;
      if (proposal && args['proposal-id'] && proposal.id !== args['proposal-id'])
        throw new KnowledgeRepairError(
          'E_REPAIR_INPUT',
          '--proposal-id differs from the sourced proposal.',
        );
      if (!lifecycle || args.fix) {
        const report = lifecycle
          ? await fixKnowledge(root, args.actor!, deadlineAt, {
              taskId: args.task,
              decisionId: args.decision,
              proposalId: args['proposal-id'],
            })
          : await runKnowledgeDoctor(root, {
              budgetMs: Math.max(0, deadlineAt - Date.now()),
              dryRun: true,
              proposal,
              taskId: args.task,
              decisionId: args.decision,
            });
        cliOutput(report, { command: 'doctor', operation: 'doctor.knowledge' });
        return;
      }
      const proposalId = proposal?.id ?? args['proposal-id'];
      if (!proposalId || !args.actor)
        throw new KnowledgeRepairError(
          'E_REPAIR_INPUT',
          'Explicit actor and immutable proposal identity are required.',
        );
      context = await createKnowledgeRepairInvocation(root, args.actor, proposalId, deadlineAt);
      if (args.inspect) {
        cliOutput(
          await inspectPreparedKnowledgeRepair(
            context,
            args.inspect,
            Number(args.limit ?? '100'),
            Number(args.offset),
          ),
          { command: 'doctor', operation: 'doctor.knowledge' },
        );
        return;
      }
      if (args.cancel) {
        cliOutput(await cancelPreparedKnowledgeRepair(context, args.cancel), {
          command: 'doctor',
          operation: 'doctor.knowledge',
        });
        return;
      }
      if (proposal) pending = await prepareKnowledgeRepair(context, proposal);
      else if (args.rollback) pending = await prepareKnowledgeRollback(context, args.rollback);
      if (args.prepare) {
        cliOutput(pending, { command: 'doctor', operation: 'doctor.knowledge' });
        return;
      }
      const jobId = pending?.jobId ?? args.apply ?? args.resume;
      if (!jobId) throw new KnowledgeRepairError('E_REPAIR_INPUT', 'A prepared job is required.');
      const result = args.resume
        ? await resumePreparedKnowledgeRepair(context, jobId)
        : await applyPreparedKnowledgeRepair(context, jobId);
      cliOutput(result, { command: 'doctor', operation: 'doctor.knowledge' });
    } catch (error) {
      cliError(
        error instanceof Error ? error.message : String(error),
        6,
        {
          name:
            error instanceof Error && 'code' in error && typeof error.code === 'string'
              ? error.code
              : 'E_REPAIR_INPUT',
          details: {
            prepared: pending,
            attemptFailure:
              error instanceof KnowledgeRepairError ? error.attemptFailure : undefined,
            recoveryState: error instanceof KnowledgeRepairError ? error.recoveryState : undefined,
            deadlineAt: context?.deadlineAt,
            elapsedMs: Date.now() - startedAt,
          },
        },
        { operation: 'doctor.knowledge' },
      );
      process.exitCode = 6;
    } finally {
      context?.close();
    }
  },
});
