/**
 * Standing lead directives (T15642): append-only rows in `tasks_lead_records`,
 * independent of task notes. A replacement or a retirement is a new row naming
 * the one it supersedes, so nothing is edited, dropped or lost in a merge.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T15642
 * @epic T15641
 */

import { hash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LeadDirective, LeadOutsideHolds, ResumeDirectives } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { and, asc, eq, inArray, like } from 'drizzle-orm';
import { uuidv7 } from '../cloud/uuidv7.js';
import { HOLD_CHECK_BRIEF, holdsWarning } from '../dispatch/mvi-projection.js';
import { CleoError } from '../errors.js';
import { DIRECTIVE_BUDGET_BYTES, holdExcerpts, isSessionHold } from '../sessions/handoff.js';
import type { HoldRetirement, TaskHoldHistory } from '../sessions/task-holds.js';
import { getTaskAccessor } from './data-accessor.js';
import { bindTasksDomain, getDb, getNativeTasksDb } from './sqlite.js';
import * as schema from './tasks-schema.js';

export { DIRECTIVE_BUDGET_BYTES };

type Row = typeof schema.leadRecords.$inferSelect;
type Db = Awaited<ReturnType<typeof getDb>>;
type Reader = Pick<Db, 'select'>;

/** Who writes a record. */
interface Author {
  sessionId: string | null;
  agent: string | null;
}

function body(row: Row): { text?: string; reason?: string; source?: string } {
  try {
    const value: unknown = JSON.parse(row.bodyJson);
    if (typeof value === 'object' && value !== null) return value;
  } catch {
    // An unreadable body is reported in the text below, never skipped.
  }
  return {};
}

const unreadableText = (id: string) => `Unreadable directive ${id}. Ask its author before acting.`;

function readAll(db: Reader): LeadDirective[] {
  const rows = db
    .select()
    .from(schema.leadRecords)
    .orderBy(asc(schema.leadRecords.createdAt), asc(schema.leadRecords.id))
    .all();
  return rows
    .filter((row) => row.kind === 'directive')
    .map((row) => {
      const { text, source } = body(row);
      const after = rows.filter((next) => next.supersedes === row.id);
      const replacedBy = after.filter((next) => next.kind === 'directive');
      const retired = after.some((next) => next.kind === 'retire');
      const closedAt = after[0]?.createdAt;
      const reason = after.map((next) => body(next).reason).find(Boolean);
      return {
        id: row.id,
        taskId: row.taskId,
        text: typeof text === 'string' && text.trim() ? text : unreadableText(row.id),
        state: replacedBy.length ? 'superseded' : retired ? 'retired' : 'current',
        ...(row.supersedes && { supersedes: row.supersedes }),
        ...(replacedBy.length && { supersededBy: replacedBy.map((next) => next.id) }),
        ...(reason && { reason }),
        ...(closedAt && { closedAt }),
        ...(source === 'session-end' && { source }),
        sessionId: row.sessionId,
        agent: row.agent,
        createdAt: row.createdAt,
      };
    });
}

function boardRow(
  { id, taskId, text, supersedes, source, sessionId }: LeadDirective,
  detail: DirectiveDetail,
): ResumeDirectives['current'][number] {
  if (detail !== 'full') return { ...(detail === 'id' && { id }), text };
  return {
    id,
    taskId,
    text,
    ...(supersedes && { supersedes }),
    ...(source && { source }),
    sessionId,
  };
}

/**
 * The agent name of the last recorded lead, whether its session still runs or not.
 *
 * @param projectRoot - Project root.
 * @returns The name, or null when no lead checkpoint names one.
 * @task T16129
 */
export async function readLeadAgent(projectRoot: string): Promise<string | null> {
  const accessor = await getTaskAccessor(projectRoot);
  const seat = await accessor.getMetaValue<{ agent?: string | null }>('lead_checkpoint');
  return seat?.agent ?? null;
}

/**
 * The current directives by who left them, most binding first (T16129). Any session can leave a
 * STOP at its end, so those never push out what the owner or the lead recorded.
 *
 * @param all - Every directive, oldest first.
 * @param lead - {@link readLeadAgent}.
 * @returns `own` recorded with the directive command, `ended` left at the end of the lead's own
 *   sessions, `foreign` left at the end of any other. Each oldest first.
 */
export function directivesByAuthor(
  all: readonly LeadDirective[],
  lead: string | null,
): Record<'own' | 'ended' | 'foreign', LeadDirective[]> {
  const current = all.filter((d) => d.state === 'current');
  const left = current.filter((d) => d.source === 'session-end');
  const mine = (d: LeadDirective) => lead !== null && d.agent === lead;
  return {
    own: current.filter((d) => d.source !== 'session-end'),
    ended: left.filter(mine),
    foreign: left.filter((d) => !mine(d)),
  };
}

/**
 * Every directive with its state, oldest first.
 *
 * @param projectRoot - Project root.
 * @param taskId - Only the directives of this root task.
 * @returns The directives, superseded and retired ones included.
 */
export async function listLeadDirectives(
  projectRoot: string,
  taskId?: string,
): Promise<LeadDirective[]> {
  const all = readAll(await getDb(projectRoot));
  return taskId === undefined ? all : all.filter((d) => d.taskId === taskId);
}

/**
 * The directives part of every lead read. Each one shown is whole. The groups of
 * {@link directivesByAuthor} go in their order. In each, a STOP or HOLD goes before any other
 * directive and newer before older. What does not fit is counted in `omitted` with the
 * command that lists it.
 *
 * @param projectRoot - Project root.
 * @param holdBytes - Room for STOPs and HOLDs. Other directives never take the total past
 *   {@link DIRECTIVE_BUDGET_BYTES}.
 * @param read - Shared instruction lookup for a mixed project board.
 * @returns The projection, or undefined when no directive was ever recorded.
 */
export async function readResumeDirectives(
  projectRoot: string,
  holdBytes = DIRECTIVE_BUDGET_BYTES,
  read?: NonNullable<ResumeDirectives['omitted']>['read'],
): Promise<ResumeDirectives | undefined> {
  const all = await listLeadDirectives(projectRoot);
  return fitDirectives(all, await readLeadAgent(projectRoot), { holdBytes, read });
}

/** How much of each directive a read shows, richest first. The text is always whole. */
export type DirectiveDetail = 'full' | 'id' | 'text';

/**
 * {@link readResumeDirectives} over directives already read, for a caller that tries more
 * than one size.
 *
 * @param all - Every directive, oldest first.
 * @param lead - {@link readLeadAgent}.
 * @param fit - Room for STOPs and HOLDs, room for the total once other directives are
 *   added, and which fields each row keeps.
 * @returns The projection, or undefined when no directive was ever recorded.
 */
export function fitDirectives(
  all: readonly LeadDirective[],
  lead: string | null,
  fit: {
    holdBytes: number;
    otherBytes?: number;
    detail?: DirectiveDetail;
    read?: NonNullable<ResumeDirectives['omitted']>['read'];
  },
): ResumeDirectives | undefined {
  if (!all.length) return undefined;
  const {
    holdBytes,
    otherBytes = DIRECTIVE_BUDGET_BYTES,
    detail = 'full',
    read = HOLD_CHECK_BRIEF,
  } = fit;
  const { own, ended, foreign } = directivesByAuthor(all, lead);
  const row = (d: LeadDirective) => ({
    ...boardRow(d, detail),
    ...(detail === 'full' && ended.includes(d) && { byLead: true as const }),
  });
  let used = 2;
  const shown = new Set<LeadDirective>();
  const add = (from: readonly LeadDirective[], limit: number) => {
    for (const directive of from.toReversed()) {
      const cost = Buffer.byteLength(JSON.stringify(row(directive))) + 1;
      if (used + cost > limit) continue;
      used += cost;
      shown.add(directive);
    }
  };
  for (const group of [own, ended, foreign]) {
    add(
      group.filter((d) => isSessionHold(d.text)),
      holdBytes,
    );
    add(
      group.filter((d) => !isSessionHold(d.text)),
      otherBytes,
    );
  }
  const rows = [...own, ...ended, ...foreign];
  const missing = rows.filter((d) => !shown.has(d));
  const holds = missing.filter((d) => isSessionHold(d.text));
  const others = holds.filter((d) => foreign.includes(d)).length;
  return {
    current: rows.filter((d) => shown.has(d)).map(row),
    ...(missing.length && {
      omitted: {
        holds: holds.length,
        others: missing.length - holds.length,
        ...(others && { foreign: others }),
        read,
        ...(holds.length && {
          warning: holdsWarning(holds.length, read, others),
        }),
      },
    }),
    superseded: all.filter((d) => d.state === 'superseded').length,
    retired: all.filter((d) => d.state === 'retired').length,
    cli: 'cleo session directive list',
  };
}

/** Retirements of single task notes (T15688), by the note key each one names. The first one counts. */
function noteRetirements(db: Reader): Map<string, HoldRetirement> {
  const found = new Map<string, HoldRetirement>();
  const rows = db
    .select()
    .from(schema.leadRecords)
    .where(
      and(eq(schema.leadRecords.kind, 'retire'), like(schema.leadRecords.supersedes, 'note:%')),
    )
    .orderBy(asc(schema.leadRecords.createdAt), asc(schema.leadRecords.id))
    .all();
  for (const row of rows) {
    if (!row.supersedes || found.has(row.supersedes)) continue;
    found.set(row.supersedes, {
      at: row.createdAt,
      reason: body(row).reason ?? 'reason not recorded',
      agent: row.agent,
      sessionId: row.sessionId,
    });
  }
  return found;
}

/**
 * {@link noteRetirements} of a project.
 *
 * @param projectRoot - Project root.
 * @returns Each retirement by the note key it names.
 */
export async function readNoteRetirements(
  projectRoot: string,
): Promise<ReadonlyMap<string, HoldRetirement>> {
  return noteRetirements(await getDb(projectRoot));
}

/** The notes of these tasks replayed. */
async function noteHolds(
  db: Reader,
  taskIds: readonly string[],
): Promise<Map<string, TaskHoldHistory>> {
  const { replayTaskHolds } = await import('../sessions/task-holds.js');
  const retirements = noteRetirements(db);
  const rows = db
    .select({ id: schema.tasks.id, notes: schema.tasks.notesJson })
    .from(schema.tasks)
    .where(inArray(schema.tasks.id, [...taskIds]))
    .all();
  return new Map(rows.map(({ id, notes }) => [id, replayTaskHolds(id, notes, retirements)]));
}

/**
 * Who wrote these task notes, as recorded in the audit row of the update that added each.
 * A note written before authors were recorded, or by another command, has none.
 *
 * @param projectRoot - Project root.
 * @param notes - The notes, by task and digest.
 * @returns The authors found, by digest.
 */
export async function readNoteAuthors(
  projectRoot: string,
  notes: readonly { taskId: string; digest: string }[],
): Promise<Map<string, Author>> {
  const found = new Map<string, Author>();
  if (!notes.length) return found;
  const wanted = new Set(notes.map((note) => note.digest));
  const rows = (await getDb(projectRoot))
    .select({ details: schema.auditLog.detailsJson })
    .from(schema.auditLog)
    .where(
      and(
        inArray(schema.auditLog.taskId, [...new Set(notes.map((note) => note.taskId))]),
        eq(schema.auditLog.action, 'task_updated'),
        like(schema.auditLog.detailsJson, '%"noteAuthor"%'),
      ),
    )
    .all();
  for (const { details } of rows) {
    let author: Partial<Author> & { digests?: unknown };
    try {
      author = JSON.parse(details ?? '{}').noteAuthor ?? {};
    } catch {
      continue;
    }
    const { digests, sessionId = null, agent = null } = author;
    for (const digest of Array.isArray(digests) ? digests : [])
      if (wanted.has(digest)) found.set(digest, { sessionId, agent });
  }
  return found;
}

/** Outside holds listed with their text. The ids of all others follow. */
const OUTSIDE_LISTED = 50;

/**
 * Every directive, then every STOP and HOLD in task notes, each whole and with its state.
 *
 * @param projectRoot - Project root.
 * @param taskId - Only this task. Default: every directive, and the notes of the lead's roots,
 *   of every open task below them and of the tasks its next action is about. Unretired holds on
 *   all other tasks are a group of their own, so each hold is in exactly one.
 * @returns The rows, and the tasks whose notes could not all be read.
 * @task T15688
 */
export async function listStandingInstructions(
  projectRoot: string,
  taskId?: string,
): Promise<{
  directives: LeadDirective[];
  outside?: LeadOutsideHolds;
  unreadableTasks?: string[];
}> {
  const { directives, outside, unreadable } = await readInstructions(projectRoot, taskId);
  const unreadableTasks = [
    ...unreadable,
    ...outside.flatMap((row) => (row.unreadable ? [row.taskId] : [])),
  ];
  const listed = await outsideInstructions(projectRoot, outside, OUTSIDE_LISTED);
  return {
    directives,
    ...(listed.total && { outside: listed }),
    ...(unreadableTasks.length && { unreadableTasks }),
  };
}

async function outsideInstructions(
  projectRoot: string,
  outside: Awaited<ReturnType<typeof readInstructions>>['outside'],
  limit: number,
): Promise<LeadOutsideHolds> {
  const holds = outside
    .flatMap((row) => row.standing.map((hold) => ({ ...hold, taskStatus: row.status })))
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '') || a.taskId.localeCompare(b.taskId));
  const listed = holds.slice(0, limit);
  const authors = await readNoteAuthors(projectRoot, listed);
  const idOf = (hold: { taskId: string; noteNumber: number }) =>
    `${hold.taskId}#${hold.noteNumber}`;
  return {
    total: holds.length,
    holds: listed.map((hold) => ({
      id: idOf(hold),
      taskId: hold.taskId,
      taskStatus: hold.taskStatus,
      text: hold.text,
      sessionId: authors.get(hold.digest)?.sessionId ?? null,
      agent: authors.get(hold.digest)?.agent ?? null,
      createdAt: hold.at ?? '',
      retire: `cleo session directive retire ${idOf(hold)} --reason "<why>"`,
    })),
    ...(holds.length > listed.length && { more: holds.slice(listed.length).map(idOf) }),
  };
}

type StandingInstruction = LeadDirective | (LeadOutsideHolds['holds'][number] & { outside: true });

// Keep an ordinary instruction whole. A fragment is never a standalone directive.
function instructionParts(row: StandingInstruction) {
  if (Buffer.byteLength(JSON.stringify(row)) <= 7400) return [row];
  const { text, ...source } = row;
  const chars = Array.from(text);
  // A code point costs at most six bytes in JSON, including escapes.
  const width = Math.floor((7400 - Buffer.byteLength(JSON.stringify(source)) - 80) / 6);
  if (width < 1) {
    // @sync-invariant none:local-only Do not misrepresent an oversized source as complete.
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'Directive source exceeds the page budget', {
      fix: 'Run cleo session directive list for the complete records.',
    });
  }
  const parts = Math.ceil(chars.length / width);
  return Array.from({ length: parts }, (_, i) => ({
    ...source,
    part: i + 1,
    parts,
    fragment: chars.slice(i * width, (i + 1) * width).join(''),
  }));
}

// One proof per open connection. Never retain instructions or reuse a transactional read.
const retained = new WeakMap<DatabaseSync, { cursor: string; stamp: string; total: number }>();

/**
 * Page current instructions. rules.all includes holds outside the lead's roots.
 * Hosts can opt into rules.all.text for complete IDs and text without source previews.
 * Follow nextCursor through the final page before retaining its recheckCursor. An unchanged
 * result covers this scope, never the lead seat, old instructions or session history.
 * @returns Null for a malformed or stale cursor.
 * @task T16361
 */
export async function readDirectivePage(projectRoot: string, cursor: string) {
  const textOnly = cursor === 'rules.all.text' || cursor.startsWith('rules.all.text.check.');
  const token = /^rules(?:\.all(?:\.text)?)?\.(check|[1-9]\d{0,8})\.([\w-]{43})$/.exec(cursor);
  const includeOutside = cursor.startsWith('rules.all');
  const prefix = textOnly ? 'rules.all.text' : includeOutside ? 'rules.all' : 'rules';
  if (cursor.startsWith('rules.all.text') && !textOnly) return null;
  if (cursor !== prefix && !token) return null;
  const { readDeclaredProjectIdentity } = await import('@cleocode/paths');
  const project = readDeclaredProjectIdentity(projectRoot)?.projectId;
  const tasks = await declaredTasks(projectRoot);
  const { native } = await bindTasksDomain(projectRoot);
  const stamp = () => {
    if (!native.isOpen || native.isTransaction) return null;
    // The manifest, local writes, peer commits and schema changes can each change the answer.
    const revision = native
      .prepare(
        'SELECT total_changes() AS own, data_version, schema_version FROM pragma_data_version, pragma_schema_version',
      )
      .get();
    return revision && JSON.stringify([projectRoot, project, tasks, revision]);
  };
  const before = stamp();
  const saved = retained.get(native);
  const name = includeOutside ? ('project' as const) : ('current' as const);
  if (before && saved?.cursor === cursor && saved.stamp === before)
    return {
      scope: name,
      total: saved.total,
      transferAuthorized: false as const,
      unchanged: true as const,
    };
  const { directives, unreadable, outside, incomplete } = await readInstructions(
    projectRoot,
    undefined,
    tasks,
  );
  const current: StandingInstruction[] = directives.filter((d) => d.state === 'current');
  const outsideCount = outside.reduce((sum, row) => sum + row.standing.length, 0);
  if (includeOutside && outsideCount) {
    const { holds } = await outsideInstructions(projectRoot, outside, outsideCount);
    for (const hold of holds) current.push({ ...hold, outside: true });
  }
  const unknown = [
    ...unreadable,
    ...outside.filter((row) => row.unreadable).map((row) => row.taskId),
  ];
  const coverageUnknown =
    !project || incomplete || current.some((d) => d.text === unreadableText(d.id));
  const scope = {
    scope: name,
    total: current.length,
    transferAuthorized: false as const,
  };
  const snapshot = hash(
    'sha256',
    // Bump the version if fragment boundaries change. Offsets count fragments.
    JSON.stringify([
      textOnly ? 'rules-all-text-v1' : includeOutside ? 'rules-all-v1' : 'rules-v2',
      projectRoot,
      project,
      current,
      unknown,
      coverageUnknown,
      outsideCount,
    ]),
    'base64url',
  );
  const at = (position: number | 'check') =>
    `${prefix}.${position}.${hash('sha256', snapshot + '.' + position, 'base64url')}`;
  const offset = token?.[1] === 'check' ? 'check' : Number(token?.[1] ?? 0);
  if (token && cursor !== at(offset)) return null;
  const remember = () => {
    const cursor = at('check');
    if (before && before === stamp())
      retained.set(native, { cursor, stamp: before, total: scope.total });
    return cursor;
  };
  if (offset === 'check') {
    if (unknown.length || coverageUnknown) return null;
    remember();
    return { ...scope, unchanged: true as const };
  }

  // Explicit host read only. A partial text set cannot replace retained instructions.
  if (textOnly) {
    const items = current.map((row) => ({
      id: row.id,
      text: row.text,
      ...('outside' in row && { outside: true as const }),
    }));
    const body = {
      ...scope,
      outside: outsideCount,
      items,
      sources: 'cleo session board --cursor rules.all',
    };
    if (Buffer.byteLength(JSON.stringify(body)) > 128 * 1024 - 512)
      return {
        ...scope,
        partial: true,
        items: [],
        outside: outsideCount,
        nextCursor: 'rules.all',
        omitted: { section: 'holds', count: current.length, read: body.sources },
        warning: 'Instruction text exceeds 128 KiB. Read the paged sources instead.',
      };
    if (unknown.length || coverageUnknown)
      return {
        ...body,
        partial: true,
        unreadableTasks: unknown.length,
        coverageUnknown,
        history: 'cleo session directive list',
      };
    return { ...body, partial: false, recheckCursor: remember() };
  }

  const items: ReturnType<typeof instructionParts>[number][] = [];
  const excerpts = [];
  let excerptsOmitted = 0;
  let bytes = 0;
  let remaining = current.length;
  let index = 0;
  let nextCursor: string | undefined;
  rows: for (const row of current) {
    for (const item of instructionParts(row)) {
      if (index++ < offset) continue;
      const cost = Buffer.byteLength(JSON.stringify(item)) + 1;
      // Keep room for the first full item. Previews never advance the cursor.
      if (!token && index === 1 && Buffer.byteLength(JSON.stringify(current)) > 7500) {
        for (const instruction of current) {
          const { taskId, text } = instruction;
          for (const hold of holdExcerpts(text)) {
            const excerpt = hold.split(/(?<=[.!?])\s/u, 1)[0];
            const read = 'cleo session directive list' + (taskId ? ` --task ${taskId}` : '');
            const preview = {
              taskId,
              excerpt,
              read,
              ...('outside' in instruction && { outside: true }),
            };
            const size = Buffer.byteLength(JSON.stringify(preview)) + 1;
            if (bytes + cost + size > 7500) {
              excerptsOmitted++;
              continue;
            }
            excerpts.push(preview);
            bytes += size;
          }
        }
      }
      if (bytes + cost > 7500) {
        nextCursor = at(index - 1);
        break rows;
      }
      items.push(item);
      bytes += cost;
    }
    remaining--;
  }
  if (token && !items.length) return null;
  const partial = !!nextCursor || !!unknown.length || coverageUnknown;
  return {
    ...scope,
    partial,
    ...(excerpts.length && { excerpts }),
    ...(excerptsOmitted && { excerptsOmitted }),
    items,
    outside: outsideCount,
    history: 'cleo session directive list',
    ...(includeOutside &&
      !token &&
      nextCursor && { textRead: 'cleo session board --cursor rules.all.text' }),
    ...(unknown.length && { unreadableTasks: unknown.length }),
    ...(coverageUnknown && { coverageUnknown: true }),
    ...(nextCursor && {
      nextCursor,
      warning: 'Read all pages before acting. Excerpts are incomplete and can omit conditions.',
      omitted: {
        section: 'holds',
        count: remaining,
        read: `cleo session board --cursor ${nextCursor}`,
      },
    }),
    ...(!partial && { recheckCursor: remember() }),
  };
}

/** The rows of {@link listStandingInstructions}, with the notes outside the lead's tasks replayed. */
async function readInstructions(
  projectRoot: string,
  taskId?: string,
  declared?: Awaited<ReturnType<typeof declaredTasks>>,
): Promise<{
  directives: LeadDirective[];
  unreadable: string[];
  incomplete: boolean;
  outside: (TaskHoldHistory & { taskId: string; status: string })[];
}> {
  const directives = await listLeadDirectives(projectRoot, taskId);
  const { ids, roots } =
    declared ??
    (taskId === undefined ? await declaredTasks(projectRoot) : { ids: [taskId], roots: [] });
  const [lead] = ids;
  if (!lead) return { directives, unreadable: [], outside: [], incomplete: true };
  const db = await getDb(projectRoot);
  const histories = await noteHolds(db, ids);
  const outside: (TaskHoldHistory & { taskId: string; status: string })[] = [];
  const native = getNativeTasksDb(projectRoot);
  const { readLeadAction, readOtherNotes, replayTaskHolds, retiredBy } = await import(
    '../sessions/task-holds.js'
  );
  if (taskId === undefined && native) {
    // The views also read the tasks of the next action, so this list must hold them too.
    const { taskIds } = await readLeadAction(native, lead, histories.get(lead)?.notes ?? []);
    const named = taskIds.filter((id) => !histories.has(id));
    for (const [id, row] of await noteHolds(db, named)) histories.set(id, row);
    const retirements = noteRetirements(db);
    for (const { taskId: id, status, notes, below } of readOtherNotes(native, roots)) {
      if (histories.has(id)) continue;
      const row = replayTaskHolds(id, notes, retirements);
      if (below) histories.set(id, row);
      else outside.push({ taskId: id, status, ...row });
    }
  }
  const holds = [...histories.values()].flatMap(({ standing, retired }) => [
    ...standing.map((hold) => ({ ...hold, retirement: undefined })),
    ...retired,
  ]);
  const authors = await readNoteAuthors(projectRoot, [
    ...holds,
    ...holds.flatMap(({ taskId, retirement }) =>
      retirement?.digest ? [{ taskId, digest: retirement.digest }] : [],
    ),
  ]);
  return {
    directives: [
      ...directives,
      ...holds
        .sort((a, b) => a.taskId.localeCompare(b.taskId) || a.noteNumber - b.noteNumber)
        .map(({ taskId, noteNumber, at, text, digest, retirement }): LeadDirective => {
          const author = authors.get(digest);
          return {
            id: `${taskId}#${noteNumber}`,
            taskId,
            text,
            state: retirement ? 'retired' : 'current',
            ...(retirement && {
              reason: retirement.reason,
              ...(retirement.at && { closedAt: retirement.at }),
              closedBy: retiredBy(retirement, authors.get(retirement.digest ?? '')),
            }),
            source: 'task-note',
            sessionId: author?.sessionId ?? null,
            agent: author?.agent ?? null,
            createdAt: at ?? '',
          };
        }),
    ],
    unreadable: [...histories].flatMap(([id, row]) => (row.unreadable ? [id] : [])),
    incomplete: !native || ids.some((id) => !histories.has(id)),
    outside,
  };
}

/**
 * The hold counts every lead view gives, for a view that reads no board (T15688).
 *
 * @param projectRoot - Project root.
 * @returns The lead's holds, and the line about all others.
 */
export async function standingHoldCounts(
  projectRoot: string,
): Promise<{ holdsTotal?: number; outsideHolds?: string }> {
  const { directives, outside } = await readInstructions(projectRoot);
  const { outsideHoldsLine } = await import('../sessions/task-holds.js');
  const holdsTotal = directives.filter(
    (row) => row.source === 'task-note' && row.state === 'current',
  ).length;
  const line = outsideHoldsLine(
    outside.reduce((n, row) => n + row.standing.length, 0),
    outside.filter((row) => row.unreadable).length,
  );
  return { ...(holdsTotal && { holdsTotal }), ...(line && { outsideHolds: line.text }) };
}

/** The declared continuation task, then the other roots: alone, and with the source task last. */
async function declaredTasks(projectRoot: string): Promise<{ ids: string[]; roots: string[] }> {
  const none = { ids: [], roots: [] };
  const { readDeclaredProjectIdentity } = await import('@cleocode/paths');
  const identity = readDeclaredProjectIdentity(projectRoot);
  if (!identity) return none;
  const { readProjectResumeAnchors } = await import('../project-info.js');
  const { declaration } = readProjectResumeAnchors(projectRoot, identity.projectId);
  if (declaration.status !== 'valid') return none;
  const { continuation, rootTaskIds, source } = declaration.anchors;
  const first = continuation?.kind === 'task' ? [continuation.id] : [];
  const roots = [...new Set([...first, ...rootTaskIds])];
  const last = source.kind === 'task' ? [source.id] : [];
  return { ids: [...new Set([...roots, ...last])], roots };
}

/** The declared continuation task, else the first root, else null (project-wide). */
async function defaultRoot(projectRoot: string): Promise<string | null> {
  return (await declaredTasks(projectRoot)).ids[0] ?? null;
}

async function caller(projectRoot: string, action: string): Promise<Author> {
  const { requireBoundSession } = await import('./session-store.js');
  const session = await requireBoundSession(action, projectRoot);
  return {
    sessionId: session?.id ?? null,
    agent: process.env['CLEO_AGENT_ID'] || session?.agentIdentifier || session?.agent || null,
  };
}

async function required(value: string | undefined, name: string): Promise<string> {
  const text = value?.trim();
  if (!text) {
    // @sync-invariant none:input-shape a blank field is refused before anything is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, `${name} is required`, {
      fix: 'cleo session directive --help',
    });
  }
  const { containsSecret } = await import('../memory/redaction.js');
  if (containsSecret(text)) {
    // @sync-invariant none:input-shape a credential is refused before anything is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, `${name} contains a credential or a key path`, {
      fix: 'Name where the secret is kept instead of quoting it. Every later lead read repeats this text.',
    });
  }
  return text;
}

function insert(
  tx: Pick<Db, 'insert'>,
  author: Author,
  row: { kind: 'directive' | 'retire'; taskId: string | null; supersedes?: string },
  value: { text?: string; reason?: string; source?: 'session-end' },
  at = Date.now(),
): string {
  const id = uuidv7();
  tx.insert(schema.leadRecords)
    .values({
      ...row,
      ...author,
      id,
      bodyJson: JSON.stringify(value),
      createdAt: new Date(at).toISOString(),
    })
    .run();
  return id;
}

function find(all: readonly LeadDirective[], id: string): LeadDirective {
  const found = all.find((d) => d.id === id);
  if (found?.state === 'current') return found;
  // @sync-invariant lead.directive.supersede-current a finished directive is never superseded again here
  throw new CleoError(
    found ? ExitCode.VERSION_CONFLICT : ExitCode.NOT_FOUND,
    found
      ? `Directive ${id} is already ${found.state}${found.supersededBy ? ` by ${found.supersededBy.join(', ')}` : ''}`
      : `Directive ${id} not found`,
    {
      fix: found
        ? 'Another writer changed it first. Read cleo session directive list, then act on the current directive.'
        : 'cleo session directive list',
    },
  );
}

/**
 * Record a standing directive.
 *
 * @param projectRoot - Project root.
 * @param input - The whole instruction and the root task it stands on (default: the declared continuation root).
 * @returns The stored directive.
 * @throws CleoError when the text is blank or holds a credential, or the task is unknown.
 */
export async function addLeadDirective(
  projectRoot: string,
  input: { text: string; taskId?: string },
): Promise<{ directive: LeadDirective }> {
  const text = await required(input.text, 'text');
  const taskId = input.taskId ?? (await defaultRoot(projectRoot));
  const author = await caller(projectRoot, 'add a directive');
  const db = await getDb(projectRoot);
  return db.transaction(
    (tx) => {
      if (
        taskId &&
        !tx
          .select({ id: schema.tasks.id })
          .from(schema.tasks)
          .where(eq(schema.tasks.id, taskId))
          .get()
      ) {
        // @sync-invariant none:input-shape an unknown task is refused before anything is written
        throw new CleoError(ExitCode.NOT_FOUND, `Task ${taskId} not found`, {
          fix: 'cleo find "<title words>"',
        });
      }
      const id = insert(tx, author, { kind: 'directive', taskId }, { text });
      return { directive: find(readAll(tx), id) };
    },
    { behavior: 'immediate' },
  );
}

/**
 * Replace a current directive. The old row stays, listed as superseded.
 *
 * @param projectRoot - Project root.
 * @param input - The directive to replace, its whole new text and why.
 * @returns The new directive and the superseded one.
 * @throws CleoError when the directive is not current, or the text is refused as in {@link addLeadDirective}.
 */
export async function replaceLeadDirective(
  projectRoot: string,
  input: { id: string; text: string; reason?: string },
): Promise<{ directive: LeadDirective; superseded: LeadDirective }> {
  const text = await required(input.text, 'text');
  const reason = input.reason === undefined ? undefined : await required(input.reason, 'reason');
  const author = await caller(projectRoot, 'replace a directive');
  const db = await getDb(projectRoot);
  return db.transaction(
    (tx) => {
      const before = readAll(tx);
      const { taskId } = find(before, input.id);
      const id = insert(
        tx,
        author,
        { kind: 'directive', taskId, supersedes: input.id },
        { text, reason },
      );
      const after = readAll(tx);
      const superseded = after.find((d) => d.id === input.id) ?? find(before, input.id);
      return { directive: find(after, id), superseded };
    },
    { behavior: 'immediate' },
  );
}

/** Retire the hold of one task note (T15688). The note stays; the row names it, who, when and why. */
async function retireTaskNoteHold(
  projectRoot: string,
  taskId: string,
  noteNumber: number,
  reason: string,
): Promise<{ directive: LeadDirective }> {
  const id = `${taskId}#${noteNumber}`;
  const author = await caller(projectRoot, 'retire a hold');
  const db = await getDb(projectRoot);
  const refuse = (code: ExitCode, message: string, fix: string): never => {
    // @sync-invariant lead.directive.supersede-current only a standing hold of a plain note is retired here
    throw new CleoError(code, message, { fix });
  };
  const list = `cleo session directive list --task ${taskId}`;
  const history = (await noteHolds(db, [taskId])).get(taskId);
  if (!history)
    return refuse(ExitCode.NOT_FOUND, `Task ${taskId} not found`, 'cleo find "<title words>"');
  const hold = history.standing.find((row) => row.noteNumber === noteNumber);
  if (!hold) {
    const gone = history.retired.find((row) => row.noteNumber === noteNumber);
    return gone
      ? refuse(ExitCode.VERSION_CONFLICT, `The hold in ${id} is already retired`, list)
      : refuse(ExitCode.NOT_FOUND, `Note ${noteNumber} of ${taskId} holds no STOP or HOLD`, list);
  }
  const { key } = hold;
  if (!key)
    return refuse(
      ExitCode.VALIDATION_ERROR,
      `The hold in ${id} is part of a saved checkpoint`,
      `Save a new checkpoint without it, or withdraw that one: cleo update ${taskId} --retire-handoff`,
    );
  // Notes are append-only, so the key read above still names this note. A second retirement
  // of it by a racing writer changes nothing: the first one counts.
  insert(db, author, { kind: 'retire', taskId, supersedes: key }, { reason });
  const { directives } = await listStandingInstructions(projectRoot, taskId);
  const directive = directives.find((row) => row.id === id);
  return directive ? { directive } : refuse(ExitCode.NOT_FOUND, `${id} not found`, list);
}

/**
 * Withdraw a current directive, or the STOP or HOLD of one task note. It stays, listed as
 * retired.
 *
 * @param projectRoot - Project root.
 * @param input - The directive id, or `<taskId>#<note number>`, and why it no longer applies.
 * @returns The retired directive.
 * @throws CleoError when it does not stand, a checkpoint carries it, or the reason is blank.
 */
export async function retireLeadDirective(
  projectRoot: string,
  input: { id: string; reason: string },
): Promise<{ directive: LeadDirective }> {
  const reason = await required(input.reason, 'reason');
  const note = /^(T\d+)#([1-9]\d*)$/.exec(input.id);
  if (note?.[1]) return retireTaskNoteHold(projectRoot, note[1], Number(note[2]), reason);
  const author = await caller(projectRoot, 'retire a directive');
  const db = await getDb(projectRoot);
  return db.transaction(
    (tx) => {
      const before = readAll(tx);
      const target = find(before, input.id);
      insert(
        tx,
        author,
        { kind: 'retire', taskId: target.taskId, supersedes: target.id },
        { reason },
      );
      return { directive: readAll(tx).find((d) => d.id === target.id) ?? target };
    },
    { behavior: 'immediate' },
  );
}

/**
 * The STOP and HOLD instructions in session-end text: each paragraph of the
 * note from its first hold line on, so later holds in it are kept too, and each
 * written blocker or next step whole. What counts as a hold is decided by
 * {@link isSessionHold} alone, as on the board's scan.
 *
 * @param note - The session-end note.
 * @param items - The written blockers and next steps.
 * @returns The distinct instructions in order.
 */
export function sessionHolds(
  note: string | null | undefined,
  items: readonly string[] = [],
): string[] {
  const found = (note ?? '').split(/\n[ \t]*\n/).flatMap((paragraph) => {
    const lines = paragraph.split('\n');
    const first = lines.findIndex((line) => isSessionHold(line));
    return first < 0 ? [] : [lines.slice(first).join('\n')];
  });
  const kept = items.filter((item) => isSessionHold(item));
  return [...new Set([...found, ...kept].map((text) => text.trim()))];
}

/**
 * Which session-end texts are already directives, so a board that also scans
 * old handoffs shows a hold once and never brings back a retired one. A hold
 * written before directives existed matches nothing and stays visible.
 *
 * @param projectRoot - Project root.
 * @returns A test for one written text of an ended session; `item` marks a blocker or next step.
 */
export async function readRecordedHolds(
  projectRoot: string,
): Promise<(session: { id: string; endedAt: string }, text: string, item: boolean) => boolean> {
  const { redactContent } = await import('../memory/redaction.js');
  const all = await listLeadDirectives(projectRoot);
  return (session, text, item) => {
    const holds = item ? sessionHolds(null, [text]) : sessionHolds(text);
    return (
      holds.length > 0 &&
      holds.every((hold) => {
        const { content } = redactContent(hold);
        return all.some(
          (d) =>
            d.text === content &&
            // The same words written again after a retirement are a new hold.
            (d.sessionId === session.id || !d.closedAt || d.closedAt >= session.endedAt),
        );
      })
    );
  };
}

/**
 * Keep a STOP or HOLD written only at session end as a standing directive on
 * the declared continuation root, so no later session or note can hide it.
 * It never refuses and never clips: a read that has no room counts it instead.
 * Repeating a call adds nothing.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The session that ends.
 * @param handoff - Its note, blockers and next steps. Generated ones are never a hold.
 * @param open - The caller's open write transaction, to commit with it. Default: its own.
 * @returns The ids of the directives recorded.
 */
export async function captureSessionHolds(
  projectRoot: string,
  sessionId: string,
  handoff: {
    note?: string | null;
    nextAction?: string | null;
    continuation?: { blockers?: readonly string[]; nextActions?: readonly string[] } | null;
    generatedContinuation?: boolean;
    orphan?: object;
  },
  open?: Pick<Db, 'select' | 'insert'>,
): Promise<string[]> {
  const { nextAction, continuation } = handoff;
  const holds = sessionHolds(
    handoff.note,
    handoff.generatedContinuation || handoff.orphan
      ? []
      : [
          ...(continuation?.blockers ?? []),
          ...(nextAction ? [nextAction] : []),
          ...(continuation?.nextActions ?? []),
        ],
  );
  if (!holds.length) return [];
  const { redactContent } = await import('../memory/redaction.js');
  const root = await defaultRoot(projectRoot);
  const record = (tx: Pick<Db, 'select' | 'insert'>): string[] => {
    const exists = (id: string) =>
      tx.select({ id: schema.tasks.id }).from(schema.tasks).where(eq(schema.tasks.id, id)).get();
    const taskId = root && exists(root) ? root : null;
    const session = tx
      .select({ agent: schema.sessions.agent, identifier: schema.sessions.agentIdentifier })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .get();
    const author = { sessionId, agent: session?.identifier ?? session?.agent ?? null };
    const at = Date.now();
    return holds.flatMap((hold, i) => {
      const text = redactContent(hold).content;
      // A retired capture stays retired when the same end is retried.
      if (
        readAll(tx).some(
          (d) => d.text === text && (d.state === 'current' || d.sessionId === sessionId),
        )
      )
        return [];
      // One instant each keeps the written order: ids made in the same millisecond do not sort.
      return [
        insert(tx, author, { kind: 'directive', taskId }, { text, source: 'session-end' }, at + i),
      ];
    });
  };
  if (open) return record(open);
  return (await getDb(projectRoot)).transaction(record, { behavior: 'immediate' });
}
