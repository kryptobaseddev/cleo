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
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { GoalRunCopy } from '@cleocode/contracts';
import { isWithin } from '../nexus/stored-roots.js';
import { allocateScratch, codexHome, releaseScratch } from '../paths.js';
import { resolveStoreOwnerRoot } from '../project-scope.js';
import type { HarnessGoal } from './harness-goal.js';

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
  /** Whether it works in this project. */
  readonly own: boolean;
  /** Its session file. */
  readonly file: string;
}

/** What was read of one Codex home, for one store file. */
interface Seen {
  readonly store: string;
  readonly stamp: string;
  readonly threads: Readonly<Record<string, Thread>>;
  /** State of each goal of this project the store holds, by thread. */
  readonly goals: Readonly<Record<string, string>>;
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
      const before = stampOf(database);
      for (const suffix of ['', '-wal'])
        if (existsSync(`${database}${suffix}`))
          copyFileSync(`${database}${suffix}`, `${copy}${suffix}`, constants.COPYFILE_FICLONE);
      if (stampOf(database) === before) break;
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

/** Whether a directory belongs to the project, also from one of its worktrees. */
function belongsTo(root: string, cwd: string): boolean {
  if (!existsSync(cwd)) return isWithin(root, cwd);
  const home = realpathSync(resolveStoreOwnerRoot(root));
  for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.cleo'))) {
      try {
        return realpathSync(resolveStoreOwnerRoot(dir)) === home;
      } catch {
        // A worktree whose project is gone belongs to nobody.
        return false;
      }
    }
    if (dir === dirname(dir)) return false;
  }
}

/** Where the threads work that were not looked up before. */
function lookUp(root: string, home: string, ids: readonly string[]): Record<string, Thread> {
  const database = ids.length > 0 ? newestDatabase(home, 'state') : null;
  if (!database) return {};
  return readCopy(database, (db) => {
    const find = db.prepare('SELECT cwd, rollout_path FROM threads WHERE id = ?');
    return Object.fromEntries(
      ids.flatMap((id) => {
        const row = find.get(id);
        if (!row) return [];
        const file = String(row['rollout_path']);
        return [[id, { own: belongsTo(root, String(row['cwd'])), file }]];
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
  const cleared: string[] = [];
  const saves: (() => void)[] = [];
  const problems: string[] = [];
  const attempt = <T>(read: () => T): T | null => {
    try {
      return read();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
      return null;
    }
  };
  for (const home of attempt(() => databaseHomes(env)) ?? []) {
    const found = attempt(() => unreadIn(root, home, store));
    if (!found) continue;
    for (const row of found.rows)
      if (row.updatedAt >= (rows.get(row.threadId)?.updatedAt ?? 0)) rows.set(row.threadId, row);
    cleared.push(...found.cleared);
    saves.push(found.stored);
  }
  return {
    rows: [...rows.values()],
    cleared: cleared.filter((id) => !rows.has(id)),
    problem: problems.length > 0 ? `Codex goals could not be read: ${problems.join('; ')}` : null,
    stored: () => {
      for (const save of saves) save();
    },
  };
}

/** {@link unreadCodexGoals} for one place with databases; `null` when nothing is new. */
function unreadIn(
  root: string,
  home: string,
  store: string,
): Omit<UnreadCodexGoals, 'problem'> | null {
  const database = newestDatabase(home, 'goals');
  if (!database) return null;
  const stamp = stampOf(database);
  const saved = loadSeen(root)[home];
  if (saved?.store === store && saved.stamp === stamp) return null;

  const all = readGoals(database);
  const known = saved?.threads ?? {};
  const unknown = all.map(({ threadId }) => threadId).filter((id) => !known[id]);
  const threads = { ...known, ...lookUp(root, home, unknown) };
  const held = saved?.store === store ? saved.goals : {};
  const mine = all.filter(({ threadId }) => threads[threadId]?.own);
  const goals = Object.fromEntries(
    mine.map(({ threadId, text, status, updatedAt }) => [
      threadId,
      `${status}:${updatedAt}:${digestOf(text)}`,
    ]),
  );
  const rows = mine.filter(({ threadId }) => held[threadId] !== goals[threadId]);
  const cleared = Object.keys(held).filter((id) => !goals[id]);
  // A thread Codex does not know yet is looked for again.
  const complete = unknown.every((id) => threads[id]);
  const stored = (): void =>
    saveSeen(root, home, { store, stamp: complete ? stamp : '', threads, goals });
  if (rows.length === 0 && cleared.length === 0) {
    stored();
    return null;
  }
  return { rows, cleared, stored };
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
