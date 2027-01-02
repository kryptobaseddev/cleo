/**
 * Merge closes tasks (T14101, owner decision D11209).
 *
 * A merged PR whose required checks were green on its exact head closes the
 * tasks its body names, with no agent step. CI never writes to a task store:
 * the GitHub job only posts a receipt ({@link judgeMergedPr}); the store owner's
 * machine applies it here ({@link sweepMergedClosures}), re-deriving everything
 * from `gh` and recording through the same path as `cleo done --pr`
 * (`recordTaskDone`, then `taskComplete`), so the same validators and audit
 * apply. The sweep runs from the daemon loop, lazily (throttled) from the
 * commands agents already run, and before `cleo release` decides what ships.
 *
 * PR body lines, one per task:
 *
 * - `Closes: T#### AC1,AC2` — binds those criteria and completes the task once
 *   the criteria every merged PR bound cover all of its criteria.
 * - `Refs: T#### AC1` — binds those criteria; the task stays open.
 *
 * Every applied line writes one `merge_close` audit row keyed by
 * (PR, merge commit, task), so a rerun records nothing twice.
 *
 * @task T14101
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, join } from 'node:path';
import type {
  EngineResult,
  GhPrViewPayload,
  MacosRegressionSync,
  MergeAttributionReceipt,
  MergeCloseRefreshResult,
  MergeDirective,
  MergedCleanupResult,
  MergeLifecycleReceipt,
  MergePrOutcome,
  MergeReceipt,
  MergeSweepHooks,
  MergeSweepOptions,
  MergeSweepReclaimedLock,
  MergeSweepReconcile,
  MergeSweepResult,
  MergeTaskOutcome,
  ReviewCarry,
  ReviewGap,
  ReviewVerdict,
  Task,
  TaskAuditLogRow,
  WorktreeDependentsScan,
} from '@cleocode/contracts';
import type { CiScopeManifestRef } from '@cleocode/contracts/release/ci-scope-manifest.js';
import {
  boundedExecOptions,
  clearQueryCache,
  execQuerySync,
  MERGE_SWEEP_STATE_FILE,
  readPortableProjectId,
  withQueryCache,
} from '@cleocode/paths';
import { discoveryEnv } from '../git/work-tree.js';
import { shellQuote } from '../lib/shell-quote.js';
import {
  _resolveMainRepoFromGitlink,
  captureProjectScope,
  isGitLinkedCheckout,
  retiredWorktreeRoot,
  withoutWorktreeScope,
  worktreeScope,
} from '../project-scope.js';
import type { RepoWorkflow } from '../release/ci-evidence.js';
import { withLockSync } from '../store/lock.js';
import { probePidLiveness } from '../store/pid-alive.js';
import { createTaskCommandContext } from './command-context.js';
import type { ComponentLanding } from './component-pr.js';
import type { ChangedTestGate, ReviewedLaterTest } from './typed-gate-ci.js';

/** The audit action of an applied `Closes:` / `Refs:` line. */
export const MERGE_CLOSE_AUDIT_ACTION = 'merge_close';

/** The audit action of the one rerun of a merge commit's cancelled CI run (never repeated). */
export const MERGE_CLOSE_RERUN_ACTION = 'merge_close_rerun';

/** The audit action of a merged task's retirement receipt (T15063): worker, sessions, worktree. */
export const MERGE_LIFECYCLE_AUDIT_ACTION = 'merge_lifecycle';

/** The audit action of a refusal already reported on the PR (posted once). */
export const MERGE_CLOSE_REFUSED_ACTION = 'merge_close_refused';

/** The lazy sweep runs at most this often per store. */
export const MERGE_SWEEP_INTERVAL_MS = 5 * 60_000;

/** A detached sweep child exits after this long, so a hung `gh` leaves no process behind. */
export const MERGE_SWEEP_CHILD_TIMEOUT_MS = 2 * 60_000;

/** How long a verdict's one-PR refresh waits for a running sweep to release the lock (T14817). */
export const MERGE_REFRESH_LOCK_WAIT_MS = 5 * 60_000;

/** A refresh child lives long enough to wait for the lock and then judge its PR (T14817). */
export const MERGE_REFRESH_CHILD_TIMEOUT_MS =
  MERGE_REFRESH_LOCK_WAIT_MS + MERGE_SWEEP_CHILD_TIMEOUT_MS;

/** A claimed refresh whose process has not reported in after this long never started (T16493). */
export const MERGE_REFRESH_START_GRACE_MS = 60_000;

/** How often a waiting refresh tries the lock again. */
const MERGE_LOCK_POLL_MS = 2_000;

/** The lock file, under `.cleo/`: held for the whole of one sweep. */
const SWEEP_LOCK_FILE = 'merge-sweep.lock';

/** The claim file, under `.cleo/`: its mtime is the last claimed sweep. */
const SWEEP_CLAIM_FILE = 'merge-sweep.claim';

/**
 * Each sweep re-reads this far behind its high-water mark: GitHub's search
 * index can list a PR some minutes after it merged, and re-reading an applied
 * PR is a no-op (its `merge_close` audit row).
 */
export const MERGE_SWEEP_OVERLAP_MS = 15 * 60_000;

/**
 * A sweep stops taking new PRs after this long and carries the rest on its
 * waiting list, so it finishes inside a lazy child's {@link MERGE_SWEEP_CHILD_TIMEOUT_MS}.
 */
export const MERGE_SWEEP_MAX_RUN_MS = 90_000;

/**
 * Grace period for old or incomplete sweep tokens without a usable PID.
 * A known live sweep retains its lock even when its heartbeat is late.
 */
export const MERGE_SWEEP_LOCK_STALE_MS = 5 * MERGE_SWEEP_CHILD_TIMEOUT_MS;

/** A waiting PR is first re-judged after this long; each further wait doubles it. */
export const MERGE_WAITING_FIRST_BACKOFF_MS = 5 * 60_000;

/** The longest a waiting PR goes between re-judgements. */
export const MERGE_WAITING_MAX_BACKOFF_MS = 6 * 60 * 60_000;

/** A PR still waiting this long after it first waited is refused, with one final comment. */
export const MERGE_WAITING_MAX_AGE_MS = 14 * 24 * 60 * 60_000;

/** A first sweep (no high-water mark yet) looks back this far. */
export const MERGE_SWEEP_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

/** The merged PRs one `gh pr list` page returns. */
export const MERGE_SWEEP_PR_LIMIT = 50;

/**
 * The most `gh pr list` pages one sweep reads. When more PRs merged than that,
 * the unread (older) window is kept as a backlog the next sweep reads first,
 * and the result reports `truncated`.
 */
export const MERGE_SWEEP_MAX_PAGES = 10;

/** Open issues with this label become tasks (T14104). */
export const MACOS_REGRESSION_LABEL = 'macos-regression';

/** The external-link provider that records which task an issue became. */
const ISSUE_LINK_PROVIDER = 'github-issue';

/** Attribution receipts (T14252) one sweep looks up or computes, at most. */
export const MERGE_ATTRIBUTION_PER_SWEEP = 20;

/** A merged PR as the sweep reads it from `gh`. */
export interface MergedPrRecord extends Pick<GhPrViewPayload, 'statusCheckRollup'> {
  /** PR number. */
  number: number;
  /** PR body. */
  body: string;
  /** Merge time (ISO); empty for an open PR, which only a dry run reads. */
  mergedAt: string;
  /** Final head. */
  headRefOid: string | null;
  /** Merge commit. */
  mergeCommitSha: string | null;
  /**
   * The `cleo/merge-close` status GitHub holds on the head (T14722), null when there is
   * none. Set by {@link MergeCloseDeps.listOpenPrs} only. Another store's sweep may have
   * overwritten the status this store last posted.
   */
  mergeCloseStatus?: { state: string; description: string } | null;
}

/** The outcome of recording or completing one task. */
type StepResult = { ok: true } | { ok: false; reason: string };

/** Everything the sweep reaches outside the store; injectable for tests. */
export interface MergeCloseDeps {
  /**
   * One page ({@link MERGE_SWEEP_PR_LIMIT}) of the PRs merged in
   * `[since, until]` (`until` unset: up to now), newest first, or null when
   * `gh` failed. A full page means older PRs may remain.
   */
  listMergedPrs(root: string, since: string, until?: string): Promise<MergedPrRecord[] | null>;
  /** One PR, or null when `gh` failed or it is not merged. */
  viewPr(root: string, prNumber: number): Promise<MergedPrRecord | null>;
  /** Post a PR comment; false when it could not. */
  comment(root: string, prNumber: number, body: string): Promise<boolean>;
  /** Required check names for the event (PR prechecks by default), including unscoped entries. */
  requiredChecks(storeRoot: string, event?: 'pull_request' | 'push'): Promise<string[]>;
  /**
   * The joint PR whose branch landed this merged PR's exact head, proven in
   * git (T16335); null when the PR landed directly. Unset: no PR is followed.
   */
  jointLanding?(root: string, pr: MergedPrRecord): Promise<ComponentLanding | null>;
  /** Whether `gh` can run at all. */
  ghAvailable(): Promise<boolean>;
  /** Plan (`dryRun`) or record the task's gates from the PR, as `cleo done --pr`. */
  record(
    storeRoot: string,
    taskId: string,
    prNumber: number,
    acs: string[],
    dryRun: boolean,
  ): Promise<StepResult>;
  /** Complete the task, as `cleo done --pr` does after recording. */
  complete(storeRoot: string, taskId: string, prNumber: number): Promise<StepResult>;
  /**
   * The task's typed test gates the merge commit's green test jobs ran, keyed
   * by task and requirement with each proof, and why CI could not be read
   * (T14484); consulted only with `evidence.ciSatisfies` on. Unset: none is proven.
   */
  typedGateCiProof?(
    storeRoot: string,
    root: string,
    task: Task,
    mergeSha: string,
    /** Test files that non-author reviewers accepted as changed after the merge (T15622). */
    reviewed?: readonly ReviewedLaterTest[],
  ): Promise<{
    proven: ReadonlyMap<string, string>;
    problems: readonly string[];
    changed?: readonly ChangedTestGate[];
  }>;
  /** Open issues carrying a label (one `gh` call), or null when `gh` failed. */
  listLabelledIssues(
    root: string,
    label: string,
  ): Promise<Array<{ url: string; title: string }> | null>;
  /** Close an issue with a comment; false when it could not. */
  closeIssue(root: string, url: string, comment: string): Promise<boolean>;
  /** Flag the docs a merged change left stale on its tasks (T14111), returning the task ids flagged. */
  docsRot?(
    storeRoot: string,
    pr: { prNumber: number; mergeSha: string; taskIds: string[] },
  ): Promise<string[]>;
  /**
   * The merged PR's attribution receipt (T14252, SHADOW per D11224): stored
   * once per (PR, merge sha) for every merged PR, with a pointer on `taskId`
   * when the PR names a task, and listed beside the outcome; it never changes
   * a closure. Null while the merge's CI runs.
   */
  attribute?(
    storeRoot: string,
    root: string,
    pr: MergedPrRecord,
    taskId: string | null,
    required: readonly string[],
    dryRun: boolean,
  ): Promise<MergeAttributionReceipt | null>;
  /**
   * Remove what a merged PR's tasks left behind (T14142): canonical worktrees,
   * `task/*` branches, nested repository copies. Runs only when
   * {@link MergeCloseDeps.canCleanup} says so.
   */
  cleanupMerged?(
    storeRoot: string,
    taskIds: string[],
    dryRun?: boolean,
    mergePreview?: WorktreeDependentsScan,
  ): Promise<MergedCleanupResult>;
  /**
   * Stop the worker processes of the tasks a merged PR closed (T14805), with the
   * same per-task `endTaskWorker` that `cleo complete` runs: the task's own recorded
   * process group only, never another task's or lane's. Runs on every applied sweep,
   * before any cleanup or session end; throws when a stop fails. Returns the groups (or pids) signalled;
   * under `dryRun` (T15063), those every ownership check proves and would signal.
   */
  endTaskWorkers?(storeRoot: string, taskIds: string[], dryRun?: boolean): Promise<number[]>;
  /**
   * Whether this sweep may delete (T14142). Off by default: a sweep that
   * deletes on its own proves itself on a few releases first.
   */
  canCleanup?(): boolean;
  /**
   * End the spawned worker sessions of tasks a merged PR closed (T14803): only a
   * session the spawn created whose `taskWork` names the task, never a lead's, a
   * human's or the caller's own (T15063); throws when one could not end. Returns
   * the ended session ids (under `dryRun`, T15063: those that would end). Idempotent:
   * an ended session is skipped.
   */
  endTaskSessions?(storeRoot: string, taskIds: string[], dryRun?: boolean): Promise<string[]>;
  /**
   * Reconcile the newest published release's provenance (T14102).
   */
  reconcile?(storeRoot: string): Promise<MergeSweepReconcile>;
  /**
   * Verify whether a pinned always-running CI scope gate marked a merged PR's
   * heavy checks `not-applicable` (D11295, T15241). Consulted only when the
   * PR's head rollup failed solely due to missing required checks (never
   * failed, cancelled, or pending). Returns the verified scope ref, or null.
   */
  verifyScopeNotApplicable?(
    storeRoot: string,
    root: string,
    pr: MergedPrRecord,
    dryRun: boolean,
  ): Promise<CiScopeManifestRef | null>;
  /**
   * The independent reviewer verdicts recorded for a task's PR (T14122,
   * `cleo review`). Unset: no verdicts, so nothing closes. Given the head being judged, a
   * verdict on an older head whose net diff is unchanged reads as on it (T14908); `record: false`
   * (a dry run) applies the carry without writing its audit row.
   */
  reviewVerdicts?(
    storeRoot: string,
    taskId: string,
    prNumber: number,
    headSha?: string,
    opts?: { record?: boolean },
  ): Promise<ReviewVerdict[]>;
  /** Stored and withdrawn reviewers (T14806); a throw holds the PR. Defaults to the store's audit log. */
  reviewerState?(
    storeRoot: string,
    taskIds: readonly string[],
    prNumber: number,
  ): Promise<{ named: string[]; withdrawn: string[] }>;
  /** The agents that authored the PR's tasks, as reviewer keys; a named reviewer among them is held (T14806 review). */
  authorAgents?(storeRoot: string, prNumber: number, taskIds: readonly string[]): Promise<string[]>;
  /**
   * The workflow whose push run on a merge commit stands for a required check
   * (T14535): the `workflow` of the check's `release.prRequiredWorkflows`
   * entry (a file's basename, or a workflow name unchanged), else the
   * check name itself. A check is a job name; it names a workflow only when
   * the two coincide. Unset: the check name.
   */
  requiredCheckWorkflow?(storeRoot: string, check: string): Promise<string>;
  /**
   * The newest run of `workflow` on a commit, null when there is none yet, or
   * `{ error }` with `gh`'s message when the lookup itself failed (T14535). `fresh`: never an
   * answer this sweep already holds (T16533).
   */
  mergeCiRun(
    root: string,
    sha: string,
    workflow: string,
    fresh?: boolean,
  ): Promise<MergeCiRun | { error: string } | null>;
  /**
   * The repository's complete workflow list (T14540): an HTTP 404 from the run
   * lookup means a missing workflow only when this list is readable and does
   * not carry the workflow. A repo, permission or Actions-access 404 (a list
   * that cannot be read) keeps waiting. Unset: a 404 keeps waiting.
   */
  listWorkflows?(
    root: string,
  ): Promise<{ ok: true; workflows: RepoWorkflow[] } | { ok: false; reason: string }>;
  /** Rerun a CI run; false when it could not. */
  rerunRun(root: string, runId: number): Promise<boolean>;
  /** The clock (ms), for the run cap, backoff and age-out; tests inject it. */
  now?(): number;
  /** Wait `ms` (a refresh waiting for the sweep lock, T14817); tests inject it. */
  sleep?(ms: number): Promise<void>;
  /**
   * Whether this sweep may rerun a cancelled merge-commit CI run. Opt-in:
   * since T14136 a rerun gets its own per-sha concurrency group, but only on a
   * commit whose own ci.yml carries it; a rerun of an older commit still joins
   * main's live push group. No rerun is needed for the task to close: a green
   * run on the default branch's head stands in (T14434).
   */
  canRerun(): boolean;
  /**
   * Open PRs with their `cleo/merge-close` status (one `gh` call for all, T16533), for the
   * pre-merge verdict check; null when `gh` failed.
   */
  listOpenPrs(root: string): Promise<MergedPrRecord[] | null>;
  /**
   * Set the `cleo/merge-close` commit status on a head; false when it could
   * not. `pending` supersedes a verdict this store posted on a PR whose named
   * tasks it no longer holds (T14711).
   */
  setStatus(
    root: string,
    sha: string,
    state: 'success' | 'failure' | 'pending',
    description: string,
  ): Promise<boolean>;
  /**
   * The repository `gh` targets from `root` and the store's own `origin`
   * remote, each as lowercase `owner/repo`, or null when it could not be
   * resolved (T14711). The sweep refuses unless both resolve and agree.
   */
  repoTargets(
    storeRoot: string,
    root: string,
  ): Promise<{ gh: string | null; store: string | null }>;
}

/** One workflow run on a merge commit, as {@link MergeCloseDeps.mergeCiRun} reads it. */
export interface MergeCiRun {
  /** The run's database id. */
  runId: number;
  /** `queued`, `in_progress`, `completed`, ... */
  status: string;
  /** The conclusion once completed, else null. */
  conclusion: string | null;
  /** The run's page on GitHub, named in every wait and refusal (T14874); absent when gh gave none. */
  url?: string;
}

/** `gh`'s answer when `--workflow` names no workflow of the repository. */
const GH_NO_SUCH_WORKFLOW = /could not find any workflows named/i;

/** `gh`'s HTTP 404: a missing workflow file only when the repository resolves (T14540). */
const GH_HTTP_404 = /HTTP 404\b/i;

/**
 * Whether the repository's workflow list is readable and lacks `workflow`
 * (a file basename or a workflow name), so `gh`'s 404 is a missing workflow
 * rather than missing access (T14540).
 */
async function workflowAbsent(
  root: string,
  workflow: string,
  deps: MergeCloseDeps,
): Promise<boolean> {
  const listed = await deps.listWorkflows?.(root);
  if (!listed?.ok) return false;
  return !listed.workflows.some((w) => w.name === workflow || basename(w.path) === workflow);
}

/** The width GitHub keeps of a commit status description. */
const STATUS_DESCRIPTION_MAX = 140;

/** `" (judged 2026-12-10 16:45Z)"`: when a status was judged, appended to its description (T14817). */
const JUDGED_SUFFIX = / \(judged \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z\)$/;

/** A status description with the time it was judged, within GitHub's width. */
function withJudgedAt(base: string, atMs: number): string {
  const stamp = new Date(atMs).toISOString().slice(0, 16).replace('T', ' ');
  const suffix = ` (judged ${stamp}Z)`;
  return base.slice(0, STATUS_DESCRIPTION_MAX - suffix.length) + suffix;
}

/** The description without its judged-at time: what decides whether the status changed. */
function withoutJudgedAt(description: string): string {
  return description.replace(JUDGED_SUFFIX, '');
}

/**
 * Verdict gaps that mean a criterion still awaits review on the head (no
 * verdict, one on an older head, or one on an edited criterion): the PR's
 * status is `pending` for them, never `failure` (T15041).
 */
const AWAITING_REVIEW: ReadonlySet<ReviewGap['kind']> = new Set(['missing', 'stale', 'edited']);

/** The commit status the pre-merge verdict check sets on an open PR's head. */
export const MERGE_CLOSE_STATUS_CONTEXT = 'cleo/merge-close';

/**
 * Why the criteria a line names are not independently verified on the PR's
 * head (T14122), one reason per criterion, from the shared judge
 * (`judgeReviewVerdicts`, the same text `cleo review check` prints): no
 * verdict, an unmet one, one on an older head (a push after review), or one
 * by the task's own author. Empty when every criterion is met.
 *
 * @param verdicts - The task's verdicts on the PR.
 * @param acs - The criteria the line names.
 * @param headSha - The PR's final head.
 * @param texts - The criteria's current texts by alias: a verdict on an edited criterion counts for nothing (T14259).
 * @returns The reasons.
 */
export async function unverifiedCriteria(
  verdicts: readonly ReviewVerdict[],
  acs: readonly string[],
  headSha: string | null,
  texts?: ReadonlyMap<string, string>,
): Promise<string[]> {
  if (headSha === null) return acs.map((ac) => `${ac}: the PR's head is unknown`);
  const { judgeReviewVerdicts } = await import('./review-verdict.js');
  return judgeReviewVerdicts(verdicts, acs, headSha, texts).gaps.map((gap) => gap.reason);
}

/**
 * The changed test files that standing `met` verdicts on the PR's head accept (T15622). A verdict
 * counts only when it would stand alone and no other verdict leaves its criterion unmet.
 */
async function reviewedLaterTests(
  verdicts: readonly ReviewVerdict[],
  headSha: string | null,
  texts: ReadonlyMap<string, string>,
): Promise<ReviewedLaterTest[]> {
  if (headSha === null) return [];
  const { judgeReviewVerdicts } = await import('./review-verdict.js');
  return verdicts.flatMap((v) =>
    v.laterTest &&
    [[v], verdicts].every((on) => judgeReviewVerdicts(on, [v.ac], headSha, texts).met.length > 0)
      ? [{ ac: v.ac, ...v.laterTest, verdictId: v.id }]
      : [],
  );
}

/** A task's current criterion texts by alias, for the verdicts' text binding (T14259). */
async function currentTexts(
  storeRoot: string,
  taskId: string,
): Promise<ReadonlyMap<string, string>> {
  const { currentAcTexts } = await import('./review-verdict.js');
  return currentAcTexts(storeRoot, taskId);
}

const DIRECTIVE_LINE = /^[ \t>*-]*(Closes|Refs)[ \t]*:[ \t]*(.*)$/gim;
const DIRECTIVE_PAYLOAD = /^(T\d+)\s+(AC\d+(?:\s*,\s*AC\d+)*)\s*$/i;
/**
 * One loosely written task item (T14774): a task id, optional criteria
 * (comma- or space-separated), an optional separator. Used only to build the
 * exact rewrite of a malformed line; the stored grammar stays strict
 * (council 2026-12-10, KEEP: one task per line, every criterion named).
 */
const LOOSE_ITEM = /^\s*(T\d+)\b(?:[\s:]+(AC\d+(?:\s*[,\s]\s*AC\d+)*)\b)?\s*(?:[,;&+]|\band\b)?/i;

/** A task item read loosely from a CLEO line (T14774); `acs` is empty for a bare id. */
export interface LooseDirectiveItem {
  /** `closes` or `refs`, from the line's keyword. */
  kind: MergeDirective['kind'];
  /** The task the item names. */
  taskId: string;
  /** Criteria written for it, or empty when the line named none. */
  acs: string[];
}

/** Read a payload's task items loosely (T14774); stops at the first non-item text. */
function looseItems(kind: MergeDirective['kind'], payload: string): LooseDirectiveItem[] {
  const items: LooseDirectiveItem[] = [];
  let rest = payload;
  for (;;) {
    const match = LOOSE_ITEM.exec(rest);
    if (!match || match[0].length === 0) break;
    const acs = (match[2] ?? '')
      .split(/[\s,]+/)
      .filter((a) => a.length > 0)
      .map((a) => a.toUpperCase());
    items.push({ kind, taskId: (match[1] ?? '').toUpperCase(), acs: [...new Set(acs)] });
    rest = rest.slice(match[0].length);
  }
  return items;
}

/**
 * Every CLEO `Closes:` / `Refs:` task item in a body, read loosely and folded
 * per task (T14774): `closes` wins over `refs`, criteria are unioned, and a
 * bare id anywhere leaves the criteria empty (every criterion).
 *
 * @param body - The PR body.
 * @returns One item per task, in first-seen order.
 */
export function looseMergeDirectives(body: string): LooseDirectiveItem[] {
  const folded: LooseDirectiveItem[] = [];
  const bare = new Set<string>();
  for (const match of body.matchAll(DIRECTIVE_LINE)) {
    const kind = (match[1] ?? '').toLowerCase() === 'closes' ? 'closes' : 'refs';
    const payload = (match[2] ?? '').replace(/`/g, '').trim();
    if (!/^T\d/i.test(payload)) continue;
    for (const item of looseItems(kind, payload)) {
      const prior = folded.find((f) => f.taskId === item.taskId);
      if (item.acs.length === 0) bare.add(item.taskId);
      if (!prior) {
        folded.push({ ...item });
        continue;
      }
      if (item.kind === 'closes') prior.kind = 'closes';
      prior.acs = [...new Set([...prior.acs, ...item.acs])];
    }
  }
  for (const f of folded) if (bare.has(f.taskId)) f.acs = [];
  return folded;
}

/** Render one strict line; `acs` empty renders the `AC…` placeholder. */
function strictLine(item: LooseDirectiveItem): string {
  const keyword = item.kind === 'closes' ? 'Closes' : 'Refs';
  return `${keyword}: ${item.taskId} ${item.acs.length > 0 ? item.acs.join(',') : 'AC…'}`;
}

/**
 * The exact lines that replace a body's malformed `Closes:` / `Refs:` lines
 * (T14774): one strict line per task, a bare id expanded to the task's own
 * criteria from the store, a multi-task line split, a task named twice folded
 * into one line. A task the store does not know keeps the `AC…` placeholder.
 *
 * @param storeRoot - The CLEO store.
 * @param body - The PR body.
 * @returns The rewrite, one strict line per task.
 */
export async function rewriteMergeDirectives(storeRoot: string, body: string): Promise<string[]> {
  const items = looseMergeDirectives(body);
  if (items.length === 0) return [];
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(storeRoot);
  const lines: string[] = [];
  for (const item of items) {
    if (item.acs.length > 0) {
      lines.push(strictLine(item));
      continue;
    }
    const task = await accessor.loadSingleTask(item.taskId).catch(() => null);
    const rows = task ? await accessor.getAcRows(item.taskId) : [];
    const acs = [...rows]
      .filter((row) => row.kind !== 'child_task')
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((row) => `AC${row.ordinal}`);
    lines.push(strictLine({ ...item, acs }));
  }
  return lines;
}

/**
 * Parse a PR body's `Closes:` / `Refs:` lines (T14101). A line whose payload
 * does not start with a task id (`Closes: #123`, GitHub's own syntax) is not
 * CLEO's and is ignored; a CLEO line that is malformed, or names a task twice,
 * is an error with the fix.
 *
 * @param body - The PR body.
 * @returns The lines, and the errors.
 * @example
 * ```ts
 * parseMergeDirectives('Closes: T14101 AC1,AC2');
 * // { directives: [{ kind: 'closes', taskId: 'T14101', acs: ['AC1', 'AC2'] }], errors: [] }
 * ```
 */
export function parseMergeDirectives(body: string): {
  directives: MergeDirective[];
  errors: string[];
} {
  const directives: MergeDirective[] = [];
  const errors: string[] = [];
  for (const match of body.matchAll(DIRECTIVE_LINE)) {
    const keyword = (match[1] ?? '').toLowerCase() === 'closes' ? 'Closes' : 'Refs';
    const payload = (match[2] ?? '').replace(/`/g, '').trim();
    if (!/^T\d/i.test(payload)) continue;
    const parsed = DIRECTIVE_PAYLOAD.exec(payload);
    if (!parsed) {
      // T14774: say exactly what to write instead (one strict line per task).
      const items = looseItems(keyword === 'Closes' ? 'closes' : 'refs', payload);
      const rewrite = items.length > 0 ? ` rewrite as: ${items.map(strictLine).join(' | ')}` : '';
      errors.push(
        `"${keyword}: ${payload}" is not "${keyword}: T#### AC1,AC2": one task per line, then every criterion this PR delivers (no wildcard).${rewrite}`,
      );
      continue;
    }
    const taskId = (parsed[1] ?? '').toUpperCase();
    const named = directives.find((d) => d.taskId === taskId);
    if (named) {
      const acs = [
        ...new Set([
          ...named.acs,
          ...(parsed[2] ?? '').split(',').map((a) => a.trim().toUpperCase()),
        ]),
      ];
      const kind = named.kind === 'closes' || keyword === 'Closes' ? 'closes' : 'refs';
      errors.push(
        `${taskId} is named on more than one Closes:/Refs: line; use one line per task: rewrite as: ${strictLine({ kind, taskId, acs })}`,
      );
      continue;
    }
    const acs = [...new Set((parsed[2] ?? '').split(',').map((a) => a.trim().toUpperCase()))];
    directives.push({ kind: keyword === 'Closes' ? 'closes' : 'refs', taskId, acs });
  }
  return { directives, errors };
}

async function judgeMergedPrDetailed(
  pr: MergedPrRecord,
  required: readonly string[],
): Promise<{ receipt: MergeReceipt; checksStatus: 'missing' | 'pending' | 'failed' | null }> {
  const { directives, errors } = parseMergeDirectives(pr.body);
  const { evaluateRollup } = await import('../release/pr-evidence.js');
  const ci = evaluateRollup(pr.statusCheckRollup ?? [], required, { prNumber: pr.number });
  const closesNothing =
    errors.length > 0
      ? `its Closes:/Refs: lines are malformed: ${errors.join(' ')}`
      : directives.length === 0
        ? 'its body names no task (add "Closes: T#### AC1,AC2" or "Refs: T#### AC1").'
        : !ci.ok
          ? `its required checks were not green on its head ${pr.headRefOid?.slice(0, 12) ?? '(unknown)'}: ${ci.reason}`
          : undefined;
  return {
    receipt: {
      prNumber: pr.number,
      mergeSha: pr.mergeCommitSha,
      headSha: pr.headRefOid,
      directives,
      errors,
      ciGreen: ci.ok,
      ...(ci.ok ? {} : { ciReason: ci.reason }),
      ...(closesNothing !== undefined ? { closesNothing } : {}),
    },
    checksStatus: ci.ok ? null : ci.checksStatus,
  };
}

/**
 * Judge a merged PR without a task store (T14101): its lines, and whether its
 * required checks were green on its exact head (`statusCheckRollup` is the
 * head's checks). This is the CI job's receipt; the store side judges again.
 *
 * @param pr - The merged PR.
 * @param required - Required check names.
 * @returns The receipt.
 */
export async function judgeMergedPr(
  pr: MergedPrRecord,
  required: readonly string[],
): Promise<MergeReceipt> {
  return (await judgeMergedPrDetailed(pr, required)).receipt;
}

/** The persisted cursor: the newest merge read, and an unread older window. */
interface SweepState {
  lastSweptAt?: string;
  highWater?: string;
  /**
   * Windows of PRs merged in `[since, until]` that a page budget left unread,
   * oldest first; each sweep reads the oldest first, so every one drains.
   * (A single object is the pre-list form.)
   */
  backlog?: Array<{ since: string; until: string }> | { since: string; until: string };
  /** The last `cleo/merge-close` status posted per open PR (`head:state:description`). */
  statuses?: Record<string, string>;
  /**
   * PRs to re-judge, keyed by number: a task waiting, a PR gh could not view,
   * or one a deadline left. (A plain number list is the earlier form.)
   */
  waiting?: number[] | Record<string, WaitingEntry>;
}

/** One waiting PR's backoff (T14101 review): when to re-judge it and since when it waits. */
interface WaitingEntry {
  /** When it first waited (ISO). */
  firstAt: string;
  /** Not re-judged before this (ISO), unless its verdicts changed. */
  nextAt: string;
  /** The current backoff (ms). */
  intervalMs: number;
  /** Its merge commit, for the final comment's audit key. */
  mergeSha: string | null;
  /** Its final head, for judging verdicts locally. */
  headSha: string | null;
  /** The Closes:/Refs: lines it waits on. */
  lines: Array<{ taskId: string; acs: string[] }>;
  /** Whether it waits only for reviewer verdicts (re-judged locally, no gh). */
  verdictOnly: boolean;
  /** Set while the time ran out between the PR's tasks: the lines already judged (T16543). */
  judged?: string[];
  /** The last waiting reason. */
  reason: string;
  /** Fingerprint of its tasks' verdicts when last judged; a change re-judges it at once. */
  verdictKey: string;
}

/** A window read page by page, newest first. */
interface WindowRead {
  prs: MergedPrRecord[];
  /** The mergedAt below which PRs remain unread, when the budget ran out. */
  unreadBefore?: string;
}

/**
 * The PRs one sweep reads (T14101): first the recorded backlog windows,
 * oldest first, then the window from `since` to now, all within one page
 * budget. A window the budget cuts short stays in the backlog with its
 * `until` lowered to what was read, so every window drains; a window the
 * budget never reached stays whole. `newestRead` is the newest merge read in
 * the new window (the next high-water mark), unset when it was not read.
 */
async function listSweepWindows(
  deps: MergeCloseDeps,
  root: string,
  state: SweepState,
  since: string,
  explicitSince: boolean,
): Promise<{
  prs: MergedPrRecord[];
  backlog: Array<{ since: string; until: string }>;
  newestRead?: string;
} | null> {
  const budget = { pages: MERGE_SWEEP_MAX_PAGES };
  const prior = state.backlog;
  const recorded = prior === undefined ? [] : Array.isArray(prior) ? prior : [prior];
  const backlog: Array<{ since: string; until: string }> = [];
  const byNumber = new Map<number, MergedPrRecord>();
  for (const window of [...recorded].sort((a, b) => a.since.localeCompare(b.since))) {
    // An explicit --since reads only its own window; the backlog waits, kept.
    if (budget.pages === 0 || explicitSince) {
      backlog.push(window);
      continue;
    }
    const read = await readMergedWindow(deps, root, window.since, window.until, budget);
    if (read === null) return null;
    for (const pr of read.prs) byNumber.set(pr.number, pr);
    if (read.unreadBefore !== undefined)
      backlog.push({ since: window.since, until: read.unreadBefore });
  }
  let newestRead: string | undefined;
  if (budget.pages > 0) {
    const read = await readMergedWindow(deps, root, since, undefined, budget);
    if (read === null) return null;
    for (const pr of read.prs) {
      byNumber.set(pr.number, pr);
      if (newestRead === undefined || pr.mergedAt > newestRead) newestRead = pr.mergedAt;
    }
    // Pages run newest first, so a cut-short window's unread part is below what was read.
    if (read.unreadBefore !== undefined) backlog.push({ since, until: read.unreadBefore });
  }
  return {
    prs: [...byNumber.values()],
    backlog,
    ...(newestRead !== undefined ? { newestRead } : {}),
  };
}

/**
 * Read every PR merged in `[since, until]`, newest first, a page at a time
 * (each page's oldest merge is the next page's `until`), until a short page
 * or the page budget runs out. Null when `gh` failed.
 */
async function readMergedWindow(
  deps: MergeCloseDeps,
  root: string,
  since: string,
  until: string | undefined,
  budget: { pages: number },
): Promise<WindowRead | null> {
  const seen = new Map<number, MergedPrRecord>();
  let upper = until;
  while (budget.pages > 0) {
    budget.pages -= 1;
    const page = await deps.listMergedPrs(root, since, upper);
    if (page === null) return null;
    const fresh = page.filter((pr) => !seen.has(pr.number));
    for (const pr of fresh) seen.set(pr.number, pr);
    if (page.length < MERGE_SWEEP_PR_LIMIT) return { prs: [...seen.values()] };
    // A full page of merges in one instant is not progress; leave the rest.
    if (fresh.length === 0) break;
    upper = page.reduce(
      (min, pr) => (pr.mergedAt < min ? pr.mergedAt : min),
      page[0]?.mergedAt ?? '',
    );
  }
  return { prs: [...seen.values()], unreadBefore: upper ?? new Date().toISOString() };
}

function sweepStatePath(storeRoot: string): string {
  return join(storeRoot, '.cleo', MERGE_SWEEP_STATE_FILE);
}

function readSweepState(storeRoot: string): SweepState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(sweepStatePath(storeRoot), 'utf-8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as SweepState) : {};
  } catch {
    return {};
  }
}

/** Write the state tmp-then-rename, so a reader never sees half a file. */
function writeSweepState(storeRoot: string, state: SweepState): void {
  const path = sweepStatePath(storeRoot);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Options for {@link acquireHeartbeatLock} (T14616). */
export interface HeartbeatLockOptions {
  /**
   * Probe a PID's process start time (`ps -o lstart=` in UTC/C locale).
   * Defaults to {@link readProcessStartTime} when a liveness probe is supplied.
   */
  readStartTime?: (pid: number) => string | null;
  /** Called once when acquisition reclaims a stale lock. */
  onReclaimed?: (info: MergeSweepReclaimedLock) => void;
  /**
   * Release the lock automatically on normal exit, uncaught exception, or
   * termination signals (`SIGINT`, `SIGTERM`, `SIGHUP`). Defaults to `true`.
   */
  releaseOnExit?: boolean;
}

/**
 * Take the sweep lock for a store (T14101, T14616, T14840): an `O_EXCL` lock
 * file held for the whole sweep. Records owner PID, host, process start time,
 * and kernel boot scope; reclaims an exited or PID-recycled local holder
 * immediately via atomic rename-aside + `O_EXCL`. A live holder is never
 * displaced. Foreign or unrecognized tokens retain the heartbeat grace period.
 *
 * @param storeRoot - CLEO store root.
 * @param now - Clock (ms).
 * @param onReclaimed - Optional callback invoked if a stale lock was reclaimed.
 * @param options - Optional overrides (e.g. start-time probe for tests).
 * @returns The release function, or null.
 */
export function acquireMergeSweepLock(
  storeRoot: string,
  now: () => number = Date.now,
  onReclaimed?: (info: MergeSweepReclaimedLock) => void,
  options?: Omit<HeartbeatLockOptions, 'onReclaimed'>,
): (() => void) | null {
  return acquireHeartbeatLock(
    join(storeRoot, '.cleo', SWEEP_LOCK_FILE),
    MERGE_SWEEP_LOCK_STALE_MS,
    now,
    probePidLiveness,
    onReclaimed || options ? { ...options, ...(onReclaimed ? { onReclaimed } : {}) } : undefined,
  );
}

// A boot UUID cannot change within this process. Avoid a sysctl on every
// retry while a verdict waits for a sweep.
let cachedSweepPidScope: string | undefined;

// Keep PS locale/TZ pinning inline (matching @cleocode/contracts/process-probe)
// so merge-close.ts adds zero runtime modules to the built CLI startup graph (Gate 39).
const PS_STABLE_ENV_OVERRIDES = { TZ: 'UTC', LC_ALL: 'C', LANG: 'C' } as const;

let cachedOwnProcessStartTime: string | null | undefined;

/**
 * Read a process's start time via `ps -o lstart=` in UTC/C locale (T14616).
 * Returns `null` on Windows, for invalid PIDs, or when `ps` cannot answer.
 */
function readProcessStartTime(pid: number): string | null {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) {
    return null;
  }
  if (pid === process.pid && cachedOwnProcessStartTime !== undefined) {
    return cachedOwnProcessStartTime;
  }
  try {
    const out = execFileSync(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      boundedExecOptions({
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
        maxBuffer: 1024,
        env: { ...process.env, ...PS_STABLE_ENV_OVERRIDES },
      }),
    ).trim();
    const normalized = out.length > 0 ? out.replace(/\s+/g, ' ') : null;
    if (pid === process.pid) cachedOwnProcessStartTime = normalized;
    return normalized;
  } catch {
    if (pid === process.pid) cachedOwnProcessStartTime = null;
    return null;
  }
}

/**
 * A hostname alone does not identify a machine. Require the kernel's boot
 * UUID and, on Linux, its PID namespace before probing a shared store's PID.
 * Unavailable or unrecognized identities retain the usual heartbeat grace.
 */
function sweepPidScope(): string | null {
  if (cachedSweepPidScope) return cachedSweepPidScope;
  try {
    const host = hostname();
    if (!host) return null;
    let boot: string;
    const scope = [process.platform, host];
    if (process.platform === 'linux') {
      boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const namespace = readlinkSync('/proc/self/ns/pid');
      if (!/^pid:\[\d+\]$/.test(namespace)) return null;
      scope.push(boot, namespace);
    } else if (process.platform === 'darwin') {
      boot = execFileSync(
        '/usr/sbin/sysctl',
        ['-n', 'kern.bootsessionuuid'],
        boundedExecOptions({
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
          maxBuffer: 1024,
        }),
      ).trim();
      scope.push(boot);
    } else {
      return null;
    }
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(boot)) return null;
    cachedSweepPidScope = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    return cachedSweepPidScope;
  } catch {
    return null;
  }
}

const SCOPED_LOCK_TOKEN_RE =
  /^([1-9]\d*):(\d+):\d+(?:\.\d+)?(?:e-\d+)?(?::host=([^:\s]+))?(?::start=([^:\s]+))?:v1:([a-f0-9]{64})$/;
const LEGACY_LOCK_TOKEN_RE = /^([1-9]\d*):(\d+):/;

interface ParsedLockToken {
  pid: number | null;
  acquiredAtMs: number | null;
  host: string | null;
  startedAt: string | null;
  scope: string | null;
}

function decodeTokenField(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseLockToken(raw: string): ParsedLockToken {
  const scoped = SCOPED_LOCK_TOKEN_RE.exec(raw);
  if (scoped) {
    return {
      pid: Number(scoped[1]),
      acquiredAtMs: Number(scoped[2]),
      host: decodeTokenField(scoped[3]),
      startedAt: decodeTokenField(scoped[4]),
      scope: scoped[5] ?? null,
    };
  }
  const legacy = LEGACY_LOCK_TOKEN_RE.exec(raw);
  if (legacy) {
    return {
      pid: Number(legacy[1]),
      acquiredAtMs: Number(legacy[2]),
      host: null,
      startedAt: null,
      scope: null,
    };
  }
  return { pid: null, acquiredAtMs: null, host: null, startedAt: null, scope: null };
}

function buildLockToken(
  acquiredAtMs: number,
  scope: string | null,
  readStartTime: (pid: number) => string | null,
): string {
  let token = `${process.pid}:${acquiredAtMs}:${Math.random()}`;
  if (scope) {
    const host = hostname();
    if (host) token += `:host=${encodeURIComponent(host)}`;
    const ownStart = readStartTime(process.pid);
    if (ownStart) token += `:start=${encodeURIComponent(ownStart)}`;
    token += `:v1:${scope}`;
  }
  return token;
}

function classifyStaleLock(
  lock: string,
  parsed: ParsedLockToken,
  scope: string | null,
  staleMs: number,
  now: () => number,
  probe: typeof probePidLiveness | undefined,
  readStartTime: (pid: number) => string | null,
): MergeSweepReclaimedLock['reason'] | null {
  if (probe && scope && parsed.scope === scope && parsed.pid !== null) {
    if (parsed.pid <= 1 || parsed.pid > 0x7fffffff) return null;
    const state = probe(parsed.pid);
    if (state === 'gone') return 'pid-dead';
    if (state === 'alive' && parsed.startedAt !== null) {
      const currentStart = readStartTime(parsed.pid);
      if (currentStart !== null && currentStart !== parsed.startedAt) return 'pid-reused';
    }
    return null;
  }
  return now() - statSync(lock).mtimeMs >= staleMs ? 'stale-heartbeat' : null;
}

const LOCK_RELEASE_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

interface ActiveHeartbeatLock {
  readonly release: () => void;
}

const activeHeartbeatLocks = new Set<ActiveHeartbeatLock>();
let heartbeatExitHooksInstalled = false;
const heartbeatSignalHandlers = new Map<NodeJS.Signals, () => void>();

function releaseAllActiveHeartbeatLocks(): void {
  for (const entry of [...activeHeartbeatLocks]) {
    entry.release();
  }
}

function onHeartbeatProcessExit(): void {
  releaseAllActiveHeartbeatLocks();
}

function onHeartbeatUncaughtException(): void {
  releaseAllActiveHeartbeatLocks();
}

function installHeartbeatExitHooks(): void {
  if (heartbeatExitHooksInstalled) return;
  heartbeatExitHooksInstalled = true;
  process.on('exit', onHeartbeatProcessExit);
  process.on('uncaughtExceptionMonitor', onHeartbeatUncaughtException);
  for (const sig of LOCK_RELEASE_SIGNALS) {
    const handler = (): void => {
      releaseAllActiveHeartbeatLocks();
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
    };
    heartbeatSignalHandlers.set(sig, handler);
    // Prepend so our cleanup removes itself before passive exit-hook listeners
    // (such as proper-lockfile's signal-exit) check process.listeners(sig).length.
    process.prependListener(sig, handler);
  }
}

function uninstallHeartbeatExitHooks(): void {
  if (!heartbeatExitHooksInstalled) return;
  heartbeatExitHooksInstalled = false;
  process.removeListener('exit', onHeartbeatProcessExit);
  process.removeListener('uncaughtExceptionMonitor', onHeartbeatUncaughtException);
  for (const [sig, handler] of heartbeatSignalHandlers) {
    process.removeListener(sig, handler);
  }
  heartbeatSignalHandlers.clear();
}

/**
 * Describe an existing sweep lock for `skippedReason` (T14840): reports the
 * holder PID (and host, if recorded) and lock age in seconds.
 */
function describeHeldSweepLock(storeRoot: string, now: () => number): string {
  const lock = join(storeRoot, '.cleo', SWEEP_LOCK_FILE);
  try {
    const raw = readFileSync(lock, 'utf-8');
    const st = statSync(lock);
    const parsed = parseLockToken(raw);
    const currentMs = now();
    const refMs =
      parsed.acquiredAtMs !== null && parsed.acquiredAtMs <= currentMs
        ? parsed.acquiredAtMs
        : st.mtimeMs;
    const ageSec = Math.max(0, Math.round((currentMs - refMs) / 1000));
    const parts: string[] = [];
    if (parsed.pid !== null) {
      parts.push(parsed.host ? `pid ${parsed.pid} on ${parsed.host}` : `pid ${parsed.pid}`);
    }
    parts.push(`lock age ${ageSec}s`);
    return `another merge sweep is running (${parts.join(', ')})`;
  } catch {
    return 'another merge sweep is running';
  }
}

/**
 * Take an `O_EXCL` lock file held for a whole run, its mtime refreshed every
 * 30 s while the run lasts. Sweep locks also prove an exited or PID-recycled
 * local holder via `kill(pid, 0)` plus process start time, and release on
 * normal exit, uncaught error, or `SIGINT`/`SIGTERM`/`SIGHUP`. Unscoped locks
 * (including the worktree census) use heartbeat age.
 *
 * @param lock - The lock file path.
 * @param staleMs - Heartbeat age after which an unscoped/foreign lock is stale.
 * @param now - Clock (ms).
 * @param probe - For local sweep locks, use holder liveness for complete tokens.
 * @param options - Optional start-time probe, reclaim callback, and exit-hook toggle.
 * @returns The release function, or null.
 */
export function acquireHeartbeatLock(
  lock: string,
  staleMs: number,
  now: () => number = Date.now,
  probe?: typeof probePidLiveness,
  options?: HeartbeatLockOptions,
): (() => void) | null {
  const scope = probe ? sweepPidScope() : null;
  const readStartTime = options?.readStartTime ?? readProcessStartTime;
  let judged: string | null = null;
  try {
    judged = readFileSync(lock, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  let token = '';
  let acquiredAt = 0;
  const prepareToken = (): void => {
    acquiredAt = Math.max(0, Math.trunc(now()));
    token = buildLockToken(acquiredAt, scope, readStartTime);
  };
  const writeOwnLock = (): boolean => {
    writeFileSync(lock, token, { flag: 'wx' });
    return true;
  };
  let reclaimedParsed: ParsedLockToken | null = null;
  let reclaimedReason: MergeSweepReclaimedLock['reason'] | null = null;
  let prevMtimeMs: number | null = null;
  if (judged !== null) {
    try {
      const parsed = parseLockToken(judged);
      try {
        prevMtimeMs = statSync(lock).mtimeMs;
      } catch {
        prevMtimeMs = null;
      }
      const checkStale = (): MergeSweepReclaimedLock['reason'] | null =>
        classifyStaleLock(lock, parsed, scope, staleMs, now, probe, readStartTime);
      const initialReason = checkStale();
      if (initialReason === null) return null;
      reclaimedReason = initialReason;
      const won = stealStaleLock(
        lock,
        judged,
        () => {
          const rechecked = checkStale();
          if (rechecked === null) return false;
          reclaimedReason = rechecked;
          // Probe our start time while the old lock still occupies the path.
          prepareToken();
          return true;
        },
        writeOwnLock,
      );
      if (!won) return null;
      reclaimedParsed = parsed;
    } catch {
      return null;
    }
  } else {
    prepareToken();
    try {
      withLockSync(lock + '.takeover', writeOwnLock, { waitMs: 0 });
    } catch {
      return null;
    }
  }
  // T14139: a third party may have swapped the lock between our steal and our
  // create; sweep only if the lock path holds our own token.
  if (!lockHolds(lock, token)) return null;
  if (reclaimedParsed !== null && reclaimedReason !== null && options?.onReclaimed) {
    const refMs =
      reclaimedParsed.acquiredAtMs !== null && reclaimedParsed.acquiredAtMs <= acquiredAt
        ? reclaimedParsed.acquiredAtMs
        : (prevMtimeMs ?? acquiredAt);
    options.onReclaimed({
      pid: reclaimedParsed.pid,
      host: reclaimedParsed.host,
      reason: reclaimedReason,
      ageMs: Math.max(0, acquiredAt - refMs),
    });
  }
  const heartbeat = setInterval(() => {
    try {
      withLockSync(
        lock + '.takeover',
        () => {
          if (!lockHolds(lock, token)) return;
          const refreshed = new Date();
          utimesSync(lock, refreshed, refreshed);
        },
        { waitMs: 0 },
      );
    } catch {
      // A lost lock is noticed at release.
    }
  }, 30_000);
  heartbeat.unref();
  let released = false;
  const entry: ActiveHeartbeatLock = {
    release: () => {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      activeHeartbeatLocks.delete(entry);
      if (activeHeartbeatLocks.size === 0) uninstallHeartbeatExitHooks();
      try {
        withLockSync(lock + '.takeover', () => {
          if (lockHolds(lock, token)) unlinkSync(lock);
        });
      } catch {
        // Already gone or taken over: nothing of ours to remove.
      }
    },
  };
  if (options?.releaseOnExit !== false) {
    activeHeartbeatLocks.add(entry);
    installHeartbeatExitHooks();
  }
  return entry.release;
}

/**
 * Whether the lock path holds `token` (T14139).
 *
 * @param lock - The lock path.
 * @param token - The token expected.
 * @returns True when the lock file reads exactly `token`.
 * @internal Exported for tests.
 */
export function lockHolds(lock: string, token: string): boolean {
  try {
    return readFileSync(lock, 'utf-8') === token;
  } catch {
    return false;
  }
}

/**
 * Serialize stale takeovers, recheck the judged token while holding the
 * takeover guard, atomically rename the stale lock aside before unlinking it,
 * and optionally run `afterRemove` (e.g. `O_EXCL` create) before releasing the
 * takeover guard.
 *
 * @param lock - The lock path.
 * @param judged - The token read from the lock judged stale.
 * @param stillStale - Recheck the heartbeat or PID while holding the takeover guard.
 * @param afterRemove - Optional callback run while still holding the takeover guard.
 * @returns True when the judged lock was removed (and `afterRemove`, if given, succeeded).
 * @internal Exported for tests.
 */
export function stealStaleLock(
  lock: string,
  judged: string,
  stillStale: () => boolean = () => true,
  afterRemove?: () => boolean,
): boolean {
  try {
    return withLockSync(
      lock + '.takeover',
      () => {
        if (!stillStale() || !lockHolds(lock, judged)) return false;
        const aside = `${lock}.reclaimed.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
        renameSync(lock, aside);
        // Older clients can still replace the file outside the guard. Never overwrite a successor.
        if (!lockHolds(aside, judged)) {
          linkSync(aside, lock);
          unlinkSync(aside);
          return false;
        }
        try {
          unlinkSync(aside);
        } catch {
          // Best-effort cleanup of the renamed-aside stale lock file.
        }
        return afterRemove ? afterRemove() : true;
      },
      { waitMs: 0 },
    );
  } catch {
    // A competing takeover, a lost lock or a filesystem error is not a win.
    return false;
  }
}

/**
 * Claim the next sweep for a store, atomically (T14101): true for exactly one
 * caller per {@link MERGE_SWEEP_INTERVAL_MS}. A claim older than the interval
 * is moved aside by `rename` (only one caller's rename succeeds), and the new
 * claim is created with `O_EXCL`, so two concurrent commands never start two
 * sweeps.
 *
 * @param storeRoot - CLEO store root.
 * @param now - Current time (ms).
 * @returns True when this caller owns the sweep.
 */
export function claimMergeSweep(storeRoot: string, now = Date.now()): boolean {
  return claimAtMostEvery(join(storeRoot, '.cleo', SWEEP_CLAIM_FILE), MERGE_SWEEP_INTERVAL_MS, now);
}

/**
 * Claim a run that happens at most once per `intervalMs`, atomically (the
 * claim behind {@link claimMergeSweep}; the daily worktree census uses it too,
 * T14275): true for exactly one caller per interval. The claim file's mtime is
 * the last claimed run.
 *
 * @param claim - The claim file path.
 * @param intervalMs - Minimum time between claimed runs.
 * @param now - Current time (ms).
 * @returns True when this caller owns the run.
 */
export function claimAtMostEvery(claim: string, intervalMs: number, now = Date.now()): boolean {
  try {
    if (now - statSync(claim).mtimeMs < intervalMs) return false;
    const stale = `${claim}.${process.pid}.${now}`;
    renameSync(claim, stale);
    unlinkSync(stale);
  } catch (err) {
    // No claim yet is the only error that leaves the sweep ours to take.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  try {
    closeSync(openSync(claim, 'wx'));
    const claimedAt = new Date(now);
    utimesSync(claim, claimedAt, claimedAt);
    return true;
  } catch {
    return false;
  }
}

/** The waiting place of one PR's refresh, under `.cleo/`. */
function refreshSlotPath(storeRoot: string, prNumber: number): string {
  return join(storeRoot, '.cleo', `merge-refresh-${prNumber}.wait`);
}

/**
 * Whether the holder of a waiting place is gone. It reads `<token>` until the refresh process
 * starts and `<token> <pid>` from then on. Judging a live holder gone starts one refresh more.
 */
function refreshSlotStale(slot: string, held: string): boolean {
  const age = Date.now() - statSync(slot).mtimeMs;
  const pid = Number(held.split(' ')[1]);
  if (!Number.isInteger(pid)) return age > MERGE_REFRESH_START_GRACE_MS;
  return age > MERGE_REFRESH_CHILD_TIMEOUT_MS || probePidLiveness(pid) === 'gone';
}

/**
 * Claim the one waiting place for a refresh of a PR (T16493), across processes. Call it after
 * the verdict is recorded: the holder gives the place up before it reads any verdict, so a
 * place that is taken covers this verdict too.
 *
 * @param storeRoot - CLEO store root.
 * @param prNumber - The PR to refresh.
 * @returns The token to start the refresh with, or null when a waiting refresh covers the caller.
 */
export function claimMergeRefresh(storeRoot: string, prNumber: number): string | null {
  const slot = refreshSlotPath(storeRoot, prNumber);
  const token = randomUUID();
  const create = (): boolean => {
    try {
      writeFileSync(slot, token, { flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  };
  if (withLockSync(slot + '.takeover', create)) return token;
  try {
    const held = readFileSync(slot, 'utf-8');
    const stale = (): boolean => refreshSlotStale(slot, held);
    return stale() && stealStaleLock(slot, held, stale, create) ? token : null;
  } catch {
    // Given up since: its refresh reads the verdicts after that, so it covers this one.
    return null;
  }
}

/**
 * Hold a claimed waiting place as this process (T16493).
 *
 * @param storeRoot - CLEO store root.
 * @param prNumber - The PR to refresh.
 * @param token - What {@link claimMergeRefresh} returned.
 * @returns Gives the place up; a place someone else holds by now is left alone.
 */
export function holdMergeRefresh(storeRoot: string, prNumber: number, token: string): () => void {
  const slot = refreshSlotPath(storeRoot, prNumber);
  const mine = `${token} ${process.pid}`;
  withLockSync(slot + '.takeover', () => {
    if (lockHolds(slot, token)) writeFileSync(slot, mine);
  });
  return () => {
    withLockSync(slot + '.takeover', () => {
      if (lockHolds(slot, mine) || lockHolds(slot, token)) unlinkSync(slot);
    });
  };
}

/**
 * Whether a read command may start a background sweep (T14101): never in CI,
 * under vitest, when turned off (`CLEO_MERGE_SWEEP=off`), inside a process git
 * started (T14189), or without `gh` credentials (a token in the environment,
 * or `gh`'s hosts file).
 *
 * Git exports `GIT_EXEC_PATH` to every program it runs (hooks, aliases,
 * `rebase --exec`), `GIT_INDEX_FILE` to commit hooks and `GIT_DIR` to hooks in
 * a linked worktree (observed on git 2.5x: pre-commit, commit-msg and
 * post-commit). A hook's `cleo show` has no reason to start a sweep that
 * deletes branches and worktrees after the commit returns.
 *
 * @param env - The environment.
 * @param home - The home directory (for `gh`'s default config).
 * @returns True when a detached sweep may be spawned.
 */
export function mergeSweepSpawnAllowed(env: NodeJS.ProcessEnv, home = homedir()): boolean {
  if (env['CI'] === 'true' || env['VITEST'] !== undefined) return false;
  if (env['CLEO_MERGE_SWEEP'] === 'off') return false;
  if (env['GIT_EXEC_PATH'] || env['GIT_INDEX_FILE'] || env['GIT_DIR']) return false;
  if (env['GH_TOKEN'] || env['GITHUB_TOKEN']) return true;
  return existsSync(join(env['GH_CONFIG_DIR'] ?? join(home, '.config', 'gh'), 'hosts.yml'));
}

/**
 * The environment of the detached merge sweep (T14189). A read command run
 * from a git hook (commit-msg runs `cleo show`) carries the hook's `GIT_DIR`
 * and `GIT_INDEX_FILE`; the sweep outlives the hook, so it must act on each
 * project's own repository, never the hook's: every ambient repo variable is
 * stripped, and the sweep marks itself a child that never spawns another.
 *
 * @param env - The parent's environment.
 * @returns The child's environment.
 * @example
 * ```ts
 * spawn(cli, ['done', '--from-merge', 'all'], { env: mergeSweepChildEnv(process.env) });
 * ```
 * @task T14189
 */
export function mergeSweepChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // T15505: a worker shell's worktree scope would make the child's project root the worktree,
  // which the sweep may outlive; the child resolves the project from its own cwd instead.
  return {
    ...withoutWorktreeScope(discoveryEnv(env)),
    CLEO_MERGE_SWEEP: 'off',
    CLEO_MERGE_SWEEP_CHILD: '1',
  };
}

/**
 * The root a merge sweep writes under (T15505): the main checkout for a linked worktree, null for
 * a disposed worktree or a missing directory, else the root itself. A worktree is disposed when its
 * task merges, often while a detached sweep started from it is still running; a sweep that
 * kept the worktree path recreated it (`.cleo/cleo.db`, `merge-sweep.json`) as an unregistered
 * folder that blocked reprovisioning. Nothing here creates a directory.
 *
 * @param root - The root the caller resolved (a worker shell resolves its worktree).
 * @returns The store owner to sweep, or null when nothing may be written there.
 * @example
 * ```ts
 * mergeSweepStoreRoot('/wt/T1'); // '/home/u/project' while the worktree is live, null once removed
 * ```
 * @task T15505
 */
export function mergeSweepStoreRoot(root: string): string | null {
  const main = _resolveMainRepoFromGitlink(root);
  if (main !== null) return main;
  // A linked checkout whose main repository is not a CLEO project owns no store.
  if (isGitLinkedCheckout(root)) return null;
  return existsSync(root) && retiredWorktreeRoot(root) === null ? root : null;
}

/**
 * Why the lazy merge sweep must not start for this invocation, or null
 * (T14168). A CLI built inside a CLEO worktree carries unreleased code, so it
 * never sweeps the real store; a `release` command run from a CLEO worktree
 * never sweeps the project checkout it was not started in (T14160).
 *
 * @param command - The CLI command being run.
 * @param cwd - Where the command was started (the CLI passes its own cwd).
 * @returns The reason the sweep is skipped, or null when it may start.
 *
 * @example
 * ```ts
 * if (await lazySweepBlockedReason('release', invocationCwd)) return; // no background sweep
 * ```
 *
 * @task T14168
 */
export async function lazySweepBlockedReason(command: string, cwd: string): Promise<string | null> {
  const { devBuildWorktree } = await import('../store/worktree-build-guard.js');
  const buildWorktree = devBuildWorktree();
  if (buildWorktree !== null)
    return `this CLI was built in the worktree ${buildWorktree}; a dev build never sweeps the real store`;
  if (command === 'release') {
    const { resolveWorktreeRouting } = await import('../paths.js');
    if (resolveWorktreeRouting(cwd).isWorktree)
      return 'release ran from a CLEO worktree; the sweep runs only from the project checkout';
  }
  return null;
}

/** The criteria every earlier applied line bound for a task, and whether this PR was applied. */
async function priorBindings(
  storeRoot: string,
  taskId: string,
  prNumber: number,
  mergeSha: string | null,
): Promise<{
  acs: Set<string>;
  /** This PR already closed the task, or bound its criteria with a Refs: line. */
  applied: boolean;
  /** This PR already closed the task (a Refs: binding does not count). */
  closedByPr: boolean;
  reported: Set<string>;
}> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(storeRoot);
  const rows: TaskAuditLogRow[] = await accessor.queryAuditLog({
    taskIds: [taskId],
    actions: [MERGE_CLOSE_AUDIT_ACTION, MERGE_CLOSE_REFUSED_ACTION],
  });
  const acs = new Set<string>();
  const reported = new Set<string>();
  let applied = false;
  let closedByPr = false;
  for (const row of rows) {
    const details = JSON.parse(row.detailsJson ?? '{}') as {
      prNumber?: number;
      mergeSha?: string | null;
      acs?: string[];
      kind?: string;
      reason?: string;
      outcome?: 'refused' | 'waiting';
    };
    const samePr = details.prNumber === prNumber && (details.mergeSha ?? null) === mergeSha;
    if (row.action === MERGE_CLOSE_REFUSED_ACTION) {
      if (samePr) reported.add(details.outcome ?? 'refused');
      continue;
    }
    for (const ac of details.acs ?? []) acs.add(ac);
    if (samePr) {
      applied = true;
      // A row with no kind is an older closing row; only a Refs: row binds without closing.
      if (details.kind !== 'refs') closedByPr = true;
    }
  }
  return { acs, applied, closedByPr, reported };
}

async function appendMergeAudit(
  storeRoot: string,
  action: string,
  taskId: string,
  details: Record<string, unknown>,
): Promise<void> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const { randomBytes } = await import('node:crypto');
  await (await getTaskAccessor(storeRoot)).appendLog({
    id: `log-${Math.floor(Date.now() / 1000)}-${randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    action,
    taskId,
    actor: 'merge-close',
    details,
  });
}

/**
 * Why a refused record is only waiting on the merge commit's own CI, or null
 * when the refusal is real (T14101): the newest run of the required workflow
 * on the merge commit is missing, unfinished, cancelled or skipped. A
 * cancelled or skipped run is rerun once per merge commit, ever (an audit row
 * remembers it), and only where {@link MergeCloseDeps.canRerun} allows
 * (opt-in). A failed run is never rerun: it waits while `refusal` says a green
 * run on the default branch's head will stand in (T14434, owner decision
 * D11241), and otherwise refuses, naming the commands that close the task.
 */
async function mergeCiWait(
  storeRoot: string,
  root: string,
  pr: MergedPrRecord,
  taskId: string,
  deps: MergeCloseDeps,
  dryRun: boolean,
  refusal: string,
): Promise<{ reason: string; reran: boolean; final?: boolean } | null> {
  const context = createTaskCommandContext(storeRoot, root);
  const sha = pr.mergeCommitSha;
  if (sha === null) return null;
  const check = (await deps.requiredChecks(storeRoot, 'push'))[0];
  if (check === undefined) return null;
  // T14535: a required check is a job; its run is found by its workflow.
  const workflow = deps.requiredCheckWorkflow
    ? await deps.requiredCheckWorkflow(storeRoot, check)
    : check;
  let run = await deps.mergeCiRun(root, sha, workflow);
  const { CURRENT_HEAD_STAND_IN_OPEN, PENDING_ON_MERGE_COMMIT } = await import(
    '../release/ci-evidence.js'
  );
  // T14434: the ci: refusal says so while only a green head run is missing.
  const standInOpen = refusal.includes(CURRENT_HEAD_STAND_IN_OPEN);
  // T16533: the run failed after the evidence was read; only new evidence knows of a stand-in.
  const outdated = PENDING_ON_MERGE_COMMIT.test(refusal);
  const failed = (r: typeof run): boolean =>
    r !== null && 'conclusion' in r && (r.conclusion === 'failure' || r.conclusion === 'timed_out');
  // T16533: a failed run refuses for good, so it is asked anew: a used-up limit may be all that
  // kept the evidence from finding a later green run, and here it ends the sweep instead.
  if (failed(run) && !standInOpen && !outdated)
    run = await deps.mergeCiRun(root, sha, workflow, true);
  const short = sha.slice(0, 12);
  if (run !== null && 'error' in run) {
    const missing =
      GH_NO_SUCH_WORKFLOW.test(run.error) ||
      (GH_HTTP_404.test(run.error) && (await workflowAbsent(root, workflow, deps)));
    if (missing)
      return {
        reason:
          `cannot find the run of required check "${check}" on merge commit ${short}: ` +
          `\`gh run list --workflow ${workflow}\` found no such workflow (${run.error.trim()}). ` +
          `Fix: set release.prRequiredWorkflows[].workflow for that check in .cleo/project-context.json ` +
          `to its workflow file or name, e.g. {"name":"${check}","workflow":".github/workflows/ci.yml"}, ` +
          `then \`${context.cleo(`cleo done --from-merge ${pr.number}`)}\``,
        reran: false,
        final: true,
      };
    return {
      reason: `looking up the ${workflow} run on merge commit ${short} failed (${run.error.trim()}); retried next sweep`,
      reran: false,
    };
  }
  if (run === null)
    return { reason: `no ${workflow} run on merge commit ${short} yet`, reran: false };
  // T14874: every wait and refusal on a run names the run, so a reader opens it.
  const seen = run.url ? ` (run ${run.url})` : ` (run ${run.runId})`;
  if (run.status !== 'completed')
    return {
      reason: `${workflow} on merge commit ${short} is ${run.status}${seen}; nothing closes until it finishes green`,
      reran: false,
    };
  const recheck = `re-checked every sweep; \`${context.cleo(`cleo done --from-merge ${pr.number}`)}\` re-checks now`;
  if (failed(run)) {
    if (standInOpen)
      return {
        reason: `${workflow} failed on merge commit ${short}${seen}; waiting for a green ${workflow} run on the default branch's head, which stands in (${recheck}): ${refusal}`,
        reran: false,
      };
    if (outdated)
      return {
        reason: `${workflow} on merge commit ${short} failed${seen} just after its checks were read as pending; judged anew next sweep`,
        reran: false,
      };
    // T14299, T14434: a failed run is never rerun. Name the commands that
    // close the task, never `cleo done --plan`, which offers the refused ci:<pr>.
    return {
      reason:
        `${workflow} failed on merge commit ${short}${seen} and no later run stands in. To close ${taskId}, on the default branch's head run ` +
        `\`${context.cleo(`cleo verify ${taskId} --gate testsPassed --evidence tool:test-affected`)}\` and ` +
        `\`${context.cleo(`cleo verify ${taskId} --gate qaPassed --evidence "tool:lint;tool:typecheck"`)}\`, ` +
        `then \`${context.cleo(`cleo complete ${taskId}`)}\``,
      reran: false,
      final: true,
    };
  }
  if (run.conclusion !== 'cancelled' && run.conclusion !== 'skipped') return null;
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(storeRoot);
  const rows = await accessor.queryAuditLog({ actions: [MERGE_CLOSE_RERUN_ACTION] });
  const already = rows.some(
    (row) => (JSON.parse(row.detailsJson ?? '{}') as { mergeSha?: string }).mergeSha === sha,
  );
  const was = `${workflow} on merge commit ${short} was ${run.conclusion}${seen} and no later run stands in`;
  if (already) return { reason: `${was}; its one rerun is done, waiting for it`, reran: false };
  if (dryRun || !deps.canRerun())
    return {
      reason: standInOpen
        ? `${was} yet; waiting for a green ${workflow} run on the default branch's head, which stands in (${recheck})`
        : `${was}; waiting (\`gh run rerun ${run.runId}\` reruns it; CLEO_MERGE_SWEEP_RERUN=1 lets the sweep rerun it once)`,
      reran: false,
    };
  if (!(await deps.rerunRun(root, run.runId)))
    return {
      reason: `${was}; the rerun of run ${run.runId} failed, retrying next sweep`,
      reran: false,
    };
  await appendMergeAudit(storeRoot, MERGE_CLOSE_RERUN_ACTION, taskId, {
    prNumber: pr.number,
    mergeSha: sha,
    runId: run.runId,
  });
  return { reason: `${was}; reran run ${run.runId}`, reran: true };
}

/** Whether a merged PR's own head still had required checks running (a pending, not a failed, CI). */
function headCiUnfinished(pr: MergedPrRecord): boolean {
  return (pr.statusCheckRollup ?? []).some(
    (check) => check.status !== undefined && check.status !== 'COMPLETED',
  );
}

/** The joint PR whose green CI stands for a member PR's, or why it does not. */
type JointCi = { ok: true; pr: MergedPrRecord } | { ok: false; waiting: boolean; reason: string };

/**
 * The CI of the joint PR that landed `pr`'s exact head (T16335): git proves
 * the landing, then the joint PR's required checks are judged on its own head
 * by the same rule as any PR's. Null when `pr` landed directly.
 */
async function jointCi(
  root: string,
  pr: MergedPrRecord,
  required: readonly string[],
  deps: MergeCloseDeps,
): Promise<JointCi | null> {
  const landed = (await deps.jointLanding?.(root, pr)) ?? null;
  if (landed === null) return null;
  if (!landed.ok)
    return {
      ok: false,
      waiting: landed.codeName !== 'E_EVIDENCE_CONTENT_MISMATCH',
      reason: landed.reason,
    };
  const { number, headRefOid } = landed.landing;
  const joint = await deps.viewPr(root, number);
  if (joint === null || joint.headRefOid !== headRefOid)
    return { ok: false, waiting: true, reason: `joint PR #${number} could not be read` };
  const { receipt, checksStatus } = await judgeMergedPrDetailed(joint, required);
  if (receipt.ciGreen) return { ok: true, pr: joint };
  return {
    ok: false,
    waiting: checksStatus === 'pending',
    reason: `joint PR #${number}'s required checks were not green on its head ${headRefOid?.slice(0, 12)}: ${receipt.ciReason}`,
  };
}

/** Apply one line of one merged PR to its task. */
async function applyDirective(
  storeRoot: string,
  root: string,
  pr: MergedPrRecord,
  receipt: MergeReceipt,
  directive: MergeDirective,
  deps: MergeCloseDeps,
  dryRun: boolean,
  findJointCi: () => Promise<JointCi | null>,
): Promise<MergeTaskOutcome & { reran?: boolean; ciWait?: boolean }> {
  const { taskId, acs } = directive;
  const context = createTaskCommandContext(storeRoot, root);
  const base: { taskId: string; acs: string[]; carried?: ReviewCarry[] } = { taskId, acs };
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(storeRoot);
  const task = await accessor.loadSingleTask(taskId);
  if (!task) return { ...base, action: 'unmapped', reason: unmappedReason(taskId) };
  const prior = await priorBindings(storeRoot, taskId, pr.number, pr.mergeCommitSha);
  // T14820: a Refs: binding of this PR must not stand in for its Closes: line.
  if (directive.kind === 'refs' ? prior.applied : prior.closedByPr)
    return {
      ...base,
      action: 'already',
      reason:
        directive.kind === 'refs'
          ? `PR #${pr.number} already bound these criteria with a Refs: line. Refs: lines bind and never close; ` +
            `to close ${taskId}, record the reviewers' verdicts and run \`${context.cleo(`cleo done ${taskId} --satisfies ${acs.join(',')}`)}\`, ` +
            'or put the criteria on a Closes: line.'
          : `PR #${pr.number} was already applied.`,
    };
  if (task.status === 'done' || task.status === 'cancelled')
    return { ...base, action: 'already', reason: `${taskId} is already ${task.status}.` };
  const own = (await accessor.getAcRows(taskId))
    .filter((row) => row.kind !== 'child_task')
    .map((row) => `AC${row.ordinal}`);
  const unknown = acs.filter((ac) => !own.includes(ac));
  if (unknown.length > 0)
    return {
      ...base,
      action: 'refused',
      reason: `${taskId} has no ${unknown.join(', ')} (its criteria are ${own.join(', ') || 'none'}).`,
    };
  // A dry run before merge checks the lines against the store; CI and the
  // recorded evidence are judged once the PR has merged.
  const open = pr.mergedAt === '';
  // Only failed CI, an unknown task and an unknown criterion are final; every
  // other gap waits and is re-judged each sweep (a later verdict, a later
  // Refs: merge, a transient gh or store failure).
  // T16335: a PR that landed inside a joint branch stands on the joint PR's CI, however
  // green its own run was: the joint branch may have undone part of its change.
  const landed = open ? null : await findJointCi();
  if (landed?.ok === false)
    return {
      ...base,
      action: landed.waiting ? 'waiting' : 'refused',
      reason: receipt.ciGreen
        ? landed.reason
        : `its own required checks were not green, and ${landed.reason}`,
    };
  if (!open && landed === null && !receipt.ciGreen) {
    const reason = receipt.closesNothing ?? 'CI was not green.';
    return headCiUnfinished(pr)
      ? { ...base, action: 'waiting', reason, ciWait: true }
      : { ...base, action: 'refused', reason };
  }
  const joint = landed?.pr ?? null;
  /** The PR whose merge commit carries the default-branch CI. */
  const landing = joint ?? pr;
  // T14122 (D11211): satisfies: comes only from an independent reviewer's
  // `met` verdict on the PR's final head, never from the author's line.
  const verdicts = deps.reviewVerdicts
    ? await deps.reviewVerdicts(storeRoot, taskId, pr.number, pr.headRefOid ?? undefined, {
        record: !dryRun,
      })
    : [];
  // T14908: every outcome from here on shows the verdicts that count on this head by carry-forward.
  if (pr.headRefOid) {
    const { carriesOn } = await import('./review-carry.js');
    const carried = carriesOn(verdicts, acs, pr.headRefOid);
    if (carried.length > 0) base.carried = carried;
  }
  const unverified = await unverifiedCriteria(
    verdicts,
    acs,
    pr.headRefOid,
    await currentTexts(storeRoot, taskId),
  );
  if (unverified.length > 0)
    return {
      ...base,
      action: 'waiting',
      reason: `${NOT_VERIFIED} ${unverified.join('; ')} (cleo review records the verdicts).`,
    };
  const audit = {
    prNumber: pr.number,
    mergeSha: pr.mergeCommitSha,
    kind: directive.kind,
    acs,
    ...(joint ? { jointPr: joint.number, jointMergeSha: joint.mergeCommitSha } : {}),
  };
  if (directive.kind === 'refs') {
    if (!dryRun) await appendMergeAudit(storeRoot, MERGE_CLOSE_AUDIT_ACTION, taskId, audit);
    return { ...base, action: 'bound' };
  }
  const union = new Set([...prior.acs, ...acs]);
  const missing = own.filter((ac) => !union.has(ac));
  if (missing.length > 0)
    return {
      ...base,
      action: 'waiting',
      reason:
        `no merged PR binds ${missing.join(', ')} of ${taskId}: list them on this PR's Closes: line, ` +
        'or bind them first with a Refs: line on the PR that delivers them.',
    };
  if (open)
    return { ...base, action: 'closed', reason: 'would close once it merges with green CI' };
  // T14484: with evidence.ciSatisfies on, a typed test gate whose test file the
  // merge commit's green CI ran stands on that run; no local run is owed.
  const { readCiSatisfies } = await import('../release/ci-evidence.js');
  const ciProof =
    landing.mergeCommitSha && deps.typedGateCiProof && readCiSatisfies(storeRoot)
      ? await deps.typedGateCiProof(
          storeRoot,
          root,
          task,
          landing.mergeCommitSha,
          await reviewedLaterTests(verdicts, pr.headRefOid, await currentTexts(storeRoot, taskId)),
        )
      : { proven: new Map<string, string>(), problems: [], changed: [] };
  const typedGateCiProven = ciProof.proven;
  // A failed CI read leaves the gate waiting; the reason says why it was not proven.
  const ciProblems = ciProof.problems.length > 0 ? ` (${ciProof.problems.join('; ')})` : '';
  const gateScope = {
    ...captureProjectScope(storeRoot, worktreeScope.getStore()),
    typedGateCommit: landing.mergeCommitSha ?? undefined,
    ...(typedGateCiProven.size > 0 ? { typedGateCiProven } : {}),
    typedGateReview: new Map(
      (ciProof.changed ?? []).map((gate) => [
        `${taskId}#${gate.label}`,
        `cleo review verdict ${pr.number} --task ${taskId} --ac ${gate.ac} --met --commit ${gate.commit} ` +
          `--files ${shellQuote(gate.files.join(','))} --reason '<why the newer test covers ${gate.ac}>' --packet '<packetSha256>'`,
      ]),
    ),
  };
  const recorded = await worktreeScope.run(gateScope, () =>
    deps.record(storeRoot, taskId, pr.number, [...union], dryRun),
  );
  if (!recorded.ok) {
    // A merge whose own CI run was cancelled, skipped or unfinished, with no
    // later run standing in yet (ci-evidence's T12742 rule, unchanged), waits.
    const ciPr = { ...pr, mergeCommitSha: landing.mergeCommitSha };
    const wait = await mergeCiWait(storeRoot, root, ciPr, taskId, deps, dryRun, recorded.reason);
    if (wait?.final)
      return { ...base, action: 'refused', reason: `${wait.reason}: ${recorded.reason}` };
    if (wait !== null)
      return { ...base, action: 'waiting', reason: wait.reason, reran: wait.reran, ciWait: true };
    return { ...base, action: 'waiting', reason: `${recorded.reason}${ciProblems}` };
  }
  const jointNote = joint ? `CI from joint PR #${joint.number}, which landed its exact head` : null;
  if (dryRun) {
    const note = [jointNote, advisoryTypedNote(task)].filter((r) => r !== null).join('; ');
    return { ...base, action: 'closed', ...(note ? { reason: note } : {}) };
  }
  const completed = await worktreeScope.run(gateScope, () =>
    deps.complete(storeRoot, taskId, pr.number),
  );
  if (!completed.ok) {
    // A concurrent sweep (or agent) may have completed it first.
    const now = await accessor.loadSingleTask(taskId);
    if (now?.status === 'done')
      return { ...base, action: 'already', reason: `${taskId} was completed meanwhile.` };
    return { ...base, action: 'waiting', reason: completed.reason };
  }
  await appendMergeAudit(storeRoot, MERGE_CLOSE_AUDIT_ACTION, taskId, {
    ...audit,
    ...(typedGateCiProven.size > 0 ? { typedGateCi: Object.fromEntries(typedGateCiProven) } : {}),
  });
  const closedTask = await accessor.loadSingleTask(taskId);
  const reason = [jointNote, flakeStandInReason(closedTask), advisoryTypedNote(closedTask)]
    .filter((r): r is string => r !== null)
    .join('; ');
  return { ...base, action: 'closed', ...(reason ? { reason } : {}) };
}

/**
 * The advisory typed gates a closed task left without a pass (T14484): they
 * never block the sweep, and the closed outcome still reports them.
 *
 * @param task - The task as stored after completion.
 * @returns The note, or null when every advisory gate passed (or there is none).
 * @task T14484
 */
export function advisoryTypedNote(
  task: Pick<Task, 'acceptance' | 'verification'> | null,
): string | null {
  const results = task?.verification?.gateResults ?? [];
  const open = (task?.acceptance ?? []).flatMap((item, index) =>
    typeof item !== 'string' &&
    item.advisory &&
    !results.some((r) => r.index === index && r.result === 'pass')
      ? [item.req ?? `AC${index + 1}`]
      : [],
  );
  return open.length > 0
    ? `advisory typed gate${open.length === 1 ? '' : 's'} ${open.join(', ')} had no current pass and did not block`
    : null;
}

/**
 * How a later run stood in for a merge commit whose failing tests a later PR
 * proved flaky and fixed (T14696), from the task's recorded `ci:` atoms; null
 * when no atom leaned on such a proof.
 *
 * @param task - The task as stored after the sweep recorded its gates.
 * @returns The `closed` outcome's reason, naming each proving PR, or null.
 * @task T14696
 */
export function flakeStandInReason(
  task: { verification?: Task['verification'] } | null,
): string | null {
  for (const gate of Object.values(task?.verification?.evidence ?? {})) {
    for (const atom of gate?.atoms ?? []) {
      if (atom.kind !== 'ci' || !atom.flakeFixedFailures?.length) continue;
      const tests = atom.flakeFixedFailures
        .map(
          (f) =>
            `${f.file} > ${f.test} (proved flaky and fixed by PR #${f.proofPr}, ${f.proofTask})`,
        )
        .join('; ');
      return (
        `merge commit ${atom.mergeCommitSha.slice(0, 12)} failed only on tests a later PR fixed: ${tests}; ` +
        `later green run ${atom.descendantSha?.slice(0, 12) ?? '?'} passed them and stood in`
      );
    }
  }
  return null;
}

/**
 * Post each refused or waiting task on its PR once per kind (an audit row
 * remembers it): a gap wait is re-judged every sweep but commented once. The
 * caller leaves out waits on the merge's own CI, which resolve themselves.
 */
async function reportRefusals(
  storeRoot: string,
  root: string,
  pr: MergedPrRecord,
  outcomes: MergeTaskOutcome[],
  deps: MergeCloseDeps,
): Promise<void> {
  for (const outcome of outcomes) {
    if ((outcome.action !== 'refused' && outcome.action !== 'waiting') || !outcome.reason) continue;
    const { reported } = await priorBindings(
      storeRoot,
      outcome.taskId,
      pr.number,
      pr.mergeCommitSha,
    ).catch(() => ({ reported: new Set<string>() }));
    if (reported.has(outcome.action)) continue;
    const body =
      outcome.action === 'refused'
        ? `CLEO merge-close: ${outcome.taskId} was not closed by this PR: ${outcome.reason}`
        : `CLEO merge-close: ${outcome.taskId} is waiting to close from this PR (re-checked every sweep): ${outcome.reason}`;
    if (!(await deps.comment(root, pr.number, body))) continue;
    await appendMergeAudit(storeRoot, MERGE_CLOSE_REFUSED_ACTION, outcome.taskId, {
      prNumber: pr.number,
      mergeSha: pr.mergeCommitSha,
      reason: outcome.reason,
      outcome: outcome.action,
    }).catch(() => undefined);
  }
}

/**
 * Apply each merged PR's lines, in `queue` order, into `result`; returns the
 * per-PR hook results. The queue stops giving PRs at the sweep's deadline. A
 * PR with many tasks may stop between two of them there (T16543): the rest go
 * to `unreached` as the lines it did judge; every other line is judged next time
 * (`waiting[pr].judged`).
 */
async function applyMergedPrs(
  storeRoot: string,
  root: string,
  queue: AsyncIterable<MergedPrRecord>,
  required: readonly string[],
  deps: MergeCloseDeps,
  dryRun: boolean,
  result: MergeSweepResult,
  deadline: number,
  clock: () => number,
  waiting: Readonly<Record<string, WaitingEntry>>,
  unreached: Map<number, string[]> | null,
): Promise<MergeSweepHooks> {
  const hooks: MergeSweepHooks = {};
  const silent = new Set<MergeTaskOutcome>();
  // A preview reports only the named tasks' lifecycle. Read other checkouts'
  // dependency links once for the sweep. No snapshot crosses into a write.
  let mergePreview: WorktreeDependentsScan | undefined;
  let attributed = 0;
  for await (const pr of queue) {
    if (dryRun && deps.cleanupMerged && pr.mergedAt !== '')
      mergePreview ??= (await import('@cleocode/worktree')).createWorktreeDependentsScan();
    let { receipt, checksStatus } = await judgeMergedPrDetailed(pr, required);
    // D11295 (T15241): when a merged PR's head rollup failed ONLY because
    // required heavy checks were absent (never failed, cancelled, or pending),
    // consult the pinned scope gate; only an explicit verified `not-applicable`
    // manifest clears the missing-check refusal for docs-only PRs (including
    // historical `workflow_dispatch` backfills).
    if (
      pr.mergedAt !== '' &&
      !receipt.ciGreen &&
      checksStatus === 'missing' &&
      !headCiUnfinished(pr) &&
      deps.verifyScopeNotApplicable
    ) {
      const scope = await deps
        .verifyScopeNotApplicable(storeRoot, root, pr, dryRun)
        .catch(() => null);
      if (
        scope !== null &&
        scope.classification === 'docs-only' &&
        scope.gateVerdicts.testsPassed === 'not-applicable' &&
        scope.gateVerdicts.qaPassed === 'not-applicable'
      ) {
        const { ciReason: _dropCiReason, closesNothing: _dropCloses, ...rest } = receipt;
        const nextClosesNothing =
          rest.errors.length > 0
            ? `its Closes:/Refs: lines are malformed: ${rest.errors.join(' ')}`
            : rest.directives.length === 0
              ? 'its body names no task (add "Closes: T#### AC1,AC2" or "Refs: T#### AC1").'
              : undefined;
        receipt = {
          ...rest,
          ciGreen: true,
          ...(nextClosesNothing !== undefined ? { closesNothing: nextClosesNothing } : {}),
        };
      }
    }
    const entry: MergePrOutcome = {
      prNumber: pr.number,
      mergeSha: pr.mergeCommitSha,
      outcomes: [],
    };
    if (pr.mergedAt === '' && !dryRun) {
      entry.closesNothing = `PR #${pr.number} has not merged; check it with --dry-run.`;
      result.prs.push(entry);
      continue;
    }
    // T14252 (SHADOW, D11224): every merged PR's attribution receipt, keyed by
    // (PR, merge sha), whether or not it names a task; listed beside the
    // outcome, never read by it. At most MERGE_ATTRIBUTION_PER_SWEEP lookups,
    // inside the deadline: a cold store's first sweep leaves the rest to the next.
    if (
      deps.attribute &&
      pr.mergedAt !== '' &&
      attributed < MERGE_ATTRIBUTION_PER_SWEEP &&
      clock() <= deadline
    ) {
      attributed++;
      const attribution = await deps
        .attribute(storeRoot, root, pr, receipt.directives[0]?.taskId ?? null, required, dryRun)
        .catch(() => null);
      if (attribution !== null) {
        const { verdict, claim, reason } = attribution;
        entry.attribution = { verdict, claim, reason };
      }
    }
    if (receipt.directives.length === 0 || receipt.errors.length > 0) {
      // The CI job comments these; a PR naming no task is not this store's.
      if (receipt.closesNothing) entry.closesNothing = receipt.closesNothing;
      // T14774: with the store at hand, name the exact lines to write instead.
      if (receipt.errors.length > 0) {
        const rewrite = await rewriteMergeDirectives(storeRoot, pr.body).catch(() => []);
        if (rewrite.length > 0)
          entry.closesNothing = `${entry.closesNothing ?? 'its Closes:/Refs: lines are malformed.'} Exact rewrite: ${rewrite.join(' | ')}`;
      }
      result.prs.push(entry);
      continue;
    }
    let foundJointCi: Promise<JointCi | null> | undefined;
    const findJointCi = (): Promise<JointCi | null> => {
      foundJointCi ??= jointCi(root, pr, required, deps);
      return foundJointCi;
    };
    // A line added or changed since is not a judged one, so it is judged now (T16533).
    const judged = (unreached && waiting[String(pr.number)]?.judged) || [];
    const directives = receipt.directives.filter((d) => !judged.includes(lineKey(d)));
    for (const [i, directive] of directives.entries()) {
      if (unreached && i > 0 && clock() > deadline) {
        unreached.set(pr.number, [...judged, ...directives.slice(0, i).map(lineKey)]);
        break;
      }
      const applied = applyDirective(
        storeRoot,
        root,
        pr,
        receipt,
        directive,
        deps,
        dryRun,
        findJointCi,
      );
      const { reran, ciWait, ...outcome } = await applied.catch(
        (err: Error): MergeTaskOutcome & { reran?: boolean; ciWait?: boolean } => {
          if (err instanceof GithubLimitError) throw err;
          return {
            taskId: directive.taskId,
            acs: directive.acs,
            // A throw (SQLITE_BUSY, …) is transient: re-judge next sweep.
            action: 'waiting' as const,
            reason: err.message,
          };
        },
      );
      entry.outcomes.push(outcome);
      if (ciWait === true) silent.add(outcome);
      if (reran === true) result.reran++;
      if (outcome.action === 'waiting') result.waiting++;
      if (outcome.action === 'closed') result.closed.push(outcome.taskId);
      if (outcome.action === 'bound') result.bound.push(outcome.taskId);
      if (outcome.action === 'refused')
        result.refused.push({
          taskId: outcome.taskId,
          prNumber: pr.number,
          reason: outcome.reason ?? 'refused',
        });
    }
    // A wait on the merge's own CI resolves itself: no comment (lead rule).
    const loud = entry.outcomes.filter((o) => !silent.has(o));
    if (!dryRun) await reportRefusals(storeRoot, root, pr, loud, deps);
    // T14111: flag stale docs once, on the run that applied this PR.
    const applied = entry.outcomes.filter((o) => o.action === 'closed' || o.action === 'bound');
    if (!dryRun && deps.docsRot && pr.mergeCommitSha && applied.length > 0) {
      const taskIds = applied.map((o) => o.taskId);
      const flagged = await deps
        .docsRot(storeRoot, { prNumber: pr.number, mergeSha: pr.mergeCommitSha, taskIds })
        .catch(() => []);
      hooks.docsRot = [...(hooks.docsRot ?? []), ...flagged];
    }
    // T14142/T14803/T14805/T15063: retire what each task this PR finished left
    // behind, once per (PR, task), with a stored receipt. A `Refs:` (bound) task is
    // still in progress: its worker, sessions, worktree and branch stay.
    for (const receipt of await retireMergedTasks(
      storeRoot,
      pr,
      entry.outcomes,
      deps,
      dryRun,
      mergePreview,
    )) {
      hooks.lifecycle = [...(hooks.lifecycle ?? []), receipt.lifecycle];
      if (!dryRun && receipt.lifecycle.workersSignalled.length > 0)
        hooks.workersEnded = [...(hooks.workersEnded ?? []), ...receipt.lifecycle.workersSignalled];
      if (!dryRun && receipt.cleanup !== null)
        hooks.cleanup = [...(hooks.cleanup ?? []), receipt.cleanup];
    }
    result.prs.push(entry);
  }
  return hooks;
}

/**
 * Retire what a merged PR's finished tasks left behind (T15063, AC1-AC3): for
 * each task it closed, or found already done or cancelled with no receipt yet
 * for this PR, stop the task's own worker (every ownership check of
 * `endTaskWorker`), end its worker sessions, then dispose its worktree through
 * `cleanupMergedWork` (the `disposeWorktree` engine, archive first, gate 41).
 * Order matters: a session end releases the lease that records the worker's
 * process group, and a live worker keeps its worktree in use.
 *
 * Each step runs per task and fails alone. Unless `dryRun`, a task whose every
 * step completed gets one `merge_lifecycle` audit row, so a rerun of the PR never
 * repeats it; a failed step or a kept worktree stores none, and is retried the
 * next time a sweep reads the PR (`cleo done --from-merge <pr>` reads it on demand). A dry run
 * plans the same steps, signalling, ending and removing nothing. An unmerged PR
 * (a pre-merge dry run) retires nothing.
 */
async function retireMergedTasks(
  storeRoot: string,
  pr: MergedPrRecord,
  outcomes: readonly MergeTaskOutcome[],
  deps: MergeCloseDeps,
  dryRun: boolean,
  mergePreview?: WorktreeDependentsScan,
): Promise<Array<{ lifecycle: MergeLifecycleReceipt; cleanup: MergedCleanupResult | null }>> {
  if (pr.mergedAt === '') return [];
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(storeRoot);
  const taskIds: string[] = [];
  for (const o of outcomes) {
    if (taskIds.includes(o.taskId)) continue;
    if (o.action === 'closed') {
      taskIds.push(o.taskId);
      continue;
    }
    if (o.action !== 'already') continue;
    // Finished another way (a `Refs:` task completed by hand, a rerun): retire it once.
    const task = await accessor.loadSingleTask(o.taskId).catch(() => null);
    if (task?.status !== 'done' && task?.status !== 'cancelled') continue;
    const rows: TaskAuditLogRow[] = await accessor
      .queryAuditLog({ taskIds: [o.taskId], actions: [MERGE_LIFECYCLE_AUDIT_ACTION] })
      .catch(() => []);
    const retired = rows.some(
      (row) =>
        (JSON.parse(row.detailsJson ?? '{}') as { prNumber?: number }).prNumber === pr.number,
    );
    if (!retired) taskIds.push(o.taskId);
  }
  const cleanupOn = deps.cleanupMerged !== undefined && deps.canCleanup?.() === true;
  const receipts: Array<{ lifecycle: MergeLifecycleReceipt; cleanup: MergedCleanupResult | null }> =
    [];
  for (const taskId of taskIds) {
    // T15063: a step that fails or keeps the worktree leaves the task unreceipted, so the
    // next sweep that reads this PR (or `cleo done --from-merge`) retries it.
    const pending: string[] = [];
    const failed = (step: string) => (err: Error) => {
      pending.push(`${step}: ${err.message}`);
    };
    let workersSignalled: number[] = [];
    if (deps.endTaskWorkers)
      await deps
        .endTaskWorkers(storeRoot, [taskId], dryRun)
        .then((signalled) => {
          workersSignalled = signalled;
        })
        .catch(failed('worker stop'));
    // T16366: a worker that may still run keeps its session, lease and worktree.
    const workerStays = pending.length > 0;
    let sessionsEnded: string[] = [];
    if (deps.endTaskSessions && !workerStays)
      await deps
        .endTaskSessions(storeRoot, [taskId], dryRun)
        .then((ended) => {
          sessionsEnded = ended;
        })
        .catch(failed('session end'));
    let cleanup: MergedCleanupResult | null = null;
    let cleanupSkipped: string | undefined;
    if (workerStays) {
      cleanupSkipped = "the task's worker may still run";
    } else if (cleanupOn && deps.cleanupMerged) {
      cleanup = await deps
        .cleanupMerged(storeRoot, [taskId], dryRun, mergePreview)
        .catch((err: Error) => {
          cleanupSkipped = `cleanup failed: ${err.message}`;
          pending.push(cleanupSkipped);
          return null;
        });
      if (cleanup?.skippedReason) {
        cleanupSkipped = cleanup.skippedReason;
        pending.push(`cleanup: ${cleanup.skippedReason}`);
      }
    } else {
      cleanupSkipped =
        'merge-sweep cleanup is off (CLEO_MERGE_SWEEP_CLEANUP=0, or CI). That covers the merge sweep only; worktree.holdRemoval stops every automatic worktree removal';
    }
    const item = cleanup?.worktrees.find((w) => w.taskId === taskId);
    if (item && !item.removed) pending.push(`worktree kept: ${item.reason}`);
    const lifecycle: MergeLifecycleReceipt = {
      prNumber: pr.number,
      taskId,
      dryRun,
      workersSignalled,
      sessionsEnded,
      ...(item
        ? { worktree: { path: item.target, removed: item.removed, reason: item.reason } }
        : {}),
      ...(cleanupSkipped !== undefined ? { cleanupSkipped } : {}),
      ...(pending.length > 0 ? { pending } : {}),
    };
    if (!dryRun && pending.length === 0)
      await appendMergeAudit(storeRoot, MERGE_LIFECYCLE_AUDIT_ACTION, taskId, {
        ...lifecycle,
        mergeSha: pr.mergeCommitSha,
      }).catch(() => undefined);
    receipts.push({ lifecycle, cleanup });
  }
  return receipts;
}

/**
 * The criterion aliases a task owns (child-task criteria excluded), or null
 * when the task is not in this store.
 */
async function taskCriteria(storeRoot: string, taskId: string): Promise<string[] | null> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(storeRoot);
  if ((await accessor.loadSingleTask(taskId)) === null) return null;
  return (await accessor.getAcRows(taskId))
    .filter((row) => row.kind !== 'child_task')
    .map((row) => `AC${row.ordinal}`);
}

/**
 * Why a `Closes:` line cannot close `taskId` (T14995): it is an epic (an epic
 * closes when its children do) or it is already done, cancelled or archived.
 * Null when it can, or when the store does not hold it.
 */
async function closesTargetProblem(storeRoot: string, taskId: string): Promise<string | null> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const { CLOSED_TASK_STATUSES } = await import('../doctor/branch-bindings.js');
  const task = await (await getTaskAccessor(storeRoot)).loadSingleTask(taskId);
  if (task === null) return null;
  if (task.type === 'epic') return `${taskId} is an epic: use Refs:, or Closes: its child task`;
  if (CLOSED_TASK_STATUSES.has(task.status))
    return `${taskId} is already ${task.status}: Closes: the open task this PR delivers`;
  return null;
}

/** The mapping error for task ids this store does not hold (T14711). */
function unmappedReason(taskIds: string): string {
  return `mapping error: ${taskIds} is not a task in this store; the PR may belong to another CLEO project.`;
}

/**
 * Why the checkout `gh` runs in at `root` is not this store's project
 * (T14711), or null when it is not proven another's: the same directory,
 * the same tracked id, or a checkout with no tracked id (a declared
 * `evidence.gitRoot` or a parent-of-checkout store, gh#1462, whose child has
 * no `.cleo/` of its own). The tracked `.cleo/project.json` (legacy
 * `.cleo/project-id`) names a checkout's CLEO project, so a checkout naming
 * another id holds another store's PRs: judging them here would post a
 * failing `cleo/merge-close` status, or a refusal comment, on every one.
 *
 * @param storeRoot - CLEO store root.
 * @param root - The checkout `gh` runs in.
 * @returns The refusal reason, or null when the sweep may run.
 * @example
 * ```ts
 * const why = storeRepoMismatch('/repo', '/repo/child');
 * if (why !== null) console.warn(why); // nothing is posted
 * ```
 * @task T14711
 */
export function storeRepoMismatch(storeRoot: string, root: string): string | null {
  if (root === storeRoot) return null;
  const store = readPortableProjectId(storeRoot);
  const repo = readPortableProjectId(root);
  if (store.status !== 'valid' || repo.status !== 'valid') return null;
  if (store.projectId === repo.projectId) return null;
  return (
    `refused: the repository at ${root} is CLEO project ${repo.projectId}, ` +
    `not this store's project ${store.projectId}; run the sweep from that project's own store.`
  );
}

/**
 * Why the repository `gh` targets is not the store's own (T14711), or null
 * when both resolve to the same `owner/repo`. An unresolved side refuses.
 *
 * @param targets - What {@link MergeCloseDeps.repoTargets} resolved.
 * @returns The refusal reason, or null when the sweep may run.
 * @example
 * ```ts
 * repoTargetMismatch({ gh: 'a/b', store: 'a/b' }); // null
 * ```
 * @task T14711
 */
export function repoTargetMismatch(targets: {
  gh: string | null;
  store: string | null;
}): string | null {
  if (targets.gh === null)
    return 'refused: could not resolve the repository gh targets (gh repo view); nothing was posted.';
  if (targets.store === null)
    return "refused: could not resolve the store's own git remote (origin); nothing was posted.";
  if (targets.gh === targets.store) return null;
  return (
    `refused: gh targets ${targets.gh}, not this store's repository ${targets.store}; ` +
    'nothing was posted (check `gh repo set-default`).'
  );
}

/**
 * The environment every merge-sweep `gh` call runs with (T14711): the
 * discovery environment without `GH_REPO` or `GH_HOST`, so `gh` targets the
 * repository of the checkout it runs in, never one an ambient variable names.
 *
 * @param env - The process environment.
 * @returns A copy with the ambient repository variables removed.
 * @example
 * ```ts
 * ghEnv({ GH_REPO: 'other/repo', PATH: '/bin' }); // { PATH: '/bin' }
 * ```
 * @task T14711
 */
export function ghEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = discoveryEnv(env);
  delete copy['GH_REPO'];
  delete copy['GH_HOST'];
  return copy;
}

/**
 * The named reviewers (T14806) of an open PR with no met verdict on its head:
 * stored names plus body names not withdrawn, matched by agent id the same
 * way the merge train matches them. `waiting` lists a named reviewer with no
 * verdict yet (a pending status, T15041); `problems` holds the PR red.
 */
async function namedReviewerProblems(
  storeRoot: string,
  deps: MergeCloseDeps,
  prNumber: number,
  body: string,
  taskIds: readonly string[],
  headSha: string,
  dryRun = false,
): Promise<{ problems: string[]; waiting: string[] }> {
  const { parseNamedReviewers, unparseableReviewerLines } = await import('./merge-train.js');
  const { resolveNamedReviewers, reviewerKey, reviewerStateFor } = await import(
    './review-request.js'
  );
  // A line that looks like a Reviewer line but does not parse holds the PR (T14806 review).
  const problems = unparseableReviewerLines(body).map(
    (l) => `unparseable reviewer line ${JSON.stringify(l.slice(0, 50))}`,
  );
  const waiting: string[] = [];
  if (taskIds.length === 0) return { problems, waiting };
  try {
    // Never go green on a read error: a failed read holds the PR and the next sweep retries.
    const state = await (deps.reviewerState ?? reviewerStateFor)(storeRoot, taskIds, prNumber);
    const { named } = resolveNamedReviewers(
      parseNamedReviewers(body),
      state.named,
      state.withdrawn,
    );
    if (named.length === 0) return { problems, waiting };
    const authors = new Set(
      (deps.authorAgents ? await deps.authorAgents(storeRoot, prNumber, taskIds) : []).map(
        reviewerKey,
      ),
    );
    const have = new Set<string>();
    for (const taskId of taskIds) {
      const verdicts = deps.reviewVerdicts
        ? await deps.reviewVerdicts(storeRoot, taskId, prNumber, headSha, { record: !dryRun })
        : [];
      for (const v of verdicts)
        if (v.headSha === headSha && v.verdict === 'met' && v.shadow !== true && v.reviewer.agentId)
          have.add(reviewerKey(v.reviewer.agentId));
    }
    for (const who of named) {
      if (authors.has(reviewerKey(who)))
        problems.push(`named reviewer ${who} is an author of this change`);
      else if (!have.has(reviewerKey(who))) waiting.push(`waiting for named reviewer ${who}`);
    }
  } catch (err) {
    problems.push(
      `named reviewers could not be read (${err instanceof Error ? err.message : String(err)}); held, retried next sweep`,
    );
  }
  return { problems, waiting };
}

/**
 * The pre-merge check (T14122): for each open PR carrying Closes:/Refs:
 * lines, judge every named criterion against the store (a known task and
 * criterion, an independent `met` verdict on the PR's current head, and for
 * Closes: every criterion bound) and set the `cleo/merge-close` status on that
 * head, so a missing, unmet or stale verdict shows before merge. A status is
 * posted when it changed since the last sweep, or when the status GitHub holds
 * differs from it (another store overwrote it, T14722).
 */
async function checkOpenPrs(
  storeRoot: string,
  root: string,
  deps: MergeCloseDeps,
  dryRun: boolean,
  posted: Record<string, string>,
  only?: ReadonlySet<number>,
  refresh: { force?: boolean; skip?: (prNumber: number, reason: string) => void } = {},
): Promise<NonNullable<MergeSweepResult['openChecks']>> {
  // T14878: a targeted refresh says why it skipped a PR, never silently.
  const skip = (prNumber: number, reason: string): void => {
    if (only?.has(prNumber)) refresh.skip?.(prNumber, reason);
  };
  const open = await deps.listOpenPrs(root);
  if (open === null) {
    for (const n of only ?? []) skip(n, 'gh could not list open PRs');
    return [];
  }
  for (const n of only ?? [])
    if (!open.some((pr) => pr.number === n)) skip(n, "not in gh's list of open PRs");
  const nowMs = deps.now ?? Date.now;
  const { judgeReviewVerdicts } = await import('./review-verdict.js');
  const checks: NonNullable<MergeSweepResult['openChecks']> = [];
  for (const pr of open) {
    // T14817: a verdict refreshes only its own PR.
    if (only !== undefined && !only.has(pr.number)) continue;
    const { directives, errors } = parseMergeDirectives(pr.body);
    if (directives.length === 0 && errors.length === 0) {
      skip(pr.number, 'the PR body has no Closes:/Refs: lines');
      continue;
    }
    if (!pr.headRefOid) {
      skip(pr.number, 'gh returned no head sha for the PR');
      continue;
    }
    // T14774: fail before merge with the exact rewrite first (the status keeps 140 chars).
    const rewrite =
      errors.length > 0 ? await rewriteMergeDirectives(storeRoot, pr.body).catch(() => []) : [];
    const problems = [...(rewrite.length > 0 ? [`write: ${rewrite.join(' | ')}`] : []), ...errors];
    const waiting: string[] = [];
    // T14711: a task this store does not know is a mapping error, never a
    // failing verdict: the PR may belong to another CLEO project's store.
    const unmapped: string[] = [];
    for (const d of directives) {
      const own = await taskCriteria(storeRoot, d.taskId);
      if (own === null) {
        unmapped.push(d.taskId);
        continue;
      }
      const unknown = d.acs.filter((ac) => !own.includes(ac));
      if (unknown.length > 0) problems.push(`${d.taskId} has no ${unknown.join(', ')}`);
      const verdicts = deps.reviewVerdicts
        ? await deps.reviewVerdicts(storeRoot, d.taskId, pr.number, pr.headRefOid ?? undefined, {
            record: !dryRun,
          })
        : [];
      const texts = await currentTexts(storeRoot, d.taskId);
      // T15041: a criterion still waiting for a verdict on this head is pending, never failure.
      for (const gap of judgeReviewVerdicts(verdicts, d.acs, pr.headRefOid, texts).gaps)
        (AWAITING_REVIEW.has(gap.kind) ? waiting : problems).push(`${d.taskId} ${gap.reason}`);
      if (d.kind === 'closes') {
        // T14995 AC6: a Closes: line on an epic or an already-closed task is refused before merge.
        const target = await closesTargetProblem(storeRoot, d.taskId);
        if (target !== null) problems.push(target);
        const prior = await priorBindings(storeRoot, d.taskId, pr.number, null);
        const union = new Set([...prior.acs, ...d.acs]);
        const missing = own.filter((ac) => !union.has(ac));
        if (missing.length > 0) problems.push(`${d.taskId} ${missing.join(', ')} unbound`);
      }
    }
    // T14806 AC2: a PR that names a reviewer waits for that reviewer's met verdict on this head.
    const own = directives.map((d) => d.taskId).filter((id) => !unmapped.includes(id));
    const reviewers = await namedReviewerProblems(
      storeRoot,
      deps,
      pr.number,
      pr.body,
      own,
      pr.headRefOid,
      dryRun,
    );
    problems.push(...reviewers.problems);
    waiting.push(...reviewers.waiting);
    const held = directives.length - unmapped.length;
    const note = unmapped.length > 0 ? unmappedReason(unmapped.join(', ')) : '';
    const mapped = unmapped.length > 0 ? { unmapped } : {};
    if (held === 0 && unmapped.length > 0) {
      // No named task is this store's: no verdict. A status this store posted
      // on the PR before the body changed is superseded, never left green.
      const description = note.slice(0, 140);
      checks.push({
        prNumber: pr.number,
        headSha: pr.headRefOid,
        state: 'unmapped',
        description,
        ...mapped,
      });
      const prior = posted[String(pr.number)];
      if (dryRun || prior === undefined) continue;
      if (await deps.setStatus(root, pr.headRefOid, 'pending', withJudgedAt(description, nowMs())))
        delete posted[String(pr.number)];
      else skip(pr.number, 'gh could not post the cleo/merge-close status');
      continue;
    }
    // T15041: failure only for a refused or unmet criterion; no verdict yet is pending.
    const state =
      problems.length > 0
        ? ('failure' as const)
        : waiting.length > 0
          ? ('pending' as const)
          : ('success' as const);
    const description = [
      state === 'success'
        ? `${held} task(s): every criterion independently verified`
        : [...problems, ...waiting].join('; '),
      ...(note ? [note] : []),
    ]
      .join('; ')
      .slice(0, 140);
    checks.push({ prNumber: pr.number, headSha: pr.headRefOid, state, description, ...mapped });
    const key = `${pr.headRefOid}:${state}:${description}`;
    if (dryRun) continue;
    // T14817 AC5: the posted description says when it was judged; the time never decides
    // whether the status changed (a re-judged, unchanged status is not posted again).
    const judged = withJudgedAt(description, nowMs());
    // T14878: a forced refresh (`cleo merge-close --pr N`) posts whatever the cache says.
    if (refresh.force !== true && posted[String(pr.number)] === key) {
      // The cache says posted; trust it only while GitHub still shows it (T14722).
      const remote = pr.mergeCloseStatus;
      if (
        remote?.state === state &&
        withoutJudgedAt(remote.description) === withoutJudgedAt(judged)
      )
        continue;
    }
    if (await deps.setStatus(root, pr.headRefOid, state, judged)) posted[String(pr.number)] = key;
    else skip(pr.number, 'gh could not post the cleo/merge-close status');
  }
  return checks;
}

/**
 * Run `fn` under a bound session (T14101): the caller's when there is one,
 * else a short `merge-sweep` session this sweep starts and ends, so writes
 * from the daemon pass session enforcement.
 */
async function withSweepSession<T>(storeRoot: string, fn: () => Promise<T>): Promise<T> {
  const { getActiveSessionInfo } = await import('../sessions/session-enforcement.js');
  if ((await getActiveSessionInfo(storeRoot).catch(() => null)) !== null) return fn();
  const sessions = await import('../sessions/index.js');
  const { bindTerminalToSession, createSession, resolveHarnessParent } = await import(
    '../store/session-store.js'
  );
  const { generateSessionId } = await import('../sessions/session-id.js');
  const { readProcessEntry } = await import('../sessions/terminal-identity.js');
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  // T16711: created, not started. A start binds the caller's conversation, and the sweep runs in
  // some agent's. It is bound to this process alone: a session nobody holds would block every
  // plain start, and after a kill the dead process proves that it is gone.
  const id = generateSessionId();
  const started = readProcessEntry(process.pid)?.startedAt ?? 'unknown';
  const session = await getTaskAccessor(storeRoot)
    .then((accessor) =>
      accessor.transaction(async () => {
        const { parentSessionId } = await resolveHarnessParent(id, storeRoot);
        const created = await createSession(
          {
            id,
            name: 'merge-sweep',
            status: 'active',
            scope: { type: 'global' },
            taskWork: { taskId: null, setAt: null },
            startedAt: new Date().toISOString(),
            parentSessionId,
          },
          storeRoot,
        );
        await bindTerminalToSession(id, storeRoot, [
          {
            key: `harness:cleo:${process.pid}@${started}|session:${id}`,
            source: 'process',
            kind: 'harness',
          },
        ]);
        return created;
      }),
    )
    .catch(() => null);
  // No session could start: run anyway; a write enforcement refuses is a refusal like any other.
  if (session === null) return fn();
  const prior = process.env['CLEO_SESSION_ID'];
  process.env['CLEO_SESSION_ID'] = session.id;
  try {
    return await fn();
  } finally {
    if (prior === undefined) delete process.env['CLEO_SESSION_ID'];
    else process.env['CLEO_SESSION_ID'] = prior;
    await sessions
      .endSession(storeRoot, { sessionId: session.id, note: 'merge sweep' })
      .catch(() => undefined);
  }
}

/**
 * Close the tasks merged PRs name (T14101): for each merged PR, judge its
 * receipt, then apply each `Closes:` / `Refs:` line to its task. Never throws
 * on `gh` or network trouble: it reports `swept: false` instead. Under
 * `dryRun` it records, completes and comments nothing, and leaves the throttle
 * alone.
 *
 * @param storeRoot - CLEO store root.
 * @param opts - Dry run, force, since, PR numbers.
 * @param deps - Outside access; defaults to `gh` and the done/complete path.
 * @returns What was closed, bound and refused.
 * @example
 * ```ts
 * const r = await sweepMergedClosures(root, { force: true, dryRun: true });
 * console.log(r.closed);
 * ```
 */
export async function sweepMergedClosures(
  storeRoot: string,
  opts: MergeSweepOptions = {},
  deps: MergeCloseDeps = defaultMergeCloseDeps,
): Promise<MergeSweepResult> {
  // T15505: sweep the store owner, never a worktree path that may be removed mid-sweep.
  const owner = mergeSweepStoreRoot(storeRoot);
  if (owner && !opts.dryRun) {
    const { assertSessionHolder } = await import('../sessions/role-guard.js');
    await assertSessionHolder(owner);
  }
  const result =
    owner === null
      ? {
          ...emptySweepResult(opts.dryRun === true),
          skippedReason: `no CLEO project at ${storeRoot} (a removed worktree?); nothing written`,
        }
      : // T16533: the evidence readers of one sweep ask GitHub the same questions for every task.
        await withQueryCache(() => sweepUnderLock(owner, opts, deps), { only: 'gh' });
  // T14878: a targeted refresh that did not happen says why, in the result and the refresh log.
  const targets = opts.prNumbers ?? [];
  if (result.skippedReason !== undefined && targets.length > 0)
    result.refreshSkips = targets.map((prNumber) => ({
      prNumber,
      reason: result.skippedReason ?? '',
    }));
  if (!result.dryRun && owner !== null) {
    const command = opts.forceStatus === true ? 'cleo merge-close' : 'cleo done --from-merge';
    for (const s of result.refreshSkips ?? [])
      logMergeCloseRefreshSkip(owner, { pr: s.prNumber, command, reason: s.reason });
  }
  return result;
}

/** A sweep result that swept nothing. */
function emptySweepResult(dryRun: boolean): MergeSweepResult {
  return {
    swept: false,
    dryRun,
    prs: [],
    closed: [],
    bound: [],
    refused: [],
    waiting: 0,
    reran: 0,
  };
}

/** {@link sweepMergedClosures} up to its refresh report: throttle, gh, lock, then the sweep. */
async function sweepUnderLock(
  storeRoot: string,
  opts: MergeSweepOptions,
  deps: MergeCloseDeps,
): Promise<MergeSweepResult> {
  const dryRun = opts.dryRun === true;
  const empty = emptySweepResult(dryRun);
  const targeted = (opts.prNumbers?.length ?? 0) > 0;
  if (!opts.force && !targeted && !claimMergeSweep(storeRoot))
    return { ...empty, skippedReason: 'throttled: the last sweep was under 5 minutes ago' };
  if (!(await deps.ghAvailable()))
    return { ...empty, skippedReason: 'gh is not available or not authenticated' };
  // One sweep at a time per store, for the whole sweep (a dry run writes nothing).
  let reclaimedLock: MergeSweepReclaimedLock | undefined;
  const takeLock = () =>
    acquireMergeSweepLock(storeRoot, deps.now, (info) => {
      reclaimedLock = info;
    });
  const pr = opts.prNumbers?.[0];
  const leaveSlot =
    opts.refreshToken !== undefined && pr !== undefined
      ? holdMergeRefresh(storeRoot, pr, opts.refreshToken)
      : () => undefined;
  let release = dryRun ? () => undefined : takeLock();
  // T14817: a verdict's refresh waits for the running sweep instead of being dropped.
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (
    let tries = Math.ceil((opts.waitForLockMs ?? 0) / MERGE_LOCK_POLL_MS);
    release === null && tries > 0;
    tries--
  ) {
    await sleep(MERGE_LOCK_POLL_MS);
    release = takeLock();
  }
  // T16493: before any verdict is read, so a later verdict starts a refresh of its own.
  leaveSlot();
  if (release === null) {
    const waited = opts.waitForLockMs
      ? `; gave up after ${Math.round(opts.waitForLockMs / 1000)} s`
      : '';
    return {
      ...empty,
      skippedReason: describeHeldSweepLock(storeRoot, deps.now ?? Date.now) + waited,
    };
  }
  try {
    const result = await runSweep(storeRoot, opts, deps, empty, targeted);
    return reclaimedLock !== undefined ? { ...result, reclaimedLock } : result;
  } catch (err) {
    // T16493: what was read stands as due (T16543), so the next sweep after the reset does it again.
    if (err instanceof GithubLimitError) return { ...empty, skippedReason: err.message };
    throw err;
  } finally {
    release();
  }
}

/** The refresh log under the project's `.cleo/logs/` (T14878). */
export const MERGE_CLOSE_REFRESH_LOG = 'merge-close-refresh.jsonl';

/**
 * Append one line `{at, pr, command, reason}` to the project's merge-close refresh log
 * (`.cleo/logs/merge-close-refresh.jsonl`) for a `cleo/merge-close` refresh that was skipped
 * or failed (T14878). Best-effort: never throws.
 *
 * @param storeRoot - CLEO store root.
 * @param entry - The PR, the command whose refresh was skipped, and why.
 * @param now - Clock override for tests.
 */
export function logMergeCloseRefreshSkip(
  storeRoot: string,
  entry: { pr: number; command: string; reason: string },
  now: () => number = Date.now,
): void {
  try {
    // T15505: never create a `.cleo/` under a removed worktree; log to the store owner.
    const owner = mergeSweepStoreRoot(storeRoot);
    if (owner === null) return;
    const dir = join(owner, '.cleo', 'logs');
    mkdirSync(dir, { recursive: true });
    const line = { at: new Date(now()).toISOString(), ...entry };
    appendFileSync(join(dir, MERGE_CLOSE_REFRESH_LOG), `${JSON.stringify(line)}\n`);
  } catch {
    // Best-effort: a log that cannot be written never fails the refresh it reports.
  }
}

/**
 * `cleo merge-close --pr N` (T14878): re-judge one PR in the foreground. An open PR gets its
 * `cleo/merge-close` status posted on its head even when the posted-status cache matches; a
 * merged PR is applied like `cleo done --from-merge N`. Nothing refreshed is a result with the
 * reason and a fix, never a silent success.
 *
 * @param storeRoot - CLEO store root.
 * @param prNumber - The PR.
 * @param opts - `dryRun`: judge, post nothing.
 * @param deps - Outside access; defaults to `gh`.
 * @returns The refreshed check or merged outcome, or why nothing was refreshed.
 */
export async function refreshMergeCloseStatus(
  storeRoot: string,
  prNumber: number,
  opts: { dryRun?: boolean } = {},
  deps: MergeCloseDeps = defaultMergeCloseDeps,
): Promise<MergeCloseRefreshResult> {
  const dryRun = opts.dryRun === true;
  const result = await sweepMergedClosures(
    storeRoot,
    { force: true, prNumbers: [prNumber], forceStatus: true, ...(dryRun ? { dryRun } : {}) },
    deps,
  );
  const fix = `Resolve the reason, then run: cleo merge-close --pr ${prNumber}`;
  const skipped = result.refreshSkips?.find((s) => s.prNumber === prNumber);
  if (skipped !== undefined) return { refreshed: false, prNumber, reason: skipped.reason, fix };
  const openCheck = result.openChecks?.find((c) => c.prNumber === prNumber);
  const merged = result.prs.find((p) => p.prNumber === prNumber);
  if (openCheck === undefined && merged === undefined) {
    const reason = 'the sweep judged nothing for this PR';
    if (!dryRun)
      logMergeCloseRefreshSkip(storeRoot, { pr: prNumber, command: 'cleo merge-close', reason });
    return { refreshed: false, prNumber, reason, fix };
  }
  return {
    refreshed: true,
    prNumber,
    dryRun,
    ...(openCheck !== undefined ? { openCheck } : {}),
    ...(merged !== undefined ? { merged } : {}),
    ...(result.reclaimedLock !== undefined ? { reclaimedLock: result.reclaimedLock } : {}),
  };
}

/** The prefix of a reason that waits only for independent reviewer verdicts. */
const NOT_VERIFIED = 'not independently verified:';

/** A waiting entry for a PR first seen waiting now (or carried with no history). */
function newWaitingEntry(at: string, pr?: MergedPrRecord): WaitingEntry {
  return {
    firstAt: at,
    nextAt: at,
    intervalMs: MERGE_WAITING_FIRST_BACKOFF_MS / 2,
    mergeSha: pr?.mergeCommitSha ?? null,
    headSha: pr?.headRefOid ?? null,
    lines: [],
    verdictOnly: false,
    reason: 'waiting',
    verdictKey: '',
  };
}

/** A Closes:/Refs: line as {@link WaitingEntry.judged} names it: an edited line is another one. */
function lineKey(d: MergeDirective): string {
  return `${d.kind} ${d.taskId} ${d.acs.join(',')}`;
}

/** Whether no sweep has finished judging the PR yet: all of it, or some of its tasks. */
function unjudged(entry: WaitingEntry): boolean {
  return entry.judged !== undefined || entry.lines.length === 0;
}

/** The waiting list as entries; the earlier plain-number form is due now. */
function normalizeWaiting(raw: SweepState['waiting'], at: string): Record<string, WaitingEntry> {
  if (raw === undefined) return {};
  if (Array.isArray(raw))
    return Object.fromEntries(raw.map((n) => [String(n), newWaitingEntry(at)]));
  return raw;
}

/**
 * Bring the waiting list up to date with a run for named PRs (T16543): a PR it closed leaves the
 * list, one that still waits keeps its place with the lines it waits on.
 */
function settleWaiting(storeRoot: string, result: MergeSweepResult): void {
  const state = readSweepState(storeRoot);
  if (state.waiting === undefined || Array.isArray(state.waiting)) return;
  const waiting = { ...state.waiting };
  let changed = false;
  for (const { prNumber, outcomes } of result.prs) {
    const entry = waiting[String(prNumber)];
    if (entry === undefined) continue;
    const waits = outcomes.filter((o) => o.action === 'waiting');
    if (waits.length === 0) delete waiting[String(prNumber)];
    else
      waiting[String(prNumber)] = {
        ...entry,
        lines: waits.map((o) => ({ taskId: o.taskId, acs: o.acs })),
        reason: waits[0]?.reason ?? entry.reason,
      };
    changed = true;
  }
  if (changed) writeSweepState(storeRoot, { ...state, waiting });
}

/** The entry with its backoff doubled (capped) and its next re-judgement scheduled. */
function backedOff(
  entry: WaitingEntry,
  now: number,
  verdictKey: string,
  reason: string,
): WaitingEntry {
  const intervalMs = Math.min(
    Math.max(entry.intervalMs * 2, MERGE_WAITING_FIRST_BACKOFF_MS),
    MERGE_WAITING_MAX_BACKOFF_MS,
  );
  return {
    ...entry,
    intervalMs,
    nextAt: new Date(now + intervalMs).toISOString(),
    verdictKey,
    reason,
  };
}

/** A fingerprint of the verdicts recorded on a PR's tasks (local reads only). */
async function verdictKeyFor(
  storeRoot: string,
  deps: MergeCloseDeps,
  prNumber: number,
  lines: ReadonlyArray<{ taskId: string }>,
): Promise<string> {
  if (!deps.reviewVerdicts) return '';
  const ids: string[] = [];
  for (const line of lines) {
    const verdicts = await deps.reviewVerdicts(storeRoot, line.taskId, prNumber).catch(() => []);
    ids.push(...verdicts.map((v) => v.id));
  }
  return ids.sort().join(',');
}

/**
 * Refuse each PR that waited past {@link MERGE_WAITING_MAX_AGE_MS} (T14101
 * review), with one final comment per task, and drop it from the list.
 */
async function ageOutWaiting(
  storeRoot: string,
  root: string,
  agedOut: ReadonlyArray<[number, WaitingEntry]>,
  deps: MergeCloseDeps,
  dryRun: boolean,
  result: MergeSweepResult,
): Promise<void> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(storeRoot);
  for (const [prNumber, entry] of agedOut) {
    const reason = entry.verdictOnly
      ? 'waited 14 days without a reviewer verdict'
      : `waited 14 days without closing: ${entry.reason}`;
    const outcomes: MergeTaskOutcome[] = [];
    for (const line of entry.lines) {
      // T14139: a task closed by another route meanwhile is not refused, nor commented.
      const status = (await accessor.loadSingleTask(line.taskId))?.status;
      const closed = status === 'done' || status === 'cancelled';
      outcomes.push(
        closed
          ? { ...line, action: 'already', reason: `${line.taskId} is already ${status}.` }
          : { ...line, action: 'refused', reason },
      );
    }
    for (const o of outcomes)
      if (o.action === 'refused') result.refused.push({ taskId: o.taskId, prNumber, reason });
    result.prs.push({ prNumber, mergeSha: entry.mergeSha, outcomes });
    if (dryRun) continue;
    const pr: MergedPrRecord = {
      number: prNumber,
      body: '',
      mergedAt: entry.firstAt,
      headRefOid: entry.headSha,
      mergeCommitSha: entry.mergeSha,
      statusCheckRollup: [],
    };
    await reportRefusals(storeRoot, root, pr, outcomes, deps);
  }
}

/** The sweep proper, under the lock ({@link sweepMergedClosures}). */
async function runSweep(
  storeRoot: string,
  opts: MergeSweepOptions,
  deps: MergeCloseDeps,
  empty: MergeSweepResult,
  targeted: boolean,
): Promise<MergeSweepResult> {
  const dryRun = empty.dryRun;
  const { resolveEvidenceExecutionRoot } = await import('./evidence.js');
  const root = resolveEvidenceExecutionRoot(storeRoot);
  // T14711: gh reads the PRs of the repository at `root`; when that checkout
  // is another CLEO project, judge nothing, post nothing.
  const mismatch =
    storeRepoMismatch(storeRoot, root) ??
    repoTargetMismatch(
      await deps.repoTargets(storeRoot, root).catch(unlessLimited({ gh: null, store: null })),
    );
  if (mismatch !== null) return { ...empty, skippedReason: mismatch };
  const state = readSweepState(storeRoot);
  const clock = deps.now ?? Date.now;
  const startedAt = new Date(clock()).toISOString();
  const deadline = clock() + MERGE_SWEEP_MAX_RUN_MS;
  const highWater = state.highWater;
  // Re-read an overlap behind the cursor: search can list a PR late.
  const since =
    opts.since ??
    (highWater === undefined
      ? new Date(clock() - MERGE_SWEEP_LOOKBACK_MS).toISOString()
      : new Date(Date.parse(highWater) - MERGE_SWEEP_OVERLAP_MS).toISOString());
  let prs: MergedPrRecord[];
  let backlog: Array<{ since: string; until: string }> = [];
  let newHighWater = highWater;
  const waitingIn = normalizeWaiting(state.waiting, startedAt);
  const waitingOut: Record<string, WaitingEntry> = {};
  const agedOut: Array<[number, WaitingEntry]> = [];
  let retries: Array<[string, WaitingEntry]> = [];
  const unreadSkips: NonNullable<MergeSweepResult['refreshSkips']> = [];
  if (targeted) {
    const viewed = await Promise.all((opts.prNumbers ?? []).map((n) => deps.viewPr(root, n)));
    prs = viewed.filter((pr): pr is MergedPrRecord => pr !== null);
    // T14878: a PR gh could not read is a skipped refresh, never a silent one.
    for (const n of opts.prNumbers ?? [])
      if (!prs.some((pr) => pr.number === n))
        unreadSkips.push({ prNumber: n, reason: 'gh could not read the PR' });
  } else {
    const listed = await listSweepWindows(deps, root, state, since, opts.since !== undefined);
    if (listed === null) return { ...empty, skippedReason: 'gh could not list merged PRs' };
    ({ prs, backlog } = listed);
    if (listed.newestRead !== undefined)
      newHighWater =
        highWater === undefined || listed.newestRead > highWater ? listed.newestRead : highWater;
    const known = new Set(prs.map((pr) => pr.number));
    retries = Object.entries(waitingIn)
      .filter(([key]) => !known.has(Number(key)))
      .sort(
        ([, a], [, b]) =>
          // T16543: a PR no sweep finished judging goes first, the newest merge before the rest.
          Number(unjudged(b)) - Number(unjudged(a)) ||
          (unjudged(a) ? Date.parse(b.firstAt) - Date.parse(a.firstAt) : 0) ||
          Date.parse(a.nextAt) - Date.parse(b.nextAt),
      );
    // T16543: what this sweep read is due before it applies anything, so a killed one loses nothing.
    if (!dryRun)
      writeSweepState(storeRoot, {
        ...state,
        ...(newHighWater !== undefined ? { highWater: newHighWater } : {}),
        backlog,
        waiting: {
          ...Object.fromEntries(prs.map((pr) => [pr.number, newWaitingEntry(startedAt, pr)])),
          ...waitingIn,
        },
      });
  }
  const required = await deps.requiredChecks(storeRoot);
  const result: MergeSweepResult = {
    ...empty,
    swept: true,
    ...(unreadSkips.length > 0 ? { refreshSkips: unreadSkips } : {}),
  };
  const oldest = backlog[0];
  if (oldest)
    result.truncated = {
      read: prs.length,
      unreadSince: oldest.since,
      unreadBefore: backlog[backlog.length - 1]?.until ?? oldest.until,
    };
  const statuses = { ...(state.statuses ?? {}) };
  const carried: number[] = [];
  const unreached = new Map<number, string[]>();
  // The PRs to judge: the listed ones, oldest merge first, then those a previous sweep left
  // waiting, on their backoff (sooner when their verdicts changed). A waiting PR is read from
  // GitHub only when its turn comes and its judgement still fits (T16533); an untouched one
  // keeps its place, so each gets its turn. One gh could not view stays listed.
  const queue = async function* (): AsyncGenerator<MergedPrRecord> {
    const begin = clock();
    // Retries that are due keep half of the time (T15915).
    const due = retries.some(([, entry]) => Date.parse(entry.nextAt) <= begin);
    const listedDeadline = due ? begin + (deadline - begin) / 2 : deadline;
    for (const pr of [...prs].sort((a, b) => a.mergedAt.localeCompare(b.mergedAt))) {
      if (clock() > listedDeadline) carried.push(pr.number);
      else yield pr;
    }
    let lastTook = 0;
    for (const [key, entry] of retries) {
      const n = Number(key);
      const turn = clock();
      if (turn - Date.parse(entry.firstAt) > MERGE_WAITING_MAX_AGE_MS) {
        agedOut.push([n, entry]);
        continue;
      }
      if (turn + lastTook >= deadline) {
        waitingOut[key] = entry;
        continue;
      }
      const verdictKey = await verdictKeyFor(storeRoot, deps, n, entry.lines);
      const changed = verdictKey !== entry.verdictKey;
      if (!changed && turn < Date.parse(entry.nextAt)) {
        waitingOut[key] = entry;
        continue;
      }
      // Waiting only on verdicts that did not change: still unverified, no gh call.
      if (entry.verdictOnly && !entry.judged && !changed) {
        waitingOut[key] = backedOff(entry, clock(), verdictKey, entry.reason);
        continue;
      }
      const pr = await deps.viewPr(root, n);
      if (pr === null) waitingOut[key] = backedOff(entry, clock(), verdictKey, entry.reason);
      else {
        prs.push(pr);
        yield pr;
      }
      lastTook = clock() - turn;
    }
  };
  // T14817: a one-PR refresh of an open PR also refreshes that PR's status (and only that PR's);
  // applying an open PR's lines stays a refusal ("has not merged").
  // T14878: `cleo merge-close --pr N --dry-run` judges the open PR and posts nothing.
  const refreshOpen =
    targeted && (!dryRun || opts.forceStatus === true)
      ? new Set(prs.filter((p) => p.mergedAt === '').map((p) => p.number))
      : null;
  const skip = (prNumber: number, reason: string): void => {
    result.refreshSkips = [...(result.refreshSkips ?? []), { prNumber, reason }];
  };
  const work = async (): Promise<MergeSweepHooks> => {
    const hooks = await applyMergedPrs(
      storeRoot,
      root,
      queue(),
      required,
      deps,
      dryRun,
      result,
      deadline,
      clock,
      waitingIn,
      targeted ? null : unreached,
    );
    if (refreshOpen !== null && refreshOpen.size > 0) {
      result.openChecks = await checkOpenPrs(storeRoot, root, deps, dryRun, statuses, refreshOpen, {
        force: opts.forceStatus === true,
        skip,
      });
      if (!dryRun) writeSweepState(storeRoot, { ...readSweepState(storeRoot), statuses });
    }
    if (!targeted) {
      result.openChecks = await checkOpenPrs(storeRoot, root, deps, dryRun, statuses);
      hooks.macosRegression = await syncMacosRegressionIssues(storeRoot, root, deps, dryRun);
      if (!dryRun && deps.reconcile) {
        hooks.reconcile = await deps.reconcile(storeRoot).catch((err: Error) => ({
          version: null,
          action: 'failed' as const,
          reason: err.message,
        }));
      }
    }
    return hooks;
  };
  // Writes need a bound session; a daemon sweep has none of its own.
  const hooks = dryRun ? await work() : await withSweepSession(storeRoot, work);
  if (Object.keys(hooks).length > 0) result.hooks = hooks;
  if (!dryRun && targeted) settleWaiting(storeRoot, result);
  if (!targeted) await ageOutWaiting(storeRoot, root, agedOut, deps, dryRun, result);
  if (!dryRun && !targeted) {
    const byNumber = new Map(prs.map((pr) => [pr.number, pr]));
    for (const entry of result.prs) {
      const waits = entry.outcomes.filter((o) => o.action === 'waiting');
      const pr = byNumber.get(entry.prNumber);
      const prior = waitingIn[String(entry.prNumber)];
      const judged = unreached.get(entry.prNumber);
      // The waits an earlier sweep found on the tasks it reached before its time ran out.
      const earlier = prior?.judged
        ? prior.lines.filter((line) => !waits.some((o) => o.taskId === line.taskId))
        : [];
      const lines = [...earlier, ...waits.map((o) => ({ taskId: o.taskId, acs: o.acs }))];
      if (pr === undefined || (lines.length === 0 && !judged)) continue;
      const verdictKey = await verdictKeyFor(storeRoot, deps, entry.prNumber, lines);
      const reason = waits[0]?.reason ?? (earlier.length > 0 ? prior?.reason : null) ?? 'waiting';
      const next: WaitingEntry = {
        firstAt: prior?.firstAt ?? startedAt,
        nextAt: startedAt,
        intervalMs: prior ? prior.intervalMs : MERGE_WAITING_FIRST_BACKOFF_MS / 2,
        mergeSha: pr.mergeCommitSha,
        headSha: pr.headRefOid,
        lines,
        verdictOnly:
          (earlier.length === 0 || prior?.verdictOnly === true) &&
          waits.every((o) => (o.reason ?? '').startsWith(NOT_VERIFIED)),
        reason,
        verdictKey,
      };
      waitingOut[String(entry.prNumber)] = judged
        ? { ...next, judged }
        : backedOff(next, clock(), verdictKey, reason);
    }
    // A PR a deadline left is re-judged at the next sweep, its age and place kept.
    for (const n of carried)
      waitingOut[String(n)] = waitingIn[String(n)] ?? newWaitingEntry(startedAt, byNumber.get(n));
    writeSweepState(storeRoot, {
      lastSweptAt: startedAt,
      ...(newHighWater !== undefined ? { highWater: newHighWater } : {}),
      ...(backlog.length > 0 ? { backlog } : {}),
      statuses,
      waiting: waitingOut,
    });
  }
  return result;
}

/**
 * Whether a directory is a CLEO project that takes merged CI as evidence
 * (T14101): a main git checkout (never a linked worktree, never a moved or
 * missing path) with `.cleo/project-context.json` setting
 * `evidence.ciSatisfies`. The daemon sweeps only these, never `$HOME`.
 *
 * @param root - Candidate project root.
 * @returns True when the merge sweep applies.
 */
export function mergeSweepApplies(root: string): boolean {
  try {
    // A main checkout only: a linked worktree's `.git` is a file (gitlink),
    // and a moved or missing path has none.
    if (!statSync(join(root, '.git')).isDirectory()) return false;
    const context = JSON.parse(
      readFileSync(join(root, '.cleo', 'project-context.json'), 'utf-8'),
    ) as { evidence?: { ciSatisfies?: unknown } };
    return context.evidence?.ciSatisfies === true;
  } catch {
    return false;
  }
}

/**
 * The daemon's merge sweep (T14101): every registered project on this
 * machine that {@link mergeSweepApplies} to, behind the same gate the lazy
 * path uses ({@link mergeSweepSpawnAllowed}: never in CI, under vitest, when
 * off, or without gh credentials). Each project's sweep throttles and locks
 * itself. Never throws.
 *
 * @param opts - Environment, project lister and sweep, for tests.
 * @returns The roots swept.
 */
export async function sweepRegisteredProjects(
  opts: {
    env?: NodeJS.ProcessEnv;
    listRoots?: () => Promise<string[]>;
    sweep?: (root: string) => Promise<unknown>;
  } = {},
): Promise<string[]> {
  if (!mergeSweepSpawnAllowed(opts.env ?? process.env)) return [];
  const listRoots =
    opts.listRoots ??
    (async () => {
      const { nexusList } = await import('../nexus/registry.js');
      return (await nexusList()).map((project) => project.path);
    });
  const roots = await listRoots().catch(() => [] as string[]);
  const swept: string[] = [];
  for (const root of new Set(roots)) {
    if (!mergeSweepApplies(root)) continue;
    await (opts.sweep ?? ((r: string) => sweepMergedClosures(r)))(root).catch(() => undefined);
    swept.push(root);
  }
  return swept;
}

/**
 * The PR comment for a receipt (T14101): what the store owner's sweep will
 * close or bind, or why the PR closes nothing, plus the receipt as JSON.
 *
 * @param receipt - The receipt.
 * @returns Markdown for `gh pr comment`.
 */
export function formatMergeReceipt(receipt: MergeReceipt): string {
  const lines = receipt.closesNothing
    ? [`CLEO merge-close: this PR closes nothing, because ${receipt.closesNothing}`]
    : [
        "CLEO merge-close receipt: the store owner's sweep (`cleo done --from-merge`) will record this PR's evidence for:",
        ...receipt.directives.map(
          (d) => `- ${d.kind === 'closes' ? 'close' : 'bind'} ${d.taskId} (${d.acs.join(', ')})`,
        ),
      ];
  return [...lines, '', '```json', JSON.stringify(receipt, null, 2), '```'].join('\n');
}

/**
 * Judge one merged PR without a task store and optionally comment the
 * receipt on it (T14101): the GitHub job's half. Reads only `gh` and the
 * tracked `.cleo/project-context.json` (for the required checks).
 *
 * @param storeRoot - Checkout root (the project context is read from it).
 * @param prNumber - The merged PR.
 * @param opts - `comment: true` posts the receipt on the PR.
 * @param deps - Outside access.
 * @returns The receipt, or null when `gh` could not read a merged PR.
 */
export async function mergeReceiptFor(
  storeRoot: string,
  prNumber: number,
  opts: { comment?: boolean } = {},
  deps: MergeCloseDeps = defaultMergeCloseDeps,
): Promise<{ receipt: MergeReceipt; commented: boolean } | null> {
  const pr = await deps.viewPr(storeRoot, prNumber);
  if (pr === null) return null;
  const receipt = await judgeMergedPr(pr, await deps.requiredChecks(storeRoot));
  const commented =
    opts.comment === true && (await deps.comment(storeRoot, prNumber, formatMergeReceipt(receipt)));
  return { receipt, commented };
}

/**
 * Turn open `macos-regression` issues into tasks (T14104), one per issue,
 * under the task `release.macosRegressionParent` names (an epic; unset, the
 * sync reads nothing), linked by issue URL in the external
 * task links so a rerun creates nothing twice; close an issue once its task is
 * done. Throws only on a used-up GitHub limit. Under `dryRun` it creates and closes nothing.
 */
async function syncMacosRegressionIssues(
  storeRoot: string,
  root: string,
  deps: MergeCloseDeps,
  dryRun: boolean,
): Promise<MacosRegressionSync> {
  const sync: MacosRegressionSync = { created: [], closedIssues: [] };
  // A root task must be a saga, so without a configured container there is
  // nowhere to file the tasks: read no issues at all.
  const { loadProjectContext } = await import('../agents/variable-substitution.js');
  const ctx = loadProjectContext(storeRoot);
  const release = (ctx.context?.['release'] ?? {}) as { macosRegressionParent?: unknown };
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(storeRoot);
  const parent =
    typeof release.macosRegressionParent === 'string'
      ? await accessor.loadSingleTask(release.macosRegressionParent)
      : null;
  if (parent === null)
    return { ...sync, skippedReason: 'release.macosRegressionParent names no task in this store' };
  const issues = await deps.listLabelledIssues(root, MACOS_REGRESSION_LABEL);
  if (issues === null) return { ...sync, skippedReason: 'gh could not list issues' };
  const links = await import('../reconciliation/link-store.js');
  for (const issue of issues) {
    try {
      const link = await links.getLinkByExternalId(ISSUE_LINK_PROVIDER, issue.url, storeRoot);
      if (link === null) {
        if (dryRun) {
          sync.created.push(issue.url);
          continue;
        }
        const { addTask } = await import('./add.js');
        const added = await addTask(
          {
            title: `macOS regression: ${issue.title}`,
            description: `Opened from ${issue.url} by the merge sweep (T14104).`,
            acceptance: [
              `the macOS failure in ${issue.url} is fixed and its shards pass on main nightly`,
            ],
            parentId: parent.id,
            labels: [MACOS_REGRESSION_LABEL],
            // The issue URL is the identity (deduped by the link below); two
            // regressions with similar titles are still two tasks. Audited.
            forceDuplicate: true,
          },
          storeRoot,
          accessor,
        );
        await links.createLink(
          {
            taskId: added.task.id,
            providerId: ISSUE_LINK_PROVIDER,
            externalId: issue.url,
            externalUrl: issue.url,
            externalTitle: issue.title,
            linkType: 'created',
            syncDirection: 'inbound',
          },
          storeRoot,
        );
        sync.created.push(added.task.id);
        continue;
      }
      const task = await accessor.loadSingleTask(link.taskId);
      if (task?.status !== 'done' || dryRun) continue;
      const comment = `CLEO: ${task.id} is done; closing this macOS regression.`;
      if (await deps.closeIssue(root, issue.url, comment)) sync.closedIssues.push(issue.url);
    } catch (err) {
      if (err instanceof GithubLimitError) throw err;
      // One issue's failure never stops the others; the next sweep retries it.
    }
  }
  return sync;
}

const PR_FIELDS = 'number,body,mergedAt,headRefOid,mergeCommit,statusCheckRollup';

/** Normalise one `gh pr list/view --json PR_FIELDS` row (an open PR has `mergedAt: ''`). */
function toMergedPr(row: unknown): MergedPrRecord | null {
  if (row === null || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  if (typeof r.number !== 'number') return null;
  const merge = r.mergeCommit as { oid?: unknown } | null | undefined;
  return {
    number: r.number,
    body: typeof r.body === 'string' ? r.body : '',
    mergedAt: typeof r.mergedAt === 'string' ? r.mergedAt : '',
    headRefOid: typeof r.headRefOid === 'string' ? r.headRefOid : null,
    mergeCommitSha: typeof merge?.oid === 'string' ? merge.oid : null,
    statusCheckRollup: Array.isArray(r.statusCheckRollup)
      ? (r.statusCheckRollup as GhPrViewPayload['statusCheckRollup'])
      : [],
  };
}

/** Every open PR's head with this sweep's status on it, newest PR first (T16533). */
const OPEN_PRS_QUERY = `query($owner: String!, $name: String!, $context: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: $limit, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        number body headRefOid
        commits(last: 1) { nodes { commit { status { context(name: $context) { state description } } } } }
      }
    }
  }
}`;

/** One row of {@link OPEN_PRS_QUERY}'s status part. */
interface OpenPrStatusNode {
  commits?: {
    nodes?: Array<{
      commit?: {
        status?: { context?: { state?: string; description?: string | null } | null } | null;
      };
    }>;
  };
}

/** GitHub refuses requests for now (T16493): it ends the sweep, which never retries by itself. */
class GithubLimitError extends Error {}

/** A `.catch` handler: `fallback` for any failure but a used-up GitHub limit, which ends the sweep. */
function unlessLimited<T>(fallback: T): (err: Error) => T {
  return (err) => {
    if (err instanceof GithubLimitError) throw err;
    return fallback;
  };
}

/** The refusal with its reset time; reading that time costs no request of the limit. */
async function githubLimitError(cwd: string): Promise<GithubLimitError> {
  const jq =
    '[.resources.core, .resources.graphql | select(.remaining == 0) | .reset] | max // empty';
  const { ghQueryTimeoutMs } = await import('../release/github-pr.js');
  let reset = 0;
  try {
    const out = execFileSync(
      'gh',
      ['api', 'rate_limit', '--jq', jq],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        env: ghEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: ghQueryTimeoutMs(),
      }),
    );
    reset = Number(out);
  } catch {
    // The time stays unknown.
  }
  const until = reset > 0 ? new Date(reset * 1000).toISOString() : 'a time it does not name';
  // @sync-invariant none:local-only a used-up GitHub limit ends this sweep; the next one redoes it
  return new GithubLimitError(
    `GitHub refuses requests until ${until} (request limit used up); the next sweep after that refreshes the status`,
  );
}

async function gh(args: string[], cwd: string): Promise<string | null> {
  const result = await ghOrError(args, cwd);
  return 'out' in result ? result.out : null;
}

/** Run `gh`: its stdout, or its stderr (else the error message) when it failed. Throws only on a used-up limit. */
async function ghOrError(
  args: string[],
  cwd: string,
  run: typeof execQuerySync = execFileSync,
): Promise<{ out: string } | { error: string }> {
  const { ghQueryTimeoutMs } = await import('../release/github-pr.js');
  try {
    return {
      out: run(
        'gh',
        args,
        boundedExecOptions({
          cwd,
          encoding: 'utf-8',
          // T14711: gh targets the checkout's repository, never GH_REPO/GH_HOST's.
          env: ghEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: ghQueryTimeoutMs(),
        }),
      ),
    };
  } catch (err) {
    const stderr =
      err instanceof Error &&
      'stderr' in err &&
      (typeof err.stderr === 'string' || Buffer.isBuffer(err.stderr))
        ? err.stderr.toString().trim()
        : '';
    // @sync-invariant none:local-only a used-up GitHub limit ends this sweep; the next one redoes it
    if (/rate.?limit/i.test(stderr)) throw await githubLimitError(cwd);
    return { error: stderr || (err instanceof Error ? err.message : String(err)) };
  }
}

/** A step's engine result as a {@link StepResult}. */
function stepOf<T>(r: EngineResult<T>): StepResult {
  return r.success
    ? { ok: true }
    : { ok: false, reason: `${r.error.message}${r.error.fix ? ` Run \`${r.error.fix}\`.` : ''}` };
}

/** The default {@link MergeCloseDeps}: `gh`, and the `cleo done --pr` record and complete path. */
export const defaultMergeCloseDeps: MergeCloseDeps = {
  async typedGateCiProof(storeRoot, root, task, mergeSha, reviewed) {
    const { proveTypedGatesByCi } = await import('./typed-gate-ci.js');
    return proveTypedGatesByCi(task, storeRoot, root, mergeSha, {}, reviewed);
  },
  async listMergedPrs(root, since, until) {
    const out = await gh(
      [
        'pr',
        'list',
        '--state',
        'merged',
        '--search',
        until === undefined ? `merged:>=${since}` : `merged:${since}..${until}`,
        '--limit',
        String(MERGE_SWEEP_PR_LIMIT),
        '--json',
        PR_FIELDS,
      ],
      root,
    );
    if (out === null) return null;
    const rows: unknown = JSON.parse(out);
    if (!Array.isArray(rows)) return null;
    return rows.flatMap((row) => {
      const pr = toMergedPr(row);
      // No date filter here: the search is the window, and a page's length
      // tells the sweep whether older PRs remain.
      return pr && pr.mergedAt !== '' ? [pr] : [];
    });
  },
  async viewPr(root, prNumber) {
    const out = await gh(['pr', 'view', String(prNumber), '--json', PR_FIELDS], root);
    return out === null ? null : toMergedPr(JSON.parse(out));
  },
  async comment(root, prNumber, body) {
    return (await gh(['pr', 'comment', String(prNumber), '--body', body], root)) !== null;
  },
  async requiredChecks(storeRoot, event = 'pull_request') {
    const { loadProjectContext } = await import('../agents/variable-substitution.js');
    const { readRequiredCheckPins, resolveRequiredWorkflows } = await import(
      '../release/pr-evidence.js'
    );
    const ctx = loadProjectContext(storeRoot);
    const context = ctx.loaded ? ctx.context : null;
    const pins = readRequiredCheckPins(context);
    return resolveRequiredWorkflows(process.env, context).filter(
      (name) => pins[name]?.event === undefined || pins[name]?.event === event,
    );
  },
  async jointLanding(root, pr) {
    const { defaultViewComponentPr, findJointLanding, landingCommitOn } = await import(
      './component-pr.js'
    );
    const { resolveOriginDefault } = await import('../git/base-ref.js');
    const defaultRef = resolveOriginDefault(root);
    const merge = pr.mergeCommitSha;
    if (defaultRef === null || merge === null) return null;
    let landedBy = landingCommitOn(root, merge, defaultRef);
    if (landedBy === null) {
      // Right after a merge its commits exist only on the remote.
      const { fetchOriginDefault } = await import('./change-set.js');
      if (fetchOriginDefault(root)) {
        clearQueryCache();
        landedBy = landingCommitOn(root, merge, defaultRef);
      }
    }
    // Landed directly: git knows, no `gh` call.
    if (landedBy === merge) return null;
    const view = await defaultViewComponentPr(pr.number, root);
    if (view === null)
      return {
        ok: false,
        codeName: 'E_EVIDENCE_TOOL_FAILED',
        reason: `gh could not read the commits of PR #${pr.number}`,
      };
    const member = { ...view, headRefOid: pr.headRefOid, mergeCommitSha: merge };
    return findJointLanding(root, member, defaultRef);
  },
  async ghAvailable() {
    const { isGhCliAvailable } = await import('../release/github-pr.js');
    return isGhCliAvailable();
  },
  async verifyScopeNotApplicable(storeRoot, root, pr, dryRun) {
    const { loadProjectContext } = await import('../agents/variable-substitution.js');
    const { readCiScopeGate } = await import('../release/ci-scope-manifest.js');
    const ctx = loadProjectContext(storeRoot);
    const projectContext = ctx.loaded ? ctx.context : null;
    if (readCiScopeGate(projectContext) === null) return null;
    const { resolvePrEvidenceAtom } = await import('../release/pr-evidence.js');
    const resolved = await resolvePrEvidenceAtom(
      pr.number,
      { storeRoot, executionRoot: root },
      { projectContext, readOnly: dryRun },
    );
    if (!resolved.ok || !resolved.scopeManifest) return null;
    const sm = resolved.scopeManifest;
    return sm.classification === 'docs-only' &&
      sm.gateVerdicts.testsPassed === 'not-applicable' &&
      sm.gateVerdicts.qaPassed === 'not-applicable'
      ? sm
      : null;
  },
  async record(storeRoot, taskId, prNumber, acs, dryRun) {
    const satisfies = acs;
    if (dryRun) {
      const { planTaskDone } = await import('./done-plan.js');
      const plan = await planTaskDone(taskId, {
        projectRoot: storeRoot,
        prNumber,
        satisfies,
        reviewedLinkage: true,
      });
      if (!plan.success) return stepOf(plan);
      const blocker = plan.data.blockers[0];
      return blocker
        ? { ok: false, reason: `${blocker.message} Run \`${blocker.next.command}\`.` }
        : { ok: true };
    }
    const { recordTaskDone } = await import('./done-record.js');
    const recorded = await recordTaskDone(taskId, {
      projectRoot: storeRoot,
      prNumber,
      satisfies,
      // T14259: the line and the non-author verdicts are the linkage.
      reviewedLinkage: true,
      agent: 'merge-close',
      // The sweep runs no tool: a gate it cannot take from merged CI stays an
      // agent's (evidence.ciSatisfies makes testsPassed/qaPassed ci:<pr>).
      steps: {
        runTool: async (tool) => ({
          exitCode: null,
          cacheHit: false,
          durationMs: 0,
          timedOut: false,
          tail: '',
          killed: `merge-close runs no tool (${tool}); set evidence.ciSatisfies so merged CI records testsPassed and qaPassed`,
        }),
      },
    });
    return stepOf(recorded);
  },
  async complete(storeRoot, taskId, prNumber) {
    const { taskComplete } = await import('./complete.js');
    return stepOf(await taskComplete(storeRoot, taskId, { prNumber }));
  },
  async listLabelledIssues(root, label) {
    const args = ['issue', 'list', '--label', label, '--state', 'open', '--json', 'url,title'];
    const out = await gh([...args, '--limit', String(MERGE_SWEEP_PR_LIMIT)], root);
    if (out === null) return null;
    const rows: unknown = JSON.parse(out);
    if (!Array.isArray(rows)) return null;
    return rows.flatMap((row) => {
      const r = row as { url?: unknown; title?: unknown };
      return typeof r.url === 'string' && typeof r.title === 'string'
        ? [{ url: r.url, title: r.title }]
        : [];
    });
  },
  async reviewVerdicts(storeRoot, taskId, prNumber, headSha, opts) {
    const { defaultReviewDeps, reviewVerdictsCarriedTo, reviewVerdictsFor } = await import(
      './review-verdict.js'
    );
    // T14908: a push that only merged main in leaves the verdicts on an older head standing.
    return headSha === undefined
      ? reviewVerdictsFor(storeRoot, taskId, prNumber)
      : reviewVerdictsCarriedTo(storeRoot, taskId, prNumber, headSha, defaultReviewDeps, opts);
  },
  async authorAgents(storeRoot, prNumber, taskIds) {
    const { authorKeysFor } = await import('./review-request.js');
    const { defaultReviewDeps } = await import('./review-verdict.js');
    const messages =
      (await defaultReviewDeps.prCommitMessages(storeRoot, prNumber).catch(() => null)) ?? [];
    return authorKeysFor(storeRoot, taskIds, messages);
  },
  async endTaskWorkers(storeRoot, taskIds, dryRun) {
    const { endTaskWorker } = await import('../orchestrate/worker-finish.js');
    const signalled: number[] = [];
    for (const taskId of taskIds) {
      // T15063: a failure propagates, so the sweep keeps no receipt and retries.
      const ended = await endTaskWorker(taskId, storeRoot, {}, { dryRun });
      signalled.push(...ended.signalled);
      // T16366: its session and worktree stay too, so the sweep retries like after a failure.
      if (ended.putOff.length > 0)
        throw new Error(`the worker of ${taskId} still runs; its end is put off`); // @sync-invariant none:local-only the sweep's retry signal, caught in retireMergedTasks; nothing is written
    }
    return signalled;
  },
  async cleanupMerged(storeRoot, taskIds, dryRun, mergePreview) {
    const { cleanupMergedWork } = await import('../worktree/merged-cleanup.js');
    // T14803: rescue unsaved work to rescue/<lane>/<task> before removal.
    const opts = {
      projectRoot: storeRoot,
      taskIds,
      dryRun: dryRun === true,
      rescue: true,
    };
    if (!opts.dryRun) return cleanupMergedWork(opts, { mergeApply: true });
    return mergePreview ? cleanupMergedWork(opts, { mergePreview }) : cleanupMergedWork(opts);
  },
  canCleanup() {
    // T14803 (charter 4b, 2026-12-10): on by default now that unsaved work is
    // rescued first; opt out with CLEO_MERGE_SWEEP_CLEANUP=0. Never in CI.
    // The merge sweep only: worktree.holdRemoval stops every automatic removal.
    return process.env['CLEO_MERGE_SWEEP_CLEANUP'] !== '0' && process.env['CI'] !== 'true';
  },
  async endTaskSessions(storeRoot, taskIds, dryRun) {
    const sessions = await import('../sessions/index.js');
    const { excludeLeadSessions, isSpawnedWorkerSession } = await import(
      '../sessions/retire-worker-session.js'
    );
    const { getActiveSessionInfo } = await import('../sessions/session-enforcement.js');
    const wanted = new Set(taskIds);
    // T15063: never the caller's own session (the sweep's, or the agent that ran it).
    const caller = new Set(
      [
        process.env['CLEO_SESSION_ID'],
        (await getActiveSessionInfo(storeRoot).catch(() => null))?.id,
      ].filter((id): id is string => typeof id === 'string' && id !== ''),
    );
    const active = await sessions.listSessions(storeRoot, { status: 'active' });
    // `cleo start` writes taskWork on any bound session: only a proven spawned
    // worker (spawn-written, not a lead) of the task is ended.
    const candidates = active.filter(
      (s) =>
        !caller.has(s.id) &&
        isSpawnedWorkerSession(s) &&
        typeof s.taskWork?.taskId === 'string' &&
        wanted.has(s.taskWork.taskId),
    );
    if (candidates.length === 0) return [];
    const { getTaskAccessor } = await import('../store/data-accessor.js');
    const all = await (await getTaskAccessor(storeRoot)).loadSessions();
    const workers = await excludeLeadSessions(storeRoot, candidates, all);
    if (dryRun) return workers.map((s) => s.id);
    const ended: string[] = [];
    const failed: string[] = [];
    for (const session of workers) {
      await sessions
        .endSession(storeRoot, {
          sessionId: session.id,
          note: 'task ' + session.taskWork?.taskId + ' merged (T14803)',
        })
        .then(() => ended.push(session.id))
        .catch((err: Error) => failed.push(session.id + ': ' + err.message));
    }
    // T15063: a failed end propagates, so the sweep keeps no receipt and retries.
    if (failed.length > 0) throw new Error('could not end ' + failed.join('; ')); // @sync-invariant none:local-only the sweep's retry signal, caught in retireMergedTasks; nothing is written
    return ended;
  },
  async attribute(storeRoot, root, pr, taskId, required, dryRun) {
    const { attributeMergedPr } = await import('../release/merge-attribution.js');
    return attributeMergedPr(storeRoot, root, pr, taskId, required, dryRun);
  },
  async docsRot(storeRoot, pr) {
    // T14111: flag the docs whose covers: globs match the merge's own changes.
    const { flagDocsRot } = await import('../docs/rot.js');
    return flagDocsRot(storeRoot, pr);
  },
  async closeIssue(root, url, comment) {
    return (await gh(['issue', 'close', url, '--comment', comment], root)) !== null;
  },
  async requiredCheckWorkflow(storeRoot, check) {
    const { loadProjectContext } = await import('../agents/variable-substitution.js');
    const { readRequiredCheckPins, requiredWorkflowFile } = await import(
      '../release/pr-evidence.js'
    );
    const ctx = loadProjectContext(storeRoot);
    const workflow =
      readRequiredCheckPins(ctx.loaded ? ctx.context : null)[check]?.workflow ?? check;
    const file = requiredWorkflowFile(workflow);
    return file ? basename(file) : workflow;
  },
  async mergeCiRun(root, sha, workflow, fresh) {
    const args = ['run', 'list', '--commit', sha, '--workflow', workflow, '--limit', '1'];
    const fields = ['--json', 'databaseId,status,conclusion,url'];
    const ask = fresh ? execFileSync : execQuerySync;
    const result = await ghOrError([...args, ...fields], root, ask);
    if ('error' in result) return result;
    const [run] = JSON.parse(result.out) as Array<{
      databaseId?: number;
      status?: string;
      conclusion?: string | null;
      url?: string;
    }>;
    return run?.databaseId === undefined
      ? null
      : {
          runId: run.databaseId,
          status: run.status ?? '',
          conclusion: run.conclusion ?? null,
          ...(typeof run.url === 'string' && run.url !== '' ? { url: run.url } : {}),
        };
  },
  async listWorkflows(root) {
    const { defaultListWorkflows } = await import('../release/ci-evidence.js');
    return defaultListWorkflows(root);
  },
  async rerunRun(root, runId) {
    return (await gh(['run', 'rerun', String(runId)], root)) !== null;
  },
  canRerun() {
    // Opt-in with CLEO_MERGE_SWEEP_RERUN=1, and never inside a CI job: a rerun
    // of a commit older than T14136's per-sha rerun group joins main's live
    // push group. A green run on the default branch's head stands in without one.
    return process.env['CLEO_MERGE_SWEEP_RERUN'] === '1' && process.env['CI'] !== 'true';
  },
  async listOpenPrs(root) {
    const out = await gh(
      [
        'api',
        'graphql',
        '-f',
        `query=${OPEN_PRS_QUERY}`,
        '-F',
        'owner={owner}',
        '-F',
        'name={repo}',
        '-f',
        `context=${MERGE_CLOSE_STATUS_CONTEXT}`,
        '-F',
        `limit=${MERGE_SWEEP_PR_LIMIT}`,
      ],
      root,
    );
    if (out === null) return null;
    const answer = JSON.parse(out) as {
      data?: { repository?: { pullRequests?: { nodes?: OpenPrStatusNode[] } } };
    };
    const nodes = answer.data?.repository?.pullRequests?.nodes;
    if (!Array.isArray(nodes)) return null;
    return nodes.flatMap((node) => {
      const pr = toMergedPr(node);
      const held = node.commits?.nodes?.[0]?.commit?.status?.context;
      const mergeCloseStatus = held?.state
        ? { state: held.state.toLowerCase(), description: held.description ?? '' }
        : null;
      return pr ? [{ ...pr, mergeCloseStatus }] : [];
    });
  },
  async reconcile(root) {
    const { reconcileLatestRelease } = await import('../release/reconcile-latest.js');
    return reconcileLatestRelease(root);
  },
  async repoTargets(storeRoot, root) {
    const out = await gh(['repo', 'view', '--json', 'nameWithOwner'], root);
    let target: string | null = null;
    try {
      const view = out === null ? null : (JSON.parse(out) as { nameWithOwner?: unknown });
      if (typeof view?.nameWithOwner === 'string') target = view.nameWithOwner.toLowerCase();
    } catch {
      target = null;
    }
    // The store's own checkout when it is one. A store that is no checkout
    // (declared gitRoot, gh#1462 parent) has only `root`'s remote: there both
    // sides come from `root`, so this compares nothing but gh's default repo
    // with root's origin (GH_REPO is already stripped).
    const own = existsSync(join(storeRoot, '.git')) ? storeRoot : root;
    let store: string | null = null;
    try {
      const remote = execFileSync(
        'git',
        ['remote', 'get-url', 'origin'],
        boundedExecOptions({
          cwd: own,
          encoding: 'utf-8',
          env: discoveryEnv(),
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
      const { parseOwnerRepo } = await import('../release/reconcile.js');
      const parsed = parseOwnerRepo(remote);
      store = parsed === null ? null : `${parsed.owner}/${parsed.repo}`;
    } catch {
      store = null;
    }
    return { gh: target, store };
  },
  async setStatus(root, sha, state, description) {
    const args = [
      'api',
      '--method',
      'POST',
      `repos/{owner}/{repo}/statuses/${sha}`,
      '-f',
      `state=${state}`,
      '-f',
      `context=${MERGE_CLOSE_STATUS_CONTEXT}`,
      '-f',
      `description=${description}`,
    ];
    return (await gh(args, root)) !== null;
  },
};
