/**
 * The one evidence-tree resolver (T14058): which checkout a task's evidence
 * describes. Change-set binding ({@link resolveChangeSetRoot} in
 * change-set.ts) and typed-gate execution ({@link resolveTypedGateRoot} in
 * gate-runner.ts) both call {@link resolveEvidenceTree}, so a test-run bound
 * in one tree is never judged by typed gates run in another.
 *
 * @task T14058
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import type { ChangeSetRootSource, EvidenceRepositoryDeclaration } from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';
import { discoveryEnv, gitToplevel, resolveDeclaredEvidenceGitRoot } from '../git/work-tree.js';
import { enumerateWorktrees } from '../worktree/list.js';
import { resolveCanonicalProjectRoot, resolveEvidenceExecutionRoot } from './evidence.js';

/** A resolved evidence tree and why it was chosen. */
export interface EvidenceTree {
  /** Toplevel of the checkout the evidence describes. */
  root: string;
  /** Which tier chose it. */
  source: ChangeSetRootSource;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolvePath(path);
  }
}

/**
 * Read Git in the evidence checkout.
 * @param dir - Checkout selected for this evidence.
 * @param args - Arguments for a read-only Git command.
 * @returns Trimmed stdout, or null when the command fails.
 * @remarks Ignore inherited repository pointers so another checkout cannot supply the result.
 * @example
 * ```typescript
 * const args = ['rev-parse', 'HEAD'];
 * const head = gitOut(root, args);
 * ```
 */
export function gitOut(dir: string, args: readonly string[]): string | null {
  try {
    return execFileSync(
      'git',
      args,
      boundedExecOptions({
        cwd: dir,
        encoding: 'utf-8',
        env: discoveryEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
  } catch {
    return null;
  }
}

/**
 * Compare the paths of a verified change against a candidate merge or checkout.
 * @param dir - Repository holding the commits.
 * @param base - Fork point of the verified change.
 * @param head - Commit that passed verification.
 * @param target - Commit or ref being checked for the change.
 * @returns Paths that differ, or null for an empty change or failed comparison.
 * @remarks An empty array proves every changed path still matches, including deletions.
 * @example
 * ```typescript
 * const carried = evidenceChangeDrift(root, base, head, 'HEAD')?.length === 0;
 * ```
 */
export function evidenceChangeDrift(
  dir: string,
  base: string,
  head: string,
  target: string,
): string[] | null {
  // NUL-delimited status/path pairs keep whitespace, deletes and both sides of renames literal.
  const diff = ['diff', '--name-status', '--no-renames', '-z'];
  const changed = gitOut(dir, [...diff, base, head]);
  if (!changed) return null;
  const paths = changed.split('\0').filter((_, i) => i % 2 === 1);
  const drift = gitOut(dir, ['--literal-pathspecs', ...diff, head, target, '--', ...paths]);
  return drift === null ? null : drift.split('\0').filter((_, i) => i % 2 === 1);
}

function commonDirOf(dir: string): string | null {
  const common = gitOut(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return common ? canonical(common) : null;
}

/** Whether `top` is a linked worktree: its `.git` is a gitlink, not the common directory. */
function isLinkedWorktree(top: string, common: string | null = commonDirOf(top)): boolean {
  return common !== null && canonical(join(top, '.git')) !== common;
}

/** The task's registered `task/<id>` worktree of the repository at `top`, if any. */
function taskWorktree(top: string, taskId: string | null): EvidenceTree | null {
  if (taskId === null) return null;
  let worktrees: ReturnType<typeof enumerateWorktrees> = [];
  try {
    worktrees = enumerateWorktrees(top);
  } catch {
    return null;
  }
  const own = worktrees.find(
    (entry) =>
      (entry.branch === `task/${taskId}` || entry.branch.startsWith(`task/${taskId}-`)) &&
      existsSync(entry.path) &&
      canonical(entry.path) !== canonical(top),
  );
  if (!own) return null;
  // A clean, squash- or rebase-merged task checkout must not divert a fresh run from HEAD.
  if (own.head) {
    const base = gitOut(top, ['merge-base', own.head, 'HEAD']);
    if (
      base &&
      base !== own.head &&
      evidenceChangeDrift(top, base, own.head, 'HEAD')?.length === 0 &&
      gitOut(own.path, ['--no-optional-locks', 'status', '--porcelain']) === ''
    )
      return null;
  }
  return { root: own.path, source: 'task-worktree' };
}

/**
 * Every candidate tree, most specific first; the caller takes the first it
 * accepts.
 *
 * With an evidence declaration (`CLEO_EVIDENCE_GIT_ROOT`, `GIT_WORK_TREE` or
 * `evidence.gitRoot`), which names the repository, not which checkout of it:
 *  1. the invocation's own linked worktree of the declared repository — even
 *     when it is the declared tree itself and the task has a `task/<id>`
 *     worktree (T14058: a separate clean verification checkout);
 *  2. the declared tree, when it is itself a linked worktree (T13649);
 *  3. the task's `task/<id>` worktree of the declared repository (T13926:
 *     invoked from the main checkout or from outside it);
 *  4. the declared tree.
 *
 * Without one: the invocation's own linked worktree of this project, the
 * task's `task/<id>` worktree, then the store root or its single child
 * checkout as {@link resolveEvidenceExecutionRoot} decides.
 */
function* candidates(
  storeRoot: string,
  taskId: string | null,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Generator<EvidenceTree> {
  const here = gitToplevel(cwd);
  const declared = resolveDeclaredEvidenceGitRoot(storeRoot, env);
  if (declared !== null) {
    const top = gitToplevel(declared.path) ?? declared.path;
    const common = commonDirOf(top);
    if (common !== null) {
      if (here !== null && isLinkedWorktree(here) && commonDirOf(here) === common)
        yield { root: here, source: 'invocation-worktree' };
      if (isLinkedWorktree(top, common)) yield { root: top, source: 'declared' };
      const own = taskWorktree(top, taskId);
      if (own) yield own;
    }
    yield { root: top, source: 'declared' };
  }
  // A declaration a caller refused still leaves the invocation's own tree.
  const base =
    declared === null
      ? resolveEvidenceExecutionRoot(storeRoot, cwd)
      : here !== null && canonical(resolveCanonicalProjectRoot(here)) === canonical(storeRoot)
        ? here
        : storeRoot;
  if (canonical(base) !== canonical(storeRoot) && isLinkedWorktree(base))
    yield { root: base, source: 'invocation-worktree' };
  const own = taskWorktree(base, taskId);
  if (own) yield own;
  yield { root: base, source: 'store' };
}

/**
 * Resolve the tree a task's evidence describes: where its change set is read,
 * its test-runs are bound and its typed gates run.
 *
 * @param storeRoot - CLEO store root.
 * @param taskId - Task whose `task/<id>` worktree may be the tree; null skips that tier.
 * @param cwd - Invocation directory.
 * @param env - Where the evidence declaration is read.
 * @param accept - Narrows the candidates (typed gates take only this project's
 *   checkouts); the first accepted wins, else the store root.
 * @returns The tree and its source tag.
 * @remarks A clean task worktree yields to the main checkout when HEAD already
 * holds the task's changes after a squash or rebase. An explicit linked checkout still wins.
 * @example
 * ```typescript
 * const selected = resolveEvidenceTree(root, task.id, cwd, env, accept);
 * ```
 * @task T14058
 */
export function resolveEvidenceTree(
  storeRoot: string,
  taskId: string | null,
  cwd: string = process.cwd(), // CWD-OK: the invocation dir is the subject (gh#1220)
  env: NodeJS.ProcessEnv = process.env,
  accept: (root: string) => boolean = () => true,
): EvidenceTree {
  for (const tree of candidates(storeRoot, taskId, cwd, env)) {
    if (accept(tree.root)) return tree;
  }
  return { root: storeRoot, source: 'store' };
}

/** Whether a parsed JSON value is a well-formed repository declaration. */
function isRepositoryDeclaration(value: unknown): value is EvidenceRepositoryDeclaration {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const { name, path, purpose } = value as Record<string, unknown>;
  return (
    typeof name === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) &&
    typeof path === 'string' &&
    path.trim().length > 0 &&
    typeof purpose === 'string' &&
    purpose.trim().length > 0
  );
}

/**
 * The further evidence repositories a project declares in
 * `.cleo/project-context.json` (`evidence.repositories`, T14078).
 *
 * @param storeRoot - CLEO store root.
 * @returns The well-formed declarations, in file order.
 * @remarks A gate naming a malformed entry is refused as undeclared.
 * @example
 * ```typescript
 * const repositories = declaredEvidenceRepositories(root);
 * ```
 * @task T14078
 */
export function declaredEvidenceRepositories(storeRoot: string): EvidenceRepositoryDeclaration[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(storeRoot, '.cleo', 'project-context.json'), 'utf-8'));
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const evidence = (parsed as { evidence?: unknown }).evidence;
  if (evidence === null || typeof evidence !== 'object' || Array.isArray(evidence)) return [];
  const repositories = (evidence as { repositories?: unknown }).repositories;
  return Array.isArray(repositories) ? repositories.filter(isRepositoryDeclaration) : [];
}

/**
 * The checkout a declared evidence repository names (T14078): the root of a
 * git work tree at the declared path.
 *
 * @param storeRoot - CLEO store root; a relative path resolves against it.
 * @param name - The repository name a typed gate's `repo` field gives.
 * @returns The checkout root, or why it cannot be used.
 * @remarks A gate naming another repository must always verify in that checkout.
 * @example
 * ```typescript
 * const repository = resolveEvidenceRepository(root, 'client');
 * ```
 * @task T14078
 */
export function resolveEvidenceRepository(
  storeRoot: string,
  name: string,
): { ok: true; root: string } | { ok: false; reason: string } {
  const declared = declaredEvidenceRepositories(storeRoot).find((r) => r.name === name);
  if (!declared)
    return {
      ok: false,
      reason:
        `evidence repository "${name}" is not declared; add {"name":"${name}","path":"<checkout>","purpose":"<why>"} ` +
        'to evidence.repositories in .cleo/project-context.json',
    };
  const path = isAbsolute(declared.path) ? declared.path : resolvePath(storeRoot, declared.path);
  const top = gitToplevel(path);
  if (top === null || canonical(top) !== canonical(path))
    return {
      ok: false,
      reason: `evidence repository "${name}" path ${path} is not the root of a git checkout`,
    };
  return { ok: true, root: canonical(top) };
}
