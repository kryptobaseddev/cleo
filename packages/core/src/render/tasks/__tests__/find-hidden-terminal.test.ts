/**
 * `renderFind` reports the terminal matches an open-only search left out.
 *
 * @task T14929
 */

import { describe, expect, it } from 'vitest';
import { renderFind } from '../find.js';

const row = { id: 'T1', title: 'open task', status: 'pending', priority: 'medium' };

describe('renderFind hidden terminal matches (T14929)', () => {
  it('names the hidden count beside results', () => {
    const out = renderFind({ results: [row], total: 1, hiddenTerminal: 3 }, false);
    expect(out).toContain('3 done, cancelled or archived matches hidden');
    expect(out).toContain('--all');
  });

  it('names the hidden count when nothing open matched', () => {
    expect(renderFind({ results: [], total: 0, hiddenTerminal: 1 }, false)).toBe(
      'No open tasks matched. 1 done, cancelled or archived match hidden; re-run with --all to include it.',
    );
  });

  it('names the plan of a task that has one (T16616)', () => {
    const out = renderFind({ results: [{ ...row, plan: 'queue-plan' }], total: 1 }, false);
    expect(out).toContain('Plan: cleo docs fetch queue-plan');
    expect(renderFind({ results: [row], total: 1 }, false)).not.toContain('Plan:');
  });

  it('says nothing extra when nothing was hidden', () => {
    expect(renderFind({ results: [row], total: 1 }, false)).not.toContain('hidden');
    expect(renderFind({ results: [], total: 0 }, false)).toBe('No matching tasks found.');
  });
});
