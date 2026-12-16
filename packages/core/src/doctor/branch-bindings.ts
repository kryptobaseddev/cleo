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
  BindingBranch,
  BindingFinding,
  BindingPrRole,
  BindingRepair,
  BindingTaskPrs,
  BindingTaskSource,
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
  /** How many of its own commits carry no `Cleo-Task:` trailer (git ran no commit-msg hook for them). */
  untrailered?: number;
}

/** One open PR. */
export interface SnapshotPr {
  /** PR number. */
  number: number;
  /** Head branch. */
  headRefName: string;
  /** Whether it is a draft. */
  isDraft: boolean;
  /** Whether its head is in another repository (a fork): its ref never names a local branch. */
  fromFork: boolean;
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
  /** The task the worktree registry (`.cleo/worktrees.json`) records for it, if any. */
  registryTask?: string | null;
}

/** Everything {@link judgeBindings} reads. */
export interface BindingSnapshot {
  /** This project's hash. */
  projectHash: string;
  /** Local branches (the default branch and `cleo/`, `release/` refs left out). */
  branches: SnapshotBranch[];
  /** Open PRs, or null when they could not be read. */
  prs: SnapshotPr[] | null;
  /** Whether the PR list hit its limit. */
  prsTruncated: boolean;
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

/**
 * The repair that sets `branch`'s binding from `from` to `to`. Its command
 * and undo are conditional git calls: `git config --unset --fixed-value`
 * removes the expected value only if it is still there (else the `&&` chain
 * stops), and `--add` writes when nothing is recorded, so neither clobbers a
 * binding written since. {@link applyBindingRepairs} and
 * {@link undoBindingRepair} run the same steps and verify the result.
 *
 * @param branch - Branch name.
 * @param from - The binding the repair was planned against (null: none).
 * @param to - The task it binds.
 * @param reason - Why this task.
 * @returns The repair.
 * @example
 * ```ts
 * bindingRepair('fix-login', null, 'T5', 'PR #8').undo;
 * // git config --unset --fixed-value branch.fix-login.cleoTask T5
 * ```
 */
export function bindingRepair(
  branch: string,
  from: string | null,
  to: string,
  reason: string,
): BindingRepair {
  const key = shq(`branch.${branch}.cleoTask`);
  const change = (expected: string | null, next: string | null): string =>
    [
      expected === null ? null : `git config --unset --fixed-value ${key} ${expected}`,
      next === null ? null : `git config --add ${key} ${next}`,
    ]
      .filter((step): step is string => step !== null)
      .join(' && ');
  return { branch, from, to, reason, command: change(from, to), undo: change(to, from) };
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
        repair: bindingRepair(subject, null, named, 'the branch name'),
      });
    else if (prTasks.length === 1 && prTasks[0])
      out.push({
        kind: 'bound-from-pr',
        severity: 'info',
        subject,
        taskIds: [prTasks[0]],
        message: `${subject} names no task; it is bound to ${prTasks[0]} by its PR #${prs.map((p) => p.number).join(', #')} (derived; --apply records it).`,
        repair: bindingRepair(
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
          ? { options: prTasks.map((t) => bindingRepair(subject, null, t, '').command) }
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
        bindingRepair(subject, branch.boundTask, named, '').command,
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
  const untrailered = branch.untrailered ?? 0;
  if (owner !== null && untrailered > 0)
    out.push({
      kind: 'derived-attribution',
      severity: 'info',
      subject,
      taskIds: [owner],
      message: `${untrailered} commit(s) on ${subject} carry no Cleo-Task trailer (git ran no commit-msg hook: revert --no-edit, --no-verify, cherry-pick); attributed to ${owner} from the branch binding.`,
    });
  return out;
}

/**
 * The task a PR's head branch is bound to: the local branch's binding when
 * the head is in this repository, else the task its ref name carries. A fork's
 * ref is never matched to the local branch of the same name.
 */
function branchTaskOf(
  pr: SnapshotPr,
  branches: ReadonlyMap<string, SnapshotBranch>,
): string | null {
  const local = pr.fromFork ? undefined : branches.get(pr.headRefName);
  return local?.boundTask ?? taskIdFromBranch(pr.headRefName);
}

/** Each local branch's task, derived at read time: binding, else name, else its one PR task. */
function deriveBranches(
  branches: readonly SnapshotBranch[],
  prsByBranch: ReadonlyMap<string, SnapshotPr[]>,
): BindingBranch[] {
  return branches.map((b) => {
    if (b.boundTask !== null) return { branch: b.name, taskId: b.boundTask, source: 'binding' };
    const named = taskIdFromBranch(b.name);
    if (named !== null) return { branch: b.name, taskId: named, source: 'name' };
    const prTasks = distinct(
      (prsByBranch.get(b.name) ?? []).flatMap((pr) => pr.directives.map((d) => d.taskId)),
    );
    return prTasks.length === 1 && prTasks[0]
      ? { branch: b.name, taskId: prTasks[0], source: 'pr' }
      : { branch: b.name, taskId: null, source: null };
  });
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

/** A worktree's task and where it came from: its branch, the registry, else its directory. */
function worktreeTask(
  wt: SnapshotWorktree,
  derived: ReadonlyMap<string, BindingBranch>,
): { taskId: string | null; taskSource: BindingTaskSource | null } {
  const fromBranch = wt.branch !== null ? derived.get(wt.branch) : undefined;
  if (fromBranch?.taskId) return { taskId: fromBranch.taskId, taskSource: fromBranch.source };
  const named = wt.branch !== null ? taskIdFromBranch(wt.branch) : null;
  if (named !== null) return { taskId: named, taskSource: 'name' };
  if (wt.registryTask) return { taskId: wt.registryTask, taskSource: 'registry' };
  const dir = taskIdFromWorktreeDir(wt.path);
  return dir !== null
    ? { taskId: dir, taskSource: 'directory' }
    : { taskId: null, taskSource: null };
}

/** Each worktree with its task and owner session. */
function attributeWorktrees(
  snapshot: BindingSnapshot,
  branches: ReadonlyMap<string, SnapshotBranch>,
  derived: ReadonlyMap<string, BindingBranch>,
): BindingWorktree[] {
  return snapshot.worktrees.map((wt) => {
    const bound = wt.branch !== null ? branches.get(wt.branch) : undefined;
    const { taskId, taskSource } = worktreeTask(wt, derived);
    const claim = taskId !== null ? (snapshot.tasks.get(taskId)?.claimSession ?? null) : null;
    const ownerSession = bound?.boundSession ?? claim;
    return {
      path: wt.path,
      branch: wt.branch,
      projectHash: snapshot.projectHash,
      taskId,
      taskSource,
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
  // Only same-repository PRs name a local branch; a fork's ref may share its name.
  const prsByBranch = new Map<string, SnapshotPr[]>();
  for (const pr of prs)
    if (!pr.fromFork)
      prsByBranch.set(pr.headRefName, [...(prsByBranch.get(pr.headRefName) ?? []), pr]);
  const derivedBranches = deriveBranches(snapshot.branches, prsByBranch);
  const derived = new Map(derivedBranches.map((b) => [b.branch, b]));
  const findings: BindingFinding[] = [
    ...snapshot.branches.flatMap((b) => judgeBranch(b, prsByBranch.get(b.name) ?? [])),
    ...prs.flatMap((pr) => judgePr(pr, branches, snapshot.tasks)),
  ];
  const worktrees = attributeWorktrees(snapshot, branches, derived);
  for (const wt of worktrees) {
    if (wt.registered && wt.taskId === null)
      findings.push({
        kind: 'unbound-worktree',
        severity: 'unbound',
        subject: wt.path,
        taskIds: [],
        message: `Worktree ${wt.path} (${wt.branch ?? 'detached HEAD'}) belongs to no task: no branch binding, registry entry or task directory.`,
      });
    const dirTask = taskIdFromWorktreeDir(wt.path);
    if (
      dirTask !== null &&
      wt.taskId !== null &&
      wt.taskSource !== 'directory' &&
      dirTask !== wt.taskId
    )
      findings.push({
        kind: 'worktree-mismatch',
        severity: 'misbound',
        subject: wt.path,
        taskIds: [wt.taskId, dirTask],
        message: `Worktree directory ${wt.path} names ${dirTask} but holds ${wt.branch ?? 'a detached HEAD'} of ${wt.taskId}.`,
      });
  }
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const counts = { misbound: 0, unbound: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return {
    dryRun: true,
    findings,
    repairs: findings.flatMap((f) => (f.repair ? [f.repair] : [])),
    stale: [],
    branches: derivedBranches,
    multiPrTasks: multiPrTasks(prs, branches),
    worktrees,
    ownerless: { count: worktrees.filter((w) => w.ownerSession === null).length, sizeBytes: 0 },
    foreignRootsExcluded: snapshot.foreignRootsExcluded,
    prsRead: snapshot.prs !== null,
    prsTruncated: snapshot.prsTruncated,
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

/**
 * The tasks each commit of a `git log` record names: its `Cleo-Task:` trailer
 * and its subject's first task id, both counted when they differ. The trailer
 * carries the branch binding, so a branch reused for a second task (its
 * subjects naming the new task under the old binding) still shows both.
 *
 * @param out - Records `<trailer>\x1f<subject>\x1e`.
 * @returns Task ids in log order.
 * @example
 * ```ts
 * commitTasksFromLog('T1\x1ffeat(T2): x\x1e'); // ['T1', 'T2']
 * ```
 */
export function commitTasksFromLog(out: string): string[] {
  return out.split('\x1e').flatMap((record) => {
    const [trailer = '', subject = ''] = record.trim().split('\x1f');
    const fromTrailer = /T\d+/.exec(trailer)?.[0];
    const fromSubject = /T\d+/.exec(subject)?.[0];
    return distinct([fromTrailer, fromSubject].filter((id): id is string => id !== undefined));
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
  return names.map((name) => {
    const commits = readBranchCommits(root, base, name);
    return {
      name,
      boundTask: bindings.get(name)?.task ?? null,
      boundSession: bindings.get(name)?.session ?? null,
      commitTasks: commits.tasks,
      untrailered: commits.untrailered,
    };
  });
}

/** How many open PRs one read asks `gh` for; a full page is reported as truncated. */
export const OPEN_PR_LIMIT = 1000;

/**
 * Parse `gh pr list --json number,headRefName,isDraft,body,isCrossRepository`
 * output: each PR with its Closes:/Refs: lines and whether its head is in a
 * fork, and whether the list filled `limit` (later PRs were not read).
 *
 * @param json - The gh output.
 * @param limit - The `--limit` it was read with.
 * @returns The PRs and the truncation flag; null when the output is not a list.
 * @example
 * ```ts
 * const { prs, truncated } = (await parsePrList(out, OPEN_PR_LIMIT)) ?? { prs: [], truncated: false };
 * ```
 */
export async function parsePrList(
  json: string,
  limit: number,
): Promise<{ prs: SnapshotPr[]; truncated: boolean } | null> {
  const { parseMergeDirectives } = await import('../tasks/merge-close.js');
  const rows: unknown = JSON.parse(json);
  if (!Array.isArray(rows)) return null;
  const prs = rows.flatMap((row: Record<string, unknown>) =>
    typeof row['number'] === 'number' && typeof row['headRefName'] === 'string'
      ? [
          {
            number: row['number'],
            headRefName: row['headRefName'],
            isDraft: row['isDraft'] === true,
            fromFork: row['isCrossRepository'] === true,
            directives: parseMergeDirectives(String(row['body'] ?? '')).directives.map((d) => ({
              kind: d.kind,
              taskId: d.taskId,
            })),
          },
        ]
      : [],
  );
  return { prs, truncated: rows.length >= limit };
}

/** Open PRs with their Closes:/Refs: lines, or null when `gh` cannot list them. */
async function readOpenPrs(
  root: string,
): Promise<{ prs: SnapshotPr[]; truncated: boolean } | null> {
  const { ghEnv } = await import('../tasks/merge-close.js');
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
        String(OPEN_PR_LIMIT),
        '--json',
        'number,headRefName,isDraft,body,isCrossRepository',
      ],
      boundedExecOptions({
        cwd: root,
        encoding: 'utf-8',
        env: ghEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 120_000,
        maxBuffer: 128 * 1024 * 1024,
      }),
    );
  } catch {
    return null;
  }
  return parsePrList(out, OPEN_PR_LIMIT);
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
  const { readSentinelIndex } = await import('../worktree/sentinel-index.js');
  const registry = new Map(readSentinelIndex(root).map((e) => [real(e.path), e.taskId]));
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
      if (!known.has(real(path)))
        leftovers.push({
          path,
          branch: null,
          registered: false,
          registryTask: registry.get(real(path)) ?? null,
        });
    }
  }
  return [
    ...listed.map((e) => ({
      path: e.path,
      branch: e.branch === 'HEAD' ? null : e.branch,
      registered: true,
      registryTask: registry.get(real(e.path)) ?? null,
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
  const [branches, prList, worktrees] = await Promise.all([
    readBranches(root),
    opts.prs === false ? Promise.resolve(null) : readOpenPrs(root),
    readWorktrees(root, projectHash),
  ]);
  const prs = prList?.prs ?? null;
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
        w.registryTask ?? null,
      ]),
    ].filter((id): id is string => id !== null),
  );
  return {
    projectHash,
    branches,
    prs,
    prsTruncated: prList?.truncated ?? false,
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
  const { applied, stale } = await applyBindingRepairs(root, report.repairs);
  return { ...report, dryRun: false, repairs: applied, stale };
}

/**
 * Apply repairs compare-and-set: each one is written only while the branch's
 * binding still equals the `from` it was planned against, in conditional git
 * calls under git's config lock ({@link compareAndSetBranchTask}). A binding
 * changed since the plan is left alone and the repair is returned as stale.
 *
 * @param root - Any directory of the repository.
 * @param repairs - The planned repairs.
 * @returns The repairs applied and those skipped as stale.
 * @example
 * ```ts
 * const { applied, stale } = await applyBindingRepairs('/repo', report.repairs);
 * ```
 */
export async function applyBindingRepairs(
  root: string,
  repairs: readonly BindingRepair[],
): Promise<{ applied: BindingRepair[]; stale: BindingRepair[] }> {
  const { compareAndSetBranchTask } = await import('@cleocode/worktree/branch-binding.js');
  const applied: BindingRepair[] = [];
  const stale: BindingRepair[] = [];
  for (const repair of repairs)
    (compareAndSetBranchTask(root, repair.branch, repair.from, repair.to) ? applied : stale).push(
      repair,
    );
  return { applied, stale };
}

/**
 * Undo an applied repair compare-and-set: restore its `from` only while the
 * binding is still the `to` it wrote. A binding changed since is left intact.
 *
 * @param root - Any directory of the repository.
 * @param repair - A repair {@link applyBindingRepairs} applied.
 * @returns True when the binding was `to` and is now `from` again.
 * @example
 * ```ts
 * await undoBindingRepair('/repo', applied[0]);
 * ```
 */
export async function undoBindingRepair(root: string, repair: BindingRepair): Promise<boolean> {
  const { compareAndSetBranchTask } = await import('@cleocode/worktree/branch-binding.js');
  return compareAndSetBranchTask(root, repair.branch, repair.to, repair.from);
}

/**
 * The tasks the commits on `branch` but not on `base` name, and how many carry
 * no `Cleo-Task:` trailer. Git runs no commit-msg hook for some commits
 * (`git revert --no-edit`, `--no-verify`, some cherry-picks), so those are
 * attributed at read time from the branch binding rather than counted unbound.
 *
 * @param root - Any directory of the repository.
 * @param base - The base ref.
 * @param branch - Local branch name.
 * @returns Task ids in log order ({@link commitTasksFromLog}) and the trailer-less count.
 * @example
 * ```ts
 * readBranchCommits('/repo', 'main', 'task/T42-x'); // { tasks: ['T42'], untrailered: 1 }
 * ```
 */
export function readBranchCommits(
  root: string,
  base: string,
  branch: string,
): { tasks: string[]; untrailered: number } {
  const out = git(root, [
    'log',
    '--no-merges',
    '--max-count=200',
    '--format=%(trailers:key=Cleo-Task,valueonly,separator=%x2C)%x1f%s%x1e',
    `${base}..refs/heads/${branch}`,
  ]);
  if (!out) return { tasks: [], untrailered: 0 };
  const records = out.split('\x1e').filter((record) => record.trim() !== '');
  return {
    tasks: commitTasksFromLog(out),
    untrailered: records.filter((record) => (record.trim().split('\x1f')[0] ?? '') === '').length,
  };
}
