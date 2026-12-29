/**
 * Independent per-AC review of a PR (T14122, council run
 * 20261028T155822Z-293ed9f0, blocking amendment 2 of D11211).
 *
 * A reviewer other than the task's author judges each acceptance criterion
 * from the PR diff and the criterion text alone, and records a verdict under
 * its own CLEO session, bound to the PR head it reviewed. The merge sweep
 * (T14101) records `satisfies:` only from a `met` verdict on the merged head;
 * PR text can neither create nor waive one.
 *
 * @task T14122
 */

/** One acceptance criterion as a reviewer sees it: its alias and its text. */
export interface ReviewPacketCriterion {
  /** `AC1`, `AC2`, … */
  alias: string;
  /** The criterion text. */
  text: string;
}

/**
 * What a reviewer is given for one PR and task: the diff at the PR head and
 * the task's criteria. The PR title, body, comments and commit messages are
 * never included, so the author's `Closes:` / `Refs:` lines and summary cannot
 * reach the reviewer.
 */
export interface ReviewPacket {
  /** The PR number, or zero for local evidence. */
  prNumber: number;
  /** The PR head (`headRefOid`) or the local evidence digest. */
  headSha: string;
  /** The task under review. */
  taskId: string;
  /** The task's criteria, in ordinal order. */
  acs: ReviewPacketCriterion[];
  /** The PR diff without withheld paths, or the local evidence as canonical JSON. */
  diff: string;
  /** Changed paths left out of `diff` because they carry the author's own account (changesets). */
  withheldPaths: string[];
  /** sha256 of the head, the merge base, the criteria and the diff: a verdict names it to prove what was reviewed. */
  packetSha256: string;
}

/** The identities that authored a task: its claim holders and the session that created it. */
export interface ReviewAuthors {
  /** CLEO session ids. */
  sessionIds: string[];
  /** Agent ids (`CLEO_AGENT_ID`, spawn handles). */
  agentIds: string[];
  /**
   * Set when no claim or commit trailer named an author and the identities
   * above were presumed instead (T14850): the task's `assignee` (`assignee`),
   * else the session and agent that filed it (`filer`). Absent for a proven author.
   */
  fallback?: 'assignee' | 'filer';
}

/**
 * A durable review record (T14925): a reviewer's overall verdict on a task, or on one PR of a task,
 * for one head, with the review it wrote stored as a blob attachment on the task. Recorded by
 * `cleo review add` so a subagent reviewer's verdict never lives only in a temp file. It is listed
 * by `cleo review check` and never counts toward a merge: a counted verdict needs `cleo review verdict`.
 */
export interface ReviewRecord {
  /** Record id (uuid). */
  id: string;
  /** The task. */
  taskId: string;
  /** The PR, when the record is about one PR of the task. */
  prNumber?: number;
  /** The commit the reviewer judged. */
  headSha: string;
  /** The reviewer's overall verdict. */
  verdict: 'met' | 'unmet';
  /** The review file: the path it was read from, and the stored blob attachment holding its bytes. */
  file: { path: string; sha256: string; size: number; attachmentId: string };
  /** Who recorded it (the bound CLEO session and its agent). */
  reviewer: { sessionId: string; agentId: string | null };
  /** ISO-8601 time it was recorded. */
  createdAt: string;
}

/** One reviewer's verdict on one criterion of one task, for one PR head. */
export interface ReviewVerdict {
  /** Verdict id (uuid). */
  id: string;
  /** The task. */
  taskId: string;
  /** The criterion alias (`AC2`). */
  ac: string;
  /** The criterion's stable id (`task_acceptance_criteria.id`). */
  acId: string;
  /**
   * sha256 of the criterion's normalised text as the packet showed it
   * (T14259). An edit after the verdict invalidates it; a verdict recorded
   * before this field existed has none.
   */
  acTextSha256?: string;
  /** The PR number, or zero for local evidence. */
  prNumber: number;
  /** The PR head the reviewer judged (`headRefOid`) or the local evidence digest. */
  headSha: string;
  /** Whether the diff implements the criterion. */
  verdict: 'met' | 'unmet';
  /** Why, in the reviewer's words. */
  reason: string;
  /** Who reviewed: never one of `authors`. */
  reviewer: { sessionId: string; agentId: string | null };
  /** The task's authors when the verdict was recorded, so a reader can re-check independence. */
  authors: ReviewAuthors;
  /** The {@link ReviewPacket.packetSha256} the reviewer was given. */
  packetSha256: string;
  /**
   * The id of an earlier non-author `unmet` verdict on the same head that
   * this `met` answers (T14128). Without it, a later `met` cannot clear that
   * `unmet`, so shopping for a friendlier reviewer stays visible.
   */
  answers?: string;
  /**
   * A shadow verdict (T14372): recorded with every independence check, under
   * `review.shadow-verdict`, and never counted toward a merge.
   */
  shadow?: true;
  /**
   * The test files, as they are on this later `main` commit, that the reviewer judged to test the
   * criterion still (T15622). It lets a green `main` run with the same files prove the criterion's
   * typed test gate, although they changed after the merge. `commitsWithoutAuthor` lists the commits
   * that changed the files since the PR's base and name no session or agent.
   */
  laterTest?: { commit: string; files: string[]; commitsWithoutAuthor?: string[] };
  /** ISO-8601 time it was recorded. */
  createdAt: string;
  /**
   * Set only on a verdict the check read, never on one stored (T14908): the PR's net diff on the
   * head being judged equals the diff this verdict reviewed on `carriedFrom.headSha`, so the verdict
   * carries forward and `headSha` above reads as the head being judged. The stored row still names
   * the head the reviewer judged.
   */
  carriedFrom?: { headSha: string; patchId: string; contentSha256: string };
}

/**
 * One verdict that counts on a newer head because the PR's net diff did not change (T14908):
 * the original head, the head it now counts on and the diff's patch-id.
 */
export interface ReviewCarry {
  /** The criterion alias. */
  ac: string;
  /** The stored verdict that carries forward. */
  verdictId: string;
  /** The head the reviewer judged. */
  fromHeadSha: string;
  /** The head the verdict now counts on. */
  toHeadSha: string;
  /** The `git patch-id --stable` of the net diff, equal on both heads. */
  patchId: string;
}

/** Why one criterion has no usable verdict on a head. */
export interface ReviewGap {
  /** The criterion alias. */
  ac: string;
  /**
   * `missing`: none recorded; `unmet`: the latest says unmet; `stale`: only
   * older heads have one; `author`: the latest on the head came from one of
   * the task's own authors (a re-check of the record-time refusal); `edited`:
   * the criterion's text changed after the latest verdict on the head (T14259).
   */
  kind: 'missing' | 'unmet' | 'stale' | 'author' | 'edited';
  /** A one-line reason, e.g. `AC2: no verdict on head abc1234 (latest is for 9f00e12)`. */
  reason: string;
}

/**
 * An `unmet` verdict a later `met` answered on the same head (T14137), so an
 * owner can see who cleared whose finding.
 */
export interface ReviewAnswer {
  /** The criterion. */
  ac: string;
  /** The answered `unmet` verdict and its reviewer. */
  unmet: { id: string; reviewer: ReviewVerdict['reviewer'] };
  /** The `met` verdict that answered it and its reviewer. */
  met: { id: string; reviewer: ReviewVerdict['reviewer'] };
}

/** The criteria a set of verdicts proves met on a head, and the gaps. */
export interface ReviewJudgement {
  /** The head judged against. */
  headSha: string;
  /** Criteria whose latest verdict on `headSha` is `met`. */
  met: string[];
  /** Criteria without a `met` verdict on `headSha`, each with why. */
  gaps: ReviewGap[];
  /** Verdicts judged on `headSha` that were recorded on an older head with the same net diff (T14908). */
  carried?: ReviewCarry[];
}

/**
 * Who reviews a PR (T14372, owner decision 2026-11-10): `routine` PRs go to a
 * dispatched reviewer worker; `lead` PRs (migrations, store or sync code,
 * gates, deletions, evidence and review-integrity code, or a file list that
 * cannot be read exactly) stay with the lead.
 */
export type ReviewRoute = 'routine' | 'lead';

/** Why a PR is lead-reserved: the kind of path and the path itself. */
export interface ReviewRouteReason {
  /**
   * `migration`, `store-sync`, `gate`, `deletion`, `evidence`,
   * `review-integrity` (review, session, claim and instruction code), or
   * `unrecognised` (a file entry or list that could not be read exactly).
   */
  kind:
    | 'migration'
    | 'store-sync'
    | 'gate'
    | 'deletion'
    | 'evidence'
    | 'review-integrity'
    | 'unrecognised';
  /** The changed path that reserved it (for a rename, either path), or what could not be read. */
  path: string;
}

/** A PR's route and every path that reserved it for the lead. */
export interface ReviewRouting {
  /** The route. */
  route: ReviewRoute;
  /** Empty for `routine`. */
  reasons: ReviewRouteReason[];
}

/** One reviewer dispatch, recorded per task as a `review.dispatch` audit row. */
export interface ReviewDispatch {
  /** The PR. */
  prNumber: number;
  /** The PR head the reviewer is sent to judge. */
  headSha: string;
  /** The task under review. */
  taskId: string;
  /** The criteria to judge. */
  acs: string[];
  /** `shadow`: the reviewer records shadow verdicts, which never count; `counted`: real verdicts. */
  mode: 'shadow' | 'counted';
  /** The agent id the reviewer runs under (`reviewer-<mode>-pr<n>-<sha7>`): never one of the task's authors. */
  reviewerAgentId: string;
  /**
   * The session created for the reviewer at dispatch; a verdict under
   * `reviewerAgentId` is accepted only from it. Empty on a dry run.
   */
  reviewerSessionId: string;
  /**
   * SHA-256 (hex) of the per-dispatch secret (T14403). The secret itself is
   * never stored in a row: it is written to a 0600 file
   * ({@link ReviewDispatchDecision.reviewerSecretFile}) and a verdict under
   * this dispatch is accepted only with it. Empty on a dry run.
   */
  reviewerSecretSha256: string;
  /** The session that dispatched: never the reviewer's, never an author's. */
  dispatcherSessionId: string | null;
  /** ISO-8601 time it was recorded. */
  dispatchedAt: string;
}

/** What a dispatch run did, or would do, with one open PR. */
export interface ReviewDispatchDecision {
  /** The PR. */
  prNumber: number;
  /** The head judged. */
  headSha: string;
  /**
   * `dispatch`: a reviewer is sent (dry run: would be). `dispatched-already`:
   * this head already has one in this mode. `lead`: lead-reserved, never
   * dispatched. `skip`: nothing to review; `reason` says why.
   */
  action: 'dispatch' | 'dispatched-already' | 'lead' | 'skip';
  /** Why. */
  reason: string;
  /** The route, once the diff was read. */
  routing?: ReviewRouting;
  /**
   * Verdicts that count on this head because they were recorded on an older head with the same net
   * diff (T14908): original head, new head and patch-id. Those criteria are not dispatched again.
   */
  carried?: ReviewCarry[];
  /** The dispatches recorded (or, on a dry run, that would be), one per task. */
  dispatches?: ReviewDispatch[];
  /** The brief to hand the reviewer agent, for `dispatch`. */
  brief?: string;
  /**
   * Where the per-dispatch secret was written (T14403), on an executed
   * `dispatch`: a 0600 file under `.cleo/review-secrets/`. Only the path is
   * returned, never the secret, so it stays out of the dispatcher's
   * transcript; the dispatcher hands the reviewer the path as
   * `CLEO_REVIEW_SECRET_FILE`.
   */
  reviewerSecretFile?: string;
}

/** One criterion's shadow verdict next to the counted one on the same head (T14372). */
export interface ReviewShadowComparison {
  /** The criterion. */
  ac: string;
  /** The latest counted verdict on the head from a non-worker session, or null. */
  lead: 'met' | 'unmet' | null;
  /** The latest shadow verdict on the head, or null. */
  shadow: 'met' | 'unmet' | null;
  /** Both present and equal. */
  agree: boolean;
}

/** Result of a reviewer dispatch run (`cleo review dispatch`, T14372). */
export interface ReviewDispatchResult {
  /** Nothing was recorded. */
  dryRun: boolean;
  /** The verdict kind the reviewers are sent to record. */
  mode: 'shadow' | 'counted';
  /** False when no PR was judged; `skippedReason` says why. */
  ran: boolean;
  /** Why it did not run. */
  skippedReason?: string;
  /** One decision per open PR, in PR-number order. */
  decisions: ReviewDispatchDecision[];
}

/**
 * The owner-only key that lets `cleo review dispatch --counted` send reviewer
 * workers whose verdicts count (T14403). The owner seals it with
 * `cleo config set review.workers.counted true`; it is never stored in
 * config.json, and a plain config write of it is refused.
 */
export const REVIEW_WORKERS_COUNTED_KEY = 'review.workers.counted';

/**
 * The CI state of a linked PR head (T14922): `failure` when a check's deciding run failed,
 * `pending` when a check has not finished, `success` when every check passed, `none` when the
 * head has no checks.
 */
export type LinkedPrCiState = 'success' | 'failure' | 'pending' | 'none';

/**
 * One stored snapshot of a PR linked to a task (T14922): an audit row (`pr.link`) appended when
 * the PR is linked and whenever a refresh from `gh` sees its head, state or CI change.
 */
export interface TaskPrLink {
  /** Row id (uuid). */
  id: string;
  /** The task. */
  taskId: string;
  /** The PR. */
  prNumber: number;
  /** The PR head (`headRefOid`) when read, or null when gh did not report one. */
  headSha: string | null;
  /** The PR state gh reported. */
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  /** The CI state of `headSha`. */
  ciState: LinkedPrCiState;
  /** `link` names the PR; `refresh` records a change a later read from gh saw. */
  source: 'link' | 'refresh';
  /** Who recorded it (agent id, else session id, else `unknown`). */
  by: string;
  /** ISO-8601 time it was read from gh. */
  recordedAt: string;
}

/** A review verdict as a linked PR shows it (T14922). */
export interface LinkedPrVerdict {
  /** Verdict id. */
  id: string;
  /** The criterion alias. */
  ac: string;
  /** The verdict. */
  verdict: 'met' | 'unmet';
  /** Who reviewed. */
  reviewer: { sessionId: string; agentId: string | null };
  /** The PR head the verdict was recorded on. */
  headSha: string;
  /** True when `headSha` is not the PR's current head: the verdict judged code the PR no longer holds. */
  stale: boolean;
  /** ISO-8601 time it was recorded. */
  createdAt: string;
}

/** A PR linked to a task, as last read from gh, with its review verdicts (T14922). */
export interface LinkedPr {
  /** The task. */
  taskId: string;
  /** The PR. */
  prNumber: number;
  /** The PR head at the last read. */
  headSha: string | null;
  /** The PR state at the last read. */
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  /** The CI state of `headSha` at the last read. */
  ciState: LinkedPrCiState;
  /** When the PR was last read from gh (ISO-8601). */
  refreshedAt: string;
  /** The task's counted review verdicts on this PR, oldest first, each bound to its head. */
  verdicts: LinkedPrVerdict[];
  /** How many of `verdicts` were recorded on a head other than `headSha`. */
  staleVerdictCount: number;
}
