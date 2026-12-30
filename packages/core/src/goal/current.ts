/**
 * The goals of a project that are still open, and the one to show first (T16589).
 *
 * A goal and its run are two things: a goal stays current until it is met, given up
 * or replaced, also when its run is used up. The working files decide the state of
 * a run; the stored copy speaks only where they are gone. A goal that is in two
 * checkouts is open in both: each has its own row, and nothing is joined.
 *
 * @module @cleocode/core/goal/current
 * @task T16589
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  GoalFileCopy,
  GoalHarnessHook,
  GoalKind,
  GoalRunCopy,
  PlanChange,
} from '@cleocode/contracts';
import {
  GOAL_RUN_STATES,
  RESUME_GOAL_BYTES,
  RESUME_GOAL_LINE_BYTES,
} from '@cleocode/contracts/goal-runtime.js';
import type { ResumeGoal } from '@cleocode/contracts/resume.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { shellQuote } from '../lib/shell-quote.js';
import { getLogger } from '../logger.js';
import { goalCheckouts, resolveStoreCleoDir } from '../paths.js';
import { resolveStoreOwnerRoot } from '../project-scope.js';
import { resolveTerminalKeys, TERMINAL_KEY_SOURCES } from '../sessions/terminal-identity.js';
import { tasksGoal, tasksGoalFile } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { goalFolders, goalReadProblems } from './copy-stamp.js';
import { archiveDirectories } from './draft-paths.js';
import {
  GOAL_QUIET_MS,
  goalHarnessHook,
  goalStalledSince,
  isGoalMoving,
  missingGoalHook,
  NO_TURNS,
} from './driver.js';
import { harnessGoals } from './harness-copy.js';
import {
  contractIn,
  endsGoal,
  goalRowId,
  isUnheld,
  minuteOf,
  readRun,
  runCopy,
} from './run-file.js';
import { GOAL_RUNTIME_ABSENT, readGoalTurns, resolveGoalBin } from './runtime.js';
import { goalHarnessOf } from './start-wiring.js';

/** A goal that is not met, given up or replaced, with its newest run. */
export interface OpenGoal {
  /** Its row in the store, also when it is not stored yet. */
  readonly id: string;
  /** The goal's id. */
  readonly slug: string;
  /** Its newest run. */
  readonly runId: string;
  /** Its title. */
  readonly title: string | null;
  /** The run: from the working files, or from the store when they are gone. */
  readonly run: GoalRunCopy;
  /** Checkout that holds, or held, the files. */
  readonly root: string;
  /** Goal folder from `root`. */
  readonly dir: string;
  /**
   * Why the stored copy speaks and not the working files; absent when they do.
   * `interrupted`: a restore was killed half way. `not-here`: the store has no file
   * bytes either. `behind`: the files are at an earlier revision than the copy.
   */
  readonly files?: 'missing' | 'unreadable' | 'interrupted' | 'not-here' | 'behind';
  /** Engine revision of files that are `behind`. */
  readonly diskRevision?: number;
  /** Engine revision of the stored copy, `null` without one. */
  readonly storedRevision: number | null;
  /** Set for a goal of the harness itself, which has no files and no run of the runtime. */
  readonly inHarness?: true;
  /** For such a goal: when its session last wrote anything, epoch milliseconds. */
  readonly activeAt?: number;
  /** For such a goal: the other sessions with the same text, as the list would name them. */
  readonly same?: readonly string[];
  /** The owner's text as the store has it. */
  readonly intent?: string;
  /** The tasks named or proved by the stored contract, even after its folder is lost. */
  readonly tasks?: readonly string[];
}

interface StoredRun {
  readonly id: string;
  readonly slug: string;
  readonly runId: string;
  readonly title: string | null;
  readonly intent: string;
  readonly tasks: readonly string[];
  readonly root: string;
  readonly dir: string;
  readonly run: GoalRunCopy;
  readonly over: boolean;
  readonly hasBytes: boolean;
  /** Its ledger as the store lists it, and the way to its bytes. */
  readonly ledger?: GoalFileCopy & { readonly read: () => Buffer };
}

/**
 * The stored bytes of one file of a goal.
 *
 * @param tx - The store, or a transaction on it.
 * @param id - The `tasks_goal` row.
 * @param path - The file as the row lists it.
 * @returns Its parts joined; empty when the store has none.
 */
export function storedBody(
  tx: Pick<NodeSQLiteDatabase, 'select'>,
  id: string,
  path: string,
): Buffer {
  return Buffer.concat(
    tx
      .select({ body: tasksGoalFile.body })
      .from(tasksGoalFile)
      .where(and(eq(tasksGoalFile.goalId, id), eq(tasksGoalFile.path, path)))
      .orderBy(asc(tasksGoalFile.part))
      .all()
      .map((row) => row.body),
  );
}

/** Every stored run by its row. Without a store, or with one that cannot be read: none. */
async function storedRuns(root: string): Promise<ReadonlyMap<string, StoredRun>> {
  const runs = new Map<string, StoredRun>();
  try {
    if (!existsSync(join(resolveStoreCleoDir(root), 'cleo.db'))) return runs;
    const db = (await getDb(root)) as NodeSQLiteDatabase;
    const rows = db
      .select({
        id: tasksGoal.idempotencyKey,
        kind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`),
        title: tasksGoal.title,
        intent: tasksGoal.intent,
        status: tasksGoal.status,
        run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
        files: jsonbText<GoalFileCopy[] | null>(sql`${tasksGoal.files}`),
      })
      .from(tasksGoal)
      .all();
    const withBytes = new Set(
      db
        .selectDistinct({ id: tasksGoalFile.goalId })
        .from(tasksGoalFile)
        .all()
        .map(({ id }) => id),
    );
    for (const { id, kind, title, intent, status, run, files } of rows) {
      if (kind.kind !== 'contract' || kind.runId === null || run === null) continue;
      const over =
        (status !== 'active' && status !== 'paused') || kind.rootKind.endsWith('archive');
      const { slug, runId, dir } = kind;
      const hasBytes = withBytes.has(id);
      const listed = files?.find(({ path }) => path === 'ledger.jsonl');
      const ledger = listed && { ...listed, read: () => storedBody(db, id, listed.path) };
      const { root: at } = kind;
      runs.set(id, {
        id,
        slug,
        runId,
        title,
        intent,
        tasks: kind.tasks,
        root: at,
        dir,
        run,
        over,
        hasBytes,
        ledger,
      });
    }
  } catch (error) {
    getLogger('goal').warn({ err: error }, 'stored goals not read; the goal files still are');
  }
  return runs;
}

/** A session id without the word Kimi puts before each of its own. */
const ownPart = (sessionId: string): string => sessionId.replace(/^session_/, '');

/** The goals set in a harness itself, as open goals. Without a store that can be read: none. */
async function openInHarness(root: string): Promise<(OpenGoal & { readonly over: boolean })[]> {
  try {
    if (!existsSync(join(resolveStoreCleoDir(root), 'cleo.db'))) return [];
    const goals = await harnessGoals(root);
    // A Codex id starts with the time, so two sessions of one minute begin alike.
    const ids = new Set(goals.map((goal) => ownPart(goal.sessionId)));
    const short = Map.groupBy(ids, (id) => id.slice(0, 8));
    const nameOf = (id: string): string =>
      (short.get(id.slice(0, 8))?.length ?? 0) > 1 ? id : id.slice(0, 8);
    return goals.map(({ id, sessionId, text, run, stored, activeAt, root: at }) => ({
      id,
      slug: `${run.harness}:${nameOf(ownPart(sessionId))}`,
      runId: id.slice(id.lastIndexOf(':') + 1),
      title: text,
      intent: text,
      run,
      root: at,
      dir: '',
      storedRevision: stored ? 0 : null,
      inHarness: true as const,
      activeAt,
      over: endsGoal(run),
    }));
  } catch (error) {
    getLogger('goal').warn({ err: error }, 'goals set in a harness not read');
    return [];
  }
}

/**
 * One entry for the goals of a harness with the same text (T16651): the session that was
 * active last speaks, and names the others. A goal that was met or ended is so in every copy
 * whose session is quiet and recorded nothing of it since: a session that was forked or
 * resumed takes its goal along. A newer goal in one session replaces it in that one only.
 */
function oneEntryPerText<T extends OpenGoal & { readonly over: boolean }>(
  goals: readonly T[],
): T[] {
  const byText = Map.groupBy(
    goals.filter(({ inHarness }) => inHarness),
    ({ title }) => (title ?? '').trim(),
  );
  const kept = new Map<T, readonly string[]>();
  for (const group of byText.values()) {
    const ends = group.flatMap(({ run }) => {
      if (run.ended) return [run.ended.at];
      return run.status === 'complete' ? [run.updatedAt] : [];
    });
    const open = group
      .filter(
        (goal) =>
          !goal.over && (isSessionActive(goal) || !ends.some((at) => at >= goal.run.updatedAt)),
      )
      .sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0) || b.run.startedAt - a.run.startedAt);
    const [newest, ...others] = open;
    if (newest)
      kept.set(
        newest,
        others.map(({ slug }) => slug),
      );
  }
  return goals.flatMap((goal) => {
    if (!goal.inHarness || goal.over) return [goal];
    const same = kept.get(goal);
    if (!same) return [];
    return [same.length > 0 ? { ...goal, same } : goal];
  });
}

/** Whether an import of the goal was killed after it wrote the files, before it put them in place. */
function restoreInterrupted(home: string, dir: string, slug: string): boolean {
  const store = dirname(dirname(join(home, dir)));
  const stage = new RegExp(
    `^\\.goal-import-ready-(canonical|legacy)(-archive)?-\\d+-\\d+-${slug}$`,
  );
  return (
    !existsSync(join(home, dir)) &&
    existsSync(store) &&
    readdirSync(store).some((name) => stage.test(name))
  );
}

/** Whether no goal folder speaks for a goal: only its stored copy is left. */
export const isGone = ({ files }: Pick<OpenGoal, 'files'>): boolean =>
  files !== undefined && files !== 'behind';

/**
 * The open goals of a project, the one the owner set last first. A draft that never
 * ran is no open goal. Every checkout of the project is read, its archives too, whether or
 * not its goals were ever stored.
 *
 * @param root - Real path of the project root.
 * @returns One entry per goal folder, and per stored run whose folder is gone.
 */
export async function openGoals(root: string): Promise<OpenGoal[]> {
  return (await goalsToShow(root)).open;
}

/** {@link openGoals}, and those somebody ended with `cleo goal end`, the last one first. */
async function goalsToShow(
  root: string,
): Promise<{ readonly open: OpenGoal[]; readonly ended: OpenGoal[] }> {
  const stored = await storedRuns(root);
  const home = realpathSync(resolveStoreOwnerRoot(root));
  type Shown = OpenGoal & { readonly over: boolean; readonly ledger?: number };
  const found: Shown[] = oneEntryPerText(await openInHarness(root));
  const seen = new Set<string>();
  const known = [...stored.values()].map((row) => row.root);
  for (const at of new Set([root, home, ...goalCheckouts(home), ...known])) {
    if (!existsSync(at)) continue;
    const archives = await archiveDirectories(at);
    for (const { slug, dir } of await goalFolders(at)) {
      const folder = join(at, dir);
      const run = readRun(folder);
      if (!run) continue;
      const id = goalRowId(slug, run.runId, folder);
      seen.add(id);
      const row = stored.get(id);
      // An end the runtime only explains in its export is known from the stored copy.
      const endedBy = run.status === row?.run.status ? row.run.endedBy : null;
      const read = runCopy(run, undefined, row?.run ?? null, endedBy);
      const behind = row !== undefined && row.run.engineRevision > read.engineRevision;
      const copy = behind ? row.run : read;
      found.push({
        id,
        slug,
        runId: run.runId,
        title: run.title ?? row?.title ?? null,
        intent: row?.intent,
        tasks: row?.tasks,
        run: copy,
        ...(behind && { files: 'behind' as const, diskRevision: read.engineRevision }),
        root: at,
        dir,
        storedRevision: row?.run.engineRevision ?? null,
        over: archives.includes(dirname(folder)) || endsGoal(copy),
        ledger: statSync(join(folder, 'ledger.jsonl'), { throwIfNoEntry: false })?.size,
      });
    }
  }
  for (const [id, { over, hasBytes, ledger, ...row }] of stored) {
    if (seen.has(id)) continue;
    const folder = join(row.root, row.dir);
    const there = readRun(folder);
    const files = restoreInterrupted(home, row.dir, row.slug)
      ? 'interrupted'
      : !there && existsSync(join(folder, 'run.json'))
        ? 'unreadable'
        : hasBytes
          ? 'missing'
          : 'not-here';
    // Another run in its folder took its place.
    const replaced = there !== null && there.runId !== row.runId;
    found.push({
      ...row,
      files,
      storedRevision: row.run.engineRevision,
      over: over || replaced,
      ledger: ledger?.bytes,
    });
  }
  /** Whether all the work in the stored ledger of `goal` is also in that of `other`. */
  const isInside = (goal: Shown, other: Shown): boolean => {
    const mine = stored.get(goal.id)?.ledger;
    if (!mine?.bytes) return true;
    const its = isGone(other) ? stored.get(other.id)?.ledger : undefined;
    if (its?.sha256 === mine.sha256) return true;
    if ((other.ledger ?? 0) < mine.bytes) return false;
    const bytes = its?.read() ?? readFileSync(join(other.root, other.dir, 'ledger.jsonl'));
    const start = createHash('sha256').update(bytes.subarray(0, mine.bytes)).digest('hex');
    return start === mine.sha256;
  };
  /** Of a goal without files: whether a later run, or the same run elsewhere, speaks for it. */
  const replaced = (goal: Shown, index: number): boolean =>
    isGone(goal) &&
    found.some((other, i) => {
      if (other.slug !== goal.slug) return false;
      const [mine, its] = [goal.run, other.run];
      if (other.runId !== goal.runId)
        return other.root === goal.root && mine.startedAt > 0 && its.startedAt > mine.startedAt;
      if (i === index || its.engineRevision < mine.engineRevision || !isInside(goal, other))
        return false;
      if (its.engineRevision > mine.engineRevision || !isGone(other)) return true;
      // Both are gone: the longer one stays, and of two equal ones the first.
      return !other.over && (i < index || !isInside(other, goal));
    });
  const goals = found
    .filter((goal, i) => !replaced(goal, i))
    .sort(
      (a, b) =>
        b.run.startedAt - a.run.startedAt ||
        b.run.engineRevision - a.run.engineRevision ||
        // The engine only appends to a ledger: of one run, the longer one went further.
        (b.ledger ?? 0) - (a.ledger ?? 0) ||
        b.run.updatedAt - a.run.updatedAt,
    );
  const plain = ({ over: _over, ledger: _ledger, ...goal }: Shown): OpenGoal => goal;
  return {
    open: goals.filter((goal) => !goal.over).map(plain),
    ended: goals
      .filter(({ run }) => run.ended)
      .sort((a, b) => (b.run.ended?.at ?? 0) - (a.run.ended?.at ?? 0))
      .map(plain),
  };
}

const isUsedUp = ({ run }: OpenGoal): boolean =>
  run.status === 'budget_limited' || run.status === 'backstop_limited';

/** States of a run that somebody may still drive, or that wait for an answer. */
const OPEN_STATES = ['running', 'waiting', 'verifying', 'paused', 'blocked', 'needs_review'];

/** Those of them in which the run takes no turn until somebody continues it. */
const STOPPED_STATES = ['paused', 'blocked', 'needs_review'];

/** Most bytes in the line of the reason an engine or a harness gives for a stop. */
const REASON_BYTES = 80;

/** Whether the session of a goal set in a harness itself may still be working. */
export const isSessionActive = ({ activeAt = 0 }: OpenGoal): boolean =>
  Date.now() - activeAt < GOAL_QUIET_MS;

/** Name and resume command of a harness with goals of its own. */
const GOAL_KEEPERS: Readonly<Record<string, { readonly name: string; readonly resume: string }>> = {
  claude: { name: 'Claude Code', resume: 'claude --resume' },
  codex: { name: 'Codex', resume: 'codex resume' },
  kimi: { name: 'Kimi', resume: 'kimi --session' },
};

/** The harness that keeps a goal set in it. */
export const keeperOf = ({ harness }: GoalRunCopy) =>
  GOAL_KEEPERS[harness ?? ''] ?? { name: harness ?? 'a harness', resume: undefined };

/** Who judges a goal set in a harness itself, and when its session was last seen. */
function judgedInHarness(goal: OpenGoal): string {
  const { run, storedRevision, same = [] } = goal;
  const others =
    same.length === 1 ? '; also in 1 other session' : `; also in ${same.length} other sessions`;
  const unstored = `${same.length > 0 ? others : ''}${storedRevision === null ? '; not stored: cleo goal store' : ''}`;
  if (run.status === 'aborted')
    return `cleared in ${keeperOf(run).name} at ${minuteOf(run.updatedAt)}, not known by whom${unstored}`;
  // No minute count: a line that changes by itself would make every retained view stale.
  const seen = isSessionActive(goal)
    ? `its session was active in the last ${GOAL_QUIET_MS / 60_000} minutes`
    : `no judged turn since ${minuteOf(run.updatedAt)}`;
  // Codex and Kimi can stop driving a goal that stays set: paused, blocked or out of tokens.
  if (run.status !== 'running')
    return `${run.status} in ${keeperOf(run).name}${run.next ? `: ${shorten(run.next, REASON_BYTES)}` : ''}, ${seen}${unstored}`;
  return `judged by ${run.harness} itself, ${seen}${unstored}`;
}

/** Why nobody drives a goal, or `undefined` when its run may still be driven. */
export function undriven(goal: OpenGoal): string | undefined {
  const { files, run } = goal;
  if (goal.inHarness) return judgedInHarness(goal);
  if (files === 'behind')
    return `its files are behind: revision ${goal.diskRevision}, stored ${run.engineRevision}`;
  if (files === 'not-here') return 'readable here, its files are on another device or in a backup';
  if (files === 'interrupted') return 'a restore was interrupted, nobody drives it';
  if (files) return `stored, files ${files}, nobody drives it`;
  if (isUsedUp(goal)) return 'its run is used up, nobody drives it';
  if (run.status === 'failed') return 'its run failed, nobody drives it';
  if (run.status === 'aborted') return 'its run was aborted, nobody drives it';
  if (!OPEN_STATES.includes(run.status)) return `its run is ${run.status}, nobody drives it`;
  if (isUnheld(run)) return 'waits for its first session';
  // No turn end starts a run that stopped, so it is not driven either (T16651).
  if (STOPPED_STATES.includes(run.status))
    return `${run.status}${run.reason ? ` (${shorten(run.reason, REASON_BYTES)})` : ''}`;
  return undefined;
}

/** Whether another harness can go on with a goal that was set in this one: CLEO Goal must start in it. */
export const isMovable = ({ harness }: GoalRunCopy): boolean =>
  harness === 'claude' || harness === 'codex';

/** The command that opens the conversation of a harness goal again, in its own harness. */
export function reopenCommand({ root, run }: OpenGoal, here: string): string | undefined {
  const { resume } = keeperOf(run);
  // Claude Code finds a session only from the folder it worked in.
  const there = root === here ? '' : `cd ${shellQuote(root)} && `;
  return resume && `${there}${resume} ${run.harnessSessionId}`;
}

/**
 * Why a run that may still be driven only goes on by hand (T16655), or `undefined`. Its turns are
 * read only when its hook file says so.
 */
async function withoutHook(
  goal: OpenGoal,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const { runId, slug, run } = goal;
  const at = { runId, status: run.status, harness: run.harness, sessionId: run.harnessSessionId };
  const noTurnYet = { ...NO_TURNS, boundAt: Date.now() };
  if (missingGoalHook(goal.root, at, noTurnYet, env) === undefined) return undefined;
  const turns = await readGoalTurns(goal.root, slug, runId, env, 500);
  return missingGoalHook(goal.root, at, turns, env);
}

/**
 * The command that continues a goal nobody drives; for an aborted one also the command that
 * ends it.
 */
export function continueWith(
  goal: OpenGoal,
  here: string,
  matches?: readonly string[],
): string | undefined {
  const { slug, files, run } = goal;
  const end = `to end it: cleo goal end ${slug}`;
  if (files === 'interrupted') return `cleo-goal import --finish ${slug}`;
  if (goal.inHarness) {
    // Two sessions would drive the goal of one that still works.
    if (isSessionActive(goal)) return run.status === 'aborted' ? end : undefined;
    const reopen = reopenCommand(goal, here);
    if (!isMovable(run)) return run.status === 'aborted' ? end : reopen;
    if (matches?.length)
      return matches.length === 1 ? `cleo goal resume ${matches[0]}` : 'cleo goal status --open';
    const go = `cleo goal resume ${slug}${reopen ? `; or in ${keeperOf(run).name}: ${reopen}` : ''}`;
    return run.status === 'aborted' ? `${go}; ${end}` : go;
  }
  const finished = run.status === 'aborted' || run.status === 'failed';
  if (files === 'missing') return finished ? end : `cleo goal resume ${slug}`;
  if (files) return undefined;
  return finished ? `cleo goal start ${slug}; ${end}` : `cleo goal resume ${slug}`;
}

/** A text in one line, cut after so many bytes. */
export function shorten(text: string, limit: number): string {
  let short = '';
  for (const char of text.replace(/\s+/g, ' ').trim()) {
    if (Buffer.byteLength(short + char) > limit) return `${short}…`;
    short += char;
  }
  return short;
}

/**
 * The other open goals: how many, their ids as far as they fit, and the command that lists
 * them all. A goal set in a harness has no id a person knows, so its text stands beside it.
 */
function nameOthers(goal: OpenGoal, others: readonly OpenGoal[], room: number): string | undefined {
  if (others.length === 0) return undefined;
  const twin = others.some(({ slug }) => slug === goal.slug) ? ', this one in two checkouts' : '';
  const total = `${others.length} other open goal${others.length === 1 ? '' : 's'}${twin}`;
  const names = others
    .filter(({ slug }, i) => slug !== goal.slug && others.findIndex((o) => o.slug === slug) === i)
    .map(({ slug, title, inHarness }) =>
      inHarness ? `${slug} "${shorten(title ?? '', 30)}"` : slug,
    );
  for (let shown = names.length; shown > 0; shown--) {
    const left = names.length - shown;
    const more = left > 0 ? ` and ${left} more` : '';
    const said = `${total}: ${names.slice(0, shown).join(', ')}${more}; all: cleo goal status --open`;
    if (Buffer.byteLength(said) <= room) return said;
  }
  return `${total}: cleo goal status --open`;
}

/** Who ended a goal and when, as the next resume says once. */
const endOf = ({ run }: OpenGoal): string | undefined =>
  run.ended && `ended by ${run.ended.by} at ${minuteOf(run.ended.at)}`;

/** Most bytes of the other goals in the line, so that they leave the holds of a full board their room. */
const OTHERS_BYTES = 256;

/** Bytes of a title in {@link goalLine}. */
const TITLE_BYTES = 60;

/** Facts that must reach the reader, and found no room among the facts of the goal. */
interface Unsaid {
  /** The edit of its plan (T16617). */
  readonly plan?: ShownGoal['planChange'];
  /** The goals it came from and those it became (T16685). */
  readonly from?: readonly string[];
  readonly became?: readonly string[];
}

/**
 * {@link Unsaid} as parts of the goal line, within `room` bytes. The version and the short form of
 * the origins (their number, with the command that lists them) come first, then the step takes what
 * is left, then the names of the origins. Without `room`: the step whole and the origins short.
 */
function sayUnsaid(slug: string, { plan, from, became }: Unsaid, room?: number): string[] {
  const size = (parts: readonly string[]): number =>
    parts.reduce((sum, part) => sum + Buffer.byteLength(part) + 3, 0);
  const moves = (name: (goals: readonly string[]) => string): string =>
    [from && `from ${name(from)}`, became && `became ${name(became)}`].filter(Boolean).join(', ');
  const all = moves((goals) => goals.join(' + '));
  const counted = all && `${moves(({ length }) => `${length} goals`)}: cleo trace ${slug}`;
  const moved = Buffer.byteLength(all) < Buffer.byteLength(counted) ? all : counted;
  let version = plan ? `new plan version ${plan.to}` : '';
  const said = (): string[] => [version, moved].filter(Boolean);
  if (plan?.next) {
    const left = (room ?? Infinity) - size(said()) - Buffer.byteLength(', next step: …');
    if (left >= 20) version += `, next step: ${shorten(plan.next, left)}`;
  }
  const whole = [version, all].filter(Boolean);
  return room !== undefined && size(whole) <= room ? whole : said();
}

/**
 * The goal in one line, which resume and briefing never leave out. Only its title is
 * shortened: an id, a count or a command that is cut would be wrong.
 */
function goalLine(
  goal: OpenGoal,
  holder: string,
  command: string,
  others: readonly OpenGoal[],
  ends: string | undefined,
  changes?: string,
  unsaid: Unsaid = {},
): string {
  const { slug, run } = goal;
  const title = shorten(goal.title ?? '', TITLE_BYTES);
  const proven = run.criteria.filter(({ status }) => status === 'pass').length;
  const facts = [title || slug, slug, `${proven}/${run.criteria.length}`, holder, command, changes];
  const cut: string[] = [];
  const line = (more?: string): string => {
    const left = cut.length > 0 && `cut: ${cut.join(', ')}: cleo goal status --open`;
    return `OWNER GOAL ${[...facts, more, left, ends].filter(Boolean).join(' | ')}`;
  };
  const room = (): number =>
    RESUME_GOAL_LINE_BYTES - Buffer.byteLength(line(nameOthers(goal, others, 0)));
  // Long prose gives way to what the reader cannot do without: version, next step and origins.
  const needed = Buffer.byteLength(sayUnsaid(slug, unsaid).join(' | '));
  const isTight = (): boolean => needed > 0 && needed + 3 > room();
  if (changes && (Buffer.byteLength(line()) > RESUME_GOAL_LINE_BYTES || isTight()))
    facts[5] = 'Check task criteria with cleo goal status --summary';
  const reason = run.reason ? ` (${shorten(run.reason, REASON_BYTES)})` : '';
  if (reason && holder.includes(reason) && isTight()) {
    facts[3] = holder.replace(reason, '');
    cut.push('reason');
  }
  if (title && isTight()) {
    facts[0] = '';
    cut.push('title');
  }
  facts.push(...sayUnsaid(slug, unsaid, room()));
  const spare = RESUME_GOAL_LINE_BYTES - Buffer.byteLength(line()) - 3;
  return line(nameOthers(goal, others, Math.min(OTHERS_BYTES, spare)));
}

/** Whether a plan of the goal's tasks was edited since its run started (T16617). */
async function runPlanChange(root: string, goal: OpenGoal): Promise<PlanChange | null> {
  const { draftedGoals } = await import('./status.js');
  const { tasks = [], plans } =
    (await draftedGoals(goal.root)).find(({ slug }) => slug === goal.slug) ?? {};
  if (tasks.length === 0) return null;
  const { planChangeOf } = await import('../plan/change.js');
  return planChangeOf(root, { ...goal.run, tasks, plans });
}

/** Criterion texts for a run the store does not hold yet, from its own locked contract. */
export async function withStatements(goal: OpenGoal): Promise<GoalRunCopy> {
  if (
    goal.files ||
    goal.inHarness ||
    (goal.storedRevision === goal.run.engineRevision &&
      goal.run.criteria.every((c) => c.statement) &&
      goal.run.criteria.some((c) => c.proves?.length))
  )
    return goal.run;
  const folder = join(goal.root, goal.dir);
  const run = readRun(folder);
  const read = await contractIn(goal.root, goal.slug, folder, run);
  return read ? runCopy(run, read.contract, null, goal.run.endedBy) : goal.run;
}

/** What a split or combine did to a goal (T16624). */
export type GoalMoves = Pick<GoalRunCopy, 'from' | 'became'> & {
  /** Says for every criterion where it came from and where it stands now. */
  readonly trace: string;
};

/** The moves of a goal, or `undefined` when it had none. */
export const movesOf = ({ slug, run: { from, became } }: OpenGoal): GoalMoves | undefined =>
  from || became
    ? { ...(from && { from }), ...(became && { became }), trace: `cleo trace ${slug}` }
    : undefined;

/** One open goal as `cleo goal status --open` lists it. */
export interface OpenGoalRow {
  /** The goal's id. */
  readonly goal: string;
  /** Its newest run. */
  readonly runId: string;
  /** Its title. */
  readonly title: string | null;
  /**
   * The runtime's state of the run, `files-missing` when only the stored copy is left, or
   * `not-driven` when its harness has no Stop hook that continues it.
   */
  readonly status: string;
  /** Why nobody drives it, when that is so. */
  readonly state?: string;
  /** Harness that holds the run. */
  readonly harness: string | null;
  /** Criteria that hold. */
  readonly proven: number;
  /** Criteria in all. */
  readonly total: number;
  /** Prints the owner's full words. */
  readonly text: string;
  /** Files with words of the goal that neither the store nor the disk has, each with the reason (T16689). */
  readonly wordsMissing?: readonly string[];
  /** Other sessions of a harness in which the same text is set: this entry stands for them. */
  readonly sameText?: { readonly count: number; readonly goals: readonly string[] };
  /** Independent open goals with the same owner text. These names are never aliases. */
  readonly sameWords?: readonly string[];
  /** Last activity, epoch milliseconds. */
  readonly updatedAt: number;
  /** The engine's revision of the run. */
  readonly revision: number;
  /** What a goal set in Codex may use and has used. */
  readonly usage?: GoalRunCopy['usage'];
  /** Where a split or combine brought its criteria from and to, and what names each one. */
  readonly moves?: GoalMoves;
  /** The command that goes on with it, and the one that ends it where it stopped short. */
  readonly continue?: string;
  /** Its folder, or the one it had. For a goal of the harness itself, the project. */
  readonly folder: string;
}

/** Pair a harness goal with managed runs by full trimmed intent, never by title or slug. */
export async function* matchingOwnerWords(goals: readonly OpenGoal[]) {
  const native = new Map(goals.filter((g) => g.inHarness).map((g) => [g.intent?.trim(), g]));
  if (!native.size) return;
  for (const managed of goals) {
    if (managed.inHarness) continue;
    const folder = join(managed.root, managed.dir);
    // A new run or amendment may not have reached the store yet. Only its locked text counts.
    const disk =
      managed.files || (managed.intent && managed.storedRevision === managed.run.engineRevision)
        ? undefined
        : readRun(folder);
    const read =
      disk?.runId === managed.runId
        ? await contractIn(managed.root, managed.slug, folder, disk)
        : undefined;
    const text = (read?.contract.intent.verbatim ?? managed.intent)?.trim();
    const match = text && native.get(text);
    if (match) yield { native: match, managed, contract: read?.contract };
  }
}

async function linksByGoal(open: readonly OpenGoal[]) {
  const links = new Map<OpenGoal, string[]>();
  for await (const { native, managed } of matchingOwnerWords(open)) {
    const names = links.get(native) ?? [];
    names.push(managed.slug);
    links.set(native, names);
    links.set(managed, [native.slug]);
  }
  return links;
}

/**
 * Every open goal of a project, the one the owner set last first.
 *
 * @param projectRoot - Project root.
 * @returns One row per goal folder. A goal that is in two checkouts has two.
 */
export async function listOpenGoals(projectRoot: string): Promise<OpenGoalRow[]> {
  const root = realpathSync(projectRoot);
  const open = await openGoals(root);
  const links = await linksByGoal(open);
  const rows = open.map(async (goal): Promise<OpenGoalRow> => {
    const { slug, runId, title, run, same } = goal;
    const stopped = undriven(goal);
    const byHand = stopped === undefined ? await withoutHook(goal, process.env) : undefined;
    const state = stopped ?? byHand;
    const go = byHand ? 'cleo goal status' : stopped && continueWith(goal, root, links.get(goal));
    const moves = movesOf(goal);
    return {
      goal: slug,
      runId,
      title,
      status: isGone(goal) ? 'files-missing' : byHand ? 'not-driven' : run.status,
      ...(state !== undefined && { state }),
      ...(go !== undefined && { continue: go }),
      harness: run.harness,
      proven: run.criteria.filter(({ status }) => status === 'pass').length,
      ...(await wordsMissing(goal)),
      total: run.criteria.length,
      text: `cleo goal status --text ${slug}`,
      ...(links.has(goal) && { sameWords: links.get(goal) }),
      ...(same && { sameText: { count: same.length, goals: same } }),
      updatedAt: run.updatedAt,
      revision: run.engineRevision,
      ...(run.usage && { usage: run.usage }),
      ...(moves && { moves }),
      folder: join(goal.root, goal.dir),
    };
  });
  return Promise.all(rows);
}

/**
 * With an open goal: whether the program that continues it is in place in the harness of this
 * process (T16655). A goal set in a harness itself needs none.
 *
 * @param projectRoot - Project root.
 * @returns The state of its Stop hook; `undefined` without such a goal or outside a harness.
 */
export async function sessionGoalHook(projectRoot: string): Promise<GoalHarnessHook | undefined> {
  const keys = resolveTerminalKeys();
  const harness = TERMINAL_KEY_SOURCES.find(
    ({ kind, envVar }) => kind === 'provider' && keys.some(({ source }) => source === envVar),
  )?.origin;
  if (harness === undefined) return undefined;
  const root = realpathSync(projectRoot);
  if (!(await openGoals(root)).some(({ inHarness }) => !inHarness)) return undefined;
  return goalHarnessHook(root, goalHarnessOf(harness) ?? harness);
}

/**
 * Whether a name means this goal: its own in the list, one of the same text, or for a goal of
 * a harness the start of its session id from 8 characters on.
 */
export const isNamed = ({ slug, same, inHarness, run }: OpenGoal, name: string): boolean =>
  slug === name ||
  same?.includes(name) === true ||
  (inHarness === true &&
    name.length >= `${run.harness}:`.length + 8 &&
    `${run.harness}:${ownPart(run.harnessSessionId ?? '')}`.startsWith(
      name.replace(':session_', ':'),
    ));

/** The goal that continues one of a harness that was moved to CLEO Goal (T16662). */
export async function continuedBy(root: string, name: string): Promise<string | undefined> {
  const { ended } = await goalsToShow(root);
  return ended.find((goal) => isNamed(goal, name) && goal.run.ended?.continuedBy)?.run.ended
    ?.continuedBy;
}

/** The files of a goal set in a harness whose words are nowhere, with the reason (T16689). */
async function wordsMissing({
  id,
  root,
  intent,
  inHarness,
}: OpenGoal): Promise<Pick<OpenGoalRow, 'wordsMissing'>> {
  // The module loads only for a goal that points to files.
  if (!inHarness || !intent || !/[\\/]attachments[\\/]/.test(intent)) return {};
  const { pastedOf } = await import('./pasted.js');
  const missing = (await pastedOf(root, id, intent)).filter(({ text }) => text === null);
  if (missing.length === 0) return {};
  return { wordsMissing: missing.map(({ path, note }) => `${path}: ${note}`) };
}

/** The owner's words of one open goal. */
export interface GoalText {
  /** The goal's id. */
  readonly goal: string;
  /** Its folder, or the one it had. For a goal of the harness itself, the project. */
  readonly folder: string;
  /** The words, whole; `null` when neither the goal's files nor the store can give them. */
  readonly text: string | null;
}

/**
 * The full words of the owner for an open goal, read without taking it over (T16651).
 *
 * @param projectRoot - Project root.
 * @param name - The goal, as the list names it.
 * @returns One entry per checkout that has the goal; empty when none is open.
 */
export async function goalTexts(projectRoot: string, name: string): Promise<GoalText[]> {
  const goals = (await openGoals(realpathSync(projectRoot))).filter((goal) => isNamed(goal, name));
  return Promise.all(
    goals.map(async (goal) => {
      const folder = join(goal.root, goal.dir);
      const read =
        goal.inHarness || goal.files
          ? undefined
          : await contractIn(goal.root, goal.slug, folder, readRun(folder));
      const text = read?.contract.intent.verbatim ?? goal.intent ?? null;
      const { fullWords } = await import('./pasted.js');
      const words = goal.inHarness && text ? await fullWords(goal.root, goal.id, text) : text;
      return { goal: goal.slug, folder, text: words };
    }),
  );
}

/**
 * What the list of open goals may lack, one line each (T16652): goals of a harness whose
 * files cannot be read. The others are listed all the same.
 *
 * @param projectRoot - Project root.
 * @returns Empty when everything was read.
 */
export async function goalsNotRead(projectRoot: string): Promise<string[]> {
  return goalReadProblems(realpathSync(projectRoot));
}

/** The task the calling session works on, when one is bound and has a focus. */
async function taskInFocus(root: string): Promise<string | undefined> {
  try {
    const { resolveBoundSession } = await import('../store/session-store.js');
    const bound = await resolveBoundSession(root, undefined, { readOnly: true });
    return bound?.session.taskWork?.taskId ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The open goals in the order they matter to the caller (T16692): the one its session holds, those
 * of the task in focus, those nobody drives, those another session drives now, and last the ones
 * whose run cannot go on. Within a group the newest turn comes first.
 */
async function forReader(
  root: string,
  open: readonly OpenGoal[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<OpenGoal[]> {
  const sessions = new Set(
    TERMINAL_KEY_SOURCES.filter(({ kind }) => kind === 'provider').map(({ envVar }) => env[envVar]),
  );
  const focus = await taskInFocus(root);
  const served = new Set<OpenGoal>();
  if (focus) {
    const { withTasks } = await import('./task-goals.js');
    for (const { goal, tasks } of await withTasks(open))
      if (tasks.includes(focus)) served.add(goal);
  }
  const lastTurn = ({ activeAt, run }: OpenGoal): number => activeAt ?? run.updatedAt;
  const goesOn = ({ run, files }: OpenGoal): boolean =>
    run.status !== 'aborted' && run.status !== 'failed' && (!files || files === 'missing');
  const rank = (goal: OpenGoal): number => {
    const { run } = goal;
    if (run.harnessSessionId && sessions.has(run.harnessSessionId)) return 0;
    if (served.has(goal)) return 1;
    if (!goesOn(goal)) return 4;
    const driven =
      Date.now() - lastTurn(goal) < GOAL_QUIET_MS && !STOPPED_STATES.includes(run.status);
    return driven && !isUsedUp(goal) ? 3 : 2;
  };
  return [...open].sort(
    (a, b) =>
      rank(a) - rank(b) || Number(!goesOn(a)) - Number(!goesOn(b)) || lastTurn(b) - lastTurn(a),
  );
}

type ShownGoal = Extract<ResumeGoal, { runId: string }>;

/**
 * The current goal as briefing and resume show it: its line, and the facts of its
 * run within their byte limit. A fact that does not fit is left out whole, the least
 * needed one first; the line always stays.
 *
 * @param root - Real path of the project root.
 * @param env - Environment for the runtime lookup.
 * @returns The goal; `null` when none is open, and none was ended with `cleo goal end`.
 */
export async function currentGoal(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ResumeGoal | null> {
  const { open, ended: all } = await goalsToShow(root);
  if (open.length > 1) open.splice(0, open.length, ...(await forReader(root, open, env)));
  const news = all.filter((each) => !each.run.ended?.shown);
  // With no goal open, the one that was just ended is named once, on the next resume.
  const [goal, ...rest] = open.length > 0 ? open : news;
  // The runtime knows no end that CLEO recorded, and would still name the run.
  if (!goal) return all.length > 0 ? { status: 'none' } : null;
  const [last, ...earlier] = open.length > 0 ? news : rest;
  const ends =
    last &&
    `${last.slug} ${endOf(last)}${earlier.length > 0 ? `, ${earlier.length} more ended` : ''}`;
  // Only the list has the full text of a goal the runtime does not know.
  // With several open, "cleo goal status" shows the one written last, which can be another one.
  const read = goal.inHarness || open.length > 1 ? 'cleo goal status --open' : 'cleo goal status';
  const { slug, runId } = goal;
  const run = await withStatements(goal);
  // A state this CLEO does not know leaves the goal open, and the line names it.
  const state = isGone(goal)
    ? 'files-missing'
    : (GOAL_RUN_STATES.find((known) => known === run.status) ?? 'unrecognized');

  const counts = new Map<string, number>();
  for (const { status: proof } of run.criteria) counts.set(proof, (counts.get(proof) ?? 0) + 1);
  const stopped = endOf(goal) ?? undriven(goal);
  const present = goal.run.ended || goal.inHarness || resolveGoalBin(env) !== null;
  const why = present
    ? stopped
    : stopped
      ? `${stopped}; cleo-goal is not on PATH`
      : GOAL_RUNTIME_ABSENT;
  const ended = !!goal.run.ended || state === 'failed' || state === 'aborted';
  // It only goes on by hand: never shown as a run that somebody drives.
  const byHand = stopped ? undefined : await withoutHook(goal, env);
  const status = byHand ? 'not-driven' : state;
  const first = ended ? undefined : run.criteria.find((row) => row.status !== 'pass');
  const next = first && { id: first.id, status: first.status };
  const stalledSince =
    !why && isGoalMoving(run.status)
      ? goalStalledSince(run.status, await readGoalTurns(goal.root, slug, runId, env, 500))
      : null;
  const quiet = stalledSince === null ? '' : `, no turn for ${GOAL_QUIET_MS / 60_000} minutes`;
  // A changed plan is said, never a reason to lose the goal.
  const { change: planChange, unread } =
    goal.inHarness || ended
      ? { change: null, unread: undefined }
      : await (await import('../plan/change.js')).checkedPlanChange(() =>
          runPlanChange(root, goal),
        );
  const matches = why && goal.inHarness && !ended ? (await linksByGoal(open)).get(goal) : undefined;
  const changes =
    !ended && run.criteria.some((c) => c.proves?.length)
      ? await (await import('./criterion-changes.js')).criterionChanges(
          root,
          slug,
          run.criteria,
          run,
        )
      : undefined;
  let shown: ShownGoal = {
    status,
    goal: slug,
    runId,
    proven: counts.get('pass') ?? 0,
    total: run.criteria.length,
    counts: Object.fromEntries(counts),
    updatedAt: run.updatedAt,
    read,
  };
  const fits = (candidate: ShownGoal): boolean =>
    Buffer.byteLength(JSON.stringify(candidate)) <= RESUME_GOAL_BYTES;
  const roomy = fits(shown);
  const { from, became } = run;
  // `cleo plan <slug>` in the line opens it, so the version it replaced is not named here.
  const plan = planChange
    ? { plan: planChange.plan, to: planChange.to, next: planChange.next }
    : undefined;
  // In order of need. A prefix of the criteria would hide unproven work: all of them or none.
  const parts: (Partial<ShownGoal> | false | null | undefined)[] = [
    next && { next },
    plan && { planChange: plan },
    stalledSince !== null && { stalledSince },
    next && !!first?.statement && { next: { ...next, statement: first.statement } },
    !ended && !planChange && run.next !== null && { step: run.next },
    from && { from },
    became && { became },
    // The line cuts a long text; the list has it whole, also where it finds no room here.
    goal.inHarness && run.usage && { usage: run.usage },
    goal.inHarness && goal.title !== null && { text: goal.title },
    { byCriterion: Object.fromEntries(run.criteria.map((row) => [row.id, row.status])) },
    { selection: ended ? 'latest-finished' : why || byHand ? 'latest-open' : 'latest-live' },
  ];
  for (const part of roomy ? parts : []) {
    const candidate = part ? { ...shown, ...part } : shown;
    if (fits(candidate)) shown = candidate;
  }
  const line = goalLine(
    goal,
    why ?? byHand ?? `${run.harness ?? 'driven'}${quiet}`,
    (why && !goal.run.ended && continueWith(goal, root, matches)) || read,
    open.length > 0 ? rest : [],
    [planChange && `PLAN CHANGED: ${planChange.read}`, unread && 'PLAN NOT CHECKED', ends]
      .filter(Boolean)
      .join(' | '),
    changes,
    {
      ...(!shown.planChange && plan && { plan }),
      ...(!shown.from && from && { from }),
      ...(!shown.became && became && { became }),
    },
  );
  return roomy ? { ...shown, line } : { status, line, read };
}
