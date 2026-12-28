/**
 * Links a stored learning or pattern to the session, task and document it came
 * from (T16078).
 *
 * Only the agent-facing store operations use this. `storeLearning` and
 * `storePattern` are also called by background consolidation, codebase mapping
 * and transcript extraction, whose rows must not be credited to whichever
 * session happens to be running.
 *
 * Every edge starts at the entry, so `cleo memory graph-neighbors` lists it:
 *
 * | origin                | edge                                      |
 * |-----------------------|-------------------------------------------|
 * | calling session       | `<entry> --produced_by--> session:<id>`   |
 * | session's current task| `<entry> --produced_by--> task:<id>`      |
 * | task id in the entry  | `<entry> --applies_to--> task:<id>`       |
 * | document named        | `<entry> --derived_from--> llmtxt:<sha>`  |
 *
 * @module memory/origin-links
 * @task T16078
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Session } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { isTaskId } from '@cleocode/contracts/task-id.js';
import { CleoError } from '../errors.js';
import {
  getCurrentConnectionSessionId,
  isServingConnection,
} from '../sessions/connection-session-handle.js';
import { taskExistsInTasksDbFresh } from '../store/cross-db-cleanup.js';
import { linkMemoryToTask } from './brain-links.js';
import { type BrainEdgeType, upsertGraphNode, writeGraphBatch } from './graph-auto-populate.js';

/** What a memory entry can be linked to. */
export type MemoryOriginKind = 'session' | 'task' | 'epic' | 'document';

/** What was linked to a stored entry, and what was not and why. */
export interface MemoryOriginReport {
  /** Origins the entry is now linked to; empty when nothing was linked. */
  linked: Array<{ kind: MemoryOriginKind; id: string }>;
  /** Origins that were not linked, each with its reason. */
  notLinked: Array<{ kind: MemoryOriginKind; id?: string; reason: string }>;
}

/** A document an entry came from. */
export interface MemoryOriginDocument {
  /** Its slug, or the reference the caller gave. */
  id: string;
  /** Its content hash. */
  sha256: string;
}

const callerSessionHidden = new AsyncLocalStorage<true>();

/**
 * Run memory writes that record older work, such as an import, without
 * crediting them to the session that happens to run them.
 *
 * @param write - The writes to run.
 * @returns Whatever `write` returns.
 * @example
 * ```ts
 * await withoutCallerSession(() => importMemoryFiles(options));
 * ```
 */
export function withoutCallerSession<T>(write: () => T): T {
  return callerSessionHidden.run(true, write);
}

/**
 * The caller's own active session, or `undefined` when none is resolved.
 *
 * In a server or the background daemon the environment and terminal are the
 * host's, so only a session named by the caller's connection counts.
 *
 * @param projectRoot - Project whose sessions are read.
 * @returns The active session bound to this caller.
 * @throws Error when the lookup fails, for example on an ambiguous caller.
 * @example
 * ```ts
 * const sessionId = (await activeCallerSession(root))?.id;
 * ```
 */
export async function activeCallerSession(projectRoot: string): Promise<Session | undefined> {
  if (callerSessionHidden.getStore()) return undefined;
  const hosted = isServingConnection() || process.env['CLEO_SENTIENT_DAEMON'] === '1';
  if (hosted && getCurrentConnectionSessionId() === null) return undefined;
  const { resolveBoundSession } = await import('../store/session-store.js');
  const bound = await resolveBoundSession(projectRoot);
  return bound?.session.status === 'active' && (!hosted || bound.via === 'connection')
    ? bound.session
    : undefined;
}

function unknownOrigin(kind: 'task' | 'document', id: string): CleoError {
  // @sync-invariant none:input-shape an unknown named origin is refused before any write
  return new CleoError(ExitCode.NOT_FOUND, `Unknown ${kind} ${id}. Nothing was stored.`, {
    codeName: 'E_NOT_FOUND',
    fix: `Check it with ${kind === 'task' ? `cleo show ${id}` : `cleo docs fetch ${id}`}, or store the entry without it.`,
    details: { field: kind, id, stored: false },
  });
}

/**
 * Refuse a task a caller named as an origin when it is malformed or unknown.
 *
 * @param projectRoot - Project holding the task.
 * @param id - The named task id.
 * @throws CleoError `E_VALIDATION` for a malformed id, `E_NOT_FOUND` for an unknown task.
 * @example
 * ```ts
 * await requireOriginTask(root, 'T123');
 * ```
 */
export async function requireOriginTask(projectRoot: string, id: string): Promise<void> {
  if (!isTaskId(id)) {
    // @sync-invariant none:input-shape a malformed task id is refused before any write
    throw new CleoError(ExitCode.VALIDATION_ERROR, `"${id}" is not a task id. Nothing stored.`, {
      codeName: 'E_VALIDATION',
      fix: 'Name a task id such as T123, or store the entry without it.',
    });
  }
  // An unreadable store is not proof of absence, as in linkMemoryToTask.
  if (!(await taskExistsInTasksDbFresh(id, null, projectRoot).catch(() => true))) {
    // @sync-invariant none:input-shape an unknown named task is refused before any write
    throw unknownOrigin('task', id);
  }
}

/**
 * Find the document a caller named as an origin, before anything is written.
 *
 * @param projectRoot - Project holding the document.
 * @param reference - Document slug, id or SHA-256; `undefined` when none was named.
 * @returns The document, or `undefined` when none was named.
 * @throws CleoError `E_NOT_FOUND` for an unknown document.
 * @example
 * ```ts
 * const document = await resolveOriginDocument(root, 'design-note');
 * ```
 */
export async function resolveOriginDocument(
  projectRoot: string,
  reference?: string,
): Promise<MemoryOriginDocument | undefined> {
  if (reference === undefined) return undefined;
  const { createAttachmentStore } = await import('../store/attachment-store.js');
  const store = createAttachmentStore();
  const bySlug = await store.findBySlug(reference, projectRoot);
  const sha256 = (bySlug?.metadata ?? (await store.getMetadata(reference, projectRoot)))?.sha256;
  if (!sha256) {
    // @sync-invariant none:input-shape an unknown named document is refused before any write
    throw unknownOrigin('document', reference);
  }
  return { id: bySlug?.slug ?? reference, sha256 };
}

/**
 * Link a stored entry to its named origins, the calling session and that
 * session's current task. Never throws: the entry is already stored, so a
 * failed link is reported instead.
 *
 * Automatic links follow `brain.autoCapture`; named ones are always written.
 * The task fields also hold free text, so only existing task ids in them are
 * linked, and an unknown id is reported rather than refused.
 *
 * @param projectRoot - Project holding the entry.
 * @param entry - The stored or merged entry, with what its graph node holds.
 * @param named - Text that may be task ids, and the source document.
 * @returns What was linked and what was not.
 * @example
 * ```ts
 * const originLinks = await linkMemoryOrigins(
 *   root,
 *   { kind: 'learning', id: 'L-1', text: 'Insight', content: 'Insight', qualityScore: 0.5, metadata: {} },
 *   { tasks: ['T123'] },
 * );
 * ```
 */
export async function linkMemoryOrigins(
  projectRoot: string,
  entry: {
    kind: 'learning' | 'pattern';
    id: string;
    text: string;
    content: string;
    qualityScore: number | null;
    metadata: Record<string, unknown>;
  },
  named: { tasks?: readonly string[]; document?: MemoryOriginDocument },
): Promise<MemoryOriginReport> {
  const report: MemoryOriginReport = { linked: [], notLinked: [] };
  const fromId = `${entry.kind}:${entry.id}`;
  const tasks: string[] = [...new Set((named.tasks ?? []).filter(isTaskId))];

  const link = async (
    kind: MemoryOriginKind,
    id: string,
    edgeType: BrainEdgeType,
    automatic: boolean,
    write: () => Promise<unknown> = async () => {},
    key = id,
  ): Promise<void> => {
    try {
      await write();
      // The store adds this node in the background, and not at all with autoCapture off.
      await upsertGraphNode(
        projectRoot,
        fromId,
        entry.kind,
        entry.text,
        entry.qualityScore ?? 0.5,
        entry.content,
        entry.metadata,
        undefined,
        { explicit: true, ifAbsent: true },
      );
      const nodeType = kind === 'document' ? 'llmtxt' : kind;
      const toId = `${nodeType}:${key}`;
      await writeGraphBatch(
        projectRoot,
        [{ id: toId, nodeType, label: id, qualityScore: kind === 'task' ? 0.7 : 0.8 }],
        [{ fromId, toId, edgeType, provenance: automatic ? 'auto:memory-store' : 'manual' }],
      );
      report.linked.push({ kind, id });
    } catch (error) {
      report.notLinked.push({ kind, id, reason: reasonOf(error) });
    }
  };
  const linkTask = (id: string, type: 'produced_by' | 'applies_to', automatic: boolean) =>
    link('task', id, type, automatic, () =>
      linkMemoryToTask(projectRoot, entry.kind, entry.id, id, type),
    );

  for (const id of tasks) await linkTask(id, 'applies_to', false);
  if (named.document) {
    const { id, sha256 } = named.document;
    await link('document', id, 'derived_from', false, undefined, sha256);
  }

  try {
    const { isAutoCaptureEnabled } = await import('../hooks/handlers/handler-helpers.js');
    if (!(await isAutoCaptureEnabled(projectRoot))) {
      report.notLinked.push({ kind: 'session', reason: 'brain.autoCapture is off' });
      return report;
    }
    const session = await activeCallerSession(projectRoot);
    if (!session) {
      report.notLinked.push({ kind: 'session', reason: 'no active session for this caller' });
      return report;
    }
    await link('session', session.id, 'produced_by', true);
    const current = session.taskWork?.taskId;
    if (!current) {
      report.notLinked.push({ kind: 'task', reason: 'the session has no focused task' });
    } else if (!tasks.includes(current)) {
      await linkTask(current, 'produced_by', true);
    }
  } catch (error) {
    report.notLinked.push({ kind: 'session', reason: reasonOf(error) });
  }
  return report;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
