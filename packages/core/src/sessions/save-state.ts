/**
 * Save the present state of any agent in one step, and read it back (T16577).
 *
 * A save is one append-only row of kind `state` in `tasks_lead_records`. The next save of the
 * same agent and source names the row it replaces, so the history stays and two devices merge
 * as a union. Nothing here needs a session or refuses a text for its form.
 *
 * @task T16577
 * @epic T16576
 */

import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type {
  ResumeSavedStates,
  SavedState,
  SavedStateLine,
  SavedStateLinks,
  SavedStatePart,
  SaveStateInput,
  SaveStateResult,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { redactJsonText } from '@cleocode/utils';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { uuidv7 } from '../cloud/uuidv7.js';
import { CleoError } from '../errors.js';
import { getProjectDisplayName, getProjectRoot } from '../project-scope.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { bindTasksDomain, getDb } from '../store/sqlite.js';
import * as schema from '../store/tasks-schema.js';

/** Row kind of a saved state in `tasks_lead_records`. */
export const SAVED_STATE_KIND = 'state';
/** Source of a state saved with the command. */
export const SAVE_COMMAND_SOURCE = 'save';
/** Name of an agent that could not be told. Its saves never replace each other. */
export const UNNAMED_AGENT = 'unnamed';

type Row = typeof schema.leadRecords.$inferSelect;
type Db = Awaited<ReturnType<typeof getDb>>;

// Strict: an unknown field would be lost, so the whole input is kept as text instead.
const saveFields = z.strictObject({
  text: z.string().optional(),
  task: z.string().optional(),
  parts: z
    .array(z.strictObject({ project: z.string(), text: z.string(), task: z.string().optional() }))
    .optional(),
});

const isState = eq(schema.leadRecords.kind, SAVED_STATE_KIND);
const newestFirst = [desc(schema.leadRecords.createdAt), desc(schema.leadRecords.id)] as const;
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
  let body: Partial<Pick<SavedState, 'text' | 'source' | 'links' | 'parts'>> = {};
  try {
    const value: unknown = JSON.parse(row.bodyJson);
    if (typeof value === 'object' && value !== null) body = value;
  } catch {
    // An unreadable body is given back as it is stored.
  }
  return {
    id: row.id,
    agent: row.agent ?? UNNAMED_AGENT,
    source: body.source ?? SAVE_COMMAND_SOURCE,
    taskId: row.taskId,
    sessionId: row.sessionId,
    createdAt: row.createdAt,
    text: body.text ?? row.bodyJson,
    links: body.links ?? { tasks: [], prs: [], runs: [] },
    parts: body.parts ?? [],
    replaces: row.supersedes,
    current,
  };
}

/** Saved states newest first. One is current until a later save names it. */
function readStates(db: Pick<Db, 'select'>, agent?: string): SavedState[] {
  const rows = db
    .select()
    .from(schema.leadRecords)
    .where(agent === undefined ? isState : and(isState, eq(schema.leadRecords.agent, agent)))
    .orderBy(...newestFirst)
    .all();
  const replaced = new Set(rows.map((row) => row.supersedes));
  return rows.map((row) => toState(row, !replaced.has(row.id)));
}

/**
 * Saved states of a project, newest first.
 *
 * @param project - Any directory of the project.
 * @param options - `agent`: only this agent's. `history`: replaced ones too.
 * @returns The states, each whole.
 */
export async function listSavedStates(
  project: string,
  options: { agent?: string; history?: boolean } = {},
): Promise<SavedState[]> {
  const all = readStates(await getDb(getProjectRoot(project)), options.agent);
  return options.history ? all : all.filter((state) => state.current);
}

/**
 * One saved state by its id, or by the start of it.
 *
 * @param project - Any directory of the project.
 * @param id - Record id.
 * @returns The whole state, or null when there is none or the start names several.
 */
export async function readSavedState(project: string, id: string): Promise<SavedState | null> {
  if (!id) return null;
  const found = readStates(await getDb(getProjectRoot(project))).filter((state) =>
    state.id.startsWith(id),
  );
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** Who saves: the given name, `CLEO_AGENT_ID`, the bound session, else nobody known. */
async function author(root: string, input: Pick<SaveStateInput, 'agent' | 'sessionId'>) {
  const name = input.agent?.trim() || process.env['CLEO_AGENT_ID']?.trim();
  let sessionId = input.sessionId ?? null;
  if (!sessionId) {
    try {
      const { resolveBoundSessionId } = await import('../store/session-store.js');
      sessionId = await resolveBoundSessionId(root);
    } catch {
      // A caller without a clear session still saves.
    }
  }
  return { agent: name || sessionId || UNNAMED_AGENT, sessionId };
}

/** The store of an existing project. A save never creates one. */
function storeRoot(project: string): string {
  const root = getProjectRoot(project);
  if (!existsSync(resolveDualScopeDbPath('project', root))) {
    // @sync-invariant none:input-shape a directory without a store has nowhere to keep the state
    throw new CleoError(ExitCode.NOT_FOUND, `No CLEO project at ${project}`, {
      fix: 'Run it inside a CLEO project, or name one.',
    });
  }
  return root;
}

interface Entry {
  agent: string;
  sessionId: string | null;
  source: string;
  text: string;
  task?: string;
  parts?: SavedStatePart[];
}

/** Write one row and wait until it is on disk. */
async function writeState(root: string, entry: Entry) {
  const { db, native } = await bindTasksDomain(root);
  const text = redactJsonText(entry.text);
  const links = savedStateLinks(text);
  const wanted = unique([...(entry.task ? [entry.task] : []), ...links.tasks]);
  const id = uuidv7();
  // The store runs with synchronous NORMAL, which may lose the last commit in a power cut.
  // A save is answered only once it would survive one.
  native.exec('PRAGMA synchronous=FULL; PRAGMA fullfsync=ON');
  try {
    return db.transaction(
      // @sync-invariant lead.directive.supersede-current a save names the last one of its agent and source; two devices naming the same one both keep their row, and both stay current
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
                .select({ id: schema.leadRecords.id })
                .from(schema.leadRecords)
                .where(
                  and(
                    isState,
                    eq(schema.leadRecords.agent, entry.agent),
                    sql`json_extract(${schema.leadRecords.bodyJson}, '$.source') = ${entry.source}`,
                  ),
                )
                .orderBy(...newestFirst)
                .limit(1)
                .get();
        const body = {
          text,
          source: entry.source,
          links: { ...links, tasks: links.tasks.filter((task) => known.has(task)) },
          ...(entry.parts?.length && { parts: entry.parts }),
        };
        tx.insert(schema.leadRecords)
          .values({
            id,
            kind: SAVED_STATE_KIND,
            taskId: entry.task && known.has(entry.task) ? entry.task : null,
            bodyJson: JSON.stringify(body),
            supersedes: last?.id ?? null,
            sessionId: entry.sessionId,
            agent: entry.agent,
            createdAt: new Date().toISOString(),
          })
          .run();
        return {
          id,
          replaced: last?.id,
          masked: text !== entry.text,
          unknown: wanted.filter((task) => !known.has(task)),
        };
      },
      { behavior: 'immediate' },
    );
  } finally {
    native.exec('PRAGMA fullfsync=OFF; PRAGMA synchronous=NORMAL');
  }
}

/** The root of another project, refused when the environment pins every path to one project. */
async function otherRoot(project: string): Promise<string> {
  const path = isAbsolute(project)
    ? project
    : await (await import('../nexus/query.js')).resolveProjectPath(project);
  const store = resolveDualScopeDbPath('project', path);
  if (!existsSync(store) || realpathSync(dirname(dirname(store))) !== realpathSync(path)) {
    // @sync-invariant none:input-shape the part must never land in another project's store
    throw new CleoError(ExitCode.NOT_FOUND, `No CLEO store reachable at ${path}`);
  }
  return path;
}

/** Store one part in its own project. What cannot go there is kept whole in the main save. */
async function writePart(
  part: { project: string; text: string; task?: string },
  from: string,
  entry: Entry,
): Promise<SavedStatePart> {
  try {
    const { id } = await writeState(await otherRoot(part.project), {
      ...entry,
      source: `from:${from}:${entry.source}`,
      text: part.text,
      task: part.task,
    });
    return { project: part.project, id, read: savedStateRead(id) };
  } catch (error) {
    return { project: part.project, text: redactJsonText(part.text), error: messageOf(error) };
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

/**
 * The saved states `cleo resume` starts with: the asking agent's newest whole or by its start,
 * then one line for every other one, so a lead also sees its helpers. A caller without a name or
 * a state of its own gets the lines alone.
 *
 * @param project - Any directory of the project.
 * @returns The states, or undefined when nothing was ever saved.
 */
export async function savedStatesForResume(
  project: string,
): Promise<ResumeSavedStates | undefined> {
  const all = await listSavedStates(project);
  if (!all.length) return undefined;
  const { agent, sessionId } = await author(getProjectRoot(project), {});
  const mine = all.filter(
    (state) => state.agent !== UNNAMED_AGENT && [agent, sessionId].includes(state.agent),
  );
  const own = mine.find((state) => state.source === SAVE_COMMAND_SOURCE);
  const others = [...mine, ...all.filter((state) => !mine.includes(state))].filter(
    (state) => state !== own,
  );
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
        agent: own.agent,
        createdAt: own.createdAt,
        text: clipped ? `${chars.slice(0, RESUME_OWN_CHARS).join('')}…` : own.text,
        ...(clipped && { clipped }),
        read: savedStateRead(own.id),
      },
    }),
    ...(others.length && { others: others.slice(0, RESUME_OTHERS).map(line) }),
    ...(others.length > RESUME_OTHERS && {
      more: { count: others.length - RESUME_OTHERS, read: 'cleo save --list' },
    }),
  };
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
 * @throws CleoError when there is nothing to save or no project to save it in, and the store's
 *   own error when it cannot be written. Nothing was saved then.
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
  const root = storeRoot(input.project);
  const who = await author(root, input);
  const entry: Entry = {
    ...who,
    source: input.source?.trim() || SAVE_COMMAND_SOURCE,
    text: input.text,
    task: input.task?.trim() || undefined,
  };
  const placed: SavedStatePart[] = [];
  for (const part of parts) placed.push(await writePart(part, getProjectDisplayName(root), entry));
  const { id, replaced, masked, unknown } = await writeState(root, { ...entry, parts: placed });
  return {
    id,
    agent: who.agent,
    read: savedStateRead(id),
    ...(replaced && { replaced }),
    ...(placed.length && { parts: placed }),
    notes: [
      ...(who.agent === UNNAMED_AGENT
        ? ['Saved without a name, so it replaces no earlier state. Set CLEO_AGENT_ID.']
        : []),
      ...(masked ? ['A credential in the text was masked.'] : []),
      ...(unknown.length ? [`Not tasks of this project: ${unknown.join(', ')}.`] : []),
      ...placed
        .filter((part) => part.error)
        .map((part) => `Kept here instead of in ${part.project}: ${part.error}`),
    ],
  };
}
