/**
 * Goals the owner set with `/goal` in Codex, read from its databases (T16652).
 *
 * Codex keeps one row per thread, which every turn updates in place. Its databases are
 * never opened: even a reader would write into the shared-memory file beside them. A
 * private copy is read instead and removed at once.
 *
 * @module @cleocode/core/goal/codex-goal
 * @task T16652
 */

import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { GoalRunCopy } from '@cleocode/contracts';
import { allocateScratch, codexHome, releaseScratch } from '../paths.js';
import type { HarnessGoal } from './harness-goal.js';
import { placeOf } from './harness-place.js';

type Env = Readonly<Record<string, string | undefined>>;

/** Copies tried while Codex writes, before the read is given up. */
const COPY_TRIES = 5;

/** shortcut: a larger database with its journal is not copied, the read says so; raise it when one is. */
export const COPY_LIMIT_BYTES = 256 * 1024 * 1024;

/** The goal of one Codex thread, as Codex has it now. */
export interface CodexGoalRow {
  /** The Codex session. */
  readonly threadId: string;
  /** The owner's full text. */
  readonly text: string;
  /** Codex's own state. */
  readonly status: string;
  /** Most tokens the goal may use, `null` without a limit. */
  readonly tokenBudget: number | null;
  /** Tokens used. */
  readonly tokensUsed: number;
  /** Seconds worked. */
  readonly secondsUsed: number;
  /** When it was set, epoch milliseconds. */
  readonly createdAt: number;
  /** When a turn last changed it, epoch milliseconds. */
  readonly updatedAt: number;
}

/** What is known of a Codex thread that has or had a goal. */
interface Thread {
  /** Whether it works in this project; `null` while its folder does not say. */
  readonly own: boolean | null;
  /** The folder it works in. */
  readonly cwd: string;
  /** The `origin` of its repository, as Codex noted it. */
  readonly origin: string | null;
  /** Its session file. */
  readonly file: string;
}

/** What was read of one place with databases, for one store file. */
interface Seen {
  readonly store: string;
  /** The goal database then; empty when it must be read again. */
  readonly stamp: string;
  /** The thread database when it lacked a thread that has a goal. */
  readonly lacking?: string;
  readonly threads: Readonly<Record<string, Thread>>;
  /** State of each goal of this project the store holds, by thread. */
  readonly goals: Readonly<Record<string, string>>;
  /** State of each file those goals point to. Missing when an older CLEO read them (T16689). */
  readonly pasted?: Readonly<Record<string, string>>;
}

const cacheFile = (root: string): string => join(root, '.cleo', 'cache', 'codex-goals.json');

function loadSeen(root: string): Record<string, Seen> {
  try {
    return JSON.parse(readFileSync(cacheFile(root), 'utf8'));
  } catch {
    return {};
  }
}

/** Record what was read. A lost entry only means that it is read again. */
function saveSeen(root: string, home: string, seen: Seen): void {
  const file = cacheFile(root);
  mkdirSync(dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.tmp`;
  writeFileSync(pending, JSON.stringify({ ...loadSeen(root), [home]: seen }));
  renameSync(pending, file);
}

/**
 * Where Codex keeps its databases. `sqlite_home` in its settings or `CODEX_SQLITE_HOME`
 * can put them away from its home: Orca gives each account a home of its own and lets
 * all of them share one place. The usual place is read too, for sessions that were
 * started from elsewhere. Only that one setting is read.
 */
function databaseHomes(env: Env): string[] {
  const placesOf = (home: string, named?: string): string[] => {
    const elsewhere = [settingOf(join(home, 'config.toml')), named].flatMap((path) => path || []);
    // A database left behind in a home that no longer keeps it is an old state.
    return elsewhere.length > 0 ? elsewhere : [home];
  };
  const places = [
    ...placesOf(codexHome(env), env.CODEX_SQLITE_HOME),
    ...placesOf(codexHome({ HOME: env.HOME })),
  ];
  const real = places.flatMap((place) => (existsSync(place) ? [realpathSync(place)] : []));
  return [...new Set(real)];
}

/** The `sqlite_home` of a settings file of Codex; it stands before the first table. */
function settingOf(config: string): string | undefined {
  if (!existsSync(config)) return undefined;
  const [top = ''] = readFileSync(config, 'utf8').split(/^\s*\[/m);
  const value = /^\s*sqlite_home\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/m.exec(top);
  if (value?.[1] !== undefined) return JSON.parse(`"${value[1]}"`);
  return value?.[2];
}

/** The newest database of a kind: Codex numbers them when it changes their layout. */
function newestDatabase(home: string, kind: 'goals' | 'state'): string | null {
  const pattern = new RegExp(`^${kind}_(\\d+)\\.sqlite$`);
  const found = (existsSync(home) ? readdirSync(home) : [])
    .flatMap((name) => {
      const number = pattern.exec(name)?.[1];
      return number ? [{ name, number: Number(number) }] : [];
    })
    .sort((a, b) => b.number - a.number)[0];
  return found ? join(home, found.name) : null;
}

/**
 * The files of Codex that hold words of a goal (T16689). Its app writes `pasted text file:
 * <path>. Read this file before continuing.`, its terminal `Read the Codex goal objective file
 * at <path> before continuing.` Only files in the folder it keeps for them count.
 *
 * @param text - The goal as Codex has it.
 * @returns Their paths in the order the goal names them, each once.
 */
export function pastedPaths(text: string): string[] {
  const named =
    /(?:: |\bat |, |^)((?:\/|[A-Za-z]:\\)(?:(?![\\/]attachments[\\/]|: |, \/)[^\n])*[\\/]attachments[\\/][0-9a-f]{8}-[0-9a-f-]{27}[\\/][^\\/\n]+?\.(?:txt|md))(?![\w-])/gm;
  return [...new Set([...text.matchAll(named)].flatMap(([, path]) => path ?? []))];
}

/** Changes when a file is written, goes or comes back. */
function pastedState(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.size}:${stat.mtimeMs}` : '-';
}

/** Changes whenever Codex writes the database. */
function stampOf(database: string): string {
  return ['', '-wal']
    .map((suffix) => {
      const stat = statSync(`${database}${suffix}`, { bigint: true, throwIfNoEntry: false });
      return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : '-';
    })
    .join('|');
}

/**
 * Read a database of Codex from a private copy. Codex can write between the two copies,
 * so they count only when neither file changed meanwhile.
 */
function readCopy<T>(database: string, read: (db: DatabaseSync) => T): T {
  const bytes = ['', '-wal'].reduce(
    (sum, suffix) => sum + (statSync(`${database}${suffix}`, { throwIfNoEntry: false })?.size ?? 0),
    0,
  );
  if (bytes > COPY_LIMIT_BYTES)
    // @sync-invariant none:local-only a read of files of another program; nothing is written
    throw new Error(
      `${database} was not read: it has ${bytes} bytes, more than the ${COPY_LIMIT_BYTES} CLEO copies`,
    );
  const dir = allocateScratch({ owner: 'goal/codex-goal', purpose: 'read' });
  try {
    const copy = join(dir, 'copy.sqlite');
    for (let tries = 0; ; tries++) {
      // A journal left from an earlier try would put old pages over a newer database.
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${copy}${suffix}`, { force: true });
      const before = stampOf(database);
      try {
        for (const suffix of ['', '-wal'])
          if (existsSync(`${database}${suffix}`))
            copyFileSync(`${database}${suffix}`, `${copy}${suffix}`, constants.COPYFILE_FICLONE);
        if (stampOf(database) === before) break;
      } catch (error) {
        // Codex removes the journal when its last session closes.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      // @sync-invariant none:local-only a read of files of another program; nothing is written
      if (tries === COPY_TRIES) throw new Error(`Codex kept writing ${database}`);
    }
    // node:sqlite is a CJS-only built-in.
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const db = new sqlite.DatabaseSync(copy); // db-open-allowed: private copy of a file of Codex, not a CLEO store
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    releaseScratch(dir);
  }
}

function readGoals(database: string): CodexGoalRow[] {
  return readCopy(database, (db) =>
    db
      .prepare('SELECT * FROM thread_goals')
      .all()
      .map((row) => ({
        threadId: String(row['thread_id']),
        text: String(row['objective']),
        status: String(row['status']),
        tokenBudget: row['token_budget'] == null ? null : Number(row['token_budget']),
        tokensUsed: Number(row['tokens_used']),
        secondsUsed: Number(row['time_used_seconds']),
        createdAt: Number(row['created_at_ms']),
        updatedAt: Number(row['updated_at_ms']),
      })),
  );
}

/** The threads of these ids; one Codex does not know, such as a deleted one, is missing. */
function lookUp(root: string, database: string, ids: readonly string[]): Record<string, Thread> {
  return readCopy(database, (db) => {
    const find = db.prepare('SELECT * FROM threads WHERE id = ?');
    return Object.fromEntries(
      ids.flatMap((id) => {
        const row = find.get(id);
        if (!row) return [];
        const cwd = String(row['cwd']);
        const origin = row['git_origin_url'] == null ? null : String(row['git_origin_url']);
        const own = placeOf(root, { cwd, origin });
        return [[id, { own, cwd, origin, file: String(row['rollout_path']) }]];
      }),
    );
  });
}

/** What Codex holds for a project that the store has not seen. */
export interface UnreadCodexGoals {
  /** Goals of the project that are new or changed. */
  readonly rows: readonly CodexGoalRow[];
  /** Threads of the project that had a goal and have none now. */
  readonly cleared: readonly string[];
  /** Goals the store holds may lack words Codex keeps in files: an older CLEO stored them (T16689). */
  readonly wordsDue: boolean;
  /** One line for the owner when files of Codex could not be read, else `null`. */
  readonly problem: string | null;
  /** Record what was read as stored. Call it only after the commit. */
  readonly stored: () => void;
}

/**
 * The goals set in Codex that the store has not seen. While Codex wrote nothing, only
 * file times are read. Never throws: what cannot be read is said in `problem`.
 *
 * @param root - Real path of the project root.
 * @param store - The store file; what another one holds counts as unread.
 * @param env - Environment that says where Codex keeps its files.
 * @returns What is new. Without rows and cleared threads, there is nothing to store.
 */
export function unreadCodexGoals(
  root: string,
  store: string,
  env: Env = process.env,
): UnreadCodexGoals {
  const rows = new Map<string, CodexGoalRow>();
  const cleared: { readonly id: string; readonly home: string }[] = [];
  const homes: string[] = [];
  const saves: (() => void)[] = [];
  let wordsDue = false;
  const problems: string[] = [];
  const attempt = <T>(read: () => T): T | null => {
    try {
      return read();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
      return null;
    }
  };
  homes.push(...(attempt(() => databaseHomes(env)) ?? []));
  for (const home of homes) {
    const found = attempt(() => unreadIn(root, home, store));
    if (!found) continue;
    if (found.problem) problems.push(found.problem);
    wordsDue ||= found.wordsDue;
    for (const row of found.rows)
      if (row.updatedAt >= (rows.get(row.threadId)?.updatedAt ?? 0)) rows.set(row.threadId, row);
    cleared.push(...found.cleared.map((id) => ({ id, home })));
    saves.push(found.stored);
  }
  return {
    rows: [...rows.values()],
    // Another place can still have the goal of a thread that is gone from this one.
    cleared: cleared
      .filter(({ id }) => !rows.has(id))
      .filter(({ id, home }) => !homes.some((o) => o !== home && loadSeen(root)[o]?.goals[id]))
      .map(({ id }) => id),
    wordsDue,
    problem: problems.length > 0 ? `Codex goals could not be read: ${problems.join('; ')}` : null,
    stored: () => {
      for (const save of saves) save();
    },
  };
}

/**
 * Whether a copy has anything to store of what was read.
 *
 * @param unread - From {@link unreadCodexGoals}.
 * @returns `false` when the store has it all.
 */
export const hasNews = ({ rows, cleared, wordsDue }: UnreadCodexGoals): boolean =>
  rows.length + cleared.length > 0 || wordsDue;

/** {@link unreadCodexGoals} for one place with databases; `null` when nothing is new. */
function unreadIn(root: string, home: string, store: string): UnreadCodexGoals | null {
  const database = newestDatabase(home, 'goals');
  if (!database) return null;
  const stamp = stampOf(database);
  const threadsAt = newestDatabase(home, 'state');
  const threadStamp = threadsAt ? stampOf(threadsAt) : '';
  const saved = loadSeen(root)[home];
  const undecided = Object.entries(saved?.threads ?? {}).filter(([, { own }]) => own === null);
  if (
    saved?.store === store &&
    saved.stamp === stamp &&
    (saved.lacking === undefined || saved.lacking === threadStamp) &&
    saved.pasted !== undefined &&
    Object.entries(saved.pasted).every(([path, state]) => pastedState(path) === state) &&
    undecided.every(([, thread]) => placeOf(root, thread) === null)
  )
    return null;

  const all = readGoals(database);
  const threads: Record<string, Thread> = { ...saved?.threads };
  for (const [id, thread] of undecided) threads[id] = { ...thread, own: placeOf(root, thread) };
  const missing = () => all.map(({ threadId }) => threadId).filter((id) => !threads[id]);
  let problem: string | null = null;
  if (missing().length > 0) {
    // Without the folder of a session, its goal belongs to no project.
    try {
      // @sync-invariant none:local-only a read of files of another program; nothing is written
      if (!threadsAt) throw new Error(`${home} has goals, but no database of its sessions`);
      Object.assign(threads, lookUp(root, threadsAt, missing()));
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
  }
  const held = saved?.store === store ? saved.goals : {};
  const mine = all.filter(({ threadId }) => threads[threadId]?.own);
  const goals = Object.fromEntries(
    mine.map(({ threadId, text, status, updatedAt }) => [
      threadId,
      `${status}:${updatedAt}:${digestOf(text)}`,
    ]),
  );
  const pasted = Object.fromEntries(
    mine.flatMap(({ text }) => pastedPaths(text)).map((path) => [path, pastedState(path)]),
  );
  const rows = mine.filter(
    ({ threadId, text }) =>
      held[threadId] !== goals[threadId] ||
      pastedPaths(text).some((path) => saved?.pasted?.[path] !== pasted[path]),
  );
  const cleared = Object.keys(held).filter((id) => !goals[id]);
  const stored = (): void =>
    saveSeen(root, home, {
      store,
      // A problem is said again by the next read.
      stamp: problem === null ? stamp : '',
      ...(missing().length > 0 && { lacking: threadStamp }),
      threads,
      goals,
      pasted,
    });
  // Also those Codex has replaced since, which no row here speaks for.
  const wordsDue = saved !== undefined && (saved.store !== store || saved.pasted === undefined);
  if (rows.length === 0 && cleared.length === 0 && !wordsDue) {
    stored();
    return problem === null ? null : { rows, cleared, wordsDue, problem, stored };
  }
  return { rows, cleared, wordsDue, problem, stored };
}

/**
 * When a Codex session last wrote anything: its session file grows during a long turn.
 *
 * @param root - Real path of the project root.
 * @param threadId - The Codex session.
 * @returns Epoch milliseconds, 0 when its file is not known or was packed away.
 */
export function codexActiveAt(root: string, threadId: string): number {
  return Math.max(
    0,
    ...Object.values(loadSeen(root)).map(({ threads }) => {
      const file = threads[threadId]?.file;
      return (file && statSync(file, { throwIfNoEntry: false })?.mtimeMs) || 0;
    }),
  );
}

const digestOf = (text: string): string =>
  createHash('sha256').update(text).digest('hex').slice(0, 12);

/** CLEO's word for a state of Codex. One it does not know is kept as it is. */
const RUN_STATES: Readonly<Record<string, string>> = {
  active: 'running',
  usage_limited: 'paused',
};

/**
 * The goals of a project after what Codex holds now. A thread has one goal: a new text
 * replaces the one before. Reading the same rows twice changes nothing.
 *
 * A goal Codex no longer has was cleared, and the row does not say by whom, so it stays
 * open until somebody ends it. `cleo goal end` holds until the owner sets the goal again.
 *
 * @param unread - What the store has not seen.
 * @param before - The Codex goals the store holds.
 * @returns The goals that are new or changed.
 */
export function codexGoalsAfter(
  { rows, cleared }: Pick<UnreadCodexGoals, 'rows' | 'cleared'>,
  before: readonly HarnessGoal[],
): HarnessGoal[] {
  const after: HarnessGoal[] = [];
  const closed = ['complete', 'superseded'];
  for (const row of rows) {
    const { threadId, text, status, createdAt, updatedAt } = row;
    const id = `codex:${threadId}:${digestOf(text)}`;
    for (const other of before)
      if (other.sessionId === threadId && other.id !== id && !closed.includes(other.run.status))
        after.push({ ...other, run: { ...other.run, status: 'superseded' } });
    const ended = before.find((goal) => goal.id === id)?.run.ended;
    const run: GoalRunCopy = {
      status: RUN_STATES[status] ?? status,
      engineRevision: 0,
      turn: 0,
      harness: 'codex',
      harnessSessionId: threadId,
      criteria: [],
      next: status === 'usage_limited' ? 'the usage limit of the account was reached' : null,
      startedAt: createdAt,
      updatedAt,
      endedBy: null,
      usage: {
        tokenBudget: row.tokenBudget,
        tokensUsed: row.tokensUsed,
        secondsUsed: row.secondsUsed,
      },
      ...(ended && createdAt <= ended.at && { ended }),
    };
    after.push({ id, sessionId: threadId, text, run });
  }
  for (const goal of before)
    if (cleared.includes(goal.sessionId) && ![...closed, 'aborted'].includes(goal.run.status))
      after.push({ ...goal, run: { ...goal.run, status: 'aborted', endedBy: 'unknown' } });
  return after;
}
