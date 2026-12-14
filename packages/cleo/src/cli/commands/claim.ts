/**
 * CLI claim / unclaim commands — the caller session's leased task claim.
 * @task T473
 * @task T12502
 * @epic T443
 */

import { defineCommand } from 'citty';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';

/**
 * Native citty command for `cleo claim` — take, renew or override the caller
 * session's leased claim on a task (T12502). The human assignee is separate
 * (`cleo assignee`) and never written here.
 *
 * Dispatches to tasks.claim (mutate). Requires a bound session: the lease
 * names it as the holder.
 */
export const claimCommand = defineCommand({
  meta: {
    name: 'claim',
    description:
      "Take, renew (--renew) or override (--take-over expired, --force-claim live) your session's leased claim on a task",
  },
  args: {
    taskId: {
      type: 'positional',
      description: "Task ID to claim, or 'show' / 'status' to read a lease (cleo claim show T123)",
      required: true,
    },
    target: {
      type: 'positional',
      description: "With 'show' / 'status': the task whose lease to read (read-only)",
      required: false,
    },
    agent: {
      type: 'string',
      description:
        "Agent ID recorded with the lease (default: the session's agent / CLEO_AGENT_ID)",
    },
    renew: {
      type: 'boolean',
      description:
        'Renew your own lease on the task; an expired one is revived while no other session has claimed the task',
    },
    'take-over': {
      type: 'boolean',
      description: "Take over another session's EXPIRED lease (audited)",
    },
    'force-claim': {
      type: 'boolean',
      description: "Take over another session's LIVE lease (audited)",
    },
  },
  async run({ args }) {
    // T14863: cleo claim show T123 / claim status T123 reads the lease and never writes.
    if (args.taskId === 'show' || args.taskId === 'status') {
      await dispatchFromCli(
        'query',
        'tasks',
        'claim.show',
        { taskId: args.target as string },
        { command: 'claim', operation: 'tasks.claim.show' },
      );
      return;
    }
    await dispatchFromCli(
      'mutate',
      'tasks',
      'claim',
      {
        taskId: args.taskId as string,
        ...(typeof args.agent === 'string' && args.agent ? { agentId: args.agent } : {}),
        ...(args.renew === true ? { renew: true } : {}),
        ...(args['take-over'] === true ? { takeOver: true } : {}),
        ...(args['force-claim'] === true ? { forceClaim: true } : {}),
      },
      { command: 'claim', operation: 'tasks.claim' },
    );
  },
});

/**
 * Native citty command for `cleo unclaim` — release your session's claim
 * lease on a task (T12502). `--force-claim` releases another session's lease
 * (audited).
 *
 * Dispatches to tasks.unclaim (mutate).
 */
export const unclaimCommand = defineCommand({
  meta: {
    name: 'unclaim',
    description: "Release your session's claim lease on a task (--force-claim: another session's)",
  },
  args: {
    taskId: { type: 'positional', description: 'Task ID to unclaim', required: true },
    'force-claim': {
      type: 'boolean',
      description: "Release another session's lease (audited)",
    },
    'abandon-local': {
      type: 'boolean',
      description:
        'Release even though the task worktree has unpushed commits or uncommitted tracked changes; needs --reason (audited, T14776)',
    },
    reason: { type: 'string', description: 'Why the unsaved local work may be left behind' },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'tasks',
      'unclaim',
      {
        taskId: args.taskId as string,
        ...(args['force-claim'] === true ? { forceClaim: true } : {}),
        ...(args['abandon-local'] === true ? { abandonLocal: true } : {}),
        ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
      },
      { command: 'unclaim', operation: 'tasks.unclaim' },
    );
  },
});
