/**
 * The default-envelope byte cap (T15046): a payload over the cap is cut to fit,
 * every cut is disclosed, and a payload under it is returned untouched.
 *
 * @task T15046
 */

import { describe, expect, it } from 'vitest';
import { capEnvelopeData, ENVELOPE_DATA_BYTE_CAP } from '../mvi-projection.js';

/** UTF-8 bytes of a value's JSON. */
function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

const FULL_VIEW = 'cleo briefing --full';

describe('capEnvelopeData (T15046)', () => {
  it('returns a payload under the cap unchanged', () => {
    const data = { id: 'ses_1', nextTasks: [{ id: 'T1', title: 'small' }] };
    const result = capEnvelopeData(data, { fullView: FULL_VIEW });
    expect(result.capped).toBe(false);
    expect(result.data).toBe(data);
  });

  it('cuts a 1.5 MB payload under the cap and names the full view', () => {
    const data = {
      id: 'ses_big',
      scope: { type: 'global' },
      // An oversized value inside a field the token budget must keep.
      warnings: [{ code: 'W_HUGE', message: 'w'.repeat(1_000_000) }],
      nextTasks: Array.from({ length: 2000 }, (_, i) => ({
        id: `T${i}`,
        title: 't'.repeat(200),
      })),
      handoff: { note: 'é'.repeat(100_000) },
    };
    expect(bytes(data)).toBeGreaterThan(1_500_000);
    const result = capEnvelopeData(data, { fullView: FULL_VIEW });
    expect(result.capped).toBe(true);
    expect(result.bytes).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
    expect(bytes(result.data)).toBe(result.bytes);
    const out = result.data as Record<string, unknown>;
    expect(out['_truncated']).toBe(true);
    expect(out['_capped']).toMatchObject({
      capBytes: ENVELOPE_DATA_BYTE_CAP,
      originalBytes: result.originalBytes,
      fullView: FULL_VIEW,
    });
    expect((out['_capped'] as { trimmed: string[] }).trimmed.length).toBeGreaterThan(0);
    // Identity survives; the input is not mutated.
    expect(out['id']).toBe('ses_big');
    expect(out['scope']).toEqual({ type: 'global' });
    expect(data.nextTasks).toHaveLength(2000);
  });

  it.each([
    ['one large value', { nextTasks: ['x'.repeat(40_000)] }],
    ['many tiny ones', Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`z${i}`, i]))],
  ])('T16411, T16577: keeps session notes and saved states of a briefing whole beside %s', (_, filler) => {
    const sessionNotes = { authority: 'historical', writtenBy: 'agent', notes: ['n'.repeat(190)] };
    const savedStates = {
      own: { agent: 'lead', text: 's'.repeat(160), read: 'cleo save --show 1' },
    };
    const result = capEnvelopeData(
      { lastSession: null, sessionNotes, savedStates, ...filler },
      { fullView: FULL_VIEW },
    );
    expect(result.capped).toBe(true);
    expect(result.bytes).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
    expect(result.data).toMatchObject({ sessionNotes, savedStates });
  });

  it.each([
    0, 2000, 4000, 5000, 5500, 6000, 6500, 7000, 7500,
  ])('T16615: plan lines cost no goal or hold in a briefing with %i bytes of holds', (size) => {
    const goal = { status: 'running', goal: 'release', runId: 'r1', read: 'cleo goal status' };
    const plans = {
      count: 3,
      waitingOnOwner: 1,
      current: { goal: 'ship-a (running): cleo goal resume ship-a', next: 'n'.repeat(300) },
      lines: [1, 2, 3].map((n) => `Plan ${n} ${'p'.repeat(120)}: cleo docs fetch plan-${n}`),
      read: 'cleo docs list --type plan',
    };
    const current = Array.from({ length: Math.floor(size / 100) }, (_, i) => ({
      text: `HOLD ${i} `.padEnd(80, 'h'),
    }));
    const briefing = (withPlans: boolean) => ({
      resume: {
        goal,
        ...(withPlans && { plans }),
        projectAnchors: { status: 'valid', directives: { current } },
        totals: { all: 1 },
        open: { ready: 1 },
        next: 'cleo resume',
      },
      lastSession: null,
      nextTasks: ['x'.repeat(9000)],
    });
    const cut = (withPlans: boolean) => {
      const out = capEnvelopeData(briefing(withPlans), { fullView: FULL_VIEW });
      expect(out.bytes).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
      return (out.data as { resume?: ReturnType<typeof briefing>['resume'] }).resume;
    };
    const before = cut(false);
    const after = cut(true);
    expect(after?.goal).toEqual(goal);
    expect(after?.projectAnchors).toEqual(before?.projectAnchors);
    // Whole lines or none: a cut line would lose the command that opens the plan.
    for (const line of after?.plans?.lines ?? []) expect(plans.lines).toContain(line);
    // T16683: goal and step whole or not at all, and only beside the first plan.
    if (after?.plans?.current) {
      expect(after.plans.current).toEqual(plans.current);
      expect(after.plans.lines[0]).toBe(plans.lines[0]);
    }
    if (size <= 4000) expect(after?.plans).toEqual(plans);
  });

  it('cuts unprotected fields before protected ones', () => {
    const data = {
      id: 'x',
      warnings: ['keep me'],
      extra: 'z'.repeat(20_000),
    };
    const out = capEnvelopeData(data, { fullView: FULL_VIEW }).data as Record<string, unknown>;
    expect(out['warnings']).toEqual(['keep me']);
    expect(String(out['extra']).length).toBeLessThan(20_000);
  });

  it('cuts the largest contributor first when the excess sits in a protected field', () => {
    const titles = Array.from({ length: 5 }, (_, i) => ({ id: `T${i}`, title: 't'.repeat(300) }));
    const data = {
      id: 'x',
      warnings: [{ code: 'W_HUGE', message: 'w'.repeat(50_000) }],
      nextTasks: titles,
    };
    const out = capEnvelopeData(data, { fullView: FULL_VIEW }).data as Record<string, unknown>;
    expect(bytes(out)).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
    // The small unprotected field could not fit the payload alone: it is kept whole.
    expect(out['nextTasks']).toEqual(titles);
    expect((out['_capped'] as { trimmed: string[] }).trimmed).not.toContain('/nextTasks');
  });

  it('counts every trimmed path when the listed paths are cut at 20', () => {
    const data = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`field${i}`, 'f'.repeat(1200)]),
    );
    const out = capEnvelopeData(data, { fullView: FULL_VIEW }).data as Record<string, unknown>;
    const marker = out['_capped'] as { trimmed: string[]; trimmedCount: number };
    expect(marker.trimmed).toHaveLength(20);
    expect(marker.trimmedCount).toBeGreaterThan(20);
  });

  it('wraps a non-object payload it has to cut', () => {
    const data = Array.from({ length: 5000 }, (_, i) => ({ id: `O-${i}`, title: 'x'.repeat(50) }));
    const result = capEnvelopeData(data, { fullView: 'cleo memory find q --full' });
    expect(result.bytes).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
    expect(Array.isArray((result.data as { value: unknown[] }).value)).toBe(true);
  });
});
