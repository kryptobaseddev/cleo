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
