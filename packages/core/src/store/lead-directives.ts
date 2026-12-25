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
import { asc, eq, sql } from 'drizzle-orm';
import { uuidv7 } from '../cloud/uuidv7.js';
import { CleoError } from '../errors.js';
import { isSessionHold } from '../sessions/handoff.js';
import { getDb } from './sqlite.js';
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
    .orderBy(
      asc(schema.leadRecords.createdAt),
      // Session ends can share a millisecond. Retain the writer's order on
      // replay and use the id for ties between devices or legacy records.
      sql`CASE WHEN json_valid(${schema.leadRecords.bodyJson})
            THEN coalesce(json_extract(${schema.leadRecords.bodyJson}, '$.writeOrder'),
                          json_extract(${schema.leadRecords.bodyJson}, '$.captureOrder'), 0)
            ELSE 0 END`,
      asc(schema.leadRecords.id),
    )
    .all();
  return resolveLeadDirectives(rows);
}

/**
 * Replay records in creation order. Keep every branch of a concurrent replacement
 * and use the first successor's timestamp for the original's closure.
 * @internal
 */
export function resolveLeadDirectives(rows: readonly Row[]): LeadDirective[] {
  const successors = Map.groupBy(rows, (row) => row.supersedes);
  return rows
    .filter((row) => row.kind === 'directive')
    .map((row) => {
      const { text, source } = body(row);
      const after = successors.get(row.id) ?? [];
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
    .map(({ id, taskId, text, supersedes, source, sessionId, createdAt }) => ({
      id,
      taskId,
      text,
      ...(supersedes && { supersedes }),
      ...(source && { source, createdAt }),
      sessionId,
    }));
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
 * The directives part of every lead read. Each one shown is whole. A STOP or HOLD goes
 * before any other directive and newer before older; what does not fit is counted in
 * `omitted` with the command that lists it.
 *
 * @param projectRoot - Project root.
 * @param holdBytes - Room for STOPs and HOLDs. Other directives never take the total past
 *   {@link DIRECTIVE_BUDGET_BYTES}.
 * @returns The projection, or undefined when no directive was ever recorded.
 */
export async function readResumeDirectives(
  projectRoot: string,
  holdBytes = DIRECTIVE_BUDGET_BYTES,
): Promise<ResumeDirectives | undefined> {
  return fitDirectives(await listLeadDirectives(projectRoot), { holdBytes });
}

/** How much of each directive a read shows, richest first. The text is always whole. */
export const DIRECTIVE_DETAILS = ['full', 'source', 'id', 'text'] as const;
export type DirectiveDetail = (typeof DIRECTIVE_DETAILS)[number];

/**
 * {@link readResumeDirectives} over directives already read, for a caller that tries more
 * than one size.
 *
 * @param all - Every directive, oldest first.
 * @param fit - Room for STOPs and HOLDs, room for the total once other directives are
 *   added, and which fields each row keeps.
 * @returns The projection, or undefined when no directive was ever recorded.
 */
export function fitDirectives(
  all: readonly LeadDirective[],
  fit: { holdBytes: number; otherBytes?: number; detail?: DirectiveDetail | 'board' },
): ResumeDirectives | undefined {
  if (!all.length) return undefined;
  const { holdBytes, otherBytes = DIRECTIVE_BUDGET_BYTES, detail = 'full' } = fit;
  const rows: ResumeDirectives['current'] = boardRows(all).map((row) => {
    if (detail === 'full' || detail === 'board') return row;
    const { createdAt: _time, ...source } = row;
    if (detail === 'source') return source;
    return { ...(detail === 'id' && { id: row.id }), text: row.text };
  });
  const holds: typeof rows = [];
  const others: typeof rows = [];
  for (const row of rows.toReversed()) {
    if (isSessionHold(row.text)) holds.push(row);
    else others.push(row);
  }
  type Row = ResumeDirectives['current'][number];
  const shown = new Map<Row, Row>();
  const cost = (row: Row) => Buffer.byteLength(JSON.stringify(row)) + 1;
  let used = 2;
  const put = (row: Row, value: Row, limit: number) => {
    const previous = shown.get(row);
    const total = used + cost(value) - (previous ? cost(previous) : 0);
    if (total > limit) return;
    shown.set(row, value);
    used = total;
  };
  if (fit.detail && fit.detail !== 'board') {
    // The board tries explicit detail levels against its complete envelope.
    for (const row of holds) put(row, row, holdBytes);
  } else {
    // A briefing has its own byte cap. Reserve the authors the source-only
    // projection could show before admitting extra whole STOPs. Identifiers
    // are recoverable from the ledger and must not displace that text.
    const sources = holds.map(({ createdAt: _time, ...source }) => source);
    // The board already reserved room for whole texts in its measured envelope.
    if (detail !== 'board') {
      let reserved = 2;
      for (const [i, row] of holds.entries()) {
        const size = cost(sources[i]!);
        if (reserved + size > holdBytes) continue;
        reserved += size;
        put(row, { text: row.text, ...(row.sessionId && { sessionId: row.sessionId }) }, holdBytes);
      }
    }
    for (const row of holds) if (!shown.has(row)) put(row, { text: row.text }, holdBytes);
    // Restore fields newest first. A timestamp or ordinary rule must not
    // displace an author. Each pass is linear, including on an oversized list.
    for (const row of holds) {
      const visible = shown.get(row);
      if (visible) put(row, { id: row.id, ...visible }, holdBytes);
    }
    for (const row of holds) {
      const visible = shown.get(row);
      if (visible && row.sessionId && !visible.sessionId)
        put(row, { ...visible, sessionId: row.sessionId }, holdBytes);
    }
    for (const [i, row] of holds.entries()) if (shown.has(row)) put(row, sources[i]!, holdBytes);
    for (const row of holds) if (shown.has(row)) put(row, row, holdBytes);
  }
  for (const row of others) put(row, row, otherBytes);
  const missing = (from: typeof rows) => from.filter((row) => !shown.has(row)).length;
  return {
    current: rows.flatMap((row) => shown.get(row) ?? []),
    ...(shown.size < rows.length && {
      omitted: {
        holds: missing(holds),
        others: missing(others),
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

function insert(
  tx: Pick<Db, 'insert'>,
  author: Author,
  row: { kind: 'directive' | 'retire'; taskId: string | null; supersedes?: string },
  value: { text?: string; reason?: string; source?: 'session-end'; writeOrder?: number },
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

/**
 * Which session-end texts are already directives, so a board that also scans
 * old handoffs shows a hold once and never brings back a retired one. A hold
 * written before directives existed matches nothing and stays visible.
 *
 * @param source - Ordered directives from the same board read, or a project root for a standalone read.
 * @returns A test for one written text of an ended session; `item` marks a blocker or next step.
 */
export async function readRecordedHolds(
  source: string | readonly LeadDirective[],
): Promise<(session: { id: string; endedAt: string }, text: string, item: boolean) => boolean> {
  const { redactContent } = await import('../memory/redaction.js');
  const all = typeof source === 'string' ? await listLeadDirectives(source) : source;
  const byText = new Map<string, { sessions: Set<string>; through: string | null }>();
  for (const { text, sessionId, closedAt } of all) {
    let record = byText.get(text);
    if (!record) {
      record = { sessions: new Set(), through: closedAt ?? null };
      byText.set(text, record);
    } else if (record.through !== null && (!closedAt || closedAt > record.through)) {
      record.through = closedAt ?? null;
    }
    if (sessionId) record.sessions.add(sessionId);
  }
  return (session, text, item) => {
    const holds = item ? sessionHolds(null, [text]) : sessionHolds(text);
    return (
      holds.length > 0 &&
      holds.every((hold) => {
        const { content } = redactContent(hold);
        const record = byText.get(content);
        // A retry belongs to its original session. After the last retirement the same
        // words from another session are a new hold. A current directive has no cutoff.
        return (
          record !== undefined &&
          (record.sessions.has(session.id) ||
            record.through === null ||
            record.through >= session.endedAt)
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
    // A retry must not resurrect a retired hold from this session. Index the
    // transaction once and deduplicate new entries after redaction as well.
    const history = readAll(tx);
    const seen = new Set(
      history.filter((d) => d.state === 'current' || d.sessionId === sessionId).map((d) => d.text),
    );
    // The ledger is append-only and this transaction is the sole writer.
    // A skipped duplicate consumes no position. Do not invent future timestamps.
    let writeOrder = history.length;
    const at = Date.now();
    return holds.flatMap((hold) => {
      const text = redactContent(hold).content;
      if (seen.has(text)) return [];
      seen.add(text);
      const value = { text, source: 'session-end' as const, writeOrder: writeOrder++ };
      return [insert(tx, author, { kind: 'directive', taskId }, value, at)];
    });
  };
  if (open) return record(open);
  return (await getDb(projectRoot)).transaction(record, { behavior: 'immediate' });
}
