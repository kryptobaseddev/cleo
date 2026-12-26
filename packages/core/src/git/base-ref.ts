/**
 * The base branch a checkout is measured against, and how far a revision
 * trails it (T14007, T15353).
 *
 * One home for default-branch resolution across evidence, change-set,
 * affected-packages, gate-runner, owner-authority roots (T15381), and NEXUS
 * freshness:
 *  - when an `origin` remote or remote-tracking ref exists, only `origin/HEAD`,
 *    `origin/main`, or `origin/master` resolves (never a silent local fallback);
 *  - when ZERO git remotes exist (local-only repo, T15353), resolves the local
 *    default branch (`init.defaultBranch`, else existing `main` or `master`)
 *    and reports it as local with the reason.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module git/base-ref
 * @task T14007
 * @task T15353
 */

import { boundedExecOptions, execQuerySync } from '@cleocode/paths';
import { discoveryEnv, isGitWorkTree } from './work-tree.js';

/** Safe git branch name: prevents ref traversal or option injection (T15381). */
const SAFE_BRANCH_NAME = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** Standard local/remote default branch names checked after `init.defaultBranch`. */
const STANDARD_DEFAULT_BRANCHES = ['main', 'master'] as const;

/**
 * How a repository's default branch was resolved (T15353, T15381).
 *
 * - `origin` — resolved from `refs/remotes/origin/HEAD`, `origin/main`, or `origin/master`.
 * - `local` — zero git remotes exist; resolved from `init.defaultBranch`, `main`, or `master`.
 * - `unpushed-origin` — `origin` remote is configured with zero tracking refs yet;
 *   evidence callers treat as unresolved, while owner-authority enrollment uses the
 *   target branch name to remain unconfirmed until pushed.
 * - `none` — could not resolve a default branch (not a git work tree, remotes exist
 *   without an origin default branch, or a local-only repo lacks a default branch).
 */
export type DefaultBranchResolution =
  | {
      kind: 'origin';
      /** Short ref name, e.g. `'origin/main'`. */
      ref: string;
      /** Full git ref, e.g. `'refs/remotes/origin/main'`. */
      fullRef: string;
      /** Bare branch name, e.g. `'main'`. */
      branch: string;
      /** Human-readable reason explaining why this ref was chosen. */
      reason: string;
    }
  | {
      kind: 'local';
      /** Short ref name, e.g. `'main'`. */
      ref: string;
      /** Full git ref, e.g. `'refs/heads/main'`. */
      fullRef: string;
      /** Bare branch name, e.g. `'main'`. */
      branch: string;
      /** Human-readable reason explaining why this local branch was chosen. */
      reason: string;
      /** True when the repo has no commits yet and `HEAD` points to this unborn branch. */
      unborn: boolean;
    }
  | {
      kind: 'unpushed-origin';
      /** Candidate remote ref once pushed, e.g. `'origin/main'`. */
      ref: string;
      /** Candidate full remote ref once pushed, e.g. `'refs/remotes/origin/main'`. */
      fullRef: string;
      /** Bare branch name, e.g. `'main'`. */
      branch: string;
      /** Human-readable reason explaining why no remote-tracking default branch exists yet. */
      reason: string;
    }
  | {
      kind: 'none';
      /** True when the directory is outside a git work tree. */
      notGit: boolean;
      /** True when one or more git remotes or remote-tracking refs exist. */
      hasRemotes: boolean;
      /** Human-readable reason why no default branch could be resolved. */
      reason: string;
      /** Specific ref that failed validation (e.g. `'origin/HEAD'`), when applicable. */
      invalidRef?: string;
    };

/**
 * Options for {@link resolveDefaultBranch}.
 */
export interface ResolveDefaultBranchOptions {
  /**
   * Read `init.defaultBranch` from `--global` git config only (never repo-local
   * `.git/config`), used by owner-authority checks where `.git/config` is
   * agent-editable (T15381). Defaults to `false`.
   */
  globalConfigOnly?: boolean;
  /**
   * Allow resolving an unborn local default branch (a fresh `git init` with no
   * commits yet whose symbolic `HEAD` points to a candidate default branch).
   * Defaults to `false`.
   */
  allowUnborn?: boolean;
}

/**
 * A resolved, usable default branch ref (either `origin` or `local`, never unborn).
 */
export interface ResolvedDefaultBranchRef {
  /** Short ref usable in git commands (`'origin/main'` or `'main'`). */
  ref: string;
  /** Full git ref (`'refs/remotes/origin/main'` or `'refs/heads/main'`). */
  fullRef: string;
  /** Bare branch name (`'main'`). */
  branch: string;
  /** Whether the default branch came from `origin` or a local-only repository. */
  mode: 'origin' | 'local';
  /** Human-readable reason explaining how the default branch was resolved. */
  reason: string;
}

/**
 * Run `git` in `root`; trimmed stdout, or `null` on any failure. An ambient
 * `GIT_DIR`/`GIT_WORK_TREE` (set inside a git hook) is stripped, so `root`'s
 * own repository answers, never the hook's. `--no-replace-objects` and
 * `GIT_NO_REPLACE_OBJECTS=1` prevent `git replace` from spoofing refs (T15381).
 */
function git(root: string, args: readonly string[]): string | null {
  try {
    return execQuerySync(
      'git',
      ['--no-replace-objects', ...args],
      boundedExecOptions({
        cwd: root,
        encoding: 'utf-8',
        env: { ...discoveryEnv(), GIT_NO_REPLACE_OBJECTS: '1' },
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
  } catch {
    return null;
  }
}

/**
 * Resolve the repository's default branch with explicit remote-vs-local
 * provenance (T15353, T15381):
 *
 * 1. `refs/remotes/origin/HEAD` (guarded strictly under `refs/remotes/origin/`),
 *    then `refs/remotes/origin/main` or `refs/remotes/origin/master`.
 * 2. If any remote or remote-tracking ref is configured, never fall back to a
 *    local branch: an unpushed `origin` reports `unpushed-origin`, and any other
 *    unresolvable remote layout reports `none` with `hasRemotes: true`.
 * 3. Only when ZERO remotes and ZERO remote-tracking refs exist (local-only
 *    repository), resolves `init.defaultBranch`, else an existing `main` or
 *    `master`, and reports `kind: 'local'` with the reason.
 *
 * @param root - Repository to ask.
 * @param opts - Optional config-scope and unborn-branch flags.
 * @returns Structured resolution describing origin, local, unpushed-origin, or none.
 * @example
 * ```ts
 * resolveDefaultBranch('/local-repo');
 * // { kind: 'local', ref: 'main', fullRef: 'refs/heads/main', branch: 'main', unborn: false, reason: '...' }
 * ```
 * @task T15353
 * @task T15381
 */
export function resolveDefaultBranch(
  root: string,
  opts: ResolveDefaultBranchOptions = {},
): DefaultBranchResolution {
  if (!isGitWorkTree(root)) {
    return {
      kind: 'none',
      notGit: true,
      hasRemotes: false,
      reason: 'not inside a git work tree',
    };
  }

  // T15802: probe refs/remotes/origin/HEAD, origin/main, and origin/master in
  // one for-each-ref spawn instead of three separate git calls.
  const originRefMap = new Map<string, { symref: string; objecttype: string }>();
  const originBatch = git(root, [
    'for-each-ref',
    '--format=%(refname)\t%(symref)\t%(objecttype)',
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/main',
    'refs/remotes/origin/master',
  ]);
  if (originBatch !== null) {
    for (const line of originBatch.split('\n')) {
      if (!line) continue;
      const [refname = '', symref = '', objecttype = ''] = line.split('\t');
      if (refname) originRefMap.set(refname, { symref, objecttype });
    }
  }

  // 1. refs/remotes/origin/HEAD — MUST point under refs/remotes/origin/ (never refs/heads/*).
  const batchedOriginHead = originRefMap.get('refs/remotes/origin/HEAD');
  const originHead =
    batchedOriginHead && batchedOriginHead.symref.length > 0
      ? batchedOriginHead.symref
      : batchedOriginHead
        ? null
        : git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (originHead !== null) {
    const originPrefix = 'refs/remotes/origin/';
    const shortName = originHead.startsWith(originPrefix)
      ? originHead.slice(originPrefix.length)
      : '';
    if (!shortName || !SAFE_BRANCH_NAME.test(shortName) || shortName.includes('..')) {
      return {
        kind: 'none',
        notGit: false,
        hasRemotes: true,
        invalidRef: 'origin/HEAD',
        reason: `refs/remotes/origin/HEAD points to "${originHead}", outside refs/remotes/origin/`,
      };
    }
    const targetResolves =
      batchedOriginHead?.symref === originHead && batchedOriginHead.objecttype === 'commit'
        ? true
        : git(root, ['rev-parse', '--verify', '--quiet', `${originHead}^{commit}`]) !== null;
    if (!targetResolves) {
      return {
        kind: 'none',
        notGit: false,
        hasRemotes: true,
        invalidRef: 'origin/HEAD',
        reason: `refs/remotes/origin/HEAD target "${originHead}" does not resolve`,
      };
    }
    return {
      kind: 'origin',
      ref: `origin/${shortName}`,
      fullRef: originHead,
      branch: shortName,
      reason: `resolved from refs/remotes/origin/HEAD (${originHead})`,
    };
  }

  // 2. Existing origin/main or origin/master tracking refs.
  for (const branch of STANDARD_DEFAULT_BRANCHES) {
    const fullRef = `refs/remotes/origin/${branch}`;
    const entry = originRefMap.get(fullRef);
    const resolves =
      originBatch !== null
        ? entry !== undefined &&
          (entry.objecttype === 'commit' ||
            git(root, ['rev-parse', '--verify', '--quiet', `${fullRef}^{commit}`]) !== null)
        : git(root, ['rev-parse', '--verify', '--quiet', `${fullRef}^{commit}`]) !== null;
    if (resolves) {
      return {
        kind: 'origin',
        ref: `origin/${branch}`,
        fullRef,
        branch,
        reason: `resolved from ${fullRef}`,
      };
    }
  }

  // 3. Check configured remotes and any remote-tracking refs (never fall back to local if present,
  //    and fail closed on any git error: local mode requires positive proof of zero remotes).
  const remotesOut = git(root, ['remote']);
  if (remotesOut === null) {
    return {
      kind: 'none',
      notGit: false,
      hasRemotes: true,
      reason: 'git remote failed; refusing local default-branch fallback',
    };
  }
  const remotes = remotesOut === '' ? [] : remotesOut.split('\n').filter(Boolean);
  const hasOrigin = remotes.includes('origin');

  const originRefsOut = git(root, ['for-each-ref', '--count=1', 'refs/remotes/origin']);
  if (originRefsOut === null) {
    return {
      kind: 'none',
      notGit: false,
      hasRemotes: true,
      reason: 'git for-each-ref refs/remotes/origin failed; refusing local default-branch fallback',
    };
  }
  const anyOriginRef = originRefsOut !== '';

  const remoteRefsOut = anyOriginRef
    ? originRefsOut
    : git(root, ['for-each-ref', '--count=1', 'refs/remotes']);
  if (remoteRefsOut === null) {
    return {
      kind: 'none',
      notGit: false,
      hasRemotes: true,
      reason: 'git for-each-ref refs/remotes failed; refusing local default-branch fallback',
    };
  }
  const anyRemoteRef = anyOriginRef || remoteRefsOut !== '';
  const hasAnyCommit = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== null;
  const headSym = git(root, ['symbolic-ref', '--quiet', 'HEAD']);

  if (hasOrigin) {
    if (!anyOriginRef) {
      let target: string = 'main';
      for (const branch of STANDARD_DEFAULT_BRANCHES) {
        if (git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== null) {
          target = branch;
          break;
        }
      }
      if (
        !hasAnyCommit &&
        headSym !== null &&
        STANDARD_DEFAULT_BRANCHES.some((branch) => headSym === `refs/heads/${branch}`)
      ) {
        target = headSym.slice('refs/heads/'.length);
      }
      return {
        kind: 'unpushed-origin',
        ref: `origin/${target}`,
        fullRef: `refs/remotes/origin/${target}`,
        branch: target,
        reason: 'remote origin is configured but has no remote-tracking refs yet',
      };
    }
    return {
      kind: 'none',
      notGit: false,
      hasRemotes: true,
      invalidRef: 'origin/HEAD',
      reason:
        'remote origin has tracking refs, but refs/remotes/origin/HEAD, origin/main, and origin/master cannot be resolved',
    };
  }

  if (remotes.length > 0 || anyRemoteRef) {
    return {
      kind: 'none',
      notGit: false,
      hasRemotes: true,
      invalidRef: 'origin/HEAD',
      reason:
        'git remote is configured without origin; refs/remotes/origin/HEAD cannot be resolved',
    };
  }

  // 4. Local-only repository (zero remotes and zero remote-tracking refs):
  //    init.defaultBranch first, else an existing main or master (T15353 AC1).
  const configuredDefault = git(
    root,
    opts.globalConfigOnly
      ? ['config', '--global', '--get', 'init.defaultBranch']
      : ['config', '--get', 'init.defaultBranch'],
  );
  const validConfigured =
    configuredDefault &&
    SAFE_BRANCH_NAME.test(configuredDefault) &&
    !configuredDefault.includes('..')
      ? configuredDefault
      : null;

  const candidates: Array<{ branch: string; fromConfig: boolean }> = [];
  if (validConfigured !== null) {
    candidates.push({ branch: validConfigured, fromConfig: true });
  }
  for (const branch of STANDARD_DEFAULT_BRANCHES) {
    if (!candidates.some((c) => c.branch === branch)) {
      candidates.push({ branch, fromConfig: false });
    }
  }

  for (const { branch, fromConfig } of candidates) {
    const fullRef = `refs/heads/${branch}`;
    if (git(root, ['rev-parse', '--verify', '--quiet', `${fullRef}^{commit}`]) !== null) {
      return {
        kind: 'local',
        ref: branch,
        fullRef,
        branch,
        unborn: false,
        reason: fromConfig
          ? `no git remotes configured; resolved local default branch "${branch}" from init.defaultBranch`
          : `no git remotes configured; resolved existing local default branch "${branch}"`,
      };
    }
  }

  if (opts.allowUnborn && !hasAnyCommit && headSym !== null) {
    const match = candidates.find(({ branch }) => headSym === `refs/heads/${branch}`);
    if (match) {
      return {
        kind: 'local',
        ref: match.branch,
        fullRef: headSym,
        branch: match.branch,
        unborn: true,
        reason: match.fromConfig
          ? `no git remotes configured; unborn local default branch "${match.branch}" from init.defaultBranch`
          : `no git remotes configured; unborn local default branch "${match.branch}"`,
      };
    }
  }

  return {
    kind: 'none',
    notGit: false,
    hasRemotes: false,
    reason:
      'cannot resolve default branch (no git remotes and no local init.defaultBranch, main, or master branch)',
  };
}

/**
 * Resolve the usable default branch ref for evidence and change-set checks
 * (T15353): returns `origin/<default>` when an origin tracking ref exists, or
 * the local default branch (`mode: 'local'`) ONLY when zero remotes exist.
 * Returns `null` whenever a remote is configured without a resolvable origin
 * default branch (never a silent local fallback) or when no default branch exists.
 *
 * @param root - Repository to ask.
 * @returns The resolved default branch ref with mode and reason, or `null`.
 * @task T15353
 */
export function resolveDefaultBranchRef(root: string): ResolvedDefaultBranchRef | null {
  const res = resolveDefaultBranch(root);
  if (res.kind === 'origin') {
    return {
      ref: res.ref,
      fullRef: res.fullRef,
      branch: res.branch,
      mode: 'origin',
      reason: res.reason,
    };
  }
  if (res.kind === 'local' && !res.unborn) {
    return {
      ref: res.ref,
      fullRef: res.fullRef,
      branch: res.branch,
      mode: 'local',
      reason: res.reason,
    };
  }
  return null;
}

/**
 * Whether `root` is a local-only git repository (inside a git work tree with
 * zero configured remotes and zero remote-tracking refs, T15353).
 *
 * Fails closed: returns `false` outside git, when git fails, or when any
 * remote or remote-tracking ref exists.
 *
 * @param root - Directory to inspect.
 * @returns True only for a git repository with no remotes.
 * @task T15353
 */
export function isLocalOnlyGitRepo(root: string): boolean {
  if (!isGitWorkTree(root)) return false;
  const remotes = git(root, ['remote']);
  if (remotes === null || remotes !== '') return false;
  const remoteRefs = git(root, ['for-each-ref', '--count=1', 'refs/remotes']);
  return remoteRefs === '';
}

/**
 * `origin/<default>` from `refs/remotes/origin/HEAD`, else `origin/main` or
 * `origin/master` when that remote branch exists.
 *
 * @param root - Repository to ask.
 * @returns The remote-tracking ref, or `null` when origin has no default branch here.
 * @example
 * ```ts
 * resolveOriginDefault('/repo'); // 'origin/main'
 * ```
 */
export function resolveOriginDefault(root: string): string | null {
  const resolved = resolveDefaultBranch(root);
  return resolved.kind === 'origin' ? resolved.ref : null;
}

/**
 * The ref a checkout's freshness is measured against: origin's default branch,
 * else (when no remotes exist) the local default branch (`init.defaultBranch`,
 * `main`, or `master`), else a local `main`/`master`, else `HEAD`.
 *
 * @param root - Repository to ask.
 * @returns The ref, or `null` when `root` is not a git repository with a commit.
 * @example
 * ```ts
 * resolveBaseRef('/repo'); // 'origin/main'
 * ```
 */
export function resolveBaseRef(root: string): string | null {
  const resolved = resolveDefaultBranchRef(root);
  if (resolved !== null) return resolved.ref;
  for (const local of STANDARD_DEFAULT_BRANCHES) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${local}^{commit}`]) !== null)
      return local;
  }
  return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== null ? 'HEAD' : null;
}

/**
 * The commit a ref names.
 *
 * @param root - Repository to ask.
 * @param ref - Ref or revision.
 * @returns The full sha, or `null` when it does not resolve.
 */
export function revParse(root: string, ref: string): string | null {
  return git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

/**
 * Commits reachable from `to` but not from `from` (`git rev-list --count from..to`).
 *
 * @param root - Repository to ask.
 * @param from - The older revision (e.g. an index's revision).
 * @param to - The newer revision (e.g. the base branch).
 * @returns The count, or `null` when either revision is unknown here.
 * @example
 * ```ts
 * commitsBetween('/repo', indexedSha, 'origin/main'); // 3239
 * ```
 */
export function commitsBetween(root: string, from: string, to: string): number | null {
  const out = git(root, ['rev-list', '--count', `${from}..${to}`]);
  if (out === null) return null;
  const count = Number.parseInt(out, 10);
  return Number.isFinite(count) ? count : null;
}

/**
 * Tracked files that differ between `rev` and the working tree (`git diff
 * --name-only rev`), counted without walking the tree (T14014).
 *
 * @param root - Repository to ask.
 * @param rev - The revision to compare against (e.g. an index's revision).
 * @returns The count, or `null` when `rev` is unknown here.
 * @example
 * ```ts
 * changedFilesSince('/repo', indexedSha); // 2656
 * ```
 */
export function changedFilesSince(root: string, rev: string): number | null {
  const out = git(root, ['diff', '--name-only', rev]);
  if (out === null) return null;
  return out === '' ? 0 : out.split('\n').length;
}

/**
 * The merge-base of HEAD and origin's default branch: where the branch's own
 * commits begin.
 *
 * @param root - Repository to ask.
 * @returns The merge-base commit, or `null` when there is no origin default
 *   branch or git fails.
 */
export function originDefaultMergeBase(root: string): string | null {
  const base = resolveOriginDefault(root);
  return base ? git(root, ['merge-base', base, 'HEAD']) || null : null;
}

/**
 * The merge-base of HEAD and the repository's default branch (origin's default
 * branch when remotes exist, or the local default branch in a remote-less
 * repository, T15353).
 *
 * @param root - Repository to ask.
 * @returns The merge-base commit, or `null` when no default branch resolves or git fails.
 * @task T15353
 */
export function defaultBranchMergeBase(root: string): string | null {
  const base = resolveDefaultBranchRef(root);
  return base ? git(root, ['merge-base', base.ref, 'HEAD']) || null : null;
}
