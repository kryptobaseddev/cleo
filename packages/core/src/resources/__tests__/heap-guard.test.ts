/**
 * T14856: the heap-headroom guard turns a read that would abort V8 into a typed error.
 *
 * @task T14856
 */

import { describe, expect, it } from 'vitest';
import { CleoError } from '../../errors.js';
import { assertHeapHeadroom, HEAP_PRESSURE_CODE, heapHeadroom } from '../heap-guard.js';

const MB = 1024 * 1024;
const reading = { used_heap_size: 200 * MB, heap_size_limit: 1536 * MB };

describe('heap guard (T14856)', () => {
  it('fits a small read', () => {
    expect(heapHeadroom(10 * MB, reading).fits).toBe(true);
  });

  it('does not fit the axiom-app session table (777 MB of debriefs) under the old 1536 MB cap', () => {
    const headroom = heapHeadroom(777 * MB, reading);
    expect(headroom.fits).toBe(false);
    expect(headroom.projectedBytes).toBe(2 * 777 * MB);
  });

  it('throws a typed E_HEAP_PRESSURE error with the fix', () => {
    let thrown: unknown;
    try {
      assertHeapHeadroom({
        operation: 'Reading every session',
        storedBytes: 777 * MB,
        fix: 'Run cleo session archive',
        reading,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CleoError);
    expect((thrown as CleoError).codeName).toBe(HEAP_PRESSURE_CODE);
    expect((thrown as CleoError).fix).toBe('Run cleo session archive');
    expect((thrown as CleoError).message).toMatch(/Reading every session would need about 1554 MB/);
  });

  it('passes silently when the read fits', () => {
    expect(() =>
      assertHeapHeadroom({ operation: 'x', storedBytes: MB, fix: 'n/a', reading }),
    ).not.toThrow();
  });
});
