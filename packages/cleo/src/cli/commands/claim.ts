/**
 * CLI claim / unclaim commands — the caller session's leased task claim.
 * @task T473
 * @task T12502
 * @epic T443
 */

import { defineCommand } from 'citty';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * Native citty command for `cleo claim` — take, renew or override the caller
 * session's leased claim on a task (T12502). The human assignee is separate
 * (`cleo assignee`) and never written here.
 *
 * Dispatches to tasks.claim (mutate). Requires a bound session: the lease
 * names it as the holder. `cleo claim adopt <sessionId>` (T14996) claims every
 * task an orphaned session held, through `@cleocode/core/sessions/orphan-recovery`.
 */
export const claimCommand = defineCommand({
  meta: {
    name: 'claim',
    description:
      "Take, renew (--renew) or override (--take-over expired or closed holder, --force-claim live holder) your session's leased claim on a task",
  },
  args: {
    taskId: {
      type: 'positional',
      description:
        "Task ID to claim, 'show' / 'status' to read a lease (cleo claim show T123), or 'adopt' to take over an orphaned session's claims (cleo claim adopt <sessionId>)",
      required: true,
    },
    target: {
      type: 'positional',
      description:
        "With 'show' / 'status': the task whose lease to read (read-only); with 'adopt': the orphaned session",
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
      description:
        'Take over an expired lease or a claim left by an ended or orphaned session (audited)',
    },
    'force-claim': {
      type: 'boolean',
      description: 'Override a live claim with an owner decision (audited)',
    },
  },
  async run({ args }) {
    // T14996: cleo claim adopt <sessionId> claims, in one call, every task an orphaned session held.
    if (args.taskId === 'adopt') {
      const orphan = typeof args.target === 'string' ? args.target : '';
      if (!orphan) {
        cliError('cleo claim adopt needs the orphaned session id', 6, {
          name: 'E_VALIDATION',
          fix: 'cleo resume --board (data.orphans[].adopt names the command)',
        });
        process.exitCode = 6;
        return;
      }
      const { getProjectRoot } = await import('@cleocode/core/paths.js');
      const { adoptSessionClaims } = await import('@cleocode/core/sessions/orphan-recovery');
      cliOutput(await adoptSessionClaims(getProjectRoot(), orphan), {
        command: 'claim',
        operation: 'tasks.claim',
      });
      return;
    }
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
 * `--unowned` (T14926) releases, in one call, every claim whose agent has
 * been offline past the threshold (`--offline-minutes`, default
 * `CLEO_UNOWNED_AFTER_MINUTES` or 60), or only the named task's; each release
 * is audited and the result carries the `cleo orchestrate spawn` command that
 * reassigns the task. `--dry-run` lists them without releasing.
 *
 * Dispatches to tasks.unclaim (mutate); `--unowned` calls
 * `@cleocode/core/task-work/unowned-claims`.
 */
export const unclaimCommand = defineCommand({
  meta: {
    name: 'unclaim',
    description:
      "Release your session's claim lease on a task (--force-claim: another session's; --unowned: every claim whose agent is offline)",
  },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID to unclaim (optional with --unowned: all unowned claims)',
      required: false,
    },
    'force-claim': {
      type: 'boolean',
      description: "Release another session's lease (audited)",
    },
    unowned: {
      type: 'boolean',
      description:
        'Release claims whose agent has been offline past the threshold, for reassignment (audited)',
    },
    'offline-minutes': {
      type: 'string',
      description:
        'With --unowned: minutes of silence before an agent counts as offline (default 60)',
    },
    'dry-run': {
      type: 'boolean',
      description: 'With --unowned: list the unowned claims without releasing them',
    },
    'abandon-local': {
      type: 'boolean',
      description:
        'Release even though the task worktree has unpushed commits or uncommitted tracked changes; needs --reason (audited, T14776)',
    },
    reason: { type: 'string', description: 'Why the unsaved local work may be left behind' },
  },
  async run({ args }) {
    const taskId = typeof args.taskId === 'string' && args.taskId ? args.taskId : undefined;
    if (args.unowned !== true) {
      if (!taskId) {
        cliError('A task id is required (or pass --unowned)', 6, {
          name: 'E_VALIDATION',
          fix: 'cleo unclaim T1234, or cleo unclaim --unowned',
        });
        process.exitCode = 6;
        return;
      }
      await dispatchFromCli(
        'mutate',
        'tasks',
        'unclaim',
        {
          taskId,
          ...(args['force-claim'] === true ? { forceClaim: true } : {}),
          ...(args['abandon-local'] === true ? { abandonLocal: true } : {}),
          ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
        },
        { command: 'unclaim', operation: 'tasks.unclaim' },
      );
      return;
    }
    const raw = args['offline-minutes'];
    const offlineMinutes = raw === undefined ? undefined : Number(raw);
    if (offlineMinutes !== undefined && !(Number.isFinite(offlineMinutes) && offlineMinutes > 0)) {
      cliError('--offline-minutes must be a positive number', 6, {
        name: 'E_VALIDATION',
        fix: 'cleo unclaim --unowned --offline-minutes 90',
      });
      process.exitCode = 6;
      return;
    }
    const { getProjectRoot } = await import('@cleocode/core/paths.js');
    const { listUnownedClaims, releaseUnownedClaims } = await import(
      '@cleocode/core/task-work/unowned-claims'
    );
    const options = {
      ...(offlineMinutes !== undefined ? { offlineMinutes } : {}),
      ...(taskId ? { taskIds: [taskId] } : {}),
    };
    if (args['dry-run'] === true) {
      const { recoveryClaims } = await import('@cleocode/core/sessions/resume-board.js');
      const { failOnLeaseRefusal } = await import('@cleocode/core/store/writer-lease.js');
      const report = await failOnLeaseRefusal(() => listUnownedClaims(getProjectRoot(), options));
      cliOutput(recoveryClaims(report), {
        command: 'unclaim',
        operation: 'tasks.unclaim',
      });
      return;
    }
    cliOutput(await releaseUnownedClaims(getProjectRoot(), options), {
      command: 'unclaim',
      operation: 'tasks.unclaim',
    });
  },
});
