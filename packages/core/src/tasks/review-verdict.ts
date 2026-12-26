/**
 * Independent per-AC review of local evidence or a PR (T14122, council run
 * 20261028T155822Z-293ed9f0, blocking amendment 2 of D11211).
 *
 * The author of a task cannot be the one who decides its criteria are met.
 * A reviewer under its own CLEO session gets a {@link ReviewPacket}: the PR
 * diff at its head and the task's criteria, never the PR title, body,
 * comments, commit messages or changesets, so the author's `Closes:` lines
 * and summary cannot steer it. It records one {@link ReviewVerdict} per
 * criterion, bound to that head and to the packet it was given.
 *
 * Authorship is who produced the change (T14718): the task's claimants
 * (T12502: the current claim holder, every holder a hand-off or take-over
 * replaced, and a claim since released) plus the session and agent that made
 * the PR's commits, read from their `Cleo-Session:` / `Cleo-Agent:` trailers
 * (stamped by the managed commit-msg hook). Filing a task is not authoring
 * it: the filer recorded in the task's provenance is not an author while any
 * claimant or trailer is, so a lead that files a task can still record a
 * verdict on it. Only when nothing proves who delivered it (no claim, no
 * trailer) does the verdict path flag the assignee or filer in `authors.fallback`
 * (T14850). This refuses the verdict without attributing delivery to either.
 * Git identity cannot serve, since every agent pushes under one GitHub
 * account. A reviewer whose session or agent id is among them is refused, and
 * a task with no author at all (not even a filer) refuses every verdict.
 *
 * Verdicts are task audit rows (`review.verdict`), written only by
 * {@link recordReviewVerdict}; nothing parses PR text. The merge sweep
 * (T14101) and `cleo review check` read them through
 * {@link reviewVerdictsFor} and {@link judgeReviewVerdicts}.
 *
 * @task T14122
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type {
  AcRow,
  DataAccessor,
  DonePlanBlocker,
  ReviewAnswer,
  ReviewAuthors,
  ReviewDispatch,
  ReviewGap,
  ReviewJudgement,
  ReviewPacket,
  ReviewRecord,
  ReviewShadowComparison,
  ReviewVerdict,
  Task,
  TaskAuditLogRow,
  TaskChangeSet,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { DispatchResponse } from '@cleocode/contracts/gateway';
import { boundedExecOptions } from '@cleocode/paths';
import { CleoError } from '../errors.js';
import { worktreeScope } from '../project-scope.js';
import { canonicalJson } from '../store/sync/sealer-values.js';
import { DISPATCH_TAKEOVER_WINDOW_MS, TASK_CLAIM_DISPATCH_ACTION } from '../store/task-claim.js';
import { CONFUSABLES_DATA } from './confusables.generated.js';
import {
  carriesOn,
  carryVerdictsForward,
  fetchPrRefs,
  type GitRunner,
  gitPatchFingerprint,
  type LocalPrDiff,
  localPrDiff,
  type PatchFingerprint,
  type PrDiff,
  type PrRefs,
  prCommitsDescendFrom,
} from './review-carry.js';

/** The audit action a verdict is recorded under. */
export const REVIEW_VERDICT_ACTION = 'review.verdict';

/** Reserved audit scope for local evidence. GitHub PR numbers start at one. */
export const LOCAL_REVIEW = 0;

/**
 * The audit action a shadow verdict is recorded under (T14372): the same
 * checks as a verdict, never read by {@link reviewVerdictsFor}, so it never
 * counts toward a merge.
 */
export const REVIEW_SHADOW_VERDICT_ACTION = 'review.shadow-verdict';

/** The audit action a reviewer dispatch is recorded under (T14372). */
export const REVIEW_DISPATCH_ACTION = 'review.dispatch';

/** Prefix for generated reviewer ids. The prefix alone carries no dispatch authority. */
export const REVIEWER_AGENT_PREFIX = 'reviewer-';

/**
 * The environment variable a dispatched reviewer process carries its
 * per-dispatch secret in (T14403). A verdict under a dispatch is accepted only
 * when its SHA-256 matches the dispatch row's `reviewerSecretSha256`.
 */
export const REVIEW_SECRET_ENV = 'CLEO_REVIEW_SECRET';

/**
 * The environment variable naming the file a dispatched reviewer reads its
 * per-dispatch secret from (T14403): the path `cleo review dispatch` returns,
 * so the secret itself never passes through a transcript or a command line.
 */
export const REVIEW_SECRET_FILE_ENV = 'CLEO_REVIEW_SECRET_FILE';

/** The reviewer's per-dispatch secret: {@link REVIEW_SECRET_ENV}, else the file {@link REVIEW_SECRET_FILE_ENV} names. */
function reviewerSecret(env: NodeJS.ProcessEnv): string {
  const direct = env[REVIEW_SECRET_ENV] ?? '';
  if (direct !== '') return direct;
  const file = env[REVIEW_SECRET_FILE_ENV] ?? '';
  if (file === '') return '';
  try {
    return readFileSync(file, 'utf-8').trim();
  } catch {
    return '';
  }
}

/** Whether `secret` hashes to `sha256Hex`, compared in constant time (T14403). */
function secretMatches(secret: string, sha256Hex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(sha256Hex)) return false;
  const got = createHash('sha256').update(secret).digest();
  return timingSafeEqual(got, Buffer.from(sha256Hex, 'hex'));
}

/**
 * The reviewer dispatches recorded for one task on one PR (T14372), every head.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @param prNumber - The PR.
 * @returns The dispatches, in no particular order.
 * @task T14372
 */
export async function reviewDispatchesFor(
  projectRoot: string,
  taskId: string,
  prNumber: number,
): Promise<ReviewDispatch[]> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const rows = await (await getTaskAccessor(projectRoot)).queryAuditLog({
    taskIds: [taskId],
    actions: [REVIEW_DISPATCH_ACTION],
  });
  const out: ReviewDispatch[] = [];
  for (const row of rows) {
    try {
      const d = JSON.parse(row.detailsJson ?? 'null') as Partial<ReviewDispatch> | null;
      if (
        d?.prNumber === prNumber &&
        d.taskId === taskId &&
        typeof d.headSha === 'string' &&
        typeof d.reviewerAgentId === 'string' &&
        typeof d.reviewerSessionId === 'string' &&
        (d.mode === 'shadow' || d.mode === 'counted')
      )
        out.push({
          ...(d as ReviewDispatch),
          // A row without a secret hash (T14403) accepts no worker verdict.
          reviewerSecretSha256:
            typeof d.reviewerSecretSha256 === 'string' ? d.reviewerSecretSha256 : '',
        });
    } catch {
      // A malformed row dispatches nobody.
    }
  }
  return out;
}

/**
 * Audit actions that name a task's claim holders (T14213): a fresh claim, a
 * holder's own release, and every replacement or forced release. A holder
 * stays an author after its claim is released or refocused. The dispatch
 * marker (T15055) names no author; it lets {@link reviewAuthors} leave out a
 * dispatcher whose only hold was a take-over of an expired claim.
 */
export const CLAIM_AUTHOR_ACTIONS = [
  'task_claimed',
  'task_claim_released',
  'task_claim_handoff',
  'task_claim_force',
  'task_claim_takeover',
  'task_claim_force_release',
  TASK_CLAIM_DISPATCH_ACTION,
];

/** A claim audit row as {@link reviewAuthors} reads it. */
type ClaimAuthorRow = Pick<TaskAuditLogRow, 'beforeJson' | 'afterJson' | 'sessionId'> &
  Partial<Pick<TaskAuditLogRow, 'action' | 'timestamp' | 'detailsJson'>>;

/** The `sessionId` a row's JSON column names, or null. */
function jsonSession(json: string | null | undefined): string | null {
  if (json === null || json === undefined) return null;
  try {
    const v = (JSON.parse(json) as { sessionId?: unknown } | null)?.sessionId;
    return typeof v === 'string' && v !== '' ? v : null;
  } catch {
    return null;
  }
}

/**
 * Sessions that only dispatched the task (T15055): each has a dispatch marker
 * ({@link TASK_CLAIM_DISPATCH_ACTION}) and every claim row naming it as holder
 * is a take-over of an EXPIRED lease made at most {@link DISPATCH_TAKEOVER_WINDOW_MS} before
 * that marker, or its own
 * release. A session that ever claimed the task another way, still holds it,
 * or signed a commit (`excluded`) stays an author. Fails closed: a row with no
 * timestamp or unreadable details keeps the session an author. A git commit writes no audit
 * row and its dates can be forged, so the check is structural (T15055 re-review): the marker's
 * recorded branch head must have carried no commits of its own beyond the base at hand-off
 * (`clean`) and be in `clearedHeads` ({@link clearedDispatchHeads}: every PR commit lies in
 * recordedHead..prHead). Otherwise the dispatcher stays an author.
 */
function dispatchOnlySessions(
  currentHolder: string | null,
  claimRows: readonly ClaimAuthorRow[],
  excluded: ReadonlySet<string>,
  clearedHeads: ReadonlySet<string> | null,
): Set<string> {
  if (clearedHeads === null) return new Set();
  const marked = new Map<string, ClaimAuthorRow & { timestamp: string }>();
  for (const row of claimRows) {
    if (row.action !== TASK_CLAIM_DISPATCH_ACTION) continue;
    if (typeof row.sessionId !== 'string' || row.sessionId === '') continue;
    if (typeof row.timestamp !== 'string') continue;
    const prev = marked.get(row.sessionId);
    if (prev === undefined || row.timestamp > prev.timestamp)
      marked.set(row.sessionId, { ...row, timestamp: row.timestamp });
  }
  const out = new Set<string>();
  for (const [session, markerRow] of marked) {
    const at = markerRow.timestamp;
    if (session === currentHolder || excluded.has(session)) continue;
    const head = dispatchMarkerHead(markerRow);
    if (head === null || !clearedHeads.has(head)) continue;
    let tookOver = false;
    const onlyDispatched = claimRows.every((row) => {
      if (row.action === TASK_CLAIM_DISPATCH_ACTION) return true;
      const holder = jsonSession(row.afterJson);
      const actor =
        row.action !== undefined && RELEASER_ACTIONS.has(row.action) ? null : row.sessionId;
      if (holder !== session && actor !== session) return true;
      if (row.action === 'task_claim_released') return jsonSession(row.beforeJson) === session;
      if (row.action !== 'task_claim_takeover' || holder !== session) return false;
      if (typeof row.timestamp !== 'string' || row.timestamp > at) return false;
      // The hand-off must follow the take-over closely; a later spawn does not clear the holder.
      if (!(Date.parse(at) - Date.parse(row.timestamp) <= DISPATCH_TAKEOVER_WINDOW_MS))
        return false;
      try {
        const details = JSON.parse(row.detailsJson ?? 'null') as { leaseExpired?: unknown } | null;
        if (details?.leaseExpired !== true) return false;
      } catch {
        return false;
      }
      tookOver = true;
      return true;
    });
    if (onlyDispatched && tookOver) out.add(session);
  }
  return out;
}

/**
 * The branch head a dispatch marker recorded at hand-off (T15055), or null when the marker
 * names none or recorded that the branch already carried commits of its own beyond the base.
 */
function dispatchMarkerHead(row: Pick<ClaimAuthorRow, 'detailsJson'>): string | null {
  try {
    const d = JSON.parse(row.detailsJson ?? 'null') as {
      headSha?: unknown;
      clean?: unknown;
    } | null;
    return d?.clean === true && typeof d.headSha === 'string' && /^[0-9a-f]{40}$/.test(d.headSha)
      ? d.headSha
      : null;
  } catch {
    return null;
  }
}

/**
 * The recorded hand-off heads of a task's dispatch markers whose PR commits all lie in
 * recordedHead..prHead (T15055), read through {@link ReviewDeps.prCommitsFrom}; null when the
 * task has no clean marker, so no git or gh call is made.
 *
 * @param projectRoot - Project root.
 * @param prNumber - The PR.
 * @param claimRows - The task's claim audit rows ({@link CLAIM_AUTHOR_ACTIONS}).
 * @param deps - GitHub and git access.
 * @returns The heads that clear their dispatcher, or null.
 */
export async function clearedDispatchHeads(
  projectRoot: string,
  prNumber: number,
  claimRows: readonly ClaimAuthorRow[],
  deps: Pick<ReviewDeps, 'prCommitsFrom'>,
): Promise<ReadonlySet<string> | null> {
  const heads = new Set<string>();
  for (const row of claimRows) {
    if (row.action !== TASK_CLAIM_DISPATCH_ACTION) continue;
    const head = dispatchMarkerHead(row);
    if (head !== null) heads.add(head);
  }
  if (heads.size === 0) return null;
  const cleared = new Set<string>();
  for (const head of heads) {
    const ok = await deps.prCommitsFrom?.(projectRoot, prNumber, head).catch(() => null);
    if (ok === true) cleared.add(head);
  }
  return cleared;
}

/** The forced release's row session is the releaser, never an author. */
const RELEASER_ACTIONS = new Set(['task_claim_force_release']);

/** Changed paths withheld from a packet: the author's own account of the change. */
const WITHHELD_PATH = /^\.changeset\//;

/** How a packet reads a PR from GitHub. Injected by tests. */
export interface ReviewDeps {
  /** The PR's current head sha, or null when it cannot be read; may throw gh's own error (T14328). */
  prHead(cwd: string, prNumber: number): Promise<string | null>;
  /** The PR's diff at its current head and the merge base it is from (T15609), or null when it cannot be read; may throw gh's own error (T14328). */
  prDiff(cwd: string, prNumber: number): Promise<PrDiff | null>;
  /** The full message of every commit on the PR, or null when they cannot be read; may throw gh's own error (T14718). */
  prCommitMessages(cwd: string, prNumber: number): Promise<string[] | null>;
  /**
   * Whether `fromSha` is an ancestor of the PR head and every commit on the PR lies in
   * fromSha..head (T15055), or null when that cannot be read. Unset, false or null: no dispatch
   * marker clears its dispatcher.
   */
  prCommitsFrom?(cwd: string, prNumber: number, fromSha: string): Promise<boolean | null>;
  /** The PR's body, or null when it cannot be read (T14825: `review approve` reads the tasks it names; T14830: its Closes: line says which criteria the PR claims). */
  prBody?(cwd: string, prNumber: number): Promise<string | null>;
  /**
   * The net-diff fingerprint of each PR head named, or null for a head it cannot compute one for
   * (T14908). Unset: no verdict carries forward to a new head. It may throw; the check then keeps
   * the verdicts stale.
   */
  prPatchIds?(
    cwd: string,
    prNumber: number,
    shas: readonly string[],
  ): Promise<ReadonlyMap<string, PatchFingerprint | null>>;
}

/** Runs `gh` with arguments in a work tree and returns its stdout; throws on failure. */
export type GhRunner = (args: string[], cwd: string) => string;

const runGh: GhRunner = (args, cwd) =>
  execFileSync(
    'gh',
    args,
    boundedExecOptions({
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    }),
  );

/** The code name of a PR diff GitHub refuses with HTTP 406 `too_large` (T15609). */
export const PR_DIFF_TOO_LARGE = 'E_PR_DIFF_TOO_LARGE';

/** The code name of a PR whose merge base GitHub does not name (T15609). */
export const PR_MERGE_BASE_UNKNOWN = 'E_PR_MERGE_BASE_UNKNOWN';

const CLONE_FIX =
  "Run the command again in a full clone whose `origin` is the PR's repository: CLEO reads the PR's commits from local git.";

/** The PR's base and head as gh reports them now, or null when gh names no commits. */
function readPrRefs(run: GhRunner, cwd: string, prNumber: number): PrRefs | null {
  const [headSha = '', baseSha = '', base = ''] = gh(
    run,
    [
      'pr',
      'view',
      String(prNumber),
      '--json',
      'headRefOid,baseRefOid,baseRefName',
      '-q',
      '[.headRefOid,.baseRefOid,.baseRefName]|join(" ")',
    ],
    cwd,
  )
    .trim()
    .split(' ');
  const sha = /^[0-9a-f]{40}$/;
  return sha.test(headSha) && sha.test(baseSha) && /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(base)
    ? { base, baseSha, headSha }
    : null;
}

/**
 * The PR's diff from local git, for a diff GitHub refuses as too large (T15609).
 * It throws {@link PR_DIFF_TOO_LARGE} when git cannot compute it whole, or when
 * the head `origin` serves is not the `headRefOid` gh reports.
 */
function tooLargePrDiff(run: GhRunner, cwd: string, prNumber: number, git?: GitRunner): PrDiff {
  const refuse = (code: ExitCode, why: string, fix: string, cause?: unknown): CleoError =>
    // @sync-invariant none:input-shape a PR diff git cannot verify is refused before anything is written
    new CleoError(code, `PR #${prNumber}'s diff is too large for GitHub to serve, and ${why}`, {
      codeName: PR_DIFF_TOO_LARGE,
      fix,
      cause,
    });
  const pr = readPrRefs(run, cwd, prNumber);
  if (pr === null)
    // @sync-invariant none:input-shape a PR diff git cannot verify is refused before anything is written
    throw refuse(ExitCode.DEPENDENCY_ERROR, 'gh did not name its base and head commits', CLONE_FIX);
  let local: LocalPrDiff;
  try {
    local = localPrDiff(cwd, prNumber, pr, git);
  } catch (err) {
    const said = err instanceof Error ? err.message : String(err);
    // @sync-invariant none:input-shape a PR diff git cannot verify is refused before anything is written
    throw refuse(
      ExitCode.DEPENDENCY_ERROR,
      `local git could not compute it: ${said}`,
      CLONE_FIX,
      err,
    );
  }
  if (local.read === null)
    // @sync-invariant none:input-shape a PR diff git cannot verify is refused before anything is written
    throw refuse(
      ExitCode.CONTEXT_STALE,
      `origin's refs/pull/${prNumber}/head is ${local.localHead || 'missing'}, not the head gh reports (${pr.headSha})`,
      local.localHead === ''
        ? CLONE_FIX
        : "The PR head moved; rerun the command. If it is refused again, this clone's `origin` is not the PR's repository.",
    );
  return local.read;
}

/** The merge base of the PR's base and head as GitHub computes it, so no local commit is needed (T15609). */
function ghMergeBase(run: GhRunner, cwd: string, prNumber: number): string {
  const pr = readPrRefs(run, cwd, prNumber);
  const sha =
    pr === null
      ? ''
      : gh(
          run,
          [
            'api',
            `repos/{owner}/{repo}/compare/${pr.baseSha}...${pr.headSha}`,
            '--jq',
            '.merge_base_commit.sha',
          ],
          cwd,
        ).trim();
  if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  // @sync-invariant none:input-shape a PR whose merge base is unknown is refused before anything is written
  throw new CleoError(ExitCode.DEPENDENCY_ERROR, `GitHub named no merge base for PR #${prNumber}`, {
    codeName: PR_MERGE_BASE_UNKNOWN,
    fix: `Check that \`gh pr view ${prNumber} --json baseRefOid,headRefOid\` names two commits with a common history, then run the command again.`,
  });
}

/**
 * One `gh` call; a failure throws gh's own stderr (T14328), never a bare
 * "could not be read".
 */
function gh(run: GhRunner, args: string[], cwd: string): string {
  try {
    return run(args, cwd);
  } catch (err) {
    const stderr = (err as { stderr?: unknown }).stderr;
    const said =
      (typeof stderr === 'string'
        ? stderr
        : Buffer.isBuffer(stderr)
          ? stderr.toString('utf-8')
          : ''
      ).trim() || (err instanceof Error ? err.message : String(err));
    if (/\bHTTP 406\b/.test(said) && /\btoo_large\b/.test(said))
      // @sync-invariant none:input-shape a PR diff over GitHub's limit is refused before anything is written
      throw new CleoError(
        ExitCode.DEPENDENCY_ERROR,
        `gh ${args.slice(0, 3).join(' ')} failed: GitHub does not serve a diff this large: ${said}`,
        { codeName: PR_DIFF_TOO_LARGE, fix: CLONE_FIX, cause: err },
      );
    // @sync-invariant none:input-shape a PR gh cannot read is refused before anything is written
    throw new CleoError(ExitCode.NOT_FOUND, `gh ${args.slice(0, 3).join(' ')} failed: ${said}`, {
      fix: 'Check `gh auth status` and that the PR number belongs to this repository.',
    });
  }
}

/**
 * {@link ReviewDeps} over a `gh` runner (T14328): `gh pr view` and
 * `gh pr diff`, the diff verbatim (`--allow-escape-sequences`, no colour), so
 * a diff carrying terminal escapes in its content is read, not refused. A diff
 * GitHub refuses as too large is read from local git instead (T15609).
 *
 * @param run - The `gh` runner (tests inject one).
 * @param git - The `git` runner (tests inject one).
 * @returns The deps.
 * @task T14328
 */
export function ghReviewDeps(run: GhRunner = runGh, git?: GitRunner): ReviewDeps {
  return {
    async prHead(cwd, prNumber) {
      const out = gh(
        run,
        ['pr', 'view', String(prNumber), '--json', 'headRefOid', '-q', '.headRefOid'],
        cwd,
      );
      const sha = out.trim();
      return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    },
    async prBody(cwd, prNumber) {
      return gh(run, ['pr', 'view', String(prNumber), '--json', 'body', '-q', '.body'], cwd);
    },
    async prDiff(cwd, prNumber) {
      let diff: string;
      try {
        diff = gh(
          run,
          ['pr', 'diff', String(prNumber), '--color', 'never', '--allow-escape-sequences'],
          cwd,
        );
      } catch (err) {
        if (!(err instanceof CleoError) || err.codeName !== PR_DIFF_TOO_LARGE) throw err;
        return tooLargePrDiff(run, cwd, prNumber, git);
      }
      return { diff, mergeBaseSha: ghMergeBase(run, cwd, prNumber) };
    },
    async prPatchIds(cwd, prNumber, shas) {
      const base = gh(
        run,
        ['pr', 'view', String(prNumber), '--json', 'baseRefName', '-q', '.baseRefName'],
        cwd,
      ).trim();
      const out = new Map<string, PatchFingerprint | null>();
      if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(base)) return out;
      // The base and the PR's heads, so each head and its merge base are in this clone. A failed
      // fetch leaves what is there: a head that is missing then has no fingerprint.
      fetchPrRefs(cwd, base, prNumber, git);
      for (const sha of shas) out.set(sha, gitPatchFingerprint(cwd, 'origin/' + base, sha, git));
      return out;
    },
    async prCommitsFrom(cwd, prNumber, fromSha) {
      if (!/^[0-9a-f]{40}$/.test(fromSha)) return null;
      const out = gh(
        run,
        ['pr', 'view', String(prNumber), '--json', 'commits,headRefOid,baseRefName'],
        cwd,
      );
      const parsed = JSON.parse(out) as {
        commits?: { oid?: unknown }[];
        headRefOid?: unknown;
        baseRefName?: unknown;
      };
      const head = parsed.headRefOid;
      const base = parsed.baseRefName;
      if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head)) return null;
      if (typeof base !== 'string' || !/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(base)) return null;
      if (!Array.isArray(parsed.commits)) return null;
      const oids = parsed.commits.map((c) => c.oid);
      if (!oids.every((o): o is string => typeof o === 'string')) return null;
      fetchPrRefs(cwd, base, prNumber, git);
      return prCommitsDescendFrom(cwd, fromSha, head, oids, git);
    },
    async prCommitMessages(cwd, prNumber) {
      const out = gh(run, ['pr', 'view', String(prNumber), '--json', 'commits'], cwd);
      try {
        const parsed = JSON.parse(out) as {
          commits?: { messageHeadline?: unknown; messageBody?: unknown }[];
        };
        if (!Array.isArray(parsed.commits)) return null;
        return parsed.commits.map((c) =>
          [c.messageHeadline, c.messageBody].filter((p) => typeof p === 'string').join('\n\n'),
        );
      } catch {
        return null;
      }
    },
  };
}

/** The commit-message trailer naming the CLEO session that made a commit (T14718). */
export const COMMIT_SESSION_TRAILER = 'Cleo-Session';

/** The commit-message trailer naming the CLEO agent that made a commit (T14718). */
export const COMMIT_AGENT_TRAILER = 'Cleo-Agent';

/** The value of every `<key>: <value>` trailer line in `messages`. */
function trailerValues(messages: readonly string[], key: string): string[] {
  const line = new RegExp(`^${key}:[ \\t]*([A-Za-z0-9._:-]+)[ \\t]*$`, 'gim');
  return messages.flatMap((m) => [...m.matchAll(line)].map((hit) => hit[1] ?? ''));
}

/** The default {@link ReviewDeps}: `gh pr view` and `gh pr diff`. */
export const defaultReviewDeps: ReviewDeps = ghReviewDeps();

/**
 * A diff with each raw ESC byte written as the visible text `\x1b` (T14328):
 * a CI log or fixture in the diff can carry terminal escapes, and the packet
 * is printed to a reviewer's terminal. The packet hashes this form, so one
 * head still yields one packet.
 *
 * @param diff - The diff verbatim.
 * @returns The same diff with no raw escape byte.
 * @task T14328
 */
export function visibleEscapes(diff: string): string {
  return diff.replaceAll('\u001b', '\\x1b');
}

/**
 * A unified diff without the files whose path matches `withheld`, and the
 * paths it left out.
 *
 * @param diff - A `git diff` / `gh pr diff` unified diff.
 * @param withheld - Paths to leave out.
 */
export function withholdDiffPaths(
  diff: string,
  withheld: RegExp = WITHHELD_PATH,
): { diff: string; withheldPaths: string[] } {
  const parts = diff.split(/^(?=diff --git )/m);
  const kept: string[] = [];
  const withheldPaths: string[] = [];
  for (const part of parts) {
    const path = /^diff --git a\/(\S+) b\/(\S+)/.exec(part)?.[2];
    if (path !== undefined && withheld.test(path)) withheldPaths.push(path);
    else kept.push(part);
  }
  return { diff: kept.join(''), withheldPaths };
}

/**
 * A criterion's text as a packet shows it (T14259): whitespace runs collapsed
 * and the ends trimmed, so a whitespace-only rewrite of the criteria changes
 * neither the packet nor a verdict's {@link acTextSha256}.
 *
 * @param text - The criterion text as stored.
 * @returns The normalised text.
 * @task T14259
 */
export function normalizeAcText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The sha256 of a criterion's normalised text (T14259): a verdict binds the
 * text it judged, so an edit after the verdict invalidates it.
 *
 * @param text - The criterion text, normalised or not.
 * @returns The hex digest.
 * @task T14259
 */
export function acTextSha256(text: string): string {
  return createHash('sha256').update(normalizeAcText(text)).digest('hex');
}

/**
 * The current normalised text of each of a task's criteria, by alias (T14259).
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @returns Alias (`AC2`) to normalised text.
 * @task T14259
 */
export async function currentAcTexts(
  projectRoot: string,
  taskId: string,
): Promise<ReadonlyMap<string, string>> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const rows = await (await getTaskAccessor(projectRoot)).getAcRows(taskId);
  return new Map(rows.map((r) => [`AC${r.ordinal}`, normalizeAcText(r.text)]));
}

/**
 * A diff with the blob ids dropped from its `index <a>..<b>` lines (T14325):
 * `gh pr diff` abbreviates them to a length that varies between calls, which
 * made the packet sha flap for an unchanged head. The mode stays; the ids say
 * nothing a reviewer judges.
 *
 * @param diff - A `git diff` / `gh pr diff` unified diff.
 * @returns The same diff, deterministic for one head.
 * @task T14325
 */
export function canonicalDiff(diff: string): string {
  return diff.replace(/^index [0-9a-f]+\.\.[0-9a-f]+(?= |$)/gm, 'index');
}

function packetHash(
  headSha: string,
  mergeBaseSha: string,
  taskId: string,
  acs: ReviewPacket['acs'],
  diff: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify({ headSha, mergeBaseSha, taskId, acs, diff }))
    .digest('hex');
}

/** Result of building the local review payload for a task (T15867). */
interface LocalReviewPayload {
  diff: string;
  headSha: string;
  withheldPaths: string[];
  commits: string[];
  hasWork: boolean;
}

/** Run read-only local git in `cwd`, returning stdout or null on failure. */
function localGit(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync(
      'git',
      ['--no-replace-objects', ...args],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
        timeout: 10_000,
      }),
    );
  } catch {
    return null;
  }
}

/**
 * Discover a task's local git commits, changed files and canonical diff from
 * worktree and claim history without touching the network (T15867).
 *
 * Used when a strict project disables verification gates (or before evidence
 * is recorded) so `cleo review packet local` carries real work instead of an
 * empty `{bindings:[],evidence:{},gateResults:[]}` packet.
 */
async function discoverLocalGitWork(
  projectRoot: string,
  task: Task,
  claimRows: readonly ClaimAuthorRow[],
): Promise<{ commits: string[]; files: string[]; diff: string; withheldPaths: string[] }> {
  const empty = { commits: [], files: [], diff: '', withheldPaths: [] as string[] };
  const { resolveChangeSetRoot, isAncestorCommit } = await import('./change-set.js');
  const { resolveDefaultBranchRef } = await import('../git/base-ref.js');
  const { landingCommitOn } = await import('./component-pr.js');
  const { enumerateWorktrees, readSentinelIndex, worktreeTaskId } = await import(
    '../worktree/sentinel-index.js'
  );

  const root = resolveChangeSetRoot(projectRoot, task.id).root;
  if (localGit(root, ['rev-parse', '--git-dir']) === null) return empty;
  if (localGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']) === null) return empty;

  const escapedId = task.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const taskPattern = new RegExp(`(^|[^A-Za-z0-9])${escapedId}([^A-Za-z0-9]|$)`, 'i');
  const citesThisTask = (text: string): boolean => taskPattern.test(text);
  const citesOtherTaskOnly = (text: string): boolean => {
    if (citesThisTask(text)) return false;
    if (trailerValues([text], 'Cleo-Task').length > 0) return true;
    const subject = text.split('\n', 1)[0] ?? '';
    return /(^|[^A-Za-z0-9])T\d+([^A-Za-z0-9]|$)/i.test(subject);
  };

  // Claim history: every session/agent that claimed this task and when.
  const claimant = reviewAuthors(task, claimRows, []);
  const claimSessionKeys = new Set(claimant.sessionIds.map(identityKey).filter(Boolean));
  const claimAgentKeys = new Set(claimant.agentIds.map(identityKey).filter(Boolean));
  const hasClaimant = claimSessionKeys.size > 0 || claimAgentKeys.size > 0;
  const claimTimes: number[] = [];
  const addTime = (iso: string | null | undefined): void => {
    if (typeof iso !== 'string' || iso === '') return;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) claimTimes.push(ms);
  };
  addTime(task.claim?.claimedAt);
  for (const row of claimRows) addTime(row.timestamp);
  const earliestClaimMs = claimTimes.length > 0 ? Math.min(...claimTimes) : null;

  const matchesClaimant = (message: string): boolean => {
    if (!hasClaimant || citesOtherTaskOnly(message)) return false;
    for (const sid of trailerValues([message], COMMIT_SESSION_TRAILER)) {
      if (claimSessionKeys.has(identityKey(sid))) return true;
    }
    for (const aid of trailerValues([message], COMMIT_AGENT_TRAILER)) {
      if (claimAgentKeys.has(identityKey(aid))) return true;
    }
    return false;
  };

  const baseRef = resolveDefaultBranchRef(root)?.ref ?? null;
  const commitSet = new Set<string>();
  const orderedCommits: string[] = [];
  const addCommit = (sha: string | null | undefined): void => {
    const trimmed = sha?.trim() ?? '';
    if (!/^[0-9a-f]{40}$/i.test(trimmed) || commitSet.has(trimmed)) return;
    commitSet.add(trimmed);
    orderedCommits.push(trimmed);
  };

  // 1. Worktree and task-branch history: branches/worktrees bound to this task.
  const taskBranchRefs = new Set<string>();
  const currentBranch = localGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() ?? '';
  if (currentBranch && currentBranch !== 'HEAD' && citesThisTask(currentBranch)) {
    taskBranchRefs.add(currentBranch);
  }
  const detachedTaskHeads = new Set<string>();
  const sentinelByPath = new Map(
    readSentinelIndex(projectRoot).map((entry) => [entry.path, entry]),
  );
  let worktrees: ReturnType<typeof enumerateWorktrees> = [];
  try {
    worktrees = enumerateWorktrees(root);
  } catch {
    worktrees = [];
  }
  for (const wt of worktrees) {
    const adopted = sentinelByPath.get(wt.path);
    const owner = adopted?.taskId ?? worktreeTaskId(wt.branch, wt.path);
    if (owner?.toUpperCase() !== task.id.toUpperCase()) continue;
    if (wt.branch && wt.branch !== 'HEAD') taskBranchRefs.add(wt.branch);
    else if (wt.head) detachedTaskHeads.add(wt.head);
  }
  for (const entry of sentinelByPath.values()) {
    if (entry.taskId?.toUpperCase() !== task.id.toUpperCase()) continue;
    if (entry.branch && entry.branch !== 'HEAD') {
      if (localGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${entry.branch}`])) {
        taskBranchRefs.add(entry.branch);
      }
    }
  }
  const localBranches =
    localGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
      ?.split('\n')
      .map((line) => line.trim())
      .filter(Boolean) ?? [];
  for (const branch of localBranches) {
    if (citesThisTask(branch)) taskBranchRefs.add(branch);
  }

  let singleCleanBranch: { base: string; tip: string; commits: string[] } | null = null;
  const taskHeadsToInspect = [...taskBranchRefs, ...detachedTaskHeads];
  for (const ref of taskHeadsToInspect) {
    if (baseRef !== null) {
      const ahead = (
        localGit(root, [
          'rev-list',
          '--first-parent',
          '--no-merges',
          '--reverse',
          `${baseRef}..${ref}`,
        ]) ?? ''
      )
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (ahead.length > 0) {
        for (const sha of ahead) addCommit(sha);
        if (taskHeadsToInspect.length === 1) {
          const merges = (
            localGit(root, ['rev-list', '--first-parent', '--merges', `${baseRef}..${ref}`]) ?? ''
          ).trim();
          const mergeBase = localGit(root, ['merge-base', baseRef, ref])?.trim() ?? '';
          const tip =
            localGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim() ?? '';
          if (merges === '' && /^[0-9a-f]{40}$/i.test(mergeBase) && /^[0-9a-f]{40}$/i.test(tip)) {
            singleCleanBranch = { base: mergeBase, tip, commits: ahead };
          }
        }
        continue;
      }
      // Branch/worktree tip already merged into baseRef (e.g., --no-ff local merge).
      const tipSha =
        localGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim() ?? '';
      if (tipSha && isAncestorCommit(root, tipSha, baseRef)) {
        const landing = landingCommitOn(root, tipSha, baseRef);
        if (
          landing !== null &&
          landing !== tipSha &&
          localGit(root, ['rev-parse', '--verify', '--quiet', `${landing}^2`]) !== null &&
          localGit(root, ['rev-parse', '--verify', '--quiet', `${landing}^3`]) === null &&
          !isAncestorCommit(root, tipSha, `${landing}^1`) &&
          isAncestorCommit(root, tipSha, `${landing}^2`)
        ) {
          const side = (
            localGit(root, [
              'rev-list',
              '--no-merges',
              '--reverse',
              `${landing}^1..${landing}^2`,
            ]) ?? ''
          )
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
          for (const sha of side) addCommit(sha);
        } else if (landing === tipSha) {
          const msg = localGit(root, ['log', '-1', '--format=%B', tipSha]) ?? '';
          if (citesThisTask(msg) || matchesClaimant(msg)) addCommit(tipSha);
        }
      }
    } else {
      const all = (
        localGit(root, ['rev-list', '--first-parent', '--no-merges', '--reverse', ref]) ?? ''
      )
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const sha of all) addCommit(sha);
    }
  }

  // 2. Unmerged commits across local branches and worktrees citing the task or matching claim trailers.
  if (baseRef !== null) {
    const extraHeads: string[] = [];
    for (const wt of worktrees) {
      if (wt.branch === 'HEAD' && wt.head !== null && /^[0-9a-f]{40}$/i.test(wt.head)) {
        extraHeads.push(wt.head);
      }
    }
    const unmergedLog =
      localGit(root, [
        'log',
        '--no-merges',
        '--reverse',
        '-n',
        '500',
        '--format=%H%x00%B%x01',
        'HEAD',
        '--branches',
        ...extraHeads,
        '--not',
        baseRef,
      ]) ?? '';
    for (const rawEntry of unmergedLog.split('\x01')) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      const sep = entry.indexOf('\x00');
      if (sep < 0) continue;
      const sha = entry.slice(0, sep);
      const body = entry.slice(sep + 1);
      if (citesThisTask(body) || matchesClaimant(body)) addCommit(sha);
    }
  }

  // 3. Commits on the default branch (or HEAD when no default branch exists) citing the task
  //    or carrying a claimant's Cleo-Session/Cleo-Agent trailer within the claim window.
  const historyRef = baseRef ?? 'HEAD';
  const citedLog =
    localGit(root, [
      'log',
      historyRef,
      '--no-merges',
      '--reverse',
      '-n',
      '200',
      '-i',
      `--grep=${task.id}`,
      '--format=%H%x00%B%x01',
    ]) ?? '';
  for (const rawEntry of citedLog.split('\x01')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const sep = entry.indexOf('\x00');
    if (sep < 0) continue;
    const sha = entry.slice(0, sep);
    const body = entry.slice(sep + 1);
    if (citesThisTask(body)) addCommit(sha);
  }
  if (hasClaimant && earliestClaimMs !== null) {
    // Allow 60s skew because git commit timestamps have 1-second granularity.
    const minMs = earliestClaimMs - 60_000;
    const sinceSec = Math.max(0, Math.floor(minMs / 1000));
    const claimedLog =
      localGit(root, [
        'log',
        historyRef,
        '--no-merges',
        '--reverse',
        '-n',
        '200',
        `--since=${sinceSec}`,
        '--format=%H%x00%ct%x00%B%x01',
      ]) ?? '';
    for (const rawEntry of claimedLog.split('\x01')) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      const firstSep = entry.indexOf('\x00');
      const secondSep = firstSep >= 0 ? entry.indexOf('\x00', firstSep + 1) : -1;
      if (firstSep < 0 || secondSep < 0) continue;
      const sha = entry.slice(0, firstSep);
      const ctSec = Number(entry.slice(firstSep + 1, secondSep));
      const body = entry.slice(secondSep + 1);
      if (Number.isFinite(ctSec) && ctSec * 1000 >= minMs && matchesClaimant(body)) {
        addCommit(sha);
      }
    }
  }

  if (orderedCommits.length === 0) return empty;

  // Collect changed paths and unified diff without commit messages.
  const allFiles = new Set<string>();
  for (const sha of orderedCommits) {
    const changed =
      localGit(root, [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        '--diff-merges=first-parent',
        '--root',
        sha,
      ]) ?? '';
    for (const file of changed.split('\n')) {
      const trimmed = file.trim();
      if (trimmed) allFiles.add(trimmed);
    }
  }

  let rawDiff = '';
  const exactSingleBranch =
    singleCleanBranch !== null &&
    orderedCommits.length === singleCleanBranch.commits.length &&
    orderedCommits.every((sha, idx) => sha === singleCleanBranch.commits[idx]);
  if (exactSingleBranch && singleCleanBranch !== null && allFiles.size > 0) {
    rawDiff =
      localGit(root, [
        'diff',
        '--no-color',
        '--no-ext-diff',
        singleCleanBranch.base,
        singleCleanBranch.tip,
        '--',
        ...[...allFiles].sort(),
      ]) ?? '';
  } else {
    const patches: string[] = [];
    for (const sha of orderedCommits) {
      const patch =
        localGit(root, [
          'diff-tree',
          '-p',
          '--no-commit-id',
          '--no-color',
          '--no-ext-diff',
          '--diff-merges=first-parent',
          '--root',
          sha,
        ]) ?? '';
      if (patch.trim() !== '') patches.push(patch);
    }
    rawDiff = patches.join('');
  }

  const { diff, withheldPaths } = withholdDiffPaths(canonicalDiff(visibleEscapes(rawDiff)));
  const files = [...allFiles].filter((file) => !WITHHELD_PATH.test(file)).sort();
  const withheldSet = new Set(withheldPaths);
  for (const file of allFiles) {
    if (WITHHELD_PATH.test(file)) withheldSet.add(file);
  }
  const sortedWithheld = [...withheldSet].sort();
  if (files.length === 0 && diff.trim() === '') {
    return { commits: [], files: [], diff: '', withheldPaths: sortedWithheld };
  }
  return {
    commits: orderedCommits,
    files,
    diff,
    withheldPaths: sortedWithheld,
  };
}

/**
 * A local review covers the recorded proof (including non-git evidence and typed
 * results), or — when no verification proof is recorded (such as strict projects
 * with `verification.enabled: false`) — the task's commits, changed files and
 * unified diff discovered from claim and worktree history (T15867).
 */
async function localReviewHead(
  projectRoot: string,
  accessor: DataAccessor,
  task: Task,
  rows: readonly AcRow[],
  claimRows?: readonly ClaimAuthorRow[],
): Promise<LocalReviewPayload> {
  // Criterion-only receipts change the proof without changing a verification gate.
  const bindings = await accessor.getAcBindings(rows.map((row) => row.id));
  const activeBindings = bindings.filter((b) => !b.stale).sort((a, b) => a.id.localeCompare(b.id));
  const evidence = task.verification?.evidence ?? {};
  const gateResults = task.verification?.gateResults ?? [];
  const hasEvidence = Object.values(evidence).some(
    (entry) => entry !== undefined && entry !== null,
  );
  if (activeBindings.length > 0 || hasEvidence || gateResults.length > 0) {
    const diff = canonicalJson({ bindings: activeBindings, evidence, gateResults });
    return {
      diff,
      headSha: createHash('sha256').update(diff).digest('hex'),
      withheldPaths: [],
      commits: [],
      hasWork: true,
    };
  }
  const claims = claimRows ?? (await claimHistory(accessor, task.id));
  const work = await discoverLocalGitWork(projectRoot, task, claims);
  if (work.commits.length > 0 && (work.files.length > 0 || work.diff.trim() !== '')) {
    const diff = canonicalJson({
      commits: work.commits,
      files: work.files,
      diff: work.diff,
    });
    return {
      diff,
      headSha: createHash('sha256').update(diff).digest('hex'),
      withheldPaths: work.withheldPaths,
      commits: work.commits,
      hasWork: true,
    };
  }
  const emptyDiff = canonicalJson({ bindings: [], evidence: {}, gateResults: [] });
  return {
    diff: emptyDiff,
    headSha: createHash('sha256').update(emptyDiff).digest('hex'),
    withheldPaths: work.withheldPaths,
    commits: [],
    hasWork: false,
  };
}

function localVerdictFix(taskId: string, ac: string): string {
  return `After recording the evidence, have a non-author run \`cleo review packet local --task ${taskId}\` and record each met criterion with \`cleo review verdict local --task ${taskId} --ac ${ac} --met --reason "<proof>" --packet <packetSha256>\`.`;
}

function claimHistory(accessor: DataAccessor, taskId: string) {
  return accessor.queryAuditLog({
    taskIds: [taskId],
    actions: CLAIM_AUTHOR_ACTIONS,
    limit: Number.MAX_SAFE_INTEGER,
  });
}

/** Evidence authors stay authors even after another session replaces their evidence. */
async function localEvidenceWriters(
  projectRoot: string,
  accessor: DataAccessor,
  taskId: string,
): Promise<ReviewAuthors> {
  const { gateWritesFor } = await import('./gate-audit.js');
  const { CRITERION_RECEIPT_ACTION } = await import('./criterion-receipt.js');
  const sessions = new Set<string>();
  const agents = new Set<string>();
  const add = (sessionId?: string | null, agent?: string) => {
    if (typeof sessionId === 'string' && sessionId) sessions.add(sessionId);
    if (typeof agent === 'string' && agent && !['unknown', 'agent', 'system'].includes(agent))
      agents.add(agent);
  };
  const rows = await accessor.queryAuditLog({
    taskIds: [taskId],
    actions: ['gate.verify', 'gate.verify.typed', 'gate.set', CRITERION_RECEIPT_ACTION],
    limit: Number.MAX_SAFE_INTEGER,
  });
  for (const row of rows) {
    if (row.action === 'gate.set') {
      const result: Partial<DispatchResponse> = JSON.parse(row.afterJson ?? '{}');
      const params: Partial<import('../validation/engine-ops.js').GateVerifyParams> = JSON.parse(
        row.detailsJson ?? '{}',
      );
      if (result?.success === false || params?.reset || params?.value === false) continue;
      add(row.sessionId, params?.agent);
    }
    add(row.sessionId, row.actor);
  }
  for await (const entry of gateWritesFor(projectRoot, taskId)) {
    add(entry.sessionId, entry.agent);
    if (entry._sig) add(entry._sig.sessionId, entry._sig.agentId);
  }
  return { sessionIds: [...sessions], agentIds: [...agents] };
}

/** Check local verdicts against the same evidence and criterion rows the completion would write. */
export async function localReviewBlocker(
  projectRoot: string,
  accessor: DataAccessor,
  task: Task,
  rows: readonly AcRow[],
  changeSet?: TaskChangeSet,
): Promise<DonePlanBlocker | undefined> {
  if (!rows.length || worktreeScope.getStore()?.typedGateCommit) return;
  const texts = new Map(rows.map((row) => [`AC${row.ordinal}`, row.text]));
  const acs = [...texts.keys()];
  // A PR number or a provenance waiver alone says nothing about review of this task.
  const heads = new Map<number, string>();
  if (task.verification?.gates.implemented) {
    for (const atom of task.verification.evidence?.implemented?.atoms ?? []) {
      if (atom.kind !== 'pr' || atom.taskId !== task.id) continue;
      if (atom.headSha) heads.set(atom.prNumber, atom.headSha);
    }
  }
  if (changeSet?.source === 'pr' && changeSet.prNumber && changeSet.prHeadSha)
    heads.set(changeSet.prNumber, changeSet.prHeadSha);
  for (const [pr, head] of heads) {
    const reviews = await verdictRows(accessor, task.id, pr, REVIEW_VERDICT_ACTION);
    if (!judgeReviewVerdicts(reviews, acs, head, texts).gaps.length) return;
  }
  const verdicts = await verdictRows(accessor, task.id, LOCAL_REVIEW, REVIEW_VERDICT_ACTION);
  const claims = await claimHistory(accessor, task.id);
  const localHead = await localReviewHead(projectRoot, accessor, task, rows, claims);
  if (!localHead.hasWork) {
    const firstAc = acs[0] ?? 'AC1';
    const why = localVerdictFix(task.id, firstAc);
    return {
      code: 'review-required',
      message: `${task.id} has no recorded evidence or local git work to review. ${why}`,
      next: { command: `cleo review packet local --task ${task.id}`, why },
    };
  }
  const commitMessages =
    verdicts.length && localHead.commits.length
      ? ((await localCommitMessages(projectRoot, task, localHead.commits)) ?? [])
      : [];
  // A reviewer who subsequently takes over the work is now an author too.
  const authors = verdicts.length
    ? reviewAuthors(
        task,
        claims,
        commitMessages,
        undefined,
        null,
        await localEvidenceWriters(projectRoot, accessor, task.id),
      )
    : undefined;
  const { gaps } = judgeReviewVerdicts(verdicts, acs, localHead.headSha, texts, authors);
  const first = gaps[0];
  if (!first) return;
  const why = localVerdictFix(task.id, first.ac);
  return {
    code: 'review-required',
    message: `${task.id} needs independent review. ${gaps.map((g) => `${g.kind}: ${g.reason}`).join(' ')} ${why}`,
    next: { command: `cleo review packet local --task ${task.id}`, why },
  };
}

async function localCommitMessages(
  projectRoot: string,
  task: Task,
  discoveredCommits: readonly string[] = [],
): Promise<string[] | null> {
  const recorded = (task.verification?.evidence?.implemented?.atoms ?? []).flatMap((atom) =>
    atom.kind === 'commit' ? [atom.sha] : [],
  );
  const commits = [...new Set([...recorded, ...discoveredCommits])];
  if (!commits.length) return [];
  if (!commits.every((sha) => /^[0-9a-f]{7,40}$/i.test(sha))) return null;
  const { resolveChangeSetRoot } = await import('./change-set.js');
  const { runGit } = await import('../tools/shell.js');
  const result = await runGit({
    cwd: resolveChangeSetRoot(projectRoot, task.id).root,
    args: ['--no-replace-objects', 'show', '--no-patch', '--format=%B', ...commits, '--'],
    timeoutMs: 10000,
  });
  return result.code === 0 ? [result.stdout] : null;
}

/**
 * Build a review packet from the task criteria and either its recorded evidence or a PR diff.
 *
 * @param projectRoot - Project root (task store and `gh` working directory).
 * @param prNumber - The PR or {@link LOCAL_REVIEW} for a task without a PR.
 * @param taskId - The task under review.
 * @param deps - GitHub access.
 * @throws CleoError when the task or the PR cannot be read, or the head moved while reading.
 */
export async function buildReviewPacket(
  projectRoot: string,
  prNumber: number,
  taskId: string,
  deps: ReviewDeps = defaultReviewDeps,
): Promise<ReviewPacket> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const task = await accessor.loadSingleTask(taskId);
  if (task === null)
    // @sync-invariant none:input-shape an unknown task is refused before anything is read or written
    throw new CleoError(ExitCode.NOT_FOUND, `Task ${taskId} not found`, {
      fix: 'cleo find "<title words>" --include-archive',
    });
  const rows = await accessor.getAcRows(taskId);
  const acs = [...rows]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((r) => ({ alias: `AC${r.ordinal}`, text: normalizeAcText(r.text) }));
  if (prNumber === LOCAL_REVIEW) {
    const { diff, headSha, withheldPaths } = await localReviewHead(
      projectRoot,
      accessor,
      task,
      rows,
    );
    return {
      prNumber,
      headSha,
      taskId,
      acs,
      diff,
      withheldPaths,
      packetSha256: packetHash(headSha, '', taskId, acs, diff),
    };
  }
  const unreadable = (): CleoError =>
    // @sync-invariant none:input-shape a PR gh cannot read is refused before anything is written
    new CleoError(ExitCode.NOT_FOUND, `PR #${prNumber} could not be read with gh`, {
      fix: 'Check `gh auth status` and that the PR number belongs to this repository.',
    });
  const before = await deps.prHead(projectRoot, prNumber);
  const raw = before === null ? null : await deps.prDiff(projectRoot, prNumber);
  const after = raw === null ? null : await deps.prHead(projectRoot, prNumber);
  // @sync-invariant none:input-shape a PR gh cannot read is refused before anything is written
  if (before === null || raw === null || after === null) throw unreadable();
  if (before !== after) {
    // @sync-invariant none:input-shape a PR head that moved mid-read is refused before anything is written
    throw new CleoError(
      ExitCode.CONTEXT_STALE,
      `PR #${prNumber} moved from ${before.slice(0, 7)} to ${after.slice(0, 7)} while its diff was read`,
      { fix: `Run \`cleo review packet ${prNumber} --task ${taskId}\` again.` },
    );
  }
  const { diff, withheldPaths } = withholdDiffPaths(canonicalDiff(visibleEscapes(raw.diff)));
  return {
    prNumber,
    headSha: after,
    taskId,
    acs,
    diff,
    withheldPaths,
    packetSha256: packetHash(after, raw.mergeBaseSha, taskId, acs, diff),
  };
}

/**
 * The identities that authored a task (T14122): its current claim holder,
 * every session that ever claimed it, including a claim since released or
 * refocused (T14213), every holder a hand-off or take-over replaced, and the
 * session and agent named by the `Cleo-Session:` / `Cleo-Agent:` trailers of
 * the PR's commits (T14718). The filer (the task's provenance) is not an
 * author while any of those exist: filing a task is not producing its change.
 * With a `fallback` (T14850) and none of those, the assignee, else the filer, is presumed.
 * A session whose only hold was a take-over of an expired claim, made to dispatch a worker
 * ({@link TASK_CLAIM_DISPATCH_ACTION}, T15055), is left out unless a trailer or the current
 * claim names it or its marker is not cleared (`clearedHeads`, {@link clearedDispatchHeads}).
 *
 * @param task - The task.
 * @param claimRows - Its claim audit rows ({@link CLAIM_AUTHOR_ACTIONS}); a row's `action`, when given, keeps a forced release's releaser out (T14213).
 * @param commitMessages - The full messages of the PR's commits ({@link ReviewDeps.prCommitMessages}).
 * @param fallback - Presume the assignee, else the filer, when nothing else names an author (T14850).
 * @param clearedHeads - Hand-off heads whose PR commits all descend from them ({@link clearedDispatchHeads}); null leaves every dispatcher an author.
 * @param writers - Sessions and agents that wrote evidence on a local task.
 */
export function reviewAuthors(
  task: Pick<Task, 'claim'> & Partial<Pick<Task, 'assignee' | 'provenance'>>,
  claimRows: readonly ClaimAuthorRow[],
  commitMessages: readonly string[],
  fallback: ReviewAuthorFallback | undefined = undefined,
  clearedHeads: ReadonlySet<string> | null = null,
  writers?: ReviewAuthors,
): ReviewAuthors {
  const sessions = new Set(writers?.sessionIds);
  const agents = new Set(writers?.agentIds);
  const add = (holder: { sessionId?: unknown; agentId?: unknown } | null | undefined): void => {
    if (typeof holder?.sessionId === 'string' && holder.sessionId !== '') {
      sessions.add(holder.sessionId);
    }
    if (typeof holder?.agentId === 'string' && holder.agentId !== '') agents.add(holder.agentId);
  };
  add(task.claim);
  const trailerSessions = trailerValues(commitMessages, COMMIT_SESSION_TRAILER);
  for (const sessionId of trailerSessions) add({ sessionId });
  for (const agentId of trailerValues(commitMessages, COMMIT_AGENT_TRAILER)) add({ agentId });
  // T15055: a lead that took over an expired claim only to dispatch a worker is not an author.
  const dispatchers = dispatchOnlySessions(
    task.claim?.sessionId ?? null,
    claimRows,
    new Set(trailerSessions),
    clearedHeads,
  );
  for (const row of claimRows) {
    if (row.action === TASK_CLAIM_DISPATCH_ACTION) continue;
    for (const json of [row.beforeJson, row.afterJson]) {
      if (json === null) continue;
      try {
        const holder = JSON.parse(json) as { sessionId?: unknown; agentId?: unknown } | null;
        if (typeof holder?.sessionId === 'string' && dispatchers.has(holder.sessionId)) continue;
        add(holder);
      } catch {
        // A malformed row names nobody.
      }
    }
    if (
      (row.action === undefined || !RELEASER_ACTIONS.has(row.action)) &&
      !(typeof row.sessionId === 'string' && dispatchers.has(row.sessionId))
    ) {
      add({ sessionId: row.sessionId });
    }
  }
  if (fallback !== undefined && sessions.size === 0 && agents.size === 0) {
    // T14850: nothing proves who delivered the task. Presume the union of the
    // assignee and the filer (never one instead of the other, so naming a
    // placeholder assignee cannot drop the filer), so a reviewer who is either
    // identity is refused. A presumed author set never lets a verdict through on
    // its own: see recordReviewVerdict.
    const presumedAssignee = typeof task.assignee === 'string' && task.assignee !== '';
    if (presumedAssignee) agents.add(task.assignee as string);
    add({ sessionId: task.provenance?.sessionId, agentId: task.provenance?.createdBy });
    for (const row of fallback.createdRows ?? []) {
      add({ sessionId: row.sessionId });
      // The creation row's actor is the filer's agent when one was recorded.
      const actor = (row as { actor?: unknown }).actor;
      if (typeof actor === 'string' && actor !== '' && actor !== 'system' && actor !== 'agent') {
        agents.add(actor);
      }
    }
    if (sessions.size > 0 || agents.size > 0) {
      return {
        sessionIds: [...sessions].sort(),
        agentIds: [...agents].sort(),
        fallback: presumedAssignee ? 'assignee' : 'filer',
      };
    }
  }
  return { sessionIds: [...sessions].sort(), agentIds: [...agents].sort() };
}

/**
 * Characters that carry no identity (T14859, T14885): Unicode default-ignorable code points
 * (zero-width characters, the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, variation
 * selectors), format characters (BOM, soft hyphen), control characters and whitespace.
 */
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\s]/gu;

/** Drop a trailing `@host` (a leading `@` is not a host). */
function dropHost(name: string): string {
  const at = name.indexOf('@');
  return at > 0 ? name.slice(0, at) : name;
}

/**
 * Opt-in for {@link reviewAuthors} (T14850): when no claim or commit trailer
 * names an author, presume the task's assignee, else its filer. Only the
 * verdict path asks for it; dispatch and request routing keep the strict set.
 */
export interface ReviewAuthorFallback {
  /** The task's `task_created` audit rows: the filer of a task whose provenance was never stored. */
  createdRows?: readonly (Pick<TaskAuditLogRow, 'sessionId'> &
    Partial<Pick<TaskAuditLogRow, 'actor'>>)[];
}

/**
 * One identity key for the author/self-review comparison (T14852, T14859): NFKD first (full-width
 * letters become ASCII, accented letters split into base letter plus combining mark), then
 * format/zero-width characters, control characters, whitespace and combining marks are removed
 * (`Cléo-Dev` is `cleo-dev`), a trailing `@host` is dropped (`cleo-dev@mac-mini` is
 * `cleo-dev`), the rest is lowercased and folded through the UTS #39 confusables skeleton (T14885), and
 * every remaining non-alphanumeric character is removed (`CleoDev`, `cleo-dev`, `Cleo Dev` are
 * one identity). A handle that keeps a letter outside a-z after folding (CJK, и, п, ...), or has no
 * Latin letter or digit left, falls back to the folded string with punctuation dropped (letters of
 * any script kept), so 全栈-1, 测试-1
 * and 1 stay distinct and two different such agents never share the empty key. A leading
 * `@` is not a host.
 */
export function identityKey(name: string): string {
  const decomposed = dropHost(name.normalize('NFKD').replace(IGNORABLE, ''));
  let folded = '';
  for (const ch of decomposed.replace(/\p{M}/gu, '')) folded += foldConfusable(ch);
  const key = folded.replace(/[^a-z0-9]+/g, '');
  // A letter that is still not a-z after folding (CJK, и, п, ...) carries identity of its own:
  // stripping it would make 全栈-1, 测试-1 and 1 one key, and иван become bah (T14859).
  const keepsForeignLetter = /(?![a-z])\p{L}/u.test(folded);
  if (key !== '' && !keepsForeignLetter) return key;
  // The fallback is the folded string itself (accents, zero-width characters and confusables
  // already folded), keeping letters of any script and digits but dropping punctuation, so a
  // look-alike letter still folds when the handle also has a foreign letter (T14859).
  const kept = folded.replace(/[^\p{L}\p{N}]+/gu, '');
  if (kept !== '') return kept;
  return dropHost(name.normalize('NFKC').replace(IGNORABLE, '')).toLowerCase();
}

/** The UTS #39 confusables table, parsed on first use (T14885). */
let confusables: Map<string, string> | undefined;
const confusableCache = new Map<string, string>();

function confusableTable(): Map<string, string> {
  if (confusables === undefined) {
    confusables = new Map();
    for (const line of CONFUSABLES_DATA.split('\n')) {
      const [from] = line;
      if (from !== undefined) confusables.set(from, line.slice(from.length));
    }
  }
  return confusables;
}

/** NFKD, then combining marks removed. */
function stripMarks(s: string): string {
  return s.normalize('NFKD').replace(/\p{M}/gu, '');
}

/** The UTS #39 skeleton of a string: each character mapped to its prototype until it settles. */
function skeleton(s: string): string {
  const table = confusableTable();
  let out = stripMarks(s);
  for (let i = 0; i < 4; i++) {
    let next = '';
    for (const ch of out) next += table.get(ch) ?? ch;
    next = stripMarks(next);
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * One character folded for the identity key (T14885): lowercased, and a non-ASCII character
 * replaced by its UTS #39 skeleton, tried as written, uppercased and lowercased (the table is
 * case-sensitive, so Cyrillic н only reaches h through Н). The first candidate made only of
 * a-z and 0-9 wins; otherwise the as-written skeleton, lowercased, stands.
 */
function foldConfusable(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x80) return ch.toLowerCase();
  const cached = confusableCache.get(ch);
  if (cached !== undefined) return cached;
  // Lowercase first (T14885 review): UTS #39 maps Greek Ι U+0399 and Cyrillic І
  // U+0406 to 'l', while ASCII I lowercases to i. The skeleton of the lowercased
  // character keeps Ι/І folding to i, as the base did.
  const candidates = [ch.toLowerCase(), ch, ch.toUpperCase()].map((c) => skeleton(c).toLowerCase());
  const folded = candidates.find((c) => /^[a-z0-9]+$/.test(c)) ?? candidates[0] ?? ch;
  confusableCache.set(ch, folded);
  return folded;
}

/** Whether `reviewer` is one of `authors`, by session or by agent, compared with {@link identityKey} (T14852). */
export function reviewerIsAuthor(
  authors: Pick<ReviewAuthors, 'sessionIds' | 'agentIds'>,
  reviewer: { sessionId: string | null; agentId: string | null },
): boolean {
  const sessions = new Set(authors.sessionIds.map(identityKey));
  const agents = new Set(authors.agentIds.map(identityKey));
  if (reviewer.sessionId !== null && sessions.has(identityKey(reviewer.sessionId))) return true;
  if (reviewer.agentId !== null && reviewer.agentId !== '') {
    const key = identityKey(reviewer.agentId);
    if (agents.has(key) || sessions.has(key)) return true;
  }
  return false;
}

/** What {@link recordReviewVerdict} records. */
export interface ReviewVerdictInput {
  /** The PR or {@link LOCAL_REVIEW} for a task without a PR. */
  prNumber: number;
  /** The task. */
  taskId: string;
  /** The criterion alias (`AC2`). */
  ac: string;
  /** Whether the diff implements it. */
  verdict: 'met' | 'unmet';
  /** Why. */
  reason: string;
  /** The {@link ReviewPacket.packetSha256} the reviewer judged. */
  packetSha256: string;
  /** For a `met`: the id of the earlier non-author `unmet` verdict on this head it answers (T14128). */
  answers?: string;
  /** Record a shadow verdict (T14372): every check still applies; it never counts toward a merge. */
  shadow?: boolean;
  /** Reject the verdict when the retained claim generation differs (task/v1 fencing). */
  expectedEpoch?: number;
}

/**
 * The reviewer recording a verdict or review record: the caller's own bound CLEO session and the
 * agent its session registered under (`CLEO_AGENT_ID` only as the fallback for a session with no
 * handle). Shared by {@link recordReviewVerdict} and `addReviewRecord` (T14925).
 *
 * @param projectRoot - Project root.
 * @param env - The reviewer's environment (session binding, `CLEO_AGENT_ID`).
 * @returns The reviewer's session id and agent id.
 * @throws CleoError when the caller has no bound session, `CLEO_AGENT_ID` names another agent
 *   than the session handle, or no agent identity resolves.
 */
export async function resolveReviewer(
  projectRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<{ sessionId: string; agentId: string }> {
  const { ensureAgentSession, resolveBoundSession } = await import('../store/session-store.js');
  // T14269: an agent in a shared harness session reviews as its own session.
  const { resolveTerminalKeys } = await import('../sessions/terminal-identity.js');
  await ensureAgentSession(projectRoot, resolveTerminalKeys({ env }), env);
  const bound = await resolveBoundSession(projectRoot, env);
  if (bound === null) {
    // @sync-invariant none:local-only the reviewer's own session binding is local; nothing is written without it
    throw new CleoError(
      ExitCode.SESSION_UNBOUND,
      'A review verdict is recorded under the reviewer’s own CLEO session, and this caller has none',
      {
        fix: 'Start a reviewer session (`cleo session start --scope global --name "review #<pr>"`) and run the verdict with CLEO_SESSION_ID set to it.',
      },
    );
  }
  const { assertSessionHolder } = await import('../sessions/role-guard.js');
  await assertSessionHolder(projectRoot, bound.session.id);
  // T14852: the reviewer's agent is the handle its bound session registered under; CLEO_AGENT_ID
  // is only the fallback for a session that carries no handle. A caller sets CLEO_AGENT_ID freely,
  // so a value that names a different agent than the session handle is refused, never trusted.
  const envAgent = (env['CLEO_AGENT_ID'] ?? '').trim();
  const sessionAgent = (bound.session.agentHandle || bound.session.agentIdentifier || '').trim();
  if (
    envAgent !== '' &&
    sessionAgent !== '' &&
    identityKey(envAgent) !== identityKey(sessionAgent)
  ) {
    // @sync-invariant none:input-shape a verdict whose CLEO_AGENT_ID disagrees with the session handle is refused before the verdict row is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `CLEO_AGENT_ID=${envAgent} names a different agent than the bound session ${bound.session.id} (handle ${sessionAgent}); a review verdict is recorded as the session's own agent`,
      {
        fix: `Unset CLEO_AGENT_ID, or set it to ${sessionAgent}, and record the verdict again. To review as another agent, use that agent's own CLEO session.`,
      },
    );
  }
  const reviewerAgent = sessionAgent || envAgent;
  if (reviewerAgent === '') {
    // @sync-invariant none:input-shape a verdict from a reviewer with no resolvable agent identity is refused before the verdict row is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `The bound session ${bound.session.id} has no agent handle and CLEO_AGENT_ID is unset, so the reviewer has no identity and an independent review cannot be proven`,
      {
        fix: 'Record the verdict with CLEO_AGENT_ID=<your agent id>, or from a session started under your agent handle.',
      },
    );
  }
  return { sessionId: bound.session.id, agentId: reviewerAgent };
}

/**
 * Record one reviewer's verdict on one criterion, bound to the PR head or local evidence
 * (T14122). The packet is rebuilt and must hash to `packetSha256`, so the
 * verdict is about exactly the diff and criterion text the reviewer saw on
 * the current head.
 *
 * @param projectRoot - Project root.
 * @param input - The verdict.
 * @param opts - The reviewer's environment (session binding, `CLEO_AGENT_ID`) and GitHub access.
 * @returns The recorded verdict.
 * @throws CleoError when the reviewer is unbound or an author, the task has no recorded author,
 *   the criterion is unknown, the reason is empty, or the packet no longer matches.
 */
export async function recordReviewVerdict(
  projectRoot: string,
  input: ReviewVerdictInput,
  opts: { env?: NodeJS.ProcessEnv; deps?: ReviewDeps } = {},
): Promise<ReviewVerdict> {
  const env = opts.env ?? process.env;
  const reason = input.reason.trim();
  if (reason === '') {
    // @sync-invariant none:input-shape an empty verdict reason is refused before anything is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'A review verdict needs a --reason', {
      fix: 'Say what in the diff does or does not implement the criterion.',
    });
  }
  if (input.shadow === true && input.answers !== undefined) {
    // @sync-invariant none:input-shape a shadow verdict answers nothing; refused before anything is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'A shadow verdict cannot --answers a verdict', {
      fix: 'Drop --answers: a shadow verdict is compared with the counted ones, never answers them.',
    });
  }
  const reviewer = await resolveReviewer(projectRoot, env);

  const local = input.prNumber === LOCAL_REVIEW;
  const target = local ? 'local' : input.prNumber;
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const task = await accessor.loadSingleTask(input.taskId);
  if (task === null)
    // @sync-invariant none:input-shape an unknown task is refused before anything is written
    throw new CleoError(ExitCode.NOT_FOUND, `Task ${input.taskId} not found`, {
      fix: 'cleo find "<title words>" --include-archive',
    });
  const claimRows = await claimHistory(accessor, input.taskId);
  let packet: ReviewPacket;
  let localHead: LocalReviewPayload | null = null;
  if (local) {
    const rows = await accessor.getAcRows(input.taskId);
    const acs = [...rows]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((r) => ({ alias: `AC${r.ordinal}`, text: normalizeAcText(r.text) }));
    localHead = await localReviewHead(projectRoot, accessor, task, rows, claimRows);
    packet = {
      prNumber: LOCAL_REVIEW,
      headSha: localHead.headSha,
      taskId: input.taskId,
      acs,
      diff: localHead.diff,
      withheldPaths: localHead.withheldPaths,
      packetSha256: packetHash(localHead.headSha, '', input.taskId, acs, localHead.diff),
    };
  } else {
    packet = await buildReviewPacket(projectRoot, input.prNumber, input.taskId, opts.deps);
  }
  const criterion = packet.acs.find((a) => a.alias === input.ac);
  if (criterion === undefined) {
    // @sync-invariant none:input-shape an unknown criterion alias is refused before anything is written
    throw new CleoError(
      ExitCode.NOT_FOUND,
      `${input.taskId} has no criterion ${input.ac} (it has ${packet.acs.map((a) => a.alias).join(', ') || 'none'})`,
      { fix: `cleo review packet ${target} --task ${input.taskId}` },
    );
  }
  if (packet.packetSha256 !== input.packetSha256) {
    // @sync-invariant none:input-shape a packet that no longer matches the PR head is refused before anything is written
    throw new CleoError(
      ExitCode.CONTEXT_STALE,
      `The packet for ${local ? 'local evidence' : `PR #${input.prNumber}`} and ${input.taskId} changed since it was reviewed (now head ${packet.headSha.slice(0, 7)})`,
      {
        fix: `Run \`cleo review packet ${target} --task ${input.taskId}\`, review the new packet, and record the verdict with its packetSha256.`,
      },
    );
  }
  if (localHead !== null && !localHead.hasWork) {
    // @sync-invariant none:input-shape a local review packet with no recorded evidence or git work is refused before any verdict is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `${input.taskId} has no recorded evidence or local git work to review, so a local review verdict cannot be recorded`,
      {
        fix: `Commit the task's changes on its branch or worktree (or record verification evidence), then rebuild the packet with \`cleo review packet local --task ${input.taskId}\`.`,
      },
    );
  }

  const createdRows = await accessor.queryAuditLog({
    taskIds: [input.taskId],
    actions: ['task_created'],
  });
  const deps = opts.deps ?? defaultReviewDeps;
  const commitMessages = local
    ? await localCommitMessages(projectRoot, task, localHead?.commits ?? [])
    : await deps.prCommitMessages(projectRoot, input.prNumber);
  if (commitMessages === null) {
    // @sync-invariant none:input-shape unreadable commits prevent proving review independence
    throw new CleoError(
      ExitCode.NOT_FOUND,
      `The commits of ${local ? input.taskId : `PR #${input.prNumber}`} could not be read, so its authors cannot be named`,
      {
        fix: local
          ? 'Run the review in the checkout containing the recorded commits.'
          : 'Check `gh auth status` and that the PR number belongs to this repository.',
      },
    );
  }
  // T14850: a task filed with `cleo add` and delivered without `cleo claim` or commit
  // trailers has only a presumed assignee or filer, insufficient to prove independence.
  // T15055: a dispatch marker counts only when every PR commit descends from its recorded head.
  const clearedHeads = local
    ? null
    : await clearedDispatchHeads(projectRoot, input.prNumber, claimRows, deps);
  const authors = reviewAuthors(
    task,
    claimRows,
    commitMessages,
    { createdRows },
    clearedHeads,
    local ? await localEvidenceWriters(projectRoot, accessor, task.id) : undefined,
  );
  if (authors.sessionIds.length === 0 && authors.agentIds.length === 0) {
    // @sync-invariant none:input-shape a task with no recorded author is refused before the verdict row is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `${input.taskId} has no recorded author, so an independent review cannot be proven`,
      // T14300: `cleo claim` records the author without starting the task, so it
      // works while the task is blocked on a dependency (where `cleo start`
      // refuses). It must run in the author's session: the reviewer who ran it
      // would become an author and be refused.
      {
        codeName: 'E_AUTHOR_UNPROVEN',
        fix: `No claim, commit trailer, assignee or filer names an author of ${input.taskId}. The session that delivers it (never the reviewer) runs \`cleo claim ${input.taskId}\` (as \`CLEO_SESSION_ID=<author session id> cleo claim ${input.taskId}\` when that session is not the shell's own; it works while the task is blocked), then record the verdict again from the reviewer's own session. (Commits made with CLEO_SESSION_ID or CLEO_AGENT_ID set carry ${COMMIT_SESSION_TRAILER}/${COMMIT_AGENT_TRAILER} trailers that name their author without a claim, and \`cleo add\` run under a bound session records its filer, which this check falls back to.)`,
      },
    );
  }
  if (authors.fallback !== undefined) {
    // T14850 B4, fail closed: with no claim and no commit trailer, nobody can tell who
    // delivered the change. The presumed assignee and filer are only a lower bound, so a
    // worker who delivered without claiming could be any other reviewer. The verdict is
    // refused until the delivering session claims the task, which records the real author.
    // @sync-invariant none:input-shape a verdict on a task whose author is only presumed is refused before the verdict row is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `${input.taskId} has no proven author: no claim and no Cleo-Session/Cleo-Agent commit trailer names who delivered it, only its presumed ${authors.fallback === 'assignee' ? 'assignee and filer' : 'filer'}, so an independent review cannot be proven`,
      {
        codeName: 'E_AUTHOR_UNPROVEN',
        fix: `The session that delivered ${input.taskId} (never the reviewer) runs \`cleo claim ${input.taskId}\` (as \`CLEO_SESSION_ID=<author session id> cleo claim ${input.taskId}\` when that session is not the shell's own; it works while the task is blocked), then record the verdict again from the reviewer's own session.`,
      },
    );
  }

  if (reviewerIsAuthor(authors, reviewer)) {
    // @sync-invariant none:input-shape a reviewer who is an author is refused before the verdict row is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `The reviewer (session ${reviewer.sessionId}${reviewer.agentId ? `, agent ${reviewer.agentId}` : ''}) is an author of ${input.taskId}; a verdict must come from someone else`,
      {
        fix: local
          ? localVerdictFix(input.taskId, input.ac)
          : 'Hand the packet to a reviewer agent that runs under its own CLEO session and agent id.',
      },
    );
  }

  // T14372: a worker's verdict binds to its dispatch: the dispatch's agent id,
  // the session the dispatch created, this head and the dispatch's mode. A
  // `reviewer-*` id or a dispatched session alone proves nothing.
  const dispatches = await reviewDispatchesFor(projectRoot, input.taskId, input.prNumber);
  // Reserve the generated dispatch ids, including when the dispatch row is missing.
  // An ordinary name like reviewer-design says nothing about how the agent started.
  const workerClaimed =
    input.shadow === true ||
    /^reviewer-(?:shadow|counted)-pr[0-9]+-[a-f0-9]{7}$/i.test(reviewer.agentId) ||
    dispatches.some(
      (d) =>
        d.reviewerSessionId === reviewer.sessionId ||
        identityKey(d.reviewerAgentId) === identityKey(reviewer.agentId),
    );
  if (!workerClaimed) {
    await assertIndependentReviewer(projectRoot, input, reviewer.agentId, authors);
  } else {
    const bound = dispatches.find(
      (d) =>
        d.reviewerAgentId === reviewer.agentId &&
        d.reviewerSessionId === reviewer.sessionId &&
        d.headSha === packet.headSha,
    );
    if (bound === undefined) {
      // @sync-invariant none:input-shape a worker verdict with no matching dispatch is refused before the verdict row is written
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `No dispatch of ${input.taskId} on PR #${input.prNumber} at head ${packet.headSha.slice(0, 7)} names agent ${reviewer.agentId ?? '(none)'} with session ${reviewer.sessionId}`,
        {
          fix: `A reviewer worker records only under the CLEO_SESSION_ID and CLEO_AGENT_ID its \`cleo review dispatch\` brief names, on that head; a reviewer named with \`cleo review request ${input.prNumber} --task ${input.taskId} --reviewer <agent>\` records counted verdicts under its own session; the lead records without --shadow under its own identity.`,
        },
      );
    }
    // T14403: the session id is readable from audit rows; the secret is not.
    const secret = reviewerSecret(env);
    if (secret === '' || !secretMatches(secret, bound.reviewerSecretSha256)) {
      // @sync-invariant none:input-shape a worker verdict without its dispatch's secret is refused before the verdict row is written
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `${secret === '' ? 'No' : 'The wrong'} per-dispatch secret for the dispatch of ${input.taskId} on PR #${input.prNumber} at head ${packet.headSha.slice(0, 7)}: a verdict under a dispatch needs the secret its dispatcher handed the reviewer`,
        {
          fix: `Only the dispatched reviewer records under this dispatch, with ${REVIEW_SECRET_FILE_ENV} set to the secret file its dispatch returned (or ${REVIEW_SECRET_ENV} set by the process that spawned it); the lead records without --shadow under its own identity.`,
        },
      );
    }
    if ((bound.mode === 'shadow') !== (input.shadow === true)) {
      // @sync-invariant none:input-shape a worker verdict whose kind differs from its dispatch is refused before the verdict row is written
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `This reviewer was dispatched in ${bound.mode} mode, so its verdict must ${bound.mode === 'shadow' ? 'carry' : 'not carry'} --shadow`,
        { fix: 'Record the verdict exactly as the dispatch brief says.' },
      );
    }
  }

  if (input.answers !== undefined) {
    // T14908: an unmet carried to this head (the net diff is unchanged) is answered on this head.
    const answered = (
      await reviewVerdictsCarriedTo(
        projectRoot,
        input.taskId,
        input.prNumber,
        packet.headSha,
        opts.deps ?? defaultReviewDeps,
      )
    ).find((v) => v.id === input.answers);
    if (
      input.verdict !== 'met' ||
      answered === undefined ||
      answered.verdict !== 'unmet' ||
      answered.ac !== input.ac ||
      answered.headSha !== packet.headSha
    ) {
      // @sync-invariant none:input-shape an answer naming no unmet verdict on this criterion and head is refused before the verdict row is written
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `--answers ${input.answers} names no unmet verdict on ${input.ac} of ${input.taskId} at head ${packet.headSha.slice(0, 7)}, or the new verdict is not met`,
        {
          fix: local
            ? `Check the unmet verdict id in \`cleo done ${input.taskId} --plan\`.`
            : `List the verdicts with \`cleo review check ${input.prNumber} --task ${input.taskId}\`; only a met verdict answers an unmet one.`,
        },
      );
    }
  }
  const acRow = (await accessor.getAcRows(input.taskId)).find((r) => `AC${r.ordinal}` === input.ac);
  // T14865: recording the same verdict again is idempotent. When this reviewer's latest
  // verdict on this criterion and head already says the same thing about the same packet
  // and criterion text, that verdict is returned and no row is added. A different outcome,
  // head, packet, criterion text or --answers still records a new verdict that supersedes.
  const repeat = await repeatedVerdict(projectRoot, input, {
    headSha: packet.headSha,
    packetSha256: packet.packetSha256,
    acTextSha256: acRow ? acTextSha256(acRow.text) : undefined,
    reviewer,
  });
  if (repeat !== undefined) {
    if (input.expectedEpoch !== undefined) {
      // @sync-side-effect task.claim.stale-epoch the no-op write proves the expected generation before an idempotent return
      await accessor.updateTaskFields(
        input.taskId,
        {},
        {
          claim: {
            sessionId: null,
            mode: 'force',
            now: new Date().toISOString(),
            expectedEpoch: input.expectedEpoch,
          },
          keepVersion: true,
        },
      );
    }
    return repeat;
  }
  const verdict: ReviewVerdict = {
    id: randomUUID(),
    taskId: input.taskId,
    ac: input.ac,
    acId: acRow?.id ?? '',
    ...(acRow ? { acTextSha256: acTextSha256(acRow.text) } : {}),
    prNumber: input.prNumber,
    headSha: packet.headSha,
    verdict: input.verdict,
    reason,
    reviewer,
    authors,
    packetSha256: packet.packetSha256,
    ...(input.answers !== undefined ? { answers: input.answers } : {}),
    ...(input.shadow === true ? { shadow: true as const } : {}),
    createdAt: new Date().toISOString(),
  };
  const entry = {
    action: input.shadow === true ? REVIEW_SHADOW_VERDICT_ACTION : REVIEW_VERDICT_ACTION,
    taskId: input.taskId,
    actor: reviewer.agentId ?? reviewer.sessionId,
    sessionId: reviewer.sessionId,
    timestamp: verdict.createdAt,
    details: verdict,
  };
  const expectedEpoch = input.expectedEpoch;
  const { hasTaskV1LedgerEffect } = await import('../store/task-operation-results.js');
  if (expectedEpoch === undefined && !hasTaskV1LedgerEffect()) {
    await accessor.appendLog(entry);
  } else {
    await accessor.transaction(async (tx) => {
      // @sync-side-effect task.claim.stale-epoch the verdict and its generation check commit atomically
      await tx.updateTaskFields(
        input.taskId,
        {},
        {
          claim: {
            sessionId: null,
            mode: 'force',
            now: new Date().toISOString(),
            expectedEpoch,
          },
          keepVersion: true,
        },
      );
      await tx.appendLog(entry);
    });
  }
  return verdict;
}

/**
 * A named review still needs a current, bound non-author request (T15055).
 * With no request, an independent reviewer can use its own session directly.
 */
async function assertIndependentReviewer(
  projectRoot: string,
  input: Pick<ReviewVerdictInput, 'taskId' | 'prNumber'>,
  agentId: string,
  authors: ReviewAuthors,
): Promise<void> {
  const { reviewRequestRowsFor, reviewerKey } = await import('./review-request.js');
  const key = reviewerKey(agentId);
  const rows = (await reviewRequestRowsFor(projectRoot, [input.taskId], input.prNumber)).filter(
    (r) => reviewerKey(r.reviewer) === key,
  );
  // Only the newest row counts: a withdrawal ends the vouch, and a later PR-body name (which
  // carries no requester) never revives an older CLI request.
  const newest = rows.at(-1);
  const vouched =
    newest !== undefined &&
    newest.kind === 'request' &&
    newest.source === 'cli' &&
    typeof newest.requesterSessionId === 'string' &&
    newest.requesterSessionId !== '' &&
    !reviewerIsAuthor(authors, {
      sessionId: newest.requesterSessionId,
      agentId: newest.requesterAgentId ?? null,
    });
  if (newest && !vouched) {
    // @sync-invariant none:input-shape an unsigned or withdrawn request cannot vouch for a named reviewer
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `No current independent review request names ${agentId} for ${input.taskId} on PR #${input.prNumber}`,
      {
        fix: `A non-author can request this review with \`cleo review request ${input.prNumber} --task ${input.taskId} --reviewer <agent>\` under their own session.`,
      },
    );
  }
  const { getSession } = await import('../store/session-store.js');
  for (const sessionId of authors.sessionIds) {
    const s = await getSession(sessionId, projectRoot).catch(() => null);
    const handle = s?.agentHandle || s?.agentIdentifier || '';
    if (handle !== '' && identityKey(handle) === identityKey(agentId)) {
      // @sync-invariant none:input-shape a reviewer whose agent ran an author session cannot record a verdict
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `The reviewer ${agentId} ran a session that authored ${input.taskId}. A verdict must come from someone else.`,
        {
          fix: 'Hand the packet to a reviewer agent that never claimed or committed to the task, under its own CLEO session and agent id.',
        },
      );
    }
  }
}

/**
 * This reviewer's latest verdict on the same criterion and head when it repeats the one
 * being recorded (T14865): same outcome, packet, criterion text, --answers and kind
 * (shadow or counted). Reviewer identity is the same session and the same agent id.
 */
async function repeatedVerdict(
  projectRoot: string,
  input: ReviewVerdictInput,
  bound: {
    headSha: string;
    packetSha256: string;
    acTextSha256: string | undefined;
    reviewer: { sessionId: string; agentId: string | null };
  },
): Promise<ReviewVerdict | undefined> {
  const prior = (
    input.shadow === true
      ? await shadowVerdictsFor(projectRoot, input.taskId, input.prNumber)
      : await reviewVerdictsFor(projectRoot, input.taskId, input.prNumber)
  ).filter(
    (v) =>
      v.ac === input.ac &&
      v.headSha === bound.headSha &&
      v.reviewer.sessionId === bound.reviewer.sessionId &&
      (v.reviewer.agentId ?? null) === bound.reviewer.agentId,
  );
  const latest = prior.at(-1);
  if (latest === undefined) return undefined;
  const same =
    latest.verdict === input.verdict &&
    latest.packetSha256 === bound.packetSha256 &&
    latest.acTextSha256 === bound.acTextSha256 &&
    (latest.answers ?? undefined) === (input.answers ?? undefined) &&
    (latest.shadow === true) === (input.shadow === true);
  return same ? latest : undefined;
}

function isVerdict(v: unknown): v is ReviewVerdict {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r['id'] === 'string' &&
    typeof r['taskId'] === 'string' &&
    typeof r['ac'] === 'string' &&
    typeof r['prNumber'] === 'number' &&
    typeof r['headSha'] === 'string' &&
    (r['verdict'] === 'met' || r['verdict'] === 'unmet') &&
    typeof r['createdAt'] === 'string'
  );
}

/**
 * The verdicts recorded for one task on one PR (T14122), oldest first. All of
 * them, not only the latest: an earlier `unmet` a later `met` did not answer
 * still counts (T14128).
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @param prNumber - The PR.
 */
export async function reviewVerdictsFor(
  projectRoot: string,
  taskId: string,
  prNumber: number,
): Promise<ReviewVerdict[]> {
  return verdictRows(projectRoot, taskId, prNumber, REVIEW_VERDICT_ACTION);
}

/**
 * The shadow verdicts recorded for one task on one PR (T14372), oldest first.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @param prNumber - The PR.
 * @task T14372
 */
export async function shadowVerdictsFor(
  projectRoot: string,
  taskId: string,
  prNumber: number,
): Promise<ReviewVerdict[]> {
  return verdictRows(projectRoot, taskId, prNumber, REVIEW_SHADOW_VERDICT_ACTION);
}

/**
 * The verdicts recorded for one task on one PR as they read on {@link headSha} (T14908): a verdict
 * recorded on an older head whose net diff equals this head's (a push that only merged main in) reads
 * as on this head, with `carriedFrom` set, and the carry is audited. The stored rows are not changed.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @param prNumber - The PR.
 * @param headSha - The PR head being judged.
 * @param deps - GitHub and git access.
 * @param opts - `record: false` carries without the audit row (a dry run).
 * @task T14908
 */
export async function reviewVerdictsCarriedTo(
  projectRoot: string,
  taskId: string,
  prNumber: number,
  headSha: string,
  deps: ReviewDeps = defaultReviewDeps,
  opts: { record?: boolean } = {},
): Promise<ReviewVerdict[]> {
  if (prNumber === LOCAL_REVIEW) return reviewVerdictsFor(projectRoot, taskId, prNumber);
  return carryVerdictsForward(
    projectRoot,
    prNumber,
    taskId,
    await reviewVerdictsFor(projectRoot, taskId, prNumber),
    headSha,
    deps,
    opts,
  );
}

async function verdictRows(
  source: string | DataAccessor,
  taskId: string,
  prNumber: number,
  action: string,
): Promise<ReviewVerdict[]> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  // Every row: the default page (100) could drop an older verdict on this PR behind newer verdicts
  // on other PRs, and a dropped unmet would release the review (T14908).
  const accessor = typeof source === 'string' ? await getTaskAccessor(source) : source;
  const rows = await accessor.queryAuditLog({
    taskIds: [taskId],
    actions: [action],
    limit: Number.MAX_SAFE_INTEGER,
  });
  const byId = new Map<string, ReviewVerdict>();
  for (const row of rows) {
    let v: unknown;
    try {
      v = JSON.parse(row.detailsJson ?? 'null');
    } catch {
      continue;
    }
    if (!isVerdict(v) || v.prNumber !== prNumber || v.taskId !== taskId) continue;
    byId.set(v.id, v);
  }
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * Which criteria a task's verdicts prove met on a PR head, and why the rest
 * are not (T14122). Only the latest verdict on `headSha` counts; a verdict on
 * an older head is stale, and one whose reviewer is among its recorded
 * authors counts for nothing. A `met` does not clear an earlier non-author
 * `unmet` on the same head unless it answers it by id (T14128), so shopping
 * for a friendlier reviewer leaves the criterion unmet and names the verdict
 * that was not answered. The merge sweep and `cleo review check` share it,
 * so both report the same reasons.
 *
 * A verdict binds the criterion text it judged (T14259): given the current
 * texts, one whose {@link ReviewVerdict.acTextSha256} no longer matches is
 * `edited`. A verdict recorded before that binding carries no hash and is
 * judged as before.
 *
 * @param verdicts - The task's verdicts on the PR ({@link reviewVerdictsFor}).
 * @param acs - The criteria to judge (`AC1`, …).
 * @param headSha - The PR head (`headRefOid`).
 * @param texts - Each criterion's current text by alias ({@link currentAcTexts}); omitted, no edit check.
 * @param currentAuthors - Additional authors who cannot review the current evidence.
 */
export function judgeReviewVerdicts(
  verdicts: readonly ReviewVerdict[],
  acs: readonly string[],
  headSha: string,
  texts?: ReadonlyMap<string, string>,
  currentAuthors?: ReviewAuthors,
): ReviewJudgement {
  const short = (sha: string): string => sha.slice(0, 7);
  const byAuthor = (v: ReviewVerdict): boolean =>
    reviewerIsAuthor(v.authors, v.reviewer) ||
    v.authors.fallback !== undefined ||
    (currentAuthors !== undefined && reviewerIsAuthor(currentAuthors, v.reviewer));
  const met: string[] = [];
  const gaps: ReviewGap[] = [];
  // T14908: every verdict that reads on this head from an older one shows where it came from.
  const carried = carriesOn(verdicts, acs, headSha);
  for (const ac of acs) {
    const mine = verdicts.filter((v) => v.ac === ac);
    const head = mine
      .filter((v) => v.headSha === headSha)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const onHead = head.at(-1);
    // T14825: a later met from the SAME reviewer supersedes their own earlier unmet; another
    // reviewer's met still has to answer it by id, so shopping for a friendlier reviewer fails.
    // Why agent id counts as well as session: the session id is bound by CLEO, but a reviewer who
    // comes back in a new session has a new one, and the agent id is the only identity that carries
    // across sessions. Requiring both would make that reviewer answer their own unmet by id again.
    // Both ids are compared as identityKey folds, so an accent, a zero-width character or a
    // look-alike letter does not make one reviewer two (T14859). A null id never matches, so
    // two verdicts that both lack a session or agent, or whose id folds to nothing (' ', a
    // zero-width space), are not one reviewer. The agent id a
    // verdict records is the bound session's handle (T14852), not a caller-set value.
    const sameKey = (x: string | null, y: string | null): boolean =>
      x !== null &&
      y !== null &&
      x !== '' &&
      y !== '' &&
      identityKey(x) !== '' &&
      identityKey(x) === identityKey(y);
    const sameReviewer = (a: ReviewVerdict, b: ReviewVerdict): boolean =>
      sameKey(a.reviewer.sessionId, b.reviewer.sessionId) ||
      sameKey(a.reviewer.agentId, b.reviewer.agentId);
    const unanswered =
      onHead?.verdict === 'met' && !byAuthor(onHead)
        ? head.find(
            (u) =>
              u.verdict === 'unmet' &&
              !byAuthor(u) &&
              !head.some(
                (m) =>
                  m.verdict === 'met' &&
                  !byAuthor(m) &&
                  m.createdAt >= u.createdAt &&
                  (m.answers === u.id || sameReviewer(m, u)),
              ),
          )
        : undefined;
    const current = texts?.get(ac);
    const edited =
      onHead?.acTextSha256 !== undefined &&
      current !== undefined &&
      onHead.acTextSha256 !== acTextSha256(current);
    if (onHead !== undefined && edited) {
      gaps.push({
        ac,
        kind: 'edited',
        reason: `${ac}: edited after verdict ${onHead.id} on head ${short(headSha)}; review it again`,
      });
    } else if (onHead !== undefined && byAuthor(onHead)) {
      gaps.push({
        ac,
        kind: 'author',
        reason: `${ac}: reviewed by the task's own author on head ${short(headSha)}; review independently`,
      });
    } else if (unanswered !== undefined) {
      gaps.push({
        ac,
        kind: 'unmet',
        reason: `${ac}: a later met on head ${short(headSha)} does not answer unmet verdict ${unanswered.id}: ${unanswered.reason}`,
      });
    } else if (onHead?.verdict === 'met') {
      met.push(ac);
    } else if (onHead !== undefined) {
      gaps.push({
        ac,
        kind: 'unmet',
        reason: `${ac}: reviewed unmet on head ${short(headSha)} (verdict ${onHead.id}): ${onHead.reason}`,
      });
    } else {
      const latest = [...mine].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
      gaps.push(
        latest === undefined
          ? { ac, kind: 'missing', reason: `${ac}: no verdict on head ${short(headSha)}` }
          : {
              ac,
              kind: 'stale',
              reason: `${ac}: no verdict on head ${short(headSha)} (latest is for ${short(latest.headSha)})`,
            },
      );
    }
  }
  return { headSha, met, gaps, ...(carried.length > 0 ? { carried } : {}) };
}

/**
 * Each criterion's latest shadow verdict on a head next to the lead's latest
 * counted one (T14372), so the lead can see whether a reviewer worker decides
 * as it does before routine PRs are handed over. A counted verdict from a
 * dispatched session is never the lead's,
 * so a worker is never compared with itself.
 *
 * @param verdicts - Counted verdicts ({@link reviewVerdictsFor}).
 * @param shadow - Shadow verdicts ({@link shadowVerdictsFor}).
 * @param acs - The criteria.
 * @param headSha - The PR head.
 * @param workerSessions - Sessions created by dispatches ({@link reviewDispatchesFor}).
 * @task T14372
 */
export function compareShadowVerdicts(
  verdicts: readonly ReviewVerdict[],
  shadow: readonly ReviewVerdict[],
  acs: readonly string[],
  headSha: string,
  workerSessions: ReadonlySet<string> = new Set(),
): ReviewShadowComparison[] {
  const leads = verdicts.filter((v) => !workerSessions.has(v.reviewer.sessionId));
  const latest = (rows: readonly ReviewVerdict[], ac: string): 'met' | 'unmet' | null =>
    rows
      .filter((v) => v.ac === ac && v.headSha === headSha)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .at(-1)?.verdict ?? null;
  return acs.map((ac) => {
    const lead = latest(leads, ac);
    const s = latest(shadow, ac);
    return { ac, lead, shadow: s, agree: lead !== null && lead === s };
  });
}

/** One task's review state on a PR head ({@link checkPrReviews}). */
export interface PrReviewCheck extends ReviewJudgement {
  /** The task. */
  taskId: string;
  /** Each `unmet` on the head a later `met` answered, and by whom (T14137). */
  answered: ReviewAnswer[];
  /** The task's other criteria, which this PR does not claim (T14830): listed, never required here. */
  notClaimed: string[];
  /** Shadow verdicts next to counted ones, when any shadow verdict is on the head (T14372). */
  shadow?: ReviewShadowComparison[];
  /**
   * The task's durable review records for this PR or the whole task (`cleo review add`, T14925),
   * with `onHead` true when the record judged the PR's current head. Listed, never counted.
   */
  records?: Array<ReviewRecord & { onHead: boolean }>;
}

/**
 * The `unmet` verdicts on a head that a later `met` answered by id, with both
 * reviewers (T14137): one reviewer answering every finding stands out.
 *
 * @param verdicts - A task's verdicts on the PR ({@link reviewVerdictsFor}).
 * @param headSha - The PR head.
 */
export function reviewAnswers(verdicts: readonly ReviewVerdict[], headSha: string): ReviewAnswer[] {
  const onHead = verdicts.filter((v) => v.headSha === headSha);
  const answers: ReviewAnswer[] = [];
  for (const m of onHead) {
    const u = m.verdict === 'met' ? onHead.find((x) => x.id === m.answers) : undefined;
    if (u === undefined || u.verdict !== 'unmet' || u.ac !== m.ac) continue;
    answers.push({
      ac: m.ac,
      unmet: { id: u.id, reviewer: u.reviewer },
      met: { id: m.id, reviewer: m.reviewer },
    });
  }
  return answers;
}

/**
 * The pre-merge review check for an open PR (T14122): for each task, which
 * criteria a non-author verdict proves met on the PR's current head, and why
 * the rest are not (missing, unmet, or reviewed on an older head). A push
 * after review makes every verdict stale here, while the author can still
 * fix it in the same PR.
 *
 * @param projectRoot - Project root.
 * @param prNumber - The PR.
 * @param taskIds - The tasks the PR delivers.
 * @param opts - Narrow to these criteria (default: all of each task's), GitHub access, and
 *   `claimedFromBody`: narrow to the criteria the PR body's `Closes:`/`Refs:` line names for the task
 *   (T14830; no criteria on the line, or no readable body, requires them all).
 * @throws CleoError when the PR head cannot be read.
 */
export async function checkPrReviews(
  projectRoot: string,
  prNumber: number,
  taskIds: readonly string[],
  opts: {
    acs?: readonly string[];
    claimedFromBody?: boolean;
    deps?: ReviewDeps;
    /** `false`: a carried verdict is read without writing its audit row (a dry run, T14908). */
    record?: boolean;
  } = {},
): Promise<PrReviewCheck[]> {
  const deps = opts.deps ?? defaultReviewDeps;
  const headSha = await deps.prHead(projectRoot, prNumber);
  if (headSha === null) {
    // @sync-invariant none:input-shape a PR gh cannot read is refused by a read-only check; nothing is written
    throw new CleoError(ExitCode.NOT_FOUND, `PR #${prNumber} could not be read with gh`, {
      fix: 'Check `gh auth status` and that the PR number belongs to this repository.',
    });
  }
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const checks: PrReviewCheck[] = [];
  // T14830: a partial PR (one of several that deliver a task) is judged on the criteria it claims.
  let claimed: ReadonlyMap<string, readonly string[]> | undefined;
  if (opts.acs === undefined && opts.claimedFromBody === true && deps.prBody) {
    const body = await deps.prBody(projectRoot, prNumber);
    if (body !== null) {
      const { parseMergeDirectives } = await import('./merge-close.js');
      const { directives, errors } = parseMergeDirectives(body);
      if (errors.length === 0)
        claimed = new Map(directives.filter((d) => d.acs.length > 0).map((d) => [d.taskId, d.acs]));
    }
  }
  for (const taskId of taskIds) {
    const all = [...(await accessor.getAcRows(taskId))]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((r) => `AC${r.ordinal}`);
    const named = opts.acs ?? claimed?.get(taskId.toUpperCase());
    // T14830 review: a named criterion the task does not have (AC9, AC0) is not a
    // claim anyone can review, so the check requires every criterion instead.
    const unknown = named?.some((a) => !all.includes(a));
    const narrowTo = unknown ? undefined : named;
    const acs = narrowTo === undefined ? all : all.filter((a) => narrowTo.includes(a));
    const verdicts = await reviewVerdictsCarriedTo(projectRoot, taskId, prNumber, headSha, deps, {
      ...(opts.record !== undefined ? { record: opts.record } : {}),
    });
    const shadow = (await shadowVerdictsFor(projectRoot, taskId, prNumber)).filter(
      (v) => v.headSha === headSha,
    );
    const judged = judgeReviewVerdicts(
      verdicts,
      acs,
      headSha,
      await currentAcTexts(projectRoot, taskId),
    );
    // T14830 review: nothing required means nothing was reviewed, so it is never ready.
    if (acs.length === 0) {
      judged.gaps.push({
        ac: '*',
        kind: 'missing',
        reason:
          taskId +
          ' has no criterion to review on head ' +
          headSha.slice(0, 7) +
          '; an empty required set is never ready',
      });
    }
    // T14925: durable review records are listed next to the verdicts, never counted.
    const { reviewRecordsFor } = await import('./review-record.js');
    const records = (await reviewRecordsFor(projectRoot, taskId, prNumber)).map((r) => ({
      ...r,
      onHead: headSha.startsWith(r.headSha),
    }));
    checks.push({
      taskId,
      ...judged,
      answered: reviewAnswers(verdicts, headSha).filter((a) => acs.includes(a.ac)),
      notClaimed: all.filter((a) => !acs.includes(a)),
      ...(shadow.length > 0
        ? {
            shadow: compareShadowVerdicts(
              verdicts,
              shadow,
              acs,
              headSha,
              new Set(
                (await reviewDispatchesFor(projectRoot, taskId, prNumber)).map(
                  (d) => d.reviewerSessionId,
                ),
              ),
            ),
          }
        : {}),
      ...(records.length > 0 ? { records } : {}),
    });
  }
  return checks;
}
