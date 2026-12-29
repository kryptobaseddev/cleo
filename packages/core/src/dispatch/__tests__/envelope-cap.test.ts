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
  it('T16485 shortens interrupted notes before dropping the crashed sessions', () => {
    const sessions = Array.from({ length: 5 }, (_, i) => ({
      sessionId: `ses_interrupted_${i}`,
      tasks: [`T${1000 + i}`],
      note: 'HOLD: ' + '🟠'.repeat(394),
      noteHolds: 1,
    }));
    const read = 'cleo briefing inject --section resume --full';
    const resume = {
      projectAnchors: { roots: [] },
      totals: {},
      open: {},
      next: [],
      crashedSessions: { count: sessions.length, sessions, read },
    };
    const data = { resume, lastSession: { sessionId: 'ses_previous' } };
    const result = capEnvelopeData(data, { fullView: FULL_VIEW });
    expect(result.capped).toBe(true);
    expect(bytes(result.data)).toBeLessThanOrEqual(8192);
    const shown = (result.data as typeof data).resume.crashedSessions;
    expect(shown).toMatchObject({ count: sessions.length, read });
    expect(shown.sessions).toEqual(
      sessions.map((row) => ({ ...row, note: expect.stringMatching(/^HOLD: 🟠+…$/u) })),
    );
    expect(Array.from(sessions[0]!.note)).toHaveLength(400);
    const busy = sessions.map((row) => ({
      ...row,
      tasks: Array.from({ length: 20 }, (_, n) => `T${20000 + n}`),
      moreTasks: 7,
    }));
    const small = capEnvelopeData(
      {
        resume: { ...resume, crashedSessions: { count: 8, sessions: busy, read } },
        lastSession: data.lastSession,
      },
      { fullView: FULL_VIEW, capBytes: 1400 },
    );
    expect(bytes(small.data)).toBeLessThanOrEqual(1400);
    expect(small.data).toMatchObject({
      resume: {
        crashedSessions: {
          count: 8,
          read,
          sessions: busy.map(({ sessionId }) => ({
            sessionId,
            note: '…',
            noteHolds: 1,
            tasks: ['T20000'],
            moreTasks: 26,
          })),
        },
      },
    });
  });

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
