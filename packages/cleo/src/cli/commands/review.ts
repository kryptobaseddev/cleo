/**
 * `cleo review` — independent per-AC review of a PR or local evidence.
 * Use `local` in place of the PR number for a local packet or verdict.
 *
 * - `packet <pr> --task <id>`: the PR diff at its head and the task's
 *   criteria, nothing the author wrote about the change (no title, body,
 *   comments, commit messages or changesets). Hand it to a reviewer agent.
 * - `verdict <pr> --task <id> --ac ACn --met|--unmet --reason <text> --packet <sha256>`:
 *   record the reviewer's verdict under its own CLEO session, bound to the
 *   PR head. Refused from an author of the task, or when the packet changed.
 * - `approve <pr> --reason <text> [--task <ids>]` (T14825): the one call to approve a PR in CLEO. Records a
 *   `met` verdict for every criterion the PR's Closes:/Refs: lines name (or every criterion of the
 *   `--task` ids) on the current head, under your own session, through the same checks as `verdict`.
 * - `check <pr> --task <ids>`: before merge, each criterion's state on the
 *   current head (met, or missing / unmet / stale with why). Exits 1 on a gap.
 * - `request <pr> --task <ids> --reviewer <agent> [--withdraw --reason <text>]` (T14806): name who must
 *   review the PR. The merge train holds it until that reviewer has a met verdict on the head. Stored
 *   on each task, so editing the PR body cannot release it; a withdrawal needs a reason and is audited.
 * - `add <task|pr> [--task <id>] --verdict met|unmet --head <sha> --file <path>` (T14925): a durable
 *   review record for a reviewer without a mailbox. The file is stored as a blob attachment on the
 *   task and the verdict as a `review.record` audit row; `check` lists it, never counts it.
 * - `dispatch [--execute] [--counted]` (T14372): one shadow reviewer dispatch
 *   per routine open PR head that lacks verdicts, with the brief to hand the
 *   reviewer agent; lead-reserved PRs are listed, never dispatched. Counted
 *   reviewers are refused until the owner sets `review.workers.counted`.
 * - `link <pr> --task <ids>` (T14922): record the PR on each task with its head and CI state,
 *   read from gh. `refresh [--task <ids>]` re-reads every linked PR and records what changed;
 *   `links [--task <ids>]` shows them with their verdicts, each flagged stale when it was
 *   recorded on a head other than the PR's current head.
 *
 * Thin glue over `@cleocode/core/tasks/review-verdict.js`.
 *
 * @task T14122
 */

import { getProjectRoot } from '@cleocode/core/paths.js';
import { ensureTaskAuthor } from '@cleocode/core/tasks/auto-author.js';
import { linkedPrsFor, linkPrToTasks, refreshPrLinks } from '@cleocode/core/tasks/pr-link.js';
import { approvePr } from '@cleocode/core/tasks/review-approve.js';
import { runReviewDispatch } from '@cleocode/core/tasks/review-dispatch.js';
import { addReviewRecord } from '@cleocode/core/tasks/review-record.js';
import {
  assertRequesterNotAuthor,
  namedReviewersFor,
  recordReviewRequest,
} from '@cleocode/core/tasks/review-request.js';
import {
  buildReviewPacket,
  checkPrReviews,
  LOCAL_REVIEW,
  recordReviewVerdict,
} from '@cleocode/core/tasks/review-verdict.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { assertKnownFlags, CLI_GLOBAL_VALUE_FLAGS, UnknownFlagError } from '../lib/strict-args.js';
import {
  reportMergeCloseNotRefreshed,
  reviewRefreshReceipt,
  startMergeSweep,
} from '../merge-sweep-spawn.js';
import { cliError, cliOutput } from '../renderers/index.js';
import { strayArguments } from '../repeated-flags.js';

/** A positive PR number, or null. */
function prOf(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Refuse invalid input with E_VALIDATION (exit 6). */
function invalid(message: string, fix?: string): void {
  cliError(message, 6, { name: 'E_VALIDATION', fix });
  process.exitCode = 6;
}

const prArg = { type: 'positional', description: 'PR number', required: true } as const;
const taskArg = { type: 'string', description: 'Task id', required: true } as const;

const packetCommand = defineCommand({
  meta: {
    name: 'packet',
    description:
      'Print the task criteria and PR diff, or use local to review recorded evidence without a PR',
  },
  args: { pr: prArg, task: taskArg },
  async run({ args }) {
    const pr = args.pr === 'local' ? LOCAL_REVIEW : prOf(args.pr);
    if (pr === null) return invalid('Give a positive PR number or local');
    // T14814 AC5: a task with no author gets one from the PR trailers or the
    // branch owner. The packet caller is usually the reviewer, so never from it.
    if (pr !== LOCAL_REVIEW)
      await ensureTaskAuthor(getProjectRoot(), {
        taskId: String(args.task),
        prNumber: pr,
        trigger: 'review-packet',
      }).catch(() => undefined);
    cliOutput(await buildReviewPacket(getProjectRoot(), pr, String(args.task)), {
      command: 'review',
      operation: 'review.packet',
    });
  },
});

const verdictCommand = defineCommand({
  meta: {
    name: 'verdict',
    description:
      "Record a reviewer's verdict on one criterion, under the reviewer's own CLEO session and " +
      'bound to the PR head. Use local in place of the PR number to review recorded evidence.',
  },
  args: {
    pr: prArg,
    task: taskArg,
    ac: { type: 'string', description: 'Criterion alias (AC1, AC2, …)', required: true },
    met: { type: 'boolean', description: 'The evidence meets the criterion' },
    unmet: { type: 'boolean', description: 'The evidence fails the criterion' },
    reason: {
      type: 'string',
      description: 'What supports the verdict',
      required: true,
    },
    packet: { type: 'string', description: 'packetSha256 of the packet reviewed', required: true },
    answers: {
      type: 'string',
      description:
        'With --met: the id of the earlier unmet verdict on this head it answers (an unanswered unmet keeps the criterion unmet)',
    },
    commit: {
      type: 'string',
      description:
        'With --files: the later main commit on which you read test files that changed after the merge',
    },
    files: {
      type: 'string',
      description:
        'With --met and --commit: the changed test files that still test the criterion, comma-separated; a green main run with the same files then proves its typed test gate',
    },
    shadow: {
      type: 'boolean',
      description:
        'Record a shadow verdict: every check applies, it never counts toward a merge, and `review check` shows it next to the counted one',
    },
  },
  async run({ args }) {
    const pr = args.pr === 'local' ? LOCAL_REVIEW : prOf(args.pr);
    if (pr === null) return invalid('Give a positive PR number or local');
    if ((args.met === true) === (args.unmet === true)) {
      return invalid('Give exactly one of --met or --unmet');
    }
    const later = [args.commit, args.files].filter((v) => typeof v === 'string' && v !== '');
    if (later.length === 1 || (later.length === 2 && (args.met !== true || pr === LOCAL_REVIEW)))
      return invalid('Give --commit and --files together, with --met, on a PR number');
    const root = getProjectRoot();
    const verdict = await recordReviewVerdict(root, {
      prNumber: pr,
      taskId: String(args.task),
      ac: String(args.ac),
      verdict: args.met === true ? 'met' : 'unmet',
      reason: String(args.reason),
      packetSha256: String(args.packet),
      ...(typeof args.answers === 'string' && args.answers !== '' ? { answers: args.answers } : {}),
      ...(args.shadow === true ? { shadow: true } : {}),
      ...(later.length === 2
        ? {
            laterTest: {
              commit: String(args.commit),
              files: String(args.files)
                .split(',')
                .map((file) => file.trim())
                .filter((file) => file !== ''),
            },
          }
        : {}),
    });
    // T14817: a counted verdict changes what the PR's cleo/merge-close status says (and, on a
    // merged PR, whether its task can close); refresh both now instead of at the next lazy sweep.
    const receipt = args.shadow === true || pr === LOCAL_REVIEW ? {} : await refreshPr(root, pr);
    const unnamed = verdict.laterTest?.commitsWithoutAuthor;
    const note = unnamed && {
      note: `These commits changed the test and name no CLEO session or agent: ${unnamed.join(', ')}. Check with git show -s that you are not their author.`,
    };
    cliOutput(
      { ...verdict, ...note, ...receipt },
      { command: 'review', operation: 'review.verdict' },
    );
  },
});

/**
 * Start the one-PR `cleo/merge-close` refresh a recorded verdict or request asks for (T14817);
 * when it does not start, log it and name `cleo merge-close --pr N` on stderr (T14878).
 */
async function refreshPr(root: string, pr: number) {
  const started = await startMergeSweep(root, {
    throttled: false,
    command: 'review',
    prNumber: pr,
  });
  if (!started.started && !started.scheduled)
    await reportMergeCloseNotRefreshed(root, pr, started.reason);
  return { mergeClose: reviewRefreshReceipt(pr, started) };
}

const approveArgs = {
  pr: prArg,
  task: {
    type: 'string',
    description:
      'Task ids, comma-separated (default: the tasks the PR body names). Approves every criterion of these tasks, including criteria the PR body does not name',
  },
  reason: {
    type: 'string',
    description: 'What in the diff delivers the criteria (recorded on every verdict)',
    required: true,
  },
} as const;

const approveCommand = defineCommand({
  meta: {
    name: 'approve',
    description:
      'Approve a PR in CLEO in one call: a met verdict for every criterion its Closes:/Refs: lines name (or every criterion of --task), on its current head, under your own session; refused from an author of the task',
  },
  args: approveArgs,
  async run({ args, rawArgs }) {
    const pr = prOf(args.pr);
    if (pr === null) return invalid('PR must be a positive number');
    const taskIds = reviewScope('review approve', rawArgs, args);
    if (taskIds === null) return;
    const root = getProjectRoot();
    const result = await approvePr(root, {
      prNumber: pr,
      reason: String(args.reason ?? ''),
      ...(taskIds ? { taskIds } : {}),
    });
    // T14817: approve records counted met verdicts, so it refreshes the PR's cleo/merge-close
    // status the same way `review verdict` does.
    const receipt = result.recorded.some((r) => r.acs.length > 0) ? await refreshPr(root, pr) : {};
    cliOutput({ ...result, ...receipt }, { command: 'review', operation: 'review.approve' });
    if (result.checks.some((c) => c.gaps.length > 0)) process.exitCode = 1;
  },
});

const checkCommand = defineCommand({
  meta: {
    name: 'check',
    description:
      "Before merge: each task criterion's review state on the PR's current head (met, or " +
      'missing / unmet / stale with why); exits 1 when a criterion this PR claims (its Closes: line; all, when it lists none) lacks a met verdict, and lists the rest as notClaimed',
  },
  args: {
    pr: prArg,
    task: { type: 'string', description: 'Task ids, comma-separated', required: true },
    ac: {
      type: 'string',
      description:
        "Only these criteria, comma-separated (default: the PR's Closes: line, else all)",
    },
  },
  async run({ args }) {
    const pr = prOf(args.pr);
    if (pr === null) return invalid('PR must be a positive number');
    const list = (raw: unknown): string[] =>
      String(raw ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
    const acs = typeof args.ac === 'string' ? list(args.ac) : undefined;
    // T14830: without --ac, only the criteria this PR's Closes: line names are required.
    const checks = await checkPrReviews(getProjectRoot(), pr, list(args.task), {
      ...(acs !== undefined ? { acs } : { claimedFromBody: true }),
    });
    const ready = checks.every((c) => c.gaps.length === 0);
    cliOutput({ prNumber: pr, ready, checks }, { command: 'review', operation: 'review.check' });
    if (!ready) process.exitCode = 1;
  },
});

const addCommand = defineCommand({
  meta: {
    name: 'add',
    description:
      'Record a durable review: your verdict on a task (or one PR of it) at a head, with the review file stored on the task; listed by `review check`, never counted toward a merge',
  },
  args: {
    target: {
      type: 'positional',
      description: 'Task id, or PR number (then --task names the task)',
      required: true,
    },
    task: { type: 'string', description: 'The task, when the target is a PR number' },
    verdict: { type: 'string', description: 'met or unmet', required: true },
    head: { type: 'string', description: 'The commit sha you reviewed', required: true },
    file: { type: 'string', description: 'Path of the review you wrote', required: true },
  },
  async run({ args }) {
    const target = String(args.target).trim();
    const pr = /^T\d+$/i.test(target) ? null : prOf(target);
    if (pr === null && !/^T\d+$/i.test(target)) {
      return invalid('The target is a task id (T1234) or a PR number');
    }
    const taskId = pr === null ? target.toUpperCase() : String(args.task ?? '').trim();
    if (taskId === '') return invalid('With a PR number, name the task with --task');
    if (args.verdict !== 'met' && args.verdict !== 'unmet') {
      return invalid('--verdict is met or unmet');
    }
    const record = await addReviewRecord(getProjectRoot(), {
      taskId,
      ...(pr !== null ? { prNumber: pr } : {}),
      verdict: args.verdict,
      headSha: String(args.head),
      filePath: String(args.file),
    });
    cliOutput(record, { command: 'review', operation: 'review.add' });
  },
});

const requestCommand = defineCommand({
  meta: {
    name: 'request',
    description:
      'Name the reviewer a PR must wait for: the merge train holds it until that agent has a met ' +
      'verdict on the current head. Stored on the task (a PR body edit cannot undo it); --withdraw --reason removes it',
  },
  args: {
    pr: prArg,
    task: { type: 'string', description: 'Task ids, comma-separated', required: true },
    reviewer: {
      type: 'string',
      description: 'The reviewer agent id (e.g. axiom-dev)',
      required: true,
    },
    withdraw: {
      type: 'boolean',
      description: 'Remove this reviewer again (needs --reason)',
      default: false,
    },
    reason: { type: 'string', description: 'Why the reviewer is withdrawn (audited)' },
  },
  async run({ args }) {
    const pr = prOf(args.pr);
    if (pr === null) return invalid('PR must be a positive number');
    const taskIds = String(args.task ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '');
    if (taskIds.length === 0) return invalid('--task needs at least one task id');
    const root = getProjectRoot();
    // T14814 AC5: a task with no author gets one before review starts.
    if (args.withdraw !== true) {
      for (const taskId of taskIds)
        await ensureTaskAuthor(root, {
          taskId,
          prNumber: pr,
          trigger: 'review-request',
          namedReviewer: String(args.reviewer ?? ''),
        }).catch(() => undefined);
    }
    try {
      // T15055: refuse before any row is written when the requester authored a named task.
      if (args.withdraw !== true)
        await assertRequesterNotAuthor(root, taskIds, process.env, { prNumber: pr });
      for (const taskId of taskIds)
        await recordReviewRequest(root, {
          taskId,
          prNumber: pr,
          reviewer: String(args.reviewer ?? ''),
          ...(args.withdraw === true ? { withdraw: true } : {}),
          ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
        });
    } catch (err) {
      return invalid((err as Error).message);
    }
    // T14817: the named reviewer shows as pending on the PR at once. T14827: a withdrawal
    // leaves nothing pending, so it starts no refresh.
    const receipt = args.withdraw === true ? {} : await refreshPr(root, pr);
    cliOutput(
      {
        prNumber: pr,
        tasks: taskIds,
        named: await namedReviewersFor(root, taskIds, pr),
        ...receipt,
      },
      { command: 'review', operation: 'review.request' },
    );
  },
});

const dispatchCommand = defineCommand({
  meta: {
    name: 'dispatch',
    description:
      'Dispatch one non-author shadow reviewer per routine open PR head that lacks verdicts; ' +
      'lead-reserved PRs (migrations, store/sync, gates, deletions, evidence, review integrity) are ' +
      'listed, never dispatched. Dry run by default',
  },
  args: {
    execute: { type: 'boolean', description: 'Record the dispatches (default: dry run)' },
    counted: {
      type: 'boolean',
      description:
        'Send reviewers whose verdicts count; refused unless the owner set review.workers.counted',
    },
  },
  async run({ args }) {
    const result = await runReviewDispatch(getProjectRoot(), {
      execute: args.execute === true,
      counted: args.counted === true,
    });
    cliOutput(result, { command: 'review', operation: 'review.dispatch' });
  },
});

/** Comma-separated task ids, or undefined when none were given. */
function taskList(raw: unknown): string[] | undefined {
  const ids = String(raw ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '');
  return ids.length > 0 ? ids : undefined;
}

const linkCommand = defineCommand({
  meta: {
    name: 'link',
    description:
      'Link a PR to tasks: record its number, head and CI state on each task, read from gh (T14922)',
  },
  args: {
    pr: prArg,
    task: { type: 'string', description: 'Task ids, comma-separated', required: true },
  },
  async run({ args }) {
    const pr = prOf(args.pr);
    if (pr === null) return invalid('PR must be a positive number');
    const taskIds = taskList(args.task);
    if (taskIds === undefined) return invalid('--task needs at least one task id');
    const root = getProjectRoot();
    await linkPrToTasks(root, { taskIds, prNumber: pr });
    cliOutput(
      { prNumber: pr, linked: await linkedPrsFor(root, taskIds) },
      { command: 'review', operation: 'review.link' },
    );
  },
});

const scopeArgs = {
  task: { type: 'string', description: 'Task ids, comma-separated (default: all)' },
} as const;

/** Only an omitted selector means all tasks. Validate before resolving the store. */
function reviewScope(
  command: 'review approve' | 'review refresh' | 'review links',
  rawArgs: string[],
  args: { _?: unknown; task?: string },
) {
  const approving = command === 'review approve';
  const fix = approving ? 'cleo review approve --help' : 'cleo ' + command + ' --task T123,T456';
  const hint =
    'Use --task T123,T456 to select tasks or omit it for ' +
    (approving ? 'the PR criteria.' : 'all linked PRs.');
  try {
    // The PR is positional. Never accept a second PR via a named flag.
    assertKnownFlags(
      rawArgs,
      approving ? { task: approveArgs.task, reason: approveArgs.reason } : scopeArgs,
      command,
    );
  } catch (error) {
    if (!(error instanceof UnknownFlagError)) throw error;
    invalid(error.message + ' ' + hint, fix);
    return null;
  }
  const flags = rawArgs.filter((arg) => arg === '--task' || arg.startsWith('--task='));
  const ids =
    typeof args.task === 'string' ? args.task.split(',').map((id) => id.trim()) : undefined;
  if (
    strayArguments(args, approving ? 1 : 0).length ||
    rawArgs.some((arg) =>
      CLI_GLOBAL_VALUE_FLAGS.some(
        (flag) => arg === flag + '=--task' || arg.startsWith(flag + '=--task='),
      ),
    ) ||
    flags.length !== (ids ? 1 : 0) ||
    (args.task !== undefined && !ids) ||
    (ids && (ids.some((id) => !id || id.startsWith('-')) || new Set(ids).size !== ids.length))
  ) {
    invalid(
      command +
        ' requires a single --task selector with distinct, nonempty IDs when filtering. ' +
        hint,
      fix,
    );
    return null;
  }
  return ids;
}

const refreshCommand = defineCommand({
  meta: {
    name: 'refresh',
    description:
      'Re-read every linked PR from gh (of --task, else of every task) and record a changed head, state or CI state (T14922)',
  },
  args: scopeArgs,
  async run({ args, rawArgs }) {
    const ids = reviewScope('review refresh', rawArgs, args);
    if (ids === null) return;
    const refreshed = await refreshPrLinks(getProjectRoot(), ids);
    cliOutput({ refreshed }, { command: 'review', operation: 'review.refresh' });
    if (refreshed.some((r) => r.error !== undefined)) process.exitCode = 1;
  },
});

const linksCommand = defineCommand({
  meta: {
    name: 'links',
    description:
      'Show the PRs linked to tasks with head, CI state and review verdicts; a verdict on another head is flagged stale (T14922)',
  },
  args: scopeArgs,
  async run({ args, rawArgs }) {
    const ids = reviewScope('review links', rawArgs, args);
    if (ids === null) return;
    const links = await linkedPrsFor(getProjectRoot(), ids);
    cliOutput(
      { links, staleVerdictCount: links.reduce((n, l) => n + l.staleVerdictCount, 0) },
      { command: 'review', operation: 'review.links' },
    );
  },
});

/** `cleo review` root command. */
export const reviewCommand = defineCommand({
  meta: {
    name: 'review',
    description:
      'Independent per-criterion review by a non-author, bound to a PR head or local evidence (packet | verdict | add | check | request | dispatch | link | refresh | links)',
  },
  subCommands: {
    packet: packetCommand,
    verdict: verdictCommand,
    add: addCommand,
    approve: approveCommand,
    check: checkCommand,
    request: requestCommand,
    dispatch: dispatchCommand,
    link: linkCommand,
    refresh: refreshCommand,
    links: linksCommand,
  },
});
