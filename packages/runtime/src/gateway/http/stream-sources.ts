/**
 * Streaming-operation source adapters for the gateway HTTP/SSE transport (T11921).
 *
 * A streaming operation (`OperationDef.streaming === true`, served as
 * `GET /v1/<domain>/<operation>`) needs a *producer*: an async source that tails
 * an event origin (the agent/worker/board lifecycle bus) and feeds
 * {@link GatewayStreamEvent} frames into the shared, abort-safe
 * {@link createSseStream} builder. This module owns ONLY that producer concern —
 * the wire encoding + stream lifecycle live in `./sse.ts`, and the route parsing
 * lives in `./listen.ts`.
 *
 * The runtime is deliberately DB-free (the runtime invariant — no drizzle, no
 * `@cleocode/cleo`), so a source here MUST NOT open a store directly. Instead the
 * listener resolves a source by `<domain>.<operation>` key from the
 * {@link STREAM_SOURCES} registry; an embedder that owns a richer origin (the
 * daemon, a SvelteKit route) can inject its own source into the listener at
 * boot. The default source shipped here is a bounded tick/heartbeat producer that
 * proves the pipe end-to-end without reaching across the package boundary — and
 * is exactly what the in-process test exercises.
 *
 * Secrets never touch the wire: a source emits only the public lifecycle payload
 * it is handed; credential resolution (if any) happens server-side before the
 * frame is built, exactly as it does for a unary dispatch.
 *
 * @packageDocumentation
 * @module @cleocode/runtime/gateway/http/stream-sources
 *
 * @task T11921
 * @epic T11769
 * @saga T10400
 */

import type { SseEmitter } from './sse.js';

/** Default interval (ms) between emitted stream frames — the keepalive cadence. */
const DEFAULT_TICK_INTERVAL_MS = 1000;

/** Hard upper bound on emitted frames so an unbounded `ticks` cannot run forever. */
const MAX_TICKS = 86_400;

interface ChangeCursor {
  /** Null means the batch exceeds the client's remaining capacity. */
  changes(limit: number): Record<string, string>[] | null;
  close(): void;
}

/**
 * The bind coordinates a {@link GatewayStreamSource} receives: the resolved
 * `(domain, operation)` of the streaming route, the already-validated request
 * params, and the request id (so emitted frames correlate back to the origin
 * request).
 */
export interface StreamSourceContext {
  /** Bound by the server. An absent origin keeps standalone heartbeat support. */
  projectEvents?: {
    readonly projectId: string | null;
    matchesProject?(id: string): boolean;
    open(domain: string, root: string | null, taskId?: string): ChangeCursor;
  };
  /** The canonical domain segment of the streaming route. */
  domain: string;
  /** The operation segment of the streaming route. */
  operation: string;
  /** The decoded query params for the streaming request. */
  params: Record<string, unknown>;
  /** The request id stamped on every emitted {@link GatewayStreamEvent}. */
  requestId: string;
}

/**
 * A teardown callback a {@link GatewayStreamSource} MAY return; invoked exactly
 * once when the stream ends (client disconnect, terminal frame, completion).
 */
export type StreamSourceTeardown = () => void;

/**
 * A producer for one streaming operation. Receives an {@link SseEmitter}
 * (`sendStreamEvent` emits one canonical {@link GatewayStreamEvent}) plus the
 * resolved {@link StreamSourceContext}, and MAY return a teardown callback.
 *
 * The source is started synchronously inside the stream builder, mirroring the
 * Studio SSE endpoints; it may push frames immediately and/or schedule async
 * work. It MUST drop frames once `emitter.closed` is true (the emitter already
 * guards this) and MUST clean up timers/listeners in its teardown so a client
 * disconnect closes the stream leak-free.
 */
export type GatewayStreamSource = (
  emitter: SseEmitter,
  context: StreamSourceContext,
) => StreamSourceTeardown | undefined;

/**
 * Coerce a `ticks` param into a bounded, non-negative integer frame budget.
 *
 * `undefined` / non-finite → open-ended (`Infinity`, capped at {@link MAX_TICKS}
 * worth of timer fires); a finite value is floored to `[0, MAX_TICKS]`.
 *
 * @param raw - The raw `ticks` param value.
 * @returns The resolved frame budget.
 */
function resolveTickBudget(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return MAX_TICKS;
  if (raw <= 0) return 0;
  return Math.min(Math.floor(raw), MAX_TICKS);
}

const MAX_BUFFERED = 32;

/** Poll the server's committed view between keepalives. Sequence counts data frames only. */
export const tickStreamSource: GatewayStreamSource = (emitter, context) => {
  const { domain, params, requestId, projectEvents } = context;
  const board = domain === 'tasks';
  const root = typeof params.root === 'string' ? params.root : null;
  const budget = resolveTickBudget(params.ticks);
  const scope = board ? { scope: 'tasks.board', root } : {};
  let seq = 0;
  const send = (data: Record<string, unknown>) => {
    emitter.sendStreamEvent({
      kind: 'data',
      seq: seq++,
      requestId,
      data: { ...scope, ...data, ts: new Date().toISOString() },
    });
  };
  const done = () => {
    emitter.sendStreamEvent({
      kind: 'done',
      seq,
      requestId,
      data: {
        ...scope,
        ...(board ? { frames: seq } : { ticks: seq }),
        ts: new Date().toISOString(),
      },
    });
    emitter.close();
  };
  const failed = () => {
    emitter.sendStreamEvent({
      kind: 'error',
      seq,
      requestId,
      error: { code: 'E_STREAM_UNAVAILABLE', message: 'Project stream unavailable, please reload' },
    });
    emitter.close();
  };
  if (!budget) {
    done();
    return undefined;
  }
  let cursor: ChangeCursor | undefined;
  try {
    // Capture the baseline before telling the client it's connected.
    cursor = projectEvents?.open(
      domain,
      root,
      typeof params.taskId === 'string' ? params.taskId : undefined,
    );
  } catch {
    failed();
    return undefined;
  }
  const heartbeat = () => send(board ? { event: 'heartbeat' } : { tick: seq });
  heartbeat();
  const timer = setInterval(() => {
    if (emitter.closed) return;
    const space = MAX_BUFFERED - (emitter.buffered ?? 0);
    try {
      const batch =
        space <= 1 ? null : cursor ? cursor.changes(Math.min(budget - seq, space - 1)) : [];
      if (batch === null) send({ event: 'reload', message: 'Missed events, please reload' });
      else if (!batch.length) heartbeat();
      else for (const change of batch) send(change);
      if (seq >= budget || space <= 1) done();
    } catch {
      failed();
    }
  }, DEFAULT_TICK_INTERVAL_MS);
  if (seq >= budget) done();
  return () => {
    clearInterval(timer);
    cursor?.close();
  };
};

export const taskBoardStreamSource: GatewayStreamSource = tickStreamSource;

/**
 * The registry of streaming-operation sources, keyed by `<domain>.<operation>`.
 *
 * The listener resolves a source from this map when a `GET /v1/<domain>/<operation>`
 * matches a registered streaming op. An embedder MAY override an entry (or add a
 * domain-specific origin-tailing source) via {@link registerStreamSource} before
 * starting the server; until then `orchestrate.events` (and `tasks.subscribe`)
 * are served by their default tick sources so the pipe is exercisable with zero
 * injection.
 */
const STREAM_SOURCES = new Map<string, GatewayStreamSource>([
  ['orchestrate.events', tickStreamSource],
  // T11785 (epic T11556) — the FIRST streaming task op; default board heartbeat.
  ['tasks.subscribe', taskBoardStreamSource],
]);

/**
 * Build the `<domain>.<operation>` registry key for a streaming source.
 *
 * @param domain - The canonical domain.
 * @param operation - The operation name.
 * @returns The composite registry key.
 */
function streamSourceKey(domain: string, operation: string): string {
  return `${domain}.${operation}`;
}

/**
 * Register (or override) the {@link GatewayStreamSource} for a streaming op.
 *
 * Lets an embedder that owns a richer event origin (the daemon tailing the
 * agent/worker/board lifecycle bus, a SvelteKit route reading a store) replace
 * the default tick source for a given `(domain, operation)` without changing the
 * listener. Idempotent — a later call wins.
 *
 * @param domain - The canonical domain of the streaming op.
 * @param operation - The operation name of the streaming op.
 * @param source - The producer to serve this streaming route with.
 */
export function registerStreamSource(
  domain: string,
  operation: string,
  source: GatewayStreamSource,
): void {
  STREAM_SOURCES.set(streamSourceKey(domain, operation), source);
}

/**
 * Resolve the {@link GatewayStreamSource} registered for a streaming op.
 *
 * @param domain - The canonical domain of the streaming op.
 * @param operation - The operation name of the streaming op.
 * @returns The registered source, or `undefined` when none is registered (the
 *   listener then closes the stream with a single terminal `error` frame).
 */
export function resolveStreamSource(
  domain: string,
  operation: string,
): GatewayStreamSource | undefined {
  return STREAM_SOURCES.get(streamSourceKey(domain, operation));
}
