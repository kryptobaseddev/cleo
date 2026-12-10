/**
 * Repeated --acceptance flags and stray arguments (T14809).
 *
 * @task T14809
 */
import { describe, expect, it } from 'vitest';
import {
  flagValues,
  mergedAcceptance,
  strayArguments,
  strayArgumentsMessage,
} from '../repeated-flags.js';

describe('repeated flags (T14809)', () => {
  it('reads every value of a repeated flag, in both forms, stopping at --', () => {
    expect(
      flagValues(
        ['T', '--acceptance', 'a', '--acceptance=b', '--files', 'x', '--', '--acceptance', 'z'],
        'acceptance',
      ),
    ).toEqual(['a', 'b']);
    expect(flagValues(['T', '--acceptance'], 'acceptance')).toEqual([]);
    expect(flagValues(['T'], 'acceptance')).toEqual([]);
  });

  it('keeps a value that starts with -- unless it is a bare flag name (T14813)', () => {
    expect(flagValues(['T', '--acceptance', '--files only named'], 'acceptance')).toEqual([
      '--files only named',
    ]);
    expect(flagValues(['T', '--acceptance', '--files', 'x'], 'acceptance')).toEqual([]);
    expect(flagValues(['T', '--acceptance', '--files=x'], 'acceptance')).toEqual([]);
    expect(flagValues(['T', '--acceptance=--files only'], 'acceptance')).toEqual(['--files only']);
  });

  it('keeps a repeated identical --acceptance value once, in order (T14813)', () => {
    expect(mergedAcceptance('a', ['T', '--acceptance', 'a', '--acceptance', 'a'])).toBe('a');
    expect(
      mergedAcceptance('b', ['T', '--acceptance', 'a', '--acceptance', 'b', '--acceptance', 'a']),
    ).toBe('a|b');
    expect(mergedAcceptance('', ['T', '--acceptance', '--x y'])).toBe('--x y');
  });

  it('merges repeated --acceptance values with a pipe, and leaves one value or no argv alone', () => {
    expect(mergedAcceptance('b', ['T', '--acceptance', 'a|x', '--acceptance', 'b'])).toBe('a|x|b');
    expect(mergedAcceptance('a|b', ['T', '--acceptance', 'a|b'])).toBe('a|b');
    expect(mergedAcceptance('a', [])).toBe('a');
    expect(mergedAcceptance(undefined, [])).toBeUndefined();
  });

  it('lists the positional words after the first, and names them in the refusal', () => {
    expect(strayArguments({ _: ['title'] })).toEqual([]);
    expect(strayArguments({})).toEqual([]);
    expect(strayArguments({ _: ['title', 'AC2: second'] })).toEqual(['AC2: second']);
    expect(strayArgumentsMessage('add', ['AC2: second'])).toContain('"AC2: second"');
  });
});
