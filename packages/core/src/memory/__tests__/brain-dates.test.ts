/**
 * memory find prints one date format (T14900).
 * @task T14900
 */
import { describe, expect, it } from 'vitest';
import { isoBound, toIsoUtc, withIsoDates } from '../brain-dates.js';

describe('toIsoUtc', () => {
  it('turns the SQLite default into ISO-8601 UTC', () => {
    expect(toIsoUtc('2026-12-14 05:40:51')).toBe('2026-12-14T05:40:51.000Z');
  });
  it('keeps fractional seconds to milliseconds', () => {
    expect(toIsoUtc('2026-12-14 05:40:51.5')).toBe('2026-12-14T05:40:51.500Z');
    expect(toIsoUtc('2026-12-14 05:40:51.123456')).toBe('2026-12-14T05:40:51.123Z');
  });
  it('leaves ISO, date-only and empty values alone', () => {
    expect(toIsoUtc('2026-12-14T05:40:51.000Z')).toBe('2026-12-14T05:40:51.000Z');
    expect(toIsoUtc('2026-12-14')).toBe('2026-12-14');
    expect(toIsoUtc('')).toBe('');
  });
  it('isoBound puts a SQLite-form bound in ISO form and leaves the rest alone', () => {
    expect(isoBound('2026-12-14 05:00:00')).toBe('2026-12-14T05:00:00.000Z');
    expect(isoBound('2026-12-14T05:00:00.000Z')).toBe('2026-12-14T05:00:00.000Z');
    expect(isoBound('2026-12-14')).toBe('2026-12-14');
    expect(isoBound(undefined)).toBeUndefined();
  });
  it('withIsoDates normalizes *At fields only, without mutating the row', () => {
    const row = {
      id: 'D1',
      createdAt: '2026-12-14 05:40:51',
      updatedAt: null,
      decision: '2026-12-14 05:40:51',
      n: 3,
    };
    const out = withIsoDates(row);
    expect(out).toEqual({ ...row, createdAt: '2026-12-14T05:40:51.000Z' });
    expect(row.createdAt).toBe('2026-12-14 05:40:51');
  });
  it('a local row and a synced row of the same instant print the same string', () => {
    expect(toIsoUtc('2026-12-14 05:40:51')).toBe(toIsoUtc('2026-12-14T05:40:51.000Z'));
  });
});
