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

import type { LeadDirective, ResumeDirectives } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { asc, eq } from 'drizzle-orm';
import { uuidv7 } from '../cloud/uuidv7.js';
import { CleoError } from '../errors.js';
import { getDb } from './sqlite.js';
import * as schema from './tasks-schema.js';

/** Bytes the current directives may take on the lead board. Enforced when one is added, never when read. */
export const DIRECTIVE_BUDGET_BYTES = 2048;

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
        text: text ?? `Unreadable directive ${row.id}. Ask its author before acting.`,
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

function boardRows(all: readonly LeadDirective[]): ResumeDirectives['current'] {
  return all
    .filter((d) => d.state === 'current')
    .map(({ id, taskId, text, supersedes, source, sessionId }) => ({
      id,
      taskId,
      text,
      ...(supersedes && { supersedes }),
      ...(source && { source }),
      sessionId,
    }));
}

const bytes = (all: readonly LeadDirective[]): number =>
  Buffer.byteLength(JSON.stringify(boardRows(all)));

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
 * The directives part of every lead read: each current one in full, the others counted.
 *
 * @param projectRoot - Project root.
 * @returns The projection, or undefined when no directive was ever recorded.
 */
export async function readResumeDirectives(
  projectRoot: string,
): Promise<ResumeDirectives | undefined> {
  const all = await listLeadDirectives(projectRoot);
  if (!all.length) return undefined;
  return {
    current: boardRows(all),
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

/** Roll the write back when it would push the current directives over the budget and make them larger. */
function assertBudget(before: readonly LeadDirective[], after: readonly LeadDirective[]): void {
  const size = bytes(after);
  if (size <= DIRECTIVE_BUDGET_BYTES || size < bytes(before)) return;
  // @sync-invariant none:input-shape an over-budget write is refused; a merged set over it is still shown in full
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    `Standing directives would take ${size} of ${DIRECTIVE_BUDGET_BYTES} bytes. They are always shown in full, so the total is limited.`,
    {
      fix: 'cleo session directive list, then replace a directive with shorter text or retire one that no longer applies.',
    },
  );
}

/**
 * Record a standing directive.
 *
 * @param projectRoot - Project root.
 * @param input - The whole instruction and the root task it stands on (default: the declared continuation root).
 * @returns The stored directive.
 * @throws CleoError when the text is blank or holds a credential, the task is unknown, or the budget is exceeded.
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
      const before = readAll(tx);
      const id = insert(tx, author, { kind: 'directive', taskId }, { text });
      const after = readAll(tx);
      assertBudget(before, after);
      return { directive: find(after, id) };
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
      assertBudget(before, after);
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

// A line or sentence that opens with STOP or HOLD in capitals, or with "stop:" / "hold:".
// List, heading and quote marks before it are dropped; emphasis and emoji stay with the text.
const HOLD =
  /(?:^(?:[\t \p{Zs}#>+-]|\*[ \t]+|\d+[.)])*|[.!?;][ \t]+)((?:[ *_]|\u200d|\ufe0f|\p{Extended_Pictographic}|\p{Emoji_Modifier})*(?:(?:STOP|HOLD)(?!_?[\p{L}\p{N}])|(?:[Ss]top|[Hh]old)[ \t]*:))/mu;

/**
 * The STOP and HOLD instructions in session-end text: each paragraph of the
 * note from the word on, and each written blocker or next step whole.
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
    const match = HOLD.exec(paragraph);
    return match?.[1] ? [paragraph.slice(match.index + match[0].length - match[1].length)] : [];
  });
  return [
    ...new Set([...found, ...items.filter((item) => HOLD.test(item))].map((text) => text.trim())),
  ];
}

/** Stands in for a hold that does not fit the budget. */
const holdPointer = (sessionId: string): string =>
  `STOP or HOLD written at the end of session ${sessionId}, too long to repeat here. Read it before acting: cleo session show ${sessionId} --include debrief`;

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
        return all.some((d) =>
          d.sessionId === session.id && d.text === holdPointer(session.id)
            ? true
            : d.text === content &&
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
 * It never refuses: text that does not fit the budget is kept as a pointer to
 * the session, never clipped. Repeating a call adds nothing.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The session that ends.
 * @param handoff - Its note, blockers and next steps. Generated ones are never a hold.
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
  const db = await getDb(projectRoot);
  return db.transaction(
    (tx) => {
      const exists = (id: string) =>
        tx.select({ id: schema.tasks.id }).from(schema.tasks).where(eq(schema.tasks.id, id)).get();
      const taskId = root && exists(root) ? root : null;
      const session = tx
        .select({ agent: schema.sessions.agent, identifier: schema.sessions.agentIdentifier })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, sessionId))
        .get();
      const author = { sessionId, agent: session?.identifier ?? session?.agent ?? null };
      const pointer = holdPointer(sessionId);
      const at = Date.now();
      return holds.flatMap((hold, i) => {
        const all = readAll(tx);
        const whole = redactContent(hold).content;
        const room =
          bytes(all) + Buffer.byteLength(JSON.stringify(whole)) + 256 <= DIRECTIVE_BUDGET_BYTES;
        const text = room ? whole : pointer;
        // A retired capture stays retired when the same end is retried.
        if (
          all.some((d) => d.text === text && (d.state === 'current' || d.sessionId === sessionId))
        )
          return [];
        // One instant each keeps the written order: ids made in the same millisecond do not sort.
        return [
          insert(
            tx,
            author,
            { kind: 'directive', taskId },
            { text, source: 'session-end' },
            at + i,
          ),
        ];
      });
    },
    { behavior: 'immediate' },
  );
}
