/**
 * Task bindings of branches, worktrees and PRs, as `cleo doctor bindings`
 * reads and checks them (T14995, owner decision D11268).
 *
 * @task T14995
 */

/** What a finding reports. */
export type BindingFindingKind =
  /** A branch with no binding, no task in its name and no open PR naming a task. */
  | 'unbound-branch'
  /** A branch whose name carries its task but whose binding was never recorded. */
  | 'unrecorded-binding'
  /** A branch with no task id whose open PR names exactly one task: bound from the PR. */
  | 'bound-from-pr'
  /** A branch bound to one task whose name now carries another (renamed). */
  | 'renamed-branch'
  /** A branch whose commits name more than one task (reused for a second task). */
  | 'reused-branch'
  /** An open PR whose Closes:/Refs: lines name tasks other than its branch's. */
  | 'pr-retargeted'
  /** An open PR with no task in its branch and no Closes:/Refs: line. */
  | 'unbound-pr'
  /** A Closes: line naming an epic. */
  | 'closes-epic'
  /** A Closes: line naming a task that is already closed. */
  | 'closes-closed'
  /** A linked worktree with no task. */
  | 'unbound-worktree'
  /** A worktree whose directory names another task than its branch. */
  | 'worktree-mismatch'
  /** Commits on a bound branch with no Cleo-Task trailer (git skipped commit-msg), attributed from the binding. */
  | 'derived-attribution';

/** How serious a finding is: wrong binding, missing binding, or information. */
export type BindingFindingSeverity = 'misbound' | 'unbound' | 'info';

/** A bounded, reversible repair: set one branch's task binding. */
export interface BindingRepair {
  /** The branch. */
  branch: string;
  /** Its binding before the repair, or null. */
  from: string | null;
  /** The task it is bound to after the repair. */
  to: string;
  /** Why this task. */
  reason: string;
  /** The git command that applies it. */
  command: string;
  /** The git command that undoes it. */
  undo: string;
}

/** One drift or gap in the bindings. */
export interface BindingFinding {
  /** What it reports. */
  kind: BindingFindingKind;
  /** How serious. */
  severity: BindingFindingSeverity;
  /** The branch, worktree path or `#<pr>` it is about. */
  subject: string;
  /** The tasks involved. */
  taskIds: string[];
  /** One readable sentence. */
  message: string;
  /** The repair, when one is unambiguous. */
  repair?: BindingRepair;
  /** Commands the owner of the branch chooses from, when the repair is ambiguous. */
  options?: string[];
}

/** One open PR in a task's set of PRs, and the part it plays. */
export interface BindingPrRole {
  /** PR number. */
  number: number;
  /** Its head branch. */
  branch: string;
  /** `closes` / `refs` from its body's line for the task, `branch` when only its branch names it. */
  role: 'closes' | 'refs' | 'branch';
  /** Whether it is a draft. */
  draft: boolean;
}

/** A task with more than one open PR. */
export interface BindingTaskPrs {
  /** The task. */
  taskId: string;
  /** Its open PRs. */
  prs: BindingPrRole[];
}

/** Where a branch's or worktree's task was read from. */
export type BindingTaskSource = 'binding' | 'name' | 'pr' | 'registry' | 'directory';

/** A branch and the task it is bound to, derived at read time (nothing is written). */
export interface BindingBranch {
  /** Branch name. */
  branch: string;
  /** Its task: the recorded binding, else its name, else the one task its same-repository PRs name. */
  taskId: string | null;
  /** Where the task came from, or null when it has none. */
  source: Exclude<BindingTaskSource, 'registry' | 'directory'> | null;
}

/** One worktree, attributed to its project, task and owner session. */
export interface BindingWorktree {
  /** Worktree directory. */
  path: string;
  /** Checked-out branch (`HEAD` when detached; null for an unregistered directory). */
  branch: string | null;
  /** The project it belongs to (project hash). */
  projectHash: string;
  /** Its task, or null. */
  taskId: string | null;
  /** Where its task came from: its branch's binding, name or PR, the worktree registry, or its directory. */
  taskSource: BindingTaskSource | null;
  /** The owner session: the branch binding's, else the task claim's; null when ownerless. */
  ownerSession: string | null;
  /** Where the owner came from. */
  ownerSource: 'binding' | 'claim' | null;
  /** Whether git lists it as a worktree (false: a directory left under the project's worktree root). */
  registered: boolean;
  /** Disk use in bytes, measured for ownerless worktrees only (null otherwise or when unmeasurable). */
  sizeBytes: number | null;
}

/** The report of `cleo doctor bindings`. */
export interface BindingAuditResult {
  /** True unless repairs were applied. */
  dryRun: boolean;
  /** Every finding, misbound first. */
  findings: BindingFinding[];
  /** The unambiguous repairs (dry run: proposed; applied: done). */
  repairs: BindingRepair[];
  /** Repairs not applied because the binding changed after the report was planned. */
  stale: BindingRepair[];
  /** Every local branch with its derived task. */
  branches: BindingBranch[];
  /** Tasks with more than one open PR, each PR with its role. */
  multiPrTasks: BindingTaskPrs[];
  /** This project's worktrees. */
  worktrees: BindingWorktree[];
  /** Worktrees with no owner session, and their total size in bytes. */
  ownerless: { count: number; sizeBytes: number };
  /** Worktree roots of other projects under the shared worktree bases, not examined. */
  foreignRootsExcluded: number;
  /** Whether the open PRs could be read (false: PR checks were skipped). */
  prsRead: boolean;
  /** Whether the open-PR list hit its limit, so later PRs were not checked. */
  prsTruncated: boolean;
  /** Counts by severity. */
  counts: { misbound: number; unbound: number; info: number };
}
