import { describe, expect, it } from 'vitest';
import { replayTaskHolds } from '../task-holds.js';

const STOP = '2026-12-26 10:00:00 UTC: STOP: no transfer';

describe('replayTaskHolds input (T15688)', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['malformed JSON', '["STOP'],
    ['JSON null', 'null'],
    ['a JSON object', '{"0":"STOP: no transfer"}'],
    ['a JSON string', '"STOP: no transfer"'],
    ['a number', 7],
    ['an object', { length: 0 }],
  ])('%s is unreadable, never "no holds"', (_label, stored) => {
    expect(replayTaskHolds('T001', stored)).toEqual({
      standing: [],
      retired: [],
      unreadable: true,
      notes: [],
    });
  });

  it.each([
    ['stored', '[]'],
    ['parsed', []],
  ])('an empty %s list means no holds', (_label, stored) => {
    expect(replayTaskHolds('T001', stored)).toMatchObject({ standing: [], unreadable: false });
  });

  it.each([
    ['stored', JSON.stringify([STOP, 'Progress'])],
    ['parsed', [STOP, 'Progress']],
  ])('reads a %s list', (_label, stored) => {
    expect(replayTaskHolds('T001', stored)).toMatchObject({
      standing: [{ noteNumber: 1, at: '2026-12-26T10:00:00.000Z', text: 'STOP: no transfer' }],
      unreadable: false,
    });
  });

  it('keeps the holds it can read beside an entry that is not text', () => {
    expect(replayTaskHolds('T001', JSON.stringify([7, STOP]))).toMatchObject({
      standing: [{ noteNumber: 2 }],
      unreadable: true,
    });
  });
});
