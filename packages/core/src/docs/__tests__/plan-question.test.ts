/**
 * Which plan an owner question is about, with several plans under one task (T16683).
 *
 * @task T16683
 */

import { describe, expect, it } from 'vitest';
import { plansAsked } from '../plan-question.js';

const SHORT = { id: 'att_1-a', slug: 'goal-recovery', title: 'Goal recovery' };
const LONG = { id: 'att_1-b', slug: 'goal-recovery-v2', title: 'Goal recovery across providers' };
const WORD = { id: 'att_1-c', slug: 'release', title: 'Release' };
const PLANS = [SHORT, LONG, WORD];

describe('plansAsked (T16683)', () => {
  it.each([
    ['Accept goal-recovery as written?', [SHORT.id]],
    ['Accept goal-recovery-v2 as written?', [LONG.id]],
    ['Accept "Goal recovery" as written?', [SHORT.id]],
    ['Accept GOAL RECOVERY across providers?', [LONG.id]],
    ['Is Goal recovery replaced by Goal recovery across providers?', [LONG.id, SHORT.id]],
    ['May this go on? (cleo plan release)', [WORD.id]],
    ['Accept `release`?', [WORD.id]],
    // About something else, or it cannot be told which.
    ['May the release go out today?', []],
    ['May agents open the old mailboxes?', []],
    ['Start this plan?', []],
    ['Is the goal-recovery-v20 draft of any use?', []],
  ])('%s', (question, ids) => {
    expect(plansAsked(question, PLANS)).toEqual(ids);
  });

  it('takes "the plan" for the only plan of the task', () => {
    expect(plansAsked('Start this plan?', [LONG])).toEqual([LONG.id]);
    expect(plansAsked('May agents open the old mailboxes?', [LONG])).toEqual([]);
  });
});
