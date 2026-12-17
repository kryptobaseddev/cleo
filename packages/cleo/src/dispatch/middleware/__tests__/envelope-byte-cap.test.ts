/**
 * Default envelopes of session start, briefing and memory find stay under the
 * documented byte cap through the LIVE budget chokepoint (T15046), with the
 * cut marked and the full view named; `--full` (projection opt-out) skips it.
 *
 * @task T15046
 */

import { ENVELOPE_DATA_BYTE_CAP } from '@cleocode/core/dispatch/mvi-projection';
import { afterEach, describe, expect, it } from 'vitest';
import { resetProjectionOptOut, setProjectionOptOut } from '../../../cli/projection-context.js';
import { ENVELOPE_BYTE_CAP_VIEWS } from '../../lib/budget-ceilings.js';
import type { DispatchRequest, DispatchResponse, Gateway } from '../../types.js';
import { createBudgetEnforcement } from '../budget-enforcement.js';

/** UTF-8 bytes of a value's JSON. */
function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Run one response through the real chokepoint. */
async function run(
  gateway: Gateway,
  domain: string,
  operation: string,
  data: unknown,
  params: Record<string, unknown> = {},
): Promise<DispatchResponse> {
  const req: DispatchRequest = {
    gateway,
    domain,
    operation,
    params,
    source: 'cli',
    requestId: '00000000-0000-0000-0000-000000000000',
  };
  const response: DispatchResponse = {
    success: true,
    data,
    meta: {
      gateway,
      domain,
      operation,
      timestamp: '2026-12-17T00:00:00.000Z',
      duration_ms: 0,
      source: 'cli',
      requestId: req.requestId,
    },
  };
  return createBudgetEnforcement()(req, async () => response);
}

/** A memory find result far over the cap. */
function bigMemoryFind(): unknown {
  return {
    results: Array.from({ length: 300 }, (_, i) => ({
      id: `O-${i}`,
      type: 'observation',
      title: 't'.repeat(300),
      date: '2026-12-17',
    })),
    total: 300,
  };
}

/** Payloads the size the field report measured (1.05 MB, 1.59 MB, 97 KB). */
const CASES: Array<[Gateway, string, string, () => unknown]> = [
  [
    'mutate',
    'session',
    'start',
    () => ({
      id: 'ses_big',
      status: 'active',
      scope: { type: 'global' },
      briefing: { lastSession: { handoff: { note: 'n'.repeat(1_047_760) } } },
    }),
  ],
  [
    'query',
    'session',
    'briefing.show',
    () => ({
      // The oversized value sits in a field the token budget must keep.
      warnings: Array.from({ length: 4000 }, (_, i) => ({
        code: `W${i}`,
        message: 'w'.repeat(400),
      })),
      nextTasks: [{ id: 'T1', title: 'next' }],
    }),
  ],
  ['query', 'memory', 'find', bigMemoryFind],
];

afterEach(() => resetProjectionOptOut());

describe('default envelope byte cap (T15046)', () => {
  for (const [gateway, domain, operation, make] of CASES) {
    it(`${domain}.${operation} stays under the cap and names its full view`, async () => {
      const data = make();
      expect(bytes(data)).toBeGreaterThan(90_000);
      const out = await run(gateway, domain, operation, data);
      expect(out.success).toBe(true);
      expect(bytes(out.data)).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
      const record = out.data as Record<string, unknown>;
      expect(record['_truncated']).toBe(true);
      expect(record['_capped']).toMatchObject({
        capBytes: ENVELOPE_DATA_BYTE_CAP,
        fullView: ENVELOPE_BYTE_CAP_VIEWS[`${domain}.${operation}`],
      });
    });
  }

  it('--full skips the cap', async () => {
    setProjectionOptOut(true);
    const data = bigMemoryFind();
    const out = await run('query', 'memory', 'find', data);
    expect(out.data).toBe(data);
  });

  it('the briefing full view named in the marker returns the whole oversized briefing', async () => {
    const make = CASES.find(([, d, o]) => d === 'session' && o === 'briefing.show')?.[3];
    if (!make) throw new Error('briefing case missing');
    const capped = await run('query', 'session', 'briefing.show', make());
    const fullView = (capped.data as { _capped: { fullView: string } })._capped.fullView;
    expect(fullView).toBe('cleo briefing --full');

    // Follow the pointer: --full (projection opt-out) skips the byte cap AND
    // the 4000-token briefing policy, so neither error nor trim applies.
    setProjectionOptOut(true);
    const data = make();
    const full = await run('query', 'session', 'briefing.show', data);
    expect(full.success).toBe(true);
    expect(full.data).toEqual(make());
    expect(full.meta['_budgetEnforcement']).toBeUndefined();
  });

  it('a command reusing a capped op names its own full view (memory stats)', async () => {
    const out = await run('query', 'memory', 'pattern.find', bigMemoryFind(), {
      _capView: 'cleo memory stats --full',
    });
    expect((out.data as { _capped: { fullView: string } })._capped.fullView).toBe(
      'cleo memory stats --full',
    );
  });

  it('leaves an envelope under the cap untouched', async () => {
    const data = { id: 'ses_small', status: 'active' };
    const out = await run('mutate', 'session', 'start', data);
    expect(out.data).toEqual(data);
  });
});
