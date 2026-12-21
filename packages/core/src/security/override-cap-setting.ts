/**
 * The per-project owner override cap setting (T13787, owner decision
 * 2026-10-16): `evidence.overrideCapPerSession` replaces the fixed cap of 10
 * per session, and ONLY the owner may change it.
 *
 * ## Threat model (updated T15381)
 *
 * The **owner-auth password** (which derives the enrolled Ed25519 key via
 * scrypt) is the **only owner secret**. TTY presence (`isTtyPresent`) and the
 * `CLEO_AGENT_ROLE` fence are same-OS-user guardrails against accidental agent
 * use, **not** authority: an agent running in a pty (such as Orca's) passes
 * `isTtyPresent()`, and a shell without `CLEO_AGENT_ROLE` passes the role
 * fence.
 *
 * An agent running as the same OS user also has filesystem access to both
 * `.cleo/owner-settings.json` and `<cleoHome>/owner-enrollments.json`. To stop
 * an agent from re-keying the owner by deleting both local anchors:
 *  - Every owner-authority check (`judgeOwnerState`, `verifyOwnerAuthorityKey`,
 *    overrides, approvals, release authorizations, `goals.owner.*`, delegation)
 *    refuses any key that differs from the pubkey in tracked
 *    `.cleo/owner-settings.json` on the default branch.
 *  - A password-free reset (`resetFrom` unconfirmed) never produces a key that
 *    owner-authority checks accept until tracked `.cleo/owner-settings.json` on
 *    the default branch matches and the owner runs `cleo config owner-enroll --confirm`.
 *  - Both `cleo doctor` and `cleo briefing` report any owner key change or
 *    unconfirmed reset as FAIL until confirmed.
 *
 * ## Enrollment (explicit, owner-only, anchored in git default branch + global store)
 *
 * `cleo config owner-enroll` (never a side effect of a set) derives an Ed25519
 * key from the owner-auth password (scrypt over a fresh per-project salt) and
 * records its public key in two places a single file edit cannot reset:
 *  - `.cleo/owner-settings.json`, which is tracked in git like
 *    `.cleo/project.json` (ADR-094), so the default branch pins the owner key
 *    and a delete or forge shows in `git status` and PR diffs;
 *  - the global store (`<cleoHome>/owner-enrollments.json`), keyed by project
 *    id, with when, which session and which terminal enrolled it.
 * Re-enrolling over an existing record needs `--reset`, which is audited.
 * `cleo doctor` and `cleo briefing` report any mismatch or unconfirmed key change.
 *
 * ## Reading
 *
 * The cap is the sealed value only when the project file, the global record,
 * and (when tracked) `.cleo/owner-settings.json` on the default branch agree
 * on the key, the enrollment is confirmed, and the seal verifies. Any mismatch,
 * unconfirmed reset, or bad seal falls back to {@link DEFAULT_OVERRIDE_CAP_PER_SESSION},
 * with a warning and an audit line in `.cleo/audit/force-bypass.jsonl`. Every
 * set and every refused attempt is audited there with the old and new value.
 * Who may use `CLEO_OWNER_OVERRIDE=1` at all is decided by
 * `owner-override-authority.ts` (T13790, T15381).
 *
 * @task T13787
 * @task T15381
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { BRANCH_LOCK_ERROR_CODES } from '@cleocode/contracts/branch-lock.js';
import { boundedExecOptions, readPortableProjectId } from '@cleocode/paths';
import { getCleoHome } from '../paths.js';
import { atomicWriteJson } from '../store/atomic.js';
import {
  DEFAULT_OVERRIDE_CAP_PER_SESSION,
  MAX_OVERRIDE_CAP_PER_SESSION,
  OVERRIDE_CAP_OWNER_COMMAND,
  OVERRIDE_CAP_SETTING,
} from './override-cap.js';
import {
  appendOwnerOverrideAudit,
  isTtyPresent,
  OWNER_SCRYPT_PARAMS,
  OWNER_SESSION_MARK,
  validateOwnerOverride,
  verifyOwnerAuthPassword,
} from './owner-override-auth.js';

/** The explicit owner enrollment command, named in every refusal. */
export const OWNER_ENROLL_COMMAND = 'cleo config owner-enroll';

/** How the owner runs {@link OVERRIDE_CAP_OWNER_COMMAND}. */
const OWNER_HOW =
  'run it yourself in an interactive terminal, in a session started with `cleo session start --scope global --name owner --owner-auth`';

/** One sealed setting. */
interface SealedSetting {
  value: number;
  setAt: string;
  /** Ed25519 signature (hex) over {@link sealPayload}. */
  sig: string;
}

/** Who enrolled, as far as the machine can tell (for `cleo doctor`). */
export interface EnrollmentProvenance {
  enrolledAt: string;
  sessionId: string | null;
  /** Controlling terminal of the enrolling process (`ps -o tty`), or null. */
  tty: string | null;
  /** Command of the enrolling process's parent (e.g. `zsh`, or `script`). */
  parent: string | null;
}

/**
 * Key-rotation attestation signed by the immediately previous confirmed owner
 * key and bound to project, previous key, new key, and previous commit (T15381).
 */
export interface OwnerKeyRotation {
  /** Hex public key of the immediately previous confirmed owner key. */
  previousOwnerPubkey: string;
  /** Default-branch commit SHA holding `previousOwnerPubkey` (prevents replay). */
  previousCommit: string;
  /** Ed25519 signature (hex) by `previousOwnerPubkey` over `rotationPayload`. */
  previousKeySig: string;
}

/** `.cleo/owner-settings.json` (git-tracked). */
export interface OwnerSettingsFile extends EnrollmentProvenance {
  schemaVersion: 1;
  /** Enrolled owner public key (hex), derived from the owner-auth password. */
  ownerPubkey: string;
  /** Per-project scrypt salt (hex). */
  salt: string;
  settings: Record<string, SealedSetting>;
  /** Present on a password-proven `--reset`: signed by the previous owner key (T15381). */
  rotation?: OwnerKeyRotation;
}

/** One project's record in `<cleoHome>/owner-enrollments.json`. */
export interface GlobalEnrollment extends EnrollmentProvenance {
  ownerPubkey: string;
  fingerprint: string;
  projectRoot: string;
  /**
   * The key's scrypt salt (review-2253 round 3), so a reset can prove the old
   * owner password while this record is intact, even with the project file gone.
   */
  salt?: string;
  /**
   * Set when an enrollment replaced another without proof of the old owner:
   * `tampered` (the project file was there but unanchored) or
   * `fresh-after-removal` (`--reset` with both anchors gone). `cleo doctor`
   * FAILs until the owner confirms (`owner-enroll --confirm`).
   */
  resetFrom?: 'tampered' | 'fresh-after-removal' | 'history-unavailable';
  /** The `resetFrom` state last audited as unconfirmed, so a read audits it once. */
  unconfirmedAudited?: string;
  /** When the owner confirmed an unproven reset or unsigned default-branch rotation. */
  confirmedAt?: string;
  /** Default-branch `(commit, pubkey)` checkpoints explicitly confirmed by `confirmOwnerEnrollment` (T15381). */
  confirmedRotations?: Array<{ commit: string; pubkey: string }>;
}

/** What the override cap resolves to for a project. */
export interface OverrideCapResolution {
  /** The cap in force. */
  cap: number;
  /** Where it came from. */
  source: 'default' | 'owner-setting';
  /** Set when stored owner state was ignored (missing, unanchored, mismatched or unsealed). */
  warning?: string;
}

/** Outcome of an owner set. */
export type OverrideCapSetResult =
  | {
      ok: true;
      /** The cap now in force. */
      value: number;
      /** The cap before the set. */
      previous: number;
      /** True when the requested value exceeded {@link MAX_OVERRIDE_CAP_PER_SESSION}. */
      clamped: boolean;
    }
  | { ok: false; code: string; message: string };

/** Outcome of an owner enrollment. */
export type OwnerEnrollResult =
  | {
      ok: true;
      fingerprint: string;
      reset: boolean;
      /** True while the enrollment is not yet confirmed on the default branch or after an unproven reset (T15381). */
      unconfirmed?: boolean;
      /** Human-readable status when `unconfirmed` is true (T15381). */
      notice?: string;
    }
  | { ok: false; code: string; message: string };

/** The owner caller: the password typed now and the bound session. */
export interface OwnerCaller {
  password: string;
  session: { id: string; name: string | null; token: string | null } | null;
}

/** The enrollment state `cleo doctor` and `cleo briefing` report. */
export interface OwnerEnrollmentStatus {
  status: 'none' | 'enrolled' | 'unconfirmed' | 'tampered';
  message: string;
  fingerprint?: string;
  enrolledAt?: string;
  sessionId?: string | null;
  tty?: string | null;
  parent?: string | null;
  /** Default-branch tracked `.cleo/owner-settings.json` anchor when it differs or is missing locally (T15381). */
  defaultBranch?: { ref: string; fingerprint: string };
  cap: number;
  /**
   * Why the owner should look (review-2253 round 2): a recent enrollment, a
   * pty-wrapper parent, or a project file git ignores or has not committed.
   */
  warnings: string[];
}

/** A commit node in the full history DAG of `.cleo/owner-settings.json` (T15381). */
export interface DefaultBranchHistoryNode {
  /** Commit SHA touching `.cleo/owner-settings.json`. */
  sha: string;
  /** Simplified parent SHAs within the `.cleo/owner-settings.json` history DAG. */
  parents: string[];
}

/** What tracked `.cleo/owner-settings.json` on the default branch says (T15381). */
export type DefaultBranchOwnerAnchor =
  | { state: 'not-git' }
  | {
      state: 'none';
      ref: string;
      detached: boolean;
      linkedWorktree: boolean;
      /** True when `origin` remote is configured but has no pushed tracking refs yet. */
      unpushedOrigin?: boolean;
    }
  | {
      state: 'present';
      ref: string;
      /** Resolved commit SHA of the default-branch ref itself (cache key, T15381). */
      refSha: string;
      /** Latest commit SHA on `ref` that touched `.cleo/owner-settings.json`. */
      commitSha: string;
      /** Full topological (oldest-first) history DAG of commits on `ref` touching `.cleo/owner-settings.json`. */
      historyNodes: DefaultBranchHistoryNode[];
      ownerPubkey: string;
      fingerprint: string;
      salt: string;
      enrolledAt: string;
      rotation?: OwnerKeyRotation;
      detached: boolean;
      linkedWorktree: boolean;
    }
  | { state: 'deleted'; ref: string; why: string; detached: boolean; linkedWorktree: boolean }
  | { state: 'invalid'; ref: string; why: string };

/**
 * Outcome of verifying a project's owner enrollment (and optional presented key)
 * against the default-branch anchor and confirmation state (T15381).
 */
export type OwnerAuthorityKeyCheck =
  | {
      ok: true;
      ownerPubkey: string;
      fingerprint: string;
      /** Default-branch ref pinning `.cleo/owner-settings.json`, or null when untracked there. */
      defaultBranchRef: string | null;
    }
  | {
      ok: false;
      code:
        | 'E_OWNER_NOT_ENROLLED'
        | 'E_OWNER_SETTINGS_TAMPERED'
        | 'E_OWNER_ENROLLMENT_UNCONFIRMED'
        | 'E_OWNER_KEY_MISMATCH';
      message: string;
    };

/** An enrollment younger than this is reported as a doctor WARN. */
const RECENT_ENROLLMENT_MS = 7 * 24 * 60 * 60 * 1000;

/** Parent commands that wrap a fake terminal around a process. */
const PTY_WRAPPERS = /(^|\/)(script|expect|unbuffer)$/;

/**
 * Run a read-only git command for owner-authority inspection with replace
 * objects disabled (`--no-replace-objects` + `GIT_NO_REPLACE_OBJECTS=1`) so
 * `git replace` cannot swap blobs or commits behind a ref (T15381).
 */
function gitRead(projectRoot: string, args: string[]): string | null {
  try {
    return execFileSync(
      'git',
      ['--no-replace-objects', ...args],
      boundedExecOptions({
        cwd: projectRoot,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
      }),
    );
  } catch {
    return null;
  }
}

/**
 * Read multiple git blobs in a single `git --no-replace-objects cat-file --batch`
 * subprocess (T15381). Maps each query spec to its UTF-8 blob contents, or `null`
 * if missing or non-blob. Returns `null` if git fails or produces malformed output.
 */
function gitCatFileBatch(
  projectRoot: string,
  queries: string[],
): Map<string, string | null> | null {
  if (queries.length === 0) return new Map();
  let buf: Buffer;
  try {
    const opts = boundedExecOptions({
      cwd: projectRoot,
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
    });
    buf = execFileSync('git', ['--no-replace-objects', 'cat-file', '--batch'], {
      ...opts,
      input: `${queries.join('\n')}\n`,
    }) as Buffer;
  } catch {
    return null;
  }
  const results = new Map<string, string | null>();
  let offset = 0;
  for (const query of queries) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) return null;
    const header = buf.subarray(offset, nl).toString('utf-8');
    offset = nl + 1;
    if (header.endsWith(' missing')) {
      results.set(query, null);
      continue;
    }
    const parts = header.split(' ');
    if (parts.length < 3) return null;
    const type = parts[1];
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0 || offset + size > buf.length) return null;
    const content = type === 'blob' ? buf.subarray(offset, offset + size).toString('utf-8') : null;
    results.set(query, content);
    offset += size;
    if (offset < buf.length && buf[offset] === 0x0a) offset += 1;
  }
  return results;
}

const MAX_OWNER_HISTORY_CACHE = 256;

interface CachedDefaultBranchPresent {
  commitSha: string;
  historyNodes: DefaultBranchHistoryNode[];
  ownerPubkey: string;
  fingerprint: string;
  salt: string;
  enrolledAt: string;
  rotation?: OwnerKeyRotation;
}

type HistoryVerificationOutcome =
  | { ok: true }
  | { ok: false; kind: 'tampered' | 'unconfirmed'; why: string };

const defaultBranchAnchorCache = new Map<string, CachedDefaultBranchPresent>();
const historyVerificationCache = new Map<string, HistoryVerificationOutcome>();

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_OWNER_HISTORY_CACHE) cache.clear();
  cache.set(key, value);
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Git's view of the project file, as `cleo doctor project-identity` checks identity files. */
function trackingWarnings(projectRoot: string): string[] {
  const rel = '.cleo/owner-settings.json';
  const git = (args: string[]): { ok: boolean; out: string } => {
    const out = gitRead(projectRoot, args);
    return out === null ? { ok: false, out: '' } : { ok: true, out };
  };
  if (!git(['rev-parse', '--is-inside-work-tree']).ok) return [];
  if (git(['check-ignore', '-q', '--', rel]).ok)
    return [
      `${rel} is git-ignored, so a delete or forge would not show in git; add \`!owner-settings.json\` to .cleo/.gitignore (cleo upgrade) and commit it`,
    ];
  if (!git(['ls-files', '--error-unmatch', '--', rel]).ok)
    return [
      `${rel} is not tracked in git; commit it so a delete or forge shows in git status and PR diffs`,
    ];
  if (git(['status', '--porcelain', '--', rel]).out.trim() !== '')
    return [
      `${rel} has uncommitted changes; review and commit them (or restore it from git if you did not make them)`,
    ];
  return [];
}

/**
 * What git history says about an earlier enrollment (T13829, review-2253):
 * `present` when `.cleo/owner-settings.json` appears on any ref or in the
 * reflog (a commit that deleted it, or a deleted ref, cannot hide it);
 * `unavailable` when history cannot prove absence (a shallow clone, or git
 * erroring inside a work tree); `none` only when it is provably absent or the
 * project is not a git work tree at all.
 */
function settingsHistory(projectRoot: string): 'none' | 'present' | 'unavailable' {
  if (gitRead(projectRoot, ['rev-parse', '--is-inside-work-tree'])?.trim() !== 'true')
    return 'none';
  const shallow = gitRead(projectRoot, ['rev-parse', '--is-shallow-repository'])?.trim();
  if (shallow !== 'false') return 'unavailable';
  const log = gitRead(projectRoot, [
    'log',
    '--all',
    '--reflog',
    '--format=%H',
    '-n',
    '1',
    '--',
    '.cleo/owner-settings.json',
  ]);
  if (log === null) return 'unavailable';
  return log.trim() === '' ? 'none' : 'present';
}

const SAFE_BRANCH_NAME = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

function parseRotation(raw: unknown): OwnerKeyRotation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<OwnerKeyRotation>;
  if (
    typeof r.previousOwnerPubkey === 'string' &&
    r.previousOwnerPubkey.length > 0 &&
    typeof r.previousCommit === 'string' &&
    r.previousCommit.length > 0 &&
    typeof r.previousKeySig === 'string' &&
    r.previousKeySig.length > 0
  ) {
    return {
      previousOwnerPubkey: r.previousOwnerPubkey,
      previousCommit: r.previousCommit,
      previousKeySig: r.previousKeySig,
    };
  }
  return undefined;
}

/**
 * Resolve the repository's default branch ref without ever consulting
 * agent-editable `.cleo/config.json` or the current worktree `HEAD` (T15381):
 * - When `origin` remote exists: `refs/remotes/origin/HEAD` (guarded strictly
 *   under `refs/remotes/origin/`), then `refs/remotes/origin/main` or
 *   `refs/remotes/origin/master`. If `origin` has zero remote-tracking refs
 *   (unpushed remote), reports `unpushedOrigin: true` so the owner can enroll
 *   and push without false doctor failures on unenrolled repos; if `origin`
 *   has tracking refs yet none of those resolve, fails closed (`invalid`).
 * - When NO remotes exist (local-only repo, aligned with T15353): existing
 *   `refs/heads/main`, `refs/heads/master`, or global `init.defaultBranch`.
 *
 * Also reports whether the current worktree is detached or a linked (non-main)
 * worktree so callers fail closed there.
 */
function resolveDefaultBranchRef(projectRoot: string):
  | { state: 'not-git' }
  | {
      state: 'ok';
      fullRef: string;
      displayRef: string;
      unborn: boolean;
      unpushedOrigin?: boolean;
      detached: boolean;
      linkedWorktree: boolean;
    }
  | { state: 'invalid'; ref: string; why: string } {
  if (gitRead(projectRoot, ['rev-parse', '--is-inside-work-tree'])?.trim() !== 'true') {
    return { state: 'not-git' };
  }
  const headSym = gitRead(projectRoot, ['symbolic-ref', '-q', 'HEAD'])?.trim() ?? null;
  const detached = headSym === null;
  const gitDir = gitRead(projectRoot, ['rev-parse', '--path-format=absolute', '--git-dir'])?.trim();
  const commonDir = gitRead(projectRoot, [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ])?.trim();
  const linkedWorktree = Boolean(
    gitDir && commonDir && safeRealpath(gitDir) !== safeRealpath(commonDir),
  );

  // 1. refs/remotes/origin/HEAD — MUST point under refs/remotes/origin/ (never refs/heads/*).
  const originHead =
    gitRead(projectRoot, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'])?.trim() ?? null;
  if (originHead !== null) {
    const originPrefix = 'refs/remotes/origin/';
    const shortName = originHead.startsWith(originPrefix)
      ? originHead.slice(originPrefix.length)
      : '';
    if (!shortName || !SAFE_BRANCH_NAME.test(shortName) || shortName.includes('..')) {
      return {
        state: 'invalid',
        ref: 'origin/HEAD',
        why: `refs/remotes/origin/HEAD points to "${originHead}", outside refs/remotes/origin/`,
      };
    }
    if (gitRead(projectRoot, ['rev-parse', '--verify', '--quiet', originHead]) === null) {
      return {
        state: 'invalid',
        ref: 'origin/HEAD',
        why: `refs/remotes/origin/HEAD target "${originHead}" does not resolve`,
      };
    }
    return {
      state: 'ok',
      fullRef: originHead,
      displayRef: originHead.slice('refs/remotes/'.length),
      unborn: false,
      detached,
      linkedWorktree,
    };
  }

  const standardBranches = ['main', 'master'];
  const hasOrigin = gitRead(projectRoot, ['remote', 'get-url', 'origin']) !== null;
  const hasAnyCommit = gitRead(projectRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== null;

  // 2. Repo with `origin` remote: check ONLY origin/main or origin/master (never editable config).
  if (hasOrigin) {
    for (const branch of standardBranches) {
      const fullRef = `refs/remotes/origin/${branch}`;
      if (gitRead(projectRoot, ['rev-parse', '--verify', '--quiet', fullRef]) !== null) {
        return {
          state: 'ok',
          fullRef,
          displayRef: `origin/${branch}`,
          unborn: false,
          detached,
          linkedWorktree,
        };
      }
    }
    const anyOriginRef =
      (gitRead(projectRoot, ['for-each-ref', '--count=1', 'refs/remotes/origin'])?.trim() ?? '') !==
      '';
    if (!anyOriginRef) {
      // Unpushed origin remote (zero refs/remotes/origin/* exist yet): let the
      // owner enroll locally and stay unconfirmed until pushed to origin/<branch>.
      let target = 'main';
      for (const branch of standardBranches) {
        if (gitRead(projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
          target = branch;
          break;
        }
      }
      if (
        !hasAnyCommit &&
        headSym !== null &&
        standardBranches.some((branch) => headSym === `refs/heads/${branch}`)
      ) {
        target = headSym.slice('refs/heads/'.length);
      }
      return {
        state: 'ok',
        fullRef: `refs/remotes/origin/${target}`,
        displayRef: `origin/${target}`,
        unborn: true,
        unpushedOrigin: true,
        detached,
        linkedWorktree,
      };
    }
    return {
      state: 'invalid',
      ref: 'origin/HEAD',
      why: 'remote origin has tracking refs, but refs/remotes/origin/HEAD, origin/main, and origin/master cannot be resolved',
    };
  }

  // 3. Repos with another remote (not origin): fail closed per T15353 AC3.
  const anyRemote = (gitRead(projectRoot, ['remote'])?.trim() ?? '') !== '';
  if (anyRemote) {
    return {
      state: 'invalid',
      ref: 'origin/HEAD',
      why: 'git remote is configured without origin; refs/remotes/origin/HEAD cannot be resolved',
    };
  }

  // 4. Local-only repo (zero remotes, aligned with T15353): main, master, or global init.defaultBranch.
  const globalDefault = gitRead(projectRoot, [
    'config',
    '--global',
    '--get',
    'init.defaultBranch',
  ])?.trim();
  const localCandidates =
    globalDefault &&
    SAFE_BRANCH_NAME.test(globalDefault) &&
    !globalDefault.includes('..') &&
    !standardBranches.includes(globalDefault)
      ? [...standardBranches, globalDefault]
      : standardBranches;

  for (const branch of localCandidates) {
    const fullRef = `refs/heads/${branch}`;
    if (gitRead(projectRoot, ['rev-parse', '--verify', '--quiet', fullRef]) !== null) {
      return {
        state: 'ok',
        fullRef,
        displayRef: branch,
        unborn: false,
        detached,
        linkedWorktree,
      };
    }
  }

  if (
    !hasAnyCommit &&
    headSym !== null &&
    localCandidates.some((branch) => headSym === `refs/heads/${branch}`)
  ) {
    const branch = headSym.slice('refs/heads/'.length);
    return {
      state: 'ok',
      fullRef: headSym,
      displayRef: branch,
      unborn: true,
      detached: false,
      linkedWorktree,
    };
  }

  return {
    state: 'invalid',
    ref: 'default-branch',
    why: 'cannot resolve default branch (no refs/remotes/origin/HEAD and no local main/master branch)',
  };
}

/**
 * Read the enrolled owner pubkey and full history DAG from tracked
 * `.cleo/owner-settings.json` on the repository's default branch, with
 * `--no-replace-objects` enforced on every git read and ref-SHA caching so
 * repeated checks are O(1) until the default branch advances (T15381).
 *
 * @param projectRoot - Project root.
 * @returns The default-branch owner key anchor state.
 * @task T15381
 */
export function readDefaultBranchOwnerSettings(projectRoot: string): DefaultBranchOwnerAnchor {
  const resolved = resolveDefaultBranchRef(projectRoot);
  if (resolved.state === 'not-git') return { state: 'not-git' };
  if (resolved.state === 'invalid')
    return { state: 'invalid', ref: resolved.ref, why: resolved.why };
  if (resolved.unborn) {
    if (settingsHistory(projectRoot) === 'present') {
      return {
        state: 'deleted',
        ref: resolved.displayRef,
        why: `.cleo/owner-settings.json is absent from ${resolved.displayRef}, but git history records a prior owner enrollment`,
        detached: resolved.detached,
        linkedWorktree: resolved.linkedWorktree,
      };
    }
    return {
      state: 'none',
      ref: resolved.displayRef,
      detached: resolved.detached,
      linkedWorktree: resolved.linkedWorktree,
      ...(resolved.unpushedOrigin ? { unpushedOrigin: true } : {}),
    };
  }
  const refSha = gitRead(projectRoot, [
    'rev-parse',
    '--verify',
    '--quiet',
    resolved.fullRef,
  ])?.trim();
  if (!refSha)
    return {
      state: 'invalid',
      ref: resolved.displayRef,
      why: `git could not resolve commit SHA for ${resolved.displayRef}`,
    };
  const cacheKey = `${safeRealpath(projectRoot)}\0${resolved.fullRef}\0${refSha}`;
  const cached = defaultBranchAnchorCache.get(cacheKey);
  if (cached) {
    return {
      state: 'present',
      ref: resolved.displayRef,
      refSha,
      ...cached,
      detached: resolved.detached,
      linkedWorktree: resolved.linkedWorktree,
    };
  }
  const listed = gitRead(projectRoot, [
    'ls-tree',
    '-r',
    '--name-only',
    refSha,
    '--',
    '.cleo/owner-settings.json',
  ]);
  if (listed === null)
    return {
      state: 'invalid',
      ref: resolved.displayRef,
      why: `git could not inspect .cleo/owner-settings.json on ${resolved.displayRef}`,
    };
  if (listed.trim() === '') {
    const history = settingsHistory(projectRoot);
    if (history === 'present') {
      return {
        state: 'deleted',
        ref: resolved.displayRef,
        why: `.cleo/owner-settings.json is absent from ${resolved.displayRef}, but git history records a prior owner enrollment (deleted on default branch?)`,
        detached: resolved.detached,
        linkedWorktree: resolved.linkedWorktree,
      };
    }
    return {
      state: 'none',
      ref: resolved.displayRef,
      detached: resolved.detached,
      linkedWorktree: resolved.linkedWorktree,
    };
  }
  const raw = gitRead(projectRoot, ['show', `${refSha}:.cleo/owner-settings.json`]);
  if (raw === null)
    return {
      state: 'invalid',
      ref: resolved.displayRef,
      why: `git could not read .cleo/owner-settings.json on ${resolved.displayRef}`,
    };
  try {
    const parsed = JSON.parse(raw) as Partial<OwnerSettingsFile>;
    if (
      typeof parsed.ownerPubkey !== 'string' ||
      parsed.ownerPubkey.length === 0 ||
      typeof parsed.salt !== 'string'
    )
      return {
        state: 'invalid',
        ref: resolved.displayRef,
        why: 'it has no enrolled owner key',
      };
    // Walk FULL history (with --full-history --simplify-merges --parents, NEVER
    // --first-parent) so a foxtrot merge (`git merge -s ours main`) cannot hide
    // an earlier owner key on a non-first parent while unrelated merges do not
    // move commitSha or inflate the walk (T15381 round-3 & round-4 reviews).
    const commitsRaw = gitRead(projectRoot, [
      'log',
      '--full-history',
      '--simplify-merges',
      '--parents',
      '--topo-order',
      '--reverse',
      '--format=%H %P',
      refSha,
      '--',
      '.cleo/owner-settings.json',
    ]);
    if (commitsRaw === null)
      return {
        state: 'invalid',
        ref: resolved.displayRef,
        why: `git could not read .cleo/owner-settings.json history on ${resolved.displayRef}`,
      };
    const historyNodes: DefaultBranchHistoryNode[] = commitsRaw
      .trim()
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [sha, ...parents] = line.split(/\s+/);
        return { sha: sha ?? '', parents: parents.filter(Boolean) };
      })
      .filter((n) => n.sha.length > 0);
    const effectiveNodes = historyNodes.length > 0 ? historyNodes : [{ sha: refSha, parents: [] }];
    const commitSha = effectiveNodes[effectiveNodes.length - 1]?.sha ?? refSha;
    const rotation = parseRotation(parsed.rotation);
    const entry: CachedDefaultBranchPresent = {
      commitSha,
      historyNodes: effectiveNodes,
      ownerPubkey: parsed.ownerPubkey,
      fingerprint: fingerprintOf(parsed.ownerPubkey),
      salt: parsed.salt,
      enrolledAt: parsed.enrolledAt ?? '',
      ...(rotation ? { rotation } : {}),
    };
    setBoundedCache(defaultBranchAnchorCache, cacheKey, entry);
    return {
      state: 'present',
      ref: resolved.displayRef,
      refSha,
      ...entry,
      detached: resolved.detached,
      linkedWorktree: resolved.linkedWorktree,
    };
  } catch (err) {
    return {
      state: 'invalid',
      ref: resolved.displayRef,
      why: err instanceof Error ? err.message : String(err),
    };
  }
}

function settingsPath(projectRoot: string): string {
  return join(projectRoot, '.cleo', 'owner-settings.json');
}

function globalPath(): string {
  return join(getCleoHome(), 'owner-enrollments.json');
}

/**
 * The global record key: the portable project id, else the real path.
 *
 * @param projectRoot - Project root.
 * @returns The key global owner records are filed under.
 * @task T13787
 */
export function projectKey(projectRoot: string): string {
  const id = readPortableProjectId(projectRoot);
  if (id.status === 'valid') return id.projectId;
  try {
    return `path:${realpathSync(projectRoot)}`;
  } catch {
    return `path:${projectRoot}`;
  }
}

function fingerprintOf(pubkey: string): string {
  return createHash('sha256').update(pubkey).digest('hex').slice(0, 16);
}

/** The project file: absent, readable, or unreadable (garbage, no key). */
function readSettings(
  projectRoot: string,
):
  | { state: 'absent' }
  | { state: 'read'; file: OwnerSettingsFile }
  | { state: 'bad'; why: string } {
  if (!existsSync(settingsPath(projectRoot))) return { state: 'absent' };
  try {
    const parsed = JSON.parse(
      readFileSync(settingsPath(projectRoot), 'utf-8'),
    ) as Partial<OwnerSettingsFile>;
    if (typeof parsed.ownerPubkey !== 'string' || typeof parsed.salt !== 'string')
      return { state: 'bad', why: 'it has no enrolled owner key' };
    const rotation = parseRotation(parsed.rotation);
    return {
      state: 'read',
      file: {
        schemaVersion: 1,
        ownerPubkey: parsed.ownerPubkey,
        salt: parsed.salt,
        settings: parsed.settings ?? {},
        enrolledAt: parsed.enrolledAt ?? '',
        sessionId: parsed.sessionId ?? null,
        tty: parsed.tty ?? null,
        parent: parsed.parent ?? null,
        ...(rotation ? { rotation } : {}),
      },
    };
  } catch (err) {
    return { state: 'bad', why: err instanceof Error ? err.message : String(err) };
  }
}

function readGlobalAll(): Record<string, GlobalEnrollment> {
  try {
    const parsed = JSON.parse(readFileSync(globalPath(), 'utf-8')) as {
      projects?: Record<string, GlobalEnrollment>;
    };
    return parsed.projects ?? {};
  } catch {
    return {};
  }
}

function readGlobal(projectRoot: string): GlobalEnrollment | null {
  return readGlobalAll()[projectKey(projectRoot)] ?? null;
}

/** The exact bytes a seal signs. */
function sealPayload(
  key: string,
  value: number,
  setAt: string,
  salt: string,
  ownerPubkey: string,
): string {
  return JSON.stringify({ key, value, setAt, salt, ownerPubkey });
}

/**
 * The exact bytes a key-rotation signature from the immediately previous
 * confirmed owner key covers, bound to projectKey, previous key, new key,
 * previous commit SHA, salt, and enrollment timestamp (T15381).
 */
function rotationPayload(
  project: string,
  previousOwnerPubkey: string,
  ownerPubkey: string,
  previousCommit: string,
  salt: string,
  enrolledAt: string,
): string {
  return JSON.stringify({
    kind: 'owner-key-rotation',
    project,
    previousOwnerPubkey,
    ownerPubkey,
    previousCommit,
    salt,
    enrolledAt,
  });
}

/**
 * The owner's signing key: Ed25519 from scrypt(password, salt). Shared with
 * the standing release authorization (T14141), which signs grants with it.
 *
 * @param password - The owner-auth password typed now.
 * @param salt - The enrolled per-project salt (hex).
 * @returns The signing identity; its `pubkeyHex` is the enrolled key when the password matches.
 * @task T13787
 */
export async function ownerKey(password: string, salt: string) {
  const { AgentIdentity } = await import('../identity/cleo-identity.js');
  return AgentIdentity.fromSeed(
    new Uint8Array(scryptSync(password, Buffer.from(salt, 'hex'), 32, OWNER_SCRYPT_PARAMS)),
  );
}

/**
 * Best-effort terminal provenance of this process, for owner records.
 *
 * @param sessionId - The bound session, if any.
 * @returns When, which session, which terminal and which parent process.
 * @task T13787
 */
export function provenance(sessionId: string | null): EnrollmentProvenance {
  const ps = (args: string[]): string | null => {
    try {
      return (
        execFileSync(
          'ps',
          args,
          boundedExecOptions({
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }),
        ).trim() || null
      );
    } catch {
      return null;
    }
  };
  return {
    enrolledAt: new Date().toISOString(),
    sessionId,
    tty: ps(['-o', 'tty=', '-p', String(process.pid)]),
    parent: ps(['-o', 'comm=', '-p', String(process.ppid)]),
  };
}

function audit(
  projectRoot: string,
  action: string,
  fields: { sessionId: string | null; old?: number; next?: number; reason: string; ok?: boolean },
): void {
  appendOwnerOverrideAudit(projectRoot, {
    timestamp: new Date().toISOString(),
    taskId: '*',
    gate: OVERRIDE_CAP_SETTING,
    action,
    agent_id: process.env['CLEO_AGENT_ID'] ?? 'unknown',
    session_id: fields.sessionId,
    token_validated: fields.ok === true,
    tty_present: isTtyPresent(),
    override_count: 0,
    reason: fields.reason,
    pid: process.pid,
    setting: OVERRIDE_CAP_SETTING,
    ...(fields.old !== undefined ? { old_value: fields.old } : {}),
    ...(fields.next !== undefined ? { new_value: fields.next } : {}),
  });
}

/**
 * A sealed owner counter other than the override cap (T14141: the release
 * authorization revocation count), read from the git-tracked
 * `.cleo/owner-settings.json`: its value when sealed by the enrolled key, null
 * when absent, `tampered` when present but not sealed by that key.
 *
 * @param projectRoot - Project root.
 * @param key - Setting key.
 * @returns The sealed value, null, or `tampered`.
 * @task T14141
 */
export async function readSealedOwnerSetting(
  projectRoot: string,
  key: string,
): Promise<number | null | 'tampered'> {
  const read = readSettings(projectRoot);
  if (read.state !== 'read') return null;
  const entry = read.file.settings[key];
  if (!entry) return null;
  const { verifyAuditLine } = await import('../identity/cleo-identity.js');
  const ok =
    Number.isInteger(entry.value) &&
    typeof entry.sig === 'string' &&
    (await verifyAuditLine(
      sealPayload(key, entry.value, entry.setAt, read.file.salt, read.file.ownerPubkey),
      entry.sig,
      read.file.ownerPubkey,
    ));
  return ok ? entry.value : 'tampered';
}

/**
 * Seal `value` under `key` in `.cleo/owner-settings.json` with the owner's
 * key (T14141). The caller has already passed the owner check and proven the
 * password derives the enrolled key.
 *
 * @param projectRoot - Project root.
 * @param key - Setting key.
 * @param value - Integer value to seal.
 * @param signer - The owner's signing identity from {@link ownerKey}.
 * @task T14141
 */
export async function writeSealedOwnerSetting(
  projectRoot: string,
  key: string,
  value: number,
  signer: Awaited<ReturnType<typeof ownerKey>>,
): Promise<void> {
  const read = readSettings(projectRoot);
  if (read.state !== 'read') throw new Error('owner settings are not readable'); // @sync-invariant none:local-only owner settings are device-local and git-tracked
  const setAt = new Date().toISOString();
  const { signAuditLine } = await import('../identity/cleo-identity.js');
  const { sig } = await signAuditLine(
    signer,
    sealPayload(key, value, setAt, read.file.salt, read.file.ownerPubkey),
  );
  await atomicWriteJson(settingsPath(projectRoot), {
    ...read.file,
    settings: { ...read.file.settings, [key]: { value, setAt, sig } },
  });
}

/**
 * The project's owner state, judged without auditing: `none`, `ok` (confirmed
 * and matching tracked `.cleo/owner-settings.json` on the default branch when
 * present), `unconfirmed` (replaced without proof of the previous owner), or
 * `tampered` (missing/mismatched anchors, bad seal, or key differing from the
 * tracked default branch).
 *
 * Every owner-authority check (overrides, owner approvals, release
 * authorizations, `goals.owner.*`, delegation) trusts a key ONLY when this
 * returns `ok` (T15381).
 *
 * @param projectRoot - Project root.
 * @returns `none`, `ok`, `unconfirmed`, or `tampered` with why.
 * @task T13787
 * @task T15381
 */
export async function judgeOwnerState(projectRoot: string): Promise<
  | { kind: 'none' }
  | {
      kind: 'ok';
      file: OwnerSettingsFile;
      global: GlobalEnrollment;
      cap: number | null;
      defaultBranchRef: string | null;
    }
  | {
      kind: 'unconfirmed';
      reason: 'reset' | 'not-on-default-branch' | 'unsigned-rotation';
      file: OwnerSettingsFile;
      global: GlobalEnrollment;
      cap: number | null;
      why: string;
      defaultBranch?: { ref: string; ownerPubkey: string; fingerprint: string };
    }
  | {
      kind: 'tampered';
      why: string;
      defaultBranch?: { ref: string; ownerPubkey: string; fingerprint: string };
    }
> {
  const read = readSettings(projectRoot);
  const global = readGlobal(projectRoot);
  const defaultBranch = readDefaultBranchOwnerSettings(projectRoot);
  if (defaultBranch.state === 'invalid')
    return {
      kind: 'tampered',
      why: `tracked .cleo/owner-settings.json on ${defaultBranch.ref} cannot be verified (${defaultBranch.why})`,
    };
  if (defaultBranch.state === 'deleted')
    return {
      kind: 'tampered',
      why: defaultBranch.why,
    };
  const anchor =
    defaultBranch.state === 'present'
      ? {
          ref: defaultBranch.ref,
          ownerPubkey: defaultBranch.ownerPubkey,
          fingerprint: defaultBranch.fingerprint,
        }
      : undefined;
  const hasAnyEnrollment = read.state !== 'absent' || global !== null || anchor !== undefined;
  if (defaultBranch.state !== 'not-git' && hasAnyEnrollment) {
    if (defaultBranch.detached)
      return {
        kind: 'tampered',
        why: 'owner authority checks fail closed in a detached HEAD worktree; run owner operations from the main checkout on the default branch',
        ...(anchor ? { defaultBranch: anchor } : {}),
      };
    if (defaultBranch.linkedWorktree)
      return {
        kind: 'tampered',
        why: 'owner authority checks fail closed in a non-main (linked) worktree; run owner operations from the main checkout on the default branch',
        ...(anchor ? { defaultBranch: anchor } : {}),
      };
  }
  if (read.state === 'absent') {
    if (global)
      return {
        kind: 'tampered',
        why: `.cleo/owner-settings.json is missing, but the global store records owner key ${global.fingerprint} for this project (deleted? restore it from git, or the owner re-enrolls with \`${OWNER_ENROLL_COMMAND} --reset\`)`,
        ...(anchor ? { defaultBranch: anchor } : {}),
      };
    if (anchor)
      return {
        kind: 'tampered',
        why: `.cleo/owner-settings.json is missing, but tracked .cleo/owner-settings.json on ${anchor.ref} pins owner key ${anchor.fingerprint} (deleted? restore it from git, or the owner re-enrolls with \`${OWNER_ENROLL_COMMAND} --reset\`)`,
        defaultBranch: anchor,
      };
    return { kind: 'none' };
  }
  if (read.state === 'bad')
    return {
      kind: 'tampered',
      why: `.cleo/owner-settings.json is unreadable (${read.why}); restore it from git, or the owner re-enrolls with \`${OWNER_ENROLL_COMMAND} --reset\``,
      ...(anchor ? { defaultBranch: anchor } : {}),
    };
  const file = read.file;
  const fp = fingerprintOf(file.ownerPubkey);
  if (!global)
    return {
      kind: 'tampered',
      why: `.cleo/owner-settings.json names owner key ${fp}, which the global store never enrolled for this project (forged or copied in?)`,
      ...(anchor ? { defaultBranch: anchor } : {}),
    };
  if (global.ownerPubkey !== file.ownerPubkey)
    return {
      kind: 'tampered',
      why: `.cleo/owner-settings.json names owner key ${fp}, but the global store enrolled ${global.fingerprint} for this project`,
      ...(anchor ? { defaultBranch: anchor } : {}),
    };
  const entry = file.settings[OVERRIDE_CAP_SETTING];
  let cap: number | null = null;
  if (entry) {
    const { verifyAuditLine } = await import('../identity/cleo-identity.js');
    const valid =
      Number.isInteger(entry.value) &&
      entry.value >= 1 &&
      entry.value <= MAX_OVERRIDE_CAP_PER_SESSION &&
      typeof entry.sig === 'string' &&
      (await verifyAuditLine(
        sealPayload(OVERRIDE_CAP_SETTING, entry.value, entry.setAt, file.salt, file.ownerPubkey),
        entry.sig,
        file.ownerPubkey,
      ));
    if (!valid)
      return {
        kind: 'tampered',
        why: `${OVERRIDE_CAP_SETTING} in .cleo/owner-settings.json is not sealed by the enrolled owner key (edited by hand?)`,
        ...(anchor ? { defaultBranch: anchor } : {}),
      };
    cap = entry.value;
  }
  const keyDiffersFromDefaultBranch =
    anchor !== undefined && file.ownerPubkey !== anchor.ownerPubkey;
  if (global.resetFrom) {
    const why = keyDiffersFromDefaultBranch
      ? `owner key ${global.fingerprint} differs from tracked .cleo/owner-settings.json on ${anchor.ref} (${anchor.fingerprint}) and replaced an earlier enrollment without proof of the previous owner (${global.resetFrom}); update tracked .cleo/owner-settings.json on ${anchor.ref} and confirm with \`${OWNER_ENROLL_COMMAND} --confirm\``
      : `owner key ${global.fingerprint} replaced an earlier enrollment without proof of the previous owner (${global.resetFrom}); confirm with \`${OWNER_ENROLL_COMMAND} --confirm\``;
    return {
      kind: 'unconfirmed',
      reason: 'reset',
      file,
      global,
      cap,
      why,
      ...(keyDiffersFromDefaultBranch ? { defaultBranch: anchor } : {}),
    };
  }
  // Finding 2 (T15381): in a git repo with no tracked .cleo/owner-settings.json
  // on the default branch yet, a first enrollment stays unconfirmed (FAIL in
  // briefing and doctor; refused by all owner-authority checks) until committed
  // to the default branch.
  if (defaultBranch.state === 'none') {
    const pushStep = defaultBranch.unpushedOrigin
      ? `commit .cleo/owner-settings.json and push to ${defaultBranch.ref}`
      : `commit .cleo/owner-settings.json to ${defaultBranch.ref}`;
    return {
      kind: 'unconfirmed',
      reason: 'not-on-default-branch',
      file,
      global,
      cap,
      why: `owner enrolled ${global.enrolledAt} by session ${global.sessionId ?? 'unknown'}; not yet confirmed — ${pushStep}`,
    };
  }
  if (keyDiffersFromDefaultBranch)
    return {
      kind: 'tampered',
      why: `owner key ${fp} differs from tracked .cleo/owner-settings.json on ${anchor.ref} (${anchor.fingerprint}); owner-authority checks refuse any key that differs from the default branch until tracked .cleo/owner-settings.json on ${anchor.ref} matches`,
      defaultBranch: anchor,
    };
  // Finding 2 (T15381 re-review) + round-3 foxtrot merge & batch/cache fix:
  // walk the ENTIRE full-history DAG of `.cleo/owner-settings.json` (all parents,
  // never --first-parent), reading all blobs in ONE `git cat-file --batch` call
  // and caching the verified verdict keyed by the default-branch ref SHA +
  // confirmation state so repeated authority checks are O(1).
  if (defaultBranch.state === 'present' && defaultBranch.historyNodes.length > 1) {
    const pk = projectKey(projectRoot);
    const confirmationKey = `${global.resetFrom ?? ''}\0${(global.confirmedRotations ?? []).map((c) => `${c.commit}:${c.pubkey}`).join(',')}`;
    const verifyCacheKey = `${safeRealpath(projectRoot)}\0${pk}\0${defaultBranch.ref}\0${defaultBranch.refSha}\0${confirmationKey}`;
    let outcome = historyVerificationCache.get(verifyCacheKey);
    if (!outcome) {
      const queries = defaultBranch.historyNodes.map((n) => `${n.sha}:.cleo/owner-settings.json`);
      const blobs = gitCatFileBatch(projectRoot, queries);
      if (blobs === null) {
        outcome = {
          ok: false,
          kind: 'tampered',
          why: `git could not batch-read .cleo/owner-settings.json history on ${defaultBranch.ref}`,
        };
      } else {
        const { verifyAuditLine } = await import('../identity/cleo-identity.js');
        interface VerifiedHistoryNode {
          sha: string;
          pubkey: string;
          ancestors: Set<string>;
          keyOrigin: string;
          unsignedWhy: string | null;
        }
        const verified = new Map<string, VerifiedHistoryNode>();
        const hasChild = new Set<string>();
        for (const node of defaultBranch.historyNodes) {
          for (const pSha of node.parents) hasChild.add(pSha);
        }
        let earlyTampered: HistoryVerificationOutcome | null = null;
        for (const node of defaultBranch.historyNodes) {
          const blob = blobs.get(`${node.sha}:.cleo/owner-settings.json`) ?? null;
          if (blob === null) {
            earlyTampered = {
              ok: false,
              kind: 'tampered',
              why: `tracked .cleo/owner-settings.json was deleted or unreadable in default-branch commit ${node.sha.slice(0, 12)} on ${defaultBranch.ref}`,
            };
            break;
          }
          let histFile: Partial<OwnerSettingsFile>;
          try {
            histFile = JSON.parse(blob) as Partial<OwnerSettingsFile>;
          } catch (err) {
            earlyTampered = {
              ok: false,
              kind: 'tampered',
              why: `tracked .cleo/owner-settings.json is corrupt in default-branch commit ${node.sha.slice(0, 12)} on ${defaultBranch.ref} (${err instanceof Error ? err.message : String(err)})`,
            };
            break;
          }
          if (
            typeof histFile.ownerPubkey !== 'string' ||
            histFile.ownerPubkey.length === 0 ||
            typeof histFile.salt !== 'string'
          ) {
            earlyTampered = {
              ok: false,
              kind: 'tampered',
              why: `tracked .cleo/owner-settings.json is missing ownerPubkey/salt in default-branch commit ${node.sha.slice(0, 12)} on ${defaultBranch.ref}`,
            };
            break;
          }
          const ancestors = new Set<string>([node.sha]);
          const parentNodes: VerifiedHistoryNode[] = [];
          for (const pSha of node.parents) {
            const pNode = verified.get(pSha);
            if (!pNode) {
              earlyTampered = {
                ok: false,
                kind: 'tampered',
                why: `tracked .cleo/owner-settings.json history has an unresolved parent ${pSha.slice(0, 12)} on ${defaultBranch.ref}`,
              };
              break;
            }
            parentNodes.push(pNode);
            for (const a of pNode.ancestors) ancestors.add(a);
          }
          if (earlyTampered) break;
          const explicitlyConfirmedHere =
            !global.resetFrom &&
            Boolean(
              global.confirmedRotations?.some(
                (c) => c.commit === node.sha && c.pubkey === histFile.ownerPubkey,
              ),
            );
          if (parentNodes.length === 0) {
            verified.set(node.sha, {
              sha: node.sha,
              pubkey: histFile.ownerPubkey,
              ancestors,
              keyOrigin: node.sha,
              unsignedWhy: null,
            });
            continue;
          }
          const anchorParent = parentNodes.find(
            (p) => p.pubkey === histFile.ownerPubkey && p.unsignedWhy === null,
          );
          const rot = parseRotation(histFile.rotation);
          let nodeUnsignedWhy: string | null = null;
          for (const p of parentNodes) {
            if (p.pubkey === histFile.ownerPubkey) {
              if (p.unsignedWhy !== null && !explicitlyConfirmedHere && nodeUnsignedWhy === null) {
                nodeUnsignedWhy = p.unsignedWhy;
              }
              continue;
            }
            if (explicitlyConfirmedHere) continue;
            // Legitimate merge keeping a confirmed parent's key while absorbing
            // an older branch whose key origin is already an ancestor of that parent.
            if (anchorParent && p.unsignedWhy === null && anchorParent.ancestors.has(p.keyOrigin)) {
              continue;
            }
            let rotationValid = false;
            if (
              p.unsignedWhy === null &&
              rot !== undefined &&
              rot.previousOwnerPubkey === p.pubkey &&
              rot.previousCommit === p.sha
            ) {
              rotationValid = await verifyAuditLine(
                rotationPayload(
                  pk,
                  p.pubkey,
                  histFile.ownerPubkey,
                  p.sha,
                  histFile.salt,
                  histFile.enrolledAt ?? '',
                ),
                rot.previousKeySig,
                p.pubkey,
              );
            }
            if (!rotationValid && nodeUnsignedWhy === null) {
              nodeUnsignedWhy = `owner key ${fingerprintOf(histFile.ownerPubkey)} replaced ${fingerprintOf(p.pubkey)} in ${defaultBranch.ref} commit ${node.sha.slice(0, 12)} without a valid signature from the immediately previous confirmed key bound to commit ${p.sha.slice(0, 12)}; confirm with \`${OWNER_ENROLL_COMMAND} --confirm\` if you authorized this rotation`;
            }
          }
          if (explicitlyConfirmedHere) nodeUnsignedWhy = null;
          verified.set(node.sha, {
            sha: node.sha,
            pubkey: histFile.ownerPubkey,
            ancestors,
            keyOrigin: explicitlyConfirmedHere
              ? node.sha
              : anchorParent
                ? anchorParent.keyOrigin
                : node.sha,
            unsignedWhy: nodeUnsignedWhy,
          });
        }
        if (earlyTampered) {
          outcome = earlyTampered;
        } else {
          let sinkFailure: string | null = null;
          for (const node of defaultBranch.historyNodes) {
            if (hasChild.has(node.sha)) continue;
            const v = verified.get(node.sha);
            if (!v) {
              sinkFailure = `owner history tip ${node.sha.slice(0, 12)} on ${defaultBranch.ref} could not be verified`;
              break;
            }
            if (v.unsignedWhy !== null) {
              sinkFailure = v.unsignedWhy;
              break;
            }
            if (v.pubkey !== defaultBranch.ownerPubkey) {
              sinkFailure = `owner key ${fingerprintOf(defaultBranch.ownerPubkey)} on ${defaultBranch.ref} conflicts with branch key ${fingerprintOf(v.pubkey)} at commit ${node.sha.slice(0, 12)}; confirm with \`${OWNER_ENROLL_COMMAND} --confirm\` if you authorized this rotation`;
              break;
            }
          }
          outcome =
            sinkFailure !== null
              ? { ok: false, kind: 'unconfirmed', why: sinkFailure }
              : { ok: true };
        }
      }
      setBoundedCache(historyVerificationCache, verifyCacheKey, outcome);
    }
    if (!outcome.ok) {
      if (outcome.kind === 'tampered') {
        return { kind: 'tampered', why: outcome.why, defaultBranch: anchor };
      }
      return {
        kind: 'unconfirmed',
        reason: 'unsigned-rotation',
        file,
        global,
        cap,
        why: outcome.why,
      };
    }
  }
  return { kind: 'ok', file, global, cap, defaultBranchRef: anchor?.ref ?? null };
}

/**
 * Verify that `projectRoot` has a confirmed owner enrollment matching tracked
 * `.cleo/owner-settings.json` on the default branch, and — when
 * `presentedPubkey` is supplied — that it equals that enrolled owner public key
 * (T15381).
 *
 * Shared owner-authority root check for overrides, owner approvals, release
 * authorizations, `goals.owner.*`, and delegation. A password-free reset
 * (`resetFrom` unconfirmed) or any key differing from the tracked default
 * branch pubkey is always refused.
 *
 * @param projectRoot - Project root.
 * @param presentedPubkey - Optional hex public key presented by a signed record or caller.
 * @returns Ok with the authoritative owner pubkey, or a refusal with code and reason.
 * @task T15381
 */
export async function verifyOwnerAuthorityKey(
  projectRoot: string,
  presentedPubkey?: string,
): Promise<OwnerAuthorityKeyCheck> {
  const state = await judgeOwnerState(projectRoot);
  if (state.kind === 'none')
    return {
      ok: false,
      // @sync-invariant none:local-only owner authority check refuses before any write
      code: 'E_OWNER_NOT_ENROLLED',
      message: `No owner is enrolled for this project; the owner enrolls first with \`${OWNER_ENROLL_COMMAND}\`.`,
    };
  if (state.kind === 'tampered')
    return {
      ok: false,
      // @sync-invariant none:local-only owner authority check refuses before any write
      code: 'E_OWNER_SETTINGS_TAMPERED',
      message: `Owner settings are not usable: ${state.why}`,
    };
  if (state.kind === 'unconfirmed')
    return {
      ok: false,
      // @sync-invariant none:local-only owner authority check refuses before any write
      code: 'E_OWNER_ENROLLMENT_UNCONFIRMED',
      message: `Owner enrollment is unconfirmed: ${state.why}`,
    };
  if (presentedPubkey !== undefined && presentedPubkey !== state.file.ownerPubkey)
    return {
      ok: false,
      // @sync-invariant none:local-only owner authority check refuses before any write
      code: 'E_OWNER_KEY_MISMATCH',
      message: `Owner key ${fingerprintOf(presentedPubkey)} differs from the enrolled owner key ${state.global.fingerprint}${state.defaultBranchRef ? ` pinned in tracked .cleo/owner-settings.json on ${state.defaultBranchRef}` : ''}.`,
    };
  return {
    ok: true,
    ownerPubkey: state.file.ownerPubkey,
    fingerprint: state.global.fingerprint,
    defaultBranchRef: state.defaultBranchRef,
  };
}

/**
 * The per-session override cap in force for a project: the owner's sealed
 * `evidence.overrideCapPerSession`, or {@link DEFAULT_OVERRIDE_CAP_PER_SESSION}.
 * Stored state that is missing, unanchored, mismatched, unconfirmed or unsealed
 * is ignored, warned about and audited (see the module doc).
 *
 * @param projectRoot - Project root.
 * @returns The cap, its source, and a warning when stored state was ignored.
 * @task T13787
 */
export async function resolveOverrideCap(projectRoot: string): Promise<OverrideCapResolution> {
  const state = await judgeOwnerState(projectRoot);
  // T13829 / T15381: an enrollment that replaced another without proof of the
  // previous owner sets no cap until confirmed (and aligned with default branch).
  if (state.kind === 'unconfirmed') {
    const warning = `${state.why}; ${OVERRIDE_CAP_SETTING} falls back to ${DEFAULT_OVERRIDE_CAP_PER_SESSION} until \`${OWNER_ENROLL_COMMAND} --confirm\`.`;
    // Audited once per unconfirmed state, not on every read.
    const stateKey = `${state.global.fingerprint}:${state.global.resetFrom}:${state.global.enrolledAt}`;
    if (state.global.unconfirmedAudited !== stateKey) {
      audit(projectRoot, 'owner-settings-unconfirmed', { sessionId: null, reason: warning });
      await atomicWriteJson(globalPath(), {
        schemaVersion: 1,
        projects: {
          ...readGlobalAll(),
          [projectKey(projectRoot)]: { ...state.global, unconfirmedAudited: stateKey },
        },
      });
    }
    return { cap: DEFAULT_OVERRIDE_CAP_PER_SESSION, source: 'default', warning };
  }
  if (state.kind === 'ok' && state.cap !== null) return { cap: state.cap, source: 'owner-setting' };
  if (state.kind !== 'tampered')
    return { cap: DEFAULT_OVERRIDE_CAP_PER_SESSION, source: 'default' };
  const warning = `${state.why}; ${OVERRIDE_CAP_SETTING} falls back to ${DEFAULT_OVERRIDE_CAP_PER_SESSION}.`;
  audit(projectRoot, 'owner-settings-invalid', { sessionId: null, reason: warning });
  return { cap: DEFAULT_OVERRIDE_CAP_PER_SESSION, source: 'default', warning };
}

/**
 * The project's owner enrollment for `cleo doctor` and `cleo briefing`: none,
 * enrolled (with fingerprint, when, which session and terminal), unconfirmed,
 * or tampered (why).
 *
 * @param projectRoot - Project root.
 * @returns The status, with the cap in force.
 * @task T13787
 * @task T15381
 */
export async function ownerEnrollmentStatus(projectRoot: string): Promise<OwnerEnrollmentStatus> {
  const state = await judgeOwnerState(projectRoot);
  if (state.kind === 'none')
    return {
      status: 'none',
      message: `No owner is enrolled for this project; ${OVERRIDE_CAP_SETTING} is ${DEFAULT_OVERRIDE_CAP_PER_SESSION}.`,
      cap: DEFAULT_OVERRIDE_CAP_PER_SESSION,
      warnings: [],
    };
  if (state.kind === 'tampered')
    return {
      status: 'tampered',
      message: `Owner settings ignored: ${state.why}. ${OVERRIDE_CAP_SETTING} is ${DEFAULT_OVERRIDE_CAP_PER_SESSION}.`,
      ...(state.defaultBranch
        ? {
            defaultBranch: {
              ref: state.defaultBranch.ref,
              fingerprint: state.defaultBranch.fingerprint,
            },
          }
        : {}),
      cap: DEFAULT_OVERRIDE_CAP_PER_SESSION,
      warnings: [],
    };
  if (state.kind === 'unconfirmed') {
    const g = state.global;
    if (state.reason === 'not-on-default-branch') {
      return {
        status: 'unconfirmed',
        message:
          `${state.why}. Owner-authority checks refuse key ${g.fingerprint} and ` +
          `${OVERRIDE_CAP_SETTING} stays ${DEFAULT_OVERRIDE_CAP_PER_SESSION} until committed to the default branch.`,
        fingerprint: g.fingerprint,
        enrolledAt: g.enrolledAt,
        sessionId: g.sessionId,
        tty: g.tty,
        parent: g.parent,
        cap: DEFAULT_OVERRIDE_CAP_PER_SESSION,
        warnings: trackingWarnings(projectRoot),
      };
    }
    if (state.reason === 'unsigned-rotation') {
      return {
        status: 'unconfirmed',
        message:
          `${state.why}. Owner-authority checks refuse key ${g.fingerprint} and ` +
          `${OVERRIDE_CAP_SETTING} stays ${DEFAULT_OVERRIDE_CAP_PER_SESSION} until confirmed.`,
        fingerprint: g.fingerprint,
        enrolledAt: g.enrolledAt,
        sessionId: g.sessionId,
        tty: g.tty,
        parent: g.parent,
        cap: DEFAULT_OVERRIDE_CAP_PER_SESSION,
        warnings: trackingWarnings(projectRoot),
      };
    }
    const branchNote = state.defaultBranch
      ? ` Tracked .cleo/owner-settings.json on ${state.defaultBranch.ref} still pins owner key ${state.defaultBranch.fingerprint}; update ${state.defaultBranch.ref} before confirming.`
      : '';
    return {
      status: 'unconfirmed',
      message:
        `Owner key ${g.fingerprint} replaced an earlier enrollment WITHOUT proof of the previous owner ` +
        `(${g.resetFrom}) at ${g.enrolledAt}, by session ${g.sessionId ?? 'unknown'} on tty ${g.tty ?? 'unknown'} ` +
        `(parent ${g.parent ?? 'unknown'}); owner-authority checks refuse this key and ${OVERRIDE_CAP_SETTING} stays ${DEFAULT_OVERRIDE_CAP_PER_SESSION} until confirmed.${branchNote} If you did this, confirm it with ` +
        `\`${OWNER_ENROLL_COMMAND} --confirm\`; if not, restore .cleo/owner-settings.json from git and re-enroll. ` +
        'The password is the only owner secret (TTY and role are not authority): visibility, not prevention on untracked trees.',
      fingerprint: g.fingerprint,
      enrolledAt: g.enrolledAt,
      sessionId: g.sessionId,
      tty: g.tty,
      parent: g.parent,
      ...(state.defaultBranch
        ? {
            defaultBranch: {
              ref: state.defaultBranch.ref,
              fingerprint: state.defaultBranch.fingerprint,
            },
          }
        : {}),
      cap: DEFAULT_OVERRIDE_CAP_PER_SESSION,
      warnings: trackingWarnings(projectRoot),
    };
  }
  const g = state.global;
  const cap = state.cap ?? DEFAULT_OVERRIDE_CAP_PER_SESSION;
  const enrolledMs = Date.parse(g.enrolledAt);
  const warnings = [
    ...(Number.isFinite(enrolledMs) && Date.now() - enrolledMs < RECENT_ENROLLMENT_MS
      ? [
          `owner key ${g.fingerprint} was enrolled or reset recently (${g.enrolledAt}, session ${g.sessionId ?? 'unknown'}, tty ${g.tty ?? 'unknown'}, parent ${g.parent ?? 'unknown'}); confirm you did it`,
        ]
      : []),
    ...(g.parent && PTY_WRAPPERS.test(g.parent)
      ? [`the enrolling process ran under ${g.parent}, which fakes a terminal; confirm you did it`]
      : []),
    ...trackingWarnings(projectRoot),
  ];
  return {
    warnings,
    status: 'enrolled',
    message:
      `Owner key ${g.fingerprint} enrolled ${g.enrolledAt} by session ${g.sessionId ?? 'unknown'} ` +
      `on tty ${g.tty ?? 'unknown'} (parent ${g.parent ?? 'unknown'}); ${OVERRIDE_CAP_SETTING} = ${cap}. ` +
      'If you did not enroll it, run `cleo config owner-enroll --reset` yourself.',
    fingerprint: g.fingerprint,
    enrolledAt: g.enrolledAt,
    sessionId: g.sessionId,
    tty: g.tty,
    parent: g.parent,
    cap,
  };
}

/**
 * T1118 L4: role fence, TTY, and the password against the session's verifier.
 *
 * @param caller - The typed password and the bound session.
 * @returns ok, or the refusal code and message.
 * @task T13787
 */
export function ownerCheck(
  caller: OwnerCaller,
): { ok: true } | { ok: false; code: string; message: string } {
  const token = caller.session?.token ?? null;
  if (token === null)
    return {
      ok: false,
      code: BRANCH_LOCK_ERROR_CODES.E_OVERRIDE_TOKEN_INVALID,
      message: 'The bound session has no owner-auth token.',
    };
  // Review-2253 round 2: only a scrypt verifier vouches for the owner; a
  // legacy HMAC token is a cheap offline oracle and is never accepted here.
  const verifier = token.startsWith(`${OWNER_SESSION_MARK}|`)
    ? token.slice(OWNER_SESSION_MARK.length + 1)
    : token;
  if (!verifier.startsWith('scrypt$v1$'))
    return {
      ok: false,
      code: BRANCH_LOCK_ERROR_CODES.E_OVERRIDE_TOKEN_INVALID,
      message:
        'The bound session has no scrypt owner-auth verifier (it predates T13787 or was started with --owner alone); start a new --owner-auth session.',
    };
  const auth = validateOwnerOverride({
    sessionId: caller.session?.id ?? 'global',
    skipTokenCheck: true,
  });
  if (!auth.allowed)
    return {
      ok: false,
      code: auth.errorCode ?? 'E_OVERRIDE_REFUSED',
      message: auth.errorMessage ?? 'Refused.',
    };
  if (!verifyOwnerAuthPassword(caller.password, token, caller.session?.name ?? 'session'))
    return {
      ok: false,
      code: BRANCH_LOCK_ERROR_CODES.E_OVERRIDE_TOKEN_INVALID,
      message: "The password does not match the bound session's owner-auth token.",
    };
  return { ok: true };
}

/**
 * Refuse, and audit, a write of `evidence.overrideCapPerSession` that did not
 * come through {@link setOwnerOverrideCap} — a plain config write (T13787).
 *
 * @param projectRoot - Project root.
 * @param value - The value the write asked for.
 * @returns The refusal message, naming the owner command.
 * @task T13787
 */
export async function refuseOverrideCapWrite(projectRoot: string, value: unknown): Promise<string> {
  const previous = (await resolveOverrideCap(projectRoot)).cap;
  const message = `${OVERRIDE_CAP_SETTING} is owner-only and is never written to config.json. Only the owner can change it, with \`${OVERRIDE_CAP_OWNER_COMMAND}\`: ${OWNER_HOW}.`;
  audit(projectRoot, 'override-cap-set-refused', {
    sessionId: null,
    old: previous,
    ...(typeof value === 'number' ? { next: value } : {}),
    reason: 'plain config write refused',
  });
  return message;
}

/**
 * Enroll the owner key for this project — explicitly, never as a side effect
 * of a set (T13787 review). Refused, and audited, unless the caller passes
 * T1118 L4; refused over an existing enrollment (project file or global
 * record) unless `reset`, which is audited loudly and drops the old seals.
 *
 * @param projectRoot - Project root.
 * @param caller - The password typed at the TTY and the bound session.
 * @param opts - `reset`: replace an existing enrollment.
 * @returns The new key's fingerprint, or why enrollment was refused.
 * @task T13787
 */
export async function enrollOwner(
  projectRoot: string,
  caller: OwnerCaller,
  opts: { reset?: boolean } = {},
): Promise<OwnerEnrollResult> {
  const sessionId = caller.session?.id ?? null;
  const refuse = (code: string, message: string): OwnerEnrollResult => {
    audit(projectRoot, 'owner-enroll-refused', { sessionId, reason: message });
    return { ok: false, code, message: `${message} Only the owner can enroll: ${OWNER_HOW}.` };
  };
  const check = ownerCheck(caller);
  if (!check.ok) return refuse(check.code, check.message);
  const worktreeRef = resolveDefaultBranchRef(projectRoot);
  if (worktreeRef.state === 'ok' && (worktreeRef.detached || worktreeRef.linkedWorktree))
    return refuse(
      // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
      'E_OWNER_WORKTREE_NOT_DEFAULT',
      `Owner enrollment is refused in a ${worktreeRef.detached ? 'detached HEAD' : 'non-main (linked)'} worktree; enroll from the main checkout on the default branch.`,
    );
  if (worktreeRef.state === 'invalid')
    return refuse(
      // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
      'E_OWNER_WORKTREE_NOT_DEFAULT',
      `Cannot resolve the repository default branch (${worktreeRef.why}).`,
    );
  const existing = readGlobal(projectRoot);
  const fileThere = readSettings(projectRoot).state !== 'absent';
  if ((existing || fileThere) && opts.reset !== true)
    return refuse(
      // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
      'E_OWNER_ALREADY_ENROLLED',
      `An owner is already enrolled for this project${existing ? ` (key ${existing.fingerprint})` : ''}; re-enrolling needs \`${OWNER_ENROLL_COMMAND} --reset\`.`,
    );
  // Review-2253 rounds 2-3: while the global record is intact, a reset must
  // prove the old owner's password against it — even with the project file
  // deleted. Only with both anchors gone (the global one outside the repo) is
  // a reset password-free, and then it is recorded as unconfirmed.
  let resetFrom: GlobalEnrollment['resetFrom'];
  let previousSigner: Awaited<ReturnType<typeof ownerKey>> | undefined;
  let previousCommit: string | undefined;
  const defaultBranch = readDefaultBranchOwnerSettings(projectRoot);
  if (opts.reset === true) {
    if (existing) {
      const read = readSettings(projectRoot);
      const oldSalt =
        existing.salt ??
        (read.state === 'read' && read.file.ownerPubkey === existing.ownerPubkey
          ? read.file.salt
          : undefined);
      const candidateOldKey =
        oldSalt !== undefined ? await ownerKey(caller.password, oldSalt) : undefined;
      const proven =
        candidateOldKey !== undefined && candidateOldKey.pubkeyHex === existing.ownerPubkey;
      if (!proven)
        return refuse(
          // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
          'E_OWNER_RESET_NOT_OWNER',
          `Resetting needs the current owner's password (key ${existing.fingerprint}, recorded in the global owner-enrollments.json). If it is lost, remove BOTH anchors deliberately (.cleo/owner-settings.json and this project's record in the global owner-enrollments.json, outside the repo) and enroll again.`,
        );
      // Finding 1 (T15381 re-review): unconfirmed state is sticky across resets —
      // only confirmOwnerEnrollment clears resetFrom, and an unconfirmed key can
      // NEVER sign a rotation.
      if (existing.resetFrom) {
        resetFrom = existing.resetFrom;
      } else {
        const currentState = await judgeOwnerState(projectRoot);
        if (currentState.kind === 'unconfirmed') {
          if (currentState.reason === 'unsigned-rotation' || currentState.reason === 'reset') {
            resetFrom = 'fresh-after-removal';
          }
        } else if (
          currentState.kind === 'ok' &&
          defaultBranch.state === 'present' &&
          defaultBranch.ownerPubkey === existing.ownerPubkey
        ) {
          previousSigner = candidateOldKey;
          previousCommit = defaultBranch.commitSha;
        }
      }
    } else {
      resetFrom = fileThere ? 'tampered' : 'fresh-after-removal';
    }
  } else if (!existing && !fileThere) {
    // Both anchors gone: tracked default-branch enrollment or git history
    // decides whether a plain enroll replaces an owner it never proved
    // (present), or cannot tell (unavailable).
    const history = settingsHistory(projectRoot);
    if (
      defaultBranch.state === 'present' ||
      defaultBranch.state === 'deleted' ||
      history === 'present'
    )
      resetFrom = 'fresh-after-removal';
    else if (history === 'unavailable') resetFrom = 'history-unavailable';
  }
  const salt = randomBytes(16).toString('hex');
  const key = await ownerKey(caller.password, salt);
  const prov = provenance(sessionId);
  const fingerprint = fingerprintOf(key.pubkeyHex);
  let rotation: OwnerKeyRotation | undefined;
  if (previousSigner && previousCommit) {
    const { signAuditLine } = await import('../identity/cleo-identity.js');
    const { sig } = await signAuditLine(
      previousSigner,
      rotationPayload(
        projectKey(projectRoot),
        previousSigner.pubkeyHex,
        key.pubkeyHex,
        previousCommit,
        salt,
        prov.enrolledAt,
      ),
    );
    rotation = {
      previousOwnerPubkey: previousSigner.pubkeyHex,
      previousCommit,
      previousKeySig: sig,
    };
  }
  const file: OwnerSettingsFile = {
    schemaVersion: 1,
    ownerPubkey: key.pubkeyHex,
    salt,
    settings: {},
    ...prov,
    ...(rotation ? { rotation } : {}),
  };
  await atomicWriteJson(settingsPath(projectRoot), file);
  await atomicWriteJson(globalPath(), {
    schemaVersion: 1,
    projects: {
      ...readGlobalAll(),
      [projectKey(projectRoot)]: {
        ownerPubkey: key.pubkeyHex,
        fingerprint,
        projectRoot,
        salt,
        ...prov,
        ...(resetFrom ? { resetFrom } : {}),
        ...(previousSigner && existing?.confirmedRotations?.length
          ? { confirmedRotations: existing.confirmedRotations }
          : {}),
      },
    },
  });
  audit(projectRoot, opts.reset === true ? 'owner-enroll-reset' : 'owner-enroll', {
    sessionId,
    ok: true,
    reason:
      opts.reset === true
        ? `owner key RESET to ${fingerprint}${existing ? ` (was ${existing.fingerprint}, old password proven)` : ` without proof of a previous owner (${resetFrom})`}; earlier seals dropped (tty ${prov.tty ?? 'unknown'}, parent ${prov.parent ?? 'unknown'})`
        : `owner key ${fingerprint} enrolled (tty ${prov.tty ?? 'unknown'}, parent ${prov.parent ?? 'unknown'})`,
  });
  const isGitUnconfirmed = worktreeRef.state === 'ok' || resetFrom !== undefined;
  const gitAction =
    worktreeRef.state === 'ok' && worktreeRef.unpushedOrigin
      ? `commit .cleo/owner-settings.json and push to ${worktreeRef.displayRef}`
      : worktreeRef.state === 'ok'
        ? `commit .cleo/owner-settings.json to ${worktreeRef.displayRef}`
        : '';
  const notice =
    worktreeRef.state === 'ok'
      ? `owner enrolled ${prov.enrolledAt} by session ${sessionId ?? 'unknown'}; not yet confirmed — ${gitAction}${resetFrom ? ` and run \`${OWNER_ENROLL_COMMAND} --confirm\`` : ''}`
      : resetFrom
        ? `owner enrolled ${prov.enrolledAt} by session ${sessionId ?? 'unknown'}; not yet confirmed (${resetFrom}) — run \`${OWNER_ENROLL_COMMAND} --confirm\``
        : undefined;
  return {
    ok: true,
    fingerprint,
    reset: opts.reset === true,
    ...(isGitUnconfirmed ? { unconfirmed: true, notice } : {}),
  };
}

/**
 * Confirm an enrollment that replaced another without proof of the previous
 * owner (review-2253 round 3, hardened T15381): the owner proves the CURRENT
 * key's password AND, when tracked `.cleo/owner-settings.json` exists on the
 * default branch, the tracked default-branch pubkey must already match the
 * enrolled key before confirmation is accepted. Only then is the `resetFrom`
 * mark cleared, audited.
 *
 * @param projectRoot - Project root.
 * @param caller - The password typed at the TTY and the bound session.
 * @returns The confirmed key's fingerprint, or why it was refused.
 * @task T13787
 * @task T15381
 */
export async function confirmOwnerEnrollment(
  projectRoot: string,
  caller: OwnerCaller,
): Promise<OwnerEnrollResult> {
  const sessionId = caller.session?.id ?? null;
  const refuse = (code: string, message: string): OwnerEnrollResult => {
    audit(projectRoot, 'owner-enroll-confirm-refused', { sessionId, reason: message });
    return { ok: false, code, message: `${message} Only the owner can confirm: ${OWNER_HOW}.` };
  };
  const check = ownerCheck(caller);
  if (!check.ok) return refuse(check.code, check.message);
  const state = await judgeOwnerState(projectRoot);
  if (state.kind === 'none' || state.kind === 'tampered')
    return refuse(
      // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
      'E_OWNER_SETTINGS_TAMPERED',
      state.kind === 'tampered' ? `${state.why}.` : 'No owner is enrolled for this project.',
    );
  if (state.kind === 'unconfirmed' && state.defaultBranch)
    return refuse(
      // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
      'E_OWNER_KEY_MISMATCH_DEFAULT_BRANCH',
      `Owner key ${state.global.fingerprint} differs from tracked .cleo/owner-settings.json on ${state.defaultBranch.ref} (${state.defaultBranch.fingerprint}). Update tracked .cleo/owner-settings.json on ${state.defaultBranch.ref} before confirming, or restore it from ${state.defaultBranch.ref}.`,
    );
  if (state.kind === 'unconfirmed' && state.reason === 'not-on-default-branch')
    return refuse(
      // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
      'E_OWNER_KEY_NOT_ON_DEFAULT_BRANCH',
      `Cannot confirm before .cleo/owner-settings.json is committed to the default branch (${state.why}).`,
    );
  if ((await ownerKey(caller.password, state.file.salt)).pubkeyHex !== state.file.ownerPubkey)
    return refuse(
      BRANCH_LOCK_ERROR_CODES.E_OVERRIDE_TOKEN_INVALID,
      'The password does not match the owner key enrolled for this project.',
    );
  const { resetFrom: _cleared, ...rest } = state.global;
  const defaultBranch = readDefaultBranchOwnerSettings(projectRoot);
  const priorConfirmed = rest.confirmedRotations ?? [];
  const nextConfirmed =
    defaultBranch.state === 'present' &&
    !priorConfirmed.some(
      (c) => c.commit === defaultBranch.commitSha && c.pubkey === state.file.ownerPubkey,
    )
      ? [...priorConfirmed, { commit: defaultBranch.commitSha, pubkey: state.file.ownerPubkey }]
      : priorConfirmed;
  await atomicWriteJson(globalPath(), {
    schemaVersion: 1,
    projects: {
      ...readGlobalAll(),
      [projectKey(projectRoot)]: {
        ...rest,
        confirmedAt: new Date().toISOString(),
        ...(nextConfirmed.length > 0 ? { confirmedRotations: nextConfirmed } : {}),
      },
    },
  });
  audit(projectRoot, 'owner-enroll-confirm', {
    sessionId,
    ok: true,
    reason: `owner confirmed key ${state.global.fingerprint}${state.global.resetFrom ? ` (was reset from ${state.global.resetFrom})` : ''}`,
  });
  return { ok: true, fingerprint: state.global.fingerprint, reset: false };
}

/**
 * Set `evidence.overrideCapPerSession` through the owner path: refused, and
 * audited, unless the caller passes T1118 L4, the project is enrolled with its
 * file and global record agreeing, and `password` derives the enrolled key.
 * Never enrolls. Values above {@link MAX_OVERRIDE_CAP_PER_SESSION} are clamped.
 *
 * @param projectRoot - Project root.
 * @param input - The requested value, the password typed at the TTY, and the
 *   bound session with its owner-auth verifier (null when it has none).
 * @returns The new and previous cap, or why the set was refused.
 * @task T13787
 */
export async function setOwnerOverrideCap(
  projectRoot: string,
  input: OwnerCaller & { value: number },
): Promise<OverrideCapSetResult> {
  const previous = (await resolveOverrideCap(projectRoot)).cap;
  const sessionId = input.session?.id ?? null;
  const refuse = (code: string, message: string): OverrideCapSetResult => {
    audit(projectRoot, 'override-cap-set-refused', {
      sessionId,
      old: previous,
      next: input.value,
      reason: message,
    });
    return {
      ok: false,
      code,
      message: `${message} Only the owner can change ${OVERRIDE_CAP_SETTING}: ${OWNER_HOW}.`,
    };
  };
  if (!Number.isInteger(input.value) || input.value < 1)
    // @sync-invariant none:input-shape the requested cap is not a positive integer
    return refuse('E_VALIDATION', `${OVERRIDE_CAP_SETTING} must be a positive integer.`);
  const check = ownerCheck(input);
  if (!check.ok) return refuse(check.code, check.message);
  // Finding 4 (T15381): always judge owner state first so deleted local anchors
  // with a tracked default-branch key or prior git history report tampered,
  // never E_OWNER_NOT_ENROLLED.
  const state = await judgeOwnerState(projectRoot);
  if (state.kind === 'none')
    return refuse(
      // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
      'E_OWNER_NOT_ENROLLED',
      `No owner is enrolled for this project; the owner enrolls first with \`${OWNER_ENROLL_COMMAND}\`.`,
    );
  if (
    state.kind === 'tampered' ||
    (state.kind === 'unconfirmed' &&
      (state.defaultBranch !== undefined || state.reason !== 'reset'))
  )
    return refuse(
      // @sync-invariant none:local-only owner enrollment state is device-local and git-tracked; refused before any write
      'E_OWNER_SETTINGS_TAMPERED',
      `${state.why}.`,
    );
  const file = state.file;
  const key = await ownerKey(input.password, file.salt);
  if (key.pubkeyHex !== file.ownerPubkey)
    return refuse(
      BRANCH_LOCK_ERROR_CODES.E_OVERRIDE_TOKEN_INVALID,
      'The password does not match the owner key enrolled for this project.',
    );
  const value = Math.min(input.value, MAX_OVERRIDE_CAP_PER_SESSION);
  const setAt = new Date().toISOString();
  const { signAuditLine } = await import('../identity/cleo-identity.js');
  const { sig } = await signAuditLine(
    key,
    sealPayload(OVERRIDE_CAP_SETTING, value, setAt, file.salt, file.ownerPubkey),
  );
  await atomicWriteJson(settingsPath(projectRoot), {
    ...file,
    settings: { ...file.settings, [OVERRIDE_CAP_SETTING]: { value, setAt, sig } },
  });
  audit(projectRoot, 'override-cap-set', {
    sessionId,
    old: previous,
    next: value,
    ok: true,
    reason: 'owner set',
  });
  return { ok: true, value, previous, clamped: value !== input.value };
}
