/**
 * Telemetry module — opt-in command telemetry for CLEO self-improvement.
 *
 * Entry point for all telemetry operations:
 *   - Recording events (buffered in-process, flushed on exit — T9051)
 *   - Querying patterns for `cleo diagnostics analyze`
 *   - Managing the opt-in state
 *   - Emitting BRAIN observations from high-signal patterns
 *   - Retention / rotation (prune events older than N days — T9051)
 *
 * Telemetry is DISABLED by default. Enable with `cleo diagnostics enable`.
 * Opt-in is EXPLICIT — no data is written until the user runs that command.
 * New installs start with an absent config file, which resolves to disabled.
 * Rows stay on this machine: nothing here opens a network connection (T16067).
 *
 * @task T624
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, count, desc, gt, lt, lte, sql } from 'drizzle-orm';
import { getCleoHome } from '../paths.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { telemetryEvents } from '../store/schema/telemetry-schema.js';
import { withWriterLease } from '../store/writer-lease.js';
import { getTelemetryDb, getTelemetryDbPath, getTelemetryNativeDb } from './sqlite.js';

// ---------------------------------------------------------------------------
// In-process event buffer (T9051)
// ---------------------------------------------------------------------------
// Events are buffered in memory and flushed as a single batch:
//   - When the buffer reaches TELEMETRY_BUFFER_MAX_EVENTS, OR
//   - When the process exits (via beforeExit and the CLI's exit paths).
//
// This prevents N concurrent SQLite writers on every CLI invocation. Each
// process owns exactly one buffer that drains once. Fire-and-forget: errors
// in the flush path are swallowed — telemetry must never surface to users.

/** Maximum events to buffer before an early flush. */
const TELEMETRY_BUFFER_MAX_EVENTS = 50;

/** Buffered events waiting to be flushed. */
const _telemetryBuffer: _TelemetryRow[] = [];

/** True once the process exit handlers have been registered. */
let _exitHandlersRegistered = false;

/** True while a flush is in-progress (prevents double-flush on exit). */
let _flushInProgress = false;

/**
 * Flush all buffered telemetry events to telemetry.db in one batch.
 *
 * Called automatically on process exit and when the buffer reaches capacity.
 * Errors are swallowed — telemetry must never crash the process.
 *
 * @internal
 */
async function _flushTelemetryBuffer(): Promise<void> {
  if (_flushInProgress || _telemetryBuffer.length === 0) return;
  _flushInProgress = true;
  const batch = _telemetryBuffer.splice(0, _telemetryBuffer.length);
  try {
    // Seam 3 (T11627): telemetry.db is a raw bypass writer (global-tier, sidesteps
    // the tasks chokepoint). Hold the global `bulk` lease for the whole flush batch
    // so the writes serialize against other writers. `off` mode → pass-through.
    // Pinned to the global cleo.db path so the lease row lives in the canonical
    // global arbitration file (T12045 · E6-L12e).
    await withWriterLease(
      'global',
      'bulk',
      async () => {
        const db = await getTelemetryDb();
        // Loaded here, not at the top: only an opted-in run pays for it.
        const { getCleoVersion } = await import('../scaffold/ensure-config.js');
        const version = getCleoVersion();
        for (const row of batch) {
          await db
            .insert(telemetryEvents)
            .values({ ...row, version, os: osFamily(process.platform) })
            .run();
        }
        await pruneOldTelemetryEvents();
      },
      { dbPath: resolveDualScopeDbPath('global') },
    );
  } catch {
    // Non-fatal — telemetry flush must never surface errors.
  } finally {
    _flushInProgress = false;
  }
}

/**
 * Register process exit handlers to flush the buffer once on process teardown.
 * Safe to call multiple times — handlers are only attached once.
 *
 * @internal
 */
function _ensureExitHandlers(): void {
  if (_exitHandlersRegistered) return;
  _exitHandlersRegistered = true;

  // 'beforeExit' fires when the event loop empties — best-effort flush.
  process.on('beforeExit', () => {
    void _flushTelemetryBuffer();
  });
  // No SIGINT / SIGTERM listener (T14670): a listener replaces the default
  // action, and this one only started a flush, so a command that recorded
  // telemetry ignored SIGTERM. A signal loses the buffered rows; the CLI's
  // error exit flushes them (`settleBeforeExit`), a drained loop through `beforeExit`.
}

// ---------------------------------------------------------------------------
// Retention / rotation (T9051)
// ---------------------------------------------------------------------------

/**
 * Default retention window in days.
 * Events older than this are deleted during pruning.
 */
export const TELEMETRY_RETENTION_DAYS = 90;

/**
 * Maximum row count before the table is pruned regardless of age.
 * Prevents unbounded growth on long-lived installs.
 */
export const TELEMETRY_MAX_ROWS = 50_000;

/** Upper bounds of the duration classes in milliseconds; a longer run counts as the last one. */
const DURATION_CLASSES_MS = [100, 300, 1_000, 3_000, 10_000, 30_000, 100_000, 300_000];

/** The duration class of a run, named by its upper bound: 1200 ms is class 3000. */
export function durationClass(ms: number): number {
  return DURATION_CLASSES_MS.find((bound) => ms <= bound) ?? 300_000;
}

/** The operating system family of a Node platform name. */
export function osFamily(platform: NodeJS.Platform): 'macos' | 'linux' | 'windows' | 'other' {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return platform === 'linux' ? 'linux' : 'other';
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single telemetry event to record. */
export interface TelemetryEvent {
  /** Canonical domain (e.g. "tasks", "session"). */
  domain: string;
  /** CQRS gateway. */
  gateway: 'query' | 'mutate';
  /** Operation name (e.g. "show", "add"). */
  operation: string;
  /** Wall-clock duration in milliseconds. */
  durationMs: number;
  /** LAFS exit code (0 = success). */
  exitCode: number;
  /** Machine-readable error code (null on success). */
  errorCode?: string | null;
}

/** A stored event as `cleo diagnostics export` shows it. */
export interface StoredTelemetryEvent extends TelemetryEvent {
  /** CLEO version that ran the command; null on rows from before T16067. */
  version: string | null;
  /** Operating system family; null on rows from before T16067. */
  os: string | null;
  /** When the command ran, ISO-8601. */
  timestamp: string;
}

/** Aggregated stats for a single command. */
export interface CommandStats {
  /** Composed "{domain}.{operation}" command name. */
  command: string;
  /** Total invocation count. */
  count: number;
  /** Count of invocations that returned exitCode != 0. */
  failureCount: number;
  /** Failure rate as a fraction (0..1). */
  failureRate: number;
  /** Mean of the duration classes in milliseconds (an upper estimate). */
  avgDurationMs: number;
  /** Highest duration class in milliseconds. */
  maxDurationMs: number;
  /** Most frequent error code, or null if no failures. */
  topErrorCode: string | null;
}

/** Aggregated diagnostics summary. */
export interface DiagnosticsReport {
  /** Period analyzed (ISO-8601 start and end). */
  period: { from: string; to: string };
  /** Total events in period. */
  totalEvents: number;
  /** Top 10 commands by failure rate (min 5 invocations). */
  topFailing: CommandStats[];
  /** Top 10 slowest commands by average duration. */
  topSlow: CommandStats[];
  /** Commands invoked exactly once (potential dead ends). */
  rareCommands: string[];
  /** High-signal observations suitable for BRAIN storage. */
  observations: string[];
}

/** Global telemetry config stored in ~/.local/share/cleo/telemetry-config.json */
export interface TelemetryConfig {
  /** Whether telemetry collection is enabled. */
  enabled: boolean;
}

// ---------------------------------------------------------------------------
// Config I/O
// ---------------------------------------------------------------------------

const TELEMETRY_CONFIG_FILENAME = 'telemetry-config.json';

/** Return the path to the telemetry config JSON file. */
export function getTelemetryConfigPath(): string {
  return join(getCleoHome(), TELEMETRY_CONFIG_FILENAME);
}

/** Load telemetry config from disk. Returns default (disabled) config if absent. */
export function loadTelemetryConfig(): TelemetryConfig {
  const path = getTelemetryConfigPath();
  if (!existsSync(path)) {
    return { enabled: false };
  }
  try {
    const { enabled } = JSON.parse(readFileSync(path, 'utf-8')) as TelemetryConfig;
    return { enabled: enabled === true };
  } catch {
    return { enabled: false };
  }
}

/** Persist telemetry config to disk. */
export function saveTelemetryConfig(config: TelemetryConfig): void {
  const path = getTelemetryConfigPath();
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2), 'utf-8');
}

/** Return true if telemetry collection is currently enabled. */
export function isTelemetryEnabled(): boolean {
  return loadTelemetryConfig().enabled;
}

/** Enable telemetry. Idempotent; an install id written by an older version is dropped. */
export function enableTelemetry(): TelemetryConfig {
  const config: TelemetryConfig = { enabled: true };
  saveTelemetryConfig(config);
  return config;
}

/**
 * Disable telemetry collection.
 * Existing data in telemetry.db is not deleted.
 */
export function disableTelemetry(): TelemetryConfig {
  const config: TelemetryConfig = { enabled: false };
  saveTelemetryConfig(config);
  return config;
}

// ---------------------------------------------------------------------------
// Event recording (T9051: buffered writes)
// ---------------------------------------------------------------------------

/**
 * Shape of a row passed to the telemetry_events Drizzle insert.
 * Typed here so _telemetryBuffer can carry pre-built rows.
 *
 * @internal
 */
interface _TelemetryRow {
  id: string;
  anonymousId: string;
  domain: string;
  gateway: string;
  operation: string;
  command: string;
  exitCode: number;
  durationMs: number;
  errorCode: string | null;
  timestamp: string;
}

/** An error code of our own form; anything else could carry free text. */
function publicErrorCode(code: string): string {
  return /^E_[A-Z0-9_]+$/.test(code) ? code : 'E_OTHER';
}

/**
 * Record one telemetry event.
 *
 * Events are buffered in-process (T9051) and flushed on process exit or when
 * the buffer reaches {@link TELEMETRY_BUFFER_MAX_EVENTS}. Fire-and-forget —
 * errors are swallowed; never blocks the calling command.
 *
 * No-op when telemetry is disabled (opt-in required per T9051 privacy posture).
 */
export async function recordTelemetryEvent(event: TelemetryEvent): Promise<void> {
  const config = loadTelemetryConfig();
  if (!config.enabled) return;

  try {
    const command = `${event.domain}.${event.operation}`;
    const row: _TelemetryRow = {
      id: randomUUID(),
      anonymousId: '', // the column is NOT NULL; no install id is stored (T16067)
      domain: event.domain,
      gateway: event.gateway,
      operation: event.operation,
      command,
      exitCode: event.exitCode,
      durationMs: durationClass(event.durationMs),
      errorCode: event.errorCode ? publicErrorCode(event.errorCode) : null,
      timestamp: new Date().toISOString(),
    };

    // Buffer the row in-process. Flush immediately when the buffer is full.
    _telemetryBuffer.push(row);
    _ensureExitHandlers();

    if (_telemetryBuffer.length >= TELEMETRY_BUFFER_MAX_EVENTS) {
      void _flushTelemetryBuffer();
    }
  } catch {
    // Non-fatal: telemetry must never crash the calling command.
  }
}

/**
 * Flush any buffered telemetry events immediately.
 *
 * Exposed for testing and for callers that need deterministic flushing
 * (e.g. the diagnostics analyze command). Not required in normal usage.
 */
export async function flushTelemetryBuffer(): Promise<void> {
  await _flushTelemetryBuffer();
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

/** ISO-8601 timestamp N days ago. */
function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString();
}

/**
 * Build a diagnostics report over the last `days` days (default 30).
 * Requires telemetry to be enabled; returns null if disabled or no data.
 */
export async function buildDiagnosticsReport(days = 30): Promise<DiagnosticsReport | null> {
  const config = loadTelemetryConfig();
  if (!config.enabled) return null;

  const db = await getTelemetryDb();
  const from = daysAgo(days);
  const to = new Date().toISOString();

  // Total events in window
  const [totalRow] = await db
    .select({ n: count(telemetryEvents.id) })
    .from(telemetryEvents)
    .where(gt(telemetryEvents.timestamp, from))
    .all();
  const totalEvents = totalRow?.n ?? 0;

  if (totalEvents === 0)
    return {
      period: { from, to },
      totalEvents: 0,
      topFailing: [],
      topSlow: [],
      rareCommands: [],
      observations: [],
    };

  // Per-command aggregates
  const rows = await db
    .select({
      command: telemetryEvents.command,
      total: count(telemetryEvents.id),
      failures: sql<number>`SUM(CASE WHEN ${telemetryEvents.exitCode} != 0 THEN 1 ELSE 0 END)`,
      avgMs: sql<number>`AVG(${telemetryEvents.durationMs})`,
      maxMs: sql<number>`MAX(${telemetryEvents.durationMs})`,
    })
    .from(telemetryEvents)
    .where(gt(telemetryEvents.timestamp, from))
    .groupBy(telemetryEvents.command)
    .all();

  // Get top error code per command
  const errorCodeRows = await db
    .select({
      command: telemetryEvents.command,
      errorCode: telemetryEvents.errorCode,
      n: count(telemetryEvents.id),
    })
    .from(telemetryEvents)
    .where(and(gt(telemetryEvents.timestamp, from), sql`${telemetryEvents.errorCode} IS NOT NULL`))
    .groupBy(telemetryEvents.command, telemetryEvents.errorCode)
    .orderBy(desc(count(telemetryEvents.id)))
    .all();

  // Build a map: command → top error code
  const topErrorMap = new Map<string, string>();
  for (const r of errorCodeRows) {
    if (!topErrorMap.has(r.command)) {
      topErrorMap.set(r.command, r.errorCode ?? '');
    }
  }

  // Build CommandStats
  const stats: CommandStats[] = rows.map((r) => {
    const failures = Number(r.failures) || 0;
    const total = Number(r.total) || 0;
    return {
      command: r.command,
      count: total,
      failureCount: failures,
      failureRate: total > 0 ? failures / total : 0,
      avgDurationMs: Math.round(Number(r.avgMs) || 0),
      maxDurationMs: Math.round(Number(r.maxMs) || 0),
      topErrorCode: topErrorMap.get(r.command) ?? null,
    };
  });

  // Top failing (min 5 invocations, sorted by failure rate desc)
  const topFailing = stats
    .filter((s) => s.count >= 5 && s.failureRate > 0)
    .sort((a, b) => b.failureRate - a.failureRate)
    .slice(0, 10);

  // Top slowest (sorted by avgDurationMs desc)
  const topSlow = [...stats].sort((a, b) => b.avgDurationMs - a.avgDurationMs).slice(0, 10);

  // Rare commands (invoked only once in the window)
  const rareCommands = stats.filter((s) => s.count === 1).map((s) => s.command);

  // Generate high-signal observations for BRAIN
  const observations: string[] = [];
  for (const s of topFailing.slice(0, 5)) {
    const pct = Math.round(s.failureRate * 100);
    const errPart = s.topErrorCode ? ` (most common error: ${s.topErrorCode})` : '';
    observations.push(
      `Command '${s.command}' fails ${pct}% of the time across ${s.count} invocations${errPart}. Investigate root cause.`,
    );
  }
  // Flag commands 2x slower than median
  const sortedAvg = stats.map((s) => s.avgDurationMs).sort((a, b) => a - b);
  const median = sortedAvg[Math.floor(sortedAvg.length / 2)] ?? 0;
  for (const s of topSlow.slice(0, 5)) {
    if (median > 0 && s.avgDurationMs > median * 2) {
      observations.push(
        `Command '${s.command}' averages ${s.avgDurationMs}ms — ${Math.round(s.avgDurationMs / median)}x slower than the ${median}ms median. Profile for performance improvement.`,
      );
    }
  }

  return { period: { from, to }, totalEvents, topFailing, topSlow, rareCommands, observations };
}

/**
 * Export all telemetry events as a JSON array.
 * Returns empty array when telemetry is disabled or DB is empty.
 */
export async function exportTelemetryEvents(days?: number): Promise<StoredTelemetryEvent[]> {
  const config = loadTelemetryConfig();
  if (!config.enabled) return [];

  const db = await getTelemetryDb();
  const rows = days
    ? await db
        .select()
        .from(telemetryEvents)
        .where(gt(telemetryEvents.timestamp, daysAgo(days)))
        .orderBy(desc(telemetryEvents.timestamp))
        .all()
    : await db.select().from(telemetryEvents).orderBy(desc(telemetryEvents.timestamp)).all();

  return rows.map((r) => ({
    domain: r.domain,
    gateway: r.gateway as 'query' | 'mutate',
    operation: r.operation,
    durationMs: r.durationMs,
    exitCode: r.exitCode,
    errorCode: r.errorCode,
    version: r.version,
    os: r.os,
    timestamp: r.timestamp,
  }));
}

// ---------------------------------------------------------------------------
// Retention / rotation (T9051)
// ---------------------------------------------------------------------------

/**
 * Delete events older than {@link TELEMETRY_RETENTION_DAYS} and the oldest ones
 * beyond {@link TELEMETRY_MAX_ROWS}. Runs after every flush, under its lease.
 */
async function pruneOldTelemetryEvents(): Promise<void> {
  const db = await getTelemetryDb();
  await db
    .delete(telemetryEvents)
    .where(lt(telemetryEvents.timestamp, daysAgo(TELEMETRY_RETENTION_DAYS)))
    .run();
  const [newestExcess] = await db
    .select({ timestamp: telemetryEvents.timestamp })
    .from(telemetryEvents)
    .orderBy(desc(telemetryEvents.timestamp))
    .limit(1)
    .offset(TELEMETRY_MAX_ROWS)
    .all();
  if (newestExcess) {
    await db
      .delete(telemetryEvents)
      .where(lte(telemetryEvents.timestamp, newestExcess.timestamp))
      .run();
  }
}

/**
 * Delete every recorded event on this machine, enabled or not.
 *
 * @returns Number of events deleted.
 */
export async function deleteTelemetryEvents(): Promise<number> {
  _telemetryBuffer.length = 0;
  if (!existsSync(getTelemetryDbPath())) return 0;
  return withWriterLease(
    'global',
    'bulk',
    async () => {
      const db = await getTelemetryDb();
      const [row] = await db.select({ total: count() }).from(telemetryEvents).all();
      await db.delete(telemetryEvents).run();
      // Deleted rows stay readable in free pages and in the WAL until these run.
      getTelemetryNativeDb()?.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
      return row?.total ?? 0;
    },
    { dbPath: resolveDualScopeDbPath('global') },
  );
}

// ---------------------------------------------------------------------------
// Test utilities
// ---------------------------------------------------------------------------

/**
 * Reset the in-process telemetry buffer and exit-handler registration state.
 *
 * FOR TESTING ONLY. Ensures each test starts with a clean buffer so that
 * events from previous tests do not bleed into subsequent test assertions.
 *
 * @internal
 */
export function resetTelemetryBufferState(): void {
  _telemetryBuffer.length = 0;
  _exitHandlersRegistered = false;
  _flushInProgress = false;
}

// ---------------------------------------------------------------------------
// Re-exports
// ---------------------------------------------------------------------------

export * from '../store/schema/telemetry-schema.js';
export { getTelemetryDb, getTelemetryDbPath } from './sqlite.js';
