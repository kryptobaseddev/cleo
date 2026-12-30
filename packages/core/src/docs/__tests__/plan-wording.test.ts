/**
 * Words of a question and of a plan that end differently (T16683).
 *
 * @task T16683
 */

import { describe, expect, it } from 'vitest';
import { askedWork, planFit } from '../plan-wording.js';

describe('plan wording (T16683)', () => {
  it.each([
    ['recover goals after a crash', 'Goal recovery', 'when it crashed', 2],
    ['how do we change release policies', 'Release policy', 'Changing it', 2],
    ['releasing faster builds', 'Faster releases', 'Every build counts', 2],
    // One word of the title is not enough, and neither is a word the plan does not have.
    ['plan the mailbox cleanup', 'Plan and mailbox rights', 'cleanup', 0],
    ['recover mail after a crash', 'Goal recovery', 'mail and crash', 0],
    ['recover goals after a flood', 'Goal recovery', 'when it crashed', 0],
  ])('%s: %s', (question, title, text, fit) => {
    expect(planFit(askedWork(question), title, text)).toBe(fit);
  });
});
