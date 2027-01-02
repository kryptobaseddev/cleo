import { describe, expect, it } from 'vitest';
import { mergeSections } from '../merge-diverged.js';
import { joinSections, splitDocIntoSections } from '../section-merge.js';

const A = '## Alpha\n\na\n';
const B = '## Beta\n\nb\n';
const C = '## Gamma\n\nc\n';
const doc = (...sections: string[]) => ['# Doc\n\nintro\n', ...sections].join('\n');
const merge = (base: string | null, head: string, incoming: string) => {
  const out = mergeSections(
    base === null ? null : splitDocIntoSections(base),
    splitDocIntoSections(head),
    splitDocIntoSections(incoming),
  );
  return { text: joinSections(out.sections), conflicts: out.conflicts };
};
const edited = (s: string) => s.replace(/\n(\w)\n$/, '\n$1 edited\n');

describe('a three-way merge of sections (T16726)', () => {
  const base = doc(A, B, C);
  // Each case both ways round: what one side did and the other edited.
  const cases: Array<[string, string, string, string, string[]]> = [
    ['two sections', doc(edited(A), B, C), doc(A, edited(B), C), doc(edited(A), edited(B), C), []],
    ['moved and edited', doc(B, C, A), doc(edited(A), B, C), doc(B, C, edited(A)), []],
    [
      'renamed and edited',
      doc(A.replace('Alpha', 'First'), B, C),
      doc(edited(A), B, C),
      doc(edited(A).replace('Alpha', 'First'), B, C),
      [],
    ],
    ['deleted and another edited', doc(B, C), doc(A, edited(B), C), doc(edited(B), C), []],
    [
      'added and edited',
      doc(A, '## New\n\nn\n', B, C),
      doc(A, edited(B), C),
      doc(A, '## New\n\nn\n', edited(B), C),
      [],
    ],
    ['the same change', doc(edited(A), B, C), doc(edited(A), B, C), doc(edited(A), B, C), []],
  ];
  for (const [name, one, other, want, conflicts] of cases) {
    it(name, () => {
      expect(merge(base, one, other)).toEqual({ text: want, conflicts });
      expect(merge(base, other, one)).toEqual({ text: want, conflicts });
    });
  }

  it('deleted on one side and edited on the other is a conflict, and the head stands', () => {
    expect(merge(base, doc(B, C), doc(edited(A), B, C))).toEqual({
      text: doc(B, C),
      conflicts: ['h-alpha'],
    });
    expect(merge(base, doc(edited(A), B, C), doc(B, C))).toEqual({
      text: doc(edited(A), B, C),
      conflicts: ['h-alpha'],
    });
  });

  it('edited on both sides is a conflict, and the other sections still merge', () => {
    const other = A.replace('\na\n', '\nother\n');
    expect(merge(base, doc(edited(A), B, C), doc(other, B, edited(C)))).toEqual({
      text: doc(edited(A), B, edited(C)),
      conflicts: ['h-alpha'],
    });
  });

  it('a repeated heading is not followed by its place', () => {
    const twice = doc(A, A.replace('\na\n', '\nsecond\n'));
    const out = merge(
      twice,
      doc(A.replace('\na\n', '\nsecond\n')),
      doc(edited(A), A.replace('\na\n', '\nsecond\n')),
    );
    expect(out.text).toBe(doc(A.replace('\na\n', '\nsecond\n')));
    expect(out.conflicts).toEqual(['h-alpha']);
  });

  it('without a readable ancestor nothing is dropped', () => {
    expect(merge(null, doc(A, B), doc(edited(A), C))).toEqual({
      text: doc(A, C, B),
      conflicts: ['h-alpha'],
    });
  });
});
