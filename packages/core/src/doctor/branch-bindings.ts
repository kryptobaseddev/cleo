/**
 * `cleo doctor bindings`: every branch, worktree and open PR checked against
 * the task it is bound to (T14995, owner decision D11268).
 *
 * A branch's binding is `git config branch.<name>.cleoTask`, recorded when
 * the branch is created (`createWorktree`, `cleo worktree adopt`, CLEO's
 * `post-checkout` hook) and carried across a rename by git. Commits carry it
 * as a `Cleo-Task:` trailer (the `commit-msg` hook) and PRs as their
 * `Closes:`/`Refs:` lines. {@link judgeBindings} compares the three and
 * reports drift; {@link auditBranchBindings} reads them from git, `gh` and the
 * task store, and applies the unambiguous repairs only when asked. A repair
 * only sets one branch's binding, and each carries the command that undoes it.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T14995
 */

import { execFileSync } from 'node:child_process';
import { readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BindingAuditResult,
  BindingFinding,
  BindingPrRole,
  BindingRepair,
  BindingTaskPrs,
  BindingWorktree,
} from '@cleocode/contracts';
import {
  boundedExecOptions,
  computeProjectHash,
  listProjectWorktreeRoots,
  resolveWorktreeRootsForHash,
} from '@cleocode/paths';
import { taskIdFromBranch, taskIdFromWorktreeDir } from '../worktree/sentinel-index.js';

/** One local branch as git holds it. */
export interface SnapshotBranch {
  /** Branch name. */
  name: string;
  /** Recorded binding (`branch.<name>.cleoTask`), or null. */
  boundTask: string | null;
  /** Recorded creating session (`branch.<name>.cleoSession`), or null. */
  boundSession: string | null;
  /** The task each of its own commits (not on the base) names, newest first. */
  commitTasks: string[];
}

/** One open PR. */
export interface SnapshotPr {
  /** PR number. */
  number: number;
  /** Head branch. */
  headRefName: string;
  /** Whether it is a draft. */
  isDraft: boolean;
  /** Its body's `Closes:`/`Refs:` lines. */
  directives: Array<{ kind: 'closes' | 'refs'; taskId: string }>;
}

/** What the store says about a task. */
export interface SnapshotTask {
  /** Task type (`epic`, `task`, `subtask`). */
  type: string;
  /** Task status. */
  status: string;
  /** The session holding its claim, or null. */
  claimSession: string | null;
}

/** One worktree directory. */
export interface SnapshotWorktree {
  /** Directory. */
  path: string;
  /** Checked-out branch; null for a directory git does not list. */
  branch: string | null;
  /** Whether git lists it. */
  registered: boolean;
}

/** Everything {@link judgeBindings} reads. */
export interface BindingSnapshot {
  /** This project's hash. */
  projectHash: string;
  /** Local branches (the default branch and `cleo/`, `release/` refs left out). */
  branches: SnapshotBranch[];
  /** Open PRs, or null when they could not be read. */
  prs: SnapshotPr[] | null;
  /** Tasks the store holds, by id (unknown ids are absent). */
  tasks: ReadonlyMap<string, SnapshotTask>;
  /** This project's linked worktrees and leftover worktree directories. */
  worktrees: SnapshotWorktree[];
  /** Worktree roots of other projects under the shared bases. */
  foreignRootsExcluded: number;
}

/** Task statuses after which a `Closes:` line has nothing left to close. */
export const CLOSED_TASK_STATUSES: ReadonlySet<string> = new Set(['done', 'cancelled', 'archived']);

/** Single-quote one shell word. */
function shq(word: string): string {
  return /^[A-Za-z0-9._/:-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The repair that sets `branch`'s binding to `to`. */
function repairOf(branch: string, from: string | null, to: string, reason: string): BindingRepair {
  const key = shq(`branch.${branch}.cleoTask`);
  return {
    branch,
    from,
    to,
    reason,
    command: `git config ${key} ${to}`,
    undo: from === null ? `git config --unset ${key}` : `git config ${key} ${from}`,
  };
}

/** The distinct values of a list, in first-seen order. */
function distinct(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Findings for one local branch. */
function judgeBranch(branch: SnapshotBranch, prs: readonly SnapshotPr[]): BindingFinding[] {
  const out: BindingFinding[] = [];
  const named = taskIdFromBranch(branch.name);
  const prTasks = distinct(prs.flatMap((pr) => pr.directives.map((d) => d.taskId)));
  const subject = branch.name;
  if (branch.boundTask === null) {
    if (named !== null)
      out.push({
        kind: 'unrecorded-binding',
        severity: 'info',
        subject,
        taskIds: [named],
        message: `${subject} names ${named} but its binding was never recorded.`,
        repair: repairOf(subject, null, named, 'the branch name'),
      });
    else if (prTasks.length === 1 && prTasks[0])
      out.push({
        kind: 'bound-from-pr',
        severity: 'unbound',
        subject,
        taskIds: [prTasks[0]],
        message: `${subject} names no task; its PR #${prs.map((p) => p.number).join(', #')} names ${prTasks[0]}.`,
        repair: repairOf(
          subject,
          null,
          prTasks[0],
          `the Closes:/Refs: line of PR #${prs[0]?.number}`,
        ),
      });
    else
      out.push({
        kind: 'unbound-branch',
        severity: 'unbound',
        subject,
        taskIds: prTasks,
        message:
          prTasks.length > 1
            ? `${subject} names no task and its PRs name several (${prTasks.join(', ')}).`
            : `${subject} names no task, has no binding and no open PR naming one.`,
        ...(prTasks.length > 1
          ? { options: prTasks.map((t) => repairOf(subject, null, t, '').command) }
          : {}),
      });
  } else if (named !== null && named !== branch.boundTask) {
    out.push({
      kind: 'renamed-branch',
      severity: 'misbound',
      subject,
      taskIds: [branch.boundTask, named],
      message: `${subject} is bound to ${branch.boundTask} but its name now carries ${named} (renamed).`,
      options: [
        repairOf(subject, branch.boundTask, named, '').command,
        `git branch -m ${shq(subject)} ${shq(`task/${branch.boundTask}`)}`,
      ],
    });
  }
  const owner = branch.boundTask ?? named ?? (prTasks.length === 1 ? (prTasks[0] ?? null) : null);
  const committed = distinct(branch.commitTasks);
  const foreign = committed.filter((t) => t !== owner);
  if (foreign.length > 0 && (owner !== null || committed.length > 1))
    out.push({
      kind: 'reused-branch',
      severity: 'misbound',
      subject,
      taskIds: distinct([...(owner ? [owner] : []), ...committed]),
      message: `${subject}${owner ? ` (bound to ${owner})` : ''} carries commits for ${foreign.join(', ')}: reused for another task.`,
    });
  return out;
}

/** The task a PR's head branch is bound to: its local binding, else its name. */
function branchTaskOf(
  pr: SnapshotPr,
  branches: ReadonlyMap<string, SnapshotBranch>,
): string | null {
  return branches.get(pr.headRefName)?.boundTask ?? taskIdFromBranch(pr.headRefName);
}

/** Findings for one open PR. */
function judgePr(
  pr: SnapshotPr,
  branches: ReadonlyMap<string, SnapshotBranch>,
  tasks: ReadonlyMap<string, SnapshotTask>,
): BindingFinding[] {
  const out: BindingFinding[] = [];
  const subject = `#${pr.number}`;
  const owner = branchTaskOf(pr, branches);
  const named = distinct(pr.directives.map((d) => d.taskId));
  if (owner === null && named.length === 0)
    out.push({
      kind: 'unbound-pr',
      severity: 'unbound',
      subject,
      taskIds: [],
      message: `PR #${pr.number} (${pr.headRefName}) names no task in its branch or body.`,
    });
  if (owner !== null && named.length > 0 && !named.includes(owner))
    out.push({
      kind: 'pr-retargeted',
      severity: 'misbound',
      subject,
      taskIds: [owner, ...named],
      message: `PR #${pr.number} comes from ${pr.headRefName} (bound to ${owner}) but its body names ${named.join(', ')}.`,
    });
  for (const d of pr.directives) {
    if (d.kind !== 'closes') continue;
    const task = tasks.get(d.taskId);
    if (task?.type === 'epic')
      out.push({
        kind: 'closes-epic',
        severity: 'misbound',
        subject,
        taskIds: [d.taskId],
        message: `PR #${pr.number} Closes: epic ${d.taskId}; an epic closes when its children do. Use Refs:, or close the child task.`,
      });
    else if (task && CLOSED_TASK_STATUSES.has(task.status))
      out.push({
        kind: 'closes-closed',
        severity: 'misbound',
        subject,
        taskIds: [d.taskId],
        message: `PR #${pr.number} Closes: ${d.taskId}, which is already ${task.status}. Name the open task it delivers, or use Refs:.`,
      });
  }
  return out;
}

/** Tasks with more than one open PR, each PR with its role. */
function multiPrTasks(
  prs: readonly SnapshotPr[],
  branches: ReadonlyMap<string, SnapshotBranch>,
): BindingTaskPrs[] {
  const byTask = new Map<string, BindingPrRole[]>();
  for (const pr of prs) {
    const roles = new Map<string, BindingPrRole['role']>();
    for (const d of pr.directives)
      if (roles.get(d.taskId) !== 'closes') roles.set(d.taskId, d.kind);
    const owner = branchTaskOf(pr, branches);
    if (owner !== null && !roles.has(owner)) roles.set(owner, 'branch');
    for (const [taskId, role] of roles) {
      const list = byTask.get(taskId) ?? [];
      list.push({ number: pr.number, branch: pr.headRefName, role, draft: pr.isDraft });
      byTask.set(taskId, list);
    }
  }
  return [...byTask]
    .filter(([, list]) => list.length > 1)
    .map(([taskId, list]) => ({ taskId, prs: list.sort((a, b) => a.number - b.number) }))
    .sort((a, b) => a.taskId.localeCompare(b.taskId));
}

/** Each worktree with its task and owner session. */
function attributeWorktrees(
  snapshot: BindingSnapshot,
  branches: ReadonlyMap<string, SnapshotBranch>,
): BindingWorktree[] {
  return snapshot.worktrees.map((wt) => {
    const bound = wt.branch !== null ? branches.get(wt.branch) : undefined;
    const taskId =
      bound?.boundTask ??
      (wt.branch !== null ? taskIdFromBranch(wt.branch) : null) ??
      taskIdFromWorktreeDir(wt.path);
    const claim = taskId !== null ? (snapshot.tasks.get(taskId)?.claimSession ?? null) : null;
    const ownerSession = bound?.boundSession ?? claim;
    return {
      path: wt.path,
      branch: wt.branch,
      projectHash: snapshot.projectHash,
      taskId,
      ownerSession,
      ownerSource: bound?.boundSession ? 'binding' : claim ? 'claim' : null,
      registered: wt.registered,
      sizeBytes: null,
    };
  });
}

/** Severity order for the report: misbound first. */
const SEVERITY_ORDER: Record<BindingFinding['severity'], number> = {
  misbound: 0,
  unbound: 1,
  info: 2,
};

/**
 * Judge a snapshot of branches, PRs, tasks and worktrees. Pure: reads nothing,
 * writes nothing. `sizeBytes` of ownerless worktrees is left null for the
 * caller to measure.
 *
 * @param snapshot - What git, `gh` and the store hold.
 * @returns The report, as a dry run.
 * @example
 * ```ts
 * const report = judgeBindings(snapshot);
 * report.findings.filter((f) => f.severity === 'misbound');
 * ```
 */
export function judgeBindings(snapshot: BindingSnapshot): BindingAuditResult {
  const branches = new Map(snapshot.branches.map((b) => [b.name, b]));
  const prs = snapshot.prs ?? [];
  const prsByBranch = new Map<string, SnapshotPr[]>();
  for (const pr of prs)
    prsByBranch.set(pr.headRefName, [...(prsByBranch.get(pr.headRefName) ?? []), pr]);
  const findings: BindingFinding[] = [
    ...snapshot.branches.flatMap((b) => judgeBranch(b, prsByBranch.get(b.name) ?? [])),
    ...prs.flatMap((pr) => judgePr(pr, branches, snapshot.tasks)),
  ];
  const worktrees = attributeWorktrees(snapshot, branches);
  for (const wt of worktrees)
    if (wt.registered && wt.taskId === null)
      findings.push({
        kind: 'unbound-worktree',
        severity: 'unbound',
        subject: wt.path,
        taskIds: [],
        message: `Worktree ${wt.path} (${wt.branch ?? 'no branch'}) belongs to no task.`,
      });
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const counts = { misbound: 0, unbound: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return {
    dryRun: true,
    findings,
    repairs: findings.flatMap((f) => (f.repair ? [f.repair] : [])),
    multiPrTasks: multiPrTasks(prs, branches),
    worktrees,
    ownerless: { count: worktrees.filter((w) => w.ownerSession === null).length, sizeBytes: 0 },
    foreignRootsExcluded: snapshot.foreignRootsExcluded,
    prsRead: snapshot.prs !== null,
    counts,
  };
}

// ---------------------------------------------------------------------------
// Reading the snapshot
// ---------------------------------------------------------------------------

/** Run git in `root`; trimmed stdout, or null on failure. */
function git(root: string, args: readonly string[]): string | null {
  try {
    return execFileSync(
      'git',
      args,
      boundedExecOptions({
        cwd: root,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
      }),
    ).trim();
  } catch {
    return null;
  }
}

/** The task each commit on `branch` but not on `base` names: its Cleo-Task trailer, else its subject's first id. */
function commitTasksOf(root: string, base: string, branch: string): string[] {
  const out = git(root, [
    'log',
    '--no-merges',
    '--max-count=200',
    '--format=%(trailers:key=Cleo-Task,valueonly,separator=%x2C)%x1f%s%x1e',
    `${base}..refs/heads/${branch}`,
  ]);
  if (!out) return [];
  return out.split('\x1e').flatMap((record) => {
    const [trailer = '', subject = ''] = record.trim().split('\x1f');
    const id = /T\d+/.exec(trailer.trim()) ?? /T\d+/.exec(subject);
    return id ? [id[0]] : [];
  });
}

/** Local branches with their bindings and commit tasks. */
async function readBranches(root: string): Promise<SnapshotBranch[]> {
  const { readBranchBindings } = await import('@cleocode/worktree/branch-binding.js');
  const { resolveOriginDefault } = await import('../git/base-ref.js');
  const base = resolveOriginDefault(root) ?? 'main';
  const defaultName = base.replace(/^origin\//, '');
  const bindings = readBranchBindings(root);
  const names = (git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']) ?? '')
    .split('\n')
    .filter((n) => n !== '' && n !== defaultName && !/^(cleo|release)\//.test(n));
  return names.map((name) => ({
    name,
    boundTask: bindings.get(name)?.task ?? null,
    boundSession: bindings.get(name)?.session ?? null,
    commitTasks: commitTasksOf(root, base, name),
  }));
}

/** Open PRs with their Closes:/Refs: lines, or null when `gh` cannot list them. */
async function readOpenPrs(root: string): Promise<SnapshotPr[] | null> {
  const { ghEnv, parseMergeDirectives } = await import('../tasks/merge-close.js');
  let out: string;
  try {
    out = execFileSync(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        '200',
        '--json',
        'number,headRefName,isDraft,body',
      ],
      boundedExecOptions({
        cwd: root,
        encoding: 'utf-8',
        env: ghEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
      }),
    );
  } catch {
    return null;
  }
  const rows: unknown = JSON.parse(out);
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((row: Record<string, unknown>) =>
    typeof row['number'] === 'number' && typeof row['headRefName'] === 'string'
      ? [
          {
            number: row['number'],
            headRefName: row['headRefName'],
            isDraft: row['isDraft'] === true,
            directives: parseMergeDirectives(String(row['body'] ?? '')).directives.map((d) => ({
              kind: d.kind,
              taskId: d.taskId,
            })),
          },
        ]
      : [],
  );
}

/** The store's type, status and claim of each id it holds. */
async function readTasks(root: string, ids: readonly string[]): Promise<Map<string, SnapshotTask>> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(root);
  const tasks = new Map<string, SnapshotTask>();
  for (const id of ids) {
    const task = await accessor.loadSingleTask(id);
    if (task)
      tasks.set(id, {
        type: task.type ?? 'task',
        status: task.status,
        claimSession: task.claim?.sessionId ?? null,
      });
  }
  return tasks;
}

/** Realpath, or the path itself when it cannot be resolved. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** This project's linked worktrees, plus directories under its worktree roots git does not list. */
async function readWorktrees(root: string, hash: string): Promise<SnapshotWorktree[]> {
  const { enumerateWorktrees, resolvePrimaryWorktreePath } = await import('../worktree/list.js');
  const primary = resolvePrimaryWorktreePath(root);
  const listed = enumerateWorktrees(root).filter(
    (e) => primary === null || real(e.path) !== real(primary),
  );
  const known = new Set(listed.map((e) => real(e.path)));
  const leftovers: SnapshotWorktree[] = [];
  for (const dir of resolveWorktreeRootsForHash(hash)) {
    let names: string[] = [];
    try {
      names = readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (!known.has(real(path))) leftovers.push({ path, branch: null, registered: false });
    }
  }
  return [
    ...listed.map((e) => ({
      path: e.path,
      branch: e.branch === 'HEAD' ? null : e.branch,
      registered: true,
    })),
    ...leftovers,
  ];
}

/** Disk use of a directory in bytes (`du -sk`), or null. */
function sizeOf(path: string): number | null {
  try {
    const out = execFileSync(
      'du',
      ['-sk', path],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 120_000,
      }),
    );
    const kb = Number.parseInt(out.trim().split(/\s+/)[0] ?? '', 10);
    return Number.isFinite(kb) ? kb * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * Read the snapshot {@link judgeBindings} judges: local branches and their
 * bindings and commits, open PRs (unless `prs` is false), the tasks they
 * name, and this project's worktrees. Worktree roots of other projects under
 * the shared bases are counted and never read.
 *
 * @param root - The project's repository root (the main checkout).
 * @param opts - `prs: false` skips `gh`.
 * @returns The snapshot.
 */
export async function readBindingSnapshot(
  root: string,
  opts: { prs?: boolean } = {},
): Promise<BindingSnapshot> {
  const projectHash = computeProjectHash(root);
  const [branches, prs, worktrees] = await Promise.all([
    readBranches(root),
    opts.prs === false ? Promise.resolve(null) : readOpenPrs(root),
    readWorktrees(root, projectHash),
  ]);
  const ids = distinct(
    [
      ...branches.flatMap((b) => [b.boundTask, taskIdFromBranch(b.name), ...b.commitTasks]),
      ...(prs ?? []).flatMap((pr) => [
        taskIdFromBranch(pr.headRefName),
        ...pr.directives.map((d) => d.taskId),
      ]),
      ...worktrees.flatMap((w) => [
        w.branch ? taskIdFromBranch(w.branch) : null,
        taskIdFromWorktreeDir(w.path),
      ]),
    ].filter((id): id is string => id !== null),
  );
  return {
    projectHash,
    branches,
    prs,
    tasks: await readTasks(root, ids),
    worktrees,
    foreignRootsExcluded: listProjectWorktreeRoots().filter((r) => r.projectHash !== projectHash)
      .length,
  };
}

/**
 * `cleo doctor bindings`: read, judge, and (only with `apply`) apply the
 * unambiguous repairs. Ownerless worktrees are measured on disk.
 *
 * @param root - The project's repository root.
 * @param opts - `apply` sets the proposed bindings; `prs: false` skips `gh`.
 * @returns The report; `dryRun` is false when repairs were applied.
 * @example
 * ```ts
 * const report = await auditBranchBindings('/repo'); // dry run
 * ```
 */
export async function auditBranchBindings(
  root: string,
  opts: { apply?: boolean; prs?: boolean } = {},
): Promise<BindingAuditResult> {
  const report = judgeBindings(await readBindingSnapshot(root, opts));
  for (const wt of report.worktrees)
    if (wt.ownerSession === null) {
      wt.sizeBytes = sizeOf(wt.path);
      report.ownerless.sizeBytes += wt.sizeBytes ?? 0;
    }
  if (!opts.apply) return report;
  const { setBranchTask } = await import('@cleocode/worktree/branch-binding.js');
  const applied = report.repairs.filter((r) => setBranchTask(root, r.branch, r.to));
  return { ...report, dryRun: false, repairs: applied };
}
