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
import type { LeadDirective, ResumeDirectives } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { asc, count, eq, gt, inArray, sql } from 'drizzle-orm';
import { uuidv7 } from '../cloud/uuidv7.js';
import { CleoError } from '../errors.js';
import { redactContent } from '../memory/redaction.js';
import { isSessionHold } from '../sessions/handoff.js';
import { checkpointInstructions, newestLeadHandoff } from '../sessions/resume-lead.js';
import { safeParseJson } from './parsers.js';
import { mintedRowUid, parseStoreTimestamp } from './row-identity.js';
import { getDb, getNativeTasksDb } from './sqlite.js';
import { currentWriteActorSession, resolveAuditActor } from './sync/write-actor.js';
import * as schema from './tasks-schema.js';

/**
 * Bytes the current directives may take in a lead read. It decides what that read shows,
 * never what may be recorded: an add is not refused for size.
 */
export const DIRECTIVE_BUDGET_BYTES = 2048;

type Row = typeof schema.leadRecords.$inferSelect;
type Db = Awaited<ReturnType<typeof getDb>>;
type Reader = Pick<Db, 'select'>;

/** Who writes a record. */
interface Author {
  sessionId: string | null;
  agent: string | null;
}

type Body = Partial<
  Pick<LeadDirective, 'text' | 'reason' | 'source' | 'beforeNote' | 'recovered'>
> & {
  noteDigest?: string;
  repeat?: number;
  writeOrder?: number;
};

function body(row: Row): Body {
  try {
    const value: unknown = JSON.parse(row.bodyJson);
    if (typeof value === 'object' && value !== null) return value;
  } catch {
    // An unreadable body is reported in the text below, never skipped.
  }
  return {};
}

type Occurrences = Map<string, Map<string, LeadDirective[]>>;

// UUIDv7 suffixes are random within a millisecond. Preserve the writer's order
// across transactions and replicas. Legacy or unreadable bodies sort at zero.
const writeOrder = sql<number>`coalesce(case when json_valid(${schema.leadRecords.bodyJson})
  then json_extract(${schema.leadRecords.bodyJson}, '$.writeOrder') end, 0)`;

function readAll(db: Reader, index?: Occurrences): LeadDirective[] {
  const rows = db
    .select()
    .from(schema.leadRecords)
    .orderBy(asc(schema.leadRecords.createdAt), writeOrder, asc(schema.leadRecords.id))
    .all();
  const successors = new Map<string, Row[]>();
  for (const row of rows) {
    if (!row.supersedes) continue;
    const list = successors.get(row.supersedes) ?? [];
    list.push(row);
    successors.set(row.supersedes, list);
  }
  return rows
    .filter((row) => row.kind === 'directive')
    .map((row) => {
      const { text, source, beforeNote, recovered, noteDigest, repeat } = body(row);
      const after = successors.get(row.id) ?? [];
      const replacedBy = after.filter((next) => next.kind === 'directive');
      const retired = after.some((next) => next.kind === 'retire');
      const closedAt = after[0]?.createdAt;
      const reason = after.map((next) => body(next).reason).find(Boolean);
      const directive: LeadDirective = {
        id: row.id,
        taskId: row.taskId,
        text: text ?? `Unreadable directive ${row.id}. Ask its author before acting.`,
        state: replacedBy.length ? 'superseded' : retired ? 'retired' : 'current',
        ...(row.supersedes && { supersedes: row.supersedes }),
        ...(replacedBy.length && { supersededBy: replacedBy.map((next) => next.id) }),
        ...(reason && { reason }),
        ...(closedAt && { closedAt }),
        ...(source === 'session-end' && { source }),
        ...(source === 'task-note' && { source, beforeNote, ...(recovered && { recovered }) }),
        sessionId: row.sessionId,
        agent: row.agent,
        createdAt: row.createdAt,
      };
      if (index && source === 'task-note' && noteDigest && row.taskId) {
        const task = index.get(row.taskId) ?? new Map<string, LeadDirective[]>();
        const key = `${noteDigest}/${repeat ?? 0}`;
        const list = task.get(key) ?? [];
        list.push(directive);
        task.set(key, list);
        index.set(row.taskId, task);
      }
      return directive;
    });
}

function boardRows(
  all: readonly LeadDirective[],
  detail: DirectiveDetail,
): ResumeDirectives['current'] {
  return all
    .filter((d) => d.state === 'current')
    .map(({ id, taskId, text, supersedes, source, sessionId }) => ({
      id,
      taskId,
      text,
      ...(supersedes && { supersedes }),
      ...(source && { source }),
      sessionId,
    }))
    .map((row) =>
      detail === 'full'
        ? row
        : {
            ...(detail === 'id' && { id: row.id }),
            ...(!row.source && !isSessionHold(row.text) && { taskId: row.taskId }),
            text: row.text,
          },
    );
}

const standing = (d: LeadDirective) => d.source !== 'task-note';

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
  const { all } = await readWithTaskHolds(projectRoot);
  return taskId === undefined ? all : all.filter((d) => d.taskId === taskId);
}

/**
 * The directives part of every lead read. Standing STOPs and HOLDs take priority,
 * followed by task holds and then other rules. Every instruction shown is whole.
 * The projection counts omissions and names the command to list them.
 *
 * @param projectRoot - Project root.
 * @param holdBytes - Room for STOPs and HOLDs. Other directives never take the total past
 *   {@link DIRECTIVE_BUDGET_BYTES}.
 * @returns The projection, or undefined when there are no records or coverage gaps.
 */
export async function readResumeDirectives(
  projectRoot: string,
  holdBytes = DIRECTIVE_BUDGET_BYTES,
): Promise<ResumeDirectives | undefined> {
  return (await readLeadRecords(projectRoot, holdBytes)).directives;
}

/** Share one directive snapshot with the board and all of its note previews. */
export async function readLeadRecords(projectRoot: string, holdBytes = DIRECTIVE_BUDGET_BYTES) {
  const index: Occurrences = new Map();
  const { all, unreadable } = await readWithTaskHolds(projectRoot, index);
  // Reordered notes retain their occurrence identity. The stored position is
  // the one at capture, never a license to mask a different note after sync.
  function locate(taskId: string, history: readonly unknown[] | string | null) {
    const matched = new Map<number, LeadDirective[]>();
    const task = index.get(taskId);
    if (!task || !history) return matched;
    const notes = typeof history === 'string' ? safeParseJson<readonly string[]>(history) : history;
    if (!Array.isArray(notes)) return matched;
    const seen = new Map<string, number>();
    for (const [i, note] of notes.entries()) {
      if (typeof note !== 'string') continue;
      const repeat = seen.get(note) ?? 0;
      seen.set(note, repeat + 1);
      const rows = task.get(`${hash('sha256', note, 'base64url')}/${repeat}`);
      if (rows) matched.set(i + 1, rows);
    }
    return matched;
  }
  return { all, unreadable, directives: fitDirectives(all, { holdBytes }, unreadable), locate };
}

/** How much of each directive a read shows, richest first. The text is always whole. */
export type DirectiveDetail = 'full' | 'id' | 'text';

/**
 * {@link readResumeDirectives} over directives already read, for a caller that tries more
 * than one size.
 *
 * @param all - Every directive, oldest first.
 * @param fit - Room for STOPs and HOLDs, room for the total once other directives are
 *   added, and which fields each row keeps.
 * @param unreadable - Task histories still awaiting extraction or repair.
 * @returns The projection, or undefined when there are no records or coverage gaps.
 */
export function fitDirectives(
  all: readonly LeadDirective[],
  fit: { holdBytes: number; otherBytes?: number; detail?: DirectiveDetail },
  unreadable = 0,
): ResumeDirectives | undefined {
  if (!all.length && !unreadable) return undefined;
  const { holdBytes, otherBytes = DIRECTIVE_BUDGET_BYTES, detail = 'full' } = fit;
  const rows = boardRows(all.filter(standing), detail);
  const captured = all.filter((d) => d.source === 'task-note');
  // A replay can recover years of holds. Give standing STOPs first choice, then
  // newly written task holds, then recovered ones.
  const notes = boardRows(
    captured.sort(
      (a, b) =>
        Number(!!a.recovered) - Number(!!b.recovered) ||
        b.createdAt.localeCompare(a.createdAt) ||
        (b.beforeNote ?? 0) - (a.beforeNote ?? 0),
    ),
    detail,
  );
  const newest = rows.toReversed();
  const holds = new Set(newest.filter((row) => isSessionHold(row.text)));
  const others = newest.filter((row) => !holds.has(row));
  // Only anonymous previews can share text. Full records still retire independently.
  const first = new Map<string, (typeof rows)[number]>();
  if (detail === 'text') {
    for (const row of [...holds, ...notes]) {
      const copy = first.get(row.text);
      if (copy) copy.copies = (copy.copies ?? 1) + 1;
      else first.set(row.text, row);
    }
  }
  let used = 2;
  const fitting = (from: typeof rows, limit: number, prior: typeof rows = []) => {
    const included = new Set(prior);
    return from.filter((row) => {
      const original = first.get(row.text);
      if (original && original !== row) return included.has(original);
      const cost = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (used + cost > limit) return false;
      used += cost;
      if (original) included.add(row);
      return true;
    });
  };
  const selected = fitting([...holds], holdBytes);
  const afterStanding = used;
  let taskHolds = fitting(notes, holdBytes, selected);
  // A board with its own size check can cover every task hold and still
  // have room for rules. Charge only standing records to the rule budget.
  const taskBytes = used - afterStanding;
  let rules = fitting(others, Math.max(otherBytes, Math.min(holdBytes, otherBytes + taskBytes)));
  // Only on a partial read, reserve up to a third of the remaining room for
  // owner rules. A backlog of recovered task notes must not evict them all.
  if (taskHolds.length < notes.length && others.length && !rules.length) {
    used = afterStanding;
    rules = fitting(others, used + Math.min(DIRECTIVE_BUDGET_BYTES, (holdBytes - used) / 3));
    taskHolds = fitting(notes, holdBytes, selected);
  }
  const shown = new Set([...selected, ...rules]);
  const omitted = notes.length - taskHolds.length;
  return {
    current: [...rows.filter((row) => shown.has(row)), ...taskHolds].filter(
      (row) => !first.has(row.text) || first.get(row.text) === row,
    ),
    ...((captured.length || unreadable) && {
      taskHolds: {
        captured: captured.length,
        recovered: captured.filter((d) => d.recovered).length,
        unreadable,
        omitted,
      },
    }),
    ...((omitted || shown.size < rows.length) && {
      omitted: {
        holds: holds.size - selected.length + omitted,
        others: others.length - rules.length,
        read: 'cleo session directive list',
      },
    }),
    superseded: all.filter((d) => d.state === 'superseded').length,
    retired: all.filter((d) => d.state === 'retired').length,
    cli: 'cleo session directive list',
  };
}

/** The declared continuation task, else the first root, else null (project-wide). */
async function defaultRoot(projectRoot: string): Promise<string | null> {
  const { readDeclaredProjectIdentity } = await import('@cleocode/paths');
  const identity = readDeclaredProjectIdentity(projectRoot);
  if (!identity) return null;
  const { readProjectResumeAnchors } = await import('../project-info.js');
  const { declaration } = readProjectResumeAnchors(projectRoot, identity.projectId);
  if (declaration.status !== 'valid') return null;
  const { continuation, rootTaskIds } = declaration.anchors;
  return continuation?.kind === 'task' ? continuation.id : (rootTaskIds[0] ?? null);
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

// @sync-side-effect lead.directive.supersede-current order same-millisecond appends locally without excluding concurrent successors on other devices
function insert(
  tx: Pick<Db, 'select' | 'insert'>,
  author: Author,
  row: { kind: 'directive' | 'retire'; taskId: string | null; supersedes?: string },
  value: Body,
  at = Date.now(),
  occurrence?: string,
): string {
  const id = occurrence ?? uuidv7();
  const createdAt = new Date(at).toISOString();
  // Task occurrences already carry a deterministic note position. Only standing
  // writes need an ordinal, reserved inside the writer's transaction.
  const order = occurrence
    ? 0
    : tx
        .select({ next: sql<number>`coalesce(max(${writeOrder}) + 1, 0)` })
        .from(schema.leadRecords)
        .where(eq(schema.leadRecords.createdAt, createdAt))
        .get()?.next;
  const write = tx.insert(schema.leadRecords).values({
    ...row,
    ...author,
    id,
    bodyJson: JSON.stringify(order ? { ...value, writeOrder: order } : value),
    createdAt,
  });
  if (occurrence) write.onConflictDoNothing({ target: schema.leadRecords.id }).run();
  else write.run();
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

/**
 * Withdraw a current directive. Its row stays, listed as retired.
 *
 * @param projectRoot - Project root.
 * @param input - The directive and why it no longer applies.
 * @returns The retired directive.
 * @throws CleoError when the directive is not current or the reason is blank.
 */
export async function retireLeadDirective(
  projectRoot: string,
  input: { id: string; reason: string },
): Promise<{ directive: LeadDirective }> {
  const reason = await required(input.reason, 'reason');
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

type NoteWriter = Pick<Db, 'insert' | 'delete' | 'select'>;
const noteColumns = {
  id: schema.tasks.id,
  uid: schema.tasks.uid,
  createdAt: schema.tasks.createdAt,
  updatedAt: schema.tasks.updatedAt,
  notesJson: schema.tasks.notesJson,
};

/** Extract only committed source bytes, keeping malformed histories pending for repair. */
function extractTaskHolds(
  tx: NoteWriter,
  task: Pick<typeof schema.tasks.$inferSelect, keyof typeof noteColumns>,
  previous?: string | null,
): boolean {
  let notes: unknown;
  try {
    notes = JSON.parse(task.notesJson ?? '[]');
  } catch {
    return false;
  }
  if (!Array.isArray(notes)) return false;
  // An older writer may have left an unprocessed prefix. Never credit the
  // current agent with a STOP they merely carried forward.
  const prior = safeParseJson<readonly string[]>(previous);
  const checkpoint = newestLeadHandoff(task.id, notes);
  const seen = new Map<string, number>();
  let complete = true;
  for (const [i, note] of notes.entries()) {
    const recovered = previous === undefined || (Array.isArray(prior) && prior[i] === note);
    if (typeof note !== 'string') {
      complete = false;
      continue;
    }
    const stamp = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC: /.exec(note);
    const text = stamp ? note.slice(stamp[0].length) : note;
    const instructions = checkpointInstructions(text) ?? [text];
    const holds = new Set(instructions.flatMap((item) => sessionHolds(item)));
    if (!holds.size) continue;
    // Identity follows the task across renumbering and the occurrence across
    // edits to unrelated notes. An exact repeat after retirement is a new hold.
    const owner = task.uid ?? mintedRowUid('project', 'tasks_tasks', [task.id], task.createdAt);
    const repeat = seen.get(note) ?? 0;
    seen.set(note, repeat + 1);
    const date = stamp?.[1]
      ? Date.parse(stamp[1].replace(' ', 'T') + 'Z')
      : Date.parse(task.updatedAt ?? task.createdAt);
    for (const hold of holds) {
      const id = mintedRowUid(
        'project',
        'tasks_lead_records',
        ['task-note', owner, note, repeat, hold],
        task.createdAt,
      );
      insert(
        tx,
        {
          sessionId: recovered ? null : (currentWriteActorSession() ?? null),
          agent: recovered ? null : resolveAuditActor(),
        },
        { kind: 'directive', taskId: task.id },
        {
          source: 'task-note',
          text: redactContent(hold).content,
          beforeNote: i + 1,
          recovered,
          repeat,
          noteDigest: hash('sha256', note, 'base64url'),
        },
        Number.isFinite(date) ? date : 0,
        id,
      );
      // A validated checkpoint explicitly naming this root closes only
      // earlier occurrences on this same task. Ordinary notes never do.
      if (checkpoint && i + 1 < checkpoint.noteNumber) {
        const stampedAt = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC: /.exec(checkpoint.note)?.[1];
        const at = stampedAt ? Date.parse(stampedAt.replace(' ', 'T') + 'Z') : date;
        insert(
          tx,
          { sessionId: null, agent: null },
          { kind: 'retire', taskId: task.id, supersedes: id },
          {
            reason:
              'Superseded by the typed checkpoint on ' +
              task.id +
              ' at note ' +
              checkpoint.noteNumber,
          },
          Number.isFinite(at) ? at : 0,
          mintedRowUid('project', 'tasks_lead_records', ['task-checkpoint', id], task.createdAt),
        );
      }
    }
  }
  return complete;
}

/** Capture the stored task history under the task writer's transaction, including claim-only updates. */
export function captureTaskHolds(
  tx: NoteWriter,
  taskId: string,
  previous: string | null = null,
  birth?: string,
): void {
  const pending = schema.pendingNoteHolds;
  const task = tx.select(noteColumns).from(schema.tasks).where(eq(schema.tasks.id, taskId)).get();
  // Overwrite imports re-key after upsert. Use the replacement birth now,
  // so the next append cannot recreate a hold under the new task identity.
  const priorBirth = parseStoreTimestamp(birth);
  if (
    task &&
    birth &&
    (priorBirth === null || priorBirth !== parseStoreTimestamp(task.createdAt))
  ) {
    task.uid = null;
    previous = null;
  }
  if (task && extractTaskHolds(tx, task, previous)) {
    tx.delete(pending).where(eq(pending.taskId, taskId)).run();
  }
}

/** The steady-state read probes an empty index. Only upgrades and bypassed writers need catch-up. */
async function readWithTaskHolds(projectRoot: string, index?: Occurrences) {
  const db = await getDb(projectRoot);
  const pending = schema.pendingNoteHolds;
  const native = getNativeTasksDb(projectRoot);
  // A table rebuild can drop derived triggers. Restore and reseed from the
  // same idempotent migration before trusting an empty queue.
  const missingTriggers =
    native &&
    native
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('tasks_note_holds_ai','tasks_note_holds_au')",
      )
      .get()?.['n'] !== 2;
  const backlog = () => db.select({ n: count() }).from(pending).get()?.n ?? 0;
  if (!missingTriggers && !backlog()) return { all: readAll(db, index), unreadable: 0 };
  const { getTaskAccessor } = await import('./data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  if (missingTriggers) {
    const { resolveCorePackageMigrationsFolder } = await import('./resolve-migrations-folder.js');
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const path = join(
      resolveCorePackageMigrationsFolder('drizzle-cleo-project'),
      '20261224110000_t15688-pending-note-holds',
      'migration.sql',
    );
    const sql = readFileSync(path, 'utf8');
    await accessor.transaction(async () => native.exec(sql));
  }
  const total = backlog();
  let after: string | undefined;
  // A large upgrade must not monopolize the writer lock or chase concurrent
  // changes forever. Leave unreadable rows queued and count every residual id.
  for (let left = total; left > 0; left -= 100) {
    const last: string | undefined = await accessor.transaction(async () => {
      const page = db
        .select(noteColumns)
        .from(pending)
        .innerJoin(schema.tasks, eq(schema.tasks.id, pending.taskId))
        .where(after === undefined ? undefined : gt(pending.taskId, after))
        .orderBy(asc(pending.taskId))
        .limit(Math.min(100, left))
        .all();
      const done = page.filter((task) => extractTaskHolds(db, task)).map((task) => task.id);
      if (done.length) db.delete(pending).where(inArray(pending.taskId, done)).run();
      return page.at(-1)?.id;
    });
    if (last === undefined) break;
    after = last;
  }
  return { all: readAll(db, index), unreadable: total ? backlog() : 0 };
}

/**
 * Which session-end texts are already directives, so a board that also scans
 * old handoffs shows a hold once and never brings back a retired one. A hold
 * written before directives existed matches nothing and stays visible.
 *
 * @param projectRoot - Project root.
 * @param snapshot - Records the board already read, including retired directives.
 * @returns A test for one written text of an ended session; `item` marks a blocker or next step.
 */
export async function readRecordedHolds(
  projectRoot: string,
  snapshot?: readonly LeadDirective[],
): Promise<(session: { id: string; endedAt: string }, text: string, item: boolean) => boolean> {
  const all = (snapshot ?? readAll(await getDb(projectRoot))).filter(standing);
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
    // A retired capture stays retired when the same end is retried.
    const recorded = new Set(
      readAll(tx)
        .filter((d) => standing(d) && (d.state === 'current' || d.sessionId === sessionId))
        .map((d) => d.text),
    );
    const at = Date.now();
    return holds.flatMap((hold) => {
      const text = redactContent(hold).content;
      if (recorded.has(text)) return [];
      recorded.add(text);
      return [
        insert(tx, author, { kind: 'directive', taskId }, { text, source: 'session-end' }, at),
      ];
    });
  };
  if (open) return record(open);
  return (await getDb(projectRoot)).transaction(record, { behavior: 'immediate' });
}
