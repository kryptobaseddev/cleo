/**
 * `cleo review approve <pr>` (T14825): one call records a `met` verdict for every criterion a PR
 * names, from the caller's own session, so approving a PR in CLEO is as cheap as approving it on
 * GitHub. Reviewers kept approving on GitHub only, and `cleo/merge-close` is not a required check,
 * so six merged PRs had no verdict at all.
 *
 * It adds no trust of its own: every verdict goes through {@link recordReviewVerdict}, which refuses
 * an author of the task, binds the verdict to the PR head and the packet, and keeps a worker's
 * dispatch rules. What `approve` saves is the packet round trip and the per-criterion calls.
 *
 * @task T14825
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { parseMergeDirectives } from './merge-close.js';
import {
  buildReviewPacket,
  checkPrReviews,
  defaultReviewDeps,
  type PrReviewCheck,
  type ReviewDeps,
  recordReviewVerdict,
} from './review-verdict.js';

/** What {@link approvePr} takes. */
export interface ApprovePrInput {
  /** The PR. */
  prNumber: number;
  /** What the reviewer checked in the diff: the reason on every verdict. */
  reason: string;
  /** Review these tasks (all their criteria) instead of the lines of the PR's body. */
  taskIds?: readonly string[];
}

/** What {@link approvePr} recorded and how the PR stands now. */
export interface ApprovePrResult {
  prNumber: number;
  /** The PR head the verdicts are bound to. */
  headSha: string;
  /** The criteria that got a `met` verdict, per task. */
  recorded: Array<{ taskId: string; acs: string[]; verdictIds: string[] }>;
  /** `cleo review check` after recording. */
  checks: PrReviewCheck[];
}

/** A reason of this many characters says something about the diff. */
export const APPROVE_MIN_REASON = 10;

/**
 * Record a met verdict for every criterion the PR names.
 *
 * @param projectRoot - Project root.
 * @param input - The PR, the reason, and optionally the tasks.
 * @param opts - Environment and GitHub access, for tests.
 * @returns What was recorded and the check after it.
 * @throws CleoError with nothing recorded when the reason is empty or the PR names no task; at the
 *   first refused criterion otherwise, naming what was recorded before it.
 */
export async function approvePr(
  projectRoot: string,
  input: ApprovePrInput,
  opts: { env?: NodeJS.ProcessEnv; deps?: ReviewDeps } = {},
): Promise<ApprovePrResult> {
  const deps = opts.deps ?? defaultReviewDeps;
  const reason = input.reason.trim();
  if (reason.length < APPROVE_MIN_REASON) {
    // @sync-invariant none:input-shape an empty approval reason is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `cleo review approve needs --reason of at least ${APPROVE_MIN_REASON} characters: say what you checked in the diff`,
      {
        fix: `cleo review approve ${input.prNumber} --reason "<what in the diff delivers each criterion>"`,
      },
    );
  }
  const lines: Array<{ taskId: string; acs: string[] | null }> = [];
  if (input.taskIds !== undefined && input.taskIds.length > 0) {
    for (const taskId of input.taskIds) lines.push({ taskId, acs: null });
  } else {
    const body = deps.prBody ? await deps.prBody(projectRoot, input.prNumber) : null;
    if (body === null) {
      // @sync-invariant none:input-shape a PR body gh cannot read is refused before anything is written
      throw new CleoError(
        ExitCode.NOT_FOUND,
        `The body of PR #${input.prNumber} could not be read, so the tasks it names are unknown`,
        { fix: `Name the tasks: cleo review approve ${input.prNumber} --task T1234 --reason "…"` },
      );
    }
    for (const d of parseMergeDirectives(body).directives)
      lines.push({ taskId: d.taskId, acs: d.acs });
  }
  if (lines.length === 0) {
    // @sync-invariant none:input-shape a PR that names no task is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `PR #${input.prNumber} names no task on a Closes:/Refs: line`,
      { fix: `cleo review approve ${input.prNumber} --task T1234 --reason "…"` },
    );
  }

  const recorded: ApprovePrResult['recorded'] = [];
  let headSha = '';
  for (const line of lines) {
    const packet = await buildReviewPacket(projectRoot, input.prNumber, line.taskId, deps);
    headSha = packet.headSha;
    const have = packet.acs.map((a) => a.alias);
    const acs = line.acs ?? have;
    const unknown = acs.filter((a) => !have.includes(a));
    if (unknown.length > 0) {
      // @sync-invariant none:input-shape a criterion the task does not have is refused before its verdict is written
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `${line.taskId} has no ${unknown.join(', ')} (it has ${have.join(', ') || 'none'})${done(recorded)}`,
        { fix: `cleo review packet ${input.prNumber} --task ${line.taskId}` },
      );
    }
    const entry = { taskId: line.taskId, acs: [] as string[], verdictIds: [] as string[] };
    recorded.push(entry);
    for (const ac of acs) {
      try {
        const verdict = await recordReviewVerdict(
          projectRoot,
          {
            prNumber: input.prNumber,
            taskId: line.taskId,
            ac,
            verdict: 'met',
            reason,
            packetSha256: packet.packetSha256,
          },
          { env: opts.env, deps },
        );
        entry.acs.push(ac);
        entry.verdictIds.push(verdict.id);
      } catch (err) {
        const e = err as CleoError;
        // @sync-invariant none:input-shape the refused criterion is reported with what was recorded before it
        throw new CleoError(
          typeof e.code === 'number' ? e.code : ExitCode.VALIDATION_ERROR,
          `${line.taskId} ${ac}: ${e.message}${done(recorded)}`,
          { fix: e.fix },
        );
      }
    }
  }
  // T14830 (#3098): judge the same set `cleo review check` judges. Without --task the verdicts
  // cover the criteria the body's Closes:/Refs: lines name, so the check requires only those and
  // lists the rest as notClaimed; with --task every criterion of the named tasks was approved.
  const fromBody = !(input.taskIds !== undefined && input.taskIds.length > 0);
  const checks = await checkPrReviews(
    projectRoot,
    input.prNumber,
    lines.map((l) => l.taskId),
    { deps, ...(fromBody ? { claimedFromBody: true } : {}) },
  );
  return { prNumber: input.prNumber, headSha, recorded, checks };
}

/** What was recorded before a refusal, for the refusal's message. */
function done(recorded: ApprovePrResult['recorded']): string {
  const parts = recorded
    .filter((r) => r.acs.length > 0)
    .map((r) => `${r.taskId} ${r.acs.join(',')}`);
  return parts.length > 0
    ? `; recorded before this: ${parts.join('; ')}`
    : '; nothing was recorded';
}
