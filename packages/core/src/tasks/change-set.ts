/**
 * Implemented change-set derivation for the streamlined verification flow.
 *
 * Given a task, find the work that implements it, first match wins:
 *
 *  1. a merged PR that cites the task — files read from its merge commit;
 *  2. the unmerged task branch, diffed against its merge-base with origin's
 *     default branch;
 *  3. for research, spike and documentation tasks, the attached docs and the
 *     decisions linked to the task.
 *
 * The result is an atom string for the EXISTING ADR-051 validators
 * (`parseEvidence` → `validateAtom` → `checkGateEvidenceMinimum` →
 * `checkTaskEvidenceContext`). Nothing here validates, records or writes:
 * every git and gh call is a read, and the PR lookup runs with
 * `readOnly: true` so not even the PR cache is written.
 *
 * Every git and gh call runs in one resolved execution root: a declared
 * `evidence.gitRoot` first, then the caller's own worktree of this project,
 * then — when invoked from the main checkout — the task's registered
 * worktree, then the store root (or its single child checkout).
 *
 * Paths are repo-relative, which is the portable form the `files:` atom
 * stores; deleted paths are reported separately and never enter `files:`,
 * because a deleted file has no bytes to hash.
 *
 * Spec: `verify-streamlined-design` §3.2 step 2 and §6.
 *
 * @task T12624
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ChangeSetDoc,
  ChangeSetRootSource,
  DonePlanBlocker,
  Task,
  TaskChangeSet,
} from '@cleocode/contracts';
import { PROFILE_GATE_EVIDENCE } from '@cleocode/contracts/evidence-atom-schema.js';
import { boundedExecOptions, clearQueryCache, execQuerySync } from '@cleocode/paths';
import {
  isLocalOnlyGitRepo,
  resolveDefaultBranchRef,
  resolveOriginDefault,
} from '../git/base-ref.js';
import { shellQuote } from '../lib/shell-quote.js';
import { ghQueryTimeoutMs } from '../release/github-pr.js';
import type { PrAtomResolution } from '../release/pr-evidence.js';
import { createTaskCommandContext } from './command-context.js';
import {
  type ComponentLandingDeps,
  componentLandedChanges,
  findComponentLanding,
  landingCommitOn,
} from './component-pr.js';
import { classifyEvidenceTask, diffIntersectsAc, type EvidenceRoots } from './evidence.js';
import { resolveEvidenceTree } from './evidence-tree.js';
import { evidenceProfileOf } from './verification-policy.js';

/** Task fields change-set derivation reads. */
export type ChangeSetTask = Pick<Task, 'id' | 'kind' | 'labels' | 'files' | 'acceptance'> & {
  verification?: Task['verification'];
};

/** A merged PR as returned by discovery, before verification. */
export interface MergedPrSummary {
  /** PR number. */
  number: number;
  /** PR title. */
  title: string;
  /** PR body. */
  body: string;
  /** Head branch. */
  headRefName: string;
  /** Merge time, when discovery reports it (orders a revert after its original). */
  mergedAt?: string | null;
}

/** A merged PR's head branch and merge commit (T14001). */
export interface MergedPrHead {
  /** PR number. */
  number: number;
  /** Head branch. */
  headRefName: string;
  /** Merge commit, or null when GitHub reported none. */
  mergeCommitSha: string | null;
}

/** One PR as `gh pr view` reports it: where it merged, and its commits. */
export interface PrDetails {
  /** PR number. */
  number: number;
  /** PR title. */
  title: string;
  /** Head branch. */
  headRefName: string;
  /** Branch the PR merged (or will merge) into. */
  baseRefName: string;
  /** `MERGED`, `OPEN` or `CLOSED`. */
  state: string;
  /** Merge time, or null when unmerged. */
  mergedAt: string | null;
  /** Head branch tip the PR carried. */
  headRefOid: string | null;
  /** Merge commit, or null when unmerged. */
  mergeCommitSha: string | null;
  /** The PR's commits, oldest first, when known (T12710). */
  commits?: string[];
}

/** A document attached to a task, as the docs read model reports it. */
export interface TaskDocRef {
  /** Attachment or blob identifier. */
  id: string;
  /** Stable slug, when present. */
  slug: string | null;
  /** Content sha256 — locates the stored bytes. */
  sha256: string;
}

/**
 * Injectable I/O for {@link deriveTaskChangeSet}. Every member defaults to the
 * real implementation; tests replace the `gh` and store readers.
 */
export interface ChangeSetDeps {
  /** Merged PRs whose title, body or head branch may cite the task. */
  listMergedPrs?: (
    taskId: string,
    executionRoot: string,
  ) => Promise<{ ok: true; prs: MergedPrSummary[] } | { ok: false; reason: string }>;
  /** One PR's base branch, state and commits (`gh pr view`); null when unknown. */
  viewPr?: (prNumber: number, executionRoot: string) => Promise<PrDetails | null>;
  /**
   * The most recent merged PRs with their head branch and merge commit
   * (T14001): what {@link taskOwnWorkPaths} matches branch names against,
   * which a `--search` of titles and bodies cannot. Null when `gh` failed.
   */
  listMergedPrHeads?: (executionRoot: string) => Promise<MergedPrHead[] | null>;
  /**
   * PRs GitHub associates with a commit, whatever they cite (T12959): empty
   * when GitHub has none (or does not know the commit), null when the lookup
   * failed.
   */
  listPrsForCommit?: (sha: string, executionRoot: string) => Promise<CommitPr[] | null>;
  /**
   * The repository's default branch from `gh`, asked only when origin has no
   * default ref (T12959 review); null when unknown.
   */
  defaultBranch?: (executionRoot: string) => string | null;
  /** The PR whose head is `branch` — merged first, else newest; null when none. */
  findPrByHead?: (branch: string, executionRoot: string) => Promise<PrDetails | null>;
  /** Verify one PR through the existing `pr:` provenance code. */
  resolvePr?: (prNumber: number, roots: EvidenceRoots) => Promise<PrAtomResolution>;
  /** Documents attached to the task. */
  listTaskDocs?: (storeRoot: string, taskId: string) => Promise<TaskDocRef[]>;
  /** Accepted or proposed decisions linked to the task. */
  listTaskDecisions?: (storeRoot: string, taskId: string) => Promise<string[]>;
  /** `gh` lookups that follow a component PR to its integration PR (T12710). */
  landing?: ComponentLandingDeps;
  /** Environment for declared git-root resolution. */
  env?: NodeJS.ProcessEnv;
  /**
   * `git fetch origin` in the execution root (T14850); true when it succeeded.
   * Asked once, only when a PR's merge commit is not in the local object store.
   */
  fetchOrigin?: (executionRoot: string) => boolean;
}

/** Input to {@link deriveTaskChangeSet}. */
export interface DeriveChangeSetInput {
  /** The task whose work is being located. */
  task: ChangeSetTask;
  /** CLEO store root. */
  storeRoot: string;
  /** Directory the command was invoked from. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Explicit PR (`--pr <n>`); replaces candidate selection (discovery still runs, to find reverts). */
  prNumber?: number;
  /**
   * IDs of the task's children that are done (T13785). A merged PR that cites
   * the task AND one of them is part of the task's own work split across its
   * children, so several such PRs are not ambiguous.
   */
  doneChildIds?: readonly string[] /**
   * Explicit commit (`--commit <sha>`, T13799): work that landed on the default
   * branch with no PR or branch citing the task. Verified, never trusted.
   */;
  commit?: string;
}

/** Run git read-only in `cwd`; `null` on any failure. */
function git(cwd: string, args: readonly string[], timeoutMs?: number): string | null {
  try {
    return execQuerySync(
      'git',
      args,
      boundedExecOptions({
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      }),
    ).trimEnd();
  } catch {
    return null;
  }
}

/** The files a merged change is compared on (a merge commit, its files and root). */
type CarryTarget = Pick<
  TaskChangeSet,
  'mergeCommitSha' | 'files' | 'deletedFiles' | 'executionRoot'
>;

/**
 * The carrier's commits that belong to the task (T13662): every commit of the
 * merged branch when its name holds the task id (`fix/t1919-…`, read from the
 * GitHub merge commit's `Merge pull request #N from <owner>/<branch>`), else
 * the branch commits whose message cites the id (case-insensitive, like the
 * branch name: `fix(t1919)` counts). Branch merges of the base
 * (`--no-merges`) are never the task's. A squash or direct landing (one
 * parent) is the task's when its message cites the id. Empty when git cannot
 * say.
 *
 * @param root - The repository.
 * @param merge - The carrier's merge commit.
 * @param taskId - The task id.
 * @returns The task's commits in the carrier.
 * @task T13662
 */
function carrierTaskCommits(root: string, merge: string | undefined, taskId: string): string[] {
  if (!merge) return [];
  const parents = git(root, ['rev-list', '--parents', '-n', '1', merge])?.split(' ') ?? [];
  if (parents.length < 3) {
    const message = git(root, ['log', '-1', '--format=%B', merge]);
    return message !== null && citesTask(message.toUpperCase(), taskId.toUpperCase())
      ? [merge]
      : [];
  }
  const range = `${merge}^1..${merge}^2`;
  const subject = git(root, ['log', '-1', '--format=%s', merge]) ?? '';
  const branch = /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(subject)?.[1] ?? '';
  if (branch && citesTask(branch.toUpperCase(), taskId.toUpperCase())) {
    return (git(root, ['rev-list', '--no-merges', range]) ?? '').split('\n').filter(Boolean);
  }
  const log = git(root, ['log', '--no-merges', '--format=%H%x00%B%x01', range]) ?? '';
  return log
    .split('\x01')
    .map((entry) => entry.trim().split('\x00'))
    .filter(
      ([sha, body]) =>
        sha && body !== undefined && citesTask(body.toUpperCase(), taskId.toUpperCase()),
    )
    .map(([sha]) => sha as string);
}

/**
 * The part of a carrier's change that is this task's, for the scoped-run
 * carry check (T13655): the files the task's own commits changed (read from
 * git, first-parent for a merge commit) plus its declared files, within the
 * carrier's files. Its own commits are the recorded implemented commits and
 * every carrier commit that belongs to it (T13662: the whole branch when the
 * branch is the task's, else the commits citing it), so recording one
 * test-only commit never narrows a task below its own migration. With no own
 * commit resolvable here, the whole carrier counts. A single-task PR therefore
 * stays whole, a shared or parent PR counts only what this task changed, and
 * `cleo done --plan` and `cleo complete` both judge through this one rule.
 *
 * @param target - The carrier's merge commit, files and root, or null.
 * @param task - The task (its id and declared files).
 * @param commits - The task's recorded implemented commit SHAs.
 * @returns The target with the task's files, or the target unchanged.
 * @task T13655
 * @task T13662
 */
export function taskCarryScope<T extends CarryTarget>(
  target: T | null,
  task: Pick<ChangeSetTask, 'id' | 'files'>,
  commits: readonly string[],
): T | null {
  if (!target) return null;
  const own = new Set<string>();
  let resolved = false;
  const theirs = carrierTaskCommits(target.executionRoot, target.mergeCommitSha, task.id);
  for (const sha of [...new Set([...commits, ...theirs])]) {
    const out = git(target.executionRoot, [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      '--diff-merges=first-parent',
      '--root',
      sha,
    ]);
    if (out === null) continue;
    resolved = true;
    for (const name of out.split('\n')) if (name) own.add(name);
  }
  if (!resolved) return target;
  const declared = task.files ?? [];
  const mine = (f: string): boolean => own.has(f) || diffIntersectsAc([f], declared);
  const files = target.files.filter(mine);
  const deletedFiles = target.deletedFiles.filter(mine);
  return files.length + deletedFiles.length > 0 ? { ...target, files, deletedFiles } : target;
}

/**
 * A body line that declares what the PR implements: `Closes T1`, `Fixes: T1`,
 * `Implements T1, T2`, `Task: T1`, `Tasks: T1, T2` (optionally a list item or
 * bold), never prose that merely names an id.
 */
const DECLARING_LINE =
  /^\s*(?:[-*]\s+)?(?:\*\*)?(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|implement(?:s|ed)?|complete[sd]?)\b(?:\*\*)?[\s:#*-]+|tasks?(?:\s*[:#-]|:?\*\*:?)[\s*]*)(.+)$/gim;

/**
 * The merged PRs that are the task's implementation, of those citing its id
 * anywhere (T14087): the title or head branch names it, a body line declares
 * it ({@link DECLARING_LINE}), a `.changeset/*.md` the PR adds lists it in
 * `tasks:`, or (T13785) the PR also cites one of its done children. A PR that
 * only mentions the id in prose is dropped with a warning naming it. An
 * explicit `--pr` is judged by the existing linkage check instead.
 */
async function declaringPrs(
  citing: MergedPrSummary[],
  cs: TaskChangeSet,
  input: DeriveChangeSetInput,
  roots: EvidenceRoots,
  resolvePr: NonNullable<ChangeSetDeps['resolvePr']>,
): Promise<MergedPrSummary[]> {
  if (input.prNumber !== undefined) return citing;
  const id = input.task.id;
  const declares = (pr: MergedPrSummary): boolean =>
    citesTask(pr.title, id) ||
    citesTask(pr.headRefName, id) ||
    [...pr.body.matchAll(DECLARING_LINE)].some((m) => citesTask(m[1] ?? '', id)) ||
    (input.doneChildIds ?? []).some((child) => citesTask(`${pr.title}\n${pr.body}`, child));
  const kept = citing.filter(declares);
  // A PR that declares the task outranks mere mentions, as the own-branch
  // narrowing always did; only when none does are the mentions inspected.
  if (kept.length > 0) return kept;
  for (const pr of citing) {
    if (await changesetDeclares(pr.number, id, roots, resolvePr)) kept.push(pr);
    else
      cs.warnings.push(
        `PR #${pr.number} only mentions ${id} (not in its title, branch, a Closes/Implements/Task line or a changeset's tasks), so it is not taken as ${id}'s implementation; pass --pr ${pr.number} if it is.`,
      );
  }
  return kept;
}

/** Whether a `.changeset/*.md` the merged PR changed lists `taskId` in `tasks:` (T14087). */
async function changesetDeclares(
  prNumber: number,
  taskId: string,
  roots: EvidenceRoots,
  resolvePr: NonNullable<ChangeSetDeps['resolvePr']>,
): Promise<boolean> {
  const pr = await resolvePr(prNumber, roots);
  if (!pr.ok) return false;
  const { parseChangesetFrontmatter } = await import('../changesets/parse-frontmatter.js');
  for (const path of pr.changedPaths.filter((p) => /^\.changeset\/[^/]+\.md$/.test(p))) {
    const raw = git(roots.executionRoot, ['show', `${pr.mergeCommitSha}:${path}`]);
    const parsed = raw === null ? null : parseChangesetFrontmatter(raw);
    if (parsed?.ok && parsed.entry.tasks.some((t) => t.toUpperCase() === taskId.toUpperCase()))
      return true;
  }
  return false;
}

/** `(^|non-alnum)T123(non-alnum|$)` — T123 never matches inside T1234. */
function citesTask(text: string, taskId: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9])${taskId}([^A-Za-z0-9]|$)`).test(text);
}

function blocker(
  code: DonePlanBlocker['code'],
  message: string,
  command: string,
  why: string,
  cause?: string,
): DonePlanBlocker {
  return { code, message, next: { command, why }, ...(cause ? { cause } : {}) };
}

/**
 * Resolve the repository a task's change set is read from: the shared
 * evidence tree ({@link resolveEvidenceTree}, T14058), which typed gates run
 * in too.
 *
 * Order: declared git root — the invocation's linked worktree of it, a
 * declared linked worktree, the task's worktree of it (T13926), the declared
 * tree — else the invocation's own worktree of this project → the task's
 * registered worktree → the store root or its single child checkout, as
 * `resolveEvidenceExecutionRoot` already decides.
 *
 * @param storeRoot - CLEO store root.
 * @param taskId - Task whose registered worktree to look for.
 * @param cwd - Invocation directory.
 * @param env - Environment for the declared-root tier.
 * @returns The execution root and why it was chosen.
 * @task T12624
 * @task T14058
 */
export function resolveChangeSetRoot(
  storeRoot: string,
  taskId: string,
  cwd: string = process.cwd(), // CWD-OK: the invocation dir is the subject (gh#1220)
  env: NodeJS.ProcessEnv = process.env,
): { root: string; source: ChangeSetRootSource } {
  return resolveEvidenceTree(storeRoot, taskId, cwd, env);
}

/**
 * Split `git diff --name-status --no-renames` output into kept and deleted
 * paths, each listed once (T14040: `diff-tree -m` listed a merge commit's
 * diff against every parent; T14166 diffs the first parent only).
 */
function parseNameStatus(output: string): { files: string[]; deleted: string[] } {
  const files = new Set<string>();
  const deleted = new Set<string>();
  for (const line of output.split('\n')) {
    const [status, ...rest] = line.split('\t');
    const path = rest.join('\t');
    if (!status || !path) continue;
    if (status.startsWith('D')) deleted.add(path);
    else files.add(path);
  }
  return { files: [...files], deleted: [...deleted] };
}

// T14007: one home for origin's default branch (git/base-ref.ts); re-exported for callers.
export { resolveOriginDefault };

/**
 * Whether `sha` has landed on origin's default branch in `root`.
 *
 * @param root - Repository to ask.
 * @param sha - Commit to test.
 * @returns True when it is an ancestor of `origin/<default>`; false when it is
 *   not, or when no default branch or the commit is unknown here.
 * @task T12960
 */
export function isLandedOnOriginDefault(root: string, sha: string): boolean {
  const base = resolveOriginDefault(root);
  return base !== null && isAncestorCommit(root, sha, base);
}

/**
 * Whether `sha` has landed on the repository's default branch in `root`
 * (`origin/<default>` when remotes exist, or the local default branch in a
 * remote-less repository, T15353). Never falls back to a local branch when any
 * remote is configured.
 *
 * @param root - Repository to ask.
 * @param sha - Commit to test.
 * @returns True when `sha` is an ancestor of the resolved default branch.
 * @task T15353
 */
export function isLandedOnDefaultBranch(root: string, sha: string): boolean {
  const base = resolveDefaultBranchRef(root);
  return base !== null && isAncestorCommit(root, sha, base.ref);
}

/**
 * Whether `ancestor` is contained in `descendant` in `root`.
 *
 * @param root - Repository to ask.
 * @param ancestor - Commit that should be contained.
 * @param descendant - Commit or ref that should contain it.
 * @returns True when it is; false when it is not or either is unknown here.
 * @task T12960
 */
export function isAncestorCommit(root: string, ancestor: string, descendant: string): boolean {
  return git(root, ['merge-base', '--is-ancestor', ancestor, descendant]) !== null;
}

/** Why {@link hasPatchEquivalent} could not decide: commits git does not have here. */
export interface PatchEquivalenceUnknown {
  /** Commits missing from the local object store (`git fetch` brings them). */
  missing: string[];
}

/**
 * Whether `sha` has a patch-equivalent (`git patch-id --stable`) among
 * `candidates` — a commit rebased or cherry-picked before it merged keeps its
 * patch but not its SHA (T12959 review). The candidates present locally are
 * compared first, so one missing candidate does not hide a match among the
 * others.
 *
 * @param root - Repository to ask.
 * @param sha - The recorded commit.
 * @param candidates - Commits that may carry its patch (a PR's own commits).
 * @returns True on a match; false when every candidate was compared and none
 *   matched; `{ missing }` when no present candidate matched and `sha` or
 *   some candidate is not in the local object store; null when git failed.
 * @task T12959
 */
export function hasPatchEquivalent(
  root: string,
  sha: string,
  candidates: readonly string[],
): boolean | null | PatchEquivalenceUnknown {
  const resolve = (rev: string): string | null =>
    git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  const own = resolve(sha);
  if (own === null) return { missing: [sha] };
  const others = new Set<string>();
  const missing: string[] = [];
  for (const candidate of candidates) {
    const full = resolve(candidate);
    if (full === null) missing.push(candidate);
    else if (full !== own) others.add(full);
  }
  const noMatch = missing.length > 0 ? { missing } : false;
  if (others.size === 0) return noMatch;
  let ids: string;
  try {
    const patches = execFileSync(
      'git',
      ['log', '--no-walk=unsorted', '-p', '--format=commit %H', own, ...others],
      boundedExecOptions({
        cwd: root,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
    ids = execFileSync(
      'git',
      ['patch-id', '--stable'],
      boundedExecOptions({
        cwd: root,
        input: patches,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return null;
  }
  const byCommit = new Map<string, string>();
  for (const line of ids.split('\n')) {
    const [patchId, commit] = line.trim().split(/\s+/);
    if (patchId && commit) byCommit.set(commit, patchId);
  }
  const target = byCommit.get(own);
  // An empty or merge commit has no patch of its own to carry.
  if (target === undefined) return false;
  return [...others].some((c) => byCommit.get(c) === target) || noMatch;
}

/**
 * Deadline for one read-only `gh` query (T12656 review): discovery sits on the
 * `cleo complete` path, so a hung `gh` must fail — as an unknown merge state —
 * rather than hang the completion. One value for every evidence `gh` call.
 */
export { GH_QUERY_TIMEOUT_MS } from '../release/github-pr.js';

/**
 * Default merged-PR discovery: `gh pr list` by search text and by task branch.
 *
 * @param taskId - Task whose PRs to find.
 * @param executionRoot - Repository `gh` runs in.
 * @param opts - `timeoutMs` per query (default `ghQueryTimeoutMs()`).
 * @returns The merged PRs, or why discovery failed (a timeout included).
 * @task T12624
 */
export async function defaultListMergedPrs(
  taskId: string,
  executionRoot: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: true; prs: MergedPrSummary[] } | { ok: false; reason: string }> {
  const { isGhCliAvailable } = await import('../release/github-pr.js');
  if (!isGhCliAvailable()) return { ok: false, reason: 'gh CLI is not available on PATH' };
  const fields = 'number,title,body,headRefName,mergedAt';
  const queries: string[][] = [
    ['--search', taskId],
    ['--head', `task/${taskId}`],
  ];
  const byNumber = new Map<number, MergedPrSummary>();
  for (const query of queries) {
    try {
      const out = execQuerySync(
        'gh',
        ['pr', 'list', '--state', 'merged', ...query, '--json', fields, '--limit', '30'],
        boundedExecOptions({
          cwd: executionRoot,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: opts.timeoutMs ?? ghQueryTimeoutMs(),
        }),
      );
      const parsed: unknown = JSON.parse(out);
      if (!Array.isArray(parsed)) continue;
      for (const row of parsed as MergedPrSummary[]) {
        if (typeof row?.number === 'number') byNumber.set(row.number, row);
      }
    } catch (err) {
      return {
        ok: false,
        reason: `gh pr list failed: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`,
      };
    }
  }
  return { ok: true, prs: [...byNumber.values()] };
}

const PR_DETAIL_FIELDS =
  'number,title,headRefName,baseRefName,state,mergedAt,headRefOid,mergeCommit,commits';

/** Normalise one `gh pr view/list --json PR_DETAIL_FIELDS` row. */
function toPrDetails(row: unknown): PrDetails | null {
  if (row === null || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  if (typeof r.number !== 'number') return null;
  const merge = r.mergeCommit as { oid?: unknown } | null | undefined;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    number: r.number,
    title: str(r.title),
    headRefName: str(r.headRefName),
    baseRefName: str(r.baseRefName),
    state: str(r.state),
    mergedAt: typeof r.mergedAt === 'string' && r.mergedAt !== '' ? r.mergedAt : null,
    headRefOid: typeof r.headRefOid === 'string' ? r.headRefOid : null,
    mergeCommitSha: typeof merge?.oid === 'string' ? merge.oid : null,
    commits: Array.isArray(r.commits)
      ? r.commits.flatMap((c: unknown) => {
          const oid = (c as { oid?: unknown } | null)?.oid;
          return typeof oid === 'string' && oid !== '' ? [oid] : [];
        })
      : [],
  };
}

/** Run a read-only `gh` query; `null` on any failure. */
function ghJson(args: readonly string[], cwd: string): unknown {
  try {
    return JSON.parse(
      execQuerySync(
        'gh',
        args,
        boundedExecOptions({
          cwd,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: ghQueryTimeoutMs(),
        }),
      ),
    );
  } catch {
    return null;
  }
}

/** How many merged PRs {@link defaultListMergedPrHeads} reads, newest first. */
const MERGED_PR_HEADS_LIMIT = 200;

/**
 * Default {@link ChangeSetDeps.listMergedPrHeads}: the newest
 * {@link MERGED_PR_HEADS_LIMIT} merged PRs (`gh pr list --json headRefName`).
 *
 * @param executionRoot - Repository `gh` runs in.
 * @returns The PRs, or null when `gh` failed.
 * @task T14001
 */
export async function defaultListMergedPrHeads(
  executionRoot: string,
): Promise<MergedPrHead[] | null> {
  const fields = 'number,headRefName,mergeCommit';
  const limit = String(MERGED_PR_HEADS_LIMIT);
  const args = ['pr', 'list', '--state', 'merged', '--limit', limit, '--json', fields];
  const rows = ghJson(args, executionRoot);
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((row) => {
    const pr = toPrDetails(row);
    return pr
      ? [{ number: pr.number, headRefName: pr.headRefName, mergeCommitSha: pr.mergeCommitSha }]
      : [];
  });
}

/**
 * Default {@link ChangeSetDeps.viewPr}: `gh pr view <n>`.
 *
 * @param prNumber - PR to view.
 * @param executionRoot - Repository `gh` runs in.
 * @returns The PR's base, state, merge commit and commits, or null when `gh` failed.
 * @task T12624
 */
export async function defaultViewPr(
  prNumber: number,
  executionRoot: string,
): Promise<PrDetails | null> {
  return toPrDetails(
    ghJson(['pr', 'view', String(prNumber), '--json', PR_DETAIL_FIELDS], executionRoot),
  );
}

/** A PR GitHub associates with a commit. */
export interface CommitPr {
  /** PR number. */
  number: number;
  /** Merge time, or null when the PR has not merged. */
  mergedAt: string | null;
  /** Branch the PR merged (or will merge) into. */
  baseRefName: string;
  /** The PR's merge commit, when GitHub reports one. */
  mergeCommitSha?: string | null;
}

/**
 * The PRs GitHub associates with a commit
 * (`GET /repos/{owner}/{repo}/commits/<sha>/pulls`): the merged PR that
 * introduced it to the default branch, or — for a commit a squash or rebase
 * merge rewrote — the PRs it was pushed in, whatever they cite (T12959
 * review). Candidates only: a caller checks that a PR carries the commit.
 * Read-only.
 *
 * @param sha - The commit.
 * @param executionRoot - Repository `gh` runs in.
 * @returns The PRs; empty when GitHub has none, or does not know the commit
 *   (never pushed: HTTP 422); null when the lookup failed (`gh` missing,
 *   unauthenticated, unreachable or timed out), which is not "no PRs".
 * @task T12959
 */
export async function defaultListPrsForCommit(
  sha: string,
  executionRoot: string,
): Promise<CommitPr[] | null> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return [];
  const { isGhCliAvailable } = await import('../release/github-pr.js');
  if (!isGhCliAvailable()) return null;
  let out: string;
  try {
    out = execQuerySync(
      'gh',
      [
        'api',
        `repos/{owner}/{repo}/commits/${sha}/pulls`,
        '--jq',
        '[.[] | {number, mergedAt: .merged_at, baseRefName: .base.ref, mergeCommitSha: .merge_commit_sha}]',
      ],
      boundedExecOptions({
        cwd: executionRoot,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: ghQueryTimeoutMs(),
      }),
    );
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '');
    // GitHub answers 422 for a commit it has never seen: no PR carries it.
    return /HTTP 422|No commit found/i.test(stderr) ? [] : null;
  }
  let rows: unknown;
  try {
    rows = JSON.parse(out);
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((row: unknown) => {
    const r = (row ?? {}) as Record<string, unknown>;
    return typeof r.number === 'number'
      ? [
          {
            number: r.number,
            mergedAt: typeof r.mergedAt === 'string' && r.mergedAt !== '' ? r.mergedAt : null,
            baseRefName: typeof r.baseRefName === 'string' ? r.baseRefName : '',
            mergeCommitSha:
              typeof r.mergeCommitSha === 'string' && r.mergeCommitSha !== ''
                ? r.mergeCommitSha
                : null,
          },
        ]
      : [];
  });
}

/**
 * The one merged PR GitHub associates with every recorded implemented commit
 * (T13643), or null when there is none, more than one, no commit atom, or the
 * lookup failed. A candidate only: the caller verifies it like `--pr`.
 */
async function commitCarrierPr(
  task: ChangeSetTask,
  root: string,
  list: NonNullable<ChangeSetDeps['listPrsForCommit']>,
): Promise<number | null> {
  const shas = (task.verification?.evidence?.implemented?.atoms ?? []).flatMap((a) =>
    a.kind === 'commit' ? [a.sha] : [],
  );
  let common: number[] | null = null;
  for (const sha of shas) {
    const rows = await list(sha, root);
    if (rows === null) return null;
    const merged = rows.filter((pr) => pr.mergedAt !== null).map((pr) => pr.number);
    common = common === null ? merged : common.filter((n) => merged.includes(n));
  }
  return common?.length === 1 ? (common[0] ?? null) : null;
}

/** Default {@link ChangeSetDeps.findPrByHead}: `gh pr list --head <branch> --state all`. */
async function defaultFindPrByHead(
  branch: string,
  executionRoot: string,
): Promise<PrDetails | null> {
  const rows = ghJson(
    ['pr', 'list', '--head', branch, '--state', 'all', '--json', PR_DETAIL_FIELDS, '--limit', '10'],
    executionRoot,
  );
  if (!Array.isArray(rows)) return null;
  const prs = rows.map(toPrDetails).filter((p): p is PrDetails => p !== null);
  return prs.find((p) => p.state === 'MERGED') ?? prs[0] ?? null;
}

/** Default PR verification: the existing `pr:` provenance code, persisting nothing. */
async function defaultResolvePr(prNumber: number, roots: EvidenceRoots): Promise<PrAtomResolution> {
  const { resolvePrEvidenceAtom } = await import('../release/pr-evidence.js');
  const { loadProjectContext } = await import('../agents/variable-substitution.js');
  const ctx = loadProjectContext(roots.storeRoot);
  return resolvePrEvidenceAtom(prNumber, roots, {
    projectContext: ctx.loaded ? ctx.context : null,
    readOnly: true,
  });
}

/** Default attached-docs reader: the same read model `cleo docs list --task` uses. */
async function defaultListTaskDocs(storeRoot: string, taskId: string): Promise<TaskDocRef[]> {
  const { createDocsReadModel } = await import('../docs/docs-read-model.js');
  const model = createDocsReadModel(storeRoot);
  try {
    const docs = await model.resolveByOwner(taskId);
    return docs.map((doc) => ({ id: doc.id, slug: doc.slug, sha256: doc.sha256 }));
  } finally {
    model.close();
  }
}

/** Default decision reader: decisions whose context task, or brain link, is this task. */
async function defaultListTaskDecisions(storeRoot: string, taskId: string): Promise<string[]> {
  const { getBrainDb } = await import('../store/memory-sqlite.js');
  const { eq } = await import('drizzle-orm');
  const { brainDecisions } = await import('../store/schema/memory-schema.js');
  const db = await getBrainDb(storeRoot);
  const rows = await db
    .select()
    .from(brainDecisions)
    .where(eq(brainDecisions.contextTaskId, taskId))
    .all();
  const { getLinkedDecisions } = await import('../memory/brain-links.js');
  const linked = await getLinkedDecisions(storeRoot, taskId).catch(() => []);
  const ids = new Set<string>();
  for (const row of [...rows, ...linked]) {
    const state = (row as { confirmationState?: string | null }).confirmationState ?? '';
    if (state === 'accepted' || state === 'proposed') ids.add(row.id);
  }
  return [...ids].sort();
}

/**
 * Locate the stored bytes of an attached doc, as a store-relative path the
 * `files:` validator can hash: the content-addressed blob, else the
 * attachment store copy.
 */
function locateDocBytes(storeRoot: string, sha256: string): string | null {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  // T13496: the attachment store first — where `cleo docs fetch` resolves a
  // task's attached doc — so the planned files: path names the same file the
  // agent reads. The blob store holds the same bytes for canonical docs and is
  // the fallback.
  const dir = join('.cleo', 'attachments', 'sha256', sha256.slice(0, 2));
  try {
    const hit = readdirSync(join(storeRoot, dir)).find(
      (name) => name === sha256.slice(2) || name.startsWith(`${sha256.slice(2)}.`),
    );
    if (hit) return join(dir, hit);
  } catch {
    // no attachment store entry for this digest
  }
  const blob = join('.cleo', 'blobs', 'blobs', sha256);
  return existsSync(join(storeRoot, blob)) ? blob : null;
}

function emptyChangeSet(root: string, rootSource: ChangeSetRootSource): TaskChangeSet {
  return {
    source: 'none',
    executionRoot: root,
    rootSource,
    files: [],
    deletedFiles: [],
    docs: [],
    decisions: [],
    candidates: [],
    implementedEvidence: null,
    blockers: [],
    warnings: [],
  };
}

/** `a;b` separators and `,` inside a files list cannot be carried by the atom grammar. */
function atomSafe(text: string): string {
  return text.replace(/[;\n]/g, ',').trim();
}

/** First-parent name-status of a merge (or squash) commit. */
function mergeCommitChanges(root: string, sha: string): { files: string[]; deleted: string[] } {
  return parseNameStatus(
    git(root, [
      'diff-tree',
      '--root',
      '--no-commit-id',
      '-r',
      '--name-status',
      '--no-renames',
      '--diff-merges=first-parent',
      sha,
    ]) ?? '',
  );
}

function hasCommit(root: string, sha: string | null): boolean {
  return sha !== null && git(root, ['cat-file', '-e', `${sha}^{commit}`]) !== null;
}

/** Upper bound on the one `git fetch origin` a change-set derivation may run (T14850). */
const FETCH_ORIGIN_TIMEOUT_MS = 30_000;

/** The default {@link ChangeSetDeps.fetchOrigin}: `git fetch --quiet origin`, no prompts, at most 30 s. */
export function fetchOriginDefault(root: string): boolean {
  return git(root, ['fetch', '--quiet', 'origin'], FETCH_ORIGIN_TIMEOUT_MS) !== null;
}

/** Fetch state shared by every PR of one derivation, so origin is fetched at most once per run (T14850). */
interface FetchOnce {
  done: boolean;
  ok: boolean;
}

const fetchRuns = new WeakMap<object, FetchOnce>();

/** The fetch state of this derivation; the deps object is created once per {@link deriveTaskChangeSet}. */
function fetchOnceFor(deps: object): FetchOnce {
  let state = fetchRuns.get(deps);
  if (state === undefined) {
    state = { done: false, ok: false };
    fetchRuns.set(deps, state);
  }
  return state;
}

/**
 * Whether `sha` is in the local object store, fetching origin once first when
 * it is not (T14850): right after `gh pr merge` the merge commit exists only
 * on the remote, so a fresh `cleo done --pr` would block on it every time.
 * A fetch that fails or still lacks the commit leaves the caller's blocker.
 */
function hasCommitAfterFetch(
  root: string,
  sha: string | null,
  deps: Pick<ChangeSetDeps, 'fetchOrigin'>,
): boolean {
  if (hasCommit(root, sha)) return true;
  if (sha === null) return false;
  const state = fetchOnceFor(deps);
  if (!state.done) {
    state.done = true;
    state.ok = (deps.fetchOrigin ?? fetchOriginDefault)(root);
    // An injected fetch can also make a missing commit available.
    clearQueryCache();
  }
  return state.ok && hasCommit(root, sha);
}

/** A GitHub revert PR: `Revert "…"` by default, `revert:` by convention. */
function isRevertTitle(title: string): boolean {
  return /^revert\b/i.test(title.trim());
}

/**
 * The task's PR merged into another branch — a stacked PR. Its merge commit
 * is on that branch, not on the default branch, so `pr:` provenance cannot
 * attribute it. Once the base branch's own PR has merged to the default
 * branch AND its head contains the stacked merge, the task is attributed to
 * that base merge commit via `commit:` + the stacked PR's surviving files;
 * otherwise a `pr-stacked` blocker names the base branch and its PR.
 */
async function deriveStackedChangeSet(
  cs: TaskChangeSet,
  taskId: string,
  root: string,
  pr: PrDetails,
  defaultBranch: string,
  findPrByHead: NonNullable<ChangeSetDeps['findPrByHead']>,
  deps: Pick<ChangeSetDeps, 'fetchOrigin'>,
): Promise<true> {
  const baseRef = pr.baseRefName;
  const basePr = await findPrByHead(baseRef, root);
  const baseLanded =
    basePr !== null && basePr.state === 'MERGED' && basePr.baseRefName === defaultBranch;
  // T14850: fetch origin once when a commit the stacked path reads is not local yet.
  const local = (sha: string | null): boolean => hasCommitAfterFetch(root, sha, deps);
  if (baseLanded && local(pr.mergeCommitSha) && local(basePr.headRefOid)) {
    const contained =
      git(root, [
        'merge-base',
        '--is-ancestor',
        pr.mergeCommitSha as string,
        basePr.headRefOid as string,
      ]) !== null;
    const baseMerge = basePr.mergeCommitSha;
    if (contained && baseMerge !== null && local(baseMerge)) {
      // T12671/T12672: a component PR its integration PR landed is NOT
      // stacked — the integration PR is the provenance and CI, the component
      // PR the task link and the change (only its surviving files).
      const { files, deleted } = componentLandedChanges(
        root,
        pr.mergeCommitSha as string,
        baseMerge,
      );
      if (files.length > 0 || deleted.length > 0) {
        cs.mergeState = 'merged';
        cs.source = 'pr';
        cs.prNumber = basePr.number;
        cs.componentPrNumber = pr.number;
        cs.mergeCommitSha = baseMerge;
        cs.files = files;
        cs.deletedFiles = deleted;
        cs.implementedEvidence = componentEvidence(pr.number, basePr.number, files, deleted);
        return true;
      }
    }
  }
  cs.stackedOn = { baseRef, ...(basePr ? { basePrNumber: basePr.number } : {}) };
  // Merged into another branch is not merged to the default branch until that
  // branch's own PR lands it (the component path above).
  cs.mergeState = 'unmerged';
  const baseState =
    basePr === null
      ? `no PR has ${baseRef} as its head`
      : `its PR #${basePr.number} is ${basePr.state.toLowerCase()} into ${basePr.baseRefName || 'unknown'}`;
  const settled = basePr !== null && basePr.state === 'MERGED';
  cs.source = 'pr';
  cs.blockers.push(
    blocker(
      'pr-stacked',
      `PR #${pr.number} merged into ${baseRef}, not ${defaultBranch}; ${baseState}.`,
      settled ? `cleo done ${taskId} --plan --pr ${basePr.number}` : `cleo done ${taskId} --plan`,
      settled
        ? `PR #${basePr.number} is where ${baseRef} merged, but its head does not contain PR #${pr.number}'s merge; name the PR that carried the work to ${defaultBranch}.`
        : basePr !== null
          ? `Re-plan after PR #${basePr.number} (${baseRef}) merges into ${defaultBranch}.`
          : `Re-plan after ${baseRef} reaches ${defaultBranch} through its own PR.`,
    ),
  );
  return true;
}

/** The PR-path I/O, defaults resolved. */
type PrDeps = Required<
  Pick<ChangeSetDeps, 'listMergedPrs' | 'resolvePr' | 'viewPr' | 'findPrByHead'>
> &
  Pick<ChangeSetDeps, 'landing' | 'fetchOrigin'>;

/**
 * A PR that did not itself land on the default branch — closed by hand after
 * a `git merge --no-ff` into an integration branch, marked merged by GitHub
 * when its commits reached the base (its "merge commit" then sits inside the
 * integration branch), stacked, or rebased into the batch — is followed to
 * the integration PR whose merge landed its commits (T12710). The component
 * stays the task link and its surviving files the change; the integration PR
 * is the provenance and the CI. Returns false (leaving a warning when the
 * follow was refused) so the caller's own path decides.
 */
async function followComponentLanding(
  cs: TaskChangeSet,
  root: string,
  detail: PrDetails | null,
  defaultRef: string | null,
  landing: ComponentLandingDeps | undefined,
): Promise<boolean> {
  if (!detail || !defaultRef || !detail.commits?.length || detail.state === 'OPEN') return false;
  const defaultBranch = defaultRef.replace(/^origin\//, '');
  const merge = detail.mergeCommitSha;
  const direct =
    detail.state === 'MERGED' &&
    detail.baseRefName === defaultBranch &&
    merge !== null &&
    hasCommit(root, merge) &&
    landingCommitOn(root, merge, defaultRef) === merge;
  if (direct) return false;
  const found = await findComponentLanding(root, { ...detail, body: '' }, defaultRef, landing);
  if (found === null) return false;
  if (!found.ok) {
    cs.warnings.push(`PR #${detail.number} was not followed to an integration PR: ${found.reason}`);
    return false;
  }
  cs.source = 'pr';
  cs.mergeState = 'merged';
  cs.prNumber = found.landing.number;
  cs.componentPrNumber = detail.number;
  cs.mergeCommitSha = found.landing.mergeCommitSha;
  cs.files = found.files;
  cs.deletedFiles = found.deleted;
  cs.implementedEvidence = componentEvidence(
    detail.number,
    found.landing.number,
    found.files,
    found.deleted,
  );
  return true;
}

/** Candidate numbers after the declared-files and own-branch narrowing rules. */
async function narrowCandidates(
  numbers: number[],
  cs: TaskChangeSet,
  task: ChangeSetTask,
  roots: EvidenceRoots,
  resolvePr: NonNullable<ChangeSetDeps['resolvePr']>,
  resolved: Map<number, PrAtomResolution>,
): Promise<number[]> {
  let out = numbers;
  if (out.length > 1 && task.files?.length) {
    for (const n of out) resolved.set(n, await resolvePr(n, roots));
    const intersecting = out.filter((n) => {
      const r = resolved.get(n);
      return r?.ok === true && diffIntersectsAc(r.changedPaths, task.files ?? []);
    });
    if (intersecting.length > 0) out = intersecting;
  }
  if (out.length > 1) {
    // A PR merged FROM the task's own branch (`task/<id>` or `task/<id>-…`)
    // is the task's PR; an integration PR that merely lists the id in its body
    // is not. Deterministic by branch convention, never by wording.
    const own = cs.candidates.filter(
      (c) =>
        out.includes(c.prNumber) &&
        (c.headRefName === `task/${task.id}` || c.headRefName.startsWith(`task/${task.id}-`)),
    );
    // D11151: several own-branch PRs are all the task's; the integration PRs
    // that merely list the id drop out either way.
    if (own.length >= 1) out = own.map((c) => c.prNumber).sort((a, b) => a - b);
  }
  return out;
}

/**
 * Step 1 — a merged PR that cites the task. Returns `true` when the PR path
 * decided the outcome (a change set or a blocker), `false` to fall through.
 * A PR the `pr:` validator refuses leaves a `pr-unverified` blocker and
 * returns `false`, so the caller can still try the task branch.
 */
async function derivePrChangeSet(
  cs: TaskChangeSet,
  input: DeriveChangeSetInput,
  roots: EvidenceRoots,
  deps: PrDeps,
): Promise<boolean> {
  const { task } = input;
  const root = roots.executionRoot;
  const listed = await deps.listMergedPrs(task.id, root);
  if (!listed.ok) {
    cs.warnings.push(`Merged-PR discovery skipped: ${listed.reason}`);
    cs.prDiscoveryFailed = true;
    cs.mergeState = 'unknown';
  }
  const citing = await declaringPrs(
    (listed.ok ? listed.prs : []).filter((pr) =>
      citesTask(`${pr.title}\n${pr.body}\n${pr.headRefName}`, task.id),
    ),
    cs,
    input,
    roots,
    deps.resolvePr,
  );
  const reverts = citing.filter((pr) => isRevertTitle(pr.title));
  const originals = citing.filter((pr) => !isRevertTitle(pr.title));
  cs.candidates = originals.map((pr) => ({
    prNumber: pr.number,
    title: pr.title,
    headRefName: pr.headRefName,
  }));
  let numbers =
    input.prNumber !== undefined
      ? [input.prNumber]
      : originals.map((pr) => pr.number).sort((a, b) => a - b);
  if (numbers.length === 0) return false;

  const resolved = new Map<number, PrAtomResolution>();
  numbers = await narrowCandidates(numbers, cs, task, roots, deps.resolvePr, resolved);
  const ownBranch = (n: number): boolean => {
    const head = cs.candidates.find((c) => c.prNumber === n)?.headRefName ?? '';
    return head === `task/${task.id}` || head.startsWith(`task/${task.id}-`);
  };
  // T13785: a PR that also cites a done child is the parent's work, split
  // across that child (VidaPeps T1305: six child PRs cite the parent).
  const childPr = (n: number): boolean => {
    const pr = originals.find((o) => o.number === n);
    const text = pr ? `${pr.title}\n${pr.body}\n${pr.headRefName}` : '';
    return text !== '' && (input.doneChildIds ?? []).some((id) => citesTask(text, id));
  };
  // D11151: a task shipped across several of its OWN PRs (every candidate
  // merged from task/<id> or task/<id>-…, or citing a done child, T13785)
  // records one implemented attempt per PR. Candidates that merely mention the
  // id stay ambiguous.
  if (
    numbers.length > 1 &&
    input.prNumber === undefined &&
    numbers.every((n) => ownBranch(n) || childPr(n))
  ) {
    return deriveMultiPrChangeSet(
      cs,
      numbers,
      { originals, reverts, resolved },
      input,
      roots,
      deps,
    );
  }
  if (numbers.length > 1) {
    const list = numbers.map((n) => `#${n}`).join(', ');
    cs.blockers.push(
      blocker(
        'pr-ambiguous',
        `${numbers.length} merged PRs cite ${task.id} (${list}) and declared task files do not narrow them to one.`,
        `cleo done ${task.id} --plan --pr ${numbers[0]}`,
        `Name the PR that implements ${task.id}; candidates: ${list}.`,
      ),
    );
    return true;
  }

  return deriveOnePr(
    cs,
    numbers[0] as number,
    { originals, reverts, resolved },
    input,
    roots,
    deps,
  );
}

/** Discovery facts one PR's derivation needs. */
interface PrDiscovery {
  originals: MergedPrSummary[];
  reverts: MergedPrSummary[];
  resolved: Map<number, PrAtomResolution>;
}

/**
 * D11151: derive every own-branch PR of the task in merge order. The latest is
 * the primary change set; the others become {@link TaskChangeSet.additionalPrs},
 * each recorded as its own `implemented` attempt. Any PR's blocker blocks.
 */
async function deriveMultiPrChangeSet(
  cs: TaskChangeSet,
  numbers: number[],
  discovery: PrDiscovery,
  input: DeriveChangeSetInput,
  roots: EvidenceRoots,
  deps: PrDeps,
): Promise<boolean> {
  const ordered = [...numbers].sort((a, b) => a - b);
  const parts: TaskChangeSet[] = [];
  for (const n of ordered) {
    const part = emptyChangeSet(cs.executionRoot, cs.rootSource);
    part.candidates = cs.candidates;
    await deriveOnePr(part, n, discovery, input, roots, deps);
    parts.push(part);
  }
  const primary = parts[parts.length - 1]!;
  Object.assign(cs, { ...primary, candidates: cs.candidates });
  cs.blockers = parts.flatMap((p) => p.blockers);
  cs.warnings = [...cs.warnings, ...parts.flatMap((p) => p.warnings)];
  cs.additionalPrs = parts.slice(0, -1).map((p) => ({
    prNumber: p.prNumber as number,
    ...(p.mergeCommitSha ? { mergeCommitSha: p.mergeCommitSha } : {}),
    files: p.files,
    deletedFiles: p.deletedFiles,
    implementedEvidence: p.implementedEvidence,
  }));
  return true;
}

/**
 * `implemented` evidence for a component PR landed by an integration PR:
 * its surviving files, or — when it only deleted files, which have no bytes
 * to hash — a note naming the deletions (T12689; `pr:` records them).
 */
function componentEvidence(
  component: number,
  integration: number,
  files: readonly string[],
  deleted: readonly string[],
): string {
  const pr = `pr:${component}@${integration}`;
  return files.length > 0
    ? `${pr};files:${files.join(',')}`
    : `${pr};note:${atomSafe(`Component PR #${component} only deleted: ${deleted.join(', ')}`)}`;
}

/**
 * Whether a merged PR came from the task's own branch (T13463). A failed
 * lookup answers no: the review doc stays the research task's artifact.
 */
async function hasOwnBranchMergedPr(
  taskId: string,
  root: string,
  listMergedPrs: NonNullable<ChangeSetDeps['listMergedPrs']>,
): Promise<boolean> {
  const listed = await listMergedPrs(taskId, root);
  return listed.ok && listed.prs.some((pr) => isOwnBranch(pr.headRefName, taskId));
}

/** A PR merged from the task's own branch (`task/<id>` or `task/<id>-…`). */
function isOwnBranch(headRefName: string, taskId: string): boolean {
  return headRefName === `task/${taskId}` || headRefName.startsWith(`task/${taskId}-`);
}

/**
 * The component PRs an integration PR landed for this task (T12672): merged
 * PRs citing the task whose base is the integration PR's head branch and
 * whose merge commit its final head contains. Own-branch components win over
 * ones that merely mention the id; newest first.
 */
async function landedComponents(
  integration: PrDetails,
  discovery: PrDiscovery,
  taskId: string,
  root: string,
  viewPr: NonNullable<ChangeSetDeps['viewPr']>,
): Promise<PrDetails[]> {
  const found: PrDetails[] = [];
  for (const candidate of discovery.originals) {
    if (candidate.number === integration.number) continue;
    const view = await viewPr(candidate.number, root);
    if (
      view?.state === 'MERGED' &&
      view.baseRefName === integration.headRefName &&
      hasCommit(root, view.mergeCommitSha) &&
      hasCommit(root, integration.headRefOid) &&
      git(root, [
        'merge-base',
        '--is-ancestor',
        view.mergeCommitSha as string,
        integration.headRefOid as string,
      ]) !== null
    ) {
      found.push(view);
    }
  }
  const own = found.filter((c) => isOwnBranch(c.headRefName, taskId));
  return (own.length > 0 ? own : found).sort((a, b) => b.number - a.number);
}

/**
 * Change set for an integration PR through its component PR(s): the newest
 * is primary, each earlier one its own implemented attempt (D11151). Files
 * are the component's surviving files, narrowed to declared task files.
 */
function deriveComponentChangeSet(
  cs: TaskChangeSet,
  components: readonly PrDetails[],
  integrationMerge: string,
  task: ChangeSetTask,
): true {
  const root = cs.executionRoot;
  const integration = cs.prNumber as number;
  const declared = task.files ?? [];
  const attempts = components.map((c) => {
    const { files, deleted } = componentLandedChanges(
      root,
      c.mergeCommitSha as string,
      integrationMerge,
    );
    const own = declared.length > 0 ? files.filter((f) => diffIntersectsAc([f], declared)) : [];
    const kept = own.length > 0 ? own : files;
    return {
      prNumber: c.number,
      mergeCommitSha: integrationMerge,
      files: kept,
      deletedFiles: deleted,
      implementedEvidence:
        kept.length > 0 || deleted.length > 0
          ? componentEvidence(c.number, integration, kept, deleted)
          : null,
    };
  });
  const [primary, ...earlier] = attempts;
  if (!primary) return true;
  cs.componentPrNumber = primary.prNumber;
  cs.files = primary.files;
  cs.deletedFiles = primary.deletedFiles;
  cs.implementedEvidence = primary.implementedEvidence;
  const extra = earlier.filter((a) => a.implementedEvidence !== null).reverse();
  if (extra.length > 0) cs.additionalPrs = extra;
  if (primary.implementedEvidence === null) {
    cs.blockers.push(
      blocker(
        'no-change-set',
        `Component PR #${primary.prNumber}'s change leaves no surviving file in PR #${integration}'s merge commit.`,
        `cleo verify ${task.id} --gate implemented --evidence "pr:${primary.prNumber}@${integration};files:<a file it changed>"`,
        'The implemented gate needs files evidence for an artifact the component PR changed.',
      ),
    );
  }
  return true;
}

/** Derive the change set of one chosen PR (revert, stacked, provenance, merge files). */
async function deriveOnePr(
  cs: TaskChangeSet,
  prNumber: number,
  discovery: PrDiscovery,
  input: DeriveChangeSetInput,
  roots: EvidenceRoots,
  deps: PrDeps,
): Promise<boolean> {
  const { task } = input;
  const root = roots.executionRoot;
  const { originals, reverts, resolved } = discovery;
  cs.prNumber = prNumber;
  const original = originals.find((pr) => pr.number === prNumber);
  // T12656 review: a PR discovery listed is merged (the query is --state
  // merged) — whatever the pr: check later says about its CI.
  if (original) cs.mergeState = 'merged';
  const revert = reverts.find(
    (r) =>
      r.number !== prNumber &&
      (r.mergedAt && original?.mergedAt ? r.mergedAt > original.mergedAt : r.number > prNumber),
  );
  if (revert) {
    cs.source = 'pr';
    cs.blockers.push(
      blocker(
        'pr-reverted',
        `PR #${prNumber} was reverted by PR #${revert.number} ("${revert.title}"); its change is not on the default branch.`,
        `cleo done ${task.id} --plan --pr <the PR that re-landed the work>`,
        'A reverted PR cannot prove the task is implemented; name the PR that re-landed it.',
      ),
    );
    return true;
  }

  const defaultRef = resolveOriginDefault(root);
  const defaultBranch = defaultRef?.replace(/^origin\//, '') ?? null;
  const detail = await deps.viewPr(prNumber, root);
  if (!original) {
    cs.mergeState = detail ? (detail.state === 'MERGED' ? 'merged' : 'unmerged') : 'unknown';
  }
  if (detail && defaultBranch && detail.baseRefName && detail.baseRefName !== defaultBranch) {
    await deriveStackedChangeSet(cs, task.id, root, detail, defaultBranch, deps.findPrByHead, deps);
    // T12710: a stacked component whose base PR never landed it (closed, or
    // merged elsewhere) may still have landed through an integration PR.
    if (
      cs.stackedOn !== undefined &&
      (await followComponentLanding(cs, root, detail, defaultRef, deps.landing))
    ) {
      cs.blockers = cs.blockers.filter((b) => b.code !== 'pr-stacked');
      delete cs.stackedOn;
    }
    return true;
  }
  if (await followComponentLanding(cs, root, detail, defaultRef, deps.landing)) return true;

  const pr = resolved.get(prNumber) ?? (await deps.resolvePr(prNumber, roots));
  if (!pr.ok) {
    cs.source = 'pr';
    const gitRoot = pr.codeName === 'E_EVIDENCE_GIT_ROOT';
    cs.blockers.push(
      blocker(
        gitRoot ? 'git-root' : 'pr-unverified',
        `PR #${prNumber} cannot serve as evidence: ${pr.reason}`,
        gitRoot
          ? createTaskCommandContext(roots.storeRoot, '<path to the repository>').cleoHere(
              `cleo done ${task.id} --plan`,
            )
          : pr.codeName === 'E_EVIDENCE_TESTS_FAILED'
            ? `gh pr checks ${prNumber}`
            : `gh pr view ${prNumber} --json state,baseRefName,mergeCommit`,
        gitRoot
          ? 'Declare the repository the evidence is about.'
          : 'The existing pr: provenance check refused this PR. The task branch diff is used instead when the branch still exists; otherwise resolve the reason it names.',
        pr.codeName,
      ),
    );
    return gitRoot;
  }

  cs.source = 'pr';
  cs.mergeCommitSha = pr.mergeCommitSha;
  const head = pr.headRefOid ?? detail?.headRefOid;
  if (head) cs.prHeadSha = head;
  // T14850: one `git fetch origin` before blocking; both checks below share its result.
  const mergeCommitLocal = hasCommitAfterFetch(root, pr.mergeCommitSha, deps);
  if (mergeCommitLocal && detail && !isOwnBranch(detail.headRefName, task.id)) {
    // T12672: an integration PR records its component's files, not its own.
    const components = await landedComponents(detail, discovery, task.id, root, deps.viewPr);
    if (components.length > 0) {
      return deriveComponentChangeSet(cs, components, pr.mergeCommitSha, task);
    }
  }
  if (!mergeCommitLocal) {
    cs.blockers.push(
      blocker(
        'merge-commit-missing',
        `Merge commit ${pr.mergeCommitSha.slice(0, 12)} of PR #${prNumber} is not in the local object store even after \`git fetch origin\`, so its files cannot be read.`,
        `git -C ${shellQuote(root)} fetch origin`,
        'Evidence bytes are read from the merge commit, never from the working tree.',
      ),
    );
    return true;
  }
  const { files, deleted } = mergeCommitChanges(root, pr.mergeCommitSha);
  const prPaths = new Set(pr.changedPaths);
  cs.files = prPaths.size > 0 ? files.filter((p) => prPaths.has(p)) : files;
  // A PR shared by several tasks (batch `--pr`): each task's files: evidence
  // names only the files it declared, when any of them is in the PR.
  const declared = task.files ?? [];
  if (declared.length > 0) {
    const own = cs.files.filter((f) => diffIntersectsAc([f], declared));
    if (own.length > 0) cs.files = own;
  }
  cs.deletedFiles = deleted;
  if (cs.files.length === 0) {
    cs.blockers.push(
      blocker(
        'no-change-set',
        `PR #${prNumber}'s merge commit leaves no surviving changed file to hash (deleted: ${deleted.length}).`,
        `cleo verify ${task.id} --gate implemented --evidence "pr:${prNumber};files:<a file the PR changed>"`,
        'The implemented gate needs files evidence for an artifact the PR changed.',
      ),
    );
    return true;
  }
  cs.implementedEvidence = `pr:${prNumber};files:${cs.files.join(',')}`;
  return true;
}

/** Step 2 — the unmerged task branch or worktree. */
/**
 * The paths a branch's own commits changed since `baseRef` (T14191): its
 * first-parent, non-merge commits, plus what its own merge commits added
 * beyond every parent. A merge of the default branch into the task branch
 * (GitHub's "update branch") brings the default branch's commits in through
 * its second parent; when the local default-branch ref is older than that
 * merge, a merge-base diff lists them as the branch's work. They never are.
 * A conflict resolution that keeps one side changes nothing new, but one that
 * writes new content is the task's own edit, and `git diff-tree --cc` lists
 * exactly those paths.
 *
 * @returns The paths, or null when git cannot list them.
 */
function branchOwnPaths(root: string, baseRef: string, ref: string): Set<string> | null {
  const range = `${baseRef}..${ref}`;
  const commits = git(root, [
    'log',
    '--first-parent',
    '--no-merges',
    '--no-renames',
    '--format=',
    '--name-only',
    range,
  ]);
  const merges = git(root, ['rev-list', '--first-parent', '--merges', range]);
  if (commits === null || merges === null) return null;
  const paths = new Set(commits.split('\n').filter(Boolean));
  for (const merge of merges.split('\n').filter(Boolean)) {
    const edited = git(root, ['diff-tree', '--cc', '-r', '--name-only', '--no-commit-id', merge]);
    if (edited === null) return null;
    for (const path of edited.split('\n').filter(Boolean)) paths.add(path);
  }
  return paths;
}

/**
 * Refuse tracked edits in the evidence checkout, allowing untracked worktree-include files.
 *
 * The remedy depends on what `implemented` cites. On the task's own branch the
 * edits may be committed: the new tip becomes the change set. When it cites
 * work that already landed (a merged PR or a landed commit), a local commit on
 * top still passes the ancestry check, so the tools would measure unreviewed
 * edits; the edits must be stashed or restored instead (T14523).
 *
 * @param root - Checkout where evidence tools run.
 * @param landed - True when the evidence cites a merged PR or a landed commit.
 * @returns The dirty-tree refusal when git reports tracked edits, otherwise null.
 * @example
 * const refusal = dirtyTreeBlocker('/path/to/checkout', true);
 */
export function dirtyTreeBlocker(root: string, landed = false): DonePlanBlocker | null {
  if (!git(root, ['status', '--porcelain', '--untracked-files=no'])) return null;
  const message = `${root} has uncommitted tracked changes; evidence must describe a commit.`;
  if (landed)
    return blocker(
      'dirty-tree',
      message,
      `git -C ${shellQuote(root)} stash push -m "unreviewed edits"`,
      'Stash (or git restore) the edits: the evidence cites reviewed, landed work, and a local commit on top would let the tools measure unreviewed edits.',
    );
  return blocker(
    'dirty-tree',
    message,
    `git -C ${shellQuote(root)} commit -am "<message>"`,
    'Commit (or stash) the changes so the recorded commit is the code under test.',
  );
}

function deriveBranchChangeSet(cs: TaskChangeSet, taskId: string): boolean {
  const root = cs.executionRoot;
  const current = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  let headRef: string | null = null;
  if (current && current !== 'HEAD' && citesTask(current, taskId)) headRef = 'HEAD';
  else if (git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/task/${taskId}`]) !== null)
    headRef = `task/${taskId}`;
  if (headRef === null) return false;

  const resolvedBase = resolveDefaultBranchRef(root);
  if (resolvedBase === null) {
    cs.warnings.push(
      `No ${isLocalOnlyGitRepo(root) ? 'local' : 'origin'} default branch in ${root}; the branch diff has no base.`,
    );
    return false;
  }
  const baseRef = resolvedBase.ref;
  const commitSha = git(root, ['rev-parse', headRef]);
  const mergeBase = git(root, ['merge-base', baseRef, headRef]);
  if (!commitSha || !mergeBase || commitSha === mergeBase) return false;

  const diff = parseNameStatus(
    git(root, ['diff', '--name-status', '--no-renames', mergeBase, commitSha]) ?? '',
  );
  // T14191: only what the branch's own commits changed, never the default
  // branch's commits a later merge brought in past a stale base ref.
  const own = branchOwnPaths(root, baseRef, commitSha);
  const files = own === null ? diff.files : diff.files.filter((f) => own.has(f));
  const deleted = own === null ? diff.deleted : diff.deleted.filter((f) => own.has(f));
  // A branch whose only commits are merges of the default branch has no work.
  if (own !== null && files.length === 0 && deleted.length === 0) return false;
  cs.source = 'branch';
  cs.headRef = headRef;
  cs.baseRef = baseRef;
  cs.baseRefMode = resolvedBase.mode;
  cs.baseRefReason = resolvedBase.reason;
  if (resolvedBase.mode === 'local') cs.mergeState = 'unmerged';
  cs.mergeBase = mergeBase;
  cs.commitSha = commitSha;
  cs.files = files;
  cs.deletedFiles = deleted;
  // T14059: a root checked out at the commit by another ref (detached at the
  // task branch's tip) is the tree the tools measure, so it must be clean too.
  if (headRef === 'HEAD' || git(root, ['rev-parse', 'HEAD']) === commitSha) {
    const dirty = dirtyTreeBlocker(root);
    if (dirty) cs.blockers.push(dirty);
  }
  cs.implementedEvidence =
    files.length > 0
      ? `commit:${commitSha};files:${files.join(',')}`
      : `commit:${commitSha};note:${atomSafe(`removes ${deleted.length} file(s): ${deleted.join(' ')}`)}`;
  return true;
}

/** What {@link taskOwnWorkPaths} found, or why it could not know. */
export type TaskOwnWork = { ok: true; paths: string[] } | { ok: false; reason: string };

/**
 * Every path a task's own work changed, whatever its evidence cites (T14001,
 * reviews of #2413), found the way the planner finds a change set:
 *
 * 1. the checked-out branch citing the task (step 2 of
 *    {@link deriveTaskChangeSet}), with its uncommitted tracked edits;
 * 2. every other local or `origin/` branch whose name cites the task
 *    (`task/`, `feat/`, `fix/`, …), diffed from its merge-base with origin's
 *    default branch;
 * 3. first-parent commits on origin's default branch whose subject cites the
 *    task, case-insensitively: merge commits of its branches, squash merges
 *    (`feat(T…): … (#n)`) and direct commits, each read first-parent;
 * 4. for a GitHub origin, recent merged PRs whose head branch cites the task
 *    ({@link defaultListMergedPrHeads}), read at their merge commits: a squash
 *    whose title does not cite it.
 *
 * It fails closed: when nothing was found but the search could not finish
 * (no origin default branch, or the GitHub lookup failed), or a commit git
 * cannot read, the answer is not ok, with the reason. A store outside git has
 * no history to search and answers no paths. An answer is reused for a
 * minute in the same process while HEAD stays put (T14006).
 *
 * @param storeRoot - CLEO store root.
 * @param taskId - Task whose work to list.
 * @param cwd - Invocation directory, which locates the task's worktree.
 * @param deps - Merged-PR discovery (tests inject; defaults to `gh`).
 * @returns The paths, or why they are unknown.
 * @task T14001
 */
export async function taskOwnWorkPaths(
  storeRoot: string,
  taskId: string,
  cwd?: string,
  deps: Pick<ChangeSetDeps, 'listMergedPrHeads'> = {},
): Promise<TaskOwnWork> {
  const { root, source } = resolveChangeSetRoot(storeRoot, taskId, cwd);
  const head = git(root, ['rev-parse', 'HEAD']);
  if (head === null) return { ok: true, paths: [] };
  // T14006: one search per task per checkout state, reused for a minute in
  // this process (verify asks twice; release plan asks for every task).
  // Injected discovery (tests) always searches afresh.
  if (deps.listMergedPrHeads !== undefined) return searchOwnWork(root, source, taskId, deps);
  const key = `${root}\0${taskId}\0${head}`;
  const now = Date.now();
  const hit = ownWorkCache.get(key);
  if (hit && now - hit.at < OWN_WORK_TTL_MS) return hit.work;
  const work = searchOwnWork(root, source, taskId, deps);
  ownWorkCache.set(key, { at: now, work });
  work.catch(() => ownWorkCache.delete(key));
  return work;
}

/** How long {@link taskOwnWorkPaths} reuses an answer in one process (T14006). */
const OWN_WORK_TTL_MS = 60_000;

/** {@link taskOwnWorkPaths} answers by store root, task and HEAD (T14006). */
const ownWorkCache = new Map<string, { at: number; work: Promise<TaskOwnWork> }>();

/**
 * Forget every cached {@link taskOwnWorkPaths} answer (tests).
 *
 * @task T14006
 */
export function resetTaskOwnWorkCache(): void {
  ownWorkCache.clear();
}

/** The uncached search behind {@link taskOwnWorkPaths}. */
async function searchOwnWork(
  root: string,
  source: ChangeSetRootSource,
  taskId: string,
  deps: Pick<ChangeSetDeps, 'listMergedPrHeads'>,
): Promise<TaskOwnWork> {
  const cites = (text: string): boolean => citesTask(text.toUpperCase(), taskId.toUpperCase());
  const paths = new Set<string>();
  const unreadable = (what: string): TaskOwnWork => ({
    ok: false,
    reason: `git cannot read ${what} in ${root}`,
  });
  /** Add each line of a git answer; false when git failed. */
  const add = (text: string | null): boolean => {
    if (text === null) return false;
    for (const line of text.split('\n').filter(Boolean)) paths.add(line);
    return true;
  };
  const commitFiles = (sha: string): string | null =>
    git(root, [
      'diff-tree',
      '--root',
      '--no-commit-id',
      '-r',
      '--name-only',
      '--diff-merges=first-parent',
      sha,
    ]);
  /** Nothing found and the search could not finish: unknown, so not ok. */
  const incomplete = (reason: string): TaskOwnWork =>
    paths.size > 0 ? { ok: true, paths: [...paths] } : { ok: false, reason };

  const cs = emptyChangeSet(root, source);
  if (deriveBranchChangeSet(cs, taskId)) {
    for (const path of [...cs.files, ...cs.deletedFiles]) paths.add(path);
    if (cs.headRef === 'HEAD' && !add(git(root, ['diff', '--name-only', '--no-renames', 'HEAD']))) {
      return unreadable('the uncommitted changes');
    }
  }
  const resolvedBase = resolveDefaultBranchRef(root);
  if (resolvedBase === null) {
    return incomplete(
      `${root} has no ${isLocalOnlyGitRepo(root) ? 'local' : 'origin'} default branch to search for ${taskId}'s work`,
    );
  }
  const baseRef = resolvedBase.ref;
  // Local branches and origin's (T14006: a pushed branch with no local copy).
  const refNamespaces =
    resolvedBase.mode === 'local' ? ['refs/heads'] : ['refs/heads', 'refs/remotes/origin'];
  const refs = git(root, ['for-each-ref', '--format=%(refname:short)', ...refNamespaces]);
  if (refs === null) return unreadable('its branches');
  for (const ref of refs.split('\n').filter(cites)) {
    // T14191: the branch's own commits, not a merge-base diff that a stale
    // base ref widens to the default branch's work merged into the branch.
    const own = branchOwnPaths(root, baseRef, ref);
    if (own === null) return unreadable(`the commits of ${ref}`);
    for (const path of own) paths.add(path);
  }
  const log = git(root, [
    'log',
    baseRef,
    '--first-parent',
    '-i',
    `--grep=${taskId}`,
    '--format=%H%x00%s',
  ]);
  if (log === null) return unreadable(`the history of ${baseRef}`);
  for (const [sha, subject] of log.split('\n').map((line) => line.split('\0'))) {
    if (sha && subject !== undefined && cites(subject) && !add(commitFiles(sha))) {
      return unreadable(`commit ${sha}`);
    }
  }
  // Local-only repos and non-GitHub origins have no GitHub PRs to find.
  if (
    resolvedBase.mode === 'local' ||
    !/github\.com[:/]/.test(git(root, ['remote', 'get-url', 'origin']) ?? '')
  ) {
    return { ok: true, paths: [...paths] };
  }
  const heads = await (deps.listMergedPrHeads ?? defaultListMergedPrHeads)(root);
  if (heads === null) {
    return incomplete(`the GitHub lookup of merged PRs for ${taskId} failed (gh pr list)`);
  }
  for (const pr of heads.filter((p) => cites(p.headRefName))) {
    if (!pr.mergeCommitSha || !add(commitFiles(pr.mergeCommitSha))) {
      return unreadable(`PR #${pr.number}'s merge commit (fetch origin)`);
    }
  }
  return { ok: true, paths: [...paths] };
}

/**
 * An explicit commit as the change set (T13799). A client may not name an
 * unrelated commit to dodge the change set, so the commit must exist, have a
 * parent, have landed on origin's default branch, and be tied to the task (its
 * message cites the task, or its diff touches the task's declared files); the
 * change set is then its own first-parent diff.
 * Returns whether the commit became the change set (else a blocker says why).
 */
function deriveCommitChangeSet(
  cs: TaskChangeSet,
  task: Pick<ChangeSetTask, 'id' | 'files'>,
  commit: string,
): boolean {
  const root = cs.executionRoot;
  const taskId = task.id;
  const refuse = (message: string, why: string): false => {
    cs.blockers.push(blocker('no-change-set', message, `cleo done ${taskId}`, why));
    return false;
  };
  const sha = git(root, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
  if (!sha)
    return refuse(
      `--commit ${commit} is not a commit in ${root}.`,
      'Name a commit that exists here (git fetch first).',
    );
  const parent = git(root, ['rev-parse', '--verify', '--quiet', `${sha}^1`]);
  if (!parent)
    return refuse(
      `--commit ${sha.slice(0, 12)} has no parent, so it has no diff to record.`,
      'Name the commit that made the change.',
    );
  const resolvedBase = resolveDefaultBranchRef(root);
  if (resolvedBase === null || !isAncestorCommit(root, sha, resolvedBase.ref)) {
    const targetName =
      resolvedBase?.ref ??
      (isLocalOnlyGitRepo(root) ? 'the local default branch' : "origin's default branch");
    return refuse(
      `--commit ${sha.slice(0, 12)} has not landed on ${targetName}.`,
      'Unmerged work is recorded from its task branch or PR; --commit names a commit already on the default branch.',
    );
  }
  const baseRef = resolvedBase.ref;
  const { files, deleted } = parseNameStatus(
    git(root, ['diff', '--name-status', '--no-renames', parent, sha]) ?? '',
  );
  if (files.length + deleted.length === 0)
    return refuse(
      `--commit ${sha.slice(0, 12)} changes no file.`,
      'Name the commit that made the change.',
    );
  // Tied to the task, as PR selection ties a PR: its message cites the task,
  // or its diff touches the task's declared files. Any other landed commit
  // would let a client swap in an unrelated change set (T13799 review).
  const message = git(root, ['log', '-1', '--format=%B', sha]) ?? '';
  const declared = task.files ?? [];
  if (
    !citesTask(message.toUpperCase(), taskId.toUpperCase()) &&
    !(declared.length > 0 && diffIntersectsAc([...files, ...deleted], declared))
  ) {
    return refuse(
      `--commit ${sha.slice(0, 12)} neither cites ${taskId} in its message nor touches its declared files.`,
      `Name the commit that implements ${taskId} (its message cites ${taskId}), or declare the task's files.`,
    );
  }
  // T15353: when a branch commit was landed by a --no-ff merge on the default
  // branch, mergeCommitSha records that landing commit for post-merge checks.
  const landingSha = landingCommitOn(root, sha, baseRef) ?? sha;
  if (resolvedBase.mode === 'local') {
    const revert = checkLocalRevertOnBase(root, landingSha, baseRef, taskId);
    if (!revert.ok) {
      return refuse(
        `Could not verify revert status of ${landingSha.slice(0, 12)} on ${baseRef}.`,
        'Ensure git log succeeds on the local default branch and retry.',
      );
    }
    if (revert.revertedBy !== null) {
      return refuse(
        `--commit ${sha.slice(0, 12)} (landed via ${landingSha.slice(0, 12)}) was reverted on ${baseRef} by ${revert.revertedBy.slice(0, 12)}.`,
        `Re-land the fix for ${taskId} on ${baseRef} before recording completion evidence.`,
      );
    }
  }
  cs.source = 'commit';
  cs.commitSha = sha;
  cs.mergeCommitSha = landingSha;
  cs.headRef = sha;
  cs.baseRef = baseRef;
  cs.baseRefMode = resolvedBase.mode;
  cs.baseRefReason = resolvedBase.reason;
  cs.mergeBase = parent;
  cs.mergeState = 'merged';
  cs.files = files;
  cs.deletedFiles = deleted;
  cs.implementedEvidence =
    files.length > 0
      ? `commit:${sha};files:${files.join(',')}`
      : `commit:${sha};note:${atomSafe(`removes ${deleted.length} file(s): ${deleted.join(' ')}`)}`;
  return true;
}

/**
 * Inspect first-parent history on `baseRef` after `landingSha` to detect
 * whether `landingSha` (or a commit it merged) was reverted without a later
 * re-apply. Fails closed (`ok: false`) if git cannot read the log.
 */
function checkLocalRevertOnBase(
  root: string,
  landingSha: string,
  baseRef: string,
  taskId: string,
): { ok: true; revertedBy: string | null } | { ok: false } {
  const log = git(root, [
    'log',
    '--first-parent',
    '--format=%H%x00%s%x00%B%x01',
    `${landingSha}..${baseRef}`,
  ]);
  if (log === null) return { ok: false };
  if (log === '') return { ok: true, revertedBy: null };

  const landingSubject = git(root, ['log', '-1', '--format=%s', landingSha]) ?? '';
  const mergedSideCommits =
    git(root, ['rev-parse', '--verify', '--quiet', `${landingSha}^2`]) !== null
      ? (git(root, ['rev-list', '--no-merges', `${landingSha}^1..${landingSha}^2`]) ?? '')
          .split('\n')
          .filter(Boolean)
      : [];
  const targetShas = [landingSha, ...mergedSideCommits];

  const entries = log
    .split('\x01')
    .map((raw) => raw.trim())
    .filter(Boolean)
    .reverse();

  let revertedBy: string | null = null;
  for (const entry of entries) {
    const [revSha, subject, body] = entry.split('\x00');
    if (!revSha || subject === undefined || body === undefined) continue;

    const revertedMatch = /\bThis reverts (?:merge )?commit ([0-9a-f]{7,40})\b/i.exec(body);
    const revertedTarget = revertedMatch?.[1]?.toLowerCase() ?? null;

    if (revertedBy !== null && revertedTarget !== null && revertedBy.startsWith(revertedTarget)) {
      revertedBy = null;
      continue;
    }

    if (revertedTarget !== null && targetShas.some((sha) => sha.startsWith(revertedTarget))) {
      revertedBy = revSha;
      continue;
    }

    if (isRevertTitle(subject) && !subject.toLowerCase().startsWith('revert "revert ')) {
      if (
        citesTask(body.toUpperCase(), taskId.toUpperCase()) ||
        (landingSubject.length > 0 && subject.includes(landingSubject))
      ) {
        revertedBy = revSha;
      }
    }
  }

  return { ok: true, revertedBy };
}

/**
 * Derive a landed change set from the local default branch in a remote-less
 * repository (T15353):
 *
 * 1. A task branch (`task/<id>` or checked-out branch citing `taskId`) whose
 *    tip is already an ancestor of the local default branch — e.g. merged with
 *    `git merge --no-ff task/<id>` where `git diff main task/<id>` is empty
 *    and `merge-base(main, task/<id>) === tip` — locates the landing commit on
 *    the local default branch's first-parent chain via {@link landingCommitOn},
 *    requiring the merge to actually contain task-tied commits and not be
 *    reverted.
 * 2. Recorded `commit:<sha>` atoms that all landed on the local default branch
 *    and were not reverted.
 * 3. A first-parent merge commit on the local default branch whose message
 *    cites the task and was not reverted (covers a deleted task branch after
 *    `--no-ff` merge).
 *
 * Only runs when `resolveDefaultBranchRef` resolved with `mode === 'local'`
 * (zero git remotes). Never runs in a repository that has any remote.
 */
function deriveLocalMergedChangeSet(cs: TaskChangeSet, task: ChangeSetTask): boolean {
  const root = cs.executionRoot;
  const resolved = resolveDefaultBranchRef(root);
  if (resolved === null || resolved.mode !== 'local') return false;
  const taskId = task.id;
  const baseRef = resolved.ref;
  const recordedCommits = (task.verification?.evidence?.implemented?.atoms ?? []).flatMap((a) =>
    a.kind === 'commit' ? [a.sha] : [],
  );
  // Step 1 auto-discovery requires an explicit task citation or recorded commit;
  // file overlap with task.files alone must never claim an unrelated merge or main HEAD.
  const isTiedToTask = (sha: string): boolean => {
    if (recordedCommits.some((c) => c === sha)) return true;
    const message = git(root, ['log', '-1', '--format=%B', sha]) ?? '';
    return citesTask(message.toUpperCase(), taskId.toUpperCase());
  };
  const mergeContainsTaskWork = (
    mergeSha: string,
    tipSha: string,
    files: readonly string[],
    deleted: readonly string[],
  ): boolean => {
    if (files.length + deleted.length === 0) return false;
    if (git(root, ['rev-parse', '--verify', '--quiet', `${mergeSha}^2`]) === null) return false;
    // Reject octopus merges (^3+ parents): M^1..M bundles unrelated files from ^3+ parents.
    if (git(root, ['rev-parse', '--verify', '--quiet', `${mergeSha}^3`]) !== null) return false;
    // Tip must come from the merged side branch, never already on first-parent history before mergeSha.
    if (isAncestorCommit(root, tipSha, `${mergeSha}^1`)) return false;
    if (!isAncestorCommit(root, tipSha, `${mergeSha}^2`)) return false;
    const sideCommits = (
      git(root, ['rev-list', '--no-merges', `${mergeSha}^1..${mergeSha}^2`]) ?? ''
    )
      .split('\n')
      .filter(Boolean);
    if (sideCommits.length === 0) return false;
    if (isTiedToTask(mergeSha)) return true;
    return sideCommits.some((c) => isTiedToTask(c));
  };

  let landingSha: string | null = null;

  // 1. Task branch already merged into local default branch (e.g. --no-ff merge).
  const current = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  let branchRef: string | null = null;
  if (current && current !== 'HEAD' && citesTask(current, taskId)) branchRef = 'HEAD';
  else if (git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/task/${taskId}`]) !== null)
    branchRef = `task/${taskId}`;
  if (branchRef !== null) {
    const tipSha = git(root, ['rev-parse', '--verify', '--quiet', `${branchRef}^{commit}`]);
    if (tipSha && isAncestorCommit(root, tipSha, baseRef)) {
      const candidate = landingCommitOn(root, tipSha, baseRef);
      if (candidate !== null) {
        const { files, deleted } = mergeCommitChanges(root, candidate);
        if (candidate !== tipSha) {
          // Genuine --no-ff merge commit landing the task branch on local default branch:
          // must actually merge tipSha's side commits and be tied to the task.
          if (mergeContainsTaskWork(candidate, tipSha, files, deleted)) {
            landingSha = candidate;
          }
        } else {
          // Fast-forward or branch still pointing at base: require explicit task citation
          // or recorded commit so an untouched fresh branch at main never counts as landed work.
          if (files.length + deleted.length > 0 && isTiedToTask(candidate)) {
            landingSha = candidate;
          }
        }
      }
    }
  }

  // 2. Recorded implemented commit(s) that all reached the local default branch.
  if (
    landingSha === null &&
    recordedCommits.length > 0 &&
    recordedCommits.every((sha) => isAncestorCommit(root, sha, baseRef))
  ) {
    const newest = recordedCommits.find((c) =>
      recordedCommits.every((o) => o === c || isAncestorCommit(root, o, c)),
    );
    if (newest) {
      landingSha = landingCommitOn(root, newest, baseRef) ?? newest;
    }
  }

  // 3. First-parent merge commit on local default branch citing the task
  //    (covers a task branch deleted after `git merge --no-ff task/<id>`).
  //    Single-parent direct commits on the default branch still use `--commit`
  //    or recorded `commit:` atoms, matching remote repositories.
  if (landingSha === null) {
    const log = git(root, [
      'log',
      baseRef,
      '--first-parent',
      '--merges',
      '-i',
      `--grep=${taskId}`,
      '--format=%H%x00%s%x00%B%x01',
    ]);
    if (log) {
      for (const rawEntry of log.split('\x01')) {
        const trimmed = rawEntry.trim();
        if (!trimmed) continue;
        const [sha, subject, body] = trimmed.split('\x00');
        if (!sha || subject === undefined || body === undefined) continue;
        if (!citesTask(body.toUpperCase(), taskId.toUpperCase())) continue;
        if (isRevertTitle(subject)) break;
        // Reject octopus merges (^3+ parents): M^1..M bundles unrelated files from ^3+ parents.
        if (git(root, ['rev-parse', '--verify', '--quiet', `${sha}^3`]) !== null) continue;
        landingSha = sha;
        break;
      }
    }
  }

  if (landingSha === null) return false;

  const revert = checkLocalRevertOnBase(root, landingSha, baseRef, taskId);
  if (!revert.ok) return false;
  if (revert.revertedBy !== null) {
    cs.blockers.push(
      blocker(
        'no-change-set',
        `Local merge ${landingSha.slice(0, 12)} on ${baseRef} was reverted by ${revert.revertedBy.slice(0, 12)}.`,
        `git switch -c task/${taskId}`,
        `Re-land the fix for ${taskId} on ${baseRef} before recording completion evidence.`,
      ),
    );
    return true;
  }

  const parent = git(root, ['rev-parse', '--verify', '--quiet', `${landingSha}^1`]);
  if (!parent) return false;
  const { files, deleted } = mergeCommitChanges(root, landingSha);
  if (files.length + deleted.length === 0) return false;

  cs.source = 'commit';
  cs.commitSha = landingSha;
  cs.mergeCommitSha = landingSha;
  cs.headRef = landingSha;
  cs.baseRef = baseRef;
  cs.baseRefMode = resolved.mode;
  cs.baseRefReason = resolved.reason;
  cs.mergeBase = parent;
  cs.mergeState = 'merged';
  cs.files = files;
  cs.deletedFiles = deleted;
  cs.implementedEvidence =
    files.length > 0
      ? `commit:${landingSha};files:${files.join(',')}`
      : `commit:${landingSha};note:${atomSafe(`removes ${deleted.length} file(s): ${deleted.join(' ')}`)}`;
  return true;
}

/** Step 3 — the documentary path for research, spike and documentation tasks. */
async function deriveDocsChangeSet(
  cs: TaskChangeSet,
  input: DeriveChangeSetInput,
  deps: Required<Pick<ChangeSetDeps, 'listTaskDocs' | 'listTaskDecisions'>>,
): Promise<boolean> {
  const { task } = input;
  if (classifyEvidenceTask({ task }) === 'code') return false;
  const { docs, decisions } = await taskRecords(input, deps);
  if (docs.length === 0 && decisions.length === 0) return false;

  cs.source = 'docs';
  cs.docs = docs;
  cs.decisions = decisions;
  cs.files = docs.map((d) => d.path);
  const names = docs.map((d) => d.slug ?? d.id.slice(0, 12));
  const note = `note:${atomSafe(`Deliverable: ${names.length > 0 ? names.join(', ') : decisions.join(', ')}`)}`;
  const files = cs.files.length > 0 ? `;files:${cs.files.join(',')}` : '';
  if (decisions.length > 0) {
    cs.implementedEvidence = `decision:${decisions[0]}${files};${note}`;
    return true;
  }
  cs.implementedEvidence = `${files.slice(1)};${note}`;
  // T14187: an ops, census or audit task is proven by its stored document
  // with a note (PROFILE_GATE_EVIDENCE, the table the gate reads too).
  const profile = evidenceProfileOf(task);
  const docProof = profile
    ? (PROFILE_GATE_EVIDENCE[profile].implemented ?? []).some(
        (combo) => combo.length === 2 && combo.includes('files') && combo.includes('note'),
      )
    : false;
  if (docProof) return true;
  // Otherwise GATE_EVIDENCE_REQUIREMENTS.implemented has no files+note
  // alternative: a task with no commit proves `implemented` through a
  // decision. Say so rather than plan an atom set the validator will refuse.
  cs.blockers.push(
    blocker(
      'decision-missing',
      `${task.id} has attached docs but no accepted or proposed decision; without a commit, implemented needs decision+files.`,
      `cleo memory decision-store --decision "<what ${task.id} concluded>" --rationale "<why>" --linked-task ${task.id}`,
      'A no-commit task proves implemented with its decision and the doc that records it.',
    ),
  );
  return true;
}

/**
 * Name the documents attached to a task and the decisions linked to it, as
 * `attached document a and linked decision D1`.
 *
 * @param records - The change set's documents and decisions.
 * @returns The phrase; empty when there are none.
 * @task T16549
 */
export function describeTaskRecords(records: Pick<TaskChangeSet, 'docs' | 'decisions'>): string {
  const part = (label: string, names: string[]): string[] =>
    names.length > 0 ? [`${label}${names.length === 1 ? '' : 's'} ${names.join(', ')}`] : [];
  return [
    ...part(
      'attached document',
      records.docs.map((d) => d.slug ?? d.id.slice(0, 12)),
    ),
    ...part('linked decision', records.decisions),
  ].join(' and ');
}

/** The documents attached to a task (as owner) and the decisions linked to it. */
async function taskRecords(
  input: DeriveChangeSetInput,
  deps: Required<Pick<ChangeSetDeps, 'listTaskDocs' | 'listTaskDecisions'>>,
): Promise<{ docs: ChangeSetDoc[]; decisions: string[] }> {
  const { task, storeRoot } = input;
  const docs: ChangeSetDoc[] = [];
  for (const ref of await deps.listTaskDocs(storeRoot, task.id)) {
    const path = locateDocBytes(storeRoot, ref.sha256);
    if (path && !docs.some((d) => d.path === path)) docs.push({ id: ref.id, slug: ref.slug, path });
  }
  return { docs, decisions: await deps.listTaskDecisions(storeRoot, task.id) };
}

/**
 * Derive the implemented change set for a task. Read-only.
 *
 * @param input - Task, store root, invocation directory and optional `--pr`.
 * @param deps - Injectable I/O; defaults to git, gh and the CLEO stores.
 * @returns The change set, its provenance, the planned `implemented` atoms and
 *   any blockers. `source: 'none'` carries one `no-change-set` blocker.
 * @example
 * ```ts
 * const cs = await deriveTaskChangeSet({ task, storeRoot: getProjectRoot() });
 * if (cs.implementedEvidence) console.log(cs.implementedEvidence);
 * ```
 * @task T12624
 */
export async function deriveTaskChangeSet(
  input: DeriveChangeSetInput,
  deps: ChangeSetDeps = {},
): Promise<TaskChangeSet> {
  const cwd = input.cwd ?? process.cwd(); // CWD-OK: invocation dir locates the worktree (gh#1220)
  const { root, source } = resolveChangeSetRoot(
    input.storeRoot,
    input.task.id,
    cwd,
    deps.env ?? process.env,
  );
  const cs = emptyChangeSet(root, source);
  if (input.commit !== undefined) {
    deriveCommitChangeSet(cs, input.task, input.commit);
    return cs;
  }
  const roots: EvidenceRoots = { storeRoot: input.storeRoot, executionRoot: root };
  const docsDeps = {
    listTaskDocs: deps.listTaskDocs ?? defaultListTaskDocs,
    listTaskDecisions: deps.listTaskDecisions ?? defaultListTaskDecisions,
  };

  // T13428: a research or spike task's canonical artifact is its review
  // document and decision. A merged PR that merely cites it (often the
  // author's own code PR) must not turn it into a code change set that plans
  // a whole suite and a typecheck. An explicit --pr still wins, and so does a
  // PR merged from the task's OWN branch (T13463): that PR implements it.
  // T15353: a local-only repository (zero remotes) skips PR discovery and
  // proves change sets from local default-branch ancestry and git alone.
  // Repos with any remote keep PR discovery and fail closed on lookup errors.
  const localOnly = input.prNumber === undefined && isLocalOnlyGitRepo(root);
  const researchKind = input.task.kind === 'research' || input.task.kind === 'spike';
  const listMergedPrs = deps.listMergedPrs ?? defaultListMergedPrs;
  const docsFirst =
    researchKind &&
    input.prNumber === undefined &&
    (localOnly || !(await hasOwnBranchMergedPr(input.task.id, root, listMergedPrs)));
  if (docsFirst && (await deriveDocsChangeSet(cs, input, docsDeps))) return cs;

  const prDeps: PrDeps = {
    listMergedPrs,
    resolvePr: deps.resolvePr ?? defaultResolvePr,
    viewPr: deps.viewPr ?? defaultViewPr,
    findPrByHead: deps.findPrByHead ?? defaultFindPrByHead,
    ...(deps.landing ? { landing: deps.landing } : {}),
    ...(deps.fetchOrigin ? { fetchOrigin: deps.fetchOrigin } : {}),
  };
  if (!localOnly && (await derivePrChangeSet(cs, input, roots, prDeps))) return cs;
  // A PR the pr: validator refused does not end the search: the task branch
  // still describes the work. The refusal survives as a warning when the
  // branch answers, and as the blocker when it does not.
  const refused = cs.blockers.filter((b) => b.code === 'pr-unverified');
  if (deriveBranchChangeSet(cs, input.task.id)) {
    if (refused.length > 0) {
      cs.blockers = cs.blockers.filter((b) => b.code !== 'pr-unverified');
      cs.warnings.push(
        ...refused.map((b) => `${b.message} — derived from the task branch instead.`),
      );
      delete cs.prNumber;
    }
    return cs;
  }
  if (refused.length > 0) return cs;
  // T15353: in a local-only repo, work already merged into the local default
  // branch (e.g. `git merge --no-ff task/<id>`) is derived from git ancestry.
  if (localOnly && deriveLocalMergedChangeSet(cs, input.task)) return cs;
  // T13643: a commit-only carrier. The recorded implemented commit landed in
  // a merged PR that never cites the task (or IS that PR's merge commit);
  // GitHub's commit-to-PR association names it, verified like `--pr`.
  if (!localOnly && input.prNumber === undefined) {
    const carrier = await commitCarrierPr(
      input.task,
      root,
      deps.listPrsForCommit ?? defaultListPrsForCommit,
    );
    if (
      carrier !== null &&
      (await derivePrChangeSet(cs, { ...input, prNumber: carrier }, roots, prDeps))
    )
      return cs;
  }
  if (!docsFirst && (await deriveDocsChangeSet(cs, input, docsDeps))) return cs;

  const id = input.task.id;
  // T14180: a code-class task's attached records and linked decisions do not
  // prove it, but the planner names them, so the remedy it gives is the gate
  // profile a no-code task declares, not "attach a record" again.
  if (classifyEvidenceTask({ task: input.task }) === 'code') {
    const records = await taskRecords(input, docsDeps);
    cs.docs = records.docs;
    cs.decisions = records.decisions;
  }
  const records = describeTaskRecords(cs);
  cs.blockers.push(
    blocker(
      'no-change-set',
      records
        ? `No merged PR, task branch or commit references ${id}. It has ${records}, which prove it only once ${id} is declared a task without code.`
        : `No merged PR, task branch or attached document references ${id}.`,
      `git switch -c task/${id}`,
      `Commit the work on task/${id}, or pass --pr <n> if a PR that does not cite ${id} implements it.`,
    ),
  );
  return cs;
}
