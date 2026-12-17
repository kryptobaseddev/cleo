/**
 * `cleo show` records an unreadable runbook as a warning instead of
 * swallowing it (T15039).
 *
 * @task T15039
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../docs/runbook.js', () => ({
  readTaskRunbook: vi.fn(async () => {
    throw new Error('blob missing');
  }),
}));

import { drainWarnings } from '../../output.js';
import { readShowRunbook } from '../show.js';

afterEach(() => {
  drainWarnings();
});

describe('readShowRunbook', () => {
  it('records W_RUNBOOK_UNREADABLE and leaves the runbook out when it cannot be read', async () => {
    drainWarnings();
    const runbook = await readShowRunbook('/nowhere', 'T4012', [
      { attachmentId: 'att_1', kind: 'blob', slug: 'sweep', type: 'runbook' },
    ]);
    expect(runbook).toBeNull();
    const warnings = drainWarnings() ?? [];
    expect(warnings).toEqual([
      expect.objectContaining({
        code: 'W_RUNBOOK_UNREADABLE',
        message: expect.stringContaining('blob missing'),
      }),
    ]);
  });

  it('reads nothing and warns nothing when no attachment is a runbook', async () => {
    drainWarnings();
    expect(
      await readShowRunbook('/nowhere', 'T4012', [{ attachmentId: 'a', kind: 'blob' }]),
    ).toBeNull();
    expect(drainWarnings() ?? []).toEqual([]);
  });
});
