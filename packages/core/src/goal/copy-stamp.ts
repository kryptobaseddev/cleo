/**
 * What changed among a project's goal folders since the store last copied them
 * (T16589). The end-of-turn hook asks this on every turn, so it only reads file
 * times: no store, no runtime.
 *
 * @module @cleocode/core/goal/copy-stamp
 * @task T16589
 */

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import { isWithin } from '../nexus/stored-roots.js';
import { claudeSessionFolder, resolveStoreCleoDir } from '../paths.js';
import { withoutWorktreeScope } from '../project-scope.js';
import { archiveDirectories, draftDirectories, GOAL_ID } from './draft-paths.js';
import {
  type GoalRecordLine,
  loadMarks,
  markRead,
  readGoalRecords,
  readTail,
  TAIL_BYTES,
} from './harness-goal.js';

type Env = Readonly<Record<string, string | undefined>>;

/** shortcut: a session file the end-of-turn hook never saw counts for a week; raise it when one is missed. */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** A copy that has not refreshed its lock for this long is dead. Longer than one export may take. */
export const GOAL_COPY_LOCK_STALE_MS = 90_000;

const WORKER_SPECIFIER = '@cleocode/core/goal/copy-entry.js';

/** One goal folder and what its files looked like. */
export interface GoalFolder {
  /** The goal's name. */
  readonly slug: string;
  /** Path from the project root. */
  readonly dir: string;
  /** Changes whenever the runtime writes the goal. */
  readonly stamp: string;
}

/** What the last finished copy left for one folder. */
export interface CopiedGoal {
  /** The folder's stamp at that time. */
  readonly stamp: string;
  /** What the stored copy lacks or keeps apart, for people. */
  readonly gap?: string;
}

/** Target of the lock that lets one process at a time copy a project's goals. */
export const goalCopyLock = (root: string): string => join(resolveStoreCleoDir(root), 'goal-copy');

const stampFile = (root: string): string => join(root, '.cleo', 'cache', 'goal-copy.json');

/** Size and time of one path; the folder of a run changes when evidence is added. */
function mark(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.size}:${stat.mtimeMs}` : '-';
}

function stampOf(dir: string): string {
  const evidence = join(dir, 'evidence');
  const runs = existsSync(evidence) ? readdirSync(evidence).sort() : [];
  return [
    ...['run.json', 'goal.yaml', 'ledger.jsonl', 'decisions.jsonl', 'evidence'].map((name) =>
      mark(join(dir, name)),
    ),
    ...runs.map((name) => `${name}=${mark(join(evidence, name))}`),
  ].join('|');
}

/**
 * Every goal folder of a project, live stores before archives.
 *
 * @param root - Real path of the project root.
 * @returns The folders the runtime reads as goals.
 */
export async function goalFolders(root: string): Promise<GoalFolder[]> {
  const folders: GoalFolder[] = [];
  const stores = [...(await draftDirectories(root)), ...(await archiveDirectories(root))];
  for (const store of new Set(stores)) {
    if (!existsSync(store) || !isWithin(root, realpathSync(store))) continue;
    for (const entry of readdirSync(store, { withFileTypes: true })) {
      const dir = join(store, entry.name);
      if (!entry.isDirectory() || !GOAL_ID.test(entry.name)) continue;
      if (!existsSync(join(dir, 'goal.yaml'))) continue;
      folders.push({ slug: entry.name, dir: relative(root, dir), stamp: stampOf(dir) });
    }
  }
  return folders;
}

/** The store file itself: a restored backup is another file, so every goal counts as changed. */
export function storeMark(root: string): string {
  const stat = statSync(join(resolveStoreCleoDir(root), 'cleo.db'), { throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.birthtimeMs}` : '-';
}

/**
 * What the last finished copy left, by folder.
 *
 * @param root - Real path of the project root.
 * @returns Empty when nothing was copied into this store file yet.
 */
export function copiedStamps(root: string): ReadonlyMap<string, CopiedGoal> {
  try {
    const saved: { store?: string; goals?: Record<string, CopiedGoal> } = JSON.parse(
      readFileSync(stampFile(root), 'utf8'),
    );
    return new Map(saved.store === storeMark(root) ? Object.entries(saved.goals ?? {}) : []);
  } catch {
    return new Map();
  }
}

/** Record the folders whose copy is committed. Call it only after the commit. */
export function saveCopiedStamps(root: string, goals: ReadonlyMap<string, CopiedGoal>): void {
  const path = stampFile(root);
  mkdirSync(dirname(path), { recursive: true });
  const pending = `${path}.${process.pid}.tmp`;
  writeFileSync(
    pending,
    JSON.stringify({ store: storeMark(root), goals: Object.fromEntries(goals) }),
  );
  renameSync(pending, path);
}

/** One session file with goal records the store has not seen, or with more unread than was looked at. */
export interface UnreadGoals {
  /** The session file. */
  readonly path: string;
  /** The harness session. */
  readonly sessionId: string;
  /** Its unread goal records, oldest first. Empty when only the end of the file was read. */
  readonly records: readonly GoalRecordLine[];
}

/** The session files of a project: those a turn end named, and the recent ones in Claude Code's folder. */
function sessionFiles(root: string, env: Env): string[] {
  const folder = claudeSessionFolder(root, env);
  const recent = existsSync(folder)
    ? readdirSync(folder)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => join(folder, name))
        .filter((path) => statSync(path).mtimeMs > Date.now() - RECENT_MS)
    : [];
  return [...new Set([...Object.keys(loadMarks(root).read), ...recent])].filter((path) =>
    existsSync(path),
  );
}

/**
 * The session files with goal records the store has not seen. A file without any is
 * marked as read, but never past lines nobody looked at.
 *
 * @param root - Project root.
 * @param store - The store file; what another one holds counts as unread.
 * @param whole - Read all that is unread, not only the end of each file.
 * @param env - Environment that says where Claude Code keeps its files.
 * @param limit - Most of the end of a file that is read when `whole` is not set.
 * @returns One entry per session file with such records, or that must be read whole, with the offset read up to.
 */
export function unreadGoals(
  root: string,
  store: string,
  whole = false,
  env: Env = process.env,
  limit = TAIL_BYTES,
): (UnreadGoals & { readonly end: number })[] {
  const marks = loadMarks(root);
  return sessionFiles(root, env).flatMap((path) => {
    const offset = marks.store === store ? (marks.read[path] ?? 0) : 0;
    const tail = readTail(path, offset, limit);
    if (tail.records.length === 0 && !tail.skipped) {
      if (tail.end !== offset) markRead(root, path, tail.end, store);
      return [];
    }
    const { records, end } = whole ? readGoalRecords(path, offset) : tail;
    return [{ path, sessionId: basename(path, '.jsonl'), records, end }];
  });
}

/**
 * When a session last wrote anything. A long turn writes no goal record, but its file grows.
 *
 * @param root - Project root.
 * @param sessionId - The harness session.
 * @param env - Environment that says where Claude Code keeps its files.
 * @returns Epoch milliseconds, 0 when its file is not found.
 */
export function sessionActiveAt(root: string, sessionId: string, env: Env = process.env): number {
  const name = `${sessionId}.jsonl`;
  const paths = Object.keys(loadMarks(root).read).filter((path) => basename(path) === name);
  return Math.max(
    0,
    ...[...paths, join(claudeSessionFolder(root, env), name)].map(
      (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    ),
  );
}

/** Whether a goal changed since its last finished copy, or one was set in a harness itself. */
async function hasChangedGoal(root: string): Promise<boolean> {
  if (unreadGoals(root, storeMark(root)).length > 0) return true;
  const copied = copiedStamps(root);
  return (await goalFolders(root)).some(({ dir, stamp }) => copied.get(dir)?.stamp !== stamp);
}

/**
 * Bring the stored copy up to date before a backup or a session end, and say in
 * one line what is missing from it. Loads neither store nor runtime when no goal
 * changed.
 *
 * @param projectRoot - Project root.
 * @returns `null` when every goal is stored in full. Never throws.
 */
export async function copyGoalsNow(projectRoot: string): Promise<string | null> {
  try {
    const root = realpathSync(projectRoot);
    const missing: string[] = [];
    if (await hasChangedGoal(root)) {
      const { copyGoals } = await import('./copy.js');
      const results = await copyGoals(root, { wait: true });
      if (results === null) return 'another process was still copying the goals';
      for (const { slug, state, problem } of results)
        if (state === 'failed') missing.push(`${slug}: ${problem}`);
    }
    // A gap found by an earlier copy is still one.
    const copied = copiedStamps(root);
    for (const { slug, dir } of await goalFolders(root)) {
      const gap = copied.get(dir)?.gap;
      if (gap) missing.push(`${slug}: ${gap}`);
    }
    return missing.length > 0 ? missing.join('; ') : null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Copy the project's goals in a process of its own when one changed since the
 * last copy. Starts nothing when none did, or while another copy runs: what that
 * one misses, the next turn end, goal read or `cleo resume` finds.
 *
 * @param projectRoot - Project root.
 * @returns Whether a process was started. Never throws.
 */
export async function copyChangedGoalsInBackground(projectRoot: string): Promise<boolean> {
  try {
    const root = realpathSync(projectRoot);
    return (await hasChangedGoal(root)) && startGoalCopy(root);
  } catch {
    // The copy is a safety net: it never fails the turn, read or resume that asked for it.
    return false;
  }
}

/**
 * Copy the project's goals in a process of its own, unless another copy runs.
 *
 * @param projectRoot - Project root.
 * @returns Whether a process was started. Never throws.
 */
export function startGoalCopy(projectRoot: string): boolean {
  try {
    const root = realpathSync(projectRoot);
    const lock = statSync(`${goalCopyLock(root)}.lock`, { throwIfNoEntry: false });
    if (lock && Date.now() - lock.mtimeMs < GOAL_COPY_LOCK_STALE_MS) return false;
    // Unit tests leave no process behind.
    if (process.env['VITEST'] !== undefined) return false;
    const entry = createRequire(import.meta.url).resolve(WORKER_SPECIFIER);
    const child = spawn(process.execPath, [entry, root], {
      detached: true,
      stdio: 'ignore',
      cwd: root,
      env: withoutWorktreeScope(process.env),
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
