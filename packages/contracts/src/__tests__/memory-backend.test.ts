/**
 * The shape of the second memory backend (T16115): a read is a full answer or
 * a refusal, and the caller is part of no query. Checked by the compiler.
 *
 * @task T16115
 * @epic T14723
 */

import { describe, expectTypeOf, it } from 'vitest';
import type {
  MemoryAnswer,
  MemoryBackend,
  MemoryCaller,
  MemoryQuery,
  MemoryRefusalReason,
  MemorySnapshot,
} from '../memory/backend.js';

describe('MemoryBackend (T16115)', () => {
  it('has these methods and no write method', () => {
    expectTypeOf<keyof MemoryBackend>().toEqualTypeOf<
      'fetch' | 'find' | 'neighbors' | 'trace' | 'carry' | 'prove' | 'restore' | 'close'
    >();
  });

  it('takes the caller as the last parameter of every read, and in no query', () => {
    expectTypeOf<Parameters<MemoryBackend['fetch']>[2]>().toEqualTypeOf<MemoryCaller>();
    expectTypeOf<Parameters<MemoryBackend['find']>[2]>().toEqualTypeOf<MemoryCaller>();
    expectTypeOf<Parameters<MemoryBackend['neighbors']>[3]>().toEqualTypeOf<MemoryCaller>();
    expectTypeOf<Parameters<MemoryBackend['trace']>[3]>().toEqualTypeOf<MemoryCaller>();
    expectTypeOf<keyof MemoryQuery>().toEqualTypeOf<
      'query' | 'limit' | 'tables' | 'includeHistory'
    >();
  });

  it('answers in full with a snapshot, or refuses with a reason and no rows', () => {
    type Answered = Extract<MemoryAnswer<string>, { answered: true }>;
    type Refused = Extract<MemoryAnswer<string>, { answered: false }>;
    expectTypeOf<Answered['snapshot']>().toEqualTypeOf<MemorySnapshot>();
    expectTypeOf<Answered['rows']>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<keyof Answered>().toEqualTypeOf<'answered' | 'snapshot' | 'rows'>();
    expectTypeOf<Refused['reason']>().toEqualTypeOf<MemoryRefusalReason>();
    expectTypeOf<keyof Refused>().toEqualTypeOf<'answered' | 'reason'>();
  });
});
