/**
 * SSE Live Synapses stream endpoint.
 *
 * GET /api/brain/stream
 *   → text/event-stream
 *
 * Emits `BrainStreamEvent` objects encoded as `data: <JSON>\n\n`.
 *
 * Event types:
 *   hello          — sent immediately on connect
 *   heartbeat      — sent every 30 s (prevents proxy/client timeout)
 *   node.create    — new row in brain_observations
 *   edge.strengthen — brain_page_edges weight updated
 *   task.status    — tasks row status changed
 *   message.send   — new row in conduit messages
 *
 * Polling uses a per-source watermark (`last_seen_id` or `last_seen_ts`)
 * so already-delivered rows are never replayed.
 *
 * The stream self-terminates when the client disconnects (AbortSignal).
 *
 * @see packages/brain/src/types.ts — BrainStreamEvent
 */

import type { BrainNode, BrainStreamEvent } from '@cleocode/brain';
import { derivedStatusSqlAt } from '@cleocode/core/store/task-claim';
import { createSseStream, encodeSseFrame, SSE_HEADERS } from '@cleocode/runtime/gateway/http';
import { closeDbHandle, getBrainDb, getConduitDb, getTasksDb } from '$lib/server/db/connections.js';
import type { ProjectContext } from '$lib/server/project-context.js';
import type { RequestHandler } from './$types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** How often (ms) to poll source tables for new rows. */
const POLL_INTERVAL_MS = 1_000;

/** How often (ms) to send a heartbeat to prevent connection drop. */
const HEARTBEAT_INTERVAL_MS = 30_000;

/** Max chars for message preview in message.send events. */
const MESSAGE_PREVIEW_LEN = 120;

// ---------------------------------------------------------------------------
// Row types (internal — brain, tasks, conduit)
// ---------------------------------------------------------------------------

/** Raw row from brain_observations returned by the change-detection query. */
interface ObsRow {
  id: string;
  title: string;
  quality_score: number | null;
  memory_tier: string | null;
  created_at: string;
  source_session_id: string | null;
}

/** Raw row from brain_page_edges returned by the weight-update query. */
interface EdgeRow {
  from_id: string;
  to_id: string;
  edge_type: string;
  weight: number;
  updated_at: string | null;
}

/** Raw row from tasks returned by the status-change query. */
interface TaskRow {
  id: string;
  status: string;
  updated_at: string | null;
}

/** Raw row from conduit messages returned by the INSERT-detection query. */
interface MsgRow {
  id: string;
  content: string;
  from_agent_id: string | null;
  to_agent_id: string | null;
  /** Canonical TEXT ISO-8601 (T11578 · AC4 — `conduit_messages.created_at`). */
  created_at: string;
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

/**
 * Serialises a `BrainStreamEvent` to the `data: …\n\n` SSE wire format.
 *
 * Delegates to the shared `encodeSseFrame` primitive from the gateway HTTP
 * adapter (R3-T6 · T11450) so this Studio stream and every gateway-routed SSE
 * stream share one tested encoder. A `data:`-only frame (no `event:` field) is
 * byte-identical to the prior handwritten `data: <json>\n\n` form, preserving
 * the observable wire exactly.
 *
 * @param event - The event to encode.
 * @returns SSE-formatted string ready for the stream.
 */
function sseEncode(event: BrainStreamEvent): string {
  return encodeSseFrame({ data: event });
}

// ---------------------------------------------------------------------------
// Watermark state (per-connection)
// ---------------------------------------------------------------------------

interface WatermarkState {
  /** Highest brain_observations rowid seen so far. */
  lastObsRowid: number;
  /**
   * Snapshot of brain_page_edges weights seen at connection open.
   * Key: `from_id|to_id`, value: last-known weight.
   */
  edgeWeights: Map<string, number>;
  /** Highest tasks rowid seen so far (for status-change detection). */
  lastTaskRowid: number;
  /** Last-known status per task id. */
  taskStatuses: Map<string, string>;
  /** Highest conduit messages rowid seen so far. */
  lastMsgRowid: number;
}

/**
 * Initialises watermarks from the current state of all source tables.
 * This prevents replaying historical rows when a client first connects.
 *
 * @param ctx - Active project context for resolving per-project DB paths.
 * @returns Initial watermark state.
 */
function initWatermarks(ctx: ProjectContext): WatermarkState {
  const state: WatermarkState = {
    lastObsRowid: 0,
    edgeWeights: new Map(),
    lastTaskRowid: 0,
    taskStatuses: new Map(),
    lastMsgRowid: 0,
  };

  let brainDb: ReturnType<typeof getBrainDb> = null;
  try {
    brainDb = getBrainDb(ctx);
    if (brainDb) {
      // Highest rowid in brain_observations
      const obsMax = brainDb
        .prepare('SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM brain_observations')
        .get() as { max_rowid: number } | undefined;
      state.lastObsRowid = obsMax?.max_rowid ?? 0;

      // Snapshot all current edge weights
      const edges = brainDb
        .prepare('SELECT from_id, to_id, edge_type, weight FROM brain_page_edges')
        .all() as Array<{ from_id: string; to_id: string; edge_type: string; weight: number }>;
      for (const e of edges) {
        state.edgeWeights.set(JSON.stringify([e.from_id, e.to_id, e.edge_type]), e.weight);
      }
    }
  } catch {
    // DB absent — watermarks stay at 0 / empty
  } finally {
    closeDbHandle(brainDb);
  }

  let tasksDb: ReturnType<typeof getTasksDb> = null;
  try {
    tasksDb = getTasksDb(ctx);
    if (tasksDb) {
      // Highest rowid in tasks
      const taskMax = tasksDb
        .prepare('SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM tasks_tasks')
        .get() as { max_rowid: number } | undefined;
      state.lastTaskRowid = taskMax?.max_rowid ?? 0;

      // Snapshot current statuses for rowids we've already seen
      const statusSql = `SELECT id, ${derivedStatusSqlAt()} AS status FROM tasks_tasks`;
      const rows = tasksDb.prepare(statusSql).all() as Array<{
        id: string;
        status: string;
      }>;
      for (const r of rows) {
        state.taskStatuses.set(r.id, r.status);
      }
    }
  } catch {
    // DB absent
  } finally {
    closeDbHandle(tasksDb);
  }

  let conduitDb: ReturnType<typeof getConduitDb> = null;
  try {
    conduitDb = getConduitDb(ctx);
    if (conduitDb) {
      const msgMax = conduitDb
        .prepare('SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM conduit_messages')
        .get() as { max_rowid: number } | undefined;
      state.lastMsgRowid = msgMax?.max_rowid ?? 0;
    }
  } catch {
    // DB absent
  } finally {
    closeDbHandle(conduitDb);
  }

  return state;
}

// ---------------------------------------------------------------------------
// Per-poll event detection
// ---------------------------------------------------------------------------

/**
 * Checks brain_observations for rows inserted since the last poll.
 *
 * @param state - Current watermark state (mutated on new rows).
 * @param ctx - Active project context for resolving brain.db path.
 * @returns Array of `node.create` events to emit.
 */
function detectNewObservations(state: WatermarkState, ctx: ProjectContext): BrainStreamEvent[] {
  const events: BrainStreamEvent[] = [];
  let db: ReturnType<typeof getBrainDb> = null;
  try {
    db = getBrainDb(ctx);
    if (!db) return events;

    const rows = db
      .prepare(
        `SELECT rowid, id, title, quality_score, memory_tier, created_at, source_session_id
         FROM brain_observations
         WHERE rowid > ?
         ORDER BY rowid ASC`,
      )
      .all(state.lastObsRowid) as Array<ObsRow & { rowid: number }>;

    for (const row of rows) {
      state.lastObsRowid = row.rowid;
      const node: BrainNode = {
        id: `brain:${row.id}`,
        kind: 'observation',
        substrate: 'brain',
        label: row.title,
        weight: row.quality_score ?? undefined,
        createdAt: row.created_at,
        meta: {
          memory_tier: row.memory_tier,
          created_at: row.created_at,
          source_session_id: row.source_session_id,
        },
      };
      events.push({ type: 'node.create', node, ts: new Date().toISOString() });
    }
  } catch {
    // DB unavailable — skip this poll cycle
  } finally {
    closeDbHandle(db);
  }
  return events;
}

/**
 * Checks brain_page_edges for rows whose weight changed since last poll.
 *
 * Compares against the in-memory weight snapshot. Both newly added edges
 * (not in snapshot) and existing edges with a changed weight are emitted.
 *
 * @param state - Current watermark state (mutated on weight changes).
 * @param ctx - Active project context for resolving brain.db path.
 * @returns Array of `edge.strengthen` events to emit.
 */
function detectEdgeWeightChanges(state: WatermarkState, ctx: ProjectContext): BrainStreamEvent[] {
  const events: BrainStreamEvent[] = [];
  let db: ReturnType<typeof getBrainDb> = null;
  try {
    db = getBrainDb(ctx);
    if (!db) return events;

    const rows = db
      .prepare(
        `SELECT from_id, to_id, edge_type, weight, updated_at
         FROM brain_page_edges`,
      )
      .all() as EdgeRow[];

    for (const row of rows) {
      const key = JSON.stringify([row.from_id, row.to_id, row.edge_type]);
      const prevWeight = state.edgeWeights.get(key);
      if (prevWeight === undefined || prevWeight !== row.weight) {
        state.edgeWeights.set(key, row.weight);
        // Only emit if this is a real change (i.e. not first snapshot)
        if (prevWeight !== undefined) {
          events.push({
            type: 'edge.strengthen',
            fromId: `brain:${row.from_id}`,
            toId: `brain:${row.to_id}`,
            edgeType: row.edge_type,
            weight: row.weight,
            ts: new Date().toISOString(),
          });
        }
      }
    }
  } catch {
    // DB unavailable — skip
  } finally {
    closeDbHandle(db);
  }
  return events;
}

/**
 * Checks the tasks table for rows whose status changed since last poll.
 *
 * Uses rowid watermark to detect new tasks, then status-map diff for
 * tasks already seen.
 *
 * @param state - Current watermark state (mutated on changes).
 * @param ctx - Active project context for resolving tasks.db path.
 * @returns Array of `task.status` events to emit.
 */
function detectTaskStatusChanges(state: WatermarkState, ctx: ProjectContext): BrainStreamEvent[] {
  const events: BrainStreamEvent[] = [];
  let db: ReturnType<typeof getTasksDb> = null;
  try {
    db = getTasksDb(ctx);
    if (!db) return events;

    // Check for new tasks inserted after our watermark
    const newRows = db
      .prepare(
        `SELECT rowid, id, ${derivedStatusSqlAt()} AS status, updated_at
         FROM tasks_tasks
         WHERE rowid > ?
         ORDER BY rowid ASC`,
      )
      .all(state.lastTaskRowid) as Array<TaskRow & { rowid: number }>;

    for (const row of newRows) {
      state.lastTaskRowid = row.rowid;
      state.taskStatuses.set(row.id, row.status);
      events.push({
        type: 'task.status',
        taskId: row.id,
        status: row.status,
        ts: new Date().toISOString(),
      });
    }

    // Check existing tasks for status changes (updates don't change rowid)
    if (state.taskStatuses.size > 0) {
      const ids = [...state.taskStatuses.keys()];
      const placeholders = ids.map(() => '?').join(',');
      const existingRows = db
        .prepare(
          `SELECT id, ${derivedStatusSqlAt()} AS status FROM tasks_tasks WHERE id IN (${placeholders})`,
        )
        .all(...ids) as Array<{ id: string; status: string }>;

      for (const row of existingRows) {
        const prev = state.taskStatuses.get(row.id);
        if (prev !== undefined && prev !== row.status) {
          state.taskStatuses.set(row.id, row.status);
          events.push({
            type: 'task.status',
            taskId: row.id,
            status: row.status,
            ts: new Date().toISOString(),
          });
        }
      }
    }
  } catch {
    // DB unavailable — skip
  } finally {
    closeDbHandle(db);
  }
  return events;
}

/**
 * Checks conduit messages for rows inserted since the last poll.
 *
 * @param state - Current watermark state (mutated on new rows).
 * @param ctx - Active project context for resolving project cleo.db path.
 * @returns Array of `message.send` events to emit.
 */
function detectNewMessages(state: WatermarkState, ctx: ProjectContext): BrainStreamEvent[] {
  const events: BrainStreamEvent[] = [];
  let db: ReturnType<typeof getConduitDb> = null;
  try {
    db = getConduitDb(ctx);
    if (!db) return events;

    const rows = db
      .prepare(
        `SELECT rowid, id, content, from_agent_id, to_agent_id, created_at
         FROM conduit_messages
         WHERE rowid > ?
         ORDER BY rowid ASC`,
      )
      .all(state.lastMsgRowid) as Array<MsgRow & { rowid: number }>;

    for (const row of rows) {
      state.lastMsgRowid = row.rowid;
      const preview =
        row.content.length > MESSAGE_PREVIEW_LEN
          ? `${row.content.slice(0, MESSAGE_PREVIEW_LEN)}…`
          : row.content;
      events.push({
        type: 'message.send',
        messageId: row.id,
        fromAgentId: row.from_agent_id ?? '',
        toAgentId: row.to_agent_id ?? '',
        preview,
        ts: new Date().toISOString(),
      });
    }
  } catch {
    // DB unavailable — skip
  } finally {
    closeDbHandle(db);
  }
  return events;
}

// ---------------------------------------------------------------------------
// SvelteKit GET handler
// ---------------------------------------------------------------------------

export const GET: RequestHandler = ({ locals, request }) => {
  const signal = request.signal;
  const projectCtx = locals.projectCtx;

  // Route the stream lifecycle through the shared gateway HTTP SSE primitive
  // (R3-T6 · T11450). The observable wire is unchanged: every frame is emitted
  // via `sseEncode` (→ `encodeSseFrame`), producing the same `data: <json>\n\n`
  // bytes in the same order (hello first, then heartbeat/poll frames). The
  // builder owns abort-on-disconnect + run-once teardown.
  const stream = createSseStream((emitter) => {
    /** Emit one BrainStreamEvent on the wire (drops after close, never throws). */
    function emit(event: BrainStreamEvent): void {
      emitter.sendRaw(sseEncode(event));
    }

    // Initialise per-connection watermarks
    const watermarks = initWatermarks(projectCtx);

    // Send hello immediately
    emit({ type: 'hello', ts: new Date().toISOString() });

    // ---------------------------------------------------------------------------
    // Heartbeat timer
    // ---------------------------------------------------------------------------
    const heartbeatTimer = setInterval(() => {
      if (emitter.closed) {
        clearInterval(heartbeatTimer);
        return;
      }
      emit({ type: 'heartbeat', ts: new Date().toISOString() });
    }, HEARTBEAT_INTERVAL_MS);

    // ---------------------------------------------------------------------------
    // Poll timer
    // ---------------------------------------------------------------------------
    const pollTimer = setInterval(() => {
      if (emitter.closed) {
        clearInterval(pollTimer);
        return;
      }

      const events: BrainStreamEvent[] = [
        ...detectNewObservations(watermarks, projectCtx),
        ...detectEdgeWeightChanges(watermarks, projectCtx),
        ...detectTaskStatusChanges(watermarks, projectCtx),
        ...detectNewMessages(watermarks, projectCtx),
      ];

      for (const event of events) {
        if (emitter.closed) break;
        emit(event);
      }
    }, POLL_INTERVAL_MS);

    // Teardown: clear timers when the stream ends (client disconnect / close).
    return () => {
      clearInterval(heartbeatTimer);
      clearInterval(pollTimer);
    };
  }, signal);

  return new Response(stream, { headers: { ...SSE_HEADERS } });
};
