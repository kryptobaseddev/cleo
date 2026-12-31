/**
 * Worktree backend SDK operation types (T1161).
 *
 * Wire-format types for the `@cleocode/worktree` SDK surface.
 * Defines the contract for createWorktree, destroyWorktree, listWorktrees,
 * and pruneWorktrees operations with XDG path canon (D029) and declarative
 * hooks (D030 native lift of worktrunk missing features).
 *
 * Worktree integration uses `git merge --no-ff` per ADR-062. The legacy
 * cherry-pick integration path was removed in T1624.
 *
 * @task T1161
 * @adr ADR-055
 * @adr ADR-062
 */

// ---------------------------------------------------------------------------
// Hooks framework
// ---------------------------------------------------------------------------
import type { HookExecutor, HookOutcome } from '../project-hooks.js';
import type { EvidenceAtom } from '../task.js';

/**
 * A declarative lifecycle hook definition for worktree events.
 *
 * Hooks are executed synchronously (shell commands) or via node spawns
 * in the worktree directory. Mirrors the worktrunk hooks contract lifted
 * natively per D030.
 *
 * @task T1161
 */
export interface WorktreeHook {
  /** Shared hook identity when legacy wiring duplicates a tracked project definition. */
  projectHookId?: string;
  /** Shell command to run in the worktree dir (`/bin/sh -c` on POSIX, cmd.exe on Windows). */
  command: string;
  /**
   * When to run the hook.
   *
   * - `post-create` — immediately after `git worktree add` succeeds.
   * - `post-start`  — after the agent CWD is established (env vars injected).
   */
  event: 'post-create' | 'post-start' | 'pre-remove' | 'post-destroy';
  /**
   * Optional timeout in milliseconds before the hook is killed.
   *
   * @default 30000
   */
  timeoutMs?: number;
  /**
   * When true, a non-zero exit from this hook causes the worktree operation
   * to fail. When false (default), errors are logged but ignored.
   *
   * @default false
   */
  failOnError?: boolean;
}

/**
 * Result of a single hook execution.
 *
 * @task T1161
 */
export interface WorktreeHookResult {
  /** The hook that was executed. */
  hook: WorktreeHook;
  /** Whether the hook exited with code 0. */
  success: boolean;
  /** Hook stdout (trimmed). */
  stdout: string;
  /** Hook stderr (trimmed). */
  stderr: string;
  /** Exit code (null if killed by timeout). */
  exitCode: number | null;
  /** Duration in milliseconds. */
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Worktree-include glob pattern
// ---------------------------------------------------------------------------

/**
 * A parsed entry from `.cleo/worktree-include`.
 *
 * The file lists glob patterns (one per line, `#` comments stripped) that
 * control which files from the main project tree are symlinked or copied
 * into new worktrees on creation. This is a native lift of the worktrunk
 * `.cleo/worktree-include` feature (D030).
 *
 * @task T1161
 */
export interface WorktreeIncludePattern {
  /** The raw glob pattern string (e.g. `node_modules/.pnpm/**`). */
  pattern: string;
  /**
   * Whether this entry was negated (prefixed with `!`).
   *
   * @default false
   */
  negated: boolean;
}

// ---------------------------------------------------------------------------
// Per-task worktree lock (T12506)
// ---------------------------------------------------------------------------

/**
 * Identity of the process that holds (or asks for) a task's worktree lock.
 *
 * Every field is optional on input: `createWorktree` fills `pid` and
 * `processStartedAt` from the calling process when the caller does not name a
 * longer-lived owner process. The spawn pipeline passes the per-agent session
 * id, agent id, stable device id and the nearest non-launcher ancestor process
 * (the harness that outlives the short `cleo` invocation).
 *
 * @task T12506
 */
export interface WorktreeLockHolder {
  /** CLEO session id of the holder (`CLEO_SESSION_ID`). */
  sessionId?: string | null;
  /** Agent id of the holder (`CLEO_AGENT_ID`). */
  agentId?: string | null;
  /** Stable device id (`getStableDeviceId()`); pids are only comparable on one device. */
  deviceId?: string | null;
  /** Owner process id whose liveness keeps the lock held. */
  pid?: number;
  /**
   * Owner process start time as rendered by `ps -o lstart=` under
   * `PS_STABLE_ENV` (UTC, C locale). A live pid with a different start time is
   * a recycled pid, i.e. the holder is dead.
   */
  processStartedAt?: string | null;
}

/**
 * On-disk record of a held per-task worktree lock
 * (`<cleoHome>/locks/worktrees/<projectHash>/<taskId>.lock`).
 *
 * Published atomically (write temp file, then hard-link into place, which
 * fails with `EEXIST` when another holder won), so a reader never sees a
 * partially written record.
 *
 * @task T12506
 */
export interface WorktreeLockRecord {
  /** Record schema version. */
  schemaVersion: 1;
  /** Random token identifying this acquisition. */
  token: string;
  /** Task the lock guards. */
  taskId: string;
  /** Project hash scoping the worktree. */
  projectHash: string;
  /** Holder session id, or `null` when unknown. */
  sessionId: string | null;
  /** Holder agent id, or `null` when unknown. */
  agentId: string | null;
  /** Holder device id, or `null` when unknown. */
  deviceId: string | null;
  /** Holder owner process id. */
  pid: number;
  /** Holder owner process start time (`ps lstart`, UTC), or `null` when unprobeable. */
  processStartedAt: string | null;
  /** Host name of the holder. */
  hostname: string;
  /** ISO 8601 time the lock was acquired. */
  acquiredAt: string;
  /** ISO 8601 time of the holder's latest heartbeat. */
  heartbeatAt: string;
}

/**
 * How `createWorktree` obtained the per-task lock.
 *
 * - `acquired`: no lock existed.
 * - `reclaimed`: a lock existed but its holder was provably dead (pid gone or
 *   start time differs) or its heartbeat was older than the TTL.
 * - `reentered`: the lock is held by the SAME caller (session id, agent id,
 *   owner pid and start time all match), e.g. an orchestrator retrying its own
 *   spawn; the existing worktree is re-attached.
 *
 * @task T12506
 */
export type WorktreeLockAcquisitionStatus = 'acquired' | 'reclaimed' | 'reentered';

/**
 * Lock outcome reported on {@link CreateWorktreeResult.lock}.
 *
 * @task T12506
 */
export interface WorktreeLockAcquisition {
  /** How the lock was obtained. */
  status: WorktreeLockAcquisitionStatus;
  /** Absolute path of the lock file. */
  lockPath: string;
  /** The record now on disk. */
  record: WorktreeLockRecord;
  /** The previous holder's record when the lock was reclaimed. */
  reclaimedFrom?: WorktreeLockRecord;
  /** Why the previous holder was judged dead (`reclaimed` only). */
  reclaimReason?: 'pid-gone' | 'pid-recycled' | 'heartbeat-stale' | 'unreadable' | 'session-ended';
}

/**
 * Whether a worktree lock holder's CLEO session is still live (T13425).
 *
 * `active` keeps the lock held whatever the owner pid says, `ended` releases it
 * even while the owner pid (a long-lived harness shared across sessions) is
 * alive, and `unknown` leaves the verdict to the pid and heartbeat checks.
 */
export type WorktreeLockSessionState = 'active' | 'ended' | 'unknown';

/**
 * Reports a lock holder session's state; supplied by core, which owns the
 * session store (`@cleocode/worktree` cannot read it).
 *
 * @task T13425
 */
export type WorktreeLockSessionProbe = (sessionId: string) => WorktreeLockSessionState;

// ---------------------------------------------------------------------------
// Create operation
// ---------------------------------------------------------------------------

/**
 * Options for creating a new agent worktree.
 *
 * @task T1161
 */
export interface CreateWorktreeOptions {
  /** The task ID that will own this worktree. */
  taskId: string;
  /**
   * The base ref to branch from (default: current HEAD). An explicit ref is
   * resolved to a commit before anything is created and must exist
   * (`E_WORKTREE_BASE_INVALID`); the branch is created from that sha. An
   * existing worktree or branch for the task is reused only when its base is
   * that commit, else `E_WORKTREE_BASE_MISMATCH` and it is left untouched.
   *
   * @task T14027
   */
  baseRef?: string;
  /** Explicit branch name. Defaults to `task/<taskId>`. */
  branchName?: string;
  /**
   * Reason for creation. Used for git worktree lock comment and audit logs.
   *
   * @default 'subagent'
   */
  reason?: 'subagent' | 'experiment' | 'parallel-wave';
  /** What the worktree is for, in the caller's words; kept in the lifecycle log (T16743). */
  purpose?: string;
  /** Declarative hooks to run after creation. */
  hooks?: WorktreeHook[];
  /** Optional shared project executor injected by CLEO; never imports core into worktree. */
  projectHookExecutor?: HookExecutor;
  /**
   * When true, read `.cleo/worktree-include` from the project root and apply
   * any declared include patterns to the new worktree.
   *
   * @default true
   */
  applyIncludePatterns?: boolean;
  /**
   * When true, apply git worktree lock (`git worktree lock`) to prevent
   * accidental pruning by git.
   *
   * @default true
   */
  lockWorktree?: boolean;
  /**
   * Glob patterns to exclude from the worktree via sparse-checkout after
   * creation (T9226 spawn-clone-exclude filter).
   *
   * When set, `createWorktree` enables sparse-checkout on the new worktree
   * and hides all files matching any pattern. Callers should also supply
   * `spawnCloneExcludeExempt` to preserve the task-scoped file.
   *
   * @task T9226
   */
  spawnCloneExclude?: readonly string[];
  /**
   * When `true`, forcibly reset an existing `task/<taskId>` branch that has
   * orphan commits (commits not reachable from `baseRef`).
   *
   * Without this flag, `createWorktree` throws `E_DIRTY_BRANCH` when an orphan
   * branch is detected so the caller can investigate before losing history.
   * Set to `true` only when you are certain the prior branch state is stale and
   * safe to discard (e.g. CI retry or integration-test re-runs).
   *
   * @default false
   * @task T1927
   */
  forceReset?: boolean;
  /**
   * Attach a `task/<taskId>` branch that exists without a worktree as it is,
   * with whatever commits it has, instead of refusing it with `E_DIRTY_BRANCH`.
   *
   * @default false
   * @task T16743
   */
  attachBranch?: boolean;
  /**
   * Sparse-checkout scope pattern (T9807). When set, `createWorktree` runs
   * `git sparse-checkout init --cone` followed by
   * `git sparse-checkout set <spawnScope>` after `git worktree add` completes,
   * limiting the worktree's checked-out tree to paths matching `<spawnScope>`.
   *
   * Exposed on `cleo orchestrate spawn` as the `--scope` flag so callers can
   * request a lean worktree containing only the paths relevant to a task
   * (e.g. `packages/cleo` to contain a CLI-only fix).
   *
   * Cone mode (`--cone`) is used for maximum checkout performance — the scope
   * string must be a directory prefix, not an arbitrary glob.
   *
   * Failures are silently swallowed (best-effort) — the worktree is returned
   * in full-checkout mode when sparse-checkout setup fails.
   *
   * @task T9807
   */
  spawnScope?: string;
  /**
   * Identity recorded in the per-task worktree lock (T12506). Missing fields
   * default to the calling process (pid + `ps` start time).
   *
   * @task T12506
   */
  holder?: WorktreeLockHolder;
  /**
   * Reports the existing lock holder's session state: an ended holder session
   * makes the lock reclaimable even while its owner pid is alive (T13425).
   *
   * @task T13425
   */
  sessionProbe?: WorktreeLockSessionProbe;
  /**
   * Heartbeat age (ms) beyond which an existing lock is reclaimable even when
   * its owner pid is alive. Defaults to `CLEO_WORKTREE_LOCK_TTL_MS` or 4 hours.
   *
   * @task T12506
   */
  lockTtlMs?: number;
  /**
   * The git shim the caller installed for this worktree (T13522). Only when
   * `installed` is the shim dir prepended to PATH and
   * `CLEO_BRANCH_PROTECTION=strict` advertised; otherwise the env says
   * `unavailable`, so nothing claims a fence that is not there.
   *
   * @task T13522
   */
  gitShim?: { readonly dir: string; readonly installed: boolean };
  /**
   * Provision without installing dependencies (`--no-install`, T13524). The
   * result's `install` says so, with the command the worker runs instead.
   *
   * @task T13524
   */
  skipInstall?: boolean;
  /**
   * Admission for the dependency install (T13524): called before `pnpm install`
   * runs; resolves to a release function once admitted, or `null` when the
   * machine budget is busy, in which case the install is deferred to the
   * worker rather than run outside the heavy-work queue. Absent: install
   * unadmitted (legacy callers).
   *
   * @task T13524
   */
  admitInstall?: () => Promise<(() => Promise<void>) | null>;
}

/**
 * What happened to a worktree's dependency install (T13524).
 *
 * @task T13524
 */
export interface WorktreeInstallOutcome {
  /**
   * `installed`/`failed`: it ran. `skipped`: `--no-install`. `deferred`: the
   * machine budget was busy, so the worker installs. `not-needed`: no
   * lockfile, already installed, or a re-attached worktree.
   */
  status: 'installed' | 'failed' | 'skipped' | 'deferred' | 'not-needed';
  /** Why, for anything but `installed`. */
  reason?: string;
  /** The command the worker runs when the install did not happen here. */
  command?: string;
}

/**
 * Result of a successful worktree creation.
 *
 * @task T1161
 */
export interface CreateWorktreeResult {
  /**
   * Absolute path to the created worktree directory.
   *
   * `~/Worktrees.noindex/<project>/<taskId>/` (T14803), or the legacy place
   * of a worktree that was there before.
   */
  path: string;
  /** Branch name created for this worktree (format: `task/<taskId>`). */
  branch: string;
  /** Base ref the branch was created from (the resolved sha for an explicit base, T14027). */
  baseRef: string;
  /** Task ID that owns this worktree. */
  taskId: string;
  /** Project hash scoping this worktree under the XDG root. */
  projectHash: string;
  /** ISO 8601 timestamp when the worktree was created. */
  createdAt: string;
  /** Whether git worktree lock was applied. */
  locked: boolean;
  /**
   * Whether the worktree was attached to a pre-existing `task/<taskId>` branch
   * instead of creating a fresh one. True when a prior aborted spawn left the
   * branch behind; false on a clean first-time creation.
   *
   * @task T1878
   * @task T12506 — also true when an existing worktree directory was
   *   re-attached instead of recreated (never force-removed).
   */
  reused: boolean;
  /**
   * Per-task lock acquired before `git worktree add` (T12506). Absent only on
   * results synthesised by callers that skip provisioning (e.g. `--resume`).
   */
  lock?: WorktreeLockAcquisition;
  /** Environment variables to inject into the spawned agent process. */
  envVars: Record<string, string>;
  /** Prompt preamble text for agent isolation context. */
  preamble: string;
  /** Results of any post-create hooks that were executed. */
  hookResults: WorktreeHookResult[];
  /** Results from activated project definitions for post-create. */
  projectHookResults?: HookOutcome[];
  /** Include patterns that were applied (empty if none). */
  appliedPatterns: WorktreeIncludePattern[];
  /**
   * Dependency bootstrap results: paths copied via copy-on-write and
   * post-start hook results.
   */
  bootstrap?: {
    /** Paths successfully copied into the worktree. */
    copiedPaths: string[];
    /** Paths that failed to copy. */
    failedPaths: string[];
    /** Results of post-start hooks. */
    hookResults: WorktreeHookResult[];
    /** Results from activated project definitions for post-start. */
    projectHookResults?: HookOutcome[];
  };
  /**
   * The dependency install outcome (T13524).
   *
   * @task T13524
   */
  install?: WorktreeInstallOutcome;
}

// ---------------------------------------------------------------------------
// Destroy operation
// ---------------------------------------------------------------------------

/**
 * Options for destroying a worktree.
 *
 * Integration (cherry-pick or merge) is performed separately via
 * `completeAgentWorktreeViaMerge` before calling destroy. Destroy only
 * removes the worktree filesystem entry and optionally the task branch.
 *
 * @task T1161
 * @adr ADR-062
 */
export interface DestroyWorktreeOptions {
  /** Task ID whose worktree to destroy. Give it or {@link worktreePath}, never both. */
  taskId?: string;
  /**
   * Exact path of the worktree to destroy (T14627), for a checkout no task id
   * names (a detached HEAD). Accepted only for a linked worktree git has
   * registered for the repository, under the project's canonical worktree
   * root, that no task's directory name or branch names (that one is refused
   * with the `cleo worktree destroy <taskId>` to run); never the main
   * checkout. Its own branch (none when detached) is the one `deleteBranch`
   * considers. Requires {@link inUse}: without it the worktree is kept.
   */
  worktreePath?: string;
  /**
   * The process-use probe for a {@link worktreePath} destroy (T14627): the
   * reason the worktree is in use (a process with its cwd or an open file in
   * it), or `null` when nothing is. A throw counts as in use.
   */
  inUse?: (worktreePath: string) => string | null;
  /**
   * When true, delete the associated git branch after removing the worktree.
   *
   * @default true
   */
  deleteBranch?: boolean;
  /**
   * When true, `deleteBranch` also deletes a branch that carries commits on
   * neither `origin/main` nor the project's current `HEAD`. Without it such a
   * branch is kept and `error` explains why (T12506: unmerged agent work is
   * never deleted implicitly).
   *
   * @default false
   * @task T12506
   */
  forceDeleteUnmergedBranch?: boolean;
  /**
   * When true, a worktree whose content or commits are not proven preserved
   * is archived first (an archive ref plus a patch, with a receipt) and then
   * removed; without it such a worktree is kept (T13924). Nothing that still
   * links into the worktree, or evidence found only there, is overridden.
   *
   * @default false
   */
  force?: boolean;
  /** Declarative hooks to run during destruction lifecycle. */
  hooks?: WorktreeHook[];
  /**
   * Free-form reason string appended to the lifecycle audit log (T9805).
   *
   * Examples: `'pr-merged'`, `'manual'`, `'idle-timeout'`.
   *
   * @default 'manual'
   */
  reason?: string;
  /**
   * The task's recorded evidence atoms. An evidence file inside the worktree
   * with no byte-identical copy at the same path under the project root keeps
   * the worktree (T13696).
   */
  evidence?: readonly EvidenceAtom[];
}

/**
 * One checkout read by the dependents scan (T14554): its real path, and each
 * symlink it could link into another worktree through with the link's
 * resolved target (`null` when the target does not resolve). `links` stays
 * unset until a disposal needs it.
 *
 * @task T14554
 */
export interface WorktreeScannedCheckout {
  /** The checkout's real path, or `null` when it does not resolve. */
  real: string | null;
  /** Its candidate symlinks, read at most once per scan. */
  links?: ReadonlyArray<{ path: string; target: string | null }>;
}

/**
 * A memo shared by the dry-run disposal proofs of one listing (T14554), so
 * finding a worktree's dependents reads every other checkout once per listing
 * instead of once per proven worktree. Honoured only by dry runs: a removal
 * always rescans the disk.
 *
 * @task T14554
 */
export interface WorktreeDependentsScan {
  /** The other checkouts per scanned directory and git root. */
  checkouts: Map<string, readonly string[]>;
  /** Each checkout read so far, by path. */
  scanned: Map<string, WorktreeScannedCheckout>;
  /** How many checkouts had their links read (bounded by the checkout count). */
  linkScans: number;
}

/**
 * Why a worktree disposal was refused (T13696). Disposal deletes the whole
 * directory, so it is skipped while anything outside it still needs a file in it.
 *
 * @task T13696
 */
export interface WorktreeDisposalBlockers {
  /** Paths in other worktrees (or the main checkout) that resolve into this worktree, e.g. a symlinked `node_modules`. */
  dependents: string[];
  /** Evidence files inside the worktree that re-validation could not find anywhere else once it is gone. */
  evidence: string[];
}

/**
 * Durable record that a disposal kept a worktree (T13700), stored beside the
 * checkout at `<worktreePath>.keep.json`. Every disposal path re-checks it:
 * the worktree stays while any blocker remains, and the marker is removed
 * once the dependents are gone and every evidence file has a root copy.
 *
 * @task T13700
 */
export interface WorktreeKeepMarker {
  /** Task that owned the worktree, when known. */
  taskId: string | null;
  /** The disposal that first kept it, e.g. `complete`, `cancel`, `orphaned-merged`. */
  reason: string;
  /** Main checkout evidence re-validation falls back to; `null` when unknown. */
  projectRoot: string | null;
  /** Links from other checkouts that resolved into the worktree at the last check. */
  dependents: string[];
  /** Evidence files that existed only inside the worktree at the last check, with the sha256 they were verified at. */
  evidence: Array<{ path: string; sha256: string }>;
  /** ISO-8601 time the worktree was first kept. */
  keptAt: string;
}

/**
 * Result of a worktree destroy operation.
 *
 * @task T1161
 */
export interface DestroyWorktreeResult {
  /** Task ID that was destroyed, or `null` for a path-named worktree without one (T14627). */
  taskId: string | null;
  /** Whether the worktree directory was successfully removed. */
  worktreeRemoved: boolean;
  /** Whether the task branch was deleted. */
  branchDeleted: boolean;
  /** Error message if any step failed (non-fatal — caller decides). */
  error?: string;
  /** Whether the worktree had uncommitted changes when destruction was attempted. */
  dirty?: boolean;
  /** Whether force mode was used to override dirty detection. */
  force?: boolean;
  /** Results of pre-remove and post-destroy hooks. */
  hookResults?: WorktreeHookResult[];
  /** Set when the worktree was kept because something still needs its files (T13696). */
  kept?: WorktreeDisposalBlockers;
  /** The archive a forced destroy wrote before removing unpreserved work (T13924). */
  archive?: WorktreeArchiveReceipt;
}

/**
 * What `createWorktree` attaches to the error it rethrows.
 *
 * @task T12506
 * @task T14407
 */
export interface CreateWorktreeFailure {
  /** True when the failing call itself created the worktree directory. */
  freshWorktreeCreated: boolean;
  /**
   * The removal of that fresh worktree, run while the per-task lock was still
   * held. Absent when the call created none. Callers must not clean up again:
   * the lock is released by then, so a concurrent re-spawn may own the path.
   */
  cleanup?: DestroyWorktreeResult;
}

/**
 * Receipt of a worktree archived before removal (T13924): every commit and
 * every uncommitted change it held, as a ref in the repository and a patch on
 * disk. Written beside the patch as `<name>.json`.
 *
 * @task T13924
 */
export interface WorktreeArchiveReceipt {
  /** The worktree that was archived. */
  worktreePath: string;
  /** Owning task, when known. */
  taskId: string | null;
  /** The disposal that archived it. */
  reason: string;
  /** Branch checked out in the worktree, or `null` when detached. */
  branch: string | null;
  /** The worktree's HEAD commit, or `null` for an unborn branch. */
  head: string | null;
  /** Ref holding the archive commit, under `refs/cleo/archive/`. */
  archiveRef: string;
  /** Archive commit: HEAD as parent, the tracked, untracked and ignored content (bar `node_modules` and build output) as its tree. */
  archiveSha: string;
  /** Patch from HEAD to the archive commit (`git diff --binary`). */
  patchPath: string;
  /** Path of this receipt. */
  receiptPath: string;
  /** ISO-8601 time the archive was written. */
  createdAt: string;
  /** Command that restores the archive into a new worktree. */
  restore: string;
}

/**
 * Options for the one worktree disposal engine (T13924, `disposeWorktree`).
 *
 * @task T13924
 */
export interface DisposeWorktreeOptions {
  /** Worktree directory to dispose. */
  worktreePath: string;
  /** Repository root the worktree belongs to; read from the worktree when omitted. */
  gitRoot?: string;
  /** Main checkout untracked and ignored content is compared against, and the archive's home; the repository's main worktree when omitted. */
  projectRoot?: string;
  /** Owning task, when known. */
  taskId: string | null;
  /** Why the worktree is disposed (audit and archive receipt). */
  reason: string;
  /** The task's recorded evidence atoms (T13696). */
  evidence?: readonly EvidenceAtom[];
  /**
   * The project's default branch (core `getDefaultBranch`, which honours
   * `git.defaultBranch`). When omitted: `origin/HEAD`, then `main`, `master`,
   * `develop`, `trunk`.
   */
  defaultBranch?: string;
  /**
   * Only a remote-tracking ref preserves a commit; a local default branch does not (T14776).
   * Default: on when the project has an `origin` remote, so work merged only into a never-pushed
   * local main is kept. A project with no remote keeps the local-integration rule.
   */
  requirePushed?: boolean;
  /**
   * Ignored build output (the built-in output directories and the project's
   * declared `build.outputPaths`, T14627) counts as redundant. The commit proof
   * still applies, so the source that rebuilds it is always preserved.
   */
  exemptRegenerable?: boolean;
  /**
   * sha256 digests of the canonical worker reports CLEO stored on worker
   * records for this checkout (T14688). With {@link exemptRegenerable}, a
   * `temp/` holding only `cleo-worker-report.txt` counts as redundant when
   * the file's digest is one of them; otherwise it keeps the worktree.
   */
  ingestedReportDigests?: readonly string[];
  /**
   * Archive unpreserved work, then remove (`destroy --force` only). The
   * dependents and evidence guard still keeps the worktree.
   */
  force?: boolean;
  /**
   * Someone asked for this one worktree (`cleo worktree destroy`):
   * the `worktree.holdRemoval` setting does not keep it (T16296).
   */
  requested?: boolean;
  /** Report what would happen; never write, archive or remove. */
  dryRun?: boolean;
  /**
   * Decide only: run the proof and record a keep marker when the guard keeps
   * it (as a real disposal does), but never archive or remove. Callers that
   * act between deciding and removing (hooks, a re-check) use it.
   */
  probe?: boolean;
  /**
   * Whether something still uses the worktree (a live task lock or claim):
   * a reason when it does, `null` when not. A probe that throws counts as in use.
   */
  inUse?: () => string | null;
  /**
   * A dependents scan shared across one listing's proofs (T14554). Used only
   * with `dryRun`; any other disposal scans afresh.
   */
  dependentsScan?: WorktreeDependentsScan;
  /**
   * The git reads of this checkout's content and commit proofs, made ahead by
   * a listing that runs them concurrently (T15084). Used only with `dryRun`;
   * any other disposal reads git afresh.
   */
  proofReads?: WorktreeProofReads;
}

/**
 * One row of the binding-only worktree read (`cleo worktree list --bindings`,
 * T15084): which task a checkout belongs to, with no disposal proof, task
 * store or git history behind it. The same three values {@link WorktreeInfo}
 * reports for that checkout.
 *
 * @task T15084
 */
export type WorktreeBinding = Pick<WorktreeInfo, 'path' | 'branch' | 'taskId'>;

/**
 * The git reads a disposal proof makes for one checkout, read ahead by
 * `readWorktreeProofReads` so a listing can run them concurrently (T15084).
 * The proof itself is unchanged: it judges these answers exactly as it judges
 * its own git calls.
 *
 * @task T15084
 */
export interface WorktreeProofReads {
  /** `git status --porcelain -z -uall --ignored=matching` stdout, or `null` when git failed. */
  status: string | null;
  /** Whether the checkout's `.pnpm-store` is a real pnpm store directory and nothing else (T14552). */
  pnpmStore: boolean;
  /** The commit proof's answer: why the commits are not preserved, or `null` when they are. */
  unpreservedCommits: string | null;
  /**
   * The commit-proof options these reads were made with. A disposal whose own
   * `defaultBranch` or `requirePushed` differs reads the commits itself.
   */
  commitProof: { defaultBranch?: string; requirePushed?: boolean };
}

/**
 * Outcome of {@link DisposeWorktreeOptions | disposeWorktree}.
 *
 * @task T13924
 */
export interface DisposeWorktreeResult {
  /** The worktree considered. */
  worktreePath: string;
  /** Whether the directory is gone (a dry run reports `false`). */
  removed: boolean;
  /** Why it was kept, when it was; absent when removed or removable. */
  keptReason?: string;
  /** Set when the dependents and evidence guard kept it (T13696). */
  kept?: WorktreeDisposalBlockers;
  /** The preservation clause that failed, when one did (dirty, untracked, ignored content, unpreserved commits, a failed probe). */
  unpreserved?: string;
  /** The archive written before a forced removal. */
  archive?: WorktreeArchiveReceipt;
  /** Set when the removal (or the archive before it) was attempted and failed: an error, not a proof result. */
  failed?: string;
  /** True when a probe could not answer (a git or read error), so the worktree was kept unproven (T14274). */
  indeterminate?: boolean;
}

// ---------------------------------------------------------------------------
// List operation
// ---------------------------------------------------------------------------

/**
 * A single entry from the worktree listing.
 *
 * @task T1161
 */
export interface WorktreeListEntry {
  /** Absolute path to the worktree directory. */
  path: string;
  /** Branch checked out in this worktree. */
  branch: string;
  /**
   * Task ID derived from the worktree directory name.
   *
   * Convention: the last path segment is the taskId.
   */
  taskId: string;
  /** Project hash derived from the path. */
  projectHash: string;
}

/**
 * Options for listing worktrees.
 *
 * @task T1161
 */
export interface ListWorktreesOptions {
  /** Filter to only return worktrees for a specific project hash. */
  projectHash?: string;
}

// ---------------------------------------------------------------------------
// Prune operation
// ---------------------------------------------------------------------------

/**
 * Options for pruning orphaned worktrees.
 *
 * @task T1161
 */
export interface PruneWorktreesOptions {
  /** Absolute path to the project root (used to resolve the worktree root). */
  projectRoot: string;
  /**
   * Set of task IDs to preserve. Any worktree directory whose name is NOT in
   * this set will be pruned.
   *
   * When omitted, only stale git administrative entries are pruned (via
   * `git worktree prune`). No worktree directories are removed.
   */
  preserveTaskIds?: Set<string>;
  /**
   * When true, also run `git worktree prune` to clean up stale git
   * administrative entries even if `preserveTaskIds` is not provided.
   *
   * @default true
   */
  gitPrune?: boolean;
  /**
   * Abandonment-timeout threshold in days (T9805 AC2).
   *
   * When set, worktrees whose branch has had no commits for at least this many
   * days AND which have no open PR associated are eligible for pruning, even
   * if their task ID is not in a known-stale set.
   *
   * @default undefined — disabled; no idle-age check is performed.
   */
  idleDays?: number;
}

/**
 * Result of a prune operation.
 *
 * @task T1161
 */
export interface PruneWorktreesResult {
  /** Number of worktree directories removed. */
  removed: number;
  /** Absolute paths that were removed. */
  removedPaths: string[];
  /** Number of worktrees kept because their content or commits are not proven preserved (T13924). */
  quarantined: number;
  /** Absolute paths of those kept worktrees, left on disk untouched. */
  quarantinedPaths: string[];
  /** Entries that failed to remove (with reasons). */
  errors: Array<{ path: string; reason: string }>;
  /** Whether `git worktree prune` was run; never while `worktree.holdRemoval` is on (T16400). */
  gitPruneRan: boolean;
  /**
   * True when pruning was skipped entirely because the preserve set was empty
   * or the task store was unreadable while worktrees exist (fail-closed guard,
   * T11996). A structured audit warning is written to the lifecycle log.
   */
  skippedFailClosed?: boolean;
}

// ---------------------------------------------------------------------------
// Structured listing (T9546 — worktree-lifecycle 2/5)
// ---------------------------------------------------------------------------

/**
 * Mutually-exclusive worktree status category: what the one disposal proof
 * (`disposeWorktree`, T13924) says about the worktree (T14274).
 *
 * - `active` — in use: the primary checkout (T9686-D), a worktree whose task
 *   is open, or one with no (stored) task that was active within the stale
 *   window. Never pruned.
 * - `redundant` — its task is done or cancelled (or it has no task and has
 *   been idle past the stale window) and the proof holds: nothing in it would
 *   be lost. `cleo worktree prune --orphaned` acts only on these.
 * - `keep` — same candidacy, but the proof fails; {@link WorktreeInfo.keepReason}
 *   names the failing clause (uncommitted changes, unpreserved commits,
 *   something linking into it, a task lock held, …).
 * - `unknown` — a probe could not answer (a git or read error); never redundant.
 *
 * Staleness is an annotation ({@link WorktreeInfo.isStale}), not a category.
 *
 * @task T9546
 * @task T14274
 */
export type WorktreeStatusCategory = 'active' | 'redundant' | 'keep' | 'unknown';

/**
 * Source classifier for a worktree entry.
 *
 * - `cleo-spawn`   — Created by `cleo orchestrate spawn` via the canonical XDG path.
 * - `claude-agent` — Created by Claude Code Agent `isolation:worktree` dispatch (T9804).
 * - `manual`       — Created directly via `git worktree add` without CLEO CLI involvement.
 * - `adopted`      — Registered via `cleo worktree adopt` from an unknown origin.
 *
 * The `source` field enables downstream consumers (prune, dashboard, sentient daemon)
 * to apply different policies per origin without re-querying git.
 *
 * @task T9804
 */
export type WorktreeSource = 'cleo-spawn' | 'claude-agent' | 'manual' | 'adopted';

/**
 * Who made a worktree, from the newest lifecycle-log row about its path (T16296).
 *
 * @task T16296
 */
export interface WorktreeRecord {
  /** `create`: CLEO made it. `adopt`: registered later. `discover`: made with plain git, noticed by CLEO. */
  via: 'create' | 'adopt' | 'discover';
  /** ISO-8601 time of that row: when CLEO first knew of the worktree this way. */
  at: string;
  /** Agent that made or adopted it, or null when unknown. */
  actor: string | null;
  /** CLEO session that made it, when known. */
  sessionId?: string;
  /** Harness conversation that made it, `<harness>:<id>`, when known. */
  conversation?: string;
}

/**
 * What nobody can say about a worktree or branch (T16296).
 *
 * @task T16296
 */
export type WorktreeUnexplainedReason = 'maker-unknown' | 'no-task';

/** Who made a branch, from its own binding (T16296). Not proof of who made a worktree on it. */
export interface BranchMaker {
  /** The agent, when recorded. */
  agent?: string;
  /** The CLEO session, when recorded. */
  sessionId?: string;
  /** The harness conversation, `<harness>:<id>`, when recorded. */
  conversation?: string;
}

/** One local branch without a worktree that has no known maker or task (T16296). */
export interface UnexplainedBranch {
  /** Branch name. */
  branch: string;
  /** Bound task, else the one its name gives, or null. */
  taskId: string | null;
  /** ISO-8601 time of its newest commit. */
  lastCommit: string;
  /** What is unknown. */
  unexplained: WorktreeUnexplainedReason[];
}

/**
 * Result of `cleo worktree list --unexplained`: every linked worktree and
 * local branch whose maker or task no record names.
 *
 * @task T16296
 */
export interface UnexplainedWorktreesResult {
  /** Unexplained linked worktrees, with the maker of the branch when that is recorded. */
  worktrees: Array<
    WorktreeBinding & Pick<WorktreeInfo, 'record' | 'unexplained'> & { branchMaker?: BranchMaker }
  >;
  /** Unexplained local branches that no worktree has checked out. */
  branches: UnexplainedBranch[];
  /** Everything looked at, explained or not. */
  checked: { worktrees: number; branches: number };
}

/**
 * A single structured worktree entry with full status classification.
 *
 * Returned by `cleo worktree list` and the `worktree.list` dispatch operation.
 * Each entry combines filesystem state, git state, and owning-task state into
 * a single JSON envelope payload that downstream consumers (prune, dashboard,
 * sentient daemon) can act on without re-querying git.
 *
 * @task T9546
 * @task T9804 — added `source` field for multi-source listing
 */
export interface WorktreeInfo {
  /** Absolute path to the worktree directory. */
  path: string;
  /** Branch checked out in this worktree. */
  branch: string;
  /** Task ID derived from the branch name (`task/T####`), or null. */
  taskId: string | null;
  /** Agent identifier that owns this worktree (from audit log / metadata), or null. */
  owningAgent: string | null;
  /** ISO-8601 timestamp of last activity (newest commit OR mtime of working tree). */
  lastActivity: string;
  /**
   * ISO-8601 timestamp recording when this worktree was first created.
   *
   * Resolution order:
   *  1. For git-native entries — mtime of the per-worktree admin file
   *     `<gitCommonDir>/worktrees/<basename(path)>/HEAD`. Git writes this once
   *     at `git worktree add` time and never rewrites it during normal usage,
   *     making it a faithful proxy for creation time.
   *  2. For sentinel-only entries — the `adoptedAt` timestamp persisted in
   *     `.cleo/worktrees.json`.
   *  3. Fallback — mtime of the worktree directory itself.
   *
   * Distinct from {@link lastActivity}, which moves with each new commit on
   * the branch. The two values diverge for any worktree that has had at least
   * one commit since creation.
   *
   * @task T9546
   */
  createdAt: string;
  /** Whether `git worktree list --porcelain` reports the worktree as locked. */
  isLocked: boolean;
  /**
   * Lock-state string mirroring {@link isLocked} as a discriminated literal.
   *
   * Provided for downstream consumers that want a single human-readable token
   * rather than a boolean — `'locked'` when porcelain reports the worktree as
   * locked, `'unlocked'` otherwise. Always equivalent to
   * `isLocked ? 'locked' : 'unlocked'`.
   *
   * @task T9546
   */
  lockState: 'locked' | 'unlocked';
  /** Annotation: no activity for more than the stale window AND (task done/cancelled OR branch merged). */
  isStale: boolean;
  /** Whether the branch is reachable from `main` (already integrated). */
  isMerged: boolean;
  /** Status of the owning task (if {@link taskId} is present and resolvable), or null. */
  owningTaskStatus: string | null;
  /** Mutually-exclusive status category — see {@link WorktreeStatusCategory}. */
  statusCategory: WorktreeStatusCategory;
  /** For `keep` and `unknown`: the proof clause that failed, or the probe that could not answer (T14274). */
  keepReason?: string;
  /**
   * Origin of this worktree entry.
   *
   * - `cleo-spawn`   — Canonical XDG worktree created by `cleo orchestrate spawn`.
   * - `claude-agent` — Created by Claude Code Agent `isolation:worktree` (T9804).
   * - `manual`       — Created via direct `git worktree add`.
   * - `adopted`      — Registered via `cleo worktree adopt`.
   *
   * An entry not in the sentinel index is `cleo-spawn` only when the lifecycle
   * log records that CLEO created it, else `manual` (T16296).
   *
   * @task T9804
   * @default 'manual'
   */
  source: WorktreeSource;
  /** Who made it, absent when nothing records it (T16296). */
  record?: WorktreeRecord;
  /** Present when its maker or task is unknown (T16296). Never set on the primary checkout. */
  unexplained?: WorktreeUnexplainedReason[];
  /** Present when a disposal kept this worktree: what still needed it (T13701). */
  kept?: WorktreeKeepMarker;
}

/**
 * Options for the structured worktree listing operation.
 *
 * @task T9546
 */
export interface ListWorktreesOpts {
  /**
   * Record each worktree the lifecycle log does not know (T16296). Only `cleo worktree list`
   * asks for it: a preview, a prune or the census reads without writing.
   */
  recordUnseen?: boolean;
  /** Limit enrichment and disposal proofs to this task (terminal lifecycle cleanup). */
  taskId?: string;
  /**
   * Absolute path to the project root (used to compute the project hash
   * and resolve the canonical worktrees directory).
   */
  projectRoot?: string;
  /**
   * Filter results to entries with one of these status categories.
   * When omitted, all entries are returned.
   */
  statusFilter?: WorktreeStatusCategory[];
  /**
   * Staleness threshold in days. An entry is marked stale when its last
   * activity is older than this AND either the owning task is done/cancelled
   * or no owning task can be resolved while the branch is merged.
   *
   * @default 7
   */
  staleDays?: number;
  /** Whether ignored build output may be regenerated (default: true; T14627: merged or not, the commit proof holds). */
  exemptRegenerable?: boolean;
}

/**
 * Result of the structured worktree listing operation.
 *
 * @task T9546
 */
export interface ListWorktreesResult {
  /** All matched worktree entries (post-filter). */
  worktrees: WorktreeInfo[];
}

// ---------------------------------------------------------------------------
// Lifecycle prune + force-unlock (T9547 — worktree-lifecycle 3/5)
// ---------------------------------------------------------------------------

/**
 * Canonical action recorded in `.cleo/audit/worktree-lifecycle.jsonl`.
 *
 * - `create` — worktree was created via `cleo orchestrate spawn` (T9805).
 * - `destroy` — worktree was explicitly destroyed (PR-merged cleanup or manual) (T9805).
 * - `adopt` — an existing worktree directory was attached to a new task ID (T9805).
 * - `prune` — orphaned/merged worktree was removed.
 * - `prune-skip` — orphan was detected but skipped (user said N, or had uncommitted changes).
 * - `force-unlock` — git index.lock removed + `git worktree unlock` ran.
 * - `complete` — worktree was merged (`--no-ff`) into the default branch and pruned (T9548).
 * - `complete-skip` — idempotent no-op (worktree already integrated or branch absent) (T9548).
 * - `complete-manual` — operator marked the worktree as manually-handled via
 *                       `--resolve manual`; no automatic merge attempted (T9548).
 * - `complete-conflict` — auto-merge attempted but failed (e.g. rebase/merge conflict);
 *                          worktree was preserved for manual resolution (T9548).
 * - `adopt` — externally-created worktree (e.g. Claude Code Agent `isolation:worktree`)
 *             registered in the CLEO SSoT via `cleo worktree adopt` (T9804).
 *
 * @task T9547
 * @task T9548
 * @task T9804
 * @task T9805
 */
export type WorktreeLifecycleAction =
  | 'create'
  /** T16296: a worktree CLEO did not make was seen (post-checkout hook, or the first listing after it). Grants no provisioning. */
  | 'discover'
  | 'destroy'
  | 'adopt'
  | 'prune'
  | 'prune-skip'
  | 'quarantine'
  | 'force-unlock'
  | 'complete'
  | 'complete-skip'
  | 'complete-manual'
  | 'complete-conflict'
  | 'adopt'
  | 'lock-release'
  | 'lock-reclaim'
  /** T14776: `--abandon-local` let unclaim or complete leave unsaved work behind. */
  | 'abandon-local'
  /** T14776: a retired worker's lock was kept because its worktree holds unsaved work. */
  | 'lock-kept-unsaved';

/**
 * One append-only entry written to `.cleo/audit/worktree-lifecycle.jsonl` by
 * the prune + force-unlock commands.
 *
 * The shape intentionally mirrors the existing audit-jsonl pattern used by
 * `worktree-prune.jsonl` (single-task path) so downstream log shippers can
 * unify both streams. Optional fields are omitted (not null) when absent,
 * keeping the JSONL surface compact and grep-friendly.
 *
 * @task T9547
 */
export interface WorktreeLifecycleAuditEntry {
  /** ISO-8601 timestamp when the action was attempted. */
  timestamp: string;
  /** Agent / actor that initiated the action (env `CLEO_AGENT_ID` ?? `'cleo'`). */
  actor: string;
  /** The action performed — see {@link WorktreeLifecycleAction}. */
  action: WorktreeLifecycleAction;
  /** Absolute path to the worktree directory the action targeted. */
  target: string;
  /** Branch name (e.g. `task/T9547`) when known. */
  branch?: string;
  /** Task ID parsed from the branch name when known. */
  taskId?: string;
  /** CLEO session of the caller, when known (T16296). */
  sessionId?: string;
  /** The caller's harness conversation, `<harness>:<id>`, when known (T16296). */
  conversation?: string;
  /** Free-form reason — e.g. `orphaned-merged`, `dirty-skip`, `index-lock`. */
  reason?: string;
  /** What the worktree is for, when its maker said so (T16743). */
  purpose?: string;
  /** Whether the action completed without error. */
  success: boolean;
  /** Error message when {@link success} is false. */
  error?: string;
}

/** One worktree CLEO removed without being asked for that worktree (T16412). */
export interface WorktreeAutoRemoval {
  /** ISO-8601 time of the removal. */
  at: string;
  /** Task the worktree belonged to, when known. */
  taskId: string | null;
  /** Absolute path that is gone. */
  path: string;
  /** Branch it was on; `null` for a detached checkout. */
  branch: string | null;
  /** Commit it was at. */
  head: string | null;
  /** Why it was removed, as the removing path names it (e.g. `done`, `census`). */
  reason: string;
}

/** The worktrees CLEO removed by itself, as the lead board shows them (T16412). */
export interface WorktreeAutoRemovals {
  /** How many were removed since {@link since}. */
  count: number;
  /** Start of the window: 24 hours ago, or the last lead checkpoint when that is older. */
  since: string;
  /** The newest ones that fit on the board. */
  newest: WorktreeAutoRemoval[];
  /** Project-relative log with every entry. */
  log: string;
}

/**
 * Options for {@link pruneOrphanedWorktreesByStatus} — the SDK primitive behind
 * `cleo worktree prune --orphaned`.
 *
 * Per-orphan Y/N confirmation is the responsibility of the CLI layer; the SDK
 * primitive itself is non-interactive and acts on the input set wholesale.
 *
 * @task T9547
 */
export interface PruneOrphanedWorktreesOpts {
  /** Absolute path to the project root used for git invocations + audit log. */
  projectRoot: string;
  /**
   * When true, do not actually remove worktrees — return the set that WOULD
   * be pruned with `success: true` and the appropriate `reason`. The audit
   * log is NOT written under `--dry-run`.
   *
   * @default false
   */
  dryRun?: boolean;
  /**
   * Staleness threshold in days passed through to {@link listWorktrees} when
   * the caller wants a non-default `isStale` window.
   *
   * @default 7
   */
  staleDays?: number;
  /**
   * Optional subset of paths to prune. When supplied, only worktrees whose
   * absolute `path` matches one of these strings are removed. The CLI passes
   * this set after the user has confirmed per-orphan; in pure SDK use, omit
   * the field to prune every orphan/merged entry the listing surfaces.
   */
  paths?: readonly string[];
  /**
   * Override actor name written to the audit log. Defaults to
   * `process.env.CLEO_AGENT_ID ?? 'cleo'`.
   */
  actor?: string;
  /**
   * Optional override for the audit-log file path (testing). When omitted,
   * writes to `<projectRoot>/.cleo/audit/worktree-lifecycle.jsonl`.
   */
  auditLogPath?: string;
}

/**
 * Per-worktree outcome from a prune attempt.
 *
 * @task T9547
 */
export interface PrunedWorktreeOutcome {
  /** Absolute path of the worktree. */
  path: string;
  /** Branch name (when known) — used by callers to render audit summaries. */
  branch: string;
  /** Task ID derived from the branch (when known). */
  taskId: string | null;
  /** Why this worktree was selected — e.g. `orphaned-merged`, `orphan-cancelled`. */
  reason: string;
  /** Whether the worktree was actually removed (false under --dry-run or on error). */
  pruned: boolean;
  /** Whether the task branch was deleted (only true when it was safe to do so). */
  branchDeleted: boolean;
  /** Error message when prune failed (set only on `pruned=false` + error path). */
  error?: string;
  /** Set (with `pruned=false`) when the worktree was kept because something still needs its files (T13700). */
  kept?: WorktreeDisposalBlockers;
}

/**
 * Result of {@link pruneOrphanedWorktreesByStatus}.
 *
 * @task T9547
 */
export interface PruneOrphanedWorktreesResult {
  /** Number of worktrees successfully pruned. */
  prunedCount: number;
  /** Number of orphans detected but NOT pruned (filtered by `paths`, dry-run, or errored). */
  skippedCount: number;
  /** Per-worktree outcomes, one entry per orphan that was considered. */
  outcomes: PrunedWorktreeOutcome[];
  /** Per-worktree errors raised during prune (subset of {@link outcomes} where `error` is set). */
  errors: Array<{ path: string; error: string }>;
  /** Whether {@link PruneOrphanedWorktreesOpts.dryRun} was set. */
  dryRun: boolean;
}

/**
 * Options for {@link forceUnlockWorktree} — the SDK primitive behind
 * `cleo worktree force-unlock <taskId>`.
 *
 * @task T9547
 */
export interface ForceUnlockWorktreeOpts {
  /** Absolute path to the project root used for git invocations. */
  projectRoot: string;
  /** Task ID whose worktree should be force-unlocked. */
  taskId: string;
  /** Override actor name written to the audit log. */
  actor?: string;
  /** Optional override for the audit-log file path (testing). */
  auditLogPath?: string;
}

/**
 * Result of {@link forceUnlockWorktree}.
 *
 * @task T9547
 */
export interface ForceUnlockWorktreeResult {
  /** Task ID whose worktree was located. */
  taskId: string;
  /** Absolute path to the worktree (when located). */
  path: string | null;
  /** Whether `.git/index.lock` was present and removed. */
  indexLockRemoved: boolean;
  /** Whether `git worktree unlock` was executed (because porcelain reported `locked`). */
  worktreeUnlocked: boolean;
  /** Whether the worktree had uncommitted changes at the time of unlock (warn-only). */
  hadUncommittedChanges: boolean;
  /** Aggregate success — true when at least one unlock action ran without error. */
  success: boolean;
  /** Error message when no worktree could be located or all actions failed. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Preserve worker reports (T14694)
// ---------------------------------------------------------------------------

/**
 * Options for `preserveWorkerReports` — the SDK primitive behind
 * `cleo worktree preserve-reports`.
 *
 * @task T14694
 */
export interface PreserveWorkerReportsOpts {
  /** Absolute path to the project root whose worktrees are scanned. */
  projectRoot: string;
  /** Report what would be preserved; write nothing. */
  dryRun?: boolean;
  /** Agent identity recorded on each attachment ref. */
  actor?: string;
}

/**
 * What happened to one worktree's `temp/cleo-worker-report.txt`.
 *
 * - `preserved` — stored as a blob attachment on its task (or would be, on a dry run).
 * - `already-preserved` — CLEO already held these exact bytes for the task.
 * - `skipped` — not stored; {@link PreservedWorkerReport.reason} says why.
 *
 * @task T14694
 */
export type PreservedWorkerReportStatus = 'preserved' | 'already-preserved' | 'skipped';

/**
 * One worktree's report outcome from `preserveWorkerReports`.
 *
 * @task T14694
 */
export interface PreservedWorkerReport {
  /** Absolute worktree path. */
  worktreePath: string;
  /** Owning task, from the worktree directory name; `null` when it names none. */
  taskId: string | null;
  /** Outcome. */
  status: PreservedWorkerReportStatus;
  /** sha256 of the report bytes. */
  sha256: string;
  /** Report size in bytes. */
  size: number;
  /** Attachment holding the bytes, once stored. */
  attachmentId?: string;
  /** Why the report was skipped (`unknown task` when the task store lacks the task). */
  reason?: string;
  /**
   * Set when identical bytes were already stored from another worktree: the
   * shared, content-addressed row keeps that worktree in its description, so
   * this worktree is recorded only by this entry and its task ref.
   */
  note?: string;
}

/**
 * Result of `preserveWorkerReports`. Nothing is ever deleted: disposal stays
 * with `cleo worktree prune`.
 *
 * @task T14694
 */
export interface PreserveWorkerReportsResult {
  /** One entry per worktree holding a worker report. */
  reports: PreservedWorkerReport[];
  /** Reports stored by this run (or that a dry run would store). */
  preservedCount: number;
  /** Reports CLEO already held. */
  alreadyPreservedCount: number;
  /** Reports not stored. */
  skippedCount: number;
  /** Whether {@link PreserveWorkerReportsOpts.dryRun} was set. */
  dryRun: boolean;
}

// ---------------------------------------------------------------------------
// Create operation (T16743 — a worktree made by hand)
// ---------------------------------------------------------------------------

/** Options of `cleo worktree create <task>`. */
export interface CreateTaskWorktreeOpts {
  /** Project root whose repository gets the worktree. */
  projectRoot: string;
  /** Task the worktree and its branch `task/<taskId>` belong to. */
  taskId: string;
  /** Branch, tag or commit to start from; the fetched default branch of the remote when absent. */
  baseRef?: string;
  /** Complete a worktree whose making was cut off. */
  finish?: boolean;
  /** What the worktree is for. */
  purpose?: string;
}

/** The worktree of a task: a new one, or the one it had already. */
export interface CreateTaskWorktreeResult {
  /** The task. */
  taskId: string;
  /** Absolute path of the worktree. */
  path: string;
  /** Its branch; `null` for an existing detached worktree. */
  branch: string | null;
  /** `false`: the task had this worktree already and nothing was made. */
  created: boolean;
  /** The commit it starts from (only when created). */
  base?: {
    /** The ref it was taken from. */
    ref: string;
    /** Full commit id. */
    commit: string;
    /** When that commit was made (ISO-8601). */
    committedAt: string;
    /** Whether the remote was asked for its newest state just before. */
    fetched: boolean;
  };
  /** The branch was there before; the worktree shows its old tip. */
  branchReused?: true;
  /** Who holds the task lock of an existing worktree. */
  holder?: { agentId: string | null; sessionId: string | null };
  /** What the caller must know: an old start, or another base than the one asked for. */
  note?: string;
  /** The recorded purpose (only when created). */
  purpose?: string;
  /** The command that installs dependencies there, when it needs one. */
  installCommand?: string;
}

// ---------------------------------------------------------------------------
// Adopt operation (T9804 — Claude Code Agent isolation:worktree bridge)
// ---------------------------------------------------------------------------

/**
 * Options for {@link adoptWorktree} — the SDK primitive behind
 * `cleo worktree adopt <path>`.
 *
 * @task T9804
 */
export interface AdoptWorktreeOpts {
  /**
   * Absolute path to the worktree directory to adopt.
   *
   * Typically a path under `.claude/worktrees/<sessionId>/` for Claude Code
   * Agent `isolation:worktree` spawns, but any valid worktree path is accepted.
   */
  worktreePath: string;
  /**
   * Absolute path to the project root. Used to resolve the sentinel index
   * and the audit-log file.
   *
   * @default process.cwd()
   */
  projectRoot?: string;
  /**
   * Source classification for this worktree.
   *
   * @default 'claude-agent'
   */
  source?: WorktreeSource;
  /**
   * Task ID to associate with this worktree. When not supplied the function
   * attempts to extract it from the branch name following the `task/T####`
   * convention, then falls back to null.
   */
  taskId?: string | null;
  /** Override actor name written to the audit log and sentinel index. */
  actor?: string;
  /** Optional override for the audit-log file path (testing). */
  auditLogPath?: string;
  /** Optional override for the sentinel index path (testing). */
  sentinelIndexPath?: string;
}

/**
 * Result of a successful `cleo worktree adopt` operation.
 *
 * @task T9804
 */
export interface AdoptWorktreeResult {
  /** Absolute path of the adopted worktree. */
  path: string;
  /** Branch name extracted from the worktree `.git` gitlink. */
  branch: string;
  /** Task ID associated with the worktree (null if not determinable). */
  taskId: string | null;
  /** Source classification applied to this entry. */
  source: WorktreeSource;
  /**
   * Whether this was a new adoption (`true`) or an idempotent re-adopt
   * of an already-registered worktree (`false`).
   */
  isNew: boolean;
  /** ISO-8601 timestamp when the sentinel entry was written. */
  adoptedAt: string;
  /**
   * The worktree's `.cleo/project-info.json` (T13568): `seeded` from the
   * adopting project, already `present` with a matching projectId, or
   * `skipped` when the adopting project has none to copy.
   */
  projectInfo: 'seeded' | 'present' | 'skipped';
}

/**
 * Options for `cleanupMergedWork` (T14142): remove what merged work left
 * behind, after proving each item redundant.
 *
 * @task T14142
 */
export interface MergedCleanupOpts {
  /** Project root (the main checkout; its hash names the canonical worktree root). */
  projectRoot: string;
  /**
   * Tasks whose work merged (the sweep's merged PR, or a release's tasks).
   * Either way a task is in scope only while stored `done` or `cancelled`:
   * an open task (more PRs to come) keeps its worktree and branches.
   */
  taskIds?: readonly string[];
  /** List everything without deleting. Default `true`: deleting is opt-in. */
  dryRun?: boolean;
  /** Also delete merged task branches on `origin`. Default `true`. */
  remote?: boolean;
  /**
   * Before removing a merged worktree, commit its uncommitted work and push
   * every commit on no remote to rescue/<lane>/<task>; a failed push keeps
   * it. A rescued (or squash-merged, fully pushed) worktree then counts as
   * merged. Default false (T14803).
   */
  rescue?: boolean;
  /** Lane name in rescue branches; defaults to the project folder name (T14803). */
  lane?: string;
}

/**
 * One item the cleanup considered: removed (or, on a dry run, removable), or
 * kept with the reason.
 *
 * @task T14142
 */
export interface MergedCleanupItem {
  /** Worktree or nested-copy path, or branch name. */
  target: string;
  /** Owning task, when the target names one. */
  taskId: string | null;
  /** Branch tip (branches only): what a restore pushes back. */
  sha?: string;
  /** True when removed (dry run: when it would be removed). */
  removed: boolean;
  /** Why it was kept, or what proved it redundant. */
  reason: string;
  /** Bytes on disk (worktrees and nested copies; 0 for branches). */
  bytes: number;
}

/**
 * Result of `cleanupMergedWork` (T14142).
 *
 * @task T14142
 */
export interface MergedCleanupResult {
  /** Whether nothing was deleted. */
  dryRun: boolean;
  /** The default branch merges were proven against (`origin/<name>`). */
  base: string;
  /** Canonical task worktrees. */
  worktrees: MergedCleanupItem[];
  /** Local `task/*` branches. */
  localBranches: MergedCleanupItem[];
  /** `origin` `task/*` branches. */
  remoteBranches: MergedCleanupItem[];
  /** Repository copies nested inside worktrees. */
  nestedCopies: MergedCleanupItem[];
  /** Bytes removed (dry run: that would be removed). */
  bytesReclaimed: number;
  /** Why nothing was considered (the fetch failed, no base branch); absent when it ran. */
  skippedReason?: string;
  /** Unsaved work pushed to a rescue branch before removal (T14803). */
  rescued?: { taskId: string; worktreePath: string; branch: string; note?: string }[];
}
