/**
 * Words of a question and of a plan that end differently (T16683).
 *
 * @task T16683
 */

import { describe, expect, it } from 'vitest';
import { askedWork, isAbout, planScores, planWords } from '../plan-wording.js';

describe('plan wording (T16683)', () => {
  it.each([
    ['recover goals after a crash', 'Goal recovery', 'when it crashed', 2, 1],
    ['how do we change release policies', 'Release policy', 'Changing it', 2, 1],
    ['releasing faster builds', 'Faster releases', 'Every build counts', 2, 1],
    // A word the plan does not have takes nothing away.
    ['recover goals after a crash', 'Goal recovery', 'a killed writer', 2, 0],
    // One word of the title does not make it a plan of that work.
    ['plan the mailbox cleanup', 'Plan and mailbox rights', 'cleanup', 1, 1],
    ['recover mail after a crash', 'Goal recovery', 'mail and crash', 1, 2],
  ])('%s: %s (%s)', (question, title, text, inTitle, inText) => {
    const held = planWords(askedWork(question), title, text);
    expect([held.title.length, held.text.length]).toEqual([inTitle, inText]);
    expect(isAbout(held)).toBe(inTitle > 1);
  });

  it('counts a rare word more than a common one, and the title more than the text', () => {
    const [rare, common, titled] = planScores([
      { title: [], text: ['crash'] },
      { title: [], text: ['goal'] },
      { title: ['goal'], text: [] },
    ]);
    expect(rare).toBeGreaterThan(common ?? 0);
    expect(titled).toBeGreaterThan(rare ?? 0);
  });
});
