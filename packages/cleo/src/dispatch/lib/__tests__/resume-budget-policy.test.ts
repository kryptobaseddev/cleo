/**
 * Dispatch budget policies after T14994: `cleo resume` dispatches nothing and
 * fits its own ceiling, so neither its board id nor `session.resume` (the
 * operation of `cleo session resume <id>`) has a dispatch policy.
 *
 * @task T14994
 */

import { describe, expect, it } from 'vitest';
import { RESUME_BOARD_OPERATION } from '../../../cli/commands/resume.js';
import { BUDGET_POLICIES } from '../budget-ceilings.js';

describe('dispatch budget policies (T14994)', () => {
  it('leaves session.resume with its old, unenforced policy', () => {
    expect(BUDGET_POLICIES['session.resume']).toBeUndefined();
  });

  it('reports the board under its own operation id, with no dispatch policy', () => {
    expect(RESUME_BOARD_OPERATION).toBe('resume.board');
    expect(BUDGET_POLICIES[RESUME_BOARD_OPERATION]).toBeUndefined();
  });
});
