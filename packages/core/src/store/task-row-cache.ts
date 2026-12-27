/**
 * Parsed task rows kept between warm-daemon requests (T15095, spec `cli-warm-daemon`).
 *
 * The warm CLI daemon serves `find` and `next`, whose cost is reading and
 * parsing the whole task population (`queryTasks`). This cache keeps each
 * `queryTasks` result per store file and filter set, and answers from it only
 * while nothing could have changed it:
 *
 * - **No write since the read.** A dedicated read-only probe connection per
 *   store file reads `PRAGMA data_version` before each lookup. The probe never
 *   writes, so its value moves on every commit to the file by any other
 *   connection: another process, or the daemon's own per-request handles. A
 *   moved value drops every result of that store. The version is read BEFORE a
 *   miss loads, so a write racing the load leaves the entry under the older
 *   version and the next lookup misses.
 * - **The same file.** The probe is keyed by the file's device and inode; a
 *   store replaced on disk (a restore) reopens the probe and drops the results.
 * - **No lease lapsed.** A task's status reads `active` only while its claim
 *   lease is live, so a result also expires at the earliest live lease expiry
 *   it was read against.
 *
 * Off unless {@link enableTaskRowCache} ran (the warm daemon calls it): a
 * direct CLI process reads once and exits, so it never caches. Any failure of
 * the probe (no file, no WAL index, a closed handle) reads through uncached.
 * Hits and misses return a private deep copy, so a caller that mutates a task
 * never changes what the next request reads.
 *
 * State lives on `globalThis` under {@link TASK_ROW_CACHE_KEY}: core's entry
 * bundles each carry their own copy of this module, and every copy must share
 * one cache. `sqlite-data-accessor.ts` checks that key before it imports this
 * module, so a direct run never loads it.
 *
 * @task T15095
 */

import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { QueryTasksResult } from '@cleocode/contracts';
import { assertStoreKeepsWal } from './restore-marker.js';

/** `globalThis` key of the shared cache state. */
export const TASK_ROW_CACHE_KEY: unique symbol = Symbol.for('cleocode.core.taskRowCache');

/** Most results kept per store file (oldest first out). */
const MAX_RESULTS_PER_STORE = 32;

/** One cached `queryTasks` result. */
interface CachedResult {
  readonly value: QueryTasksResult;
  /** ISO instant at which the earliest live lease in the store lapses, or null. */
  readonly validUntil: string | null;
}

/** The probe and results of one store file. */
interface StoreEntry {
  readonly probe: DatabaseSync;
  /** `<dev>:<ino>` of the file the probe opened. */
  readonly fileId: string;
  /** `PRAGMA data_version` the results were read under. */
  version: number;
  readonly results: Map<string, CachedResult>;
}

/** Cache state shared by every copy of this module. */
interface CacheState {
  readonly stores: Map<string, StoreEntry>;
  hits: number;
  misses: number;
}

/** What a cache miss loads: the result, and when its lease-derived statuses lapse. */
export interface TaskQueryLoad {
  /** The `queryTasks` result. */
  readonly result: QueryTasksResult;
  /** The earliest live lease expiry in the store at read time (ISO), or null when none. */
  readonly validUntil: string | null;
}

/** Hit and miss counts since {@link enableTaskRowCache}. */
export interface TaskRowCacheStats {
  /** Lookups answered from the cache. */
  readonly hits: number;
  /** Lookups that read the store. */
  readonly misses: number;
}

const holder = globalThis as { [TASK_ROW_CACHE_KEY]?: CacheState };

/**
 * Turn the cache on for this process (idempotent). Called once by the warm
 * daemon; a direct CLI process never calls it.
 */
export function enableTaskRowCache(): void {
  holder[TASK_ROW_CACHE_KEY] ??= { stores: new Map(), hits: 0, misses: 0 };
}

/** Turn the cache off and close every probe connection. */
export function disableTaskRowCache(): void {
  const state = holder[TASK_ROW_CACHE_KEY];
  if (!state) return;
  for (const entry of state.stores.values()) closeProbe(entry.probe);
  delete holder[TASK_ROW_CACHE_KEY];
}

/**
 * Whether {@link enableTaskRowCache} ran in this process.
 *
 * @returns True inside the warm daemon.
 */
export function taskRowCacheEnabled(): boolean {
  return holder[TASK_ROW_CACHE_KEY] !== undefined;
}

/**
 * Hit and miss counts, or null when the cache is off.
 *
 * @returns The counts since the cache was enabled.
 */
export function taskRowCacheStats(): TaskRowCacheStats | null {
  const state = holder[TASK_ROW_CACHE_KEY];
  return state ? { hits: state.hits, misses: state.misses } : null;
}

/** Close a probe, ignoring a handle that is already closed. */
function closeProbe(probe: DatabaseSync): void {
  try {
    probe.close();
  } catch {
    // Already closed.
  }
}

/**
 * Deep copy of plain data (objects, arrays, scalars; task rows hold nothing
 * else), keeping properties set
 * to `undefined` as `rowToTask` sets them. About 5x cheaper than
 * `structuredClone` on a task population.
 *
 * @param value - A task query result or any part of it.
 * @returns An independent copy.
 */
function copyPlain<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyPlain) as T;
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  const source = value as Record<string, unknown>;
  for (const key in source) out[key] = copyPlain(source[key]);
  return out as T;
}

/** `<dev>:<ino>` of a file; throws when it is missing. */
function fileIdentity(path: string): string {
  const s = statSync(path);
  return `${s.dev}:${s.ino}`;
}

/**
 * The store's probe entry with a current `data_version`, reopened when the
 * file was replaced. Throws when the file or its probe cannot be read.
 */
function currentEntry(state: CacheState, dbPath: string): { entry: StoreEntry; version: number } {
  const fileId = fileIdentity(dbPath);
  let entry = state.stores.get(dbPath);
  if (entry && entry.fileId !== fileId) {
    closeProbe(entry.probe);
    state.stores.delete(dbPath);
    entry = undefined;
  }
  if (!entry) {
    // Read-only and only ever asked for data_version: no pragmas, no writes.
    assertStoreKeepsWal(dbPath);
    const probe = new DatabaseSync(dbPath, { readOnly: true });
    entry = { probe, fileId, version: Number.NaN, results: new Map() };
    state.stores.set(dbPath, entry);
  }
  const row = entry.probe.prepare('PRAGMA data_version').get();
  const version = Number(row?.['data_version']);
  if (!Number.isInteger(version))
    // @sync-invariant none:local-only a read-only cache probe failed; the caller reads uncached and nothing is written
    throw new Error('PRAGMA data_version returned no integer');
  return { entry, version };
}

/**
 * Answer a `queryTasks` call from the cache when no write and no lease lapse
 * can have changed its result since it was read; otherwise load, keep and
 * return it. With the cache off this is exactly `load()`.
 *
 * @param dbPath - The store file the query reads.
 * @param key - The query's filters, serialised.
 * @param now - ISO instant the caller reads statuses at.
 * @param load - Reads the result and its lease horizon from the store.
 * @returns The result (a private copy when cached).
 */
export async function readThroughTaskRowCache(
  dbPath: string,
  key: string,
  now: string,
  load: () => Promise<TaskQueryLoad>,
): Promise<QueryTasksResult> {
  const state = holder[TASK_ROW_CACHE_KEY];
  if (!state) return (await load()).result;
  let current: { entry: StoreEntry; version: number };
  try {
    current = currentEntry(state, dbPath);
  } catch {
    const broken = state.stores.get(dbPath);
    if (broken) closeProbe(broken.probe);
    state.stores.delete(dbPath);
    return (await load()).result;
  }
  const { entry, version } = current;
  if (entry.version !== version) {
    entry.results.clear();
    entry.version = version;
  }
  const hit = entry.results.get(key);
  if (hit && (hit.validUntil === null || now < hit.validUntil)) {
    state.hits++;
    entry.results.delete(key);
    entry.results.set(key, hit);
    return copyPlain(hit.value);
  }
  state.misses++;
  const loaded = await load();
  // A write during the load moved the version: keep nothing under the old one.
  if (entry.version === version && state.stores.get(dbPath) === entry) {
    entry.results.delete(key);
    entry.results.set(key, {
      value: copyPlain(loaded.result),
      validUntil: loaded.validUntil,
    });
    if (entry.results.size > MAX_RESULTS_PER_STORE) {
      const oldest = entry.results.keys().next().value;
      if (oldest !== undefined) entry.results.delete(oldest);
    }
  }
  return loaded.result;
}
