/**
 * The worker's short-lived cache of `cleo` reads (T14451).
 *
 * A components panel re-renders often, the status bar polls, and several open
 * views ask for the same summary. Without a cache each of those would start
 * its own `cleo` process. This cache sits between the handlers and the runner:
 *
 * - A successful read is kept for `ttlMs` and answered from memory meanwhile.
 *   Failures are never kept, so a fixed problem shows as fixed on the next read.
 * - Identical reads in flight share one process. It is stopped only when every
 *   caller waiting on it has cancelled.
 * - A write invalidates every read of that folder, including one in flight,
 *   whose answer is then handed to its callers but not kept.
 *
 * Writes never go through the cache: the worker calls the runner directly.
 */

import type { CleoRunner, CleoRunOptions, CleoRunResult } from './cleo-cli.ts';
import { failure } from './cleo-cli.ts';

/** How long a successful read is reused when the caller names no other time. */
export const READ_CACHE_TTL_MS = 5_000;

/** Most reads kept at once; the oldest is dropped first. */
export const READ_CACHE_MAX_ENTRIES = 200;

/** How a cache is built. `now` exists for tests. */
export type ReadCacheOptions = {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
};

/** A {@link CleoRunner} that reuses recent answers, plus the means to drop them. */
export type ReadCache = {
  /** Runs a read, or answers it from a recent or in-flight identical read. */
  run: CleoRunner;
  /** Forgets every read of one folder, or of every folder when none is named. */
  invalidate(cwd?: string): void;
  /** Reads held now; for tests and diagnostics. */
  size(): number;
};

/** One read in flight, shared by every caller asking the same thing. */
type Flight = {
  cwd: string;
  promise: Promise<CleoRunResult>;
  controller: AbortController;
  waiters: number;
  /** Set when a write made its answer stale: it is handed out, never kept. */
  stale: boolean;
};

const CANCELLED = failure('cancelled', 'The CLEO read was cancelled.');

/** The identity of a read: executable, folder and argv. */
function keyOf(argv: readonly string[], options: CleoRunOptions): string {
  return [options.bin ?? 'cleo', options.cwd, ...argv].join('\0');
}

/**
 * Builds a read cache over a runner.
 *
 * @param inner - The runner that actually starts `cleo`.
 * @param options - Time to live, size bound and clock.
 */
export function createReadCache(inner: CleoRunner, options: ReadCacheOptions = {}): ReadCache {
  const ttlMs = options.ttlMs ?? READ_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? READ_CACHE_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { at: number; cwd: string; result: CleoRunResult }>();
  const flights = new Map<string, Flight>();

  /** Keeps one successful answer, dropping the oldest past the bound. */
  function keep(key: string, cwd: string, result: CleoRunResult): void {
    entries.delete(key);
    entries.set(key, { at: now(), cwd, result });
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  }

  /** Starts the shared read for a key. */
  function start(key: string, argv: readonly string[], runOptions: CleoRunOptions): Flight {
    const controller = new AbortController();
    const flight: Flight = {
      cwd: runOptions.cwd,
      controller,
      waiters: 0,
      stale: false,
      promise: inner(argv, { ...runOptions, signal: controller.signal }).then((result) => {
        if (flights.get(key) === flight) flights.delete(key);
        if (result.ok && !flight.stale) keep(key, runOptions.cwd, result);
        return result;
      }),
    };
    flights.set(key, flight);
    return flight;
  }

  /** Waits for a shared read under one caller's signal. */
  function join(flight: Flight, signal: AbortSignal | undefined): Promise<CleoRunResult> {
    if (signal?.aborted) return Promise.resolve(CANCELLED);
    flight.waiters += 1;
    return new Promise((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        flight.waiters -= 1;
        if (flight.waiters === 0) flight.controller.abort();
        resolve(CANCELLED);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      void flight.promise.then((result) => {
        signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        flight.waiters -= 1;
        resolve(result);
      });
    });
  }

  return {
    run(argv, runOptions) {
      const key = keyOf(argv, runOptions);
      const hit = entries.get(key);
      if (hit && now() - hit.at < ttlMs) return Promise.resolve(hit.result);
      if (hit) entries.delete(key);
      const flight = flights.get(key) ?? start(key, argv, runOptions);
      return join(flight, runOptions.signal);
    },

    invalidate(cwd) {
      for (const [key, entry] of entries) {
        if (cwd === undefined || entry.cwd === cwd) entries.delete(key);
      }
      for (const [key, flight] of flights) {
        if (cwd !== undefined && flight.cwd !== cwd) continue;
        flight.stale = true;
        flights.delete(key);
      }
    },

    size: () => entries.size,
  };
}
