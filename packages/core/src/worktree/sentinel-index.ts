/**
 * In-project sentinel index for worktrees not created via `cleo orchestrate spawn`
 * (T9804 — Claude Code Agent isolation:worktree bridge).
 *
 * The sentinel index lives at `<repo>/.cleo/worktrees.json` (council D009 hybrid
 * pattern). It tracks worktrees whose canonical path is outside the XDG layout
 * (i.e. not under `~/.local/share/cleo/worktrees/<projectHash>/`) — primarily:
 *
 *  - Claude Code Agent `isolation:worktree` worktrees (`.claude/worktrees/<id>/`)
 *  - Manually-created worktrees (`git worktree add` without CLEO CLI)
 *
 * The index is a flat JSON array of {@link SentinelWorktreeEntry} objects.
 * All mutations are atomic: read → mutate → writeFileSync. Concurrent writes
 * by parallel agents are unlikely enough that optimistic-lock semantics are
 * sufficient (the index is advisory — integrity does not depend on it).
 *
 * NOTE: This is a LOCAL, scoped-per-project implementation shipped with T9804
 * because T9802 (paths SSoT) is not yet merged. Once T9802 ships and exports
 * `resolveWorktreeIndexPath`, import that helper instead of the local
 * `resolveIndexPath` function here.
 *
 * @task T9804
 * @epic T9804
 * @saga T9800
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  WorktreeBinding,
  WorktreeInfo,
  WorktreeRecord,
  WorktreeSource,
  WorktreeUnexplainedReason,
} from '@cleocode/contracts';
import { readWorktreePorcelain } from '@cleocode/worktree/worktree-locate.js';
import { getLogger } from '../logger.js';

const log = getLogger('worktree:sentinel-index');

/** Relative path within the project root for the sentinel index. */
export const WORKTREE_SENTINEL_INDEX_PATH = '.cleo/worktrees.json';

/** Relative path within project root for worktree lifecycle audit log. */
export const WORKTREE_LIFECYCLE_AUDIT_FILE = '.cleo/audit/worktree-lifecycle.jsonl';

/**
 * Source classifier for a sentinel index entry.
 *
 * Aliased to {@link WorktreeSource} from `@cleocode/contracts` for type
 * consistency across the worktree subsystem. The `cleo-spawn` value is
 * excluded here because sentinel-index entries only ever represent worktrees
 * that were NOT created via `cleo orchestrate spawn`.
 *
 * NOTE: This type is a re-export alias for `WorktreeSource`. The name
 * `SentinelWorktreeSource` is retained for backward compatibility in
 * internal.ts exports.
 */
export type SentinelWorktreeSource = WorktreeSource;

/**
 * One entry in the `.cleo/worktrees.json` sentinel index.
 *
 * Each entry represents a worktree that is tracked by CLEO but was NOT created
 * via `cleo orchestrate spawn` / `cleo worktree create`. The sentinel index
 * bridges these external worktrees into the canonical SSoT so they surface in
 * `cleo worktree list` and inherit lifecycle hooks.
 *
 * @task T9804
 */
export interface SentinelWorktreeEntry {
  /** Absolute path to the worktree directory. */
  path: string;
  /** Branch checked out in this worktree (e.g. `feat/T9804-...`). */
  branch: string;
  /**
   * Task ID associated with this worktree, when determinable.
   *
   * For Claude Code Agent worktrees this is extracted from the agent session
   * context; for `manual` entries it is null unless the caller supplies it.
   */
  taskId: string | null;
  /** Source that produced this worktree — see {@link SentinelWorktreeSource}. */
  source: SentinelWorktreeSource;
  /** ISO-8601 timestamp when this entry was added to the sentinel index. */
  adoptedAt: string;
  /** Agent or operator that registered this entry (env `CLEO_AGENT_ID` ?? `'cleo'`). */
  adoptedBy: string;
}

/**
 * The task a branch names: its first word-bounded `T####` token, under any
 * prefix or none (`task/T1-x`, `docs/T14969-cut`, `T5-x`, `me/wip-T7_y`). A
 * token glued to letters or digits (`T12x`, `AT12`) names no task. One rule
 * for `worktree list`, `worktree adopt` and `cleo doctor bindings` (T14165),
 * and the managed post-checkout and commit-msg hooks use the same rule
 * (T14995; before, only `task/`, `feat/`, `fix/`, `test/` and `chore/` counted).
 *
 * @param branch - Git branch name.
 * @returns The task ID, or null when the branch names none.
 * @example
 * ```ts
 * taskIdFromBranch('task/T14165-adopt-readback'); // 'T14165'
 * taskIdFromBranch('docs/T14969-verb-matrix-cut'); // 'T14969'
 * taskIdFromBranch('main'); // null
 * ```
 */
export function taskIdFromBranch(branch: string): string | null {
  const match = branch.match(/(?:^|[^A-Za-z0-9])(T\d+)(?![A-Za-z0-9])/);
  return match ? (match[1] ?? null) : null;
}

/**
 * The task a worktree directory names: `T####` optionally followed by
 * `-<slug>`, the canonical `<cleoHome>/worktrees/<hash>/<taskId>` layout
 * (T14236). Used when the branch names no task (a detached worktree).
 *
 * @param path - Worktree directory path.
 * @returns The task ID, or null when the directory names none.
 * @example
 * ```ts
 * taskIdFromWorktreeDir('/x/worktrees/abc/T14236'); // 'T14236'
 * ```
 */
export function taskIdFromWorktreeDir(path: string): string | null {
  const name =
    path
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ?? '';
  const match = name.match(/^(T\d+)(?:-|$)/);
  return match ? (match[1] ?? null) : null;
}

/**
 * Read the sentinel index from `<projectRoot>/.cleo/worktrees.json`.
 *
 * Returns an empty array when the file does not exist or contains malformed
 * JSON — callers must treat a missing index as an empty one.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param indexPathOverride - Optional override path (testing).
 * @returns Array of {@link SentinelWorktreeEntry} entries.
 */
export function readSentinelIndex(
  projectRoot: string,
  indexPathOverride?: string,
): SentinelWorktreeEntry[] {
  const filePath = indexPathOverride ?? join(projectRoot, WORKTREE_SENTINEL_INDEX_PATH);
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isSentinelEntry);
  } catch {
    // File not found or malformed JSON — treat as empty.
    return [];
  }
}

/**
 * Write the sentinel index to `<projectRoot>/.cleo/worktrees.json`.
 *
 * The write is not atomic across processes (no lock file). For CLEO's usage
 * pattern (low-frequency, sequential adopt calls) this is sufficient.
 * Errors are swallowed and logged at warn level — the index is advisory.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param entries - Full replacement array of {@link SentinelWorktreeEntry} entries.
 * @param indexPathOverride - Optional override path (testing).
 */
export function writeSentinelIndex(
  projectRoot: string,
  entries: SentinelWorktreeEntry[],
  indexPathOverride?: string,
): void {
  const filePath = indexPathOverride ?? join(projectRoot, WORKTREE_SENTINEL_INDEX_PATH);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(entries, null, 2)}\n`, { encoding: 'utf-8' });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Failed to write worktree sentinel index',
    );
  }
}

/**
 * Upsert an entry in the sentinel index.
 *
 * If an entry with the same `path` already exists it is replaced in-place.
 * Otherwise the entry is appended.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param entry - The entry to upsert.
 * @param indexPathOverride - Optional override path (testing).
 * @returns `true` if the entry was newly inserted, `false` if it replaced an existing one.
 */
export function upsertSentinelEntry(
  projectRoot: string,
  entry: SentinelWorktreeEntry,
  indexPathOverride?: string,
): boolean {
  const existing = readSentinelIndex(projectRoot, indexPathOverride);
  const idx = existing.findIndex((e) => e.path === entry.path);
  const isNew = idx === -1;
  if (isNew) {
    existing.push(entry);
  } else {
    existing[idx] = entry;
  }
  writeSentinelIndex(projectRoot, existing, indexPathOverride);
  return isNew;
}

/**
 * Resolve the absolute path for the sentinel index file.
 *
 * This is the local T9804 implementation. Replace with
 * `resolveWorktreeIndexPath` from `@cleocode/paths` once T9802 ships.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns Absolute path to the sentinel index JSON file.
 */
export function resolveWorktreeIndexPath(projectRoot: string): string {
  return join(projectRoot, WORKTREE_SENTINEL_INDEX_PATH);
}

// ---------------------------------------------------------------------------
// Type guard
// ---------------------------------------------------------------------------

/**
 * Type guard — true iff `v` matches the shape of a {@link SentinelWorktreeEntry}.
 *
 * @internal
 */
function isSentinelEntry(v: unknown): v is SentinelWorktreeEntry {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o['path'] === 'string' &&
    typeof o['branch'] === 'string' &&
    (o['taskId'] === null || typeof o['taskId'] === 'string') &&
    typeof o['source'] === 'string' &&
    typeof o['adoptedAt'] === 'string' &&
    typeof o['adoptedBy'] === 'string'
  );
}

// ---------------------------------------------------------------------------
// Binding-only read (T15084): which task each checkout belongs to, from git's
// registered worktrees and this index alone. Lives here, beside the task-id
// rules, so `cleo worktree list --bindings` loads no store, no disposal
// engine and no module the full listing does not already load.
// ---------------------------------------------------------------------------

/**
 * One row of porcelain output from `git worktree list --porcelain`.
 *
 * @internal
 */
export interface PorcelainEntry {
  path: string;
  branch: string;
  locked: boolean;
  /** The worktree's own HEAD commit, or null when git did not report one (T14236). */
  head: string | null;
}

/**
 * The worktrees git has registered for `projectRoot`, read through the
 * `@cleocode/worktree` facade's light locate subpath (T10866). A detached
 * worktree reports branch `'HEAD'` so downstream filters see something
 * deterministic (detached worktrees yield `taskId=null`); a bare repository
 * entry is skipped.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns One row per registered worktree.
 * @throws Error when git cannot list the worktrees.
 */
export function enumerateWorktrees(projectRoot: string): PorcelainEntry[] {
  return readWorktreePorcelain(projectRoot)
    .filter((entry) => entry.bare !== true)
    .map((entry) => ({
      path: entry.path,
      branch: entry.branch ?? 'HEAD',
      locked: entry.locked,
      head: entry.head ?? null,
    }));
}

/**
 * The task a worktree names: its branch, else its directory (T14236).
 *
 * @param branch - The checked-out branch (`'HEAD'` when detached).
 * @param path - The worktree directory.
 * @returns The task ID, or null when neither names one.
 */
export function worktreeTaskId(branch: string, path: string): string | null {
  return taskIdFromBranch(branch) ?? taskIdFromWorktreeDir(path);
}

/**
 * Every worktree's binding, in {@link listWorktrees}' order and with its
 * values: git's registered worktrees, then sentinel-index entries git does
 * not list (T9804). The task adopt recorded for a path wins over the one its
 * branch or directory names (T14165).
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns Path, branch and task of each worktree.
 * @throws Error when git cannot list the worktrees.
 * @task T15084
 */
export function listWorktreeBindings(projectRoot: string): WorktreeBinding[] {
  const sentinel = readSentinelIndex(projectRoot);
  const adopted = new Map(sentinel.map((entry) => [entry.path, entry]));
  const rows: WorktreeBinding[] = enumerateWorktrees(projectRoot).map((entry) => ({
    path: entry.path,
    branch: entry.branch,
    taskId: adopted.get(entry.path)?.taskId ?? worktreeTaskId(entry.branch, entry.path),
  }));
  const listed = new Set(rows.map((row) => row.path));
  for (const entry of sentinel) {
    if (listed.has(entry.path)) continue;
    rows.push({
      path: entry.path,
      branch: entry.branch,
      taskId: entry.taskId ?? worktreeTaskId(entry.branch, entry.path),
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Who made each worktree (T16296), from the lifecycle log and this index.
// Beside the binding read for the same reason: the lead board and the fast
// listing load no further module for it.
// ---------------------------------------------------------------------------

/** Rows that say where a worktree came from, or that it is gone. */
const RECORD_ROW = /"action":"(?:create|adopt|discover|destroy|prune)"/;

/** Slack for a row's time against the checkout's own (the hook writes whole seconds). */
const BIRTH_SLACK_MS = 60_000;

/** The newest lifecycle row per path, dropped once the path was removed. */
function readWorktreeRecords(projectRoot: string): Map<string, WorktreeRecord> {
  const records = new Map<string, WorktreeRecord>();
  let text: string;
  try {
    text = readFileSync(join(projectRoot, WORKTREE_LIFECYCLE_AUDIT_FILE), 'utf-8');
  } catch {
    return records;
  }
  const str = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;
  for (const line of text.split('\n')) {
    if (!RECORD_ROW.test(line)) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a torn line
    }
    const path = str(row['xdgPath']) ?? str(row['target']);
    const at = str(row['timestamp']) ?? str(row['ts']);
    if (row['success'] === false || path === undefined || at === undefined) continue;
    const via = row['action'];
    if (via !== 'create' && via !== 'adopt' && via !== 'discover') {
      records.delete(path);
      continue;
    }
    const actor = str(row['actor']) ?? str(row['agentId']);
    const sessionId = str(row['sessionId']);
    const conversation = str(row['conversation']);
    records.set(path, {
      via,
      at,
      actor: actor === undefined || actor === 'unknown' ? null : actor,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(conversation !== undefined ? { conversation } : {}),
    });
  }
  return records;
}

/** When git made the linked worktree at `path` (its admin directory's birth), or null. */
function worktreeBornMs(path: string): number | null {
  try {
    const gitdir = readFileSync(join(path, '.git'), 'utf-8').match(/^gitdir: (.+)$/m)?.[1];
    const born = gitdir ? statSync(resolve(path, gitdir)).birthtimeMs : 0;
    return born > 0 ? born : null;
  } catch {
    return null; // gone, or a filesystem without birth times
  }
}

/**
 * A reader of who made each linked worktree and what is still unknown about it
 * (T16296). The lifecycle log is read once; a row older than the checkout
 * itself is about an earlier worktree at that path and is ignored. An adoption
 * only the sentinel index holds counts as a record.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param sentinel - The sentinel index, when the caller already read it.
 * @returns `(path, taskId)` → `record` when there is one, `unexplained` when something is unknown.
 * @example
 * ```ts
 * const explain = worktreeRecordReader('/repo');
 * explain('/wt/T1', 'T1'); // { unexplained: ['maker-unknown'] } after an unrecorded git worktree add
 * ```
 * @task T16296
 */
export function worktreeRecordReader(
  projectRoot: string,
  sentinel: readonly SentinelWorktreeEntry[] = readSentinelIndex(projectRoot),
): (path: string, taskId: string | null) => Pick<WorktreeInfo, 'record' | 'unexplained'> {
  const records = readWorktreeRecords(projectRoot);
  const adopted = new Map(sentinel.map((entry) => [entry.path, entry]));
  return (path, taskId) => {
    const born = worktreeBornMs(path);
    const current = (at: string): boolean =>
      born === null || !(Date.parse(at) < born - BIRTH_SLACK_MS);
    const logged = records.get(path);
    const entry = adopted.get(path);
    const record: WorktreeRecord | undefined =
      logged && current(logged.at)
        ? logged
        : entry && current(entry.adoptedAt)
          ? { via: 'adopt', at: entry.adoptedAt, actor: entry.adoptedBy }
          : undefined;
    const makerKnown =
      record !== undefined &&
      (record.via !== 'discover' ||
        record.actor !== null ||
        record.sessionId !== undefined ||
        record.conversation !== undefined);
    const unexplained: WorktreeUnexplainedReason[] = [
      ...(makerKnown ? [] : (['maker-unknown'] as const)),
      ...(taskId === null ? (['no-task'] as const) : []),
    ];
    return {
      ...(record ? { record } : {}),
      ...(unexplained.length > 0 ? { unexplained } : {}),
    };
  };
}
