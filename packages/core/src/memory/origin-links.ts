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
 * | task named by caller  | `<entry> --applies_to--> task:<id>`       |
 * | document named        | `<entry> --derived_from--> llmtxt:<sha>`  |
 *
 * @module memory/origin-links
 * @task T16078
 */

import type { Session } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { isTaskId } from '@cleocode/contracts/task-id.js';
import { CleoError } from '../errors.js';
import { getCurrentConnectionSessionId } from '../sessions/connection-session-handle.js';
import { taskExistsInTasksDbFresh } from '../store/cross-db-cleanup.js';
import { linkMemoryToTask } from './brain-links.js';
import { type BrainEdgeType, upsertGraphNode, writeGraphBatch } from './graph-auto-populate.js';

/** What a memory entry can be linked to. */
export type MemoryOriginKind = 'session' | 'task' | 'document';

/** What was linked to a stored entry, and what was not and why. */
export interface MemoryOriginReport {
  /** Origins the entry is now linked to; empty when nothing was linked. */
  linked: Array<{ kind: MemoryOriginKind; id: string }>;
  /** Origins that were not linked, each with its reason. */
  notLinked: Array<{ kind: MemoryOriginKind; id?: string; reason: string }>;
}

/** Tasks and document the caller named, checked before the entry is written. */
export interface NamedMemoryOrigins {
  /** Task ids. */
  tasks: string[];
  /** The document's name as shown to readers, and its content hash. */
  document?: { id: string; sha256: string };
}

/**
 * The caller's own active session, or `undefined` when none is resolved.
 * The background daemon has one only through a caller's connection.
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
  const daemon = process.env['CLEO_SENTIENT_DAEMON'] === '1';
  if (daemon && getCurrentConnectionSessionId() === null) return undefined;
  const { resolveBoundSession } = await import('../store/session-store.js');
  const bound = await resolveBoundSession(projectRoot);
  return bound?.session.status === 'active' && (!daemon || bound.via === 'connection')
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
 * Check the tasks and document a caller named, before anything is written.
 *
 * @param projectRoot - Project holding the tasks and documents.
 * @param names - Values that may be task ids (others are ignored), and a document slug, id or SHA-256.
 * @returns The named origins that exist.
 * @throws CleoError `E_NOT_FOUND` for an unknown task or document.
 * @example
 * ```ts
 * const named = await resolveNamedOrigins(root, ['T123'], 'design-note');
 * ```
 */
export async function resolveNamedOrigins(
  projectRoot: string,
  names: readonly string[] = [],
  document?: string,
): Promise<NamedMemoryOrigins> {
  const tasks = [...new Set(names.filter(isTaskId))];
  for (const id of tasks) {
    // An unreadable store is not proof of absence, as in linkMemoryToTask.
    if (!(await taskExistsInTasksDbFresh(id, null, projectRoot).catch(() => true))) {
      throw unknownOrigin('task', id);
    }
  }
  if (document === undefined) return { tasks };
  const { createAttachmentStore } = await import('../store/attachment-store.js');
  const store = createAttachmentStore();
  const bySlug = await store.findBySlug(document, projectRoot);
  const sha256 = (bySlug?.metadata ?? (await store.getMetadata(document, projectRoot)))?.sha256;
  if (!sha256) throw unknownOrigin('document', document);
  return { tasks, document: { id: bySlug?.slug ?? document, sha256 } };
}

/**
 * Link a stored entry to its named origins, the calling session and that
 * session's current task. Never throws: the entry is already stored, so a
 * failed link is reported instead.
 *
 * Automatic links follow `brain.autoCapture`; named ones are always written.
 *
 * @param projectRoot - Project holding the entry.
 * @param entry - The stored or merged entry; `content` is the text its graph node hashes.
 * @param named - Result of {@link resolveNamedOrigins}.
 * @returns What was linked and what was not.
 * @example
 * ```ts
 * const originLinks = await linkMemoryOrigins(
 *   root,
 *   { kind: 'learning', id: 'L-1', label: 'Insight', content: 'Insight' },
 *   { tasks: [] },
 * );
 * ```
 */
export async function linkMemoryOrigins(
  projectRoot: string,
  entry: { kind: 'learning' | 'pattern'; id: string; label: string; content: string },
  named: NamedMemoryOrigins,
): Promise<MemoryOriginReport> {
  const report: MemoryOriginReport = { linked: [], notLinked: [] };
  const fromId = `${entry.kind}:${entry.id}`;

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
        entry.label,
        0.5,
        entry.content,
        undefined,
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

  for (const id of named.tasks) await linkTask(id, 'applies_to', false);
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
    } else if (!named.tasks.includes(current)) {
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
