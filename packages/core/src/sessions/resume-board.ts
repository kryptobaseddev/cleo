/**
 * `cleo resume`: the whole project board in one call (T14919).
 *
 * A fresh agent that knows only the project path (no task id, session id, doc
 * slug or persona) reads every open task grouped by state class, whole-store
 * counts, per-epic rollups, the merge queue, the owner's open questions,
 * stalled background jobs and the agents to respawn, each with the command
 * that continues it. The board is read from the store, never from the last
 * session's handoff, so ending a small worker never replaces the map.
 *
 * Bounded reads: every count (per status, per state class, per epic) is a SQL
 * aggregate over the whole store, so no cap hides work; rows are read only for
 * the returned page (`LIMIT` with a keyset cursor in a stable order) and only
 * the columns the board shows. Dependency readiness for the page reads ids and
 * statuses only. No embeddings.
 *
 * @task T14919
 */

import { createHash, hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type {
  EvidenceAtom,
  LinkedPr,
  ProjectHandoff,
  ResumeBackgroundJob,
  ResumeBoard,
  ResumeBranch,
  ResumeBudgetFit,
  ResumeCoverage,
  ResumeEpicRollup,
  ResumeEvidence,
  ResumeIntentEntry,
  ResumeMergeQueue,
  ResumeOrphanSession,
  ResumeOwnerItem,
  ResumeRecovery,
  ResumeRespawn,
  ResumeSectionCap,
  ResumeSessionNote,
  ResumeStateClass,
  ResumeStateCounts,
  ResumeSummary,
  ResumeTask,
  ResumeWaitingOnGroups,
  Session,
  TaskPriority,
  TaskStatus,
  TasksUpdateQueryParams,
  TaskType,
  TaskVerification,
  TaskWaitingOn,
  UnownedClaimsReport,
  WorktreeAutoRemovals,
} from '@cleocode/contracts';
import type { EngineErrorPayload, EngineResult } from '@cleocode/contracts/engine-result.js';
import type {
  ActionPrStatus,
  ResumeCheckpointFreshness,
  ResumeDirectives,
  ResumeHandoffLabels,
  ResumeLeadCheckpoint,
  ResumeLeadCheckpointAge,
  ResumeLeadChecks,
  ResumeLeadHandoff,
  ResumeLeadHolds,
  ResumeLeadOmission,
  ResumeLeadQueueRead,
  ResumeLeadView,
  ResumeNamedSave,
  ResumeProjectAnchorReference,
  ResumeProjectAnchorResolution,
  ResumeProjectAnchors,
  ResumeRetiredHolds,
  ResumeSavedHandoff,
  ResumeSavedPr,
  ResumeStandingHolds,
  ResumeUnknownHolders,
} from '@cleocode/contracts/resume.js';
import { BACKGROUND_JOBS_FILE, readDeclaredProjectIdentity } from '@cleocode/paths';
import type { ProjectSyncHint } from '../cloud/project-sync-receipt.js';
import { holdsWarning } from '../dispatch/mvi-projection.js';
import { readProjectLessonPreview, readTaskMemoryPreview } from '../memory/lessons.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { getNativeTasksDb } from '../store/sqlite.js';
import { claimClockNow, derivedStatusSqlAt, liveClaimSqlParts } from '../store/task-claim.js';
import { failOnLeaseRefusal } from '../store/writer-lease.js';
import { nearestEpicWithClause } from '../tasks/hierarchy.js';
import type { TrainPr } from '../tasks/merge-train.js';
import {
  cutChanges,
  decisionsChangedSince,
  decisionsInForce,
  leadDecisionRows,
  OWNER_DECISION_LABEL,
  openOwnerQuestionIds,
} from '../tasks/owner-ask.js';
import {
  aggregateProjectHandoff,
  handoffCuts,
  holdExcerpts,
  isSessionHold,
  prioritizeHandoffs,
  readHandoffWindow,
  readSessionHoldPage,
  selectHandoffWorkstreams,
  splitNote,
} from './handoff.js';
import type { NewestLeadHandoffMatch } from './handoff-note.js';
import type { HeldWork, OrphanProbeOptions } from './orphan-recovery.js';
import type { HeadCommit, MbxIntentReader } from './resume-intent.js';
import type { WaitSeat } from './resume-lead.js';
import type { LeadHoldSource, LeadViewSource } from './resume-lead-view.js';
import type { MigrationSource, PrMigrationReadout } from './resume-merge-order.js';
import type { RetiredTaskHold, TaskHold } from './task-holds.js';

/** State classes in board order: work in hand first, then what waits, then what can start. */
export const RESUME_STATE_ORDER: readonly ResumeStateClass[] = [
  'active',
  'paused',
  'waiting-on-owner',
  'blocked',
  'ready',
  'proposed',
];

/** Default page size for tasks and Git rows. */
export const RESUME_DEFAULT_LIMIT = 50;

/** Largest page a caller may ask for. */
export const RESUME_MAX_LIMIT = 500;

/**
 * Rows kept in each section the page size does not cover (epics, respawn,
 * unowned claims, project handoff workstreams), so a default board fits its
 * token ceiling on a large store. `sections` gives each one's total and the
 * command that lists it all (T14994).
 */
export const RESUME_SECTION_LIMIT = 10;

/**
 * `cleo resume` token ceiling: 50 tasks and 50 Git rows plus the capped
 * sections. The command bypasses dispatch, so it applies this itself with
 * {@link fitResumeBoard} rather than through the dispatch budget policies.
 */
export const RESUME_TOKEN_CEILING = 24_000;

/** The command that prints the whole board. */
const RESUME_COMMAND = 'cleo resume';

/** Options for {@link computeResumeBoard}. */
export interface ResumeBoardOptions {
  /** Only this state class. */
  state?: ResumeStateClass;
  /** Task page size, 1 to {@link RESUME_MAX_LIMIT}. Default {@link RESUME_DEFAULT_LIMIT}. */
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
  /** Independent keyset cursor from git.coverage.nextCursor. */
  gitCursor?: string;
  /** Set false to skip the independent Git page while keeping task branch evidence. */
  gitPage?: boolean;
  /** Read the merge queue from GitHub (default true). */
  prs?: boolean;
  /**
   * Reconcile before reading (T14996): close orphaned sessions, continue the
   * caller's crashed one, release claims of offline agents. `cleo resume` sets it.
   */
  reconcile?: boolean;
  /** Probes and clock for the reconcile (tests). */
  reconcileOptions?: OrphanProbeOptions;
  /** Replaces the GitHub merge-queue read (tests); may carry PR bodies by number (T14997). */
  readMergeQueue?: (projectRoot: string) => Promise<ResumeMergeQueue | QueueSnapshot>;
  /** Read AgentMBX threads for task intent (default true; T14997). */
  mbx?: boolean;
  /** Replaces the AgentMBX search (tests; T14997). */
  readMbxIntent?: MbxIntentReader;
}

/** The keyset of one board row: state rank, priority rank, position, created, id. */
type BoardKey = [number, number, number, string, string];

/** A zeroed count per state class. */
function zeroCounts(): ResumeStateCounts {
  return { active: 0, paused: 0, 'waiting-on-owner': 0, blocked: 0, ready: 0, proposed: 0 };
}

/** The open store, read with SQL only. */
function nativeDb(projectRoot: string): DatabaseSync {
  const db = getNativeTasksDb(projectRoot);
  // @sync-invariant none:input-shape a read refused before the store is open writes nothing
  if (!db) throw new Error('the task store is not open');
  return db;
}

/**
 * SQL for the open board, one row per open task: `id`, `state`, `waiting_on`,
 * `prio`, `pos`, `created`. `now` is validated as an ISO instant before it is
 * inlined.
 */
function boardCte(now: string, materialize = false): string {
  derivedStatusSqlAt('t', now); // throws on a malformed instant
  const [before, after] = liveClaimSqlParts('t');
  const live = `${before}'${now}'${after}`;
  return `board AS ${materialize ? 'MATERIALIZED ' : ''}(
      SELECT t.id AS id,
        CASE
          WHEN t.status = 'proposed' THEN 'proposed'
          WHEN t.waiting_on = 'owner' THEN 'waiting-on-owner'
          WHEN t.status = 'blocked' AND EXISTS (SELECT 1 FROM tasks_task_labels l
            WHERE l.task_id = t.id AND l.label = '${OWNER_DECISION_LABEL}') THEN 'waiting-on-owner'
          WHEN t.status = 'blocked' THEN 'blocked'
          WHEN t.claimed_by_session IS NOT NULL THEN
            CASE WHEN ${live} AND EXISTS (SELECT 1 FROM tasks_sessions s
              WHERE s.id = t.claimed_by_session AND s.status = 'active') THEN 'active' ELSE 'paused' END
          WHEN EXISTS (SELECT 1 FROM tasks_task_dependencies d
            LEFT JOIN tasks_tasks x ON x.id = d.depends_on
            WHERE d.task_id = t.id AND (x.id IS NULL OR x.status NOT IN ('done', 'archived'))) THEN 'blocked'
          ELSE 'ready'
        END AS state,
        CASE t.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
          WHEN 'low' THEN 3 ELSE 4 END AS prio,
        COALESCE(t.position, 2147483647) AS pos,
        COALESCE(t.created_at, '') AS created, t.waiting_on
      FROM tasks_tasks t
      WHERE t.status NOT IN ('done', 'cancelled', 'archived'))`;
}

/** Placeholders for `n` bound values. */
function marks(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

/** One raw node:sqlite row. */
type SqlRow = Record<string, SQLOutputValue>;

/** A text column; null when SQL NULL. */
function textOrNull(row: SqlRow, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : String(value);
}

/** A text column that is never NULL in these queries. */
function text(row: SqlRow, key: string): string {
  return textOrNull(row, key) ?? '';
}

/** An integer column (COUNT, SUM, CASE ranks); NULL reads as 0. */
function num(row: SqlRow, key: string): number {
  const value = row[key];
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') return Number(value);
  return 0;
}

/** A text column narrowed to one of `allowed`, else `fallback`. */
function oneOf<T extends string>(row: SqlRow, key: string, allowed: readonly T[], fallback: T): T {
  const value = textOrNull(row, key);
  return allowed.find((candidate) => candidate === value) ?? fallback;
}

const TASK_TYPE_VALUES: readonly TaskType[] = ['saga', 'epic', 'task', 'subtask'];
const PRIORITY_VALUES: readonly TaskPriority[] = ['critical', 'high', 'medium', 'low'];
const STATUS_VALUES: readonly TaskStatus[] = [
  'pending',
  'active',
  'blocked',
  'done',
  'cancelled',
  'archived',
  'proposed',
];
const WAITING_ON_VALUES: readonly TaskWaitingOn[] = ['owner', 'person', 'pr', 'lab', 'ci'];

/** A task page cannot safely continue across a change of project, scope or order. */
export class ResumeCursorStaleError extends Error {
  readonly code = 'E_CURSOR_STALE';
  readonly #scope: ResumeBoardOptions;

  constructor({ state, limit, gitPage, prs, mbx }: ResumeBoardOptions) {
    super('This task cursor does not match the current board, filter or ordering.');
    this.#scope = { state, limit, gitPage, prs, mbx };
  }

  /** Default restart instructions for core callers. */
  get fix(): string {
    return this.restartFix();
  }

  /** Rebuild only validated selectors and source opt-outs. Never echo cursor contents. */
  restartFix(
    compact = false,
    boardCommand: typeof RESUME_COMMAND | 'cleo session board' = RESUME_COMMAND,
  ): string {
    const { state, limit, gitPage, prs, mbx } = this.#scope;
    const args = {
      ...(state && RESUME_STATE_ORDER.includes(state) && { state }),
      ...(limit && Number.isInteger(limit) && limit >= 1 && limit <= RESUME_MAX_LIMIT && { limit }),
      ...(gitPage === false && { gitPage }),
      ...(prs === false && { prs }),
      ...(mbx === false && { mbx }),
      ...(compact && { compact }),
    };
    const command = [
      boardCommand,
      ...(args.state ? ['--state', args.state] : []),
      ...(args.limit ? ['--limit', args.limit] : []),
      ...(args.gitPage === false ? ['--no-git-page'] : []),
      ...(args.prs === false ? ['--no-prs'] : []),
      ...(args.mbx === false ? ['--no-mbx'] : []),
      ...(compact ? ['--compact'] : []),
      // Without a board selector `cleo resume` leads with the typed handoff (T15646).
      ...(boardCommand === RESUME_COMMAND &&
      !args.state &&
      !args.limit &&
      args.gitPage !== false &&
      !compact
        ? ['--board']
        : []),
    ].join(' ');
    return `Restart without the cursor. Run \`${command}\` or call \`cleo_session_board ${JSON.stringify(args)}\`.`;
  }
}

/** The stamp detects drift. It never supplies identity, authorization or a lease clock. */
function encodeCursor(key: BoardKey, revision: string): string {
  const stamp = hash('sha256', revision + JSON.stringify(key), 'base64url');
  return Buffer.from(JSON.stringify([1, stamp, key])).toString('base64url');
}

/**
 * Decode a keyset cursor.
 *
 * @throws Error when the cursor was not produced by {@link computeResumeBoard}.
 */
function decodeCursor(cursor: string, options: ResumeBoardOptions): BoardKey {
  let frame: unknown;
  try {
    frame = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    frame = null;
  }
  const legacy = Array.isArray(frame) && frame.length === 5;
  const key = legacy
    ? frame
    : Array.isArray(frame) && frame.length === 3 && frame[0] === 1 && typeof frame[1] === 'string'
      ? frame[2]
      : null;
  if (
    Array.isArray(key) &&
    key.length === 5 &&
    key.slice(0, 3).every(Number.isFinite) &&
    key.slice(3).every((v) => typeof v === 'string')
  ) {
    // @sync-invariant none:input-shape unstamped keys cannot prove continuity
    if (legacy) throw new ResumeCursorStaleError(options);
    return key as BoardKey;
  }
  // @sync-invariant none:input-shape a malformed cursor is refused before anything is read
  throw new Error('not a cleo resume cursor; pass the nextCursor of a previous page');
}

const stampedConnections = new WeakSet<DatabaseSync>();

/** Fill absent state classes with zero, including on an empty board. */
function stateCounts(rows: SqlRow[]): ResumeStateCounts {
  const open = zeroCounts();
  for (const row of rows) open[oneOf(row, 'state', RESUME_STATE_ORDER, 'ready')] = num(row, 'n');
  return open;
}

/** Open tasks grouped by stored waiting_on, with a bounded prefix of each group. */
function waitingOnGroups(rows: SqlRow[]): ResumeWaitingOnGroups {
  const empty = (): { count: number; ids: string[] } => ({ count: 0, ids: [] });
  const groups: ResumeWaitingOnGroups = {
    owner: empty(),
    person: empty(),
    pr: empty(),
    lab: empty(),
    ci: empty(),
  };
  for (const row of rows) {
    const key = WAITING_ON_VALUES.find((value) => value === textOrNull(row, 'waiting_on'));
    if (!key) continue;
    groups[key].count = num(row, 'n');
    groups[key].ids.push(text(row, 'id'));
  }
  return groups;
}

interface AnchorEvidence {
  newerRootRead?: string;
  holds?: LeadTaskHolds;
  handoff?: ResumeLeadCheckpoint;
  savedAt?: string | null;
  labels?: ResumeHandoffLabels;
  /** No verified lead saved the handoff in force, though the project may have one (T16164). */
  provisional?: boolean;
}

/** Resolve only the bounded references in the explicit project's portable declaration. */
async function readProjectAnchors(
  projectRoot: string,
  db: DatabaseSync,
  now: string,
  leadPages?: Map<string, LeadPage | null>,
  found?: AnchorEvidence,
): Promise<ResumeProjectAnchors> {
  const { projectManifestPath, readPortableProjectId } = await import('@cleocode/paths');
  const origin: ResumeProjectAnchors = {
    status: 'unavailable',
    projectRoot,
    expectedProjectId: null,
    projectId: null,
    file: projectManifestPath(projectRoot),
    sha256: null,
    authority: 'unassessed',
    conflicts: 'unassessed',
    roots: [],
  };
  try {
    const identity = readDeclaredProjectIdentity(projectRoot);
    if (identity === null) {
      const portable = readPortableProjectId(projectRoot);
      return {
        ...origin,
        status: portable.status === 'absent' ? 'absent' : 'unavailable',
        reason:
          portable.status === 'invalid'
            ? portable.reason
            : 'No declared project identity is available to bind resume anchors.',
      };
    }
    origin.expectedProjectId = identity.projectId;
    const { readProjectResumeAnchors } = await import('../project-info.js');
    const snapshot = readProjectResumeAnchors(projectRoot, identity.projectId);
    origin.projectId = snapshot.projectId;
    origin.sha256 = snapshot.sha256;
    const declaration = snapshot.declaration;
    if (declaration.status !== 'valid')
      return {
        ...origin,
        status: declaration.status,
        reason:
          declaration.status === 'absent'
            ? 'This project has no portable resume declaration; recent handoffs are historical only.'
            : declaration.reason,
      };

    const anchors = declaration.anchors;
    const continuationId = anchors.continuation?.kind === 'task' ? anchors.continuation.id : null;
    // A session can stop after a task update without writing a handoff (T15339).
    // Resolve once per task, even when a root doubles as the continuation. Retain only
    // a page selector for secondary roots. A task title is never a read instruction.
    type NoteRead = NonNullable<ResumeProjectAnchors['rootNotes']>['items'][number];
    const reads = new Map<string, NoteRead>();
    const noteTimes = new Map<string, string>();
    const pages = leadPages ?? new Map<string, LeadPage | null>();
    // Resolve the bounded anchor set together. The passive lead and checkpoint
    // paths consume only notes and state, never the per-PR verdict projections.
    const linkIds = new Set(anchors.rootTaskIds);
    if (continuationId) linkIds.add(continuationId);
    if (anchors.source.kind === 'task') linkIds.add(anchors.source.id);
    let links: Promise<LinkedPr[]> | undefined;
    let preview: ResumeIntentEntry | undefined;
    const inForce: { handoff?: NewestLeadHandoffMatch } = {};
    const { latestTaskNote, isoOf, INTENT_TEXT_MAX } = await import('./resume-intent.js');
    const resolved = new Map<string, Promise<ResumeProjectAnchorResolution>>();
    const resolveReference = (
      reference: ResumeProjectAnchorReference,
    ): Promise<ResumeProjectAnchorResolution> => {
      const key =
        reference.kind === 'document'
          ? `${reference.kind}:${reference.slug}:${reference.sha256}`
          : `${reference.kind}:${reference.id}`;
      const cached = resolved.get(key);
      if (cached) return cached;
      const read = async (): Promise<ResumeProjectAnchorResolution> => {
        try {
          if (reference.kind === 'task') {
            const taskId = reference.id;
            const withNotes =
              !!leadPages || taskId === continuationId || anchors.rootTaskIds.includes(taskId);
            const [before, after] = liveClaimSqlParts('t');
            const row = db
              .prepare(
                `WITH ${boardCte(now)} SELECT t.id, t.title,
                  ${derivedStatusSqlAt('t', now)} AS status, b.state,
                  CASE WHEN ? THEN t.notes_json END AS anchor_notes,
                  t.claimed_by_session, t.claimed_by_agent, t.lease_expires_at, t.verification_json,
                  CASE WHEN ${before}'${now}'${after} AND EXISTS
                    (SELECT 1 FROM tasks_sessions s WHERE s.id = t.claimed_by_session
                      AND s.status = 'active') THEN 1 ELSE 0 END AS live
                  FROM tasks_tasks t LEFT JOIN board b ON b.id = t.id WHERE t.id = ?`,
              )
              .get(Number(withNotes), taskId);
            if (!row)
              return { reference, status: 'missing', reason: 'Task not found in this project.' };
            const history = textOrNull(row, 'anchor_notes');
            const saved = taskId === continuationId ? await savedHandoff(taskId, history) : null;
            if (saved) inForce.handoff = saved;
            if (found && saved) {
              found.handoff = saved.saved;
              found.savedAt = splitNote(saved.note, isoOf).at;
            }
            const note = latestTaskNote(history, saved?.noteNumber, saved?.besides);
            // Later notes never displace a saved handoff, even blank or oversized ones.
            const checkpoint = note?.checkpoint;
            // A root with no history is normal. A nonempty history that cannot
            // supply a readable page must never look like a complete snapshot.
            if (
              history !== null &&
              !note?.entry.text &&
              !checkpoint &&
              !/^\s*\[\s*\]\s*$/.test(history)
            )
              pages.set(taskId, null);
            if (note && (note.entry.text || checkpoint)) {
              const { beforeNote, total } = note;
              // Only compare exact UTC stamps from the same pinned pages. Date.parse
              // can normalize impossible calendar dates into a different month.
              // A saved handoff keeps its own time, so later notes on other roots still show.
              const source = checkpoint ?? note.last;
              const at = checkpoint
                ? isoOf(/^(\S+ \S+) UTC: /.exec(checkpoint)?.[1])
                : note.entry.at;
              if (at && source.startsWith(at.slice(0, 19).replace('T', ' ') + ' UTC: '))
                noteTimes.set(taskId, at);
              // Reuse the row that produced the selector. A preview must never
              // join a clipped note to another root or requery a newer note.
              pages.set(
                taskId,
                !leadPages && Buffer.byteLength(source) > 8192
                  ? null
                  : {
                      beforeNote,
                      total,
                      note: note.last,
                      checkpoint,
                      checkpointBeforeNote: note.checkpointBeforeNote,
                      prior: note.prior,
                      blankTail: note.blankTail,
                    },
              );
              reads.set(taskId, {
                total,
                params: { taskId, recentNotes: 1, beforeNote },
                cli: `cleo show ${taskId} --recent-notes 1 --before-note ${beforeNote} --field /data/task/notePage`,
              });
              if (taskId === continuationId) preview = note.entry;
            }
            if (!leadPages && !links) {
              links = import('../tasks/pr-link.js').then(({ linkedPrsFor }) =>
                linkedPrsFor(projectRoot, [...linkIds]),
              );
            }
            const sessionId = textOrNull(row, 'claimed_by_session');
            return {
              reference,
              status: 'resolved',
              task: {
                id: text(row, 'id'),
                title: text(row, 'title'),
                status: oneOf(row, 'status', STATUS_VALUES, 'pending'),
                stateClass:
                  RESUME_STATE_ORDER.find((state) => state === textOrNull(row, 'state')) ?? null,
                claim: sessionId
                  ? {
                      sessionId,
                      agentId: textOrNull(row, 'claimed_by_agent'),
                      leaseExpiresAt: text(row, 'lease_expires_at'),
                      live: num(row, 'live') === 1,
                    }
                  : null,
                liveness: 'unknown',
                lastEvidence: lastEvidenceOf(
                  parseVerification(textOrNull(row, 'verification_json')),
                ),
                linkedPrs: links ? (await links).filter((link) => link.taskId === taskId) : [],
              },
            };
          }
          if (reference.kind === 'document') {
            const { resolveDocRef } = await import('../docs/slug-rename.js');
            const doc = await resolveDocRef(projectRoot, reference.slug, { quiet: true });
            if (!doc)
              return {
                reference,
                status: 'missing',
                reason: 'Document not found in this project.',
              };
            const matches = doc.sha256 === reference.sha256;
            return {
              reference,
              status: matches ? 'resolved' : 'mismatched',
              ...(!matches && {
                reason: 'The declared hash differs from the current document metadata.',
              }),
              document: {
                slug: doc.slug,
                docUid: doc.docUid,
                headVersionUid: doc.headVersionUid,
                sha256: doc.sha256,
                lifecycleStatus: doc.meta.lifecycleStatus,
                contentVerified: false,
              },
            };
          }
          const { getBrainAccessor } = await import('../store/memory-accessor.js');
          const decision = await (await getBrainAccessor(projectRoot)).getDecision(reference.id);
          return decision
            ? {
                reference,
                status: 'resolved',
                decision: {
                  id: decision.id,
                  confidence: decision.confidence,
                  outcome: decision.outcome,
                  sourceConfidence: decision.sourceConfidence,
                  verified: decision.verified,
                  decidedBy: decision.decidedBy,
                  confirmationState: decision.confirmationState,
                  invalidAt: decision.invalidAt,
                  supersededBy: decision.supersededBy,
                },
              }
            : { reference, status: 'missing', reason: 'Decision not found in this project.' };
        } catch (error) {
          return {
            reference,
            status: 'unavailable',
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      };
      const pending = read();
      resolved.set(key, pending);
      return pending;
    };
    const result: ResumeProjectAnchors = {
      ...origin,
      status: 'valid',
      roots: await Promise.all(
        anchors.rootTaskIds.map((id) => resolveReference({ kind: 'task', id })),
      ),
      ...(anchors.index && { index: await resolveReference(anchors.index) }),
      ...(anchors.continuation && { continuation: await resolveReference(anchors.continuation) }),
      source: await resolveReference(anchors.source),
    };
    const holds =
      found || !leadPages
        ? await leadTaskHolds(
            projectRoot,
            db,
            now,
            continuationId,
            anchors.rootTaskIds,
            anchors.source.kind === 'task' ? [anchors.source.id] : [],
          )
        : undefined;
    const { handoff } = inForce;
    const provisional = handoff?.seat === 'provisional' || handoff?.seat === 'beside';
    const labels =
      handoff && continuationId
        ? await handoffLabels(projectRoot, continuationId, handoff)
        : undefined;
    if (found) Object.assign(found, { holds, labels, provisional });
    const items = result.roots.flatMap(({ task }) => {
      const read = task && task.id !== continuationId && reads.get(task.id);
      return read ? [read] : [];
    });
    if (items.length) result.rootNotes = { mcp: 'cleo_tasks_show', items };
    // Discovery depends on the project declaration alone. Keep latestNote.lead
    // reserved for structured checkpoints whose local sources matched.
    if (!leadPages && result.continuation) {
      result.leadRead = {
        cli: 'cleo session board --lead',
        mcp: 'cleo_session_board',
        params: { lead: true },
        transferAuthorized: false,
        actionVerified: false,
      };
    }
    if (result.continuation?.task && preview) {
      const taskId = result.continuation.task.id;
      const read = reads.get(taskId);
      if (read) {
        const at = noteTimes.get(taskId);
        const newerRootTaskIds = at
          ? items.map(({ params }) => params.taskId).filter((id) => (noteTimes.get(id) ?? '') > at)
          : [];
        if (leadPages && found && newerRootTaskIds.length) {
          const latest = newerRootTaskIds.reduce((a, b) =>
            (noteTimes.get(a) ?? '') >= (noteTimes.get(b) ?? '') ? a : b,
          );
          found.newerRootRead = reads.get(latest)?.cli;
        }
        let structured = false;
        const page = pages.get(taskId);
        if (!leadPages && (page?.checkpoint || preview.text.startsWith('{'))) {
          const { leadCheckpointPreview } = await import('./resume-lead.js');
          const checkpoint = await leadCheckpointPreview(
            projectRoot,
            taskId,
            page?.checkpoint ?? page?.note,
            openLeadSources(result, pages),
            INTENT_TEXT_MAX,
            holds?.held,
          );
          if (checkpoint) {
            // A withheld page can only produce the large-note warning.
            // Its opening brace provides no evidence of a typed checkpoint.
            structured = page != null;
            const last = page?.beforeNote ?? 0;
            const later = page?.checkpointBeforeNote && {
              at: at ?? null,
              laterNote: {
                // A save beside the handoff is named in its own field, never as a later note.
                count:
                  last -
                  page.checkpointBeforeNote -
                  (handoff?.besides?.filter((number) => number < last).length ?? 0),
                at: preview.at,
                text: preview.text,
              },
            };
            preview = { ...preview, ...checkpoint, ...labels, ...later };
          }
        }
        let latestNote = {
          ...(newerRootTaskIds.length && { newerRootTaskIds }),
          ...preview,
          actionPrStatus: 'unknown' as const,
          ref: taskId,
          fetch: {
            total: read.total,
            cli: read.cli,
            mcp: `cleo_tasks_show ${JSON.stringify(read.params)}`,
          },
        };
        if (!structured && newerRootTaskIds.length) {
          // Preserve the pinned source, but end the preview with the safe read.
          // A reader given the old fetch last can miss a hold on another root.
          const { text: _oldAction, ...source } = latestNote;
          latestNote = {
            ...source,
            text: 'Other roots have newer notes. Before fetching this note, use cleo_session_board with lead=true or run this command first.\ncleo session board --lead',
          };
        }
        // Never mutate the cached resolution shared with other anchor roles.
        result.continuation = { ...result.continuation, latestNote };
      }
    }
    if (leadPages || !holds) return result;
    // The briefing shows a saved action and no root's note, so say what it leaves out (T15916).
    const { unshownHolds, HOLD_CHECK_BRIEF } = await import('./task-holds.js');
    const latest = result.continuation?.latestNote;
    const count = unshownHolds(holds.standing, [
      { text: latest?.text },
      { text: latest?.laterNote?.text },
      ...(latest?.reportedBlockers ?? []).map((text) => ({ text })),
      ...quotedNotes(latest?.holds, holds.unresolvedHolds),
    ]);
    // The state stands before the action it qualifies.
    if (
      latest?.handoffState === 'current' &&
      result.continuation &&
      (provisional || count || holds.unresolvedHolds || holds.unreadable)
    ) {
      const { handoffState: _, ...note } = latest;
      result.continuation = {
        ...result.continuation,
        latestNote: { handoffState: 'partial', ...note },
      };
    }
    return {
      ...(count && { holdsWarning: holdsWarning(count, HOLD_CHECK_BRIEF) }),
      ...holdFields(holds),
      ...result,
    };
  } catch (error) {
    return { ...origin, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Room for STOPs and HOLDs on the full board. The briefing's summary keeps the default. */
const BOARD_HOLD_BYTES = 12_288;

type SessionHoldPage = NonNullable<Awaited<ReturnType<typeof readSessionHoldPage>>>;

type LeadPage = {
  beforeNote: number;
  total: number;
  note: string;
  /** The saved handoff's note when later notes follow it. */
  checkpoint?: string;
  checkpointBeforeNote?: number;
  prior?: unknown[];
  /** The newest note is blank. A save kept beside the handoff is not. */
  blankTail?: true;
};

/** Resolve only complete local sources from this read, including a separate continuation. */
function openLeadSources(a: ResumeProjectAnchors, pages: ReadonlyMap<string, LeadPage | null>) {
  if (
    a.status !== 'valid' ||
    !a.sha256 ||
    !a.projectId ||
    a.expectedProjectId !== a.projectId ||
    a.source?.status !== 'resolved' ||
    (a.index && a.index.status !== 'resolved') ||
    !a.continuation?.task?.stateClass
  )
    return;
  const notes = new Map<string, string>();
  /** How many notes each open root held in this read: the order of a later note on it. */
  const totals: Record<string, number> = {};
  for (const root of [...a.roots, a.continuation]) {
    const task = root.task;
    if (root.status !== 'resolved' || !task) return;
    const page = pages.get(task.id);
    if (page === null || page?.blankTail) return;
    if (!task.stateClass) continue;
    notes.set(task.id, page?.checkpoint ?? page?.note ?? '');
    if (task.id !== a.continuation.task.id) totals[task.id] = page?.total ?? 0;
  }
  return { notes, manifest: a.sha256, totals };
}

/** Capture a checkpoint on the declared continuation, bound to separate project evidence. */
export async function prepareLeadCheckpoint(
  projectRoot: string,
  input: Pick<
    TasksUpdateQueryParams,
    | 'taskId'
    | 'notes'
    | 'checkpointPr'
    | 'checkpointTask'
    | 'checkpointBlockers'
    | 'confirmDirection'
  >,
) {
  const pages = new Map<string, LeadPage | null>();
  const a = await readProjectAnchors(projectRoot, nativeDb(projectRoot), claimClockNow(), pages);
  const sources = openLeadSources(a, pages);
  const continuation = a.continuation?.task?.id;
  const { CleoError } = await import('../errors.js');
  const { ExitCode } = await import('@cleocode/contracts/exit-codes.js');
  const refuse = (reason: string, fix?: string): never => {
    const ids = sources ? [...sources.notes.keys()].filter((id) => id !== continuation) : [];
    // @sync-invariant none:input-shape Refuse before appending a checkpoint.
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Cannot bind the checkpoint to PR #${input.checkpointPr} on ${input.taskId}. Eligible roots: ${ids.join(', ') || 'none'}. ${reason}`,
      {
        fix:
          fix ??
          'Save on the continuation with a single current open review link on a separate eligible root.',
      },
    );
  };
  if (!sources || continuation !== input.taskId) {
    if (input.checkpointPr === undefined) return;
    return refuse(
      !sources
        ? 'Project anchors or source notes are incomplete. Check the lead board.'
        : `The declared continuation is ${continuation}. Only that task can receive the checkpoint.`,
    );
  }
  const { linkedCheckpointNote, ambiguousDirection, parseLeadCheckpointNote } = await import(
    './resume-lead.js'
  );
  if (input.confirmDirection !== undefined) {
    const note = sources.notes.get(continuation) ?? '';
    const saved = parseLeadCheckpointNote(note)?.leadHandoff;
    if (
      !saved ||
      saved.sourceTaskIds[0] !== continuation ||
      hash('sha256', note, 'hex') !== input.confirmDirection ||
      !ambiguousDirection(saved, note)
    ) {
      return refuse(
        'The pinned direction changed or is no longer ambiguous.',
        'Run cleo resume and review the current direction.',
      );
    }
    // A rebind can move the checkpoint to a task without them. Carry the root holds forward.
    const { standing: holds } = await leadTaskHolds(
      projectRoot,
      nativeDb(projectRoot),
      claimClockNow(),
      continuation,
      [...sources.notes.keys()],
    );
    input = {
      ...input,
      checkpointBlockers: [
        ...new Set([
          ...saved.blockers,
          ...holds.flatMap((row) => (row.below ? [] : [row.text])),
          saved.savedNextAction,
          ...(input.checkpointBlockers ?? []),
        ]),
      ],
    };
  }
  const page = input.confirmDirection && pages.get(continuation);
  return linkedCheckpointNote(
    projectRoot,
    input.taskId,
    sources.notes,
    sources.manifest,
    input,
    sources.totals,
    input.checkpointPr === undefined ? undefined : refuse,
    page ? readNote(continuation, page.checkpointBeforeNote ?? page.beforeNote) : undefined,
  );
}

// Prefer the actual PR numbers. Keep counts when even the non-passing set
// would crowd out a directive, checkpoint, hold or refresh cursor.
function checkSummaries(ci: ResumeLeadChecks) {
  return [
    ci,
    ...(ci.mergeClose ? [{ ...ci, mergeClose: undefined, mergeCloseOmitted: true }] : []),
    {
      passed: ci.passed,
      failedCount: ci.failed.length,
      pendingCount: ci.pending.length,
      unknownCount: ci.unknown.length,
      ...(ci.mergeClose && { mergeCloseOmitted: true }),
    },
  ];
}

type LeadSnapshot = Awaited<ReturnType<typeof projectLeadSnapshot>>;

type LeadHeads = NonNullable<
  Awaited<ReturnType<typeof import('./resume-lead.js').readLeadPrHeads>>
>;

// linkedCheckpointNote appends this blocker. Keep it verbatim even when the same head turns green.
function checkpointCi(
  saved: ResumeLeadCheckpoint | undefined,
  heads: LeadHeads | null | undefined,
): ResumeLeadView['prs']['targetCi'] {
  if (!saved || 'kind' in saved) return;
  const number = saved.prNumber;
  const blocker = saved.blockers.at(-1);
  const prior = (['pending', 'failure', 'none'] as const).find(
    (s) => blocker === `PR #${number} CI: ${s}`,
  );
  if (!prior) return;
  if (
    !heads?.ci ||
    heads.ci.unknown.includes(number) ||
    !heads.nodes.some((row) => row.number === number && row.headRefOid === saved.revisionSha)
  ) {
    return {
      number,
      saved: prior,
      live: 'unknown',
      read: `gh pr view ${number} --json headRefOid,statusCheckRollup --jq '[.headRefOid, (.statusCheckRollup | length), (.statusCheckRollup | map([.name // .context, (if (.conclusion // "") != "" then .conclusion else .state // .status end)])[:100])]'`,
    };
  }
  // latestChecks puts every observed head in exactly one bucket.
  const { ci } = heads;
  return {
    number,
    saved: prior,
    live: ci.failed.includes(number)
      ? 'failure'
      : ci.pending.includes(number)
        ? 'pending'
        : 'success',
    mergeClose: ci.mergeClose?.[number],
  };
}

// Bind every page to the same checkout, repository and complete ordered listing.
function headCursor(root: string, live: LeadHeads, offset: number) {
  const stamp = hash('sha256', JSON.stringify([root, live.id, live.nodes, offset]), 'base64url');
  return `heads.${offset}.${stamp}`;
}

const headRead = (root: string, live: LeadHeads, offset: number) =>
  `cleo session board --lead --cursor ${headCursor(root, live, offset)}`;

/** Recheck only the omitted revisions. Never replay a saved action or inspect the lead's seat. */
export async function readLeadHeadPage(root: string, cursor: string) {
  const match = /^heads\.(0|[1-9]\d{0,8})\.[A-Za-z0-9_-]{43}$/.exec(cursor);
  if (!match) return null;
  const offset = Number(match[1]);
  const { readLeadPrHeads } = await import('./resume-lead.js');
  const live = await readLeadPrHeads(root);
  if (
    !live ||
    (offset > 0 && offset >= live.nodes.length) ||
    cursor !== headCursor(root, live, offset)
  )
    return null;
  const rows = live.nodes.slice(offset);
  // All 100 ordinary GitHub revisions fit once. Even 64-digit revisions fit 64 per page.
  const openPrHeads = Buffer.byteLength(JSON.stringify(rows)) <= 7900 ? rows : rows.slice(0, 64);
  return {
    authority: 'evidence-only' as const,
    openPrHeads,
    ...(openPrHeads.length < rows.length && {
      next: headRead(root, live, offset + openPrHeads.length),
    }),
  };
}

/**
 * Passive lead board. Each projection adds or omits evidence to fit the byte limit.
 * Keep one shape so declaration emit need not enumerate every combination.
 */
export interface ResumeLeadBoard
  extends Omit<LeadSnapshot, 'mcp' | 'next' | 'withheldRead' | 'prCheck' | 'goal'> {
  goal?: ResumeSummary['goal'];
  roots: Array<LeadSnapshot['roots'][number] & { historicalWarning?: string }>;
  cloud?: string;
  /** The saved action and holds when the evidence behind them no longer matches. Never verified. */
  savedHandoff?: ResumeSavedHandoff;
  mcp?: string;
  next?: LeadSnapshot['next'];
  withheldRead?: string;
  prCheck: LeadSnapshot['prCheck'] &
    Pick<ResumeLeadView['prs'], 'ci' | 'savedPrQueue' | 'headChanges'>;
  openPrHeads?: Awaited<ReturnType<typeof import('./resume-lead.js').remainingLeadHeads>>;
  recentSessionHolds?: SessionHoldPage['holds'] | string;
  sessionHoldsIncomplete?: string;
  unscannedSessions?: number;
  omittedSessionHolds?: number;
  localOrca?: typeof workerLookup;
  governed?: NonNullable<ResumeLeadView['workers']>['governed'];
  reviewChildTasks?: ResumeLeadView['reviewChildTasks'];
  changedSinceSave?: ResumeLeadView['changedSinceSave'];
  checkpointAge?: ResumeLeadCheckpointAge;
  ownerWait?: ResumeLeadCheckpointAge['ownerWait'];
  omittedFields?: string[];
  headsRead?: string;
  decisionsRead?: string;
  /** Worktrees CLEO removed by itself (T16412). Absent when there was none. */
  removedWorktrees?: WorktreeAutoRemovals;
  /** Merged PRs whose tasks are still open, with the command that closes them (T16543). */
  unclosedMerges?: string;
}

/**
 * Opt-in passive lead view. One bounded read of declared roots, never a guess
 * from titles, the newest worker or mailbox text. No recovery or transfers.
 * The crash checkpoint fills only the room the handoff, notes and cursor leave,
 * and never repeats an action they already show.
 * @internal
 * @task T15426
 */
export async function readResumeLead(
  projectRoot: string,
  mbx = true,
  prs = false,
  compact = false,
  refresh = false,
): Promise<ResumeLeadBoard> {
  const read = await readLeadWithWait(projectRoot, mbx, prs, compact, refresh);
  const { board, live, saved, wait, cloud, pages, taskHolds, headChanges } = read;
  // T15773: only explain references visible on this page. A diagnostic may
  // spend spare bytes, never displace a hold, job, crash receipt or cursor.
  // Reserve 144 bytes for the refresh cursor the dispatcher may still add.
  const pageLimit = leadByteLimit(
    board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : undefined,
  );
  const limit = pageLimit - 144;
  const explain = async (page: ResumeLeadBoard): Promise<ResumeLeadBoard> => {
    if (page.handoff.success || !live || page.prCheck.state !== 'live') return page;
    const { handoff } = page;
    const detailed = headChanges && { ...page, prCheck: { ...page.prCheck, headChanges } };
    const visible =
      detailed && Buffer.byteLength(JSON.stringify(detailed)) <= limit ? detailed : page;
    const first = page.roots[0];
    const note = first?.history?.historicalCheckpoint ?? first?.note;
    if (!note || first?.id !== page.continuation) return visible;
    const { parseLeadCheckpointNote, leadPrMismatch } = await import('./resume-lead.js');
    const action = parseLeadCheckpointNote(note)?.leadHandoff;
    if (!action || action.sourceTaskIds[0] !== page.continuation) return visible;
    const hint = leadPrMismatch(action, live.nodes);
    if (!hint) return visible;
    const { error } = handoff;
    const expanded = {
      ...visible,
      handoff: { ...handoff, error: { ...error, message: error.message + ' ' + hint } },
    };
    return Buffer.byteLength(JSON.stringify(expanded)) <= limit ? expanded : visible;
  };
  const withChecks = async (page: ResumeLeadBoard): Promise<ResumeLeadBoard> => {
    let result = await explain(page);
    const first = result.roots[0];
    const direction = result.ambiguousDirection;
    // Pin the duplicate checkpoint instead of displacing live heads. A later note may carry a STOP.
    if (
      live &&
      result.prCheck.state === 'live' &&
      result.prCheck.headsOmitted &&
      direction &&
      !direction.clipped &&
      first?.id === result.continuation &&
      first.note &&
      first.beforeNote &&
      !first.history
    ) {
      result = fitLeadAddition(result, pageLimit, {
        ...result,
        prCheck: { ...result.prCheck, headsOmitted: undefined },
        headsRead: undefined,
        omittedFields: undefined,
        openPrHeads: live.nodes,
        ambiguousDirection: { ...direction, read: readNote(first.id, first.beforeNote) },
        roots: [{ ...first, note: undefined, withheld: true as const }, ...result.roots.slice(1)],
      });
    }
    if (live?.ci && result.prCheck.state === 'live') {
      // The dispatcher adds at least 114 bytes for refreshCursor and leaves 24
      // for the heartbeat. No reserve is needed if it already cannot fit.
      const refreshable =
        result.recheckCursor &&
        result.projectId &&
        Buffer.byteLength(JSON.stringify(result)) <= 8192 - 24 - 114;
      const ceiling = refreshable ? limit : pageLimit;
      for (const ci of checkSummaries(live.ci)) {
        const expanded = { ...result, prCheck: { ...result.prCheck, ci } };
        if (Buffer.byteLength(JSON.stringify(expanded)) <= ceiling) return expanded;
      }
      const counted: ResumeLeadBoard = {
        ...result,
        prCheck: { ...result.prCheck, ci: { omitted: true } },
      };
      if (Buffer.byteLength(JSON.stringify(counted)) <= ceiling) return counted;
      const terse = {
        ...counted,
        guidance: undefined,
        omittedFields: [...(result.omittedFields ?? []), 'guidance', 'roots.title'],
        roots: result.roots.map((row) => ({ ...row, title: undefined })),
      };
      if (Buffer.byteLength(JSON.stringify(terse)) <= ceiling) return terse;
    }
    return result;
  };
  const unshown = await holdsCheck(taskHolds?.standing ?? []);
  const { HOLD_CHECK } = await import('./task-holds.js');
  const finish = async (source: ResumeLeadBoard): Promise<ResumeLeadBoard> => {
    const page = await finishRemovals(source);
    const { unclosedMerges } = await import('../tasks/unclosed-merges.js');
    // Every hold and count above comes first; `cleo briefing` always has this line.
    const merges = await unclosedMerges(projectRoot).catch(() => null);
    if (!merges) return page;
    const brief = { ...page, unclosedMerges: merges.brief };
    return fitLeadAddition(
      page,
      limit,
      { ...page, unclosedMerges: merges.full },
      brief,
      { ...brief, guidance: undefined },
      {
        ...brief,
        guidance: undefined,
        roots: page.roots.map((row) => ({ ...row, title: undefined })),
      },
    );
  };
  const finishRemovals = async (source: ResumeLeadBoard): Promise<ResumeLeadBoard> => {
    const page = await finishAction(source);
    const { readWorktreeAutoRemovals } = await import('../worktree/audit.js');
    const removed = readWorktreeAutoRemovals(projectRoot, saved?.at ?? null);
    if (!removed) return page;
    // Details give way first, then the generic pointers; the count is what must be seen.
    const show = (rows: number): ResumeLeadBoard => ({
      ...page,
      removedWorktrees: { ...removed, newest: removed.newest.slice(0, rows) },
    });
    const counted = { ...show(0), guidance: undefined };
    const terse = { ...counted, roots: page.roots.map((row) => ({ ...row, title: undefined })) };
    const concise = {
      ...terse,
      next: page.next === 'cleo session board' ? undefined : page.next,
      mcp: undefined,
      // Each withheld root names its own read.
      withheldRead: undefined,
      leadTransfer: { ...page.leadTransfer, reason: briefReason(page.leadTransfer) },
    };
    const fitted = fitLeadAddition(
      page,
      limit,
      show(removed.newest.length),
      show(1),
      show(0),
      counted,
      terse,
    );
    // The count comes before the room for a refresh cursor.
    return fitted === page ? fitLeadAddition(page, pageLimit, terse, concise) : fitted;
  };
  // A refused board can still show the saved action, so it counts what it left out too (T15916).
  const finishAction = async (source: ResumeLeadBoard): Promise<ResumeLeadBoard> => {
    const held = await finishHolds(source);
    // Expand a recorded goal only after holds and their read cursors have taken their space.
    const page =
      read.goal.status === 'none'
        ? held
        : fitLeadAddition(held, limit - (cloud.ageReserve ?? 0), { ...held, goal: read.goal });
    if (page.newCheckpoint || page.handoffState === 'current') return page;
    // Without --prs nobody asked whether the saved PR ended. Every hold comes first.
    const way = await read.unlessOpen();
    return way ? fitLeadAddition(page, limit, { ...page, newCheckpoint: way }) : page;
  };
  const finishHolds = async (source: ResumeLeadBoard): Promise<ResumeLeadBoard> => {
    const page = quoteTaskHolds(await finishQuotes(source));
    const warning = page.handoff.success ? undefined : unshown(page);
    if (!warning) return page;
    const { leadTransfer } = page;
    const warned = {
      ...page,
      leadTransfer: { ...leadTransfer, next: `${warning} ${leadTransfer.next}` },
    };
    const terse = {
      ...warned,
      guidance: undefined,
      leadTransfer: { ...leadTransfer, reason: briefReason(leadTransfer), next: warning },
      roots: page.roots.map((row) => ({ ...row, title: undefined })),
    };
    return fitLeadAddition(page, pageLimit, warned, { ...warned, guidance: undefined }, terse);
  };
  // The sources come first. A quote they already show in full only repeats it before the action.
  const quoteTaskHolds = (page: ResumeLeadBoard): ResumeLeadBoard => {
    const { standingHolds, retiredHolds, leadTransfer } = page;
    if (!standingHolds && !retiredHolds) return page;
    const counted = unshown(page);
    const quoted = (standing: number, retired: number): ResumeLeadBoard => {
      const next = {
        ...page,
        ...(standingHolds && {
          standingHolds: {
            ...standingHolds,
            ...(standing > 0 && { check: HOLD_CHECK }),
            notes: taskHolds?.unresolvedHolds?.notes.slice(0, standing) ?? [],
          },
        }),
        ...(retiredHolds && {
          retiredHolds: { ...retiredHolds, notes: taskHolds?.since?.notes.slice(0, retired) ?? [] },
        }),
      };
      // What is now quoted no longer counts as out of sight.
      if (!counted || !leadTransfer.next.includes(counted)) return next;
      const said = leadTransfer.next.replace(counted, () => unshown(next) ?? '').trim();
      return { ...next, leadTransfer: { ...leadTransfer, next: said } };
    };
    // A refused page still needs room for its own count.
    const room = page.handoff.success ? limit : limit - 200;
    const [all, some] = [HOLDS_MAX, 1];
    return fitLeadAddition(
      page,
      room,
      quoted(all, all),
      quoted(all, some),
      quoted(all, 0),
      quoted(2, 0),
      quoted(some, 0),
      quoted(0, some),
    );
  };
  const finishQuotes = async (page: ResumeLeadBoard): Promise<ResumeLeadBoard> => {
    const result = await withChecks(page);
    const expanded = { ...result, cloud: cloud.text };
    const projected =
      Buffer.byteLength(JSON.stringify(expanded)) + (cloud.ageReserve ?? 0) <= limit
        ? expanded
        : result;
    const { handoff } = projected;
    if (handoff.success || projected.recheckCursor) return projected;
    const held = handoff.error.fix === resolveLeadHolds;
    if (!held && handoff.error.fix !== refreshLeadSources) return projected;

    // A pinned warning can complete a quote, never create or retire a hold.
    const room = pageLimit - (projected.cloud ? (cloud.ageReserve ?? 0) : 0);
    const terse = (page: ResumeLeadBoard) => ({
      ...page,
      omittedFields: [...new Set([...(page.omittedFields ?? []), 'roots.title'])],
      roots: page.roots.map((r) => ({ ...r, title: undefined })),
      leadTransfer: held
        ? { ...page.leadTransfer, next: 'Quote and obey all holds. Ignore the saved action.' }
        : page.leadTransfer,
    });
    let fitted: ResumeLeadBoard = projected;
    for (const row of projected.roots) {
      if (!row.withheld || !row.beforeNote) continue;
      const source = pages.get(row.id);
      if (!source || source.blankTail || source.beforeNote !== row.beforeNote) continue;
      const match = fitted.holds?.notes.find(
        (n) => n.taskId === row.id && n.beforeNote === row.beforeNote,
      );
      if (held && !match) continue;
      const excerpts = holdExcerpts(splitNote(source.note, () => null).text);
      if (!excerpts.length) continue;
      const fix = readNote(row.id, row.beforeNote);
      const pinned: ResumeLeadBoard =
        fitted === projected
          ? { ...fitted, handoff: { ...handoff, error: { ...handoff.error, fix } } }
          : fitted;
      const quote = (line: string): ResumeLeadBoard[] => {
        if (line.length > room) return [];
        if (!held)
          return [
            {
              ...pinned,
              roots: pinned.roots.map((r) =>
                r.id === row.id ? { ...r, historicalWarning: line } : r,
              ),
            },
          ];
        if (
          !pinned.holds ||
          !match?.text.endsWith('…') ||
          !line.startsWith(match.text.slice(0, -1))
        )
          return [];
        const notes = pinned.holds.notes.map((n) => (n === match ? { ...n, text: line } : n));
        return [{ ...pinned, holds: { ...pinned.holds, notes } }];
      };
      // Each hold with the lines that belong to it, else its own line.
      const quoted = [excerpts, excerpts.map((hold) => hold.split('\n', 1)[0] ?? '')]
        .map((lines) => lines.join('\n'))
        .flatMap(quote);
      fitted = fitLeadAddition(
        fitted,
        room,
        ...quoted,
        ...quoted.map(terse),
        pinned,
        terse(pinned),
      );
    }
    return fitted;
  };
  if (saved) {
    const { recovery, ...age } = saved;
    let checkpointAge: ResumeLeadCheckpointAge = saved;
    if ('intent' in recovery && recovery.intent && 'savedNextAction' in recovery.intent) {
      // A full checkpoint trims its action, so compare what it kept.
      const kept = recovery.intent.savedNextAction.replace(/…$/, '');
      const quoted = JSON.stringify(kept).slice(0, -1);
      const shownAt =
        board.handoff.success && board.handoff.data.savedNextAction.startsWith(kept)
          ? ('/handoff/data' as const)
          : board.roots.some((row) => row.note?.includes(quoted))
            ? ('/roots' as const)
            : null;
      if (shownAt) checkpointAge = { ...age, recovery: { ...recovery, intent: { shownAt } } };
    }
    // The dispatcher may still add its refresh cursor (under 144 bytes). Leave it room.
    const pointer = { ...age, recovery: { read: recovery.read } };
    // Without a stored checkpoint the owner's question stays where readers of older boards look.
    const derived = saved.at === null;
    // A held or ambiguous action must never appear as a preview.
    const held =
      board.ambiguousDirection || board.handoffState === 'held' || board.handoffState === 'partial';
    for (const entry of held ? [pointer] : [checkpointAge, pointer]) {
      const placed = derived
        ? { ...board, ownerWait: wait, checkpointAge: { ...entry, ownerWait: undefined } }
        : { ...board, checkpointAge: entry };
      if (Buffer.byteLength(JSON.stringify(placed)) <= limit) return finish(placed);
    }
  }
  // Start from the exact board without the wait. Never reflow a root or a
  // hold to make room for timing. An unshown observation cannot be rechecked.
  const withWait = { ...board, ownerWait: wait };
  // No observed question means there is no new evidence to withhold. Keep
  // the board cursor even if the optional absence marker does not fit.
  const plain = wait.state === 'unknown' && !('reason' in wait);
  const floor = plain ? board : { ...board, recheckCursor: null };
  const pointer = { ...floor, ownerWait: unknownWait };
  return finish(
    fitLeadAddition(
      floor,
      pageLimit,
      withWait,
      { ...withWait, guidance: undefined },
      { ...floor, ownerWait: wait, guidance: undefined },
      pointer,
      { ...pointer, guidance: undefined },
      {
        ...pointer,
        guidance: undefined,
        next: board.next === 'cleo session board' ? undefined : board.next,
        mcp: undefined,
      },
    ),
  );
}

/** Room for the holds in {@link newCheckpoint}. The view beside a longer set shows each one. */
const CARRIED_HOLDS_BYTES = 600;

/**
 * Once the saved PR merged or closed: what happened to it, and the command that saves a new
 * checkpoint (T15942). It carries every hold that checkpoint would otherwise retire.
 *
 * @param unlessOpen - Also give the command when nobody checked that PR lately, on that condition.
 */
async function newCheckpoint(
  projectRoot: string,
  saved: ResumeLeadCheckpoint | undefined,
  roots: readonly string[],
  live?: Pick<LeadHeads, 'states'> & { nodes?: LeadHeads['nodes'] },
  unlessOpen = false,
): Promise<string | undefined> {
  if (!saved || 'kind' in saved || live?.states[saved.prNumber] === 'verified-open') return;
  const { prNumber, sourceTaskIds } = saved;
  const [lead, queue] = sourceTaskIds;
  const { latestPrLinks } = await import('../tasks/pr-link.js');
  const links = await latestPrLinks(projectRoot, [...new Set([queue, ...roots])]);
  const states = links.flatMap((row) => (row.prNumber === prNumber ? [row.state] : []));
  const known = live?.states[prNumber];
  const end =
    known === 'merged' || known === 'closed'
      ? known
      : states.includes('MERGED')
        ? 'merged'
        : states.includes('CLOSED')
          ? 'closed'
          : undefined;
  if (!end && !unlessOpen) return;
  const { nodes } = live ?? {};
  const linked = links.filter(
    (row) =>
      row.prNumber !== prNumber &&
      row.state === 'OPEN' &&
      (nodes
        ? nodes.some((pr) => pr.number === row.prNumber && pr.headRefOid === row.headSha)
        : !['merged', 'closed'].includes(live?.states[row.prNumber] ?? '')),
  );
  const either = (all: readonly number[]) => {
    const numbers = [...new Set(all)];
    return numbers.length === 1 ? `${numbers[0]}` : `"<${numbers.slice(0, 8).join('|')}>"`;
  };
  const unlinked = linked.length ? [] : (nodes ?? []).map((pr) => pr.number);
  const open = either([...linked.map((row) => row.prNumber), ...unlinked]);
  const target =
    linked.length || unlinked.length
      ? `--checkpoint-pr ${open}`
      : '--checkpoint-task "<open unclaimed task>"';
  const link = unlinked.length ? `cleo review link ${open} --task ${queue} && ` : '';
  const { shellQuoteAlways } = await import('../lib/shell-quote.js');
  const { declaredQueueHeads } = await import('./resume-lead.js');
  const notes = storedNotes(nativeDb(projectRoot), [...new Set([lead, queue, ...roots])]);
  // A saved queue that still lists the PR refuses every new checkpoint.
  const listed = [...notes].find(
    ([id, all]) =>
      id !== lead && declaredQueueHeads(`${all.at(-1)}`).some(([number]) => number === prNumber),
  );
  const first = listed ? ` First take it out of openPRs on ${listed[0]}.` : '';
  // Only a complete listing shows that no PR is open.
  const unsure = nodes || linked.length ? '' : ' if no other PR is open';
  const { replayTaskHolds } = await import('./task-holds.js');
  const { readNoteRetirements } = await import('../store/lead-directives.js');
  const retirements = await readNoteRetirements(projectRoot);
  const { standing } = replayTaskHolds(lead, notes.get(lead) ?? [], retirements);
  const carried = [...new Set(standing.map((hold) => hold.text))]
    .map((text) => ` --blocker ${shellQuoteAlways(text)}`)
    .join('');
  const blockers =
    Buffer.byteLength(carried) > CARRIED_HOLDS_BYTES ? ' --blocker "<each hold>"' : carried;
  const opening = end
    ? `PR #${prNumber} was ${end}.${first} Its`
    : `${first} Unless PR #${prNumber} is still open, its`.trim();
  return `${opening} lead saves a new checkpoint${unsure}: ${link}cleo update ${lead} ${target} --note "<next action>"${blockers}`;
}

/** Optional metadata spends only the bytes left by the settled projection.
 * Candidates extend that same selection, never a second source read or a
 * smaller fitting budget. Keep the original evidence if none fit.
 */
function fitLeadAddition<T extends object, U extends readonly object[]>(
  floor: T,
  limit: number,
  ...candidates: U
): T | U[number] {
  return candidates.find((item) => Buffer.byteLength(JSON.stringify(item)) <= limit) ?? floor;
}

/** Distinguish an empty lesson index from a failed read without losing the handoff. */
function currentProjectLesson(db: DatabaseSync) {
  try {
    return readProjectLessonPreview(db);
  } catch {
    return null;
  }
}

/** Apply one owner-wait observation after all source, queue and hold projections. */
async function readLeadWithWait(
  projectRoot: string,
  mbx: boolean,
  prs: boolean,
  compact: boolean,
  refresh = false,
  previousObservation?: WaitSeat | null,
) {
  const read = await readLeadBoard(projectRoot, mbx, prs, compact, refresh, previousObservation);
  const { board } = read;
  const saved = read.age;
  const current =
    saved?.ownerWait ??
    (await (await import('./owner-wait.js')).readCurrentOwnerWait(projectRoot, read.waitSeat));
  const wait = current.state === 'unknown' ? { ...unknownWait, ...current } : current;
  // Bind changes to the observed native question independently of the ticking
  // checkpoint age. Never create a cursor for a board that lacked one.
  let recheckCursor =
    'reason' in wait && wait.reason === 'unverified-start'
      ? null
      : board.recheckCursor && wait.state !== 'unknown'
        ? 'lead.' + hash('sha256', JSON.stringify([board.recheckCursor, wait]), 'base64url')
        : board.recheckCursor;
  // Resume and the board recheck the same evidence even when only one has room
  // for the line. Never bind the reader's clock or a hint too large for either.
  const { cloud } = read;
  if (recheckCursor && Buffer.byteLength(cloud.text) + (cloud.ageReserve ?? 0) <= leadByteLimit()) {
    recheckCursor =
      'lead.' +
      hash('sha256', JSON.stringify([recheckCursor, cloud.key ?? cloud.text]), 'base64url');
  }
  // A goal may progress independently. A tick alone must not invalidate a cached board.
  if (recheckCursor && read.goal.status !== 'none') {
    const progress = { ...read.goal, updatedAt: undefined };
    recheckCursor =
      'lead.' + hash('sha256', JSON.stringify([recheckCursor, progress]), 'base64url');
  }
  const projectLesson = currentProjectLesson(nativeDb(projectRoot));
  if (recheckCursor && projectLesson !== undefined)
    recheckCursor =
      'lead.' + hash('sha256', JSON.stringify([recheckCursor, projectLesson]), 'base64url');
  const changes = read.check?.prChanges;
  const headChanges =
    !board.handoff.success &&
    board.continuation &&
    read.live &&
    changes?.headMoved &&
    !changes.closed &&
    !changes.merged
      ? await (await import('./resume-lead.js'))
          .leadHeadChanges(
            projectRoot,
            board.continuation,
            openLeadSources(read.anchors, read.pages),
            read.live,
          )
          .catch(() => undefined)
      : undefined;
  return {
    ...read,
    projectLesson,
    // A refreshed link can hide a moved head from the handoff check. The old reviews cannot authorize a cache hit.
    board: { ...board, recheckCursor: headChanges ? null : recheckCursor },
    saved,
    wait,
    observedWait: current,
    headChanges,
  };
}

const workerLookup = {
  cli: 'cleo session board --workers',
  mcp: 'cleo_session_board',
  params: { workers: true },
} as const;

/** T15798. Only stored parent links select reports. Child text never becomes a directive. */
async function childReports({
  projectRoot,
  a,
  pages,
  continuation,
}: Awaited<ReturnType<typeof leadInputs>>) {
  if (!continuation) return;
  const sources = openLeadSources(a, pages);
  const note = sources?.notes.get(continuation);
  if (!sources || !note) return;
  const { parseLeadCheckpointNote } = await import('./resume-lead.js');
  if (parseLeadCheckpointNote(note)?.leadHandoff.sourceTaskIds[0] !== continuation) return;
  const { isoOf } = await import('./resume-intent.js');
  const at = splitNote(note, isoOf).at;
  const gap = { reviewChildTasks: 'incomplete' as const, digest: null };
  try {
    const { recentDescendantReports } = await import('../store/tasks-sqlite.js');
    const limit = 8;
    const rows = recentDescendantReports(projectRoot, [...sources.notes.keys()], at, limit + 1);
    if (!rows) return gap;
    if (!rows.length) return;
    const children = rows.slice(0, limit).map((row) => text(row, 'id'));
    if (!children.every((id) => /^[A-Za-z0-9_-]{1,80}$/.test(id))) return gap;
    const more = rows.length > children.length;
    return {
      reviewChildTasks: { ids: children, ...(more && { more: true as const }) },
      digest: more ? null : hash('sha256', JSON.stringify(rows), 'base64url'),
    };
  } catch {
    return gap;
  }
}

/** The passive lead view with the uncut sources behind it, for a caller that fits them itself. */
async function readLeadBoard(
  projectRoot: string,
  mbx: boolean,
  prs: boolean,
  compact: boolean,
  refresh = false,
  previousObservation?: WaitSeat | null,
) {
  await getTaskAccessor(projectRoot);
  const { fitDirectives, listLeadDirectives, readLeadAgent, readRecordedHolds } = await import(
    '../store/lead-directives.js'
  );
  // One registry read, so the jobs a caller shows are the ones the cursor covers.
  const [{ listBackgroundJobs, registeredJobRecovery }, { readGovernedRuns }] = await Promise.all([
    import('./background-jobs.js'),
    import('./resume-governed.js'),
  ]);
  const registry = listBackgroundJobs(projectRoot);
  const [input, all, lead, holds, { harnessJobs: jobs, registeredJobs }, governed] =
    await Promise.all([
      leadInputs(projectRoot, mbx, prs, previousObservation),
      listLeadDirectives(projectRoot),
      readLeadAgent(projectRoot),
      readRecordedHolds(projectRoot)
        .then((recorded) => readSessionHoldPage(projectRoot, undefined, recorded))
        .catch(() => null),
      registeredJobRecovery(projectRoot, [], Number.MAX_SAFE_INTEGER, registry),
      readGovernedRuns(projectRoot, registry),
    ]);
  const rules = all.filter((d) => d.state === 'current').map((d) => d.text);
  const endHolds = holds?.holds.flatMap((row) => [row.note ?? '', ...(row.blockers ?? [])]) ?? [];
  // Any standing STOP or HOLD, whatever it is about, and any other instruction that may name the seat.
  const seatBarred =
    !holds ||
    !!holds.nextCursor ||
    holds.holds.some((row) => row.unreadable) ||
    !input.taskHolds ||
    input.taskHolds.barsSeat ||
    [
      ...rules,
      ...endHolds,
      ...(input.saved ? [input.saved.savedNextAction, ...input.saved.blockers] : []),
    ].some((said) => isSessionHold(said) || seatWords.test(said));
  input.seatFree = freeSeatNotice(input.observation, input.claimable, seatBarred);
  const attachHolds = (source: LeadSnapshot): ResumeLeadBoard => {
    const board = withSessionHolds(source, holds);
    if (!input.live || board.prCheck.state !== 'live' || !board.prCheck.headsOmitted) return board;
    const omitted = {
      omittedFields: ['openPrHeads'],
      headsRead: headRead(projectRoot, input.live, 0),
    };
    const linked = { ...board, ...omitted };
    const limit = leadByteLimit(
      board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : undefined,
    );
    if (Buffer.byteLength(JSON.stringify(linked)) <= limit) return linked;
    // Pay for the read with hints before changing any selected root or session hold.
    const terse = { ...linked, localOrca: undefined, guidance: undefined };
    if (Buffer.byteLength(JSON.stringify(terse)) <= limit) return terse;
    const pinned = {
      ...terse,
      roots: board.roots.map((row) => ({ ...row, title: undefined })),
      withheldRead: undefined,
      // prCheck.headsOmitted already names the gap.
      omittedFields: undefined,
      leadTransfer: { ...board.leadTransfer, reason: briefReason(board.leadTransfer) },
    };
    if (Buffer.byteLength(JSON.stringify(pinned)) <= limit) return pinned;
    // Fit directives against the same job lookup allowance with or without jobs.
    const bare = { ...pinned, next: undefined, mcp: undefined };
    if (!board.directives && !jobs && Buffer.byteLength(JSON.stringify(bare)) <= limit) return bare;
    return withSessionHolds(
      {
        ...source,
        ...omitted,
        openPrHeads: undefined,
        prCheck: board.prCheck,
        localOrca: undefined,
        guidance: undefined,
        withheldRead: undefined,
        roots: source.roots.map((row) => ({ ...row, title: undefined })),
      },
      holds,
    );
  };
  const render = async (directives?: ResumeDirectives, lean = false): Promise<ResumeLeadBoard> => {
    // Fit the complete set of holds before spending any bytes on an optional
    // queue copy. Both projections use this same immutable observation.
    const evidence: QueueEvidence = {};
    // Session holds, the job lookup and the owner wait (240 bytes) are added later. Optional
    // notes leave them room, with or without jobs, so a job never changes the evidence shown.
    const reserve =
      240 + (holds?.holds.length ? Buffer.byteLength(JSON.stringify(holds.holds)) + 160 : 0);
    const project = async (queue: boolean) =>
      withSavedHandoff(
        await projectLeadSnapshot(
          input,
          compact,
          refresh,
          queue,
          evidence,
          directives,
          lean,
          reserve,
        ),
        input,
        reserve,
      );
    const original = await project(false);
    let board = attachHolds(original);
    // A saved queue duplicates the declared source or records a listing without
    // dispositions. Spend space on that copy only after all holds and the cursor.
    // Reuse the same observations. Never replace a refusal with an unchecked read.
    if (!board.recheckCursor || !board.handoff.success) {
      const note = input.continuation && input.pages.get(input.continuation)?.note;
      if (note?.includes(',"savedPrQueue":')) {
        const referenced = attachHolds(await project(true));
        const previousHolds = 'recentSessionHolds' in board ? board.recentSessionHolds : undefined;
        const previousCount = Array.isArray(previousHolds) ? previousHolds.length : 0;
        const nextHolds =
          'recentSessionHolds' in referenced ? referenced.recentSessionHolds : undefined;
        // A paged session hold deliberately clears the cursor. The complete
        // root evidence is still preferable to a copy that hides a root STOP.
        const hidden = (page: ResumeLeadBoard) => page.roots.filter((row) => row.withheld).length;
        const fewer = hidden(board) - hidden(referenced);
        const more = Array.isArray(nextHolds) && nextHolds.length > previousCount;
        if (
          referenced.handoff.success &&
          (!board.handoff.success || !hidden(board) || fewer > 0 || (fewer === 0 && more))
        )
          board = referenced;
        else if (
          !board.handoff.success &&
          !board.recheckCursor &&
          referenced.roots[0]?.queueRead?.historical &&
          board.roots
            .slice(1)
            .every((row, i) => !row.note || referenced.roots[i + 1]?.note === row.note) &&
          (referenced.roots.some((row, i) => row.note && board.roots[i]?.withheld) || more)
        ) {
          board = referenced;
        } else if (
          !board.handoff.success &&
          !board.recheckCursor &&
          (typeof previousHolds === 'string' ||
            ('omittedSessionHolds' in board && board.omittedSessionHolds)) &&
          evidence.read &&
          board.roots[0]?.note === note
        ) {
          // A smaller first row can admit an earlier source that crowds out
          // a later STOP. Retry the session page with the original roots fixed.
          const [first, ...rest] = original.roots;
          const fixed = attachHolds({
            ...original,
            recheckCursor: null,
            roots: [{ ...first, note: undefined, queueRead: evidence.read }, ...rest],
          });
          if (
            'recentSessionHolds' in fixed &&
            Array.isArray(fixed.recentSessionHolds) &&
            fixed.recentSessionHolds.length > previousCount
          )
            board = fixed;
        }
      }
    }
    const savedPrQueue = evidence.queue;
    const first = board.roots[0];
    if (savedPrQueue) {
      const limit = leadByteLimit(
        board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : undefined,
      );
      const fits = (value: object) => Buffer.byteLength(JSON.stringify(value)) <= limit;
      const copy = { ...board, prCheck: { ...board.prCheck, savedPrQueue } };
      const hidden = board.roots.some((row) => row.withheld);
      if ((!board.handoff.success || hidden) && fits(copy)) return copy;
      // A declared queue is already visible on its own root when the handoff
      // succeeds. For a live listing retain the exact numbered heads once.
      if (first?.queueRead && savedPrQueue.source === 'listing') {
        const listing = Object.fromEntries(savedPrQueue.entries.map(([n, head]) => [n, head]));
        const roots = [
          { ...first, queueRead: { ...first.queueRead, listing } },
          ...board.roots.slice(1),
        ];
        const listed = { ...board, roots };
        if (fits(listed)) return listed;
        const terse = {
          ...listed,
          guidance: undefined,
          localOrca: undefined,
          withheldRead: roots.some((row) => row.withheld) ? board.withheldRead : undefined,
          roots: roots.map((row) => ({ ...row, title: undefined })),
        };
        if (fits(terse)) return terse;
        // Generic pointers give way to the queue, as they do to a hold. `headsOmitted` still
        // says the live heads are left out, and `headsRead` returns them.
        const concise = {
          ...terse,
          next: undefined,
          mcp: undefined,
          omittedFields: undefined,
          leadTransfer: { ...board.leadTransfer, reason: briefReason(board.leadTransfer) },
        };
        if (fits(concise)) return concise;
      }
    }
    return board;
  };
  /** Say what the saved action may no longer know. Only hints make way, never a hold or note. */
  const withChanges = (page: ResumeLeadBoard): ResumeLeadBoard => {
    const changed = input.changes?.changed;
    if (!changed) return page;
    const recheckCursor =
      page.recheckCursor &&
      `lead.${hash('sha256', JSON.stringify([page.recheckCursor, changed]), 'base64url')}`;
    const limit = leadByteLimit(
      page.incumbent.state === 'live' ? page.incumbent.liveness?.heartbeat_age_s : undefined,
    );
    const terse = { ...page, guidance: undefined, localOrca: undefined };
    for (const rows of [changed.items.length, 1, 0])
      for (const base of [page, terse]) {
        const next = { ...base, recheckCursor, changedSinceSave: cutChanges(changed, rows) };
        if (Buffer.byteLength(JSON.stringify(next)) <= limit) return next;
      }
    // The shorter reason pays for the count.
    const last = {
      ...terse,
      mcp: undefined,
      recheckCursor,
      changedSinceSave: { count: changed.count, items: [] },
      leadTransfer: { ...page.leadTransfer, reason: briefReason(page.leadTransfer) },
    };
    if (Buffer.byteLength(JSON.stringify(last)) <= limit) return last;
    // Without the count the page is incomplete, so it gives no cursor to confirm.
    return { ...page, recheckCursor: null };
  };
  const changed = withChanges(
    all.length
      ? await fitLeadDirectives((fit) =>
          render(fitDirectives(all, lead, fit), fit.otherBytes === 0),
        )
      : await render(),
  );
  const board = input.decisions?.cited
    ? fitLeadAddition(changed, leadByteLimit(0), {
        ...changed,
        decisionsRead: input.decisions.read,
      })
    : changed;
  // Bare resume fits standing directives independently, against the same sources.
  const plain = async () => (all.length ? render() : board);
  /** Add registered jobs in the bytes the finished board left, and bind its cursor to them. */
  async function withRegisteredJobs(): Promise<ResumeLeadBoard> {
    if (!jobs) return board;
    const size = (value: object) => Buffer.byteLength(JSON.stringify(value));
    const limit = leadByteLimit(
      board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : undefined,
    );
    // Jobs only spend what the finished evidence left. They never evict the
    // handoff, a hold, a note, the checkpoint history or a cursor.
    const room = limit - size({ ...board, localOrca: undefined }) - ',"harnessJobs":'.length;
    const { fitHarnessJobs } = await import('./background-jobs.js');
    const harnessJobs = fitHarnessJobs(jobs, Math.max(1, Math.min(900, room)));
    const { recheckCursor } = board;
    const withJobs = {
      ...board,
      harnessJobs,
      // A job that stopped since the last read must make the retained board stale.
      recheckCursor:
        recheckCursor &&
        `lead.${hash('sha256', JSON.stringify([recheckCursor, jobs]), 'base64url')}`,
    };
    // With no room for a row the view is only a count and its lookup. Drop the
    // worker hint, the titles, then the fixed guidance to print it.
    if (size(withJobs) <= limit) return withJobs;
    const unhinted = { ...withJobs, localOrca: undefined };
    if (size(unhinted) <= limit) return unhinted;
    const terse = { ...unhinted, roots: board.roots.map((row) => ({ ...row, title: undefined })) };
    if (size(terse) <= limit) return terse;
    const bare = { ...terse, guidance: undefined };
    if (size(bare) <= limit) return bare;
    // Shorter than the two board pointers it replaces, so it fits any board.
    const count = harnessJobs.available ? `${harnessJobs.omitted} jobs` : 'Jobs unreadable';
    return {
      ...bare,
      harnessJobs: undefined,
      next: `${count}: ${harnessJobs.cli}`,
      mcp: undefined,
    };
  }
  // Never trade a STOP, note, PR head or job for a count. Rechecks
  // cover the actual attempts even when only the count is shown.
  const settled = await withRegisteredJobs();
  function withRuns(): ResumeLeadBoard {
    if (!governed) return settled;
    const recheckCursor =
      governed.reusable && settled.recheckCursor
        ? 'lead.' +
          hash('sha256', JSON.stringify([settled.recheckCursor, governed.digest]), 'base64url')
        : null;
    const limit = leadByteLimit(
      settled.incumbent.state === 'live' ? settled.incumbent.liveness?.heartbeat_age_s : undefined,
    );
    const expanded = {
      ...settled,
      governed: governed.summary,
      localOrca: workerLookup,
      recheckCursor,
    };
    if (Buffer.byteLength(JSON.stringify(expanded)) <= limit) return expanded;
    const terse = { ...expanded, guidance: undefined };
    if (Buffer.byteLength(JSON.stringify(terse)) <= limit) return terse;
    // Omitted evidence cannot authorize an unchanged response.
    return { ...settled, recheckCursor: null };
  }
  const current = withRuns();
  const reports = await childReports(input);
  function withChildReports(): ResumeLeadBoard {
    if (!reports) return current;
    const limit = leadByteLimit(
      current.incumbent.state === 'live' ? current.incumbent.liveness?.heartbeat_age_s : undefined,
    );
    const fits = (page: object) => Buffer.byteLength(JSON.stringify(page)) <= limit;
    const recheckCursor =
      current.recheckCursor &&
      reports.digest &&
      'lead.' +
        hash('sha256', JSON.stringify([current.recheckCursor, reports.digest]), 'base64url');
    const expanded = { ...current, reviewChildTasks: reports.reviewChildTasks, recheckCursor };
    if (fits(expanded)) return expanded;
    const terse = { ...expanded, guidance: undefined };
    if (fits(terse)) return terse;
    // The CLI pointer still names the same board when the optional MCP hint does not fit.
    const linked = { ...terse, mcp: undefined };
    if (fits(linked)) return linked;
    const gap = { ...linked, reviewChildTasks: 'incomplete' as const, recheckCursor: null };
    if (fits(gap)) return gap;
    // Keep the refusal and the incumbent record. The shorter reason pays for the gap.
    return { ...gap, leadTransfer: { ...gap.leadTransfer, reason: briefReason(gap.leadTransfer) } };
  }
  return {
    board: withChildReports(),
    reviewChildTasks: reports?.reviewChildTasks,
    changes: input.changes,
    decisions: input.decisions,
    unmet: input.unmet,
    moved: input.moved,
    anchors: input.a,
    cloud: input.cloud,
    goal: input.goal,
    governed: governed?.summary,
    plain,
    pages: input.pages,
    taskHolds: input.taskHolds,
    seatBarred,
    labels: input.labels,
    provisional: input.provisional,
    unlessOpen: input.unlessOpen,
    live: input.live,
    age: input.age,
    check: input.check,
    holds,
    jobs,
    registeredJobs,
    waitSeat: input.waitSeat,
  };
}

/**
 * The lead board that shows the most with every STOP and HOLD whole (T15642). Rows lose
 * their source, then their id, then the other directives go, all before one hold text does.
 * If the texts alone pass the board's limit, the newest that fit stay and the rest are counted.
 */
async function fitLeadDirectives(
  project: (fit: {
    holdBytes: number;
    otherBytes?: number;
    detail?: 'full' | 'id' | 'text';
  }) => Promise<ResumeLeadBoard>,
) {
  const all = Number.POSITIVE_INFINITY;
  const fits = (board: ResumeLeadBoard) =>
    Buffer.byteLength(JSON.stringify(board)) <=
    leadByteLimit(
      board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : undefined,
    );
  // What each attempt leaves out, worst first.
  const gaps = (board: ResumeLeadBoard): number[] => [
    Number(!board.handoff.success),
    board.directives?.omitted?.others ?? 0,
    board.omittedSessionHolds ?? 0,
    Number('recentSessionHolds' in board && typeof board.recentSessionHolds === 'string'),
    Number(!board.recheckCursor),
    board.roots.filter((row) => row.withheld).length,
    Number(board.prCheck.state === 'live' && Boolean(board.prCheck.headsOmitted)),
  ];
  let best: { board: ResumeLeadBoard; gaps: number[] } | undefined;
  for (const detail of ['full', 'id', 'text'] as const) {
    const board = await project({ holdBytes: all, detail });
    if (!fits(board)) continue;
    const found = gaps(board);
    const order = best?.gaps.map((gap, i) => (found[i] ?? 0) - gap).find((gap) => gap !== 0) ?? 0;
    if (!best || order < 0) best = { board, gaps: found };
    if (found.every((gap) => gap === 0)) break;
  }
  if (best) return best.board;
  const bare = { otherBytes: 0, detail: 'text' as const };
  let board = await project({ ...bare, holdBytes: all });
  if (fits(board)) return board;
  let [low, high] = [0, 8192];
  board = await project({ ...bare, holdBytes: low });
  while (high - low > 16) {
    const middle = (low + high) >> 1;
    const next = await project({ ...bare, holdBytes: middle });
    if (fits(next)) [low, board] = [middle, next];
    else high = middle;
  }
  return board;
}

/** Add the recent sessions' holds to a lead board while they fit. */
function withSessionHolds(board: ResumeLeadBoard, page: SessionHoldPage | null): ResumeLeadBoard {
  const recovery = 'cleo session board --lead --cursor holds.first' as const;
  // Beside a warning about the roots, never instead of it.
  const sessionsFirst = (next: string) => {
    const warning = /^\d+ STOP or HOLD did not fit\..*? before acting\./.exec(
      board.leadTransfer.next,
    )?.[0];
    return (
      (board.handoffState === 'current' ||
        (board.handoffState === 'partial' && board.handoff.success)) && {
        handoffState: 'partial' as const,
        leadTransfer: { ...board.leadTransfer, next: warning ? `${next} ${warning}` : next },
      }
    );
  };
  if (page) {
    const { holds, nextCursor, unscannedSessions } = page;
    const unreadable = holds.some((row) => row.unreadable);
    const incomplete = nextCursor !== null || unreadable;
    if (!incomplete && !holds.length) return board;
    const age = board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : null;
    const withHolds = {
      ...board,
      recentSessionHolds: holds,
      ...(incomplete && {
        sessionHoldsIncomplete: page.next ?? recovery,
        ...sessionsFirst('Read sessionHoldsIncomplete first.'),
      }),
      ...(unscannedSessions && { unscannedSessions }),
      recheckCursor:
        // A change beyond a partial page could leave the visible boundary
        // intact. Never reuse that page as proof of complete coverage.
        !incomplete && board.recheckCursor
          ? 'lead.' +
            hash('sha256', JSON.stringify([board.recheckCursor, holds, nextCursor]), 'base64url')
          : null,
    };
    const limit = leadByteLimit(age);
    const fits = (value: object) => Buffer.byteLength(JSON.stringify(value)) <= limit;
    if (fits(withHolds)) return withHolds;

    // The snapshot may have had room for worker discovery before the
    // session evidence arrived. Keep the bound cursor and every source first.
    const { localOrca, ...essential } = { localOrca: undefined, ...withHolds };
    if (localOrca && fits(essential)) return essential;
    const terse = { ...essential, guidance: undefined };
    if (fits(terse)) return terse;

    // Keep the exact root identifiers, notes and paging selectors. Even
    // when a root is withheld, the lookup hint must yield to a real hold.
    const untitled = {
      ...terse,
      roots: terse.roots.map((row) => ({ ...row, title: undefined })),
    };
    if (untitled.roots.some((row) => row.withheld) && fits(untitled)) return untitled;
    const compactSources = { ...untitled, withheldRead: undefined };
    if (fits(compactSources)) return compactSources;

    // A reader with no confirmed incumbent or cursor must check the actual
    // heads. Keep those and the precise wait read before generic board hints.
    if (!board.recheckCursor && board.incumbent.state === 'unknown') {
      const concise = {
        ...compactSources,
        next: undefined,
        mcp: undefined,
        leadTransfer: { ...board.leadTransfer, reason: 'You cannot assume this lead role.' },
      };
      if (fits(concise)) return concise;
    }

    // The cursor digest includes the complete live listing, even when
    // only the count fits. Never displace an instruction to repeat heads.
    if ('openPrHeads' in compactSources && board.prCheck.state === 'live') {
      const { openPrHeads: _, ...sources } = compactSources;
      const counted = { ...sources, prCheck: { ...board.prCheck, headsOmitted: true as const } };
      if (fits(counted)) return counted;
    }

    // An oversized older page must not hide a newer instruction. Count only
    // known rows here. unscannedSessions covers the separate history tail.
    const partial = {
      ...compactSources,
      ...('openPrHeads' in compactSources &&
        board.prCheck.state === 'live' && {
          openPrHeads: undefined,
          prCheck: { ...board.prCheck, headsOmitted: true as const },
        }),
      ...sessionsFirst('Read sessionHoldsIncomplete first.'),
      recheckCursor: null,
      sessionHoldsIncomplete: recovery,
      recentSessionHolds: [] as typeof holds,
      omittedSessionHolds: holds.length,
    };
    for (const row of holds) {
      partial.recentSessionHolds.push(row);
      partial.omittedSessionHolds--;
      if (!fits(partial)) {
        partial.recentSessionHolds.pop();
        partial.omittedSessionHolds++;
      }
    }
    if (partial.recentSessionHolds.length) return partial;
  }
  // Never clip a blocker or displace a root to fit optional session history.
  const paged = {
    ...board,
    // The action is not current while a session's hold is out of sight.
    ...sessionsFirst('Run recentSessionHolds first.'),
    guidance: undefined,
    recentSessionHolds: recovery,
    ...(page && { omittedSessionHolds: page.holds.length }),
    ...(page?.unscannedSessions && { unscannedSessions: page.unscannedSessions }),
    recheckCursor: null,
  };
  const limit = leadByteLimit(
    board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : undefined,
  );
  if (Buffer.byteLength(JSON.stringify(paged)) <= limit) return paged;
  // The fallback selector costs bytes too. Never pay for a second live
  // listing or its discovery hints at the expense of that selector.
  return {
    ...paged,
    localOrca: undefined,
    openPrHeads: undefined,
    prCheck:
      board.prCheck.state === 'live'
        ? { ...board.prCheck, headsOmitted: true as const }
        : board.prCheck,
    roots: board.roots.map((row) => ({ ...row, title: undefined })),
  };
}

const unknownWait = {
  state: 'unknown',
  read: 'cleo session board --lead --crash-checkpoint',
} as const;

// Budget every projection for the same heartbeat width. A nonnegative
// JSON number needs at most 24 bytes ("0.00000" and 17 significant
// digits). Keep the actual age in the reply and check expiry as usual.
function leadByteLimit(age?: number | null) {
  return 8192 - (age == null ? 0 : 24 - String(age).length);
}

async function checkpointParts(note: string, data: ResumeLeadCheckpoint, compact: boolean) {
  const [prefix, suffix, ...more] = note.split(JSON.stringify(data));
  // Parsing tolerates extra outer fields. Only share the writer's exact wrapper.
  const { isoOf } = await import('./resume-intent.js');
  const stamp = prefix?.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC: \{"leadHandoff":$/)?.[1];
  if (
    prefix &&
    (prefix === '{"leadHandoff":' ||
      (stamp && isoOf(stamp) === `${stamp.replace(' ', 'T')}.000Z`)) &&
    suffix &&
    ((compact && suffix === '}') ||
      /^,"queueDigest":"[a-f0-9]{64}"(?:,"headsDigest":"[a-f0-9]{64}"|,"headsUnverified":true)?(?:,"rootNotes":\{[^{}]*\})?(?:,"keepsHolds":true)?(?:(?:,"seat":"(?:beside|provisional|none)")?,"unverified":true)?\}$/.test(
        suffix,
      )) &&
    !more.length
  ) {
    return { prefix, suffix };
  }
  return undefined;
}

const refreshLeadSources = 'Refresh and verify all lead sources.';
const resolveLeadHolds =
  'Resolve each, then cleo session directive retire <taskId>#<beforeNote> --reason <why>.';
const readNote = (id: string, before: number) =>
  `cleo show ${id} --recent-notes 1 --before-note ${before} --field /data/task/notePage`;

/** Words that may speak of who leads. They match too much on purpose: a doubt keeps the sentence away. */
const seatWords =
  /\blead(?:s|ers?|ership|ing)?\b|\bseats?\b|take[\s-]?over|tak(?:e|es|en|ing) over|hand[\s-]?over|transfer|claim|incumbent|succe(?:ssor|ssion)/iu;

/** What only a free seat's notice starts with. */
const SEAT_FREE = 'The lead seat is free';

/**
 * Say that the lead seat is free and how to take it (T16193). Only for a lease AgentMBX
 * proves lost by a released or dead program. A lead that gave its mailbox back and still
 * runs is not proof, and neither is any other state. A worker is never told.
 *
 * @param seat - The lead as AgentMBX reports it.
 * @param claimable - The lead mode lets another agent claim it. AgentMBX refuses any other claim.
 * @param barred - A hold stands or an instruction may forbid a new lead, or some are unread.
 * @returns The sentence with its one command, or undefined.
 */
function freeSeatNotice(
  seat: ObservedSeat,
  claimable: boolean | undefined,
  barred: boolean,
): string | undefined {
  const { CLEO_AGENT_ROLE: role } = process.env;
  if (!claimable || barred || role === 'worker' || role === 'subagent') return;
  if (seat.state !== 'stale' || seat.evidence !== 'lease-lost') return;
  if (!unboundLeadNotice(seat) || !seat.head || !claimableSeat(seat.head.agent, seat.epoch)) return;
  const claim = { action: 'claim', name: seat.head.agent, expected_epoch: seat.epoch };
  return `${SEAT_FREE}: no running program holds it. To take it, call mbx_identity ${JSON.stringify(claim)}`;
}

/**
 * The sentence that says the lead seat is free, or undefined for any other notice (T16193).
 * @internal
 */
export const freeSeatOf = (notice: unknown): string | undefined =>
  typeof notice === 'string' && notice.startsWith(SEAT_FREE) ? notice : undefined;

/** The short reason of a board that must save bytes. It never contradicts a free seat's notice. */
const briefReason = ({ notice }: { notice?: string }) =>
  freeSeatOf(notice) ? 'Read-only.' : 'No takeover.';

type ObservedSeat =
  | Awaited<ReturnType<typeof import('./resume-lead.js').observeLeadSeat>>['incumbent']
  | { state: 'skipped' };

/** Why a seat is unverified, and when its holder was last seen (T16196). */
const lastSeen = (seat: ObservedSeat) =>
  seat.state === 'unverified'
    ? ` (${seat.reason}, last confirmed ${seat.lastConfirmed ?? 'unknown'})`
    : '';

/** Whether `mbx_identity` accepts the name and the epoch. */
const claimableSeat = (agent: string, epoch: number) =>
  epoch <= 2 ** 31 && /^[a-z0-9][a-z0-9-]{1,39}$/.test(agent);

/** A released mailbox does not prove that its conversation ended or authorize succession. */
function unboundLeadNotice(seat: ObservedSeat) {
  if (seat.state !== 'stale') return;
  const { head, liveness, evidence, epoch } = seat;
  if (
    !head ||
    head.kind === 'revoke' ||
    Date.parse(head.exp) <= Date.now() ||
    !liveness?.authoritative ||
    liveness.scope !== 'native' ||
    (evidence !== 'unknown' && evidence !== 'lease-lost')
  )
    return;
  const gone =
    evidence === 'lease-lost' && (liveness.state === 'dead' || liveness.state === 'pid-reused');
  if (liveness.state !== 'released' && !gone) return;
  const notice = 'Lead mailbox unbound. Unread unknown. Read-only. Check mbx_whoami.';
  if (!claimableSeat(head.agent, epoch)) return notice;
  return (
    notice +
    ` Only the authorized lead, if unbound and holds clear, may reclaim via mbx_identity with name "${head.agent}" and expected_epoch ${epoch}.`
  );
}

function pendingOwnerQuestions(ids: string[] | null) {
  if (ids?.length === 0) return undefined;
  const only = ids?.length === 1 ? ids[0] : undefined;
  return {
    count: ids?.length ?? null,
    read:
      only && /^D[0-9]+$/.test(only)
        ? `cleo ask show ${only}`
        : 'cleo briefing --field /data/openQuestions',
  };
}

/**
 * A root row without its note: the exact read, and each STOP or HOLD cut to `bytes`, at most
 * `most` of them. A note no longer than that pointer stays whole.
 */
async function withheldRow<R extends { id: string }>(
  row: R,
  page: LeadPage,
  continuation: string | null,
  bytes: number,
  most = Number.POSITIVE_INFINITY,
) {
  const { holdLines } = await import('./resume-lead-view.js');
  // The saved handoff shows its own holds, so its root repeats none.
  const lines = row.id === continuation ? [] : holdLines(page.note, bytes).slice(0, most);
  const read = `cleo show ${row.id} --recent-notes 1 --before-note ${page.beforeNote}`;
  if (row.id !== continuation && Buffer.byteLength(page.note) <= read.length)
    return { ...row, title: undefined, note: page.note, withheld: undefined };
  return {
    ...row,
    title: undefined,
    note: undefined,
    withheld: true as const,
    read,
    holds: lines.length ? lines : undefined,
  };
}

/**
 * Replace each root note by its exact read and its STOP and HOLD lines, then restore whole
 * notes while they fit (T15916). A note with a hold comes first and may displace PR heads.
 * Any other leaves the head list and `reserve` bytes alone.
 */
async function fitRootNotes<
  R extends { id: string; withheld?: true; queueRead?: object; noteParts?: object },
  T extends object,
>(
  roots: readonly R[],
  pages: ReadonlyMap<string, LeadPage | null>,
  continuation: string | null,
  limit: number,
  reserve: number,
  place: (rows: R[]) => T | null,
): Promise<T | null> {
  const bytesOf = (value: object) => Buffer.byteLength(JSON.stringify(value));
  const listed = (board: object) => 'openPrHeads' in board && board.openPrHeads !== undefined;
  const tries: [bytes: number, most?: number][] = [[240], [120], [60], [60, 3], [60, 1], [60, 0]];
  for (const [bytes, most] of tries) {
    let rows = await Promise.all(
      roots.map(async (row): Promise<R> => {
        const page = pages.get(row.id);
        return !page || row.queueRead || row.noteParts
          ? { ...row, title: undefined }
          : withheldRow(row, page, continuation, bytes, most);
      }),
    );
    let board = place(rows);
    if (!board || bytesOf(board) > limit) continue;
    for (const held of [true, false])
      for (const [i, row] of rows.entries()) {
        const page = pages.get(row.id);
        if (!page || !row.withheld || row.id === continuation) continue;
        if (isSessionHold(page.note) !== held) continue;
        const whole = { withheld: undefined, read: undefined, holds: undefined };
        const next = rows.with(i, { ...row, ...whole, note: page.note });
        const placed = place(next);
        if (!placed || bytesOf(placed) + (held ? 0 : reserve) > limit) continue;
        if (!held && listed(board) && !listed(placed)) continue;
        rows = next;
        board = placed;
      }
    return board;
  }
  return null;
}

/**
 * The saved action's PR, then every other saved PR that is not at its saved head. Whether a PR
 * is open and whether it is still at the saved head are separate facts (T15916).
 */
function savedPrRevisions(
  saved: ResumeLeadHandoff,
  live: LeadHeads | null,
  declared: readonly (readonly [number: number, head: string])[],
): ResumeSavedPr[] {
  const heads = new Map(live?.nodes.map((pr) => [pr.number, pr.headRefOid]));
  const rows = [
    [saved.prNumber, saved.revisionSha] as const,
    ...(saved.savedPrQueue?.entries ?? declared)
      .filter(([number]) => number !== saved.prNumber)
      .map(([number, head]) => [number, head] as const),
  ];
  return rows.flatMap(([number, oldSha], i): ResumeSavedPr[] => {
    const newSha = heads.get(number);
    const known = live?.states[number];
    const revision =
      newSha === undefined
        ? 'unknown'
        : newSha === oldSha
          ? 'saved-head'
          : 'moved since the checkpoint';
    if (i && (!live || revision === 'saved-head')) return [];
    const actionDependsOnIt = !i || new RegExp(`#${number}\\b`).test(saved.savedNextAction);
    return [
      {
        number,
        onGitHub: !live
          ? 'unknown'
          : newSha
            ? 'open'
            : known === 'merged' || known === 'closed'
              ? known
              : 'not-open',
        revision,
        oldSha,
        ...(newSha && newSha !== oldSha && { newSha }),
        ...(actionDependsOnIt && { actionDependsOnIt }),
      },
    ];
  });
}

/** Name moved PRs with both heads: up to five, then one, then the count alone. */
function movedPrs(rows: readonly ResumeSavedPr[]): string[] {
  const moved = rows.filter((row) => row.newSha);
  const say = (count: number) =>
    [
      ...moved
        .slice(0, count)
        .map((row) => `PR #${row.number} ${row.revision}: saved ${row.oldSha}, now ${row.newSha}.`),
      ...(moved.length > count ? [`${moved.length - count} more PR(s) moved.`] : []),
    ].join(' ');
  return moved.length ? [say(5), say(1), say(0)] : [];
}

/**
 * Show a saved handoff that no longer matches, marked and never verified (T15916). Only a
 * record that is missing, unreadable or another project's is refused outright. A hold or an
 * ambiguous action keeps its own view, which already says never to follow the action.
 */
async function withSavedHandoff(
  board: LeadSnapshot,
  { a, projectId, saved, live, pages, continuation }: Awaited<ReturnType<typeof leadInputs>>,
  reserve: number,
): Promise<LeadSnapshot & { savedHandoff?: ResumeSavedHandoff }> {
  const { declaredQueueHeads } = await import('./resume-lead.js');
  const prs =
    !saved || 'kind' in saved || live === undefined
      ? undefined
      : savedPrRevisions(saved, live, declaredQueueHeads(pages.get(saved.sourceTaskIds[1])?.note));
  if (board.ambiguousDirection && !board.handoff.success) {
    // No action to show, but still say which PR moved, in spare bytes.
    const { handoff } = board;
    const said = movedPrs(prs ?? []).map((text) => ({
      ...board,
      handoff: {
        ...handoff,
        error: { ...handoff.error, message: `${handoff.error.message} ${text}` },
      },
    }));
    const room = leadByteLimit(
      board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : undefined,
    );
    return fitLeadAddition(board, room - reserve, ...said);
  }
  if (
    board.handoff.success ||
    board.handoffState === 'held' ||
    board.handoffState === 'partial' ||
    !saved ||
    saved.sourceTaskIds[0] !== continuation ||
    a.status !== 'valid' ||
    projectId !== a.projectId ||
    board.handoff.error.details === 'context-only'
  )
    return board;
  const facts = {
    warning: 'Not verified. Recheck before acting.' as const,
    recheck: 'cleo session board --lead --prs' as const,
    ...(prs && { prs }),
  };
  const { savedNextAction, blockers } = saved;
  const roots = await Promise.all(
    board.roots.map(async (row) => {
      const page = pages.get(row.id);
      return page && row.withheld ? withheldRow(row, page, continuation, 240) : row;
    }),
  );
  const full = { ...board, roots, savedHandoff: { ...facts, savedNextAction, blockers } };
  const limit = leadByteLimit(
    board.incumbent.state === 'live' ? board.incumbent.liveness?.heartbeat_age_s : undefined,
  );
  const fits = (value: object) => Buffer.byteLength(JSON.stringify(value)) + reserve <= limit;
  if (fits(full)) return full;
  // The visible saved note already carries the action and every blocker.
  const first = board.roots[0];
  const shownAt =
    first?.id !== continuation
      ? undefined
      : first?.note
        ? '/roots/0/note'
        : first?.history?.historicalCheckpoint
          ? '/roots/0/history/historicalCheckpoint'
          : first?.queueRead?.historical
            ? '/roots/0/queueRead/historical'
            : undefined;
  if (shownAt) {
    const savedHandoff: ResumeSavedHandoff = { ...facts, shownAt };
    const pointed = { ...board, roots, savedHandoff };
    if (fits(pointed)) return pointed;
    const bare = { ...board, roots, savedHandoff, guidance: undefined };
    if (fits(bare)) return bare;
  }
  const marked = await fitRootNotes(
    board.roots,
    pages,
    continuation,
    limit,
    reserve,
    (visible) => ({ ...full, guidance: undefined, roots: visible, recheckCursor: null }),
  );
  // Never trade a whole STOP, or room for a session's hold, for a second copy of the action.
  const keeps =
    marked &&
    fits(marked) &&
    board.roots.every((row, i) => !row.note || !isSessionHold(row.note) || marked.roots[i]?.note);
  return marked && (keeps || !shownAt) ? marked : board;
}

/** The refusal when nothing is missing or stale and only the size is in the way (T15916). */
const handoffTooLarge = 'The saved handoff does not fit this read.';

/**
 * Check a lead board for STOPs and HOLDs on the lead's tasks that it does not carry in full
 * (T15916). The check returns the warning, with their count and the command that prints them.
 */
async function holdsCheck(holds: readonly TaskHold[]) {
  const { unshownHolds, HOLD_CHECK_BRIEF } = await import('./task-holds.js');
  return (board: {
    handoff: EngineResult<ResumeLeadCheckpoint>;
    holds?: ResumeLeadHolds;
    standingHolds?: ResumeLeadHolds;
    roots: readonly {
      id: string;
      beforeNote?: number;
      note?: string;
      holds?: string[];
      historicalWarning?: string;
    }[];
  }) => {
    const { handoff, roots } = board;
    const count = unshownHolds(holds, [
      ...quotedNotes(board.holds, board.standingHolds),
      ...(handoff.success ? handoff.data.blockers.map((text) => ({ text })) : []),
      ...roots.flatMap(({ id, beforeNote, note, historicalWarning, holds: lines = [] }) =>
        [note, historicalWarning, ...lines].map((text) => ({
          taskId: id,
          noteNumber: beforeNote,
          text,
        })),
      ),
    ]);
    return count ? holdsWarning(count, HOLD_CHECK_BRIEF) : undefined;
  };
}

/** The holds a view quotes, each with its source note. */
function quotedNotes(...lists: (ResumeLeadHolds | undefined)[]) {
  return lists.flatMap((list) =>
    (list?.notes ?? []).map(({ taskId, beforeNote, text }) => ({
      taskId,
      noteNumber: beforeNote,
      text,
    })),
  );
}

/** The first declared source that cannot substantiate a handoff, and how to fix it (T15916). */
function leadSourceGap(
  a: ResumeProjectAnchors,
  projectId: string | null,
  roots: readonly ResumeProjectAnchorResolution[],
  pages: ReadonlyMap<string, LeadPage | null>,
): string | undefined {
  const anchors = 'Correct resumeAnchors in .cleo/project.json.';
  if (a.status !== 'valid' || !a.sha256) return `the resume anchors are ${a.status}. ${anchors}`;
  if (!projectId || projectId !== a.projectId || projectId !== a.expectedProjectId)
    return 'the project id does not match the resume anchors. Run cleo doctor project-identity.';
  for (const [name, item] of [
    ['source', a.source],
    ['index', a.index],
  ] as const)
    if (item ? item.status !== 'resolved' : name === 'source')
      return `the declared ${name} is ${item?.status ?? 'missing'}. ${anchors}`;
  if (a.continuation?.reference.kind !== 'task')
    return `no continuation task is declared. ${anchors}`;
  for (const { reference, status } of roots) {
    if (reference.kind !== 'task') continue;
    const { id } = reference;
    if (status !== 'resolved') return `root ${id} is ${status}. ${anchors}`;
    const page = pages.get(id);
    const read = `Run cleo show ${id} --recent-notes 1.`;
    if (page === null) return `the notes of ${id} are unreadable. ${read}`;
    if (page?.blankTail) return `the newest note of ${id} is blank. ${read}`;
    if (!page && id === a.continuation.reference.id)
      return `${id} has no saved handoff. Its lead saves one with cleo update ${id} --checkpoint-pr or --checkpoint-task.`;
  }
  return undefined;
}

/** Keep the runtime off the cold path without a store or custom location (Goal ADR-001). */
async function projectGoal(root: string): Promise<NonNullable<ResumeSummary['goal']>> {
  try {
    const { goalCheckouts } = await import('../paths.js');
    if (
      goalCheckouts(root).length === 0 &&
      !hasStoredGoal(root) &&
      !(await hasUnstoredHarnessGoal(root))
    )
      return { status: 'none' };
    const { copyChangedGoalsInBackground } = await import('../goal/copy-stamp.js');
    await copyChangedGoalsInBackground(root);
    const { readResumeGoal } = await import('../goal/runtime.js');
    const goal = await readResumeGoal(root);
    if (goal.status !== 'none') return goal;
    // Files that could not be read are no proof that there is no goal (T16652).
    const { goalsNotRead } = await import('../goal/current.js');
    return (await goalsNotRead(root)).length > 0
      ? { status: 'unknown', read: 'cleo goal status --open' }
      : goal;
  } catch {
    return { status: 'unknown', read: 'cleo goal status' };
  }
}

/** Whether a harness session of the project has a goal the store has not seen, or may have one (T16589). */
async function hasUnstoredHarnessGoal(root: string): Promise<boolean> {
  const { claudeSessionFolder, hasCodexHome, kimiHomes } = await import('../paths.js');
  if (!existsSync(claudeSessionFolder(root)) && !hasCodexHome() && kimiHomes(root).length === 0)
    return false;
  const { goalReadProblems, hasUnreadGoals } = await import('../goal/copy-stamp.js');
  return (await hasUnreadGoals(root)) || (await goalReadProblems(root)).length > 0;
}

/** Whether the store holds a goal without a folder here: gone, in another checkout or set in a harness (T16589). */
function hasStoredGoal(root: string): boolean {
  try {
    const copied = "json_extract(goal_kind, '$.kind') IN ('contract', 'harness')";
    return !!nativeDb(root).prepare(`SELECT 1 FROM tasks_goal WHERE ${copied} LIMIT 1`).get();
  } catch {
    return false;
  }
}

/** The open plans. Their reader loads only once the project has a plan document (T16615). */
async function projectPlans(root: string): Promise<ResumeSummary['plans']> {
  try {
    const plan = nativeDb(root)
      .prepare("SELECT 1 FROM main.docs_attachments WHERE type = 'plan' LIMIT 1")
      .get();
    if (!plan) return undefined;
  } catch {
    // The reader below reports an unreadable store as an unknown count.
  }
  const { openPlansOrUnknown } = await import('../docs/open-plans.js');
  return openPlansOrUnknown(root);
}

/** The goal's line has its place from the start, in every view. Its other facts take spare bytes. */
function goalRead(goal: NonNullable<ResumeSummary['goal']>) {
  if (goal.status === 'none') return {};
  if (!('runId' in goal)) return { goal };
  const { status, line, read } = goal;
  return { goal: { status, ...(line && { line }), read } };
}

/** Only the saved action and blockers can name decisions outside a lead's roots. */
function leadDecisionScope(
  anchors: ResumeProjectAnchors,
  intent?: Pick<ResumeLeadCheckpoint, 'savedNextAction' | 'blockers'> | null,
) {
  const saved = intent ? [intent.savedNextAction, ...intent.blockers].join(' ') : '';
  const roots = anchors.roots.flatMap(({ task }) => (task ? [task.id] : []));
  const citations = [...new Set(saved.toUpperCase().match(/\bD\d{3,}\b/g) ?? [])];
  return { roots, citations };
}

/** Page the lead's decisions without taking its seat, resuming work or reading global memory. */
export async function readLeadDecisionPage(root: string, cursor: string) {
  const match =
    /^decisions\.(focus|T\d+|SG-[\w-]+|D\d+(?:,D\d+){0,19})(?:\.([1-9]\d{0,8})\.([\w-]{43}))?$/.exec(
      cursor,
    );
  if (!match || cursor.length > 512) return null;
  const scope = match[1]!;
  const offset = Number(match[2] ?? 0);
  await getTaskAccessor(root);
  const db = nativeDb(root);
  const found: AnchorEvidence = {};
  const anchors = await readProjectAnchors(root, db, claimClockNow(), new Map(), found);
  const byId = scope.startsWith('D');
  const subtree = scope !== 'focus' && !byId;
  const fallback =
    scope === 'focus' && !found.handoff
      ? (await readCheckpointBindings(root, Date.now(), found)).checkpoint?.intent
      : undefined;
  const { roots, citations } = leadDecisionScope(anchors, found.handoff ?? fallback);
  if (subtree && !roots.includes(scope)) return null;
  const rows = leadDecisionRows(
    db,
    subtree ? [scope] : byId ? [] : roots,
    byId ? scope.split(',') : subtree ? [] : citations,
    subtree,
  );
  const digest = hash('sha256', JSON.stringify([root, scope, rows]), 'base64url');
  const at = (n: number) =>
    `decisions.${scope}.${n}.${hash('sha256', `${digest}:${n}`, 'base64url')}`;
  if (offset && (offset >= rows.length || cursor !== at(offset))) return null;
  const { firstLine } = await import('./resume-lead-view.js');
  const items = rows.slice(offset, offset + 4).map(({ text, ...row }) => ({
    ...row,
    text: firstLine(text, 240),
    ...(row.status !== 'unavailable' && { read: `cleo memory decision-get ${row.id}` }),
  }));
  const end = offset + items.length;
  return {
    authority: 'evidence-only' as const,
    count: rows.length,
    omitted: rows.length - end,
    items,
    nextCursor: end < rows.length ? at(end) : null,
  };
}

/** Read the declared roots, the incumbent and the PR queue once for both projections. */
async function leadInputs(
  projectRoot: string,
  mbx: boolean,
  prs: boolean,
  previousObservation?: WaitSeat | null,
) {
  const db = nativeDb(projectRoot);
  const now = claimClockNow();
  const pages = new Map<string, LeadPage | null>();
  const projectId = readDeclaredProjectIdentity(projectRoot)?.projectId ?? null;
  const {
    observeLeadSeat,
    readLeadPrHeads,
    matchesListing,
    leadActionNumber,
    parseLeadCheckpointNote,
    ambiguousDirection,
  } = await import('./resume-lead.js');
  const found: AnchorEvidence = {};
  const a = await readProjectAnchors(projectRoot, db, now, pages, found);
  const continuation =
    a.continuation?.reference.kind === 'task' ? a.continuation.reference.id : null;
  const lead = continuation ? pages.get(continuation) : undefined;
  const note = lead?.checkpoint ?? lead?.note ?? '';
  const target = prs ? leadActionNumber(note) : undefined;
  const parsed = parseLeadCheckpointNote(note);
  const saved = parsed?.leadHandoff;
  const handoffRead =
    lead && continuation
      ? readNote(continuation, lead.checkpointBeforeNote ?? lead.beforeNote)
      : undefined;
  const seat = mbx
    ? await observeLeadSeat(projectRoot, projectId)
    : {
        incumbent: { state: 'skipped' as const },
        held: false,
        waitSeat: null,
        claimable: undefined,
      };
  const waitSeat = previousObservation === undefined ? seat.waitSeat : previousObservation;
  // A dead seat can no longer attest a native wait. Pending decisions survive it.
  const questions = await openOwnerQuestionIds(db, projectRoot);
  const bindings = await readCheckpointBindings(projectRoot, Date.parse(now), found, waitSeat);
  const [live, cloud, goal] = await Promise.all([
    prs
      ? readLeadPrHeads(
          projectRoot,
          target ? [target] : [],
          'withChecks',
          [...bindings.heads.keys()],
          bindings.heads.size ? (found.savedAt ?? bindings.checkpoint?.at) : undefined,
        )
      : undefined,
    import('../cloud/project-sync-receipt.js')
      .then(({ projectSyncHint }) => projectSyncHint(projectRoot, db))
      .catch((): ProjectSyncHint => ({ text: 'Project sync unknown. Check cleo cloud status.' })),
    projectGoal(projectRoot),
  ]);
  // An identical set of PR numbers in a different repository cannot establish continuity.
  if (live && bindings.relevant && !matchesListing(parsed, live)) {
    bindings.relevant = undefined;
    bindings.waiting = false;
  }
  const unmet = live?.nodes.length
    ? await import('../tasks/review-verdict.js')
        .then(({ unmetVerdictsOn }) => unmetVerdictsOn(projectRoot, db, live.nodes))
        .catch(() => null)
    : [];
  const notice = unboundLeadNotice(seat.incumbent);
  const rootIds = [a.source, ...a.roots].flatMap((r) => (r?.task ? [r.task.id] : []));
  const scope = leadDecisionScope(a, found.handoff ?? bindings.checkpoint?.intent);
  const decisions = decisionsInForce(db, scope.roots, scope.citations);
  const changes =
    found.handoff &&
    decisionsChangedSince(
      db,
      found.savedAt ?? null,
      [found.handoff.savedNextAction, ...found.handoff.blockers].join(' '),
    );
  const ambiguous =
    saved && saved.sourceTaskIds[0] === continuation
      ? ambiguousDirection(
          saved,
          note,
          handoffRead,
          !!found.newerRootRead || !!notice || (seat.incumbent.state === 'live' && !seat.held),
          (seat.incumbent.state === 'live' && seat.incumbent.head) || undefined,
        )
      : undefined;
  return {
    projectRoot,
    projectId,
    a,
    continuation,
    newCheckpoint: await newCheckpoint(projectRoot, saved || undefined, rootIds, live ?? undefined),
    unlessOpen: () =>
      newCheckpoint(projectRoot, saved || undefined, rootIds, live ?? undefined, true),
    pages,
    questions,
    unmet,
    decisions,
    changes: decisions?.conflict
      ? {
          changed: changes?.changed ?? { count: 0, items: [] },
          outdated: {
            message: `Conflicting accepted decisions include ${decisions.conflict}. Check both sources. After confirmation, record the agreed text with --supersedes <old-id>.`,
            fix: decisions.read,
            details: 'decision-replaced' as const,
          },
        }
      : changes,
    target,
    observation: seat.incumbent,
    notice,
    claimable: seat.claimable,
    /** Replaces `notice` once every hold is read (T16193). */
    seatFree: undefined as string | undefined,
    copies: await (await import('./role-guard.js')).duplicateSessions(projectRoot),
    waitSeat,
    live,
    cloud,
    goal,
    ...checkpointEvidence(bindings, live),
    saved,
    open: stateCounts(
      db
        .prepare(`WITH ${boardCte(now)} SELECT state, COUNT(*) AS n FROM board GROUP BY state`)
        .all(),
    ),
    taskHolds: found.holds,
    workNoteCheck: bindings.checkpoint?.workNoteCheck,
    newerRootRead: found.newerRootRead,
    labels: found.labels,
    provisional: found.provisional,
    ...(ambiguous &&
      saved && { ambiguousDirection: ambiguous, historicalBlockers: saved.blockers, handoffRead }),
  };
}

interface QueueEvidence {
  queue?: ResumeLeadHandoff['savedPrQueue'];
  read?: ResumeLeadQueueRead;
}

async function projectLeadSnapshot(
  input: Awaited<ReturnType<typeof leadInputs>>,
  compact: boolean,
  refresh: boolean,
  queueReference: boolean,
  evidence: QueueEvidence,
  directives?: ResumeDirectives,
  lean = false,
  reserve = 0,
) {
  const { projectRoot, projectId, a, continuation, pages, target, observation, live, open } = input;
  const { taskHolds } = input;
  const holds = taskHolds?.held && { ...taskHolds.held };
  // Unretired holds the action does not name, or notes nobody could read: never current.
  const unresolved = !!taskHolds && (!!taskHolds.unresolvedHolds || !!taskHolds.unreadable);
  const { engineError } = await import('@cleocode/contracts/engine-result.js');
  const { compareLeadQueue, readLeadHandoff } = await import('./resume-lead.js');
  const { HOLD_CHECK_BRIEF } = await import('./task-holds.js');
  const unshown = await holdsCheck(taskHolds?.standing ?? []);
  const unseen = directives?.omitted?.holds ?? 0;
  const unchecked =
    observation.state === 'skipped' ||
    (observation.state === 'unknown' && observation.reason === 'disabled');
  const incumbent =
    unchecked || (observation.state === 'unknown' && observation.reason === 'unavailable')
      ? { check: 'AgentMBX' as const, ...observation }
      : observation;
  const targetCi = checkpointCi(input.saved || undefined, live);
  const prCheck =
    live === undefined
      ? { state: 'unchecked' as const, check: '--prs / prs=true', targetCi }
      : live === null
        ? { state: 'unavailable' as const, targetCi }
        : {
            state: 'live' as const,
            targetCi,
            open: live.nodes.length,
            savedQueue: 'unknown' as ReturnType<typeof compareLeadQueue>,
            unrelatedHeads: undefined as number[] | undefined,
            waiting: undefined as true | undefined,
            headsOmitted: true as true | undefined,
          };
  const items =
    a.continuation && continuation
      ? [
          a.continuation,
          ...a.roots.filter((r) => r.reference.kind !== 'task' || r.reference.id !== continuation),
        ]
      : a.roots;
  // A separate task source may carry a hold. Expose its latest page without
  // expanding the set of roots eligible to substantiate a checkpoint.
  const source = a.source;
  const sourceId = source?.task?.id;
  const separateSource =
    sourceId && pages.has(sourceId) && !items.some((r) => r.task?.id === sourceId);
  const visible = separateSource && source ? [...items, source] : items;
  const roots = visible.flatMap((r) => {
    if (r.reference.kind !== 'task') return [];
    const id = r.reference.id;
    const page = r.status === 'resolved' ? pages.get(id) : undefined;
    return [
      {
        id,
        status: r.status,
        title: lean ? undefined : r.task?.title.slice(0, 72),
        ...(page === null && { unreadable: true as const }),
        ...(page
          ? {
              beforeNote: page.beforeNote,
              total: page.total,
              ...(page.checkpointBeforeNote && {
                history: {
                  historicalCheckpoint: undefined as string | undefined,
                  interveningNotes: undefined as string[] | undefined,
                  checkpointBeforeNote: page.checkpointBeforeNote,
                  params: {
                    taskId: id,
                    beforeNote: page.total,
                    recentNotes: Math.min(20, page.total - page.checkpointBeforeNote + 1),
                  },
                },
              }),
              withheld: true as true | undefined,
              note: undefined as string | undefined,
              queueRead: undefined as ResumeLeadQueueRead | undefined,
              /** The exact read of a withheld note, and its STOP and HOLD lines (T15916). */
              read: undefined as string | undefined,
              holds: undefined as string[] | undefined,
              noteParts: undefined as
                | { prefix: string; jsonPointer: '/handoff/data'; suffix: string }
                | undefined,
            }
          : {}),
      },
    ];
  });
  const history = roots[0]?.history;
  // Name what is missing up front: a refusal must never blame evidence that is only too long (T15916).
  const sourceGap = leadSourceGap(a, projectId, visible, pages);
  const verifiedLive =
    incumbent.state === 'live' &&
    incumbent.liveness?.authoritative &&
    incumbent.liveness.heartbeat_age_s !== null &&
    incumbent.liveness.scope === 'native';
  // A clean offline restore may have no local record. Preserve that exact
  // unknown state. A timeout, relayed lease or stale observation cannot match.
  const seatGap =
    incumbent.state === 'skipped' ||
    (incumbent.state === 'unknown' && incumbent.reason === 'no-local-record') ||
    verifiedLive
      ? undefined
      : `the AgentMBX lead seat is ${incumbent.state}${lastSeen(incumbent)}. Check it with mbx_whoami.`;
  const gap =
    live === null
      ? 'GitHub could not be read. Check gh auth status, then retry.'
      : (sourceGap ?? seatGap);
  const result = {
    ...goalRead(input.goal),
    // A HOLD or STOP outranks the saved action, whatever its evidence says.
    ...(holds && { holds: { ...holds } }),
    ...(taskHolds && holdFields(taskHolds, HOLD_CHECK_BRIEF)),
    ...(input.workNoteCheck && { workNoteCheck: input.workNoteCheck }),
    // The saved action still shows when its evidence changed. Verify it before acting.
    // `partial`: a STOP or HOLD is out of sight, so the action cannot be current.
    handoffState: (holds ? 'held' : unseen || taskHolds?.unreadable ? 'partial' : undefined) as
      | 'current'
      | 'drifted'
      | 'held'
      | 'partial'
      | undefined,
    ...(input.ambiguousDirection && {
      status: 'unconfirmed' as const,
      ambiguousDirection: input.ambiguousDirection,
      historicalBlockers: input.historicalBlockers,
    }),
    ...input.copies,
    ...input.labels,
    ...(input.newCheckpoint && { newCheckpoint: input.newCheckpoint }),
    // Put the authority boundary and checked handoff before historical
    // notes. The final mailbox observation describes a holder, not the reader.
    leadTransfer: {
      authorized: false as const,
      ...((input.seatFree || input.notice) && { notice: input.seatFree ?? input.notice }),
      reason: input.seatFree
        ? 'This read does not take the seat. See notice.'
        : verifiedLive
          ? 'You cannot assume the role. The live incumbent continues.'
          : unchecked
            ? 'You cannot assume the lead role. AgentMBX was unchecked.'
            : 'You cannot assume the lead role from this read. The incumbent is unconfirmed.',
      next: holds
        ? 'Held. Quote and obey holds.notes first. The saved action is drifted: never follow it.'
        : unseen
          ? 'Run directives.omitted.read and obey every STOP or HOLD first.'
          : unresolved
            ? `${unresolvedFirst(taskHolds)} The rest is unverified. See roots[].note.`
            : 'Unverified. See roots[].note.',
      reviewHoldsOn: undefined as string[] | undefined,
    },
    // Part of the base projection, so an oversized note is withheld before a directive is.
    ...(directives && { directives }),
    authority: 'evidence-only' as const,
    // @sync-invariant none:local-only An incomplete passive read has no action to retain.
    handoff: engineError<ResumeLeadCheckpoint>(
      'E_VALIDATION',
      holds
        ? 'Held by a STOP or HOLD note.'
        : unseen
          ? `${unseen} STOP or HOLD did not fit.`
          : gap
            ? `Incomplete evidence: ${gap}`
            : handoffTooLarge,
      {
        fix: holds
          ? resolveLeadHolds
          : unseen
            ? HOLD_CHECK_BRIEF
            : history
              ? `cleo show ${history.params.taskId} --recent-notes ${history.params.recentNotes} --before-note ${history.params.beforeNote} --field /data/task/notePage\nOr cleo_tasks_show with roots[0].history.params. Follow nextBeforeNote through ${history.checkpointBeforeNote}. Refresh if total changes.`
              : refreshLeadSources,
      },
    ),
    projectId,
    anchors: a.status,
    ...(input.questions?.length !== 0 && {
      pendingQuestions: pendingOwnerQuestions(input.questions),
    }),
    source: a.source?.status,
    index: a.index?.status,
    open,
    continuation,
    roots,
    harnessJobs: undefined as ResumeBoard['harnessJobs'],
    prCheck,
    // A PR's live state never validates the instruction or grants transfer.
    actionPrStatus: (target && live?.states[target]) || ('unknown' as const),
    recheckCursor: null as string | null,
    guidance: lean
      ? undefined
      : 'Historical notes. Recheck same flags, cursor=recheckCursor. Verify reviews, CI and deploy.',
    next: 'cleo session board',
    mcp: 'cleo_session_board',
    withheldRead: 'cleo_tasks_show taskId=id, recentNotes=1, beforeNote. Refresh if total changes.',
    incumbent,
  };
  const limit = leadByteLimit(
    incumbent.state === 'live' ? incumbent.liveness?.heartbeat_age_s : undefined,
  );
  const fits = (value: object) => Buffer.byteLength(JSON.stringify(value)) <= limit;
  // Keep every reference. Prefer the continuation, then declared order.
  // Oversized notes are omitted whole, with the exact one-note page cursor.
  // A typed refusal must not push the last source off a near-full board.
  // Drop optional titles first, only when that recovers enough space.
  const fitNotes = () => {
    if (fits(result)) return true;
    const withoutTitles = roots.map((row) => ({ ...row, title: undefined }));
    if (!fits({ ...result, roots: withoutTitles })) return false;
    for (const row of roots) row.title = undefined;
    return true;
  };
  if (result.ambiguousDirection && input.handoffRead && !fitNotes()) {
    const { pageAmbiguousDirection } = await import('./resume-lead-view.js');
    result.ambiguousDirection = pageAmbiguousDirection(
      result.ambiguousDirection,
      input.handoffRead,
    );
  }
  // The total stays exact when an older quote does not fit.
  while (result.holds && result.holds.notes.length > 1 && !fits(result))
    result.holds.notes = result.holds.notes.slice(0, -1);
  // Later notes on the continuation never displace its handoff. Show them all when they
  // fit, else the newest, else only their page. A refused handoff keeps its source note.
  const laterViews = (refused: boolean): (typeof roots)[] => {
    const [first, ...rest] = roots;
    const page = history && pages.get(history.params.taskId);
    if (!first || !history || !page || page.note.length > limit) return [roots];
    const newest = { ...first, withheld: undefined, note: page.note };
    const prior = page.prior;
    const whole = prior?.every(
      (item): item is string =>
        typeof item === 'string' && item.length <= limit && item.trim().length > 0,
    )
      ? {
          ...newest,
          history: {
            ...history,
            historicalCheckpoint: refused ? prior[0] : undefined,
            interveningNotes: prior.slice(1),
          },
        }
      : newest;
    // A refused action outranks later notes that do not fit beside it.
    const source = refused
      ? [newest, first].map((row) => ({
          ...row,
          history: { ...history, historicalCheckpoint: page.checkpoint },
        }))
      : [];
    return [whole, ...source, newest, first].map((row) => [row, ...rest]);
  };
  const showLater = () => {
    for (const view of history ? laterViews(true) : []) {
      roots.splice(0, roots.length, ...view);
      if (fitNotes()) return;
    }
  };
  fitNotes();
  for (const row of roots) {
    if (!row.withheld || (history && row === roots[0])) continue;
    // The alternative is returned only if the whole writer envelope is
    // authenticated below. Withheld sources keep the handoff refused.
    if (queueReference && row.id === continuation) {
      // Reserve the authenticated historical action before fitting other
      // roots. Leaving this slot empty lets a large source slip in ahead
      // of a later STOP, then leaves no room for the action itself.
      row.queueRead = evidence.read;
      delete row.withheld;
      continue;
    }
    const page = pages.get(row.id);
    if (!page || page.note.length > limit) continue;
    row.note = page.note;
    delete row.withheld;
    if (!fitNotes()) {
      delete row.note;
      row.withheld = true;
    }
  }
  // The reservation is only for sizing. Each response below must
  // establish its own right to expose a pointer or an action.
  if (queueReference && roots[0]) roots[0].queueRead = undefined;
  // Without a usable checkpoint any visible or withheld source can carry a hold.
  // Preserve every note and selector before repeating IDs in the guidance.
  const incomplete = () => {
    showLater();
    const review = roots.filter(
      (row) => row.note || row.withheld || row.queueRead || pages.get(row.id) === null,
    );
    if (review.length) {
      result.leadTransfer.reviewHoldsOn = review.map((row) => row.id);
      if (!fitNotes()) {
        result.leadTransfer.reviewHoldsOn = undefined;
        if (!holds && !unseen) result.leadTransfer.next = 'Review all roots for holds.';
      }
    }
    // A changed refusal can cost more bytes than the provisional one.
    if (!fitNotes()) result.guidance = 'Check all holds.';
    return result;
  };
  /** Say why the read is refused. Without room for that, the size stays the reason. */
  const refuse = (error: EngineErrorPayload) => {
    const before = result.handoff;
    if (error.details === 'context-only' && input.newerRootRead) {
      error = {
        ...error,
        fix: `Verify the current target against the root notes. Start with ${input.newerRootRead}`,
      };
    }
    // @sync-invariant none:local-only A passive read says why it refuses.
    result.handoff = { success: false, error };
    if (!fitNotes()) result.handoff = before;
  };
  // A current listing is independent evidence. Never restore the action or
  // cache a refusal just because the caller asked for a replacement.
  const listIfFits = (refused: typeof result) => {
    if (live && prCheck.state === 'live') {
      const listed = {
        ...refused,
        prCheck: { ...prCheck, headsOmitted: undefined },
        openPrHeads: live.nodes,
      };
      if (fits(listed)) return listed;
    }
    return refused;
  };
  // A long source may be omitted from the response, yet its exact value
  // is still available on the pinned page. Verify the receipt and digest
  // against those pages. Only surface queue evidence, never an action or
  // cursor that implies the reader has seen a withheld hold.
  const oversized = roots.some((row) => row.withheld && !(history && row === roots[0]));
  const sources = !history && continuation && oversized ? openLeadSources(a, pages) : undefined;
  const checked =
    sources && continuation
      ? await readLeadHandoff(continuation, sources.notes, projectRoot, sources.manifest)
      : undefined;
  if (checked && !checked.success && result.ambiguousDirection) {
    refuse(checked.error);
    return listIfFits(incomplete());
  }
  if (sources && continuation && checked?.success && !('kind' in checked.data)) {
    if (live && prCheck.state === 'live')
      prCheck.savedQueue = compareLeadQueue(sources.notes, live, continuation);
    const { savedPrQueue, savedNextAction, blockers } = checked.data;
    evidence.queue = savedPrQueue;
    const first = roots[0];
    const original = sources.notes.get(continuation);
    if (
      savedPrQueue &&
      first?.id === continuation &&
      first.beforeNote &&
      original &&
      (await checkpointParts(original, checked.data, false))
    ) {
      evidence.read = {
        count: savedPrQueue.entries.length,
        cli: `cleo show ${continuation} --recent-notes 1 --before-note ${first.beforeNote}`,
        historical: { savedNextAction, blockers },
      };
      if (queueReference) {
        first.queueRead = evidence.read;
        if (!fitNotes()) first.queueRead = undefined;
      }
    }
  }
  // An unavailable live listing must never fall back to a local-only cursor.
  if (live === null) return incomplete();
  // Nor may a board that left a STOP or HOLD out offer a current action or a cursor.
  if (unseen) return listIfFits(incomplete());
  // Only a digest of the evidence travels in the cursor. No server-side cache.
  if (sourceGap || !continuation || !a.sha256) return incomplete();
  if (seatGap) {
    const refused = incomplete();
    return refresh ? listIfFits(refused) : refused;
  }
  // Ignore only sampling time and the ticking age. A threshold crossing
  // changes the observation itself. The reply always carries fresh evidence.
  const role =
    incumbent.state === 'live'
      ? {
          ...incumbent,
          observedAt: undefined,
          liveness: {
            ...incumbent.liveness,
            heartbeat_age_s: undefined,
          },
        }
      : incumbent;
  // Derive the handoff only from the same, fully visible pages. Terminal
  // roots remain historical evidence but cannot supply a current action.
  const notes = new Map<string, string>();
  for (const { task } of items) {
    if (!task?.stateClass) continue;
    const page = pages.get(task.id);
    notes.set(task.id, page?.checkpoint ?? page?.note ?? '');
  }
  const {
    unboundQueue,
    drifted,
    headsUnverified,
    older,
    status: _status,
    historicalBlockers: _blockers,
    ambiguousDirection: _ambiguous,
    cause: _cause,
    ...typed
  } = await readLeadHandoff(
    continuation,
    notes,
    projectRoot,
    a.sha256,
    result.actionPrStatus === 'merged' && prCheck.state === 'live' ? target : undefined,
  );
  if ((headsUnverified || (older && typed.success)) && !live && !holds) {
    // @sync-invariant none:local-only An offline save needs a live check before use.
    result.handoff = engineError(
      'E_VALIDATION',
      older
        ? 'Saved by an older version, PR heads not checked.'
        : 'PR heads were unverified at save time.',
      { fix: 'Run cleo session board --lead --prs to check the saved heads.' },
    );
    return incomplete();
  }
  if (!typed.success && (!holds || (input.newerRootRead && typed.error.details === 'context-only')))
    refuse(typed.error);
  if (!holds && (typed.success || drifted))
    result.handoffState = typed.success ? 'current' : 'drifted';
  if (live && prCheck.state === 'live') {
    const verified = typed.success && !('kind' in typed.data);
    prCheck.savedQueue = compareLeadQueue(notes, live, verified ? continuation : undefined);
    if (verified && prCheck.savedQueue === 'matches' && input.check?.actionState === 'waiting')
      prCheck.waiting = true;
    if (
      verified &&
      prCheck.savedQueue === 'differs' &&
      input.check?.actionState === 'unrelated-head-moved'
    )
      prCheck.unrelatedHeads = input.check.prChanges?.headMoved;
  }
  const outdated =
    input.changes?.outdated ??
    (input.workNoteCheck?.readFirst && {
      message: input.workNoteCheck.newer
        ? 'A work note is newer than the saved action.'
        : 'A work note may have changed in the same second as the saved action.',
      fix: 'Review workNoteCheck and verify the saved action before acting.',
    }) ??
    input.blockerMerge;
  if (outdated && typed.success && !holds) {
    result.handoffState = 'drifted';
    refuse({
      // @sync-invariant none:local-only A passive read refuses an action that rests on a replaced decision.
      code: 'E_VALIDATION',
      ...outdated,
    });
    return listIfFits(incomplete());
  }
  // Bind the actual projection, including a refusal at the byte boundary.
  // Never displace source notes to fit a duplicate payload or a cursor.
  const bind = (handoff: typeof result.handoff, visibleRoots: typeof roots, listed = false) => {
    const projected = { ...result, roots: visibleRoots, handoff };
    // Any note outside a verified checkpoint may carry a hold. Without
    // a checkpoint, review every visible note. Never classify free text.
    const covered: readonly string[] = handoff.success ? handoff.data.sourceTaskIds : [];
    const reviewHoldsOn = visibleRoots
      .filter(
        ({ id, note, withheld, history: later }) =>
          later ||
          withheld ||
          (note &&
            (id === unboundQueue || (separateSource && id === sourceId) || !covered.includes(id))),
      )
      .map(({ id }) => id);
    const left = visibleRoots.filter((row) => row.withheld).length;
    // The action never stands without this beside it (T15916).
    const warning = handoff.success ? unshown(projected) : undefined;
    // Never let a reader reuse, or call current, a board that left a later note out.
    const partial = visibleRoots.some(
      (row) => row.withheld || (row.history && !row.history.interveningNotes),
    );
    if (
      (input.provisional || warning || partial || unresolved) &&
      projected.handoffState === 'current'
    )
      projected.handoffState = 'partial';
    projected.leadTransfer = {
      ...result.leadTransfer,
      next: !handoff.success
        ? result.leadTransfer.next
        : [
            warning,
            taskHolds && unresolved && unresolvedFirst(taskHolds),
            'Quote action and every blocker.',
            history
              ? `Then review ${history.params.beforeNote - history.checkpointBeforeNote} later note(s) on ${history.params.taskId} for holds (roots[0].history.params pages them).`
              : left && `${left} note(s) did not fit: run each roots[].read.`,
          ]
            .filter(Boolean)
            .join(' '),
      reviewHoldsOn: reviewHoldsOn.length ? reviewHoldsOn : undefined,
    };
    if (listed && prCheck.state === 'live')
      projected.prCheck = { ...prCheck, headsOmitted: undefined };
    // A reader may quote the refusal without reaching the final observation.
    // Repeat only a verified address, and never displace a source, PR or cursor for it.
    if (verifiedLive && incumbent.head) {
      const { agent, host } = incumbent.head;
      const named = {
        ...projected.leadTransfer,
        reason: `You cannot assume the role. The live incumbent is ${agent}@${host}.`,
      };
      if (
        fits({
          ...projected,
          leadTransfer: named,
          recheckCursor: `lead.${'x'.repeat(43)}`,
          ...(listed && live && { openPrHeads: live.nodes }),
        })
      )
        projected.leadTransfer = named;
    }
    const snapshot = JSON.stringify([
      a.sha256,
      input.questions,
      ...(input.decisions ? [input.decisions] : []),
      ...(input.unmet?.length === 0 ? [] : [input.unmet]),
      live,
      visible.map((r) => r.task?.status),
      ...(queueReference ? [notes.get(continuation)] : []),
      { ...projected, incumbent: role },
    ]);
    // A stable primary cannot make a changed secondary revision safe to reuse.
    // Without a valid handoff the cursor only detects changes to a passive
    // board. There is no previously accepted action to invalidate.
    const drift = typed.success && prCheck.state === 'live' && prCheck.savedQueue === 'differs';
    const recheckCursor =
      partial ||
      warning ||
      drift ||
      result.ambiguousDirection ||
      (older && !typed.success) ||
      !input.questions
        ? null
        : `lead.${hash('sha256', snapshot, 'base64url')}`;
    return { ...projected, recheckCursor };
  };
  // An optional discovery hint must never evict a note, PR head or cursor.
  const hint = <T extends object>(board: T) => {
    const expanded = {
      ...board,
      localOrca: workerLookup,
    };
    return fits(expanded) ? expanded : board;
  };
  const fit = (handoff: typeof result.handoff, visibleRoots = roots) => {
    if (live) {
      const listed = { ...bind(handoff, visibleRoots, true), openPrHeads: live.nodes };
      if (fits(listed)) return hint(listed);
      // Prefer exact live revisions to optional titles. Keep the original
      // titles if even that cannot fit the entire list. Never trim a note.
      if (visibleRoots.some((row) => row.title !== undefined)) {
        const terse = visibleRoots.map((row) => ({ ...row, title: undefined }));
        const compact = { ...bind(handoff, terse, true), openPrHeads: live.nodes };
        if (fits(compact)) return hint(compact);
      }
    }
    const board = bind(handoff, visibleRoots);
    return fits(board) ? hint(board) : null;
  };
  // Size never refuses a verified handoff (T15916). Show its action and blockers, then every
  // STOP or HOLD line and the exact read of each note, then the whole notes that still fit.
  // Session holds are added later, so leave them room. The rest of a free-text note may still
  // carry a rule, so the board stays partial and without a cursor.
  const fitWithoutNotes = async (handoff: typeof result.handoff) => {
    // The handoff already shows the saved note, so point to that copy.
    const note = !history && continuation && pages.get(continuation)?.note;
    const parts = note && handoff.success && (await checkpointParts(note, handoff.data, compact));
    const rows = roots.map((row) =>
      parts && row.id === continuation && !row.queueRead
        ? {
            ...row,
            title: undefined,
            note: undefined,
            withheld: undefined,
            noteParts: { ...parts, jsonPointer: '/handoff/data' as const },
          }
        : row,
    );
    result.guidance = undefined;
    const board = await fitRootNotes(rows, pages, continuation, limit, reserve, (visible) => {
      result.handoffState =
        input.provisional || visible.some((row) => row.withheld) ? 'partial' : 'current';
      return fit(handoff, visible);
    });
    if (!board) result.handoffState = undefined;
    return board;
  };
  if (holds) {
    showLater();
    // Keep the held state and every hold, but don't hide a failed receipt check behind them.
    if (result.ambiguousDirection && !typed.success && typed.error.details !== 'context-only')
      return fit(typed) ?? incomplete();
    return fit(result.handoff) ?? incomplete();
  }
  if (live && typed.success) {
    const saved = typed.data;
    const task = 'kind' in saved;
    const moved = task
      ? live.nodes.length > 0
      : !live.nodes.some(
          (pr) => pr.number === saved.prNumber && pr.headRefOid === saved.revisionSha,
        );
    // On drift a historical action plus the exact queue page can save a
    // STOP. Authenticate it before either refusal returns and before the
    // second projection reserves space for it. Never promote it to a handoff.
    if (
      !task &&
      !history &&
      saved.savedPrQueue &&
      (moved ||
        (prCheck.state === 'live' && prCheck.savedQueue === 'differs' && !prCheck.unrelatedHeads))
    ) {
      const first = roots[0];
      const note = notes.get(continuation);
      if (
        first?.id === continuation &&
        first.beforeNote &&
        note &&
        (await checkpointParts(note, saved, false))
      ) {
        evidence.queue = saved.savedPrQueue;
        evidence.read = {
          count: saved.savedPrQueue.entries.length,
          cli: `cleo show ${continuation} --recent-notes 1 --before-note ${first.beforeNote}`,
          historical: { savedNextAction: saved.savedNextAction, blockers: saved.blockers },
        };
        if (queueReference) first.queueRead = evidence.read;
      }
    }
    if (moved) {
      result.handoffState = 'drifted';
      // @sync-invariant none:local-only A conflicting read leaves the saved evidence intact.
      result.handoff = engineError(
        'E_VALIDATION',
        task
          ? 'PR queue no longer empty.'
          : result.actionPrStatus === 'verified-open'
            ? 'PR head moved.'
            : 'PR head not open.',
        {
          fix: input.newCheckpoint
            ? 'Review every hold, then use newCheckpoint.'
            : 'Refresh PR and lead notes.',
        },
      );
      const refused = incomplete();
      // The open target moved. Expose the new revision for inspection,
      // without reviving the old instruction, its review or its cursor.
      if (!task && result.actionPrStatus === 'verified-open') return listIfFits(refused);
      if (task || result.actionPrStatus !== 'merged' || prCheck.state !== 'live') return refused;

      // Preserve the refusal and null cursor. A remaining link can guide inspection,
      // never inherit the merged action, its CI state or its permissions.
      const { remainingLeadHeads } = await import('./resume-lead.js');
      const heads = await remainingLeadHeads(
        projectRoot,
        continuation,
        notes,
        a.sha256,
        live,
        saved.prNumber,
      );
      const only = heads.length === 1 ? heads[0] : undefined;
      const next =
        only && 'linkedRoot' in only && only.linkedRoot
          ? `Review holds, then inspect #${only.number} on ${only.linkedRoot}.`
          : 'Review holds and the live queue. No successor selected.';
      const remaining = {
        ...refused,
        leadTransfer: { ...refused.leadTransfer, next },
        prCheck: { ...prCheck, headsOmitted: undefined },
        openPrHeads: heads,
        historicalBlockers: saved.blockers,
      };
      if (fits(remaining)) return hint(remaining);
      const terse = { ...remaining, roots: roots.map((row) => ({ ...row, title: undefined })) };
      if (fits(terse)) return hint(terse);
      // The complete original note already includes every blocker. Do not
      // omit a live head to repeat blockers or add optional link annotations.
      const listed = { ...terse, historicalBlockers: undefined };
      if (fits(listed)) return hint(listed);
      const bare = { ...listed, leadTransfer: refused.leadTransfer, openPrHeads: live.nodes };
      return fits(bare) ? hint(bare) : refused;
    }
    // A matching primary head cannot establish the rest of an unpinned
    // listing. Keep the original direction for inspection, without a cursor.
    if (prCheck.state === 'live' && (task ? older : prCheck.savedQueue === 'unknown')) {
      result.handoffState = undefined;
      const checkedPart = task ? 'No PR is open' : `PR #${saved.prNumber} is open`;
      const flag = task
        ? `--checkpoint-task ${saved.sourceTaskIds[1]}`
        : `--checkpoint-pr ${saved.prNumber}`;
      // @sync-invariant none:local-only Only the current lead can replace its checkpoint.
      result.handoff = engineError(
        'E_VALIDATION',
        older
          ? `${checkedPart}; the rest of this older handoff is not checked.`
          : 'PR queue not verified.',
        {
          fix: `Lead after ${older ? 'reading the root notes' : 'review'}: cleo update ${continuation} ${flag} --note "<action>" --blocker "<each hold>"`,
        },
      );
      if (!fitNotes()) result.guidance = 'Check all holds.';
      return listIfFits(incomplete());
    }
    // The target can still be open after another PR merged or changed.
    // Preserve the live heads and pinned sources for reconciliation.
    if (prCheck.state === 'live' && prCheck.savedQueue === 'differs' && !prCheck.unrelatedHeads) {
      // @sync-invariant none:local-only A passive comparison leaves the saved notes intact.
      const conflict = engineError<ResumeLeadCheckpoint>(
        'E_VALIDATION',
        'Saved PR queue changed.',
        {
          fix: 'Reconcile the live PR queue and holds before saving a new action.',
        },
      );
      result.handoffState = 'drifted';
      showLater();
      return fit(conflict) ?? incomplete();
    }
  }
  if (queueReference && !history) {
    const first = roots[0];
    if (
      !typed.success ||
      'kind' in typed.data ||
      !typed.data.savedPrQueue ||
      first?.id !== continuation ||
      !first.beforeNote
    )
      return incomplete();
    const original = notes.get(continuation);
    if (!original || !(await checkpointParts(original, typed.data, false))) return incomplete();
    const { savedPrQueue, ...action } = typed.data;
    evidence.queue = savedPrQueue;
    first.queueRead = {
      count: savedPrQueue.entries.length,
      cli: `cleo show ${continuation} --recent-notes 1 --before-note ${first.beforeNote}`,
    };
    const checked = { ...typed, data: action };
    const whole = oversized
      ? null
      : (fit(checked) ??
        fit(
          checked,
          roots.map((row) => ({ ...row, title: undefined })),
        ));
    return whole ?? (await fitWithoutNotes(checked)) ?? incomplete();
  }
  if (typed.success && oversized) return (await fitWithoutNotes(typed)) ?? incomplete();
  if (history) {
    for (const view of typed.success ? laterViews(false) : []) {
      const board =
        fit(typed, view) ??
        fit(
          typed,
          view.map((row) => ({ ...row, title: undefined })),
        );
      if (board) return board;
    }
    showLater();
  }
  const complete = fit(typed);
  // Prefer an exact reference for compact reads. On ordinary reads use
  // the same lossless representation only when the full text did not fit.
  // Share that value only if it round-trips byte for byte. The cursor binds
  // both literal pieces and the value they reference. Keep all other notes.
  const first = roots[0];
  if ((!complete || compact) && typed.success && first?.id === continuation && first.note) {
    const parts = await checkpointParts(first.note, typed.data, compact);
    if (parts) {
      const { prefix, suffix } = parts;
      const shared = [
        {
          ...first,
          note: undefined,
          noteParts: { prefix, jsonPointer: '/handoff/data' as const, suffix },
        },
        ...roots.slice(1),
      ];
      const sharedBoard =
        fit(typed, shared) ??
        fit(
          typed,
          shared.map((row) => ({ ...row, title: undefined })),
        );
      if (sharedBoard) return sharedBoard;
    }
  }
  if (complete) return complete;
  for (const row of roots) row.title = undefined;
  return (
    fit(typed) ??
    (typed.success ? await fitWithoutNotes(typed) : null) ??
    fit(
      // @sync-invariant none:local-only The passive read can omit the full diagnostic too.
      engineError('E_VALIDATION', 'Read lead notes.', {
        fix: continuation ? `cleo show ${continuation} --recent-notes 1` : 'Review all root notes.',
      }),
    ) ??
    incomplete()
  );
}

/** A stored note list, or null when it cannot be read. */
function parseNotes(json: string | null | undefined): unknown[] | null {
  try {
    const notes: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(notes) ? notes : null;
  } catch {
    return null;
  }
}

/** Bytes of the action of a save named beside the handoff in force. `read` prints the rest. */
const NAMED_SAVE_BYTES = 160;
/** Blockers of a replaced verified handoff quoted in the same read, and the bytes of each. */
const FIRST_BLOCKERS = 3;
const FIRST_BLOCKER_BYTES = 120;

/** Say who stands behind the handoff in force, and name the saves beside it (T16164). */
async function handoffLabels(
  projectRoot: string,
  taskId: string,
  { unverified, newer, lastVerified }: NewestLeadHandoffMatch,
): Promise<ResumeHandoffLabels> {
  const { isoOf } = await import('./resume-intent.js');
  const { firstLine } = await import('./resume-lead-view.js');
  const { noteDigest, authorName } = await import('./task-holds.js');
  const { readNoteAuthors } = await import('../store/lead-directives.js');
  const digests = [newer, lastVerified].flatMap((save) =>
    save ? [{ taskId, digest: noteDigest(taskId, save.note) }] : [],
  );
  const authors = await readNoteAuthors(projectRoot, digests);
  const name = ({ note, noteNumber, saved }: NewestLeadHandoffMatch): ResumeNamedSave => ({
    author: authorName(authors.get(noteDigest(taskId, note))),
    at: splitNote(note, isoOf).at,
    text: firstLine(saved.savedNextAction, NAMED_SAVE_BYTES),
    read: readNote(taskId, noteNumber),
  });
  const blockers = lastVerified?.saved.blockers ?? [];
  return {
    ...(unverified && { unverified }),
    ...(lastVerified && {
      lastVerified: {
        ...name(lastVerified),
        blockers: blockers.length,
        ...(blockers.length && {
          firstBlockers: blockers
            .slice(0, FIRST_BLOCKERS)
            .map((text) => firstLine(text, FIRST_BLOCKER_BYTES)),
        }),
      },
    }),
    ...(newer && { unverifiedSave: name(newer) }),
  };
}

/** The newest unverified save on the task of a stored crash checkpoint, which never holds one (T16164). */
async function laterSave(
  projectRoot: string,
  { taskId }: { taskId: string | null },
): Promise<ResumeHandoffLabels> {
  if (!taskId) return {};
  const { newestLeadHandoff } = await import('./handoff-note.js');
  const found = newestLeadHandoff(
    taskId,
    storedNotes(nativeDb(projectRoot), [taskId]).get(taskId) ?? [],
  );
  const newer = found?.newer ?? (found?.unverified && found);
  if (!newer) return {};
  const { unverifiedSave } = await handoffLabels(projectRoot, taskId, { ...newer, newer });
  return { unverifiedSave };
}

/** The typed handoff in force on a task. Loads the lead reader only when one may exist. */
async function savedHandoff(taskId: string, history: string | null | undefined) {
  if (!history?.includes('leadHandoff')) return null;
  const { newestLeadHandoff } = await import('./resume-lead.js');
  return newestLeadHandoff(taskId, parseNotes(history) ?? []);
}

/** Holds below the roots that a resume view tries to fit. */
const VIEW_BELOW_MAX = 20;

/** Quoted holds per read. The total is always reported, so an unquoted one is never silent. */
const HOLDS_MAX = 3;

/** `below`: on an open task under the roots that the next action does not name. */
type LeadTaskHold = TaskHold & { below?: true };

/** Every STOP and HOLD on the lead's tasks, by what it means for the saved action (T15688, T15717). */
interface LeadTaskHolds {
  /**
   * Every one in `held` or `unresolvedHolds`, newest first within each part: the saved
   * checkpoint's own, the action's own tasks', the roots', then the other tasks below the roots.
   */
  standing: LeadTaskHold[];
  retired: RetiredTaskHold[];
  /** Outranks the saved handoff: in it, later than it on an open root, or on the action's own task. */
  held?: ResumeLeadHolds;
  /**
   * Stands on or below a root, or on a closed task the action names, and may cover the action.
   * Without a saved handoff that is every one.
   */
  unresolvedHolds?: ResumeStandingHolds;
  /** Counts every other hold of the project, which stands on none of these tasks. */
  outside?: { text: string; brief: string };
  /** Retired by the checkpoint in force or since. */
  since?: ResumeRetiredHolds;
  /** Tasks whose notes could not all be read, and the sentence that says so. */
  unreadable?: { tasks: string[]; text: string };
  /** A STOP or HOLD stands on any task of the project, or some notes are unreadable. */
  barsSeat: boolean;
}

/**
 * Read the notes of the lead's tasks once and sort their holds. Besides the declared roots
 * these are every open task below them, the tasks the next action names and those linked to a PR
 * it names. A hold on a closed one of those is shown, but does not refuse the action. Holds on
 * all other tasks are only counted, so every hold of the project is in exactly one group. The
 * checkpoint's time orders a hold against the action. It never retires one.
 */
async function leadTaskHolds(
  projectRoot: string,
  db: DatabaseSync,
  now: string,
  continuation: string | null,
  rootIds: readonly string[],
  sourceIds: readonly string[] = [],
): Promise<LeadTaskHolds> {
  const [
    {
      replayTaskHolds,
      readLeadAction,
      readOtherNotes,
      unreadNotes,
      outsideHoldsLine,
      authorName,
      retiredBy,
      ownerFirst,
      HOLD_CHECK,
    },
    { readNoteRetirements, readNoteAuthors },
    { holdQuote, isoOf },
    { ambiguousDirection },
  ] = await Promise.all([
    import('./task-holds.js'),
    import('../store/lead-directives.js'),
    import('./resume-intent.js'),
    import('./resume-lead.js'),
  ]);
  const retirements = await readNoteRetirements(projectRoot);
  const load = (ids: readonly string[]) =>
    db
      .prepare(
        `WITH ${boardCte(now)} SELECT t.id, t.notes_json, b.state
           FROM tasks_tasks t LEFT JOIN board b ON b.id = t.id
           WHERE t.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids))
      .map((row) => {
        const taskId = text(row, 'id');
        return {
          taskId,
          open: textOrNull(row, 'state') !== null,
          ...replayTaskHolds(taskId, row['notes_json'], retirements),
        };
      });
  const declared = [...(continuation ? [continuation] : []), ...rootIds];
  const roots = load([...new Set([...declared, ...sourceIds])]);
  const lead = roots.find((row) => row.taskId === continuation);
  const { found = null, taskIds = [] } =
    lead && continuation ? await readLeadAction(db, continuation, lead.notes) : {};
  const named = taskIds.filter((id) => !roots.some((row) => row.taskId === id));
  const targets = named.length ? load([...new Set(named)]) : [];
  const others = readOtherNotes(db, declared)
    .filter(({ taskId }) => !named.includes(taskId) && !sourceIds.includes(taskId))
    .map(({ taskId, notes, below }) => ({
      taskId,
      below,
      ...replayTaskHolds(taskId, notes, retirements),
    }));
  // Not below the source: it may be an epic whose other tasks are nobody's root.
  const below = others.filter((row) => row.below);
  const outside = others.filter((row) => !row.below);

  const newest = (a: TaskHold, b: TaskHold) =>
    (b.at ?? '').localeCompare(a.at ?? '') || b.noteNumber - a.noteNumber;
  const onTargets = (open: boolean) =>
    targets.flatMap((row) => (row.open === open ? row.standing : [])).sort(newest);
  const own = onTargets(true);
  const rootHolds = roots.flatMap((row) => row.standing).sort(newest);
  // What the lead saved in the checkpoint in force keeps its place before any note's hold.
  const inForce = (hold: TaskHold) =>
    hold.taskId === continuation && (hold.keptBy ?? hold.noteNumber) === found?.noteNumber;
  const kept = rootHolds.filter(inForce);
  const onRoots = rootHolds.filter((hold) => !inForce(hold));
  const ambiguous = found && ambiguousDirection(found.saved, found.note);
  const savedAt = found ? splitNote(found.note, isoOf).at : null;
  const outranks = ({ taskId, noteNumber, at }: TaskHold) => {
    const root = roots.find((row) => row.taskId === taskId);
    if (!found || !root) return false;
    if (taskId === continuation || ambiguous) return true;
    // A closed root's notes are history, never an order later than the action.
    if (!root.open) return false;
    // Notes are append-only, so the count recorded at the save orders another root exactly.
    const seen = found.rootNotes?.[taskId];
    if (seen !== undefined && seen <= root.notes.length) return noteNumber > seen;
    // Without a count only stamps order the roots. The same second may be later, so it holds.
    return !!at && !!savedAt && at >= savedAt;
  };
  const quote = (holds: readonly TaskHold[]): ResumeLeadHolds => ({
    total: holds.length,
    notes: ownerFirst(holds)
      .slice(0, HOLDS_MAX)
      .map(({ taskId, at, noteNumber, text: hold, author }) => ({
        taskId,
        at,
        beforeNote: noteNumber,
        text: holdQuote(hold),
        ...(author && { author }),
      })),
  });
  const lent = [...rootHolds, ...targets.flatMap((row) => row.standing)].filter(
    (hold) => hold.unverified,
  );
  const lenders = await readNoteAuthors(projectRoot, lent);
  for (const hold of lent) hold.author = authorName(lenders.get(hold.digest));
  const standing: LeadTaskHold[] = [
    ...kept,
    ...own,
    ...onRoots,
    ...onTargets(false),
    ...ownerFirst(below.flatMap((row) => row.standing).sort(newest)).map((hold) => ({
      ...hold,
      below: true as const,
    })),
  ];
  const held = [...kept, ...(found ? own : []), ...onRoots.filter(outranks)];
  const outranking = new Set<TaskHold>(held);
  const unresolved = standing.filter((hold) => !outranking.has(hold));

  const all = [...roots, ...targets, ...below];
  const unreadable = unreadNotes(all.flatMap((row) => (row.unreadable ? [row.taskId] : [])));
  const outsideLine = outsideHoldsLine(
    outside.reduce((n, row) => n + row.standing.length, 0),
    outside.filter((row) => row.unreadable).length,
  );
  const retired = all.flatMap((row) => row.retired);
  // What the lead's last save retired. A command or a withdrawal may be another session's, so
  // it stays in view through one more save: the lead may save before looking (T15717).
  const boundary = lead?.leadAct;
  const since = retired
    .filter(({ taskId, retirement: { at, noteNumber, withdrawn } }) =>
      noteNumber && !withdrawn
        ? taskId === continuation && noteNumber === boundary?.noteNumber
        : !boundary?.previousAt || !at || at >= boundary.previousAt,
    )
    .sort((a, b) => (b.retirement.at ?? '').localeCompare(a.retirement.at ?? ''));
  const quoted = since.slice(0, HOLDS_MAX);
  const authors = await readNoteAuthors(
    projectRoot,
    quoted.flatMap(({ taskId, digest, retirement }) => [
      { taskId, digest },
      ...(retirement.digest ? [{ taskId, digest: retirement.digest }] : []),
    ]),
  );
  return {
    standing,
    retired,
    barsSeat: [...all, ...outside].some((row) => row.unreadable || row.standing.length > 0),
    ...(held.length && { held: quote(held) }),
    ...(unresolved.length && { unresolvedHolds: { check: HOLD_CHECK, ...quote(unresolved) } }),
    ...(outsideLine && { outside: outsideLine }),
    ...(since.length && {
      since: {
        total: since.length,
        notes: quoted.map(({ taskId, noteNumber, text: hold, digest, retirement }) => ({
          taskId,
          beforeNote: noteNumber,
          text: holdQuote(hold),
          author: authorName(authors.get(digest)),
          retiredBy: retiredBy(retirement, authors.get(retirement.digest ?? '')),
        })),
        read: 'cleo session directive list' as const,
      },
    }),
    ...(unreadable && { unreadable }),
  };
}

/**
 * The hold fields the lead board and the briefing share (T15717). The board counts first and
 * quotes in the bytes its sources leave.
 */
function holdFields(
  { standing, unresolvedHolds, outside, since, unreadable }: LeadTaskHolds,
  checkBrief?: string,
) {
  return {
    ...(standing.length && { holdsTotal: standing.length }),
    ...(unresolvedHolds && {
      standingHolds: { ...unresolvedHolds, ...(checkBrief && { check: checkBrief, notes: [] }) },
    }),
    ...(since && { retiredHolds: { ...since, ...(checkBrief && { notes: [] }) } }),
    ...(unreadable && { unreadableNotes: unreadable.tasks }),
    ...(outside && { outsideHolds: outside.text }),
  };
}

/** What a reader does first when holds stand that the action does not name. */
function unresolvedFirst({ unresolvedHolds, unreadable }: LeadTaskHolds): string {
  return [unresolvedHolds && 'Check standingHolds first.', unreadable?.text]
    .filter(Boolean)
    .join(' ');
}

/** Every stored note of these tasks, oldest first. An unreadable list is absent: the view names that root. */
function storedNotes(db: DatabaseSync, ids: readonly string[]): Map<string, unknown[]> {
  const found = new Map<string, unknown[]>();
  const rows = db
    .prepare(`SELECT id, notes_json FROM tasks_tasks WHERE id IN (${marks(ids.length)})`)
    .all(...ids);
  for (const row of rows) {
    const notes = parseNotes(textOrNull(row, 'notes_json'));
    if (notes) found.set(text(row, 'id'), notes);
  }
  return found;
}

/** What the session hold page adds to the lead view, and what it could not show. */
function sessionHolds(page: SessionHoldPage | null, visibleOnBoard: boolean) {
  const read = 'cleo session board --lead --cursor holds.first';
  if (!page) return { holds: [], omitted: [{ section: 'sessions' as const, count: null, read }] };
  let blockers = 0;
  const holds: LeadHoldSource[] = page.holds.flatMap(
    ({ sessionId, endedAt, note, blockers: items }) => {
      const texts = new Set(note ? [note] : []);
      for (const item of items ?? []) {
        if (isSessionHold(item)) texts.add(item);
        else blockers++;
      }
      return [...texts].map((text) => ({ sessionId, at: endedAt, text }));
    },
  );
  const unreadable = page.holds.filter((row) => row.unreadable).length;
  const omitted: ResumeLeadOmission[] = [
    ...(blockers
      ? [
          {
            section: 'sessionBlockers' as const,
            count: blockers,
            read: visibleOnBoard ? 'cleo session board --lead' : read,
          },
        ]
      : []),
    ...(unreadable ? [{ section: 'sessions' as const, count: unreadable, read }] : []),
    ...(page.next
      ? [{ section: 'sessions' as const, count: page.unscannedSessions ?? null, read: page.next }]
      : []),
  ];
  return { holds, omitted };
}

/** Current worker dispatches in the local records, or null when they cannot be read. */
async function recordedWorkers(projectRoot: string): Promise<number | null> {
  try {
    const { isCurrentOrcaWorker, listWorkerRecords } = await import(
      '../orchestrate/worker-records.js'
    );
    return (await listWorkerRecords(projectRoot, () => undefined)).filter(isCurrentOrcaWorker)
      .length;
  } catch {
    return null;
  }
}

/**
 * Fit the lead view with as many crashed sessions as there is room for (T15912).
 * They displace notes, tasks and PR heads, which stay counted, but never the action,
 * a hold or a blocker. Their count and the command that lists them always stay.
 * Holders of unknown liveness may still be working, so they go in only while the
 * action, holds, blockers, directives and status stay exactly as they are and the
 * owner wait, added later, keeps its room. {@link countUnknownHolders} covers the rest, unless
 * `settleCount` puts their count into the fit, where optional text gives way to it.
 */
async function fitHeldWork(
  held: HeldWork,
  uncut: LeadViewSource,
  liveLead: string | undefined,
  ownerWait: ResumeLeadCheckpointAge['ownerWait'],
  fitLeadView: (source: LeadViewSource) => ResumeLeadView,
  settleCount = !!uncut.brief,
) {
  const { previewHeldWork, rankHolders, leadDecidesLine } = await import('./orphan-recovery.js');
  const all = { ...held };
  if (all.unknownHolders) {
    // What T16207 adds takes only spare bytes, later: running holders, lapse times, their count.
    const { lapsedTasks: _, ...unknown } = all.unknownHolders;
    const quiet = unknown.holders.filter((row) => !row.running);
    const named = new Set(quiet.flatMap(({ tasks }) => tasks).map(({ id }) => id));
    const holders = rankHolders(quiet, named).map((row) => ({
      ...row,
      tasks: row.tasks.map((task) =>
        task.takeOver ? { id: task.id, takeOver: task.takeOver } : task,
      ),
    }));
    all.unknownHolders = holders.length
      ? { ...unknown, count: holders.length, holders }
      : undefined;
  }
  if (liveLead) markLiveLead(all, leadDecidesLine(liveLead));
  const { crashedSessions, unknownHolders } = all;
  const fit = (source: LeadViewSource) => ({ source, floor: fitLeadView(source) });
  const crashed = (rows: number, noteChars?: number) =>
    fit({ ...uncut, ...previewHeldWork({ crashedSessions }, rows, noteChars) });
  let best = crashed(0);
  if (crashedSessions) {
    const bare = best.floor;
    // A long note gives way before the row that names its session (T16480).
    const sizes: [rows: number, noteChars?: number][] = [[5], [3], [1], [1, 120], [1, 0]];
    for (const [rows, noteChars] of sizes) {
      const page = crashed(rows, noteChars);
      if (
        page.floor.savedNextAction === bare.savedNextAction &&
        page.floor.holds.length === bare.holds.length &&
        page.floor.blockers.length === bare.blockers.length &&
        page.floor.budget.bytes + 48 <= 8192
      ) {
        best = page;
        break;
      }
    }
  }
  if (!unknownHolders) return { ...best, unknownHolders };
  const firm = (view: ResumeLeadView) =>
    JSON.stringify([
      view.savedNextAction,
      view.status,
      view.holds,
      view.blockers,
      view.directives.length,
      view.cursor === null,
    ]);
  // Whether the view still takes the owner wait without giving anything up.
  const waitFits = ({ source, floor }: ReturnType<typeof fit>) => {
    const next = fitLeadView({ ...source, checkpoint: { ...source.checkpoint, ownerWait } });
    return (
      firm(next) === firm(floor) &&
      next.budget.limitBytes <= floor.budget.limitBytes &&
      next.budget.bytes + 48 <= 8192
    );
  };
  const waitFitted = waitFits(best);
  for (const rows of [3, 1, 0]) {
    const page = fit({ ...best.source, ...previewHeldWork({ unknownHolders }, rows) });
    if (
      firm(page.floor) === firm(best.floor) &&
      page.floor.budget.bytes + 48 <= 8192 &&
      (!waitFitted || waitFits(page))
    )
      return { ...page, unknownHolders };
  }
  // A brief view already gave up what the count takes. Settle it first, so that nothing added
  // later spends its bytes and the view stays under the ceiling.
  if (settleCount) {
    const { count, leadDecides } = unknownHolders;
    const counted = { count, holders: [], read: 'cleo briefing' };
    const short = fit({ ...best.source, unknownHolders: counted });
    // Who decides stays too, while it costs no action, hold or blocker.
    const named =
      leadDecides && fit({ ...best.source, unknownHolders: { ...counted, leadDecides } });
    const page = named && firm(named.floor) === firm(short.floor) ? named : short;
    return { ...page, unknownHolders };
  }
  return { ...best, unknownHolders };
}

/**
 * Add the holders of unknown liveness to a fitted view that had no place for them
 * (T15912): rows if they fit, else the count and the command that lists them. Nothing
 * already shown gives way except a worker count of zero. The count is never dropped:
 * when it passes the ceiling, the view is fitted again with it (T16165).
 */
async function countUnknownHolders(
  view: ResumeLeadView,
  unknownHolders: ResumeUnknownHolders | undefined,
  spareWorkers: boolean,
): Promise<ResumeLeadView> {
  if (!unknownHolders || view.unknownHolders) return view;
  const { previewHeldWork } = await import('./orphan-recovery.js');
  const { budget, ...body } = view;
  const { workers, ...rest } = body;
  const { count, leadDecides } = unknownHolders;
  const short = { count, holders: [], read: 'cleo briefing' };
  const pages = [
    ...[3, 1, 0].map((rows) => ({ ...body, ...previewHeldWork({ unknownHolders }, rows) })),
    ...(leadDecides ? [{ ...body, unknownHolders: { ...short, leadDecides } }] : []),
    { ...body, unknownHolders: short },
  ];
  const last =
    spareWorkers && workers?.recorded === 0
      ? { ...rest, unknownHolders: short }
      : { ...body, unknownHolders: short };
  const size = (page: object) => Buffer.byteLength(JSON.stringify(page));
  const page = pages.find((next) => size(next) + 48 <= 8192) ?? last;
  const bytes = size(page);
  const limitBytes =
    bytes + 48 <= budget.limitBytes ? budget.limitBytes : Math.max(8192, bytes + 48);
  return { ...page, budget: { bytes, limitBytes } };
}

/** The other session that leads now, as `agent@host`. A lapsed or unproven seat decides nothing. */
export function liveLeadName(
  incumbent: { state: string; head?: { agent: string; host: string } | null },
  another: boolean,
): string | undefined {
  return incumbent.state === 'live' && another && incumbent.head
    ? `${incumbent.head.agent}@${incumbent.head.host}`
    : undefined;
}

/**
 * Shape a lead board into the handoff-first view (T15646). Uses the board's own
 * checks and the sources it read, so the two surfaces never disagree. What the board
 * itself had to leave out is taken from those sources, never lost.
 *
 * @param projectRoot - Project root.
 * @param read - The lead board and its sources.
 * @param prs - Whether that read asked GitHub.
 * @param incumbent - The recorded lead, read separately.
 * @param readHeld - Reads crashed sessions and holders of unknown liveness.
 * @param notice - Read-only when another session leads or the lead mailbox is unbound.
 * @param recovery - What the caller reconciled first, if anything.
 * @returns The view, or null when the continuation root has no typed handoff.
 */
async function leadResumeView(
  projectRoot: string,
  read: Awaited<ReturnType<typeof readLeadWithWait>>,
  prs: boolean,
  incumbent: ResumeLeadBoard['incumbent'],
  readHeld: () => Promise<HeldWork>,
  notice?: string,
  recovery?: ResumeRecovery,
): Promise<ResumeLeadView | null> {
  const { pages, live, jobs } = read;
  // This view carries the directives itself, so their size on the board never decides
  // whether the saved action still matches.
  const board = await read.plain();
  const { continuation, prCheck, handoff } = board;
  const db = nativeDb(projectRoot);
  if (!continuation) return null;
  const [
    { fitLeadView, noteOmission, compactNoteRead },
    { isoOf, noteIntent },
    {
      newestLeadHandoff,
      leadActionNumber,
      leadPrMismatch,
      targetFix,
      ambiguousDirection,
      declaredQueueHeads,
    },
  ] = await Promise.all([
    import('./resume-lead-view.js'),
    import('./resume-intent.js'),
    import('./resume-lead.js'),
  ]);
  const roots = board.roots.map((row) => row.id);
  const sources = [...new Set([continuation, ...roots])];
  const notes = storedNotes(db, sources);
  const found = newestLeadHandoff(continuation, notes.get(continuation) ?? []);
  if (!found) return null;
  const { saved, note: handoffNote, noteNumber: savedAt, newer } = found;
  const newest = pages.get(continuation);
  const superseded = newest?.beforeNote !== savedAt;
  const { directivesByAuthor, listLeadDirectives, readLeadAgent } = await import(
    '../store/lead-directives.js'
  );
  const { HOLD_CHECK_BRIEF, ownerFirst } = await import('./task-holds.js');
  const {
    standing: taskHolds = [],
    retired = [],
    unresolvedHolds,
    outside,
    unreadable,
  } = read.taskHolds ?? {};
  // More could never fit, and each one costs another try. The rest are counted.
  const unlisted = Math.max(0, taskHolds.filter((hold) => hold.below).length - VIEW_BELOW_MAX);
  const [workers, recorded, lead] = await Promise.all([
    recordedWorkers(projectRoot),
    listLeadDirectives(projectRoot),
    readLeadAgent(projectRoot),
  ]);
  // The session scan leaves out a hold that is a directive now, so the view takes it from here.
  // Newest first, so the oldest is the first one left out, and other sessions' last (T16129).
  const { own, ended, foreign } = directivesByAuthor(recorded, lead);
  const standing = [...own.toReversed(), ...ended.toReversed(), ...foreign.toReversed()].map(
    (d): LeadHoldSource => ({
      ...(!isSessionHold(d.text) && { rule: true }),
      ...(foreign.includes(d) && { foreign: true }),
      directiveId: d.id,
      ...(d.taskId && { taskId: d.taskId }),
      ...(d.sessionId && { sessionId: d.sessionId }),
      at: d.createdAt,
      text: d.text,
    }),
  );
  const fromSessions = sessionHolds(
    read.holds,
    'recentSessionHolds' in read.board &&
      Array.isArray(read.board.recentSessionHolds) &&
      !('omittedSessionHolds' in read.board),
  );
  const missingSessions = fromSessions.omitted.some((row) => row.section === 'sessions');
  const directives = roots.flatMap((id) => {
    const page = pages.get(id);
    if (!page || (id === continuation && !superseded)) return [];
    if (taskHolds.some((hold) => hold.taskId === id && hold.noteNumber === page.beforeNote))
      return [];
    return [{ taskId: id, ...splitNote(page.note, isoOf), read: readNote(id, page.beforeNote) }];
  });
  // Free text cannot be classified, so every root note the view leaves out is counted. An
  // older one may be a standing rule nobody recorded as a directive (T15642).
  const unshown = sources.flatMap((id): ResumeLeadOmission[] => {
    const all = notes.get(id) ?? [];
    const replaced = [
      ...new Set(retired.flatMap((hold) => (hold.taskId === id ? [hold.noteNumber] : []))),
    ];
    const shown = new Set([
      ...replaced,
      ...taskHolds.filter((hold) => hold.taskId === id).map((hold) => hold.noteNumber),
      ...(id === continuation ? [savedAt, newer?.noteNumber] : []),
      ...(directives.some((d) => d.taskId === id) ? [pages.get(id)?.beforeNote] : []),
    ]);
    const others = all.flatMap((note, index) =>
      shown.has(index + 1) || (typeof note === 'string' && !note.trim()) ? [] : [index + 1],
    );
    return [
      ...(replaced.length ? [noteOmission('retiredHolds', id, replaced)] : []),
      ...(others.length ? [noteOmission('earlierNotes', id, others)] : []),
    ];
  });
  const rootsWithoutNote = board.roots.flatMap(({ id, status }) => {
    const page = pages.get(id);
    if (page) return [];
    const reason =
      status !== 'resolved'
        ? status
        : page === null
          ? ('unreadable' as const)
          : ('no-notes' as const);
    return [{ taskId: id, reason }];
  });

  const target = 'kind' in saved ? saved.sourceTaskIds[1] : '';
  const named = [
    ...new Set(
      [
        saved.savedNextAction,
        ...standing.map((hold) => hold.text),
        ...taskHolds.flatMap((hold) => (hold.below ? [] : [hold.text])),
        ...saved.blockers,
        target,
        ...directives.map((d) => d.text),
      ]
        .join(' ')
        .match(/\bT\d+\b/g),
    ),
  ].filter((id) => !roots.includes(id));
  const open = new Map(
    db
      .prepare(
        `WITH ${boardCte(claimClockNow())} SELECT t.id, t.title, b.state, t.claimed_by_agent, t.notes_json
           FROM board b JOIN tasks_tasks t ON t.id = b.id
           WHERE t.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(named))
      .map((row) => [text(row, 'id'), row]),
  );
  const inFlight = named.flatMap((id) => {
    const row = open.get(id);
    if (!row) return [];
    const agent = textOrNull(row, 'claimed_by_agent');
    const note = noteIntent(textOrNull(row, 'notes_json'));
    return [
      {
        id,
        title: text(row, 'title'),
        state: oneOf(row, 'state', RESUME_STATE_ORDER, 'ready'),
        ...(agent && { agent }),
        ...(note?.text && {
          note: { at: note.at, text: note.text, read: `cleo show ${id} --recent-notes 1` },
        }),
      },
    ];
  });

  const withheld = board.roots.flatMap((row) => (row.withheld ? [row.id] : []));
  const tooLong =
    withheld.length > 0 && !handoff.success && handoff.error.message === handoffTooLarge;
  const outdated = read.changes?.outdated?.message;
  const reason = handoff.success
    ? undefined
    : [
        outdated && !handoff.error.message.includes(outdated) && outdated,
        prCheck.state === 'unavailable' &&
          'GitHub could not be read, so open PR heads are unchecked.',
        tooLong && `Notes too long to check: ${withheld.join(', ')}.`,
        // The specific cause already says why the read is incomplete.
        !(tooLong && handoff.error.message === 'Incomplete evidence.') && handoff.error.message,
        notice && incumbent.state === 'live' && handoff.error.fix?.startsWith('Lead after ')
          ? 'Ask the incumbent to reconcile the open PRs and save the checkpoint again.'
          : handoff.error.fix,
      ]
        .filter(Boolean)
        .join(' ');
  const head = 'head' in incumbent ? incumbent.head : undefined;
  const reconciled =
    recovery &&
    (recovery.continued ||
      recovery.closed.length ||
      recovery.kept.length ||
      recovery.released.length ||
      recovery.failed.length);
  const handoffRead = readNote(continuation, savedAt);
  const ambiguous = ambiguousDirection(
    saved,
    handoffNote,
    handoffRead,
    !!notice || !!read.anchors.continuation?.latestNote?.newerRootTaskIds?.length,
    (incumbent.state === 'live' && head) || undefined,
  );
  // Drift or a newer hold can refuse the checkpoint before the target check.
  const namedPr =
    !handoff.success && 'prNumber' in saved && leadActionNumber(saved.savedNextAction);
  const contextOnly =
    !handoff.success &&
    (handoff.error.details === 'context-only' || (namedPr && namedPr !== saved.prNumber));
  const context = contextOnly
    ? saved.savedNextAction
    : handoff.success && 'historicalContext' in handoff.data && handoff.data.historicalContext;
  const uncut: LeadViewSource = {
    ...goalRead(read.goal),
    ...(notice && { notice }),
    ...(board.duplicateSessions && {
      duplicateSessions: board.duplicateSessions,
      moreDuplicates: board.moreDuplicates,
    }),
    ...(ambiguous
      ? { ambiguousDirection: ambiguous }
      : {
          savedNextAction: handoff.success
            ? handoff.data.savedNextAction
            : contextOnly
              ? undefined
              : saved.savedNextAction,
        }),
    ...read.labels,
    ...(board.workNoteCheck && { workNoteCheck: board.workNoteCheck }),
    ...(board.newCheckpoint && { newCheckpoint: board.newCheckpoint }),
    ...(board.pendingQuestions && { pendingQuestions: board.pendingQuestions }),
    ...(read.reviewChildTasks && { reviewChildTasks: 'incomplete' as const }),
    ...(read.changes && { changedSinceSave: read.changes.changed }),
    ...(context && !ambiguous?.read && { historicalContext: { text: context, read: handoffRead } }),
    ...('nextQueue' in saved && { nextQueue: saved.nextQueue }),
    status:
      ambiguous || read.provisional
        ? 'unconfirmed'
        : handoff.success
          ? missingSessions || unresolvedHolds || unreadable
            ? 'partial'
            : 'checked'
          : superseded && handoff.error.details !== 'decision-replaced'
            ? 'superseded'
            : 'unconfirmed',
    ...(reason && { statusReason: reason }),
    ...(handoff.success &&
      (missingSessions || unreadable || read.provisional) && {
        statusReason: [
          read.provisional && 'No verified lead saved this handoff.',
          missingSessions && 'Session holds are incomplete. Run omitted[].read before acting.',
          unreadable?.text,
        ]
          .filter(Boolean)
          .join(' '),
      }),
    ...(taskHolds.length && { holdsTotal: taskHolds.length }),
    ...(outside && { outsideHolds: outside.text }),
    ...(unresolvedHolds && {
      holdsCheck: `${unresolvedHolds.total} STOP or HOLD: ${unresolvedHolds.check}`,
    }),
    ...((unresolvedHolds || outside) && {
      brief: {
        ...(outside && { outsideHolds: outside.brief }),
        ...(unresolvedHolds && {
          holdsCheck: `${unresolvedHolds.total} ${HOLD_CHECK_BRIEF}`,
          // A zero says little. The worker count is kept when runs add to it.
          ...(workers === 0 && !read.governed && { workers: undefined }),
        }),
      },
    }),
    holds: [
      ...ownerFirst<LeadHoldSource>([
        ...standing.filter((hold) => !hold.rule && !hold.foreign),
        ...taskHolds
          .slice(0, taskHolds.length - unlisted)
          .map(({ taskId, noteNumber, at, text, below, author }) => ({
            taskId,
            noteNumber,
            at,
            text,
            ...(author && { author }),
            ...(below && { below }),
          })),
        ...standing.filter((hold) => hold.foreign),
        ...fromSessions.holds,
      ]),
      ...standing.filter((hold) => hold.rule),
    ],
    blockers: saved.blockers,
    handoffRead,
    ...(live && { headsRead: headRead(projectRoot, live, 0) }),
    checkpoint: {
      taskId: continuation,
      savedAt: splitNote(handoffNote, isoOf).at,
      ...read.check,
      ...('kind' in saved
        ? { task: { id: target, status: saved.taskStatus } }
        : {
            pr: {
              number: saved.prNumber,
              head: saved.revisionSha,
              // Never say open beside a head that has moved.
              state:
                board.actionPrStatus === 'verified-open' &&
                live?.nodes.some(
                  (row) => row.number === saved.prNumber && row.headRefOid !== saved.revisionSha,
                )
                  ? ('moved' as const)
                  : board.actionPrStatus,
            },
          }),
    },
    directives,
    inFlight,
    ...(rootsWithoutNote.length > 0 && { rootsWithoutNote }),
    prs: {
      state: prCheck.state,
      targetCi: checkpointCi(saved, live),
      ...(prCheck.state === 'live' && { open: prCheck.open, savedQueue: prCheck.savedQueue }),
      ...(!('kind' in saved) && saved.savedPrQueue && { savedPrQueue: saved.savedPrQueue }),
      ...(live && {
        heads: live.nodes.map(({ number, headRefOid }) => ({ number, headRefOid })),
      }),
    },
    incumbent: {
      state: incumbent.state,
      ...(incumbent.state === 'unverified' && {
        reason: incumbent.reason,
        lastConfirmed: incumbent.lastConfirmed,
      }),
      ...(head && { agent: head.agent, host: head.host }),
    },
    transferAuthorized: false,
    ...(recovery &&
      reconciled && {
        recovery: {
          ...(recovery.continued && { continued: recovery.continued.sessionId }),
          adopted: recovery.continued?.adopted ?? [],
          closed: recovery.closed.length,
          kept: recovery.kept.length,
          released: recovery.released.map((claim) => claim.taskId),
          failed: recovery.failed.length,
        },
      }),
    workers: { recorded: workers, read: 'cleo session board --workers' },
    harnessJobs: jobs,
    omitted: [
      ...unshown,
      ...(unlisted ? [{ section: 'holds' as const, count: unlisted, read: HOLD_CHECK_BRIEF }] : []),
      ...fromSessions.omitted,
    ],
    cursor: ambiguous ? null : read.board.recheckCursor,
    more: {
      // The flags the cursor was bound to.
      lead: `cleo session board --lead${prs ? ' --prs' : ''} --no-mbx`,
      // `cleo resume` recovers sessions and claims, so a read-only view never names it.
      board: notice ? 'cleo session board' : 'cleo resume --board',
    },
  };
  // Mark each saved PR against GitHub in spare bytes, never in place of a hold (T15916).
  const markPrs = (view: ResumeLeadView): ResumeLeadView => {
    const { pr } = view.checkpoint;
    if (live === undefined || 'kind' in saved || !pr) return view;
    const rows = savedPrRevisions(
      saved,
      live,
      declaredQueueHeads(pages.get(saved.sourceTaskIds[1])?.note),
    );
    const { revision = 'unknown', newSha: currentHead } = rows[0] ?? {};
    const [five = '', one = '', none = ''] = movedPrs(rows);
    const { budget, ...body } = view;
    const checkpoint = {
      ...view.checkpoint,
      pr: { ...pr, revision, ...(currentHead && { currentHead }) },
    };
    // Previews of ordinary notes are optional. They make way for which PR moved, and where to.
    const previews = body.directives.length;
    const brief: typeof body = previews
      ? {
          ...body,
          directives: [],
          omitted: [
            ...(body.omitted ?? []).filter((item) => item.section !== 'directives'),
            {
              section: 'directives' as const,
              count:
                previews +
                (body.omitted?.find((item) => item.section === 'directives')?.count ?? 0),
              read: body.more.lead ?? 'cleo session board --lead',
            },
          ],
        }
      : body;
    const said = (moved: string, base: typeof body = body) => ({
      ...base,
      checkpoint,
      statusReason: [
        moved,
        handoff.success && prCheck.state === 'live' && prCheck.unrelatedHeads
          ? 'Saved action unaffected.'
          : 'Recheck with cleo session board --lead --prs before acting.',
        body.statusReason,
      ]
        .filter(Boolean)
        .join(' '),
    });
    const marked = fitLeadAddition(
      body,
      8192 - 48,
      ...(five ? [said(five), said(five, brief), said(one, brief), said(none)] : []),
      { ...body, checkpoint },
    );
    const bytes = Buffer.byteLength(JSON.stringify(marked));
    const limitBytes = bytes + 48 > budget.limitBytes ? 8192 : budget.limitBytes;
    return { ...marked, budget: { bytes, limitBytes } };
  };
  const explain = (initial: ResumeLeadView): ResumeLeadView => {
    let view = markPrs(initial);
    if (!live || prCheck.state !== 'live') return view;
    // Never evict a hold, action, job or cursor for a diagnostic.
    const fit = (body: Omit<ResumeLeadView, 'budget'>) => {
      const expanded = {
        ...body,
        budget: { ...view.budget, bytes: Buffer.byteLength(JSON.stringify(body)) },
      };
      return Buffer.byteLength(JSON.stringify(expanded)) <= view.budget.limitBytes
        ? expanded
        : undefined;
    };
    const target = uncut.prs.targetCi;
    if (target && !view.prs.targetCi && view.omitted?.some((row) => row.section === 'holds')) {
      // The omission warning already says how to read the holds. Retire advice stays on the board.
      const { budget: _, ...body } = view;
      const { read: _lookup, ...targetCi } = target;
      const statusReason = body.statusReason?.replace(
        `Held by a STOP or HOLD note. ${resolveLeadHolds}`,
        'Held.',
      );
      view = fit({ ...body, statusReason, prs: { ...body.prs, targetCi } }) ?? view;
    }
    if (!handoff.success && read.headChanges && !superseded) {
      const { budget: _, ...body } = view;
      view = fit({ ...body, prs: { ...body.prs, headChanges: read.headChanges } }) ?? view;
    }
    if (!handoff.success && view.statusReason && !view.clipped) {
      const hint = leadPrMismatch(saved, live.nodes);
      if (hint) {
        const { budget: _, ...body } = view;
        body.statusReason += ' ' + hint;
        view = fit(body) ?? view;
      }
    }
    if (!live.ci) return view;
    const { budget: _, ...body } = view;
    const omitted = body.omitted?.map(compactNoteRead);
    const rest = omitted?.filter((row) => row.section !== 'prHeads');
    // Shortening the guidance before fitting can select a different STOP at the boundary.
    const statusReason =
      !handoff.success && 'prNumber' in saved && handoff.error.fix === targetFix(saved.prNumber)
        ? body.statusReason?.replace(handoff.error.fix, targetFix(saved.prNumber, true))
        : body.statusReason;
    // Keep all revisions before spending the remaining space on merge-policy detail.
    let fallback: ResumeLeadView | undefined;
    for (const ci of [...checkSummaries(live.ci), { omitted: true as const }]) {
      const prs = { ...body.prs, ci };
      if (rest && rest.length !== omitted?.length) {
        const complete = fit({
          ...body,
          statusReason,
          prs: { ...prs, heads: live.nodes },
          omitted: rest.length ? rest : undefined,
        });
        if (complete) return complete;
      }
      fallback ??= fit({ ...body, prs }) ?? (omitted && fit({ ...body, prs, omitted }));
      if (fallback && rest?.length === omitted?.length) break;
    }
    return fallback ?? view;
  };
  const finish = async (settleCount?: true): Promise<ResumeLeadView> => {
    const { source, floor, unknownHolders } = await fitHeldWork(
      await readHeld(),
      uncut,
      liveLeadName(incumbent, !!notice),
      read.wait,
      fitLeadView,
      settleCount,
    );
    // The no-wait view decides which holds, directives, and tasks are shown.
    // Recount the exact UTF-8 bytes including any cursor change. Do not spend
    // the job count exception (above 8 KiB) on optional metadata.
    const { budget, ...view } = floor;
    const plain = read.wait.state === 'unknown' && !('reason' in read.wait);
    const fallback = plain ? view : { ...view, cursor: null };
    const withWait = {
      ...view,
      checkpoint: {
        ...view.checkpoint,
        ownerWait: plain ? { state: 'unknown' as const } : read.wait,
      },
    };
    const lookup = plain
      ? withWait
      : {
          ...fallback,
          checkpoint: { ...view.checkpoint, ownerWait: unknownWait },
        };
    const fitted = fitLeadAddition(
      fallback,
      Math.max(Math.min(8192, budget.limitBytes) - 48, budget.bytes),
      withWait,
      { ...fallback, checkpoint: withWait.checkpoint },
      lookup,
      // Withhold the lookup hint before touching any source timestamp or note range.
      { ...fallback, checkpoint: { ...view.checkpoint, ownerWait: { state: 'unknown' as const } } },
    );
    // A compact queue can already have spent the last few bytes on PR
    // heads. Let the normal fitter page heads, with the exact count and
    // lookup, only if the action and the original instructions stay intact.
    if (plain && fitted === fallback) {
      const alternate = fitLeadView({ ...source, checkpoint: withWait.checkpoint });
      if (
        alternate.budget.limitBytes <= budget.limitBytes &&
        alternate.status === view.status &&
        alternate.cursor === view.cursor &&
        alternate.savedNextAction === view.savedNextAction &&
        view.holds.every(
          (row, i) => alternate.holds[i]?.text === row.text && alternate.holds[i]?.at === row.at,
        ) &&
        view.blockers.every((row, i) => alternate.blockers[i] === row) &&
        view.directives.every((row, i) => alternate.directives[i]?.text === row.text)
      )
        return countUnknownHolders(explain(alternate), unknownHolders, !read.governed);
    }
    const bytes = Buffer.byteLength(JSON.stringify(fitted));
    return countUnknownHolders(
      explain({
        ...fitted,
        budget: { bytes, limitBytes: budget.limitBytes },
      }),
      unknownHolders,
      !read.governed,
    );
  };
  // The count of unknown holders is never dropped. When it finds no room at the end, fit the
  // view again with it, before the optional text spends those bytes (T16165).
  const view = await finish();
  return view.unknownHolders && view.budget.bytes + 48 > 8192 ? finish(true) : view;
}

/** Name what was retired in spare bytes: each hold, else its count. `omitted` counts them anyway. */
function withRetiredHolds(view: ResumeLeadView, since?: ResumeRetiredHolds): ResumeLeadView {
  if (!since) return view;
  const { budget, ...body } = view;
  const fitted = fitLeadAddition(
    body,
    8192 - 48,
    ...[since.notes, since.notes.slice(0, 1), []].map((notes) => ({
      ...body,
      retiredHolds: { ...since, notes },
    })),
  );
  const bytes = Buffer.byteLength(JSON.stringify(fitted));
  const limitBytes = bytes + 48 > budget.limitBytes ? 8192 : budget.limitBytes;
  return { ...fitted, budget: { bytes, limitBytes } };
}

/** The facts that are at least counted, each with the command that lists it (T16207). */
function countedFacts({
  root,
  live,
  unmet,
  moved,
  decisions,
}: Pick<Awaited<ReturnType<typeof readLeadBoard>>, 'live' | 'unmet' | 'moved' | 'decisions'> & {
  root: string;
}): Pick<ResumeLeadView, 'unmetVerdicts' | 'movedHeads' | 'decisions'> {
  const verdicts = 'cleo review check <pr> --task <task> --ac <ac>';
  return {
    ...(unmet?.length !== 0 && {
      unmetVerdicts: { count: unmet?.length ?? null, items: [], read: verdicts },
    }),
    ...(moved.length &&
      live && {
        movedHeads: {
          count: moved.length,
          items: [],
          read: headRead(root, live, 0),
          shows: 'live heads only',
        },
      }),
    ...(decisions && { decisions: { count: decisions.count, items: [], read: decisions.read } }),
  };
}

/** The view, then with ever fewer rows that rank below a count. No hold, action or root note goes. */
function leanerViews(
  view: Omit<ResumeLeadView, 'budget'>,
  headsPage = 'cleo session board --lead --prs --no-mbx',
): Omit<ResumeLeadView, 'budget'>[] {
  const { cloud: _, ...local } = view;
  const inFlight = view.inFlight.map(({ note: _note, ...row }) => row);
  const untitled = inFlight.map(({ title: _title, ...row }) => row);
  const pages = [view, local, { ...local, inFlight }, { ...local, inFlight: untitled }];
  const leave = (
    page: (typeof pages)[number],
    section: ResumeLeadOmission['section'],
    rows: number,
    read: string,
  ) => {
    const before = page.omitted?.find((row) => row.section === section);
    const rest = page.omitted?.filter((row) => row !== before) ?? [];
    const count = before ? before.count && before.count + rows : rows;
    pages.push({
      ...page,
      omitted: [...rest, { section, count, read: before?.read ?? read }],
    });
  };
  const last = () => pages.at(-1) ?? view;
  const { harnessJobs, ...jobless } = last();
  if (harnessJobs) leave(jobless, 'jobs', harnessJobs.items.length, harnessJobs.cli);
  const { heads, ...prs } = last().prs;
  // A view that hides a head cannot be rechecked by its cursor.
  if (heads?.length) leave({ ...last(), prs, cursor: null }, 'prHeads', heads.length, headsPage);
  if (untitled.length)
    leave({ ...last(), inFlight: [] }, 'tasks', untitled.length, `${view.more.board} --limit 500`);
  return pages;
}

function finishLeadView(
  view: ResumeLeadView,
  { cloud, pages, goal }: Awaited<ReturnType<typeof readLeadWithWait>>,
): ResumeLeadView {
  const { budget, ...body } = view;
  const limit = budget.limitBytes - 48 - (cloud.ageReserve ?? 0);
  let fitted: typeof body = fitLeadAddition(body, limit, { ...body, cloud: cloud.text });

  // Finish only the latest pinned warning, after workers, PR heads and sync have taken their space.
  for (const item of body.omitted ?? []) {
    if (item.section !== 'holds' || item.count !== 1 || !item.warning?.endsWith('…')) continue;
    for (const [id, page] of pages) {
      if (!page || page.blankTail) continue;
      const selector = readNote(id, page.beforeNote);
      if (
        item.read !== selector &&
        item.read !== selector.replace(/ --field \/data\/task\/notePage$/, '')
      )
        continue;
      const [line] = (holdExcerpts(splitNote(page.note, () => null).text)[0] ?? '').split('\n');
      if (!line || line.length > limit || !line.startsWith(item.warning.slice(0, -1))) break;
      const omitted = fitted.omitted?.map((row) =>
        row === item ? { ...row, warning: line } : row,
      );
      fitted = fitLeadAddition(fitted, Math.min(limit, 8192 - 48), { ...fitted, omitted });
      break;
    }
  }
  fitted = fitLeadAddition(fitted, limit, { ...fitted, goal });
  return { ...fitted, budget: { ...budget, bytes: Buffer.byteLength(JSON.stringify(fitted)) } };
}

/**
 * Add what T16207 names to a finished view. Only spare bytes and folded lower rows pay for it:
 * the action, status, holds, blockers and notes stay as they are, whatever the size.
 */
async function addLeadFacts(
  root: string,
  view: ResumeLeadView,
  {
    live,
    cloud,
    unmet,
    moved,
    decisions,
    projectLesson,
    jobs,
    registeredJobs,
  }: Awaited<ReturnType<typeof readLeadWithWait>>,
  { unknownHolders: held }: HeldWork,
  liveLead: string | undefined,
): Promise<ResumeLeadView> {
  const { budget, ...settled } = view;
  let fitted: typeof settled = settled;
  // Verdicts, heads and decisions each have their count. Their rows take spare bytes in this
  // order, so decisions are the first to give way (T16207).
  const spare = 8192 - 48 - (cloud.ageReserve ?? 0);
  // A count the fit had no room for is paid by the rows that rank below it, never by a hold.
  const headsPage = live ? headRead(root, live, 0) : undefined;
  if (held?.lapsedTasks) {
    const { previewHeldWork, rankHolders, leadDecidesLine } = await import('./orphan-recovery.js');
    const { count, lapsedTasks } = held;
    const shown = fitted.unknownHolders;
    const unknownHolders = {
      ...held,
      ...(liveLead && { leadDecides: leadDecidesLine(liveLead) }),
      holders: rankHolders(held.holders, new Set(fitted.inFlight.map(({ id }) => id))),
    };
    const counted = { holders: [], read: 'cleo briefing', ...shown, count, lapsedTasks };
    fitted = fitLeadAddition(
      fitted,
      spare,
      ...[3, 1]
        .filter((rows) => rows >= (shown?.holders.length ?? 0))
        .map((rows) => ({ ...settled, ...previewHeldWork({ unknownHolders }, rows) })),
      ...leanerViews(fitted, headsPage).map((page) => ({ ...page, unknownHolders: counted })),
    );
  }
  const facts = countedFacts({ root, live, unmet, moved, decisions });
  for (const key of ['unmetVerdicts', 'movedHeads', 'decisions'] as const) {
    if (!facts[key]) continue;
    const pages = leanerViews(fitted, headsPage);
    const last = pages.at(-1) ?? fitted;
    const { count, read } = facts[key];
    fitted = fitLeadAddition(
      fitted,
      spare,
      ...pages.map((page) => ({ ...page, [key]: facts[key] })),
      ...(key === 'decisions' && read
        ? [{ ...last, omitted: [...(last.omitted ?? []), { section: key, count, read }] }]
        : []),
    );
  }
  // Folded rows can leave the room that the owner wait had been missing.
  if (fitted !== settled && !fitted.checkpoint.ownerWait)
    fitted = fitLeadAddition(fitted, spare, {
      ...fitted,
      checkpoint: { ...fitted.checkpoint, ownerWait: { state: 'unknown' as const } },
    });
  const { unmetVerdicts, movedHeads } = fitted;
  // No command lists the saved heads of every source, so a PR without a row keeps its own here.
  const someMoved = (shown: number) => ({
    ...movedHeads,
    count: moved.length,
    items: moved.slice(0, shown),
    shows: 'live heads; saved ones are in rest',
    rest: Object.fromEntries(
      moved.slice(shown).map(({ number, recorded }) => [number, recorded.slice(0, 7)]),
    ),
  });
  if (movedHeads)
    fitted = fitLeadAddition(
      fitted,
      spare,
      ...leanerViews(fitted, headsPage).map((page) => ({ ...page, movedHeads: someMoved(0) })),
    );
  const fewerVerdicts: NonNullable<ResumeLeadView['unmetVerdicts']>[] = [];
  if (unmetVerdicts && unmet) {
    const items = unmet.map((row) => ({
      ...row,
      read: `cleo review check ${row.pr} --task ${row.task} --ac ${row.acs.join()}`,
    }));
    // A PR without a row keeps what the read needs. Without --ac it leaves out what the PR does not claim.
    const some = (shown: number) => {
      const rest: Record<string, number[]> = {};
      for (const { task, acs, pr } of unmet.slice(shown)) {
        const key = `${task} ${acs.join()}`;
        rest[key] = [...(rest[key] ?? []), pr];
      }
      return { ...unmetVerdicts, items: items.slice(0, shown), rest };
    };
    fitted = fitLeadAddition(
      fitted,
      spare,
      { ...fitted, unmetVerdicts: { count: items.length, items } },
      ...items.slice(1).map((_, i) => ({
        ...fitted,
        unmetVerdicts: some(items.length - 1 - i),
      })),
      ...leanerViews(fitted, headsPage).map((page) => ({ ...page, unmetVerdicts: some(0) })),
    );
    if (projectLesson && fitted.unmetVerdicts) {
      const shown = fitted.unmetVerdicts.items.length;
      for (let i = 1; i <= Math.min(2, shown); i++) fewerVerdicts.push(some(shown - i));
    }
  }
  if (movedHeads)
    fitted = fitLeadAddition(
      fitted,
      spare,
      { ...fitted, movedHeads: { count: moved.length, items: moved } },
      ...moved.slice(1).map((_, i) => ({
        ...fitted,
        movedHeads: someMoved(moved.length - 1 - i),
      })),
    );
  const { counts, cli } = registeredJobs ?? {};
  // Jobs without a target have no row, so their states are at least counted (T16207).
  if (counts && cli && Object.values(counts).reduce((a, b) => a + b) > (jobs?.items.length ?? 0))
    fitted = fitLeadAddition(fitted, spare, { ...fitted, registeredJobs: { counts, cli } });
  if (decisions?.newest.length) {
    const { firstLine } = await import('./resume-lead-view.js');
    const items = decisions.newest.map(({ id, text }) => {
      const kept = firstLine(text, 240);
      return { id, text: kept, ...(kept !== text && { read: `cleo memory decision-get ${id}` }) };
    });
    const { count, read } = decisions;
    fitted = fitLeadAddition(
      fitted,
      spare,
      ...items.map((_, i) => {
        const shown = items.slice(0, items.length - i);
        const rest = decisions.cited || shown.length !== count;
        return { ...fitted, decisions: { count, items: shown, ...(rest && { read }) } };
      }),
      { ...fitted, decisions: { count, items: [], read } },
    );
  }
  // Plans never cost a goal, hold, action, PR head or decision, so they come after those. One
  // line may fold the sync line, task notes and titles (T16615).
  const plans = await projectPlans(root);
  if (plans) {
    // The goal and the next step of the first plan outweigh the lines of the others (T16683).
    const { current, ...leanPlans } = plans;
    const some = (shown: number) => ({ ...leanPlans, lines: plans.lines.slice(0, shown) });
    const folded = leanerViews(fitted, headsPage).slice(0, 4);
    fitted = fitLeadAddition(
      fitted,
      spare,
      ...(current
        ? plans.lines.map((_, i) => ({
            ...fitted,
            plans: { ...some(plans.lines.length - i), current },
          }))
        : []),
      ...plans.lines.map((_, i) => ({ ...fitted, plans: some(plans.lines.length - i) })),
      ...[1, 0].flatMap((shown) => folded.map((page) => ({ ...page, plans: some(shown) }))),
    );
  }
  if (projectLesson !== undefined) {
    // Fold at most two verdicts into their exact grouped reads. Keep every PR and criterion.
    const pages = [fitted, ...fewerVerdicts.map((row) => ({ ...fitted, unmetVerdicts: row }))];
    const reference = projectLesson && { ...projectLesson, rule: null };
    fitted = fitLeadAddition(
      fitted,
      spare,
      ...pages.flatMap((page) => [
        { ...page, projectLesson },
        { ...page, projectLesson: reference },
      ]),
    );
  }
  const bytes = Buffer.byteLength(JSON.stringify(fitted));
  const grown = bytes > budget.bytes && bytes + 48 > budget.limitBytes;
  return { ...fitted, budget: { bytes, limitBytes: grown ? 8192 : budget.limitBytes } };
}

/**
 * The lead's typed handoff, first and within a few KB (T15646). An ended session
 * adds only a STOP or HOLD it left, so none can displace the handoff.
 *
 * @param projectRoot - Project root.
 * @param options - `prs` and `mbx` default to true. `reconcile` runs the same bounded
 *   recovery as the full board first; only `cleo resume` sets it, and it is skipped
 *   while another live session holds the lead seat.
 * @returns The view, or null when the board applies instead.
 */
export async function computeLeadContinuity(
  projectRoot: string,
  options: Pick<ResumeBoardOptions, 'prs' | 'mbx' | 'reconcile' | 'reconcileOptions'> = {},
): Promise<ResumeLeadView | null> {
  return failOnLeaseRefusal(() => readLeadContinuity(projectRoot, options));
}

/** Read the lead view for {@link computeLeadContinuity}. */
async function readLeadContinuity(
  projectRoot: string,
  options: Pick<ResumeBoardOptions, 'prs' | 'mbx' | 'reconcile' | 'reconcileOptions'>,
): Promise<ResumeLeadView | null> {
  const { prs = true, mbx = true } = options;
  await getTaskAccessor(projectRoot);
  // Look before recovering or calling GitHub: without a handoff the full board does both itself.
  const found = new Map<string, LeadPage | null>();
  const db = nativeDb(projectRoot);
  const { continuation } = await readProjectAnchors(projectRoot, db, claimClockNow(), found);
  const id = continuation?.reference.kind === 'task' ? continuation.reference.id : null;
  if (!id) return null;
  const { newestLeadHandoff, observeLeadSeat } = await import('./resume-lead.js');
  if (!newestLeadHandoff(id, storedNotes(db, [id]).get(id) ?? [])) return null;
  // Who holds the lead is separate from whether the saved action still matches: an
  // unreachable mailbox must not mark a matching handoff as unconfirmed.
  const seat = mbx
    ? await observeLeadSeat(
        projectRoot,
        readDeclaredProjectIdentity(projectRoot)?.projectId ?? null,
      )
    : {
        incumbent: { check: 'AgentMBX' as const, state: 'skipped' as const },
        held: false,
        waitSeat: null,
        claimable: undefined,
      };
  // A live incumbent elsewhere or a lost lead mailbox makes this read-only. The seat selects
  // the view, never whether there is one: that lead decides who adopts crashed work.
  const { incumbent } = seat;
  const notice =
    'head' in incumbent && incumbent.state === 'live' && !seat.held
      ? `incumbent live: ${incumbent.head?.agent}@${incumbent.head?.host}, read-only, do not take over`
      : unboundLeadNotice(incumbent);
  let recovery: ResumeRecovery | undefined;
  if (options.reconcile && !notice) {
    const { reconcileOnResume } = await import('./orphan-recovery.js');
    const { withDeadline } = await import('../git/bounded-git.js');
    const deadline = options.reconcileOptions?.deadline ?? Date.now() + 2000;
    // Recovery is best effort. A failure must never hide the handoff.
    const result = await withDeadline(
      reconcileOnResume(projectRoot, { ...options.reconcileOptions, deadline }),
      deadline,
    ).catch(() => undefined);
    if (typeof result !== 'symbol') recovery = result;
  }
  const read = await readLeadWithWait(projectRoot, false, prs, false, false, seat.waitSeat);
  const { readHeldWork } = await import('./orphan-recovery.js');
  let held: Promise<HeldWork> | undefined;
  const readHeld = () => (held ??= readHeldWork(projectRoot));
  const bare = await leadResumeView(
    projectRoot,
    read,
    prs,
    incumbent,
    readHeld,
    freeSeatNotice(incumbent, seat.claimable, read.seatBarred) ?? notice,
    recovery,
  );
  if (!bare) return bare;
  const view = expandLeadView(withRetiredHolds(bare, read.taskHolds?.since), read);
  const lead = liveLeadName(incumbent, !!notice);
  return addLeadFacts(projectRoot, view, read, await readHeld(), lead);
}

/** Add worker counts and child tasks, then finish the view. */
function expandLeadView(
  view: ResumeLeadView,
  read: Awaited<ReturnType<typeof readLeadWithWait>>,
): ResumeLeadView {
  if (!read.governed && !read.reviewChildTasks) return finishLeadView(view, read);
  // Only spend spare bytes on worker counts and child IDs after fitting the original evidence.
  const { budget, ...base } = view;
  let expanded = {
    ...base,
    ...(read.governed && view.workers && { workers: { ...view.workers, governed: read.governed } }),
    ...(read.reviewChildTasks && { reviewChildTasks: read.reviewChildTasks }),
  };
  let bytes = Buffer.byteLength(JSON.stringify(expanded));
  if (bytes + 48 > 8192 && read.reviewChildTasks && base.omitted) {
    // Keep each exact note selector. Its optional field projection costs 28 bytes per read.
    expanded = {
      ...expanded,
      omitted: base.omitted.map((item) => ({
        ...item,
        read: item.read.replace(/ --field \/data\/task\/notePage$/, ''),
      })),
    };
    bytes = Buffer.byteLength(JSON.stringify(expanded));
  }
  if (bytes + 48 > 8192 && read.reviewChildTasks) {
    expanded = { ...expanded, reviewChildTasks: 'incomplete', cursor: null };
    bytes = Buffer.byteLength(JSON.stringify(expanded));
    if (bytes + 48 > 8192) {
      // The unbound recheck link costs more than the gap. Keep the full board read.
      const gap = {
        ...base,
        reviewChildTasks: 'incomplete' as const,
        cursor: null,
        more: { board: base.more.board },
      };
      return { ...gap, budget: { ...budget, bytes: Buffer.byteLength(JSON.stringify(gap)) } };
    }
  }
  if (bytes + 48 > 8192)
    return {
      ...view,
      cursor: null,
      budget: { ...budget, bytes: Buffer.byteLength(JSON.stringify({ ...base, cursor: null })) },
    };
  return finishLeadView(
    {
      ...expanded,
      budget: { bytes, limitBytes: bytes + 48 > budget.limitBytes ? 8192 : budget.limitBytes },
    },
    read,
  );
}

/**
 * Name the command that installs the Claude question hooks when a missing one
 * may be why the wait is unknown (T15705). The state itself stays unknown.
 */
async function withQuestionHookFix<T extends { state: string }>(
  projectRoot: string,
  wait: T,
): Promise<T & { hooks?: string; fix?: string }> {
  if (wait.state !== 'unknown') return wait;
  try {
    const { inspectHeavyCommandHooks, isHeavyHookProblem } = await import(
      '../resources/heavy-command-hook-delivery.js'
    );
    const { inspections } = await inspectHeavyCommandHooks(projectRoot, {
      providers: ['claude-code'],
      gitChecks: false,
    });
    const problem = inspections.find(isHeavyHookProblem);
    return problem?.remedy
      ? { ...wait, hooks: problem.state, fix: problem.remedy.replace(/^run: /, '') }
      : wait;
  } catch {
    return wait; // The adapters module did not load; doctor reports that.
  }
}

/**
 * Read the machine snapshot or, when absent, the project's historical lead note.
 *
 * @remarks
 * A note never represents a seat, previous holder or fresh external observation.
 *
 * @param projectRoot - Root of the restored or current project.
 * @param previous - Read only the previous seat holder's snapshot.
 * @returns A snapshot, a labelled note with its source read, or a diagnostic and recovery command.
 * @example
 * ```ts
 * const checkpoint = await readLeadCheckpointRecovery(projectRoot, false);
 * ```
 */
export async function readLeadCheckpointRecovery(projectRoot: string, previous = false) {
  const checkpoints = await import('./lead-checkpoint.js');
  const snapshot = await checkpoints.readLeadCrashCheckpoint(projectRoot, Date.now(), previous);
  // The snapshot is a copy. The holds that stand now are read now.
  const holds = snapshot && {
    ...(await (await import('../store/lead-directives.js')).standingHoldCounts(projectRoot)),
  };
  if (snapshot && previous) return { ...snapshot, ...holds };
  // Refresh the work lists, never the recorded author, intent, or clock.
  const current = async () => {
    const work = await checkpoints.readDerivedLeadWork(projectRoot, snapshot);
    return {
      ...snapshot,
      ...(snapshot && { ownerWait: await withQuestionHookFix(projectRoot, snapshot.ownerWait) }),
      ...work,
      ...holds,
      // `at` dates the saved action. These lists are newer.
      listsReadAt: new Date().toISOString(),
      expansion: { ...snapshot?.expansion, ...work.expansion },
    };
  };
  // An automatic seed cannot displace a .19 continuation saved on the task.
  if (snapshot?.intent)
    return { ...(await current()), ...(await laterSave(projectRoot, snapshot)) };

  // The accessor also returns null for malformed JSON. Distinguish it from a missing row.
  const key = previous ? checkpoints.LEAD_CHECKPOINT_PREVIOUS_KEY : checkpoints.LEAD_CHECKPOINT_KEY;
  const present = nativeDb(projectRoot)
    .prepare('SELECT 1 FROM tasks_schema_meta WHERE key = ?')
    .get(key);
  // Only a current read may report the live seat. Use the observation without a link back here.
  const read = previous ? undefined : await readLeadWithWait(projectRoot, true, false, false);
  const live = read && {
    checkpoint: null,
    ownerWait: await withQuestionHookFix(projectRoot, read.observedWait),
  };
  // Prefer a specific recovery read. Only replace the generic board hint.
  const hookFix =
    live?.ownerWait.hooks === 'missing' || live?.ownerWait.hooks === 'outdated'
      ? live.ownerWait.fix
      : undefined;
  const unavailable = (reason: string, fix = hookFix ?? 'cleo session board --lead') => ({
    source: 'unavailable' as const,
    ...live,
    reason,
    fix,
    transferAuthorized: false as const,
  });
  if (!read)
    return unavailable(
      present
        ? 'The previous crash checkpoint is invalid or unsupported.'
        : 'No previous lead crash checkpoint was recorded.',
      'cleo session board --lead --crash-checkpoint',
    );
  const reason = snapshot
    ? 'The automatic checkpoint contains no saved action.'
    : present
      ? 'The crash checkpoint is invalid or unsupported.'
      : 'No crash checkpoint recorded. Version 2026.12.19 predates crash snapshots (T15649).';
  const derived = async (why: string, fix?: string) => ({
    ...(!snapshot && unavailable(why, fix)),
    ...(await current()),
    source: 'derived' as const,
    status: 'unconfirmed' as const,
    transferAuthorized: false as const,
    freshness: 'unknown' as const,
  });

  const { continuation } = read.board;
  if (!continuation)
    return derived(reason + ' ' + (read.anchors.reason ?? 'No task continuation is declared.'));
  const page = read.pages.get(continuation);
  const note = page?.checkpoint ?? page?.note;
  const { isHandoffValue, noteValue } = await import('./handoff-note.js');
  const value = note && noteValue(note);
  if (!isHandoffValue(value))
    return derived(reason, page ? readNote(continuation, page.beforeNote) : undefined);
  const { readHeldWork } = await import('./orphan-recovery.js');
  const view = await leadResumeView(projectRoot, read, false, read.board.incumbent, () =>
    readHeldWork(projectRoot),
  );
  if (!view || !page || !note)
    return unavailable(
      reason + ` No current lead checkpoint could be read from ${continuation}.`,
      page
        ? `cleo show ${continuation} --recent-notes 20 --field /data/task/notePage`
        : 'cleo session board --lead',
    );

  const { notesRead } = await import('./resume-lead-view.js');
  const { readLeadCheckpointHeads } = await import('./resume-lead.js');
  const number = page.checkpointBeforeNote ?? page.beforeNote;
  const fix = notesRead(continuation, [number]);
  const openPrHeads = await readLeadCheckpointHeads(
    projectRoot,
    continuation,
    note,
    openLeadSources(read.anchors, read.pages),
  );
  const fallback = {
    source: 'continuation-note' as const,
    ...live,
    reason: reason + ` Showing historical lead checkpoint from ${continuation} note ${number}.`,
    taskId: continuation,
    at: view.checkpoint.savedAt,
    transferAuthorized: false as const,
    status: view.status,
    statusReason: view.statusReason,
    ...read.labels,
    intent: {
      ...(view.savedNextAction && { savedNextAction: view.savedNextAction }),
      blockers: view.blockers,
    },
    ...(view.historicalContext && { historicalContext: view.historicalContext }),
    holds: view.holds,
    ...(view.holdsTotal && { holdsTotal: view.holdsTotal }),
    ...(view.outsideHolds && { outsideHolds: view.outsideHolds }),
    openPrHeads,
    expansion: { ...snapshot?.expansion, note: fix, holds: 'cleo session board --lead' },
    ...(view.clipped && { clipped: view.clipped }),
    ...(view.omitted?.length && { omitted: view.omitted }),
  };
  // The install command yields to the saved intent when both do not fit.
  for (const item of [fallback, { ...fallback, ownerWait: read.observedWait }])
    if (Buffer.byteLength(JSON.stringify(item)) <= checkpoints.LEAD_CHECKPOINT_MAX_BYTES)
      return item;
  return unavailable(reason + ' The historical checkpoint exceeds the read budget.', fix);
}

/** Bind only the named queue and blockers. Repository-wide snapshots supply revisions, never membership. */
async function readCheckpointBindings(
  projectRoot: string,
  nowMs: number,
  found: AnchorEvidence,
  waitSeat?: WaitSeat | null,
) {
  const stored = await (await getTaskAccessor(projectRoot)).getMetaValue<unknown>(
    'lead_checkpoint',
  );
  const checkpoint =
    stored === null
      ? null
      : await (await import('./lead-checkpoint.js')).readLeadCrashCheckpoint(
          projectRoot,
          nowMs,
          false,
          waitSeat ?? null,
        );
  const note = checkpoint?.intent?.note;
  const saved =
    found.handoff ??
    (note
      ? (await import('./handoff-note.js')).parseLeadCheckpointNote(note)?.leadHandoff
      : undefined);
  const heads = new Map<number, string | null>();
  let relevant: Set<number> | undefined;
  let waiting = false;
  if (saved && 'prNumber' in saved) {
    for (const [number, head] of saved.savedPrQueue?.entries ?? []) heads.set(number, head);
    heads.set(saved.prNumber, saved.revisionSha);
    const { actionReferences, isLeadWait } = await import('./resume-lead.js');
    waiting = isLeadWait(saved.savedNextAction);
    if (saved.savedPrQueue?.source === 'listing') {
      relevant = new Set([saved.prNumber]);
      for (const text of [
        saved.savedNextAction,
        ...saved.blockers,
        ...(saved.nextQueue ?? []).map((row) => row.text),
      ]) {
        const refs = actionReferences(text);
        if (!refs || /\b(?:entire queue|whole queue|stack|PRs|pull requests)\b/i.test(text)) {
          relevant = undefined;
          break;
        }
        for (const id of refs) relevant.add(id);
      }
    }
  }
  const blockers = saved?.blockers ?? checkpoint?.intent?.blockers;
  const blockerOnly = new Set<number>();
  if (blockers?.length) {
    const { actionReferences } = await import('./resume-lead.js');
    for (const blocker of blockers) {
      for (const id of actionReferences(blocker) ?? []) {
        if (id > 2147483647 || heads.has(id)) continue;
        blockerOnly.add(id);
        const head =
          checkpoint?.openPrHeads.find((pr) => pr.number === id)?.headRefOid ??
          checkpoint?.prs.find((pr) => pr.number === id && pr.state === 'OPEN')?.headSha;
        heads.set(id, head ?? null);
      }
    }
  }
  // A PR that only a blocker names has no saved head. Its last receipt before the save has one.
  const unsaved = [...heads].flatMap(([number, head]) => (head ? [] : [number]));
  const until = Date.parse(found.savedAt ?? checkpoint?.at ?? '');
  if (unsaved.length && Number.isFinite(until)) {
    const { prLinkHistory, tasksLinkedToPrs } = await import('../tasks/pr-link.js');
    const tasks = tasksLinkedToPrs(nativeDb(projectRoot), unsaved);
    const receipts = tasks.length ? [...(await prLinkHistory(projectRoot, tasks))] : [];
    receipts.sort((x, y) => x.recordedAt.localeCompare(y.recordedAt));
    // The save has whole seconds.
    for (const { prNumber, headSha, recordedAt } of receipts)
      if (headSha && unsaved.includes(prNumber) && Date.parse(recordedAt) < until + 1000)
        heads.set(prNumber, headSha);
  }
  // A derived age still has to carry an outstanding owner question on the lead board.
  const ownerWait =
    !checkpoint && !found.handoff && waitSeat !== undefined
      ? await (await import('./owner-wait.js')).readCurrentOwnerWait(projectRoot, waitSeat)
      : undefined;
  return { checkpoint, heads, found, ownerWait, relevant, waiting, blockerOnly };
}

type CheckpointRead = Pick<
  NonNullable<Awaited<ReturnType<typeof import('./resume-lead.js').readLeadPrHeads>>>,
  'nodes' | 'states' | 'mergedAt' | 'mergesToMainSince' | 'checksTimedOut'
>;

/** The compact previews say it too. Their PR rows are never a complete listing. */
async function addNewCheckpoint(
  projectRoot: string,
  { projectAnchors }: ResumeSummary,
  saved: ResumeLeadCheckpoint | undefined,
  live: CheckpointRead | null | undefined,
) {
  const preview = projectAnchors.continuation?.latestNote;
  if (!preview) return;
  const roots = projectAnchors.roots.flatMap(({ task }) => (task ? [task.id] : []));
  const line = await newCheckpoint(
    projectRoot,
    saved,
    roots,
    live ? { states: live.states } : undefined,
  );
  if (line) preview.newCheckpoint = line;
}

/** Compare before the recovery preview drops all but three rows. */
function checkpointEvidence(
  {
    checkpoint,
    heads,
    found,
    ownerWait,
    relevant,
    waiting,
    blockerOnly,
  }: Awaited<ReturnType<typeof readCheckpointBindings>>,
  live: CheckpointRead | null | undefined,
  summary?: ResumeSummary,
  briefing = false,
) {
  const current = new Map(live?.nodes.map(({ number, headRefOid }) => [number, headRefOid]));
  const changes: NonNullable<ResumeCheckpointFreshness['prChanges']> = {};
  const moved: NonNullable<ResumeLeadView['movedHeads']>['items'] = [];
  let blockerMerge: { message: string; fix: string } | undefined;
  let historical = 0;
  for (const [number, head] of heads) {
    let state = live?.states[number];
    // Only a blocker can cite an already merged PR. Never exempt the target or a saved open head.
    if (state === 'merged' && blockerOnly.has(number)) {
      const save = Date.parse(
        found.handoff ? (found.savedAt ?? '') : (checkpoint?.intent?.savedAt ?? ''),
      );
      const merge = Date.parse(live?.mergedAt?.[number] ?? '');
      if (merge < save) {
        historical++;
        continue;
      }
      if (!(merge > save)) state = 'unknown';
      blockerMerge ??= {
        message:
          state === 'merged'
            ? `Blocker PR #${number} merged after the save.`
            : `Blocker PR #${number} merge time unverified.`,
        fix: 'Check the blocker before acting.',
      };
    }
    const reason =
      state === 'merged' || state === 'closed'
        ? state
        : state !== 'verified-open' || !head || !current.has(number)
          ? 'unknown'
          : current.get(number) !== head
            ? 'headMoved'
            : undefined;
    if (!reason) continue;
    changes[reason] ??= [];
    changes[reason].push(number);
    const liveHead = current.get(number);
    if (reason === 'headMoved' && head && liveHead)
      moved.push({ number, recorded: head, live: liveHead });
  }
  const incomplete = live?.checksTimedOut || (!found.handoff && checkpoint?.intent?.noteOmitted);
  const complete = !incomplete && !changes.unknown && !changes.merged && !changes.closed;
  const unrelated =
    complete &&
    relevant &&
    current.size === heads.size - historical &&
    changes.headMoved?.every((number) => !relevant.has(number));
  const check: ResumeCheckpointFreshness = {
    ...(unrelated
      ? { actionState: 'unrelated-head-moved' as const }
      : complete && waiting && !changes.headMoved
        ? { actionState: 'waiting' as const }
        : {}),
    freshness:
      changes.merged || changes.closed || (changes.headMoved && !unrelated)
        ? 'stale'
        : changes.unknown || incomplete
          ? 'unknown'
          : 'fresh',
    ...(Object.keys(changes).length && { prChanges: changes }),
    ...((briefing || live?.mergesToMainSince != null) && {
      mergesToMainSince: live?.mergesToMainSince ?? null,
    }),
  };
  const preview = summary?.projectAnchors.continuation?.latestNote;
  if (preview && found.handoff && heads.size) {
    preview.checkpoint = check;
    if ('prNumber' in found.handoff)
      preview.actionPrStatus = live?.states[found.handoff.prNumber] ?? 'unknown';
    if (check.freshness === 'stale' && preview.handoffState === 'current')
      preview.handoffState = 'drifted';
  }
  const result = { check: heads.size ? check : undefined, moved, blockerMerge };
  // Do not scan all workers, jobs and links on every briefing. The named read gathers
  // them once, from their own records, without trusting the caller as a lead.
  const missing = !found.handoff && !checkpoint?.intent;
  const derived = 'Derived from local records, unconfirmed. No saved lead action.';
  if (!checkpoint && missing) {
    const age: ResumeLeadCheckpointAge = {
      ...(ownerWait && {
        ownerWait: ownerWait.state === 'unknown' ? { ...unknownWait, ...ownerWait } : ownerWait,
      }),
      at: null,
      minutes: null,
      text: derived,
      freshness: 'unknown',
      externalAt: null,
      externalMinutes: null,
      externalText: null,
      recovery: { read: 'cleo session board --lead --crash-checkpoint' },
    };
    return { ...result, age };
  }
  if (!checkpoint) return { ...result, age: undefined };
  const age: ResumeLeadCheckpointAge = {
    ownerWait:
      checkpoint.ownerWait.state === 'unknown'
        ? { ...unknownWait, ...checkpoint.ownerWait }
        : checkpoint.ownerWait,
    at: checkpoint.at,
    minutes: checkpoint.ageMinutes,
    text: missing ? `${derived} ${checkpoint.ageText}` : checkpoint.ageText,
    ...check,
    freshness: missing
      ? 'unknown'
      : check.freshness === 'fresh'
        ? checkpoint.freshness
        : check.freshness,
    externalAt: checkpoint.externalAt,
    externalMinutes: checkpoint.externalAgeMinutes,
    externalText: checkpoint.externalAgeText,
    ...(checkpoint.transfer && { transfer: checkpoint.transfer }),
    recovery: {
      read: 'cleo session board --lead --crash-checkpoint' as const,
      intent: checkpoint.intent
        ? {
            savedNextAction: checkpoint.intent.savedNextAction,
            blockers: checkpoint.intent.blockers,
          }
        : null,
      tasks: checkpoint.tasks.slice(0, 3).map((task) => task.id),
      prs: checkpoint.prs.slice(0, 3).map((pr) => pr.number),
      workers: checkpoint.workers.slice(0, 3).map((worker) => worker.recordId),
      jobs: checkpoint.jobs.slice(0, 3).map((job) => job.id),
      mail: checkpoint.mail.slice(0, 3),
      openPrHeads: checkpoint.openPrHeads.slice(0, 3),
      available: {
        tasks: checkpoint.tasks.length,
        prs: checkpoint.prs.length,
        workers: checkpoint.workers.length,
        jobs: checkpoint.jobs.length,
        mail: checkpoint.mail.length,
        openPrHeads: checkpoint.openPrHeads.length,
      },
      omitted: checkpoint.omitted,
    },
  };
  return { ...result, age };
}

/**
 * Whether any session could have left work behind: a claim is held, one was closed as
 * an orphan, or an open one saved a note in an end it never finished (T16480). When none
 * exists, recovery is never loaded (T15912).
 */
function mayHoldWork(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM tasks_tasks WHERE claimed_by_session IS NOT NULL)
         OR EXISTS (SELECT 1 FROM tasks_sessions
           WHERE status = 'ended' AND handoff_json GLOB '*"[oO][rR][pP][hH][aA][nN]":{*')
         OR EXISTS (SELECT 1 FROM tasks_sessions s JOIN tasks_schema_meta m
           ON m.key = 'session_end:' || s.id WHERE s.status = 'active') AS found`,
      )
      .get();
    return row?.['found'] !== 0;
  } catch {
    // The full check reports the failure as an unknown count, never as none.
    return true;
  }
}

async function summarize(
  projectRoot: string,
  db: DatabaseSync,
  now: string,
  { open, ready, paused, waitingOn, waitingOnOwner } = readPage(db, now),
  incomplete?: 'deadline' | 'failed',
  holdBytes?: number,
) {
  const checks = paused
    .filter((row) => !canRestart(row, now, incomplete))
    .map((row) => checkClaim(row.id));
  const totals: ResumeSummary['totals'] = { all: 0 };
  const rows = db
    .prepare(
      `SELECT ${derivedStatusSqlAt('t', now)} AS status, COUNT(*) AS n FROM tasks_tasks t GROUP BY 1`,
    )
    .all();
  for (const row of rows) {
    const status = textOrNull(row, 'status');
    const n = num(row, 'n');
    const known = STATUS_VALUES.find((candidate) => candidate === status);
    if (known) totals[known] = n;
    totals.all += n;
  }
  const { readResumeDirectives } = await import('../store/lead-directives.js');
  const directives = await readResumeDirectives(projectRoot, holdBytes);
  const found: AnchorEvidence = {};
  const anchors = await readProjectAnchors(projectRoot, db, now, undefined, found);
  const bindings = await readCheckpointBindings(projectRoot, Date.parse(now), found);
  const held = mayHoldWork(db)
    ? await (await import('./orphan-recovery.js')).readHeldWork(projectRoot)
    : {};
  const plans = await projectPlans(projectRoot);
  const summary: ResumeSummary = {
    goal: await projectGoal(projectRoot),
    ...(plans && { plans }),
    ...held,
    projectAnchors: {
      ...anchors,
      ...(directives && { directives }),
    },
    totals,
    open,
    respawn: paused.filter((row) => canRestart(row, now, incomplete)).map((row) => row.id),
    ...((incomplete || checks.length) && {
      claimChecks: {
        reason: incomplete ?? 'unverified',
        commands: checks.length ? checks : ['cleo unclaim --unowned --dry-run'],
      },
    }),
    waitingOn,
    waitingOnOwner,
    ready: ready.slice(0, 10),
    next: RESUME_COMMAND,
  };
  return { summary, bindings };
}

/**
 * The compact board summary `cleo briefing`, `cleo session start` and
 * `cleo session resume` carry by default (T14919): whole-store counts, open
 * counts per state class (SQL aggregates, never a row scan into memory), and
 * the first few tasks to respawn, answer or start. Project-owned portable
 * anchors resolve independently of recent workers or the selected task page;
 * missing/invalid sources are diagnostics, never inferred authority. `next`
 * names the command that prints the board. Output budgeting is separate.
 *
 * @param projectRoot - Project root.
 * @param prs - Set true to check checkpoint PRs and count merges on GitHub.
 * @returns The summary.
 * @example
 * ```ts
 * const { open, respawn } = await computeResumeSummary(root);
 * ```
 */
export async function computeResumeSummary(
  projectRoot: string,
  prs = false,
): Promise<ResumeSummary> {
  await getTaskAccessor(projectRoot); // opens the store
  const [{ summary, bindings }, jobs] = await Promise.all([
    summarize(projectRoot, nativeDb(projectRoot), claimClockNow()),
    readRegisteredJobs(projectRoot, []),
  ]);
  const { heads, found, checkpoint } = bindings;
  const live =
    prs && heads.size
      ? await (await import('./resume-lead.js')).readLeadPrHeads(
          projectRoot,
          [],
          false,
          [...heads.keys()],
          found.savedAt ?? checkpoint?.at ?? null,
        )
      : undefined;
  summary.leadCheckpoint = checkpointEvidence(bindings, live, summary, true).age;
  await addNewCheckpoint(projectRoot, summary, found.handoff, live);
  if (jobs.registeredJobs) summary.registeredJobs = jobs.registeredJobs;
  if (summary.crashedSessions || summary.unknownHolders) await nameLiveLead(projectRoot, summary);
  return summary;
}

/** Put the live lead's line on each group. */
function markLiveLead(held: HeldWork, line: string): void {
  if (held.crashedSessions) held.crashedSessions.leadDecides = line;
  if (held.unknownHolders) held.unknownHolders.leadDecides = line;
}

/** Say that another live session leads, read by the same rule as the lead view (T15912). */
async function nameLiveLead(projectRoot: string, held: HeldWork): Promise<void> {
  const [{ observeLeadSeat }, { leadDecidesLine }] = await Promise.all([
    import('./resume-lead.js'),
    import('./orphan-recovery.js'),
  ]);
  const { incumbent, held: mine } = await observeLeadSeat(
    projectRoot,
    readDeclaredProjectIdentity(projectRoot)?.projectId ?? null,
  );
  const lead = liveLeadName(incumbent, !mine);
  if (lead) markLiveLead(held, leadDecidesLine(lead));
}

async function readRegisteredJobs(projectRoot: string, warnings: string[], harnessBudget?: number) {
  // Keep the registry and its lock machinery off the normal briefing startup graph.
  // Other failures go through the reader so inaccessible jobs stay visible.
  try {
    await access(join(projectRoot, BACKGROUND_JOBS_FILE));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { stoppedJobs: [], registeredJobs: undefined, harnessJobs: undefined };
    }
  }
  const { registeredJobRecovery } = await import('./background-jobs.js');
  return registeredJobRecovery(projectRoot, warnings, harnessBudget);
}

function atomLabel(atom: EvidenceAtom): string {
  switch (atom.kind) {
    case 'commit':
      return `commit:${atom.shortSha}`;
    case 'files':
      return `files:${atom.files.length}`;
    case 'tool':
      return `tool:${atom.tool}`;
    default:
      return atom.kind;
  }
}

/**
 * The newest gate evidence in a task's verification.
 *
 * @param verification - The task's verification record, if any.
 * @returns The newest evidence, or null when none was recorded.
 */
export function lastEvidenceOf(
  verification: Pick<TaskVerification, 'evidence'> | null | undefined,
): ResumeEvidence | null {
  let newest: ResumeEvidence | null = null;
  for (const [gate, evidence] of Object.entries(verification?.evidence ?? {})) {
    if (!evidence || (newest && evidence.capturedAt <= newest.capturedAt)) continue;
    newest = {
      gate,
      capturedAt: evidence.capturedAt,
      capturedBy: evidence.capturedBy,
      atoms: evidence.atoms.map(atomLabel),
    };
  }
  return newest;
}

/** One page row: the board key plus the columns the board shows. */
interface PageRow {
  id: string;
  state: ResumeStateClass;
  srank: number;
  prio: number;
  pos: number;
  created: string;
  title: string;
  type: TaskType | null;
  priority: TaskPriority;
  status: TaskStatus;
  parent_id: string | null;
  blocked_by: string | null;
  claimed_by_session: string | null;
  claimed_by_agent: string | null;
  lease_expires_at: string | null;
  waiting_on: TaskWaitingOn | null;
  waiting_for: string | null;
  waiting_until: string | null;
  notes_json: string | null;
  live: number;
  ended: boolean;
  holderActive: boolean;
  verification_json: string | null;
}

/** Read one page row column by column. */
function toPageRow(row: SqlRow): PageRow {
  return {
    id: text(row, 'id'),
    state: oneOf(row, 'state', RESUME_STATE_ORDER, 'ready'),
    srank: num(row, 'srank'),
    prio: num(row, 'prio'),
    pos: num(row, 'pos'),
    created: text(row, 'created'),
    title: text(row, 'title'),
    type: textOrNull(row, 'type') === null ? null : oneOf(row, 'type', TASK_TYPE_VALUES, 'task'),
    priority: oneOf(row, 'priority', PRIORITY_VALUES, 'medium'),
    status: oneOf(row, 'status', STATUS_VALUES, 'pending'),
    parent_id: textOrNull(row, 'parent_id'),
    blocked_by: textOrNull(row, 'blocked_by'),
    claimed_by_session: textOrNull(row, 'claimed_by_session'),
    claimed_by_agent: textOrNull(row, 'claimed_by_agent'),
    lease_expires_at: textOrNull(row, 'lease_expires_at'),
    waiting_on: WAITING_ON_VALUES.find((value) => value === textOrNull(row, 'waiting_on')) ?? null,
    waiting_for: textOrNull(row, 'waiting_for'),
    waiting_until: textOrNull(row, 'waiting_until'),
    notes_json: textOrNull(row, 'notes_json'),
    live: num(row, 'live'),
    ended: num(row, 'ended') === 1,
    holderActive: num(row, 'holder_active') === 1,
    verification_json: textOrNull(row, 'verification_json'),
  };
}

interface BoardPageScope {
  project: string;
  state?: ResumeStateClass;
  after?: BoardKey;
  limit: number;
}

/**
 * Materialize only the open keys for this statement. SQLite can otherwise inline
 * the state CASE at every reference, repeating the claim and dependency probes.
 * Counts, previews and the optional cursor page all use the same snapshot.
 */
function readPage(db: DatabaseSync, now: string, scope?: BoardPageScope) {
  if (scope && !stampedConnections.has(db)) {
    db.aggregate<string>('cleo_resume_revision', {
      directOnly: true,
      start: '',
      step: (digest, row) => hash('sha256', digest + String(row), 'base64url'),
    });
    stampedConnections.add(db);
  }
  // Count-only summaries skip hashing. Paged reads retain the original per-state digest.
  const filter = scope?.state ? ' FILTER (WHERE state = ?)' : '';
  const stamp = scope
    ? `cleo_resume_revision(json_array(id, prio, pos, created) ORDER BY id)${filter}`
    : 'NULL';
  const rank = RESUME_STATE_ORDER.map((s, i) => `WHEN '${s}' THEN ${i}`).join(' ');
  const order = 'srank, prio, pos, created, id';
  const preview = (state: ResumeStateClass, limit: number) =>
    `UNION ALL SELECT 'preview', NULL, NULL, * FROM (
       SELECT * FROM ranked WHERE state = '${state}' ORDER BY prio, pos, created, id LIMIT ${limit})`;
  const page = scope
    ? `UNION ALL SELECT 'page', NULL, NULL, * FROM (
         SELECT * FROM ranked WHERE (? IS NULL OR state = ?)
           AND (${order}) > (?, ?, ?, ?, ?) ORDER BY ${order} LIMIT ?)`
    : '';
  const [before, after] = liveClaimSqlParts('t');
  const result = db
    .prepare(
      `WITH ${boardCte(now, true)},
       ranked AS (SELECT id, state, prio, pos, created, waiting_on, CASE state ${rank} END AS srank FROM board),
       picks AS (
         SELECT 'count' AS part, COUNT(*) AS n, ${stamp} AS stamp,
           NULL AS id, state, NULL AS prio, NULL AS pos, NULL AS created, NULL AS waiting_on, NULL AS srank
         FROM board GROUP BY state
         ${preview('ready', scope ? 20 : 10)}
         ${preview('paused', 20)}
         ${preview('waiting-on-owner', 20)}
         UNION ALL SELECT 'wait', n, NULL, id, state, prio, pos, created, waiting_on, srank FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY waiting_on ORDER BY ${order}) AS rn,
             COUNT(*) OVER (PARTITION BY waiting_on) AS n
           FROM ranked WHERE waiting_on IS NOT NULL)
         WHERE rn <= 20
         ${page})
       SELECT b.*, t.title, t.type, t.priority,
         ${derivedStatusSqlAt('t', now)} AS status, t.parent_id, t.blocked_by,
         t.claimed_by_session, t.claimed_by_agent, t.lease_expires_at, t.waiting_for, t.waiting_until,
         CASE WHEN ${before}'${now}'${after} THEN 1 ELSE 0 END AS live,
         CASE WHEN b.state = 'paused' AND EXISTS (SELECT 1 FROM tasks_sessions s
           WHERE s.id = t.claimed_by_session AND s.status = 'ended') THEN 1 ELSE 0 END AS ended,
         CASE WHEN b.state = 'paused' AND EXISTS (SELECT 1 FROM tasks_sessions s
           WHERE s.id = t.claimed_by_session AND s.status = 'active') THEN 1 ELSE 0 END AS holder_active,
         CASE WHEN b.part = 'page' THEN t.verification_json END AS verification_json,
         CASE WHEN b.part = 'page' THEN t.notes_json END AS notes_json
       FROM picks b LEFT JOIN tasks_tasks t ON t.id = b.id
         AND (b.part = 'page' OR (b.part = 'preview' AND b.state = 'paused'))
       ORDER BY CASE WHEN b.part = 'count' THEN b.state END, b.srank, b.prio, b.pos, b.created, b.id`,
    )
    .all(
      ...(scope?.state ? [scope.state] : []),
      ...(scope
        ? [
            scope.state ?? null,
            scope.state ?? null,
            ...(scope.after ?? [-1, -1, -1, '', '']),
            scope.limit + 1,
          ]
        : []),
    );
  const counts = result.filter((row) => row.part === 'count');
  const open = stateCounts(counts);
  const revision = scope
    ? JSON.stringify([
        scope.project,
        scope.state,
        counts
          .filter((row) => !scope.state || row.state === scope.state)
          .map(({ state, n, stamp }) => ({ state, n, stamp })),
      ])
    : '';
  const ids = (state: ResumeStateClass) =>
    result.filter((r) => r.part === 'preview' && r.state === state).map((r) => text(r, 'id'));
  const rows = result.filter((r) => r.part === 'page').map(toPageRow);
  const limit = scope?.limit ?? 0;
  return {
    open,
    revision,
    rows: rows.slice(0, limit),
    more: rows.length > limit,
    paused: result.filter((r) => r.part === 'preview' && r.state === 'paused').map(toPageRow),
    ready: ids('ready'),
    waitingOnOwner: ids('waiting-on-owner'),
    waitingOn: waitingOnGroups(result.filter((r) => r.part === 'wait')),
  };
}

/** Unfinished dependencies of the page's tasks: ids and statuses only. */
function pageBlockers(db: DatabaseSync, ids: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT d.task_id, d.depends_on FROM tasks_task_dependencies d
       LEFT JOIN tasks_tasks x ON x.id = d.depends_on
       WHERE d.task_id IN (${marks(ids.length)})
         AND (x.id IS NULL OR x.status NOT IN ('done', 'archived'))
       ORDER BY d.task_id, d.depends_on`,
    )
    .all(...ids);
  for (const row of rows) {
    const taskId = text(row, 'task_id');
    out.set(taskId, [...(out.get(taskId) ?? []), text(row, 'depends_on')]);
  }
  return out;
}

/** The nearest epic of each of the page's tasks. */
function pageEpics(db: DatabaseSync, ids: readonly string[]): Map<string, string> {
  if (ids.length === 0) return new Map();
  const rows = db
    .prepare(
      `${nearestEpicWithClause(`AND t.id IN (${marks(ids.length)})`)}
       SELECT task_id, epic_id FROM nearest`,
    )
    .all(...ids);
  return new Map(rows.map((row): [string, string] => [text(row, 'task_id'), text(row, 'epic_id')]));
}

/**
 * Epic rollups in SQL: open tasks per state class under each epic (nearest
 * epic), most open work first, at most `limit` epics; completion over every
 * descendant comes from the store's subtree count.
 */
async function rollupEpics(
  db: DatabaseSync,
  accessor: DataAccessor,
  now: string,
  project: string,
  after?: string,
) {
  const limit = RESUME_SECTION_LIMIT;
  const perState = RESUME_STATE_ORDER.map(
    (s) => `SUM(CASE WHEN b.state = '${s}' THEN 1 ELSE 0 END) AS "${s}"`,
  ).join(', ');
  const ranked = db
    .prepare(
      `${nearestEpicWithClause()}, ${boardCte(now)},
         epics AS (SELECT epic_id FROM nearest
           UNION SELECT id FROM tasks_tasks t
           WHERE t.type = 'epic' AND t.status NOT IN ('done', 'cancelled', 'archived'))
       SELECT e.epic_id, x.title, COUNT(b.id) AS open_total, ${perState}
       FROM epics e JOIN tasks_tasks x ON x.id = e.epic_id
       LEFT JOIN nearest n ON n.epic_id = e.epic_id
       LEFT JOIN board b ON b.id = n.task_id
       GROUP BY e.epic_id
       ORDER BY open_total DESC, e.epic_id`,
    )
    .iterate();
  // Bind the continuation to this project's complete order, including ties.
  // Only the visible page needs subtree counts or retained rows.
  const order = createHash('sha256').update(JSON.stringify(project));
  const rows: SqlRow[] = [];
  let total = 0;
  let collecting = after === undefined;
  let more = false;
  for (const row of ranked) {
    const id = text(row, 'epic_id');
    order.update(JSON.stringify([id, num(row, 'open_total')]));
    total++;
    if (!collecting) collecting = id === after;
    else if (rows.length < limit) rows.push(row);
    else more = true;
  }
  const revision = order.digest('base64url');
  const cursorFor = (id: string) =>
    `epics.${Buffer.from(id).toString('base64url')}.${hash('sha256', revision + id, 'base64url')}`;
  const ids = rows.map((row) => text(row, 'epic_id'));
  const completion =
    ids.length > 0
      ? await accessor.countSubtreeCompletion(ids)
      : new Map<string, { total: number; finished: number }>();
  const items: ResumeEpicRollup[] = rows.map((row) => {
    const epicId = text(row, 'epic_id');
    const open = zeroCounts();
    for (const s of RESUME_STATE_ORDER) open[s] = num(row, s);
    return {
      epicId,
      title: text(row, 'title'),
      total: completion.get(epicId)?.total ?? null,
      finished: completion.get(epicId)?.finished ?? null,
      open,
    };
  });
  const last = items.at(-1);
  const epics: ResumeBoard['epics'] = {
    coverage: {
      total,
      returned: items.length,
      limit,
      truncated: more,
      nextCursor: more && last ? cursorFor(last.epicId) : null,
    },
    items,
  };
  return { epics, previous: after && last ? cursorFor(after) : null };
}

/** Continue an epic page without reconciling claims or re-reading unrelated board sources. */
export async function readResumeEpicPage(
  projectRoot: string,
  {
    cursor,
    state,
    gitCursor,
    gitPage,
    prs,
    mbx,
  }: Pick<ResumeBoardOptions, 'gitCursor' | 'gitPage' | 'prs' | 'mbx'> & {
    cursor: string;
    state?: string;
  },
) {
  const fail = (code: 'E_VALIDATION' | 'E_CURSOR_STALE', message: string) => ({
    success: false as const,
    error: {
      code,
      exitCode: 6,
      message,
      fix: 'Read cleo session board or cleo_session_board again and pass only epics.coverage.nextCursor as cursor.',
    },
  });
  const key = /^epics\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}$/.exec(cursor)?.[1];
  if (!key || state !== undefined || gitCursor !== undefined || gitPage || prs || mbx)
    return fail(
      // @sync-invariant none:input-shape Reject malformed or mixed epic selectors before opening the store.
      'E_VALIDATION',
      'Pass an epic cursor without task filters, Git paging or live sources.',
    );
  const accessor = await getTaskAccessor(projectRoot);
  const { epics, previous } = await rollupEpics(
    nativeDb(projectRoot),
    accessor,
    claimClockNow(),
    readDeclaredProjectIdentity(projectRoot)?.projectId ?? projectRoot,
    Buffer.from(key, 'base64url').toString('utf8'),
  );
  if (previous !== cursor)
    return fail(
      // @sync-invariant none:local-only An epic page is read-only. A changed order requires a fresh board.
      'E_CURSOR_STALE',
      'The epic cursor does not match this project or the current epic order.',
    );
  return { success: true as const, data: { epics } };
}

/** Run a source; a failure becomes a warning and the fallback. */
async function guarded<T>(
  warnings: string[],
  source: string,
  read: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    warnings.push(`${source}: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

/**
 * The merge queue as a dry-run merge train judges it: each open PR's head,
 * review state and CI state, and the tasks its body names. Writes nothing.
 *
 * @param projectRoot - Project root.
 * @param options - `migrationSource` replaces the `gh` reads of each PR's migrations (tests).
 * @returns The queue.
 */
export async function readMergeQueue(
  projectRoot: string,
  options: MergeQueueReadOptions = {},
): Promise<ResumeMergeQueue> {
  return (await readMergeQueueWithBodies(projectRoot, options)).queue;
}

interface CachedPrs {
  open: TrainPr[];
  queue?: ResumeMergeQueue;
}

interface QueueSnapshot {
  /** States looked up alongside this listing. Absence from the listing alone proves nothing. */
  states?: Record<number, ActionPrStatus>;
  mergedAt?: Record<number, string>;
  /** Read review, CI and migration detail only for a page which can display it. */
  finish?: (needed: boolean) => Promise<ResumeMergeQueue>;
  queue: ResumeMergeQueue;
  bodies: Map<number, string>;
}

/** Options for {@link readMergeQueue}. */
interface MergeQueueReadOptions {
  /** Keep PR intent even if the subsequent review or CI reads time out. */
  onListed?: (snapshot: QueueSnapshot) => Promise<boolean>;
  /** Pre-listed open PRs supplied by the parent process to skip a duplicate `gh pr list`. */
  prelisted?: TrainPr[];
  /** Replaces the `gh` reads of each PR's migrations (tests, T14998). */
  migrationSource?: (cwd: string) => Promise<MigrationSource>;
}

/** Scope keys for the private PR cache so credentials or repo overrides never collide. */
function prCacheScope(): readonly (string | undefined)[] {
  const env = process.env;
  return [
    'resume-pr-files-v1',
    process.cwd(), // CWD-OK: GitHub resolves the repository from the invoking worktree.
    env.CLEO_EVIDENCE_GIT_ROOT,
    env.GH_HOST,
    env.GH_REPO,
    env.GH_CONFIG_DIR,
    env.GH_TOKEN,
    env.GITHUB_TOKEN,
    env.GH_ENTERPRISE_TOKEN,
    env.GITHUB_ENTERPRISE_TOKEN,
  ];
}

/** Decode a cached PR snapshot, rejecting malformed entries. */
function decodeCachedPrs(data: string): CachedPrs | undefined {
  const entry: CachedPrs = JSON.parse(data);
  return Array.isArray(entry.open) &&
    entry.open.every(
      (pr) =>
        typeof pr?.body === 'string' &&
        typeof pr.number === 'number' &&
        typeof pr.headSha === 'string' &&
        Array.isArray(pr.labels),
    )
    ? entry
    : undefined;
}

/** Build the partial queue snapshot and PR bodies map from listed open PRs. */
function buildListedQueue(
  open: TrainPr[],
  limit: number,
  cached: boolean,
  parseMergeDirectives: (body: string) => {
    directives: Array<{ kind: string; taskId: string }>;
  },
): {
  bodies: Map<number, string>;
  listed: ResumeMergeQueue['prs'];
  partial: QueueSnapshot;
} {
  const bodies = new Map(open.map((pr) => [pr.number, pr.body]));
  const listed = [...open]
    .sort((a, b) => a.number - b.number)
    .map((pr) => {
      const { directives } = parseMergeDirectives(pr.body);
      return {
        number: pr.number,
        headSha: pr.headSha,
        ...(pr.headRef ? { headRef: pr.headRef } : {}),
        tasks: directives.map((d) => d.taskId),
        closes: directives.filter((d) => d.kind === 'closes').map((d) => d.taskId),
        review: null,
        action: 'retry',
        reason: 'merge checks unavailable',
      };
    });
  const queue: ResumeMergeQueue = {
    available: false,
    listing: cached ? 'cached' : 'live',
    ...(open.length >= limit ? { possiblyTruncated: true } : {}),
    prs: listed,
  };
  return { bodies, listed, partial: { queue, bodies } };
}

/** {@link readMergeQueue}, keeping each open PR's body for task intent (T14997). */
async function readMergeQueueWithBodies(
  projectRoot: string,
  options: MergeQueueReadOptions = {},
): Promise<QueueSnapshot> {
  const { defaultMergeTrainDeps, runMergeTrain, MERGE_TRAIN_PR_LIMIT } = await import(
    '../tasks/merge-train.js'
  );
  const { parseMergeDirectives } = await import('../tasks/merge-close.js');
  const deps = await defaultMergeTrainDeps(projectRoot);
  const { resumePrCache } = await import('./resume-intent.js');
  const useCache = Boolean(options.onListed && !options.prelisted);
  const cache = useCache ? resumePrCache(projectRoot, prCacheScope()) : undefined;
  const cached = options.prelisted ? undefined : await cache?.read(decodeCachedPrs);
  let open: TrainPr[];
  if (options.prelisted) {
    open = options.prelisted;
  } else {
    try {
      open =
        cached?.open ?? (await deps.github.openPrs({ includeFiles: !options.migrationSource }));
    } catch (error) {
      return {
        queue: {
          available: false,
          listing: 'unavailable',
          reason: (error instanceof Error ? error.message : String(error)).slice(0, 240),
          prs: [],
        },
        bodies: new Map(),
      };
    }
    if (!cached) await cache?.write(JSON.stringify({ open }));
  }
  const { bodies, listed, partial } = buildListedQueue(
    open,
    MERGE_TRAIN_PR_LIMIT,
    !!cached,
    parseMergeDirectives,
  );
  if (
    cached?.queue?.available &&
    Array.isArray(cached.queue.prs) &&
    cached.queue.prs.every((p) => Array.isArray(p.tasks) && bodies.has(p.number))
  )
    return { queue: { ...cached.queue, listing: 'cached' }, bodies };
  if (options.onListed && !(await options.onListed(partial))) return partial;
  let branch: Promise<string> | undefined;
  const defaultBranch = () => (branch ??= deps.github.defaultBranch());
  let migrations: PrMigrationReadout = {
    byPr: new Map(),
    edits: new Map(),
    unread: new Map(),
    tips: [],
  };
  let migrationsUnread: string | undefined;
  let readingMigrations: Promise<void> | undefined;
  async function inspectMigrations(): Promise<void> {
    try {
      const { ghMigrationSource, readPrMigrations } = await import('./resume-merge-order.js');
      migrations = await readPrMigrations(
        listed,
        await defaultBranch(),
        options.migrationSource
          ? await options.migrationSource(projectRoot)
          : await ghMigrationSource(projectRoot, open),
      );
    } catch (error) {
      migrationsUnread = error instanceof Error ? error.message : String(error);
    }
  }
  const github = {
    ...deps.github,
    defaultBranch,
    openPrs: async () => {
      // T15297: the train has passed the main checks. Read migrations from
      // these same heads alongside per-PR checks, within the same deadline.
      readingMigrations ??= inspectMigrations();
      return open;
    },
  };
  const result = await runMergeTrain(projectRoot, {}, { ...deps, github });
  if (!result.ran)
    return {
      queue: {
        ...partial.queue,
        reason: (result.skippedReason ?? result.stopped ?? 'Merge evaluation unavailable').slice(
          0,
          240,
        ),
      },
      bodies,
    };
  const decisions = new Map(result.decisions.map((d) => [d.prNumber, d]));
  const prs = listed.map((pr) => {
    const decision = decisions.get(pr.number);
    return decision
      ? { ...pr, review: decision.review ?? null, action: decision.action, reason: decision.reason }
      : pr;
  });
  await readingMigrations;
  const queue: ResumeMergeQueue = {
    ...partial.queue,
    available: true,
    ...(result.main ? { main: result.main } : {}),
    prs: prs.map((pr) => {
      const added = migrations.byPr.get(pr.number);
      const edited = migrations.edits.get(pr.number);
      const unread = migrations.unread.get(pr.number);
      return {
        ...pr,
        ...(added ? { migrations: added } : {}),
        ...(edited ? { migrationEdits: edited } : {}),
        ...(unread ? { migrationsUnread: unread } : {}),
      };
    }),
    ...(migrations.tips.length > 0 ? { migrationTips: migrations.tips } : {}),
    ...(migrationsUnread ? { migrationsUnread } : {}),
  };
  if (cache && cacheable(queue)) await cache.write(JSON.stringify({ open, queue }));
  return { queue, bodies };
}

function cacheable(queue: ResumeMergeQueue): boolean {
  return (
    queue.available &&
    !queue.migrationsUnread &&
    !queue.prs.some((pr) => pr.action === 'retry' || pr.migrationsUnread)
  );
}

// Review and closure checks can themselves run synchronous git and gh. Keep the
// read-only train in its own process group, including those nested calls.
if (import.meta.main && process.send && process.argv[2]) {
  const send = process.send.bind(process);
  const timer = setTimeout(() => process.exit(1), 15_000);
  process.once('disconnect', () => process.exit(1));
  process.once('message', (msg: { open?: TrainPr[] }) => {
    clearTimeout(timer);
    readMergeQueueWithBodies(process.argv[2]!, {
      ...(Array.isArray(msg?.open) ? { prelisted: msg.open } : {}),
    }).then(
      (snapshot) => send({ snapshot }, () => process.exit(0)),
      (error) =>
        send({ error: error instanceof Error ? error.message : String(error) }, () =>
          process.exit(1),
        ),
    );
  });
  send({ ready: true });
}

interface QueueMessage {
  ready?: boolean;
  snapshot?: QueueSnapshot;
  error?: string;
}

async function readQueueSource(
  root: string,
  reader: ResumeBoardOptions['readMergeQueue'],
  requested: Promise<number[]>,
  reconcile = false,
): Promise<QueueSnapshot> {
  const { withDeadline, killTree } = await import('../git/bounded-git.js');
  if (reader) {
    const result = await withDeadline(reader(root), Date.now() + 2000);
    if (typeof result === 'symbol') {
      // @sync-invariant none:local-only optional source expired
      throw new Error('GitHub deadline exceeded');
    }
    return 'queue' in result ? result : { queue: result, bodies: new Map() };
  }
  // Check the 30 s PR cache and list open PRs directly in the parent
  // so truncated boards and cache hits never pay for a forked Node process.
  const [
    { resumePrCache },
    { parseMergeDirectives },
    { ghQueryTimeoutMs },
    { ghMergeTrainGitHub, MERGE_TRAIN_PR_LIMIT },
  ] = await Promise.all([
    import('./resume-intent.js'),
    import('../tasks/merge-close.js'),
    import('../release/github-pr.js'),
    import('../tasks/merge-train.js'),
  ]);
  // A read-only board cannot seed project history. The first reconciling read needs a live listing.
  const scope = prCacheScope();
  const cache = resumePrCache(root, reconcile ? [...scope, 'reconcile'] : scope);
  const cached = await cache.read(decodeCachedPrs);
  let states: QueueSnapshot['states'];
  let mergedAt: QueueSnapshot['mergedAt'];
  let open: TrainPr[];
  if (cached?.open) {
    open = cached.open;
  } else {
    const { resolveEvidenceExecutionRoot } = await import('../tasks/evidence.js');
    const ids = await requested;
    const timeoutMs = Math.min(2000, ghQueryTimeoutMs());
    const abort = new AbortController();
    const queue = { timeoutMs, signal: abort.signal };
    const list = async () => {
      if (!ids.length)
        return ghMergeTrainGitHub(resolveEvidenceExecutionRoot(root), queue).openPrs({
          includeFiles: true,
        });
      // With no prior listing we need state aliases in this request. Heads come only from the queue.
      const { readLeadPrHeads } = await import('./resume-lead.js');
      const live = await readLeadPrHeads(root, [], { queue }, ids);
      states = live?.states;
      mergedAt = live?.mergedAt;
      return live?.open;
    };
    try {
      const result = await withDeadline(list(), Date.now() + timeoutMs);
      if (typeof result === 'symbol') {
        abort.abort();
        // @sync-invariant none:local-only optional source expired
        throw new Error('GitHub deadline exceeded');
      }
      if (!result) {
        // @sync-invariant none:local-only An unavailable listing cannot establish checkpoint freshness.
        throw new Error('GitHub could not be read');
      }
      open = result;
    } catch (error) {
      abort.abort();
      if (error instanceof Error && error.message === 'GitHub deadline exceeded') throw error;
      return {
        queue: {
          available: false,
          listing: 'unavailable',
          reason: (error instanceof Error ? error.message : String(error)).slice(0, 240),
          prs: [],
        },
        bodies: new Map(),
      };
    }
    await cache.write(JSON.stringify({ open }));
  }
  const { bodies, partial } = buildListedQueue(
    open,
    MERGE_TRAIN_PR_LIMIT,
    !!cached,
    parseMergeDirectives,
  );
  if (
    cached?.queue?.available &&
    Array.isArray(cached.queue.prs) &&
    cached.queue.prs.every((p) => Array.isArray(p.tasks) && bodies.has(p.number))
  ) {
    return { queue: { ...cached.queue, listing: 'cached' }, bodies };
  }
  return {
    ...partial,
    states,
    mergedAt,
    async finish(needed) {
      if (!needed) return partial.queue;
      const { fork } = await import('node:child_process');
      const child = fork(new URL(import.meta.url), [root], {
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'advanced',
        env: { ...process.env, CLEO_GH_TIMEOUT_MS: String(Math.min(2000, ghQueryTimeoutMs())) },
      });
      const next = async (timeout: number) => {
        const pending = new Promise<QueueMessage>((resolve, reject) => {
          child.once('message', resolve);
          child.once('error', reject);
          child.once('exit', () => reject(new Error('GitHub reader stopped')));
        });
        const result = await withDeadline(pending, Date.now() + timeout);
        if (typeof result === 'symbol') {
          killTree(child, false);
          // @sync-invariant none:local-only optional source expired
          throw new Error('GitHub deadline exceeded');
        }
        if (result.error) {
          // @sync-invariant none:local-only optional source failed
          throw new Error(result.error);
        }
        return result;
      };
      await next(3000);
      const response = next(15_000);
      child.send({ open });
      // Keep the original capture time. A new child cache would reset the 30 s TTL.
      const evaluated = (await response).snapshot?.queue;
      if (!evaluated) return partial.queue;
      const queue = { ...evaluated, listing: partial.queue.listing };
      if (cacheable(queue)) await cache.write(JSON.stringify({ open, queue }));
      return queue;
    },
  };
}

/** Cached and supplied listings already establish the open heads. Ask only about missing numbers. */
async function queueEvidence(
  root: string,
  { queue, states, mergedAt }: QueueSnapshot,
  ids: number[],
): Promise<CheckpointRead | undefined> {
  if (
    !ids.length ||
    queue.listing === 'disabled' ||
    queue.listing === 'unavailable' ||
    (!queue.listing && !queue.available)
  )
    return;
  const nodes = queue.prs.map(({ number, headSha }) => ({ number, headRefOid: headSha }));
  if (states) return { nodes, states, mergedAt };
  const combined: Record<number, ActionPrStatus> = {};
  for (const pr of nodes) combined[pr.number] = 'verified-open';
  const missing = ids.filter((id) => !combined[id]);
  if (missing.length) {
    const { readLeadPrHeads } = await import('./resume-lead.js');
    const lookup = await readLeadPrHeads(root, [], false, missing);
    Object.assign(combined, lookup?.states);
    mergedAt = lookup?.mergedAt;
  }
  return { nodes, states: combined, mergedAt };
}

/** Read only the local job store. No Git, session, mailbox or executor work. */
async function readStalledJobs(
  projectRoot: string,
  limit: number,
  preview: boolean,
  afterId?: string,
) {
  const { getDb } = await import('../store/sqlite.js');
  const { DurableJobStore } = await import('../store/background-jobs.js');
  const store = new DurableJobStore(await getDb(projectRoot));
  const { jobs, ...stats } = store.readStalledPage(limit, preview, afterId);
  const backgroundJobs: ResumeBackgroundJob[] = jobs.map((job) => ({
    id: job.id,
    operation: job.operation,
    ...(job.ownership === 'expired'
      ? { status: 'stale', storedStatus: job.status }
      : { status: job.status }),
    ownership: job.ownership,
    claimedBy: job.claimedBy ?? null,
    startedAt: job.startedAt,
    taskId: job.proposalJson
      ? (/"taskId"\s*:\s*"(T\d+)"/.exec(job.proposalJson)?.[1] ?? null)
      : null,
  }));
  return { ...stats, backgroundJobs };
}

function jobsCursor(id: string) {
  return Buffer.from(JSON.stringify(['jobs', id])).toString('base64url');
}

/**
 * Inspect every unowned, orphaned or expired durable job using independent keyset pages.
 * @param projectRoot - The current local project.
 * @param options - Only limit, cursor and redundant source opt-outs are compatible.
 * @returns The job page or a validation error before opening the store.
 * @example
 * ```ts
 * const page = await readResumeJobs(root, {limit: 10});
 * ```
 */
export async function readResumeJobs(
  projectRoot: string,
  options: Pick<
    ResumeBoardOptions,
    'state' | 'limit' | 'cursor' | 'gitCursor' | 'prs' | 'mbx'
  > = {},
): Promise<
  | { error: string }
  | { backgroundJobs: ResumeBackgroundJob[]; stale: number; coverage: ResumeCoverage }
> {
  const { limit = 50, cursor } = options;
  if (options.state !== undefined || options.gitCursor !== undefined || options.prs || options.mbx)
    return { error: 'Job inspection accepts only limit, cursor and source opt-outs' };
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    return { error: 'Job limit must be a whole number from 1 to 50' };
  let afterId: string | undefined;
  if (cursor !== undefined) {
    try {
      const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (
        Array.isArray(key) &&
        typeof key[1] === 'string' &&
        key[1] &&
        jobsCursor(key[1]) === cursor
      )
        afterId = key[1];
    } catch {
      // Malformed cursors must never restart at the first page.
    }
    if (!afterId) return { error: 'Pass coverage.nextCursor from a previous jobs page' };
  }
  const { backgroundJobs, stale, total, more } = await readStalledJobs(
    projectRoot,
    limit,
    false,
    afterId,
  );
  const last = backgroundJobs.at(-1);
  const coverage: ResumeCoverage = {
    total,
    returned: backgroundJobs.length,
    limit,
    truncated: more,
    nextCursor: more && last ? jobsCursor(last.id) : null,
  };
  return { backgroundJobs, stale, coverage };
}

/**
 * Keep recent handoffs with content. If none exists, keep the latest end
 * marker so a clean exit is still visible alongside crash recovery (T14996).
 */
async function readContinuity(
  accessor: DataAccessor,
  { rows, latestPrSessionId }: Awaited<ReturnType<typeof readHandoffWindow>>,
): Promise<ResumeSessionNote[]> {
  const marker = (session: Session): ResumeSessionNote => ({
    id: session.id,
    name: session.name,
    agent: session.agentIdentifier ?? null,
    endedAt: session.endedAt ?? null,
    note: null,
    continuation: null,
  });
  const notes: ResumeSessionNote[] = [];
  const activity = new Map<string, ResumeSessionNote>();
  for (const {
    session,
    handoff,
    note,
    continuation,
    hint,
    recoveredActivity,
    generatedContinuation,
  } of rows) {
    if (!note && !continuation && !hint) continue;
    const entry: ResumeSessionNote = {
      ...marker(session),
      ...(session.scope.type !== 'global' && {
        epicId: session.scope.rootTaskId ?? session.scope.epicId,
      }),
      ...(handoff?.lastTask && { lastTask: handoff.lastTask }),
      note,
      continuation,
      ...(recoveredActivity && { recoveredActivity: true }),
      ...(generatedContinuation && { generatedContinuation: true }),
      ...(hint && !continuation?.nextActions.length && { nextAction: hint }),
      ...((hint || continuation?.nextActions.length) && { actionPrStatus: 'unknown' as const }),
    };
    if (recoveredActivity) {
      const key = JSON.stringify([
        session.name,
        continuation,
        handoff?.nextSuggested,
        handoff?.openBlockers,
      ]);
      const first = activity.get(key);
      if (first) {
        first.copies = (first.copies ?? 1) + 1;
        continue;
      }
      activity.set(key, entry);
    }
    notes.push(entry);
  }
  if (notes.length > 5) {
    const latestPr = notes.find((entry) => entry.id === latestPrSessionId);
    const kept = new Set(prioritizeHandoffs([...notes], 5, latestPr).slice(0, 5));
    return notes.filter((row) => kept.has(row));
  }
  if (notes.length) return notes;
  // The SDK can end a session without either handoff blob. Only a content-free
  // preview needs this one-row read. Keep the project handoff window unchanged.
  const [latest] = await accessor.loadSessions({ status: 'ended', newestEnded: { limit: 1 } });
  return latest ? [marker(latest)] : [];
}

/** The spawn command for a task. */
function spawnCommand(taskId: string): string {
  return `cleo orchestrate spawn ${taskId}`;
}

/** Parse a stored verification record; null when absent or unreadable. */
function parseVerification(json: string | null): TaskVerification | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as TaskVerification;
  } catch {
    return null;
  }
}

/** A lease can lapse while a worker is still running. */
function expired(lease: string | null, now: string): boolean {
  if (!lease) return false;
  const time = Date.parse(lease);
  return time <= Date.parse(now) && new Date(time).toISOString() === lease;
}

/** Check the holder and lease from the same board snapshot. */
function canRestart(row: PageRow, now: string, incomplete?: 'deadline' | 'failed'): boolean {
  return !incomplete && row.ended && row.live === 0 && expired(row.lease_expires_at, now);
}

function checkClaim(id: string): string {
  return `cleo claim show ${id}`;
}

function renewClaim(id: string): string {
  return `cleo claim ${id} --renew`;
}

/**
 * Project offline claims for passive readers. Check all holders before
 * truncating the list because the bulk command addresses all listed claims.
 * @param report - Current offline claims.
 * @param now - Board snapshot clock.
 * @param incomplete - Whether the recovery pass stopped early.
 * @param limit - Optional board preview size.
 * @returns The safe release preview used by both briefing and resume.
 */
export function recoveryClaims(
  report: UnownedClaimsReport,
  now = claimClockNow(),
  incomplete = false,
  limit?: number,
): ResumeBoard['unowned'] {
  const previewOnly =
    incomplete ||
    !report.items.length ||
    report.items.some(
      (item) => item.sessionStatus !== 'ended' || !expired(item.leaseExpiresAt, now),
    );
  return {
    ...report,
    ...(previewOnly && { reassign: report.reassign + ' --dry-run' }),
    items: report.items
      .slice(0, limit)
      .map((item) =>
        previewOnly ? { ...item, spawn: null, checkClaim: checkClaim(item.taskId) } : item,
      ),
  };
}

/** The same ownership gate applies to a paused row, the summary and the command list. */
function respawnOf(row: PageRow, now: string, incomplete?: 'deadline' | 'failed'): ResumeRespawn {
  let reason: ResumeRespawn['reason'] = 'holder-unverified';
  const leaseExpired = !incomplete && expired(row.lease_expires_at, now);
  if (leaseExpired && (row.ended || row.holderActive)) {
    reason = 'lease-expired';
  } else if (!incomplete && row.ended) {
    reason = 'session-ended';
  }
  return {
    taskId: row.id,
    agentId: row.claimed_by_agent,
    sessionId: row.claimed_by_session ?? '',
    reason,
    ...(canRestart(row, now, incomplete)
      ? { spawn: spawnCommand(row.id) }
      : { spawn: null, checkClaim: checkClaim(row.id) }),
    ...(reason === 'lease-expired' && row.holderActive ? { renewClaim: renewClaim(row.id) } : {}),
  };
}

/** Coverage of a keyset page. */
function pageCoverage(
  rows: readonly PageRow[],
  more: boolean,
  total: number,
  limit: number,
  revision: string,
): ResumeCoverage {
  const last = rows[rows.length - 1];
  return {
    total,
    returned: rows.length,
    limit,
    truncated: more,
    nextCursor:
      more && last
        ? encodeCursor([last.srank, last.prio, last.pos, last.created, last.id], revision)
        : null,
  };
}

/**
 * Compute the whole project board (`cleo resume`, T14919).
 *
 * Counts come from SQL aggregates over the whole store; rows only for the
 * returned keyset page (`limit`, `cursor`), which carries last evidence, local
 * branch heads, linked PRs and spawn commands. Each outside source (GitHub,
 * git worktrees, background jobs, owner questions) is read independently: one
 * that fails is named in `warnings` and the rest of the board still stands.
 *
 * @param projectRoot - Project root.
 * @param options - State filter, keyset paging, and whether to read the merge queue.
 * @returns The board.
 * @throws Error when `cursor` is not a cursor this function produced.
 * @example
 * ```ts
 * const board = await computeResumeBoard(root, { state: 'ready', limit: 20 });
 * const next = await computeResumeBoard(root, { state: 'ready', limit: 20, cursor: board.tasks.coverage.nextCursor ?? undefined });
 * ```
 */
export async function computeResumeBoard(
  projectRoot: string,
  options: ResumeBoardOptions = {},
): Promise<ResumeBoard> {
  return (await failOnLeaseRefusal(() => readResumeBoardSnapshot(projectRoot, options))).board;
}

/** Read one consistent board and retain the task keys needed to resize its page. */
async function readResumeBoardSnapshot(
  projectRoot: string,
  options: ResumeBoardOptions,
  budget?: number,
  prioritizeRecovery = false,
) {
  const warnings: string[] = [];
  const after = options.cursor ? decodeCursor(options.cursor, options) : undefined;
  if (options.gitPage === false && options.gitCursor !== undefined) {
    // @sync-invariant none:input-shape incompatible page options fail before recovery
    throw new Error('A Git cursor requires the Git page');
  }
  const gitAfter = options.gitCursor ? Buffer.from(options.gitCursor, 'base64url').toString() : '';
  if (
    options.gitCursor &&
    (!/^(?:0.+|1refs\/(?:heads|remotes)\/.+)$/s.test(gitAfter) ||
      Buffer.from(gitAfter).toString('base64url') !== options.gitCursor)
  ) {
    // @sync-invariant none:input-shape invalid Git page cursors never mutate the store
    throw new Error('not a Git cursor; pass git.coverage.nextCursor as --git-cursor');
  }
  const limit = Math.min(Math.max(options.limit ?? RESUME_DEFAULT_LIMIT, 1), RESUME_MAX_LIMIT);

  // Launch mail and Git reads immediately, overlapping with store open and module imports (T15265).
  // T14983: one count per initial board, never per task, page or budget retry.
  const mailPending =
    options.mbx === false || after || gitAfter
      ? undefined
      : import('./resume-mail.js')
          .then(({ readResumeMail }) => readResumeMail(projectRoot))
          .catch(() => {
            warnings.push('Project mail unavailable');
            return undefined;
          });
  // Supplied listings and cache reads can start immediately. Only a cold query needs the action IDs.
  const requested = Promise.withResolvers<number[]>();
  const listingStarted = options.reconcile ? new Date().toISOString() : undefined;
  const queuePending =
    options.prs !== false
      ? guarded<QueueSnapshot>(
          warnings,
          'merge queue',
          () =>
            readQueueSource(
              projectRoot,
              options.readMergeQueue,
              requested.promise,
              options.reconcile,
            ),
          {
            queue: {
              available: false,
              listing: 'unavailable',
              reason: 'GitHub could not be read',
              prs: [],
            },
            bodies: new Map(),
          },
        )
      : Promise.resolve<QueueSnapshot>({
          queue: { available: false, listing: 'disabled', reason: 'not read (--no-prs)', prs: [] },
          bodies: new Map(),
        });
  const gitModPromise = import('./resume-git.js');
  const checkouts = gitModPromise.then((m) => m.readResumeCheckouts(projectRoot));
  const refsPending =
    options.gitPage === false
      ? undefined
      : gitModPromise.then((m) => m.readResumeRefs(projectRoot));
  // Prevent unhandled rejections if store open or an earlier step aborts before Git is awaited.
  void checkouts.catch(() => undefined);
  void refsPending?.catch(() => undefined);

  const [
    accessor,
    { readResumeGit, attachResumePrs, unassessedResumeGit },
    { buildIntent, readHeadCommits, readMbxIntents, readTaskDecisions, waitOf, MBX_TASKS_MAX },
  ] = await Promise.all([
    getTaskAccessor(projectRoot),
    gitModPromise,
    import('./resume-intent.js'),
  ]);
  const db = nativeDb(projectRoot);
  const projectLesson = !after && !gitAfter ? currentProjectLesson(db) : undefined;
  if (projectLesson === null) warnings.push('Project lesson unavailable');

  const readLinkedPrs = (targetIds: readonly string[]) =>
    guarded<LinkedPr[]>(
      warnings,
      'linked PRs',
      async () => {
        if (targetIds.length === 0) return [];
        const { linkedPrsFor } = await import('../tasks/pr-link.js');
        return linkedPrsFor(projectRoot, targetIds);
      },
      [],
    );
  const hasWork = (row: PageRow) =>
    (row.state !== 'ready' && row.state !== 'proposed') || row.waiting_on !== null;
  const readMailbox = (
    targetIds: string[],
    deadline?: number,
  ): ReturnType<typeof readMbxIntents> =>
    options.mbx === false
      ? Promise.resolve({
          byTask: new Map<string, ResumeIntentEntry>(),
          warning: null,
          unavailable: false,
        })
      : guarded(
          warnings,
          'mbx threads',
          () => readMbxIntents(targetIds, options.readMbxIntent, projectRoot, deadline),
          { byTask: new Map<string, ResumeIntentEntry>(), warning: null, unavailable: true },
        );

  // Read the first page keyset from SQLite so AgentMBX, linked PRs and orphan
  // recovery launch immediately alongside the already-running Git reads.
  let now = claimClockNow();
  const project = readDeclaredProjectIdentity(projectRoot)?.projectId ?? projectRoot;
  function loadPage() {
    const result = readPage(db, now, { project, state: options.state, after, limit });
    if (after && encodeCursor(after, result.revision) !== options.cursor) {
      // @sync-invariant none:input-shape no continuation across different task orders
      throw new ResumeCursorStaleError(options);
    }
    return result;
  }
  let page = loadPage();
  let ids = page.rows.map((row) => row.id);

  // Start active/in-flight task mail immediately, independent of Git, linked PRs and
  // recovery, even when ready or proposed rows without a wait appear in the first ten.
  const earlyMbxIds = page.rows
    .filter(hasWork)
    .map((row) => row.id)
    .slice(0, MBX_TASKS_MAX);
  const earlyMailbox =
    earlyMbxIds.length > 0 && options.mbx !== false ? readMailbox(earlyMbxIds) : undefined;
  const initialLinkedPending = readLinkedPrs(ids);

  // T14996 / T15265: run orphan reconciliation asynchronously with its own deadline
  // and shared async worktree list so one slow orphan can never stall resume.
  let reconcileTimedOut = false;
  const reconcileDeadline = options.reconcileOptions?.deadline ?? Date.now() + 2000;
  const reconcilePending = options.reconcile
    ? guarded<ResumeRecovery | undefined>(
        warnings,
        'session recovery',
        async () => {
          const [{ reconcileOnResume }, { withDeadline }] = await Promise.all([
            import('./orphan-recovery.js'),
            import('../git/bounded-git.js'),
          ]);
          const result = await withDeadline(
            reconcileOnResume(projectRoot, {
              ...options.reconcileOptions,
              deadline: reconcileDeadline,
              checkouts: checkouts.then(
                (c) => c.checkouts,
                () => null,
              ),
              onDeadlineExceeded: () => {
                reconcileTimedOut = true;
              },
            }),
            reconcileDeadline,
          );
          if (typeof result === 'symbol') {
            reconcileTimedOut = true;
            // @sync-invariant none:local-only bounded recovery timeout degrades with a warning
            throw new Error('deadline exceeded');
          }
          return result;
        },
        undefined,
      )
    : Promise.resolve(undefined);

  const recovery = await reconcilePending;
  if (reconcileTimedOut && !warnings.includes('session recovery: deadline exceeded')) {
    warnings.push('session recovery: deadline exceeded');
  }
  // A timed-out pass can lose its result after a write or a concurrent renewal.
  // Read the counts, keyset and paused preview together again before offering work.
  const incomplete = reconcileTimedOut
    ? 'deadline'
    : options.reconcile && (!recovery || recovery.failed.length)
      ? 'failed'
      : undefined;
  const recoveryMutated =
    !!recovery &&
    (recovery.closed.length > 0 ||
      recovery.released.length > 0 ||
      (recovery.continued?.adopted.length ?? 0) > 0);
  let linked: LinkedPr[];
  if (recoveryMutated || incomplete) {
    now = claimClockNow();
    page = loadPage();
    ids = page.rows.map((row) => row.id);
    linked = await readLinkedPrs(ids);
  } else {
    linked = await initialLinkedPending;
  }

  // Task rows use the checkout map independently. Defer status and history until
  // the budget has selected the Git prefix, including on cursor reads (T15329).
  const inventoryRead = refsPending
    ? guarded(
        warnings,
        'worktrees',
        () =>
          readResumeGit(
            projectRoot,
            db,
            now,
            warnings,
            limit,
            gitAfter,
            checkouts,
            refsPending,
            budget !== undefined,
          ),
        null,
      )
    : null;
  // Overlap all local SQLite board queries with the already-running external reads.
  const decisionsRead = guarded(
    warnings,
    'decisions',
    () => readTaskDecisions(projectRoot, ids),
    new Map(),
  );
  const backgroundJobsRead = guarded(
    warnings,
    'background jobs',
    () => readStalledJobs(projectRoot, RESUME_SECTION_LIMIT, true),
    null,
  );
  const handoffs = readHandoffWindow(accessor);
  const continuityRead = guarded(
    warnings,
    'sessions',
    async () => readContinuity(accessor, await handoffs),
    [],
  );
  const [local, owner, projectHandoff, orphans, registered, unowned, { epics: epicRollups }] =
    await Promise.all([
      summarize(projectRoot, db, now, page, incomplete, BOARD_HOLD_BYTES),
      guarded<ResumeOwnerItem[]>(
        warnings,
        'owner questions',
        async () => {
          const { listOpenOwnerQuestions } = await import('../tasks/owner-ask.js');
          return listOpenOwnerQuestions(projectRoot);
        },
        [],
      ),
      // T14958: every workstream's newest handoff, so one ended worker never hides the rest.
      guarded<ProjectHandoff>(
        warnings,
        'project handoff',
        async () => aggregateProjectHandoff(accessor, await handoffs),
        { workstreams: [], nextSuggested: [], openBlockers: [], sessionsRead: 0, truncated: false },
      ),
      // T14996: orphaned sessions whose claims can still be adopted, and stopped registered jobs.
      guarded<ResumeOrphanSession[]>(
        warnings,
        'orphaned sessions',
        async () => {
          const { listOrphanSessions } = await import('./orphan-recovery.js');
          return listOrphanSessions(projectRoot);
        },
        [],
      ),
      readRegisteredJobs(projectRoot, warnings, 8192),
      // T14926: claims whose agent went offline past the threshold, with the one release command.
      guarded(
        warnings,
        'unowned claims',
        async () => {
          const { listUnownedClaims } = await import('../task-work/unowned-claims.js');
          return listUnownedClaims(projectRoot);
        },
        { thresholdMinutes: 0, items: [], reassign: 'cleo unclaim --unowned' },
      ),
      rollupEpics(db, accessor, now, project),
    ]);
  const { summary, bindings } = local;
  if (summary.crashedSessions || summary.unknownHolders) {
    if (options.mbx !== false) await nameLiveLead(projectRoot, summary);
    const { previewHeldWork } = await import('./orphan-recovery.js');
    Object.assign(summary, previewHeldWork(summary, 5));
  }
  const workstreams = selectHandoffWorkstreams(
    projectHandoff.workstreams,
    RESUME_SECTION_LIMIT,
    'resume',
    projectHandoff.workstreams.length ? (await handoffs).latestPrSessionId : undefined,
  );
  const continuity = await continuityRead;
  const actions =
    options.prs === true
      ? (await import('./resume-lead.js')).savedActionChecks(
          summary.projectAnchors.continuation?.latestNote,
          [...workstreams, ...continuity],
          !!bindings.found.handoff,
        )
      : undefined;
  const prIds = [...new Set([...bindings.heads.keys(), ...(actions?.ids ?? [])])];
  requested.resolve(prIds);
  if (registered.registeredJobs) summary.registeredJobs = registered.registeredJobs;
  const blockers = pageBlockers(db, ids);
  const epics = pageEpics(db, ids);
  let taskMemory: ResumeBoard['taskMemory'];
  if (!after && !gitAfter) {
    taskMemory = await guarded(
      warnings,
      'Task memory',
      async () => {
        const { readLiveFocus, resolveFocusSessionId } = await import('./focus-state-store.js');
        const focus = await readLiveFocus(
          accessor,
          await resolveFocusSessionId(projectRoot, { readOnly: true }),
          undefined,
          {
            adoptLegacy: false,
          },
        );
        const continuation = summary.projectAnchors.continuation?.task;
        const taskId = focus.currentTask ?? (continuation?.stateClass ? continuation.id : ids[0]);
        if (!taskId) return undefined;
        const epic =
          epics.get(taskId) ??
          (!ids.includes(taskId) ? pageEpics(db, [taskId]).get(taskId) : undefined);
        return readTaskMemoryPreview(db, taskId, epic);
      },
      undefined,
    );
  }
  const decisionOf = new Map(
    owner.flatMap((q): Array<[string, string]> => (q.taskId ? [[q.taskId, q.decisionId]] : [])),
  );

  const { byTask: branches, available: checkoutsAvailable } = await checkouts.then(
    ({ byTask }) => ({ byTask, available: true }),
    () => ({ byTask: new Map<string, ResumeBranch>(), available: false }),
  );
  if (!checkoutsAvailable && options.gitPage === false)
    warnings.push('Task branches unavailable: git worktree list failed');
  const linkedSet = new Set(linked.map((pr) => pr.taskId));
  const inFlight = page.rows
    .filter((row) => hasWork(row) || branches.has(row.id) || linkedSet.has(row.id))
    .map((row) => row.id);
  const inFlightSet = new Set(inFlight);
  const inFlightBranches = inFlight.flatMap((id) => {
    const branch = branches.get(id);
    return branch ? [{ id, branch }] : [];
  });
  const commitsRead = guarded(
    warnings,
    'branch commits',
    async () => {
      const { commits, unavailable } = await readHeadCommits(projectRoot, inFlightBranches);
      if (unavailable && !warnings.includes('git log unavailable for some task branches')) {
        warnings.push('git log unavailable for some task branches');
      }
      return commits;
    },
    new Map<string, HeadCommit>(),
  );
  const mbxRead = (async () => {
    if (options.mbx === false || inFlight.length === 0) {
      return { byTask: new Map<string, ResumeIntentEntry>(), warnings: [] as string[] };
    }
    const earlySet = new Set(earlyMbxIds);
    const missingIds = inFlight.filter((id) => !earlySet.has(id));
    const base: Awaited<ReturnType<typeof readMbxIntents>> = earlyMailbox
      ? await earlyMailbox
      : { byTask: new Map<string, ResumeIntentEntry>(), warning: null, unavailable: false };
    const byTask = new Map<string, ResumeIntentEntry>();
    for (const id of inFlight) {
      const hit = base.byTask.get(id);
      if (hit) byTask.set(id, hit);
    }
    const mbxWarnings: string[] = [];
    const pushWarning = (w: string | null) => {
      if (w && !mbxWarnings.includes(w)) mbxWarnings.push(w);
    };
    pushWarning(base.warning);
    const unchecked = (count: number, reason: string) =>
      pushWarning(
        `mbx threads: ${reason} with ${count} tasks unchecked. Retry with --limit ${MBX_TASKS_MAX} and follow the task cursor.`,
      );
    if (base.unavailable && !base.accessDenied) unchecked(inFlight.length, 'interrupted');
    // Only skip the follow-up fetch on a global mailbox outage; a non-fatal
    // warning (such as legacy AgentMBX scope limitations) must still read mail
    // for branch- or PR-backed ready and proposed tasks (T15265).
    const shouldFetchMissing =
      missingIds.length > 0 &&
      (!earlyMailbox || !base.unavailable || options.readMbxIntent !== undefined);
    if (shouldFetchMissing) {
      // AgentMBX accepts ten IDs per request. All follow-up batches share one deadline.
      const { withDeadline } = await import('../git/bounded-git.js');
      const deadline = Date.now() + 2000;
      for (let i = 0; i < missingIds.length; i += MBX_TASKS_MAX) {
        const extra =
          Date.now() >= deadline
            ? undefined
            : await withDeadline(
                readMailbox(missingIds.slice(i, i + MBX_TASKS_MAX), deadline),
                deadline,
              );
        if (!extra || typeof extra === 'symbol') {
          unchecked(missingIds.length - i, 'deadline exceeded');
          break;
        }
        pushWarning(extra.warning);
        if (extra.unavailable) {
          // Only a refused lease or grant invalidates the earlier authorized pages.
          if (extra.accessDenied) byTask.clear();
          else unchecked(missingIds.length - i, 'interrupted');
          break;
        }
        for (const [id, hit] of extra.byTask) byTask.set(id, hit);
      }
    }
    return { byTask, warnings: mbxWarnings };
  })();

  const [inventory, queueRead, jobPreview, commits, decisions, mbx, mail] = await Promise.all([
    inventoryRead,
    queuePending,
    backgroundJobsRead,
    commitsRead,
    decisionsRead,
    mbxRead,
    mailPending,
  ]);
  for (const warning of mbx.warnings) warnings.push(warning);
  const mergeQueue = queueRead.queue;
  const live = await queueEvidence(projectRoot, queueRead, prIds);
  summary.leadCheckpoint = checkpointEvidence(bindings, live, summary).age;
  await addNewCheckpoint(projectRoot, summary, bindings.found.handoff, live);
  actions?.apply(live?.states);
  const git =
    inventory?.git ??
    unassessedResumeGit(
      limit,
      options.gitPage === false
        ? 'Git page skipped (--no-git-page)'
        : (warnings.find((w) => w.startsWith('worktrees:')) ?? 'worktrees'),
    );
  const prBodiesOf = (taskId: string): Array<{ number: number; body: string; at: string | null }> =>
    mergeQueue.prs
      .filter(
        (pr) =>
          pr.tasks.includes(taskId) ||
          linked.some((l) => l.taskId === taskId && l.prNumber === pr.number),
      )
      .flatMap((pr) => {
        const body = queueRead.bodies.get(pr.number);
        // gh's open-PR read carries no edit time; a read time is not when it was written.
        return body === undefined ? [] : [{ number: pr.number, body, at: null }];
      });
  const ownerQuestionOf = new Map(
    owner.flatMap((q): Array<[string, ResumeOwnerItem]> => (q.taskId ? [[q.taskId, q]] : [])),
  );

  const items: ResumeTask[] = page.rows.map((row) => {
    const paused = row.state === 'paused' ? respawnOf(row, now, incomplete) : undefined;
    const isInFlight = inFlightSet.has(row.id);
    let intent: ResumeTask['intent'] = null;
    if (isInFlight || !checkoutsAvailable) {
      const built = buildIntent({
        notesJson: row.notes_json,
        commit: commits.get(row.id) ?? null,
        linkedPrs: linked.filter((pr) => pr.taskId === row.id),
        prBodies: prBodiesOf(row.id),
        ownerQuestion: ownerQuestionOf.get(row.id) ?? null,
        decisions: decisions.get(row.id) ?? [],
        mbx: mbx.byTask.get(row.id) ?? null,
      });
      // When the checkout listing failed we cannot tell which ready/proposed tasks
      // have a branch; keep any existing notes/intent instead of hiding them (T15265).
      intent = isInFlight || built.sources.length > 0 ? built : null;
    }
    return {
      id: row.id,
      title: row.title,
      type: row.type,
      priority: row.priority,
      status: row.status,
      stateClass: row.state,
      parentId: row.parent_id,
      epicId: epics.get(row.id) ?? null,
      blockingDependencies: blockers.get(row.id) ?? [],
      blockedReason: row.blocked_by,
      waitingOnOwner: row.state === 'waiting-on-owner' || decisionOf.has(row.id),
      ownerDecisionId: decisionOf.get(row.id) ?? null,
      waitingOn: row.waiting_on,
      wait: waitOf(row.waiting_on, row.waiting_for, row.waiting_until, now),
      intent,
      decisions: decisions.get(row.id) ?? [],
      claim: row.claimed_by_session
        ? {
            agentId: row.claimed_by_agent,
            sessionId: row.claimed_by_session,
            leaseExpiresAt: row.lease_expires_at ?? '',
            live: row.state === 'active',
          }
        : null,
      lastEvidence: lastEvidenceOf(parseVerification(row.verification_json)),
      branch: branches.get(row.id) ?? null,
      linkedPrs: linked.filter((pr) => pr.taskId === row.id),
      spawn: row.state === 'ready' ? spawnCommand(row.id) : (paused?.spawn ?? null),
      ...(paused && { pauseReason: paused.reason }),
      ...(paused?.checkClaim && { checkClaim: paused.checkClaim }),
      ...(paused?.renewClaim && { renewClaim: paused.renewClaim }),
    };
  });

  const respawn = page.paused
    .slice(0, RESUME_SECTION_LIMIT)
    .map((row) => respawnOf(row, now, incomplete));
  const cap = (total: number, returned: number, full: string): ResumeSectionCap => ({
    total,
    returned,
    truncated: total > returned,
    full,
  });
  const { briefingRecoveryCommand } = await import('./briefing-recovery.js');
  const cut = handoffCuts(projectHandoff.workstreams, workstreams, projectHandoff.cut);
  const sections: ResumeBoard['sections'] = {
    ...(jobPreview?.total
      ? {
          backgroundJobs: {
            ...cap(jobPreview.total, jobPreview.backgroundJobs.length, 'cleo resume --jobs'),
            stale: jobPreview.stale,
            ...(jobPreview.staleOperation ? { staleOperation: jobPreview.staleOperation } : {}),
            mcp: 'cleo_session_board {"jobs":true}',
          },
        }
      : {}),
    epics: cap(
      epicRollups.coverage.total,
      epicRollups.items.length,
      epicRollups.coverage.nextCursor
        ? `cleo session board --cursor ${epicRollups.coverage.nextCursor}`
        : 'cleo session board',
    ),
    respawn: cap(summary.open.paused, respawn.length, 'cleo resume --state paused --limit 500'),
    unowned: cap(
      unowned.items.length,
      Math.min(unowned.items.length, RESUME_SECTION_LIMIT),
      'cleo unclaim --unowned --dry-run',
    ),
    projectHandoff: cap(
      projectHandoff.workstreams.length,
      workstreams.length,
      briefingRecoveryCommand('projectHandoff', { full: true }),
    ),
  };
  const matched = options.state
    ? summary.open[options.state]
    : Object.values(summary.open).reduce((sum, n) => sum + n, 0);

  const board: ResumeBoard = {
    generatedAt: new Date().toISOString(),
    ...(await (await import('./role-guard.js')).duplicateSessions(projectRoot)),
    // Before the long sections: budget truncation drops keys from the end, so the
    // pointers to each full view outlive the rows they stand for.
    sections,
    ...(owner.length > 0 && {
      pendingQuestions: pendingOwnerQuestions(owner.map((q) => q.decisionId)),
    }),
    ...(projectLesson && { projectLesson }),
    ...(taskMemory && { taskMemory }),
    summary,
    ...(registered.harnessJobs && { harnessJobs: registered.harnessJobs }),
    ...(mail && { mail }),
    tasks: { coverage: pageCoverage(page.rows, page.more, matched, limit, page.revision), items },
    epics: epicRollups,
    git,
    mergeQueue,
    ownerInput: owner,
    backgroundJobs: jobPreview?.backgroundJobs ?? [],
    stoppedJobs: registered.stoppedJobs,
    orphans,
    ...(recovery ? { recovery } : {}),
    respawn,
    unowned: recoveryClaims(unowned, now, !!incomplete, RESUME_SECTION_LIMIT),
    spawnCommands: [
      ...respawn.flatMap((r) => (r.spawn ? [r.spawn] : [])),
      ...page.ready.map(spawnCommand),
    ].slice(0, 20),
    continuity,
    projectHandoff: {
      ...projectHandoff,
      ...(cut && { cut, truncated: true, full: sections.projectHandoff.full }),
      workstreams,
    },
    warnings,
  };
  if (queueRead.finish) {
    // If a large default page needs resizing, keep the already listed PR heads
    // without waiting for a second pass over CI, reviews and migrations.
    const preview = budget === undefined ? undefined : await fitResumeBoard(board, budget);
    const needed =
      !preview ||
      (prioritizeRecovery
        ? preview.withinBudget && !!preview.board.mergeQueue && !!preview.board.projectHandoff
        : !preview.withinBudget || !!preview.board.git || !!preview.board.mergeQueue);
    const finish = queueRead.finish;
    board.mergeQueue = await guarded(warnings, 'merge queue', () => finish(needed), mergeQueue);
    if (!needed && prioritizeRecovery && !board.mergeQueue.available && !board.mergeQueue.reason) {
      board.mergeQueue = {
        ...board.mergeQueue,
        reason: 'PR list only. Run cleo resume --limit 1 for review and CI checks.',
      };
      warnings.push(`merge queue: ${board.mergeQueue.reason}`);
    }
  }
  if (
    options.prs !== false &&
    !board.mergeQueue.available &&
    !warnings.some((w) => w.startsWith('merge queue:'))
  )
    warnings.push(
      board.mergeQueue.listing === 'live' || board.mergeQueue.listing === 'cached'
        ? 'merge queue: checks unavailable. Use PRs for navigation only. See mergeQueue.reason.'
        : board.mergeQueue.listing === 'unavailable'
          ? 'merge queue: open PRs unavailable. Check GitHub before assuming the queue is empty.'
          : `merge queue: ${board.mergeQueue.reason ?? 'GitHub unavailable'}`,
    );
  // T15290: a full page and unavailable checks are independent. Append this
  // only after checking whether the reader already reported a failure.
  if (board.mergeQueue.possiblyTruncated)
    warnings.push(
      `merge queue: listing reached ${board.mergeQueue.prs.length} open PRs. More may exist. Check GitHub before planning merge order.`,
    );
  if (board.mergeQueue.available && board.mergeQueue.prs.some((pr) => pr.action === 'retry'))
    warnings.push('merge queue: some PR checks unavailable');
  if (board.mergeQueue.migrationsUnread || board.mergeQueue.prs.some((pr) => pr.migrationsUnread))
    warnings.push('merge queue: GitHub migration data unavailable');
  attachResumePrs(git, board.mergeQueue);
  if (board.mergeQueue.available && !board.mergeQueue.possiblyTruncated) {
    const { deriveMergeOrder } = await import('./resume-merge-order.js');
    board.mergeQueue = {
      ...board.mergeQueue,
      order: deriveMergeOrder(
        board.mergeQueue,
        pageBlockers(db, [...new Set(board.mergeQueue.prs.flatMap((pr) => pr.tasks))]),
      ),
    };
  }
  // Never mix an explicitly overridden repository with project-owned history.
  const listing = board.mergeQueue.listing;
  if (
    !process.env.GH_REPO &&
    (listing === 'unavailable' || (listingStarted && listing === 'live'))
  ) {
    const lastSeen = await guarded(
      warnings,
      'PR history',
      async () => {
        const { resumeQueueHistory } = await import('./resume-merge-order.js');
        return resumeQueueHistory(accessor, board.mergeQueue, listingStarted);
      },
      undefined,
    );
    if (lastSeen) {
      board.mergeQueue = { ...board.mergeQueue, lastSeen };
      warnings.push(
        `Historical PR heads at mergeQueue.lastSeen (${lastSeen.observedAt}). If withheld, run cleo resume --limit 1. Verify live heads and holds before acting.`,
      );
    }
  }
  return {
    board,
    rows: page.rows,
    more: page.more,
    revision: page.revision,
    assess: inventory?.assess,
    refreshWarnings: inventory?.refreshWarnings,
  };
}

/**
 * Read and fit one resume snapshot, reducing only its in-memory task and Git
 * pages when necessary. Budget retries never repeat mailbox, Git, decision or
 * recovery work, and each smaller page retains its own continuation cursor.
 *
 * @param projectRoot - Project whose board is being resumed.
 * @param options - Task and Git page selection and optional source readers.
 * @param tokenBudget - Explicit ceiling for task-first fitting. Default resumes prioritize recovery.
 * @returns The fitted board, or a failed fit when one row still exceeds the ceiling.
 */
export async function computeFittedResumeBoard(
  projectRoot: string,
  options: ResumeBoardOptions = {},
  tokenBudget?: number,
): Promise<ResumeBudgetFit> {
  const budget = tokenBudget ?? RESUME_TOKEN_CEILING;
  // A caller specifying a page or budget is asking for task coverage first.
  const prioritizeRecovery =
    tokenBudget === undefined &&
    options.limit === undefined &&
    !options.cursor &&
    !options.gitCursor;
  const { board, rows, more, revision, assess, refreshWarnings } = await failOnLeaseRefusal(() =>
    readResumeBoardSnapshot(projectRoot, options, budget, prioritizeRecovery),
  );
  const { resizeResumeGitPage, attachResumePrs, unassessedResumeGit } = await import(
    './resume-git.js'
  );
  let limit = board.tasks.coverage.limit;
  let page = board;
  let result = await fitResumeBoard(page, budget);
  // A smaller page is useful on a cold start even when truncation technically
  // succeeded. Keep explicit page requests and never repeat source reads.
  const incomplete = (page: ResumeBudgetFit) =>
    !page.withinBudget ||
    (prioritizeRecovery &&
      (!page.board.git ||
        !page.board.mergeQueue ||
        !page.board.projectHandoff ||
        !page.board.spawnCommands ||
        !page.board.respawn));
  async function shrinkToFit() {
    while (incomplete(result) && limit > 1) {
      limit = Math.max(1, Math.floor(limit / 2));
      const retained = rows.slice(0, limit);
      page = {
        ...board,
        tasks: {
          items: board.tasks.items.slice(0, limit),
          coverage: pageCoverage(
            retained,
            more || retained.length < rows.length,
            board.tasks.coverage.total,
            limit,
            revision,
          ),
        },
        git: resizeResumeGitPage(page.git, limit),
      };
      refreshWarnings?.(page.git);
      result = await fitResumeBoard(page, budget);
    }
  }
  await shrinkToFit();
  if (assess && result.board.git) {
    // Dirty checkouts, anomalies and diagnostics can change the encoded size.
    // Refit the assessed prefix in memory, never repeating any status probe.
    const git = await guarded(board.warnings, 'worktrees', () => assess(limit), null);
    if (git) attachResumePrs(git, board.mergeQueue);
    page.git = git ?? unassessedResumeGit(limit, board.warnings.at(-1) ?? 'worktrees');
    result = await fitResumeBoard(page, budget);
    await shrinkToFit();
  }
  // Pre-budget preview counts cannot claim that a withheld row was served.
  if (result.board.sections && result.board._withheld) {
    for (const [key, section] of Object.entries(result.board.sections)) {
      if (Object.hasOwn(result.board._withheld, key) && !Object.hasOwn(result.board, key)) {
        section.returned = 0;
        section.truncated = section.total > 0;
      }
    }
  }
  return result;
}

/**
 * Fit a board to a token ceiling in truncate mode (T14994): over it, trailing
 * sections are withheld and named (`_truncated`, `_truncatedFields`,
 * `_withheld`); `tasks` and the other truth fields never are. The LAFS engine
 * and the truth-field list load only here, so the briefing's summary path
 * never pays for them.
 *
 * @param board - The board from {@link computeResumeBoard}.
 * @param budget - The ceiling in tokens (default {@link RESUME_TOKEN_CEILING}).
 * @returns The board as it fits, with the estimate and whether it was cut.
 * @example
 * ```ts
 * const fit = await fitResumeBoard(await computeResumeBoard(root));
 * if (!fit.withinBudget) { /* ask for a smaller page *\/ }
 * ```
 */
export async function fitResumeBoard(
  board: ResumeBoard,
  budget: number = RESUME_TOKEN_CEILING,
): Promise<ResumeBudgetFit> {
  const { applyBudgetEnforcement } = await import('@cleocode/lafs/budgetEnforcement');
  const { MVI_TRUTH_FIELDS, capEnvelopeData } = await import('../dispatch/mvi-projection.js');
  // Preserve the declared entry point and totals even when diagnostics alone
  // are bigger than the board. This policy belongs to resume, not every op.
  const fullView = 'cleo briefing inject --section resume';
  const cut = capEnvelopeData(
    { resume: board.summary },
    { fullView, capBytes: Math.max(8192, budget) },
  );
  const summary =
    cut.capped && cut.data && typeof cut.data === 'object' && 'resume' in cut.data
      ? { ...(cut.data.resume as ResumeSummary), next: fullView }
      : board.summary;
  const warnBytes = Buffer.byteLength(JSON.stringify(board.warnings));
  const warnings =
    warnBytes > Math.max(4096, budget)
      ? [
          ...board.warnings.slice(0, 5).map((w) => (w.length > 300 ? w.slice(0, 300) + '…' : w)),
          `Diagnostics shortened (${board.warnings.length} warnings). Inspect the affected sources before acting.`,
        ]
      : board.warnings;
  const withheld: Record<string, number> = {};
  if (summary !== board.summary)
    withheld['summary'] = Buffer.byteLength(JSON.stringify(board.summary));
  if (warnings !== board.warnings) withheld['warnings'] = warnBytes;
  const trimmed = Object.keys(withheld);
  const result = applyBudgetEnforcement(
    {
      $schema: 'https://lafs.dev/schemas/v1/envelope.schema.json',
      _meta: {
        specVersion: '1.2.3',
        schemaVersion: '2026.2.1',
        timestamp: board.generatedAt,
        operation: 'resume.board',
        requestId: 'resume-budget',
        transport: 'cli',
        strict: true,
        mvi: 'standard',
        contextVersion: 1,
      },
      success: true,
      result: {
        ...board,
        summary,
        warnings,
        ...(trimmed.length
          ? { _withheld: withheld, _truncated: true, _truncatedFields: trimmed }
          : {}),
      },
    },
    budget,
    // Resize the task page before dropping epic rows advertised by sections.epics.
    {
      truncateOnExceed: true,
      requiredFields: [...MVI_TRUTH_FIELDS, 'sections', 'summary', 'epics'],
    },
  );
  return {
    board: (result.envelope.result ?? board) as ResumeBudgetFit['board'],
    budget,
    estimatedTokens: result.estimatedTokens,
    withinBudget: result.withinBudget,
    truncated: result.truncated || trimmed.length > 0,
  };
}
