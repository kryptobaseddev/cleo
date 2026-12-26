/**
 * CLI complete command — mark a task as completed.
 *
 * Dispatches to the `tasks.complete` registry operation.
 *
 * As of v2026.4.78 (T832 / ADR-051), the `--force` flag has been removed.
 * Gates are satisfied by evidence-based `cleo verify --gate … --evidence …`
 * and re-validated at complete time. For genuine emergencies, set
 * `CLEO_OWNER_OVERRIDE=1` with `CLEO_OWNER_OVERRIDE_REASON=<reason>` on the
 * `cleo verify` call — the override is audited.
 *
 * As of T1073, the `--acknowledge-risk` flag allows bypassing the nexusImpact gate
 * when a task touches symbols with CRITICAL impact risk. The acknowledgment is
 * audited to `.cleo/audit/nexus-risk-ack.jsonl`.
 *
 * As of T1632, `cleo complete <epicId>` is REJECTED with E_EPIC_HAS_PENDING_CHILDREN
 * when the epic has pending or active children. Pass `--override-reason "<reason>"`
 * to bypass (audited to `.cleo/audit/premature-close.jsonl`).
 *
 * @task T4461
 * @task T832
 * @task T1632
 * @adr ADR-051
 * @epic T4454
 */

import { defineCommand } from 'citty';
import { dispatchRaw, handleRawError, maybeEmitDescribe } from '../../dispatch/adapters/cli.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { cliOutput } from '../renderers/index.js';

/**
 * Arguments of {@link completeCommand}, shared with `cleo done` so the `done`
 * spelling of `complete` accepts exactly the same flags (T12623).
 */
export const completeCommandArgs = {
  taskId: {
    type: 'positional',
    description: 'ID of the task to complete',
    required: true,
  },
  notes: {
    type: 'string',
    description: 'Completion notes',
  },
  changeset: {
    type: 'string',
    description: 'Changeset reference',
  },
  'verification-note': {
    type: 'string',
    description: 'Evidence that acceptance criteria were met',
  },
  'acknowledge-risk': {
    type: 'string',
    description: 'Reason for acknowledging CRITICAL impact risk (bypasses nexusImpact gate)',
  },
  'override-reason': {
    type: 'string',
    description:
      'Reason for bypassing E_EPIC_HAS_PENDING_CHILDREN guard (audited to .cleo/audit/premature-close.jsonl)',
  },
  // T10509 — AC-coverage gate (load-bearing IVTR closure)
  'waive-ac': {
    type: 'string',
    description:
      'Comma-separated AC tokens (UUIDs or AC<n> aliases) to waive from the AC-coverage gate. Requires --waive-reason. Audited to .cleo/audit/ac-waiver.jsonl.',
  },
  'waive-reason': {
    type: 'string',
    description: 'Mandatory justification text for --waive-ac. Captured verbatim in the audit row.',
  },
  // T14812 — who approved the AC waiver
  'approved-by': {
    type: 'string',
    description:
      'Who approved the --waive-ac waiver; recorded in .cleo/audit/ac-waiver.jsonl next to the reason.',
  },
  // T10538 — cancelled-child waiver gate (PM-Core V2 agent-trust)
  'waive-cancelled-children': {
    type: 'string',
    description:
      'Reason for completing a parent that has cancelled children. Cancelled work does not silently satisfy completion; the reason is audited to .cleo/audit/cancelled-child-waiver.jsonl.',
  },
  // T11954 (DHQ-071) — depends-edge waiver for stale/over-specified deps
  'waive-depends': {
    type: 'string',
    description:
      'Reason for completing a task whose own work is done but whose depends edges point at not-yet-terminal tasks (stale/over-specified). Audited to .cleo/audit/depends-waiver.jsonl.',
  },
  // T14776 — saved gate override
  'abandon-local': {
    type: 'boolean',
    description:
      'Complete even though the task worktree has unpushed commits or uncommitted tracked changes; needs --reason (audited to .cleo/audit/worktree-lifecycle.jsonl)',
  },
  reason: {
    type: 'string',
    description: 'With --abandon-local: why the unsaved local work may be left behind',
  },
  // T12503 — optimistic concurrency
  'if-match': {
    type: 'string',
    description:
      'Fail with E_CONFLICT unless the task updatedAt still equals this version (from cleo show). Guards against completing over a concurrent edit.',
  },
  // --no-integrate skips merging; terminal-task cleanup retains branches.
  integrate: {
    type: 'boolean',
    default: true,
    description:
      'Merge a CLEO-provisioned task/<id> worktree into the local default branch on completion (never pushed). --no-integrate (or CLEO_NO_AUTO_WORKTREE_COMPLETE=1) skips merging; proven-safe worktree cleanup still runs and retains branches. cleo done --plan shows the decision.',
  },
} as const;

/**
 * `tasks.complete` dispatch params from parsed `complete` flags — shared with
 * `cleo done`, which completes through the same operation (T12625).
 *
 * @param args - Parsed values of {@link completeCommandArgs}.
 * @returns The dispatch params, byte-identical to what `cleo complete` sends.
 */
export function completeDispatchParams(args: {
  taskId: string;
  [flag: string]: unknown;
}): Record<string, unknown> {
  const str = (key: string): string | undefined => args[key] as string | undefined;
  return {
    taskId: args.taskId,
    notes: str('notes'),
    changeset: str('changeset'),
    verificationNote: str('verification-note'),
    acknowledgeRisk: str('acknowledge-risk'),
    overrideReason: str('override-reason'),
    // T10509 — AC-coverage gate waiver path
    waiveAc: str('waive-ac'),
    waiveReason: str('waive-reason'),
    // T14812 — who approved the AC waiver
    waiveApprovedBy: str('approved-by'),
    // T10538 — cancelled-child waiver (PM-Core V2 agent-trust)
    cancelledChildWaiverReason: str('waive-cancelled-children'),
    // T11954 (DHQ-071) — depends-edge waiver for stale/over-specified deps
    waiveDependsReason: str('waive-depends'),
    // T14776 — saved gate override
    ...(args['abandon-local'] === true ? { abandonLocal: true } : {}),
    ...(typeof args.reason === 'string' ? { abandonReason: args.reason } : {}),
    // T12503 — optimistic concurrency
    expectedUpdatedAt: str('if-match'),
    // T13637 — `cleo done --pr <n>`: complete through the PR the plan judged
    prNumber: args.pr === undefined ? undefined : Number(args.pr),
    // T14053 — skip worktree integration
    ...(negatedFlag(args, 'integrate') ? { noIntegrate: true } : {}),
  };
}

/**
 * Complete command — marks the given task as done.
 *
 * `cleo done` (done.ts) delegates here unchanged when `--plan` is absent.
 */
export const completeCommand = defineCommand({
  meta: {
    name: 'complete',
    description: 'Mark a task as completed (requires active session)',
  },
  args: completeCommandArgs,
  async run({ args }) {
    // T11692 (DHQ-057) — `cleo complete --describe` prints the op's I/O schema
    // (completion is a status mutation → the task lands at /data/updated/0).
    if (maybeEmitDescribe('mutate', 'tasks', 'complete', { command: 'complete' })) return;

    const response = await dispatchRaw('mutate', 'tasks', 'complete', completeDispatchParams(args));

    if (!response.success) {
      handleRawError(response, { command: 'complete', operation: 'tasks.complete' });
    }

    const data = response.data as Record<string, unknown> | undefined;

    // gh#1411: when the mutate-projection middleware has already reduced the
    // payload to the minimal envelope, pass it through UNCHANGED.
    //
    // `createMutateMinimalEnvelope` stamps `meta.mutateProjection` for exactly
    // this decision — its docblock says the stamp exists "so consumers can
    // distinguish a minimal envelope from a full record without
    // re-implementing the policy". This handler was the one consumer that
    // re-implemented it, and got it wrong.
    //
    // The line below used to read `data?.task ?? data`, under a comment
    // saying the engine "may return {task: {...}} or the task record
    // directly". Post-T9931 it returns neither: it returns a mutation
    // envelope `{count, created, updated, deleted, ids, ...}`. `data.task` is
    // then undefined, so the fallback took the whole envelope and nested it
    // AGAIN under `task` — putting the task id at `/data/task/updated/0`
    // while `--field` resolves against the flat projected shape. Every
    // documented pointer missed, including the three the resulting
    // E_FIELD_NOT_FOUND recommended, so an agent following the `fix` field
    // re-ran the failing command verbatim.
    //
    // `cleo update` was unaffected because it passes `response.data` straight
    // to `cliOutput` (update.ts). `complete` was the only command in the CLI
    // that rewrapped, which is why the sibling-verb control in gh#1411 showed
    // identical pointers resolving there and failing here.
    if (response.meta.mutateProjection === 'mvi') {
      cliOutput(response.data, { command: 'complete', operation: 'tasks.complete' });
      return;
    }

    // Verbose path (`--full` / `--verbose` / `--human`): the engine's own
    // `{task: {...}}` shape is the contract, and the diagnostic keys below
    // survive because no projection stripped them.
    const task = data?.task ?? data;
    const output: Record<string, unknown> = { task };
    // T12102 (gh#1196) — idempotent complete: surface the no-op marker +
    // note so the agent sees "already done, nothing to do" with exit 0.
    if (data?.alreadyDone === true) {
      output['alreadyDone'] = true;
    }
    if (typeof data?.note === 'string') {
      output['note'] = data.note;
    }
    const autoCompleted = data?.autoCompleted;
    if (Array.isArray(autoCompleted) && autoCompleted.length > 0) {
      output['autoCompleted'] = autoCompleted;
    }
    const unblockedTasks = data?.unblockedTasks;
    if (Array.isArray(unblockedTasks) && unblockedTasks.length > 0) {
      output['unblockedTasks'] = unblockedTasks;
    }
    // T12660 — completing the focused task clears the pointer.
    if (typeof data?.focusCleared === 'boolean') output['focusCleared'] = data.focusCleared;
    if (data?.nextSuggested !== undefined) output['nextSuggested'] = data.nextSuggested;
    // T15353 — local-ancestry mode recorded when completed in a no-remote repo.
    if (data?.localAncestry && typeof data.localAncestry === 'object') {
      output['localAncestry'] = data.localAncestry;
    }
    // T14053 — the one worktree integration result (merge/skip/refuse).
    if (data?.integration && typeof data.integration === 'object') {
      output['integration'] = data.integration;
    }
    if (Array.isArray(data?.worktreeRelease) && data.worktreeRelease.length > 0) {
      output['worktreeRelease'] = data.worktreeRelease;
    }

    cliOutput(output, { command: 'complete', operation: 'tasks.complete' });
  },
});
