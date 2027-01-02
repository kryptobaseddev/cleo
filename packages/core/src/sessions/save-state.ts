/**
 * Save the present state of any agent in one step, and read it back (T16577).
 *
 * A save is one append-only row of `tasks_saved_records`. The next save of the same agent and
 * source names the row it replaces, so the history stays and two devices merge as a union.
 * Nothing here needs a session or refuses a text for its form. Copies of files the side-file hook
 * keeps are no rows here and stay on this computer (`saved-copies.ts`, T16690).
 *
 * @task T16577
 * @epic T16576
 */

import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import type {
  ResumeSavedStates,
  SavedCopy,
  SavedState,
  SavedStateLine,
  SavedStateLinks,
  SavedStateOrigin,
  SavedStatePart,
  SaveStateInput,
  SaveStatePart,
  SaveStateResult,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { containsSecret, redactWrittenText } from '@cleocode/utils';
import { and, desc, eq, inArray, isNotNull, like, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import { uuidv7 } from '../cloud/uuidv7.js';
import { CleoError } from '../errors.js';
import {
  computeStableProjectHash,
  getProjectDisplayName,
  getProjectRoot,
  projectRootAbove,
} from '../project-scope.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { bindTasksDomain, getDb } from '../store/sqlite.js';
import * as schema from '../store/tasks-schema.js';
import {
  copyLine,
  type ForgetTarget,
  isCopy,
  isMeant,
  listCopies,
  recordForgotten,
  removeCopies,
} from './saved-copies.js';

/** Kind of a record saved with `cleo save`. */
export const SAVED_STATE_KIND = 'state';
/** Kind of a plan or memory file a harness keeps itself. It is a copy, never an agent's state. */
export const MIRRORED_FILE_KIND = 'harness';
/** Source of a state saved with the command. */
export const SAVE_COMMAND_SOURCE = 'save';
/** Name of an agent that could not be told. Its saves never replace each other. */
export const UNNAMED_AGENT = 'unnamed';

const saved = schema.savedRecords;
type Row = typeof saved.$inferSelect;
type Db = Awaited<ReturnType<typeof getDb>>;

// Strict: an unknown field would be lost, so the whole input is kept as text instead.
const saveFields = z.strictObject({
  text: z.string().optional(),
  task: z.string().optional(),
  parts: z
    .array(z.strictObject({ project: z.string(), text: z.string(), task: z.string().optional() }))
    .optional(),
});

const newestFirst = [desc(saved.createdAt), desc(saved.id)] as const;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];

/** The command that prints one saved state whole. */
export const savedStateRead = (id: string): string => `cleo save --show ${id}`;

/**
 * The tasks, pull requests and runs a text names. A task of another project
 * (`name:T12`) is not one of this project's.
 *
 * @param text - Any text.
 * @returns Each id once, in order.
 */
export function savedStateLinks(text: string): SavedStateLinks {
  const all = (pattern: RegExp) => unique([...text.matchAll(pattern)].map((m) => m[1] ?? ''));
  return {
    tasks: all(/(?<![\w:/-])(T\d{1,7})(?![\w-])/g),
    prs: unique(all(/(?:(?<![\w&])#|\bPR\s+|\/pull\/)(\d{1,7})(?!\w)/g).map(Number)),
    runs: all(/\/actions\/runs\/(\d+)/g),
  };
}

function toState(row: Row, current: boolean): SavedState {
  const { linksJson, partsJson, originJson, supersedes, uid: _uid, ...rest } = row;
  return {
    ...rest,
    links: JSON.parse(linksJson),
    parts: JSON.parse(partsJson),
    origin: JSON.parse(originJson),
    replaces: supersedes,
    current,
  };
}

/** Every record a later one took the place of. */
const replacedIds = (db: Pick<Db, 'select'>) =>
  db.select({ id: saved.supersedes }).from(saved).where(isNotNull(saved.supersedes));

/**
 * Saved records of a project, of every kind, newest first.
 *
 * @param project - Any directory of the project.
 * @param options - Filter by agent or primary task. Include replaced records with `history`.
 * @returns The records, each whole.
 */
export async function listSavedStates(
  project: string,
  options: { agent?: string; taskId?: string; history?: boolean } = {},
): Promise<SavedState[]> {
  const db = await getDb(storeRoot(project));
  const rows = db
    .select()
    .from(saved)
    .where(
      and(
        options.agent === undefined ? undefined : eq(saved.agent, options.agent),
        options.history || options.taskId === undefined
          ? undefined
          : eq(saved.taskId, options.taskId),
        options.history ? undefined : notInArray(saved.id, replacedIds(db)),
      ),
    )
    .orderBy(...newestFirst)
    .all();
  const replaced = new Set(options.history ? rows.map((row) => row.supersedes) : []);
  // A newer save can change task. Compute replacements before narrowing the history.
  const matches =
    options.history && options.taskId !== undefined
      ? rows.filter((row) => row.taskId === options.taskId)
      : rows;
  return matches.map((row) => toState(row, !replaced.has(row.id)));
}

/**
 * What agents saved themselves, and apart from it the copies of files the side-file hook kept:
 * those on this computer and those an earlier version put into the store (T16690).
 *
 * @param project - Any directory of the project.
 * @param options - As for {@link listSavedStates}.
 * @returns Both, newest first.
 */
export async function listSaves(
  project: string,
  options: { agent?: string; taskId?: string; history?: boolean } = {},
): Promise<{ states: SavedState[]; copies: SavedState[] }> {
  const all = await listSavedStates(project, options);
  const states = all.filter((state) => !isCopy(state));
  if (options.taskId !== undefined) return { states, copies: [] };
  const kept = listCopies(storeRoot(project), options).filter(
    (copy) => options.agent === undefined || copy.agent === options.agent,
  );
  // An earlier version kept one row for each session. The newest one of a file is the file.
  const seen = new Set(options.history ? [] : kept.map((copy) => copy.source));
  const old = all.filter(isCopy).filter((copy) => {
    if (options.history) return true;
    const first = !seen.has(copy.source);
    seen.add(copy.source);
    return first;
  });
  return { states, copies: [...kept, ...old] };
}

/** What {@link forgetCopies} found, and what it did. */
export interface ForgottenCopies {
  readonly copies: SavedCopy[];
  readonly removed: boolean;
  /**
   * After a removal: false when another process had the store open, so that the text can still be
   * in the store's log file until the last one closes it.
   */
  readonly logCleared?: boolean;
}

/**
 * Forget copies the side-file hook kept, with every revision. A state of `cleo save` is never
 * touched. Without `apply` it only says what would go.
 *
 * @param project - Any directory of the project.
 * @param target - One copy by its id, or all below a folder.
 * @param options - `apply`: remove them. `who`: who asks, for the record.
 * @returns The copies, one line for each revision, and whether their text is gone.
 * @throws CleoError when the id is a state an agent saved, or a copy is in the store of a project
 *   with a change journal: the journal would keep the text. Nothing was removed then.
 */
export async function forgetCopies(
  project: string,
  target: ForgetTarget,
  options: { apply?: boolean; who?: string } = {},
): Promise<ForgottenCopies> {
  const { states, copies } = await listSaves(project, { history: true });
  if ('folder' in target) {
    const { realPath } = await import('../harness/side-file-capture.js');
    target = { folder: realPath(target.folder) };
  }
  if ('id' in target && states.some((state) => state.id === target.id))
    // @sync-invariant none:input-shape what an agent saved itself is kept, whoever asks
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      'A state saved with cleo save is never removed',
      {
        fix: 'Save a new one: it takes the place of the last.',
      },
    );
  const meant = copies.filter((copy) => isMeant(copy, target, copies));
  const lines = meant.map(copyLine);
  if (!options.apply || meant.length === 0) return { copies: lines, removed: false };
  const root = storeRoot(project);
  const [files, rows] = [true, false].map((file) =>
    meant.filter((copy) => copy.id.startsWith('copy-') === file).map((copy) => copy.id),
  );
  let logCleared = true;
  if (rows?.length) {
    const { db, native } = await bindTasksDomain(root);
    const journal = native
      .prepare("SELECT 1 FROM sqlite_master WHERE name LIKE '\\_sync\\_%' ESCAPE '\\' LIMIT 1")
      .get();
    if (journal)
      // @sync-invariant none:input-shape the change journal would keep the text, and record it once more
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Nothing was removed. ${rows.length} of these copies are in the store, and this store has a change journal for sync. The journal holds their text, and removing them would write it there once more.`,
        { fix: 'cleo save --forget <id> for a copy whose id begins with copy-' },
      );
    // Overwritten with zeros, and then out of the write-ahead log, which a reader can prevent.
    native.exec('PRAGMA secure_delete=ON');
    db.delete(saved).where(inArray(saved.id, rows)).run();
    const { busy } = { busy: 1, ...native.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() };
    logCleared = busy === 0;
  }
  removeCopies(root, files ?? []);
  recordForgotten(root, options.who ?? 'unknown', lines);
  return { copies: lines, removed: true, logCleared };
}

/**
 * One saved record of any kind by its id, or by the start of it.
 *
 * @param project - Any directory of the project.
 * @param id - Record id.
 * @returns The whole record, or null when there is none or the start names several.
 */
export async function readSavedState(project: string, id: string): Promise<SavedState | null> {
  if (!id) return null;
  if (id.startsWith('copy-')) {
    const named = listCopies(storeRoot(project), { history: true }).filter(
      (copy) => copy.id === id || copy.id.startsWith(`${id}-`),
    );
    return named.find((copy) => copy.id === id || copy.current) ?? null;
  }
  const db = await getDb(storeRoot(project));
  const [row, another] = db
    .select()
    .from(saved)
    .where(like(saved.id, `${id}%`))
    .limit(2)
    .all();
  if (!row || another) return null;
  const later = db.select({ id: saved.id }).from(saved).where(eq(saved.supersedes, row.id)).get();
  return toState(row, !later);
}

/**
 * Who saves or asks: the given name, `CLEO_AGENT_ID`, the name in the session record, the session
 * id, else nobody known. A name outlives the session, so the next one finds the state again.
 */
async function author(
  root: string,
  input: Pick<SaveStateInput, 'agent' | 'sessionId'>,
  readOnly = false,
) {
  let name = input.agent?.trim() || process.env['CLEO_AGENT_ID']?.trim();
  let sessionId = input.sessionId ?? null;
  if (!name || !sessionId) {
    try {
      const { getSession, resolveBoundSession } = await import('../store/session-store.js');
      const session = sessionId
        ? await getSession(sessionId, root)
        : (await resolveBoundSession(root, undefined, { readOnly }))?.session;
      sessionId ??= session?.id ?? null;
      name ||= session?.agentIdentifier?.trim() || session?.agentHandle?.trim();
    } catch {
      // A caller without a clear session still saves.
    }
  }
  return { agent: name || sessionId || UNNAMED_AGENT, sessionId };
}

/** Whether a store file belongs to the project a directory lies in, whatever the environment pins. */
function isStoreOf(store: string, project: string): boolean {
  const owners = [dirname(store), dirname(dirname(store))].map((path) => realpathSync(path));
  const isOwner = (path: string) => existsSync(path) && owners.includes(realpathSync(path));
  try {
    return isOwner(project) || isOwner(projectRootAbove(project));
  } catch {
    // The directory lies in no project at all.
    return false;
  }
}

/** The store of an existing project. A save never creates one, and never lands in another's. */
export function storeRoot(project: string): string {
  const root = getProjectRoot(project);
  const store = resolveDualScopeDbPath('project', root);
  if (!existsSync(store)) {
    // @sync-invariant none:input-shape a directory without a store has nowhere to keep the state
    throw new CleoError(ExitCode.NOT_FOUND, `No CLEO project at ${project}`, {
      fix: 'Run it inside a CLEO project, or name one.',
    });
  }
  // A worktree scope, CLEO_ROOT, CLEO_PROJECT_ROOT and CLEO_DIR win over the path.
  if (!isStoreOf(store, project)) {
    // @sync-invariant none:input-shape the state must never land in another project's store
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `This process is bound to the store ${store}, not to the project at ${project}`,
      {
        fix: 'Unset CLEO_ROOT, CLEO_PROJECT_ROOT and CLEO_DIR, or name the project they point to.',
      },
    );
  }
  return root;
}

/** A part and the project it goes to, or why it cannot. */
type PartTarget = SaveStatePart & { root?: string; error?: unknown };

/** Find the project of a part, by the same check as the main save. Writes nothing. */
async function partTarget(part: SaveStatePart): Promise<PartTarget> {
  try {
    const path = isAbsolute(part.project)
      ? part.project
      : await (await import('../nexus/query.js')).resolveProjectPath(part.project);
    const root = storeRoot(path);
    if (realpathSync(root) === realpathSync(path)) return { ...part, root };
    // @sync-invariant none:input-shape a directory inside a project is not that project's name
    throw new CleoError(ExitCode.NOT_FOUND, `${path} is not the root of a CLEO project`);
  } catch (error) {
    return { ...part, error };
  }
}

interface Entry {
  agent: string;
  sessionId: string | null;
  source: string;
  kind: string;
  text: string;
  task?: string;
  origin: SavedStateOrigin;
  parts?: SavedStatePart[];
  /** Instant, on the monotonic clock, after which nothing may be reported as saved. */
  deadline: number;
}

/** How the source of a part begins that an agent of another project wrote here ({@link writePart}). */
const PART_SOURCE = 'from:';

/**
 * Whether a save came as a part from another project. It tells this project something, and its
 * steps are those of the agent there (T16858).
 */
export const isFromElsewhere = ({ source }: Pick<SavedState, 'source'>): boolean =>
  source.startsWith(PART_SOURCE);

/** What is left of the caller's time. */
function timeLeft(deadline: number): number {
  const left = Math.floor(deadline - performance.now());
  if (left > 0) return left;
  // @sync-invariant none:local-only the caller's time ran out before anything was written
  throw new CleoError(ExitCode.LOCK_TIMEOUT, 'The state was not saved in time', {
    fix: 'Save again, with more time.',
  });
}

/** Write one row and wait until it is on disk. */
async function writeState(root: string, entry: Entry) {
  const { db, native } = await bindTasksDomain(root);
  const text = redactWrittenText(entry.text);
  const digest = createHash('sha256').update(text).digest('hex');
  const links = savedStateLinks(text);
  const wanted = unique([...(entry.task ? [entry.task] : []), ...links.tasks]);
  const projectId = readDeclaredProjectIdentity(root)?.projectId ?? null;
  const pragma = (name: string) => Object.values(native.prepare(`PRAGMA ${name}`).get() ?? {})[0];
  const before = [pragma('busy_timeout'), pragma('synchronous'), pragma('fullfsync')];
  const set = ([busy, sync, full]: readonly unknown[]) =>
    native.exec(
      `PRAGMA busy_timeout=${busy}; PRAGMA synchronous=${sync}; PRAGMA fullfsync=${full}`,
    );
  // The store runs with synchronous NORMAL, which may lose the last commit in a power cut.
  // A save is answered only once it would survive one.
  set([Math.min(Number(before[0]), timeLeft(entry.deadline)), 'FULL', 'ON']);
  try {
    return db.transaction(
      (tx) => {
        const known = new Set(
          wanted.length
            ? tx
                .select({ id: schema.tasks.id })
                .from(schema.tasks)
                .where(inArray(schema.tasks.id, wanted))
                .all()
                .map((row) => row.id)
            : [],
        );
        const last =
          entry.agent === UNNAMED_AGENT
            ? undefined
            : tx
                .select()
                .from(saved)
                .where(
                  and(
                    eq(saved.kind, entry.kind),
                    eq(saved.agent, entry.agent),
                    eq(saved.source, entry.source),
                  ),
                )
                .orderBy(desc(saved.revision), ...newestFirst)
                .limit(1)
                .get();
        const said = {
          digest,
          linksJson: JSON.stringify({ ...links, tasks: links.tasks.filter((id) => known.has(id)) }),
          partsJson: JSON.stringify(entry.parts ?? []),
          taskId: entry.task && known.has(entry.task) ? entry.task : null,
        };
        const report = {
          digest,
          masked: text !== entry.text,
          unknown: wanted.filter((id) => !known.has(id)),
          replaced: undefined,
        };
        if (
          last?.digest === digest &&
          last.partsJson === said.partsJson &&
          last.taskId === said.taskId
        )
          return { ...report, id: last.id, revision: last.revision, changed: false };
        const id = uuidv7();
        const revision = (last?.revision ?? 0) + 1;
        tx.insert(saved)
          .values({
            ...said,
            id,
            revision,
            text,
            kind: entry.kind,
            agent: entry.agent,
            source: entry.source,
            supersedes: last?.id ?? null,
            originJson: JSON.stringify(entry.origin),
            visibility: 'owner',
            projectId,
            sessionId: entry.sessionId,
            createdAt: new Date().toISOString(),
          })
          .run();
        return { ...report, id, revision, changed: true, replaced: last?.id };
      },
      { behavior: 'immediate' },
    );
  } finally {
    set(before);
  }
}

/**
 * Store one part in its own project. What cannot go there is kept whole in the main save.
 *
 * @param from - Identity of the saving project. Two projects may share a display name.
 */
async function writePart(
  { project, root, error, ...part }: PartTarget,
  from: string,
  entry: Entry,
): Promise<SavedStatePart> {
  try {
    if (root === undefined) throw error;
    const { id, masked } = await writeState(root, {
      ...entry,
      source: `${PART_SOURCE}${from}:${entry.source}`,
      text: part.text,
      task: part.task,
    });
    return { project, id, read: savedStateRead(id), ...(masked && { masked }) };
  } catch (reason) {
    const text = redactWrittenText(part.text);
    const masked = text !== part.text;
    return { project, text, error: messageOf(reason), ...(masked && { masked }) };
  }
}

/**
 * The first line of a saved text that says something, for a list.
 *
 * @param text - The whole text.
 * @returns At most 160 characters, marked when anything is left out.
 */
export function firstLineOf(text: string): string {
  const whole = text.trim();
  const line = whole.split(/\r?\n/, 1)[0] ?? '';
  const shown = Array.from(line).slice(0, 160).join('');
  return shown === whole ? shown : `${shown}…`;
}

/** Characters of the asking agent's own state that `cleo resume` prints. */
const RESUME_OWN_CHARS = 6000;
/** Other states that `cleo resume` lists. */
const RESUME_OTHERS = 12;
/** Copies of files that `cleo resume` lists. */
const RESUME_COPIES = 5;

/**
 * Whether the caller holds the lead's seat. A helper in the lead's session has another name.
 *
 * @param root - Project root.
 * @param sessionId - The caller's session.
 * @param name - The caller's agent name.
 * @returns True for the lead alone.
 */
export async function holdsLeadSeat(
  root: string,
  sessionId: string | null,
  name: string | undefined,
): Promise<boolean> {
  if (!sessionId) return false;
  const { leadSeatAgent, leadSeatSession } = await import('./role-guard.js');
  if ((await leadSeatSession(root)) !== sessionId) return false;
  const lead = await leadSeatAgent(root, sessionId);
  return !lead || !name || lead === name;
}

/**
 * The saved states a new session starts with: the asking agent's own whole or by its start. The
 * lead also gets one line for every other one, its helpers' included; any other caller gets lines
 * for its own only, and the count of the rest. Copies of files come apart, after them.
 *
 * @param project - Any directory of the project.
 * @param options - `brief`: one line of the own state and the count of the rest. `agent`: who
 *   asks, when it is not the caller of the command.
 * @returns The states, or undefined when nothing was ever saved.
 * @throws CleoError when the environment binds this process to the store of another project.
 */
export async function savedStatesForResume(
  project: string,
  options: { brief?: boolean; agent?: string; sessionId?: string } = {},
): Promise<ResumeSavedStates | undefined> {
  const root = getProjectRoot(project);
  if (!existsSync(resolveDualScopeDbPath('project', root))) return undefined;
  // The project as it was named: the root above is already the one the environment is bound to.
  const { states: all, copies } = await listSaves(project);
  if (!all.length && !copies.length) return undefined;
  const { agent, sessionId } = await author(root, options, true);
  const mine = all.filter(
    (state) => state.agent !== UNNAMED_AGENT && [agent, sessionId].includes(state.agent),
  );
  const own = mine.find((state) => state.source === SAVE_COMMAND_SOURCE) ?? mine[0];
  const name = agent === sessionId ? undefined : agent;
  const leads = !options.brief && (await holdsLeadSeat(root, sessionId, name));
  const seen = options.brief
    ? []
    : leads
      ? [...mine, ...all.filter((state) => !mine.includes(state))]
      : mine;
  const files = options.brief
    ? []
    : copies
        .filter((copy) => copy.kind !== MIRRORED_FILE_KIND)
        .filter((copy) => leads || (copy.agent !== UNNAMED_AGENT && copy.agent === agent))
        .slice(0, RESUME_COPIES)
        .map(copyLine);
  const others = seen.filter((state) => state !== own).slice(0, RESUME_OTHERS);
  const rest = all.length - others.length - (own ? 1 : 0);
  const line = (state: SavedState): SavedStateLine => ({
    agent: state.agent,
    ...(state.source !== SAVE_COMMAND_SOURCE && { source: state.source }),
    createdAt: state.createdAt,
    text: firstLineOf(state.text),
    read: savedStateRead(state.id),
  });
  const chars = own ? Array.from(own.text) : [];
  const clipped = chars.length > RESUME_OWN_CHARS;
  return {
    ...(own && {
      own: {
        ...line(own),
        ...(!options.brief && {
          text: clipped ? `${chars.slice(0, RESUME_OWN_CHARS).join('')}…` : own.text,
          ...(clipped && { clipped }),
        }),
      },
    }),
    ...(others.length && { others: others.map(line) }),
    ...(rest && { more: { count: rest, read: 'cleo save --list' } }),
    ...(copies.length && {
      copies: { count: copies.length, ...(files.length && { files }), read: 'cleo save --list' },
    }),
  };
}

/** What stays above the saved states: a read-only notice, and the goal (in the board's summary). */
const ABOVE_SAVED_STATES = ['notice', 'goal', 'summary'];

/**
 * The board or lead view with the saved states ahead of it, as `cleo resume` prints it (T16577).
 *
 * @param projectRoot - Any directory of the project.
 * @param view - The board or lead view.
 * @returns The view, unchanged when nothing was saved or the states cannot be read.
 */
export async function withSavedStates(projectRoot: string, view: object): Promise<object> {
  try {
    const savedStates = await savedStatesForResume(projectRoot);
    if (!savedStates) return view;
    const above = Object.entries(view).filter(([key]) => ABOVE_SAVED_STATES.includes(key));
    return { ...Object.fromEntries(above), savedStates, ...view };
  } catch (error) {
    // The rest of the board must still come, and it must not look as if nothing was saved.
    const { pushWarning } = await import('../output.js');
    pushWarning({
      // @sync-invariant none:local-only a failed read is reported, nothing is refused or written
      code: 'W_SAVED_STATE_UNREAD',
      message: `Saved states could not be read: ${messageOf(error)}. Run cleo save --list.`,
    });
    return view;
  }
}

/**
 * What a caller typed or piped, as a save. A JSON object with a `text` or `parts` field gives
 * the fields it holds. Everything else, broken JSON too, is the text itself.
 *
 * @param raw - The text as it came in.
 * @returns The fields found. A field of the wrong kind leaves the whole input as text.
 */
export function parseSaveInput(raw: string): Pick<SaveStateInput, 'text' | 'task' | 'parts'> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { text: raw };
  }
  const fields = saveFields.safeParse(value);
  if (!fields.success || (!fields.data.text && !fields.data.parts)) return { text: raw };
  return { ...fields.data, text: fields.data.text ?? '' };
}

/**
 * Save the present state of an agent.
 *
 * It needs no session and refuses no form: what cannot be sorted stays in the text and is named
 * in `notes`, and a credential is masked. The answer comes once the state is on disk.
 *
 * @param input - The text, the project and who saves.
 * @returns The record id and the command that prints it.
 * @throws CleoError when there is nothing to save, no project to save it in, or the environment
 *   binds this process to the store of another project, and the store's own error when it cannot be written. Nothing was saved then.
 * @example
 * ```ts
 * const { id, read } = await saveState({ project: process.cwd(), text: 'Next: merge #12' });
 * ```
 */
export async function saveState(input: SaveStateInput): Promise<SaveStateResult> {
  const parts = (input.parts ?? []).filter((part) => part.text.trim());
  if (!input.text.trim() && !parts.length) {
    // @sync-invariant none:input-shape an empty save would hide the last state
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'There is no text to save', {
      fix: 'cleo save "<what is running, what is next, what binds you>"',
    });
  }
  const source = input.source?.trim() || SAVE_COMMAND_SOURCE;
  if ([source, input.origin?.path ?? ''].some((path) => containsSecret(basename(path)))) {
    // @sync-invariant none:input-shape a file that holds secrets is never stored
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'A file that holds secrets is never saved', {
      fix: 'Name where the secret is kept instead.',
    });
  }
  const deadline = performance.now() + (input.timeoutMs ?? Number.POSITIVE_INFINITY);
  const root = storeRoot(input.project);
  const who = await author(root, input);
  const entry: Entry = {
    ...who,
    source,
    kind: input.kind?.trim() || SAVED_STATE_KIND,
    origin: input.origin ?? {},
    deadline,
    text: input.text,
    task: input.task?.trim() || undefined,
  };
  // Every target is checked before the first part is written.
  const targets = await Promise.all(parts.map(partTarget));
  const placed: SavedStatePart[] = [];
  const project = getProjectDisplayName(root);
  const from = readDeclaredProjectIdentity(root)?.projectId ?? computeStableProjectHash(root);
  for (const target of targets) placed.push(await writePart(target, from, entry));
  const { unknown, replaced, ...written } = await writeState(root, { ...entry, parts: placed });
  return {
    ...written,
    project,
    agent: who.agent,
    masked: written.masked || placed.some((part) => part.masked),
    read: savedStateRead(written.id),
    ...(replaced && { replaced }),
    ...(placed.length && { parts: placed }),
    notes: [
      ...(who.agent === UNNAMED_AGENT
        ? ['Saved without a name, so it replaces no earlier state. Set CLEO_AGENT_ID.']
        : []),
      ...(written.masked ? ['A credential in the text was masked.'] : []),
      ...(unknown.length ? [`Not tasks of this project: ${unknown.join(', ')}.`] : []),
      ...placed
        .filter((part) => part.masked)
        .map((part) => `A credential in the part for ${part.project} was masked.`),
      ...placed
        .filter((part) => part.error)
        .map((part) => `Kept here instead of in ${part.project}: ${part.error}`),
    ],
  };
}
