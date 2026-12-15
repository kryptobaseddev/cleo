/**
 * Heap-headroom guard (T14856).
 *
 * V8 aborts the process when it reaches its heap limit: no `catch`, no
 * `finally`, just SIGABRT and exit 134. A read large enough to get there must
 * therefore be refused BEFORE it starts. Callers that are about to materialise
 * a result whose size they can measure cheaply in SQL (`octet_length`) ask
 * {@link assertHeapHeadroom} first, and get a typed `E_HEAP_PRESSURE`
 * {@link CleoError} with a next step instead of an abort.
 *
 * @task T14856
 */

import { getHeapStatistics } from 'node:v8';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';

/** Stable code name of the refusal. */
export const HEAP_PRESSURE_CODE = 'E_HEAP_PRESSURE' as const;

/** Share of the heap limit a guarded read may bring total usage up to. */
export const HEAP_HEADROOM_FRACTION = 0.85;

/**
 * Bytes of JS heap one byte of stored text costs once read: the string itself
 * plus the parsed JSON object graph built from it.
 */
export const MATERIALISE_FACTOR = 2;

/** The two heap readings the guard needs; `v8.getHeapStatistics()` supplies them. */
export interface HeapReading {
  /** Bytes in use now. */
  used_heap_size: number;
  /** The process's heap limit in bytes. */
  heap_size_limit: number;
}

/** What a guarded read would cost and what the heap can still take. */
export interface HeapHeadroom {
  /** Projected heap bytes for the read. */
  projectedBytes: number;
  /** Bytes still available below {@link HEAP_HEADROOM_FRACTION} of the limit. */
  availableBytes: number;
  /** Whether the read fits. */
  fits: boolean;
}

/**
 * Measure whether a read of `storedBytes` fits the remaining heap.
 *
 * @param storedBytes - size of the stored data the read materialises.
 * @param reading - heap statistics; defaults to a live `v8` reading.
 * @returns the projection and whether it fits.
 *
 * @example
 * ```ts
 * heapHeadroom(800 * 2 ** 20, { used_heap_size: 2 ** 27, heap_size_limit: 1536 * 2 ** 20 }).fits; // false
 * ```
 */
export function heapHeadroom(
  storedBytes: number,
  reading: HeapReading = getHeapStatistics(),
): HeapHeadroom {
  const projectedBytes = Math.max(0, storedBytes) * MATERIALISE_FACTOR;
  const availableBytes = Math.max(
    0,
    reading.heap_size_limit * HEAP_HEADROOM_FRACTION - reading.used_heap_size,
  );
  return { projectedBytes, availableBytes, fits: projectedBytes <= availableBytes };
}

/**
 * Refuse a read that would exhaust the heap.
 *
 * @param input.operation - what the read is for, named in the error.
 * @param input.storedBytes - size of the stored data the read materialises.
 * @param input.fix - the next step the caller should take.
 * @param input.reading - heap statistics; defaults to a live `v8` reading.
 * @throws {CleoError} `E_HEAP_PRESSURE` (exit 1) when the read does not fit.
 */
export function assertHeapHeadroom(input: {
  operation: string;
  storedBytes: number;
  fix: string;
  reading?: HeapReading;
}): void {
  const headroom = heapHeadroom(input.storedBytes, input.reading);
  if (headroom.fits) return;
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
  // @sync-invariant none:local-only a process heap limit is local; nothing is written
  throw new CleoError(
    ExitCode.GENERAL_ERROR,
    `${input.operation} would need about ${mb(headroom.projectedBytes)} MB of heap but only ` +
      `${mb(headroom.availableBytes)} MB is free; refused before it could abort the process.`,
    { codeName: HEAP_PRESSURE_CODE, fix: input.fix },
  );
}
