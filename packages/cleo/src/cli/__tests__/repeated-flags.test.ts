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

  it('treats a bare -- after --acceptance as the end of the flags, not a criterion (T14813)', () => {
    expect(flagValues(['T', '--acceptance', '--', '--x'], 'acceptance')).toEqual([]);
    expect(mergedAcceptance('', ['T', '--acceptance', '--', '--x'])).toBe('');
    expect(flagValues(['T', '--acceptance', 'a', '--acceptance', '--', 'b'], 'acceptance')).toEqual(
      ['a'],
    );
  });

  it('keeps --my_flag and other non-flag-shaped -- words as criteria (T14813)', () => {
    expect(flagValues(['T', '--acceptance', '--my_flag'], 'acceptance')).toEqual(['--my_flag']);
    expect(flagValues(['T', '--acceptance', '--9'], 'acceptance')).toEqual(['--9']);
  });

  it('dedupes ignoring case and surrounding space, keeping the first spelling (T14813)', () => {
    expect(
      mergedAcceptance('x', [
        'T',
        '--acceptance',
        'Done',
        '--acceptance',
        'done ',
        '--acceptance',
        ' DONE',
      ]),
    ).toBe('Done');
    expect(
      mergedAcceptance('x', [
        'T',
        '--acceptance',
        'Done',
        '--acceptance',
        'ship it',
        '--acceptance',
        'DONE ',
      ]),
    ).toBe('Done|ship it');
  });

  it('keeps a criterion that holds a pipe of its own whole (T14813)', () => {
    const merged = mergedAcceptance('x', [
      'T',
      '--acceptance',
      '["literal a|b"]',
      '--acceptance',
      'c',
    ]);
    expect(JSON.parse(merged ?? '')).toEqual(['literal a|b', 'c']);
  });

  it('T14852: repeated --acceptance keeps a criterion whose pipe is escaped or quoted, on add and update alike', () => {
    // The escaped pipe stays inside its criterion, so the merged list is handed on as JSON.
    const escaped = mergedAcceptance('c', ['T', '--acceptance', 'a\\|b', '--acceptance', 'c']);
    expect(JSON.parse(escaped ?? '')).toEqual(['a|b', 'c']);
    expect(
      mergedAcceptance('c', ['T', '--acceptance', "carries 'x'|'y', comma", '--acceptance', 'c']),
    ).toBe("carries 'x'|'y', comma|c");
    expect(
      mergedAcceptance('c', [
        'T',
        '--acceptance',
        'carries fallback assignee or filer',
        '--acceptance=c',
      ]),
    ).toBe('carries fallback assignee or filer|c');
  });

  it('dedupes across a pipe list (T14813)', () => {
    expect(mergedAcceptance('a', ['T', '--acceptance', 'a|b', '--acceptance', 'a'])).toBe('a|b');
    expect(mergedAcceptance('b', ['T', '--acceptance', 'a', '--acceptance', 'A|b|B'])).toBe('a|b');
    expect(
      mergedAcceptance('x', [
        'T',
        '--acceptance',
        'ENUM (hot|cold)',
        '--acceptance',
        'ENUM (hot|cold)',
      ]),
    ).toBe('ENUM (hot|cold)');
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
