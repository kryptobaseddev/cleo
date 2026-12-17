/**
 * A truncated `cleo briefing` names the inject command for each withheld
 * recovery section in `_withheldFetch` (T15051).
 *
 * @task T15051
 */

import { describe, expect, it } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createBudgetEnforcement } from '../budget-enforcement.js';

function briefingRequest(scope?: string): DispatchRequest {
  return {
    gateway: 'query',
    domain: 'session',
    operation: 'briefing.show',
    params: { _budget: 200, _budgetMode: 'truncate', ...(scope ? { scope } : {}) },
    source: 'cli',
    requestId: 'req-t15051',
  };
}

const meta: DispatchResponse['meta'] = {
  gateway: 'query',
  domain: 'session',
  operation: 'briefing.show',
  source: 'cli',
  requestId: 'req-t15051',
  timestamp: '2026-12-17T00:00:00.000Z',
  duration_ms: 0,
};

describe('briefing _withheldFetch (T15051)', () => {
  it('maps each withheld recovery section to its inject command', async () => {
    const response = await createBudgetEnforcement()(briefingRequest(), async () => ({
      success: true,
      meta,
      data: {
        warnings: [],
        projectHandoff: { note: 'h'.repeat(4000) },
        lastSession: { note: 'l'.repeat(4000) },
      },
    }));
    expect(response.success).toBe(true);
    expect(response.data).toMatchObject({
      _withheld: { projectHandoff: expect.any(Number), lastSession: expect.any(Number) },
      _withheldFetch: {
        projectHandoff: 'cleo briefing inject --section projectHandoff',
        lastSession: 'cleo briefing inject --section lastSession',
      },
    });
  });

  it('repeats the briefing scope in each command', async () => {
    const response = await createBudgetEnforcement()(briefingRequest('epic:T1'), async () => ({
      success: true,
      meta,
      data: { warnings: [], lastSession: { note: 'l'.repeat(4000) } },
    }));
    expect(response.data).toMatchObject({
      _withheldFetch: { lastSession: 'cleo briefing inject --section lastSession --scope epic:T1' },
    });
  });

  it('names the section the envelope byte cap shortened (T15046 path)', async () => {
    const request = briefingRequest();
    request.params = {};
    // ~3000 tokens: under the briefing token budget, over the 8192-byte cap.
    const response = await createBudgetEnforcement()(request, async () => ({
      success: true,
      meta,
      data: { warnings: [], projectHandoff: { note: 'h'.repeat(12_000) } },
    }));
    expect(response.data).toMatchObject({
      _capped: { trimmed: expect.arrayContaining(['/projectHandoff/note']) },
      _withheldFetch: { projectHandoff: 'cleo briefing inject --section projectHandoff' },
    });
  });
});
