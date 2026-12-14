import { describe, expect, it } from 'vitest';
import { parseSessionLimit } from '../session-limit.js';

describe('parseSessionLimit (T14876)', () => {
  it('defaults to 50 when absent, empty, zero or not a number', () => {
    for (const raw of [null, undefined, '', '0', 'abc', 'NaN', 'Infinity']) {
      expect(parseSessionLimit(raw)).toBe(50);
    }
  });

  it('clamps a negative limit to at least 1, so ?limit=-1 never lists the whole table', () => {
    expect(parseSessionLimit('-1')).toBe(1);
    expect(parseSessionLimit('-500')).toBe(1);
  });

  it('caps at 200 and truncates fractions', () => {
    expect(parseSessionLimit('1000')).toBe(200);
    expect(parseSessionLimit('7.9')).toBe(7);
    expect(parseSessionLimit('25')).toBe(25);
  });
});
