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
  MemoryFetched,
  MemoryFound,
  MemoryQuery,
  MemoryRefusalReason,
  MemorySnapshot,
} from '../memory/backend.js';
import type { SearchBrainCompactParams } from '../memory/search.js';

/** Stands in for a backend call: only the parameter type matters. */
function ask(_query: MemoryQuery): void {}

describe('MemoryBackend (T16115)', () => {
  it('has these methods and no write method', () => {
    expectTypeOf<keyof MemoryBackend>().toEqualTypeOf<
      'fetch' | 'find' | 'neighbors' | 'trace' | 'carry' | 'prove' | 'restore' | 'close'
    >();
  });

  it('takes the caller as the last parameter of every read', () => {
    expectTypeOf<Parameters<MemoryBackend['fetch']>[2]>().toEqualTypeOf<MemoryCaller>();
    expectTypeOf<Parameters<MemoryBackend['find']>[2]>().toEqualTypeOf<MemoryCaller>();
    expectTypeOf<Parameters<MemoryBackend['neighbors']>[3]>().toEqualTypeOf<MemoryCaller>();
    expectTypeOf<Parameters<MemoryBackend['trace']>[3]>().toEqualTypeOf<MemoryCaller>();
  });

  it('refuses a search parameter it would drop, also from a variable', () => {
    const plain = { query: 'x', limit: 5, includeHistory: true };
    ask(plain);
    const params: SearchBrainCompactParams = { query: 'x', peerId: 'p' };
    // @ts-expect-error the general search parameters may hold a filter
    ask(params);
    const withPeer = { query: 'x', peerId: 'p' };
    // @ts-expect-error a peer filter would be dropped
    ask(withPeer);
    const withAgent = { query: 'x', agent: 'a' };
    // @ts-expect-error an agent filter would be dropped
    ask(withAgent);
    const withSince = { query: 'x', since: '2026-01-01' };
    // @ts-expect-error a date filter would be dropped
    ask(withSince);
    const withStart = { query: 'x', dateStart: '2026-01-01' };
    // @ts-expect-error a date filter would be dropped
    ask(withStart);
    // Every search parameter is either understood or forbidden.
    expectTypeOf<Exclude<keyof SearchBrainCompactParams, keyof MemoryQuery>>().toBeNever();
  });

  it('says which ids have no row, and how many entries matched', () => {
    expectTypeOf<ReturnType<MemoryBackend['fetch']>>().resolves.toEqualTypeOf<
      MemoryAnswer<MemoryFetched>
    >();
    expectTypeOf<ReturnType<MemoryBackend['find']>>().resolves.toEqualTypeOf<
      MemoryAnswer<MemoryFound>
    >();
    expectTypeOf<MemoryFetched['notFound']>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<MemoryFound['total']>().toEqualTypeOf<number>();
  });

  it('answers in full with a snapshot, or refuses with a reason and no result', () => {
    type Answered = Extract<MemoryAnswer<string>, { answered: true }>;
    type Refused = Extract<MemoryAnswer<string>, { answered: false }>;
    expectTypeOf<Answered['snapshot']>().toEqualTypeOf<MemorySnapshot>();
    expectTypeOf<Answered['result']>().toEqualTypeOf<string>();
    expectTypeOf<keyof Answered>().toEqualTypeOf<'answered' | 'snapshot' | 'result'>();
    expectTypeOf<Refused['reason']>().toEqualTypeOf<MemoryRefusalReason>();
    expectTypeOf<keyof Refused>().toEqualTypeOf<'answered' | 'reason'>();
  });
});
