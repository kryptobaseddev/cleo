/**
 * `cleo resume` budget policy (T14994): the board has its own operation id,
 * truncates instead of refusing, and `cleo session resume <id>` keeps its old
 * (unenforced) policy.
 *
 * @task T14994
 */

import { describe, expect, it } from 'vitest';
import { enforceBudget } from '../budget.js';
import {
  BUDGET_POLICIES,
  RESUME_BOARD_OPERATION,
  RESUME_BUDGET_POLICY,
  RESUME_TOKEN_CEILING,
} from '../budget-ceilings.js';

describe('cleo resume budget policy (T14994)', () => {
  it('keys the board under its own operation id, never session.resume', () => {
    expect(RESUME_BOARD_OPERATION).not.toBe('session.resume');
    expect(BUDGET_POLICIES[RESUME_BOARD_OPERATION]).toEqual({
      budget: RESUME_TOKEN_CEILING,
      mode: 'truncate',
    });
    // `cleo session resume <id>` dispatches session.resume and stays unenforced.
    expect(BUDGET_POLICIES['session.resume']).toBeUndefined();
  });

  it('truncates an oversized board with an explicit marker instead of refusing it', () => {
    const rows = Array.from({ length: 400 }, (_, i) => ({ id: `T${i}`, title: 'x'.repeat(200) }));
    const board = { sections: {}, summary: { next: 'cleo resume' }, epics: { items: rows } };
    const { response, exceeded } = enforceBudget({ data: board }, RESUME_BUDGET_POLICY);
    expect(exceeded).toBe(false);
    const meta = response['meta'] as Record<string, Record<string, unknown>>;
    expect(meta['_budgetEnforcement']).toMatchObject({ truncated: true, withinBudget: true });
    expect(response['data']).toMatchObject({ _truncated: true, _truncatedFields: ['epics'] });
    expect(response['data']).toHaveProperty('sections');
  });
});
