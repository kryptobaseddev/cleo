/**
 * Integration test for the LIVE MVI budget-enforcement chokepoint (T11350).
 *
 * Proves the LAFS budget engine — dead (test-only) before this epic — is now
 * invoked inside the REAL dispatch pipeline. An over-budget envelope sent
 * through `createCliDispatcher()` is asserted to be either TRUNCATED (truncate
 * mode) or replaced with an `E_MVI_BUDGET_EXCEEDED` error envelope (error mode),
 * and an under-budget envelope passes through untouched (zero regressions).
 *
 * The over-budget condition is forced via the per-request `_budget` override
 * the chokepoint honors, combined with a mocked engine that returns a large
 * payload — no reliance on real data size.
 *
 * @task T11350
 * @epic T11285 EP-MVI-PRIMITIVE
 * @saga T11283 SG-COGNITIVE-SUBSTRATE
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A large list payload guaranteed to blow any small token budget.
const BIG_LIST = Array.from({ length: 200 }, (_, i) => ({
  id: `T${1000 + i}`,
  title: 'x'.repeat(200),
  status: 'pending',
  body: 'y'.repeat(400),
}));

vi.mock('@cleocode/core/tasks/show', () => ({
  taskShowOperation: vi.fn(() => ({ success: true, data: { id: 'T001', title: 'Test' } })),
}));
const listPage = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/core/tasks/list', () => ({ taskList: listPage }));
vi.mock('@cleocode/core/tasks/find', () => ({
  taskFind: () => ({ success: true, data: { results: BIG_LIST } }),
}));

vi.mock('../../../../../core/src/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../../core/src/paths.js')>(
    '../../../../../core/src/paths.js',
  );
  return { ...actual, getProjectRoot: vi.fn(() => '/mock/project') };
});

import { dispatchRaw, resetCliDispatcher } from '../../adapters/cli.js';
import { BUDGET_EXCEEDED_CODE } from '../../lib/budget.js';

describe('budget-enforcement chokepoint is LIVE in real dispatch (T11350)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listPage.mockReturnValue({ success: true, data: { tasks: BIG_LIST } });
    resetCliDispatcher();
  });

  afterEach(() => {
    resetCliDispatcher();
  });

  it('rejects an oversized protected task page without separating counts from rows', async () => {
    const response = await dispatchRaw('query', 'tasks', 'list', {
      _budget: 50,
      _budgetMode: 'truncate',
      _projection: 'full',
    });
    expect(response.success).toBe(false);
    expect(response.error).toMatchObject({
      code: BUDGET_EXCEEDED_CODE,
      details: { budget: 50, withinBudget: false },
    });
  });

  it('truncate mode: an over-budget envelope is shrunk below the budget', async () => {
    // T14994 protects tasks. A successful cut can omit only the optional detail.
    listPage.mockReturnValueOnce({ success: true, data: { tasks: [], history: BIG_LIST } });
    const response = await dispatchRaw('query', 'tasks', 'list', {
      // Per-request override forces the chokepoint to engage with a tiny budget.
      _budget: 50,
      _budgetMode: 'truncate',
      // Opt out of MVI record projection so the budget engine (not projection)
      // is what shrinks the payload — isolates the chokepoint under test.
      _projection: 'full',
    });

    // The dispatcher still reports success — truncation is a graceful degrade.
    expect(response.success, JSON.stringify(response.error)).toBe(true);
    const be = (response.meta as Record<string, unknown>)['_budgetEnforcement'] as Record<
      string,
      unknown
    >;
    expect(be).toBeDefined();
    expect(be['budget']).toBe(50);
    expect(be['mode']).toBe('truncate');
    expect(be['truncated']).toBe(true);
    expect(be['withinBudget']).toBe(true);
    expect(response.data).toMatchObject({ tasks: [], _truncatedFields: ['history'] });
  });

  it('error mode: an over-budget envelope becomes E_MVI_BUDGET_EXCEEDED', async () => {
    const response = await dispatchRaw('query', 'tasks', 'find', {
      query: 'x',
      _budget: 30,
      _budgetMode: 'error',
      _projection: 'full',
    });

    expect(response.success).toBe(false);
    expect(response.error?.code).toBe(BUDGET_EXCEEDED_CODE);
    const details = response.error?.details as Record<string, unknown> | undefined;
    expect(typeof details?.['estimatedTokens']).toBe('number');
    expect(details?.['budget']).toBe(30);
  });

  it('zero regression: an under-budget envelope passes through unchanged', async () => {
    const response = await dispatchRaw('query', 'tasks', 'show', { taskId: 'T001' });
    expect(response.success, JSON.stringify(response.error)).toBe(true);
    expect(response.data).toEqual({ id: 'T001', title: 'Test' });
    // tasks.show has no budget policy and no override, so no enforcement meta.
    const be = (response.meta as Record<string, unknown>)['_budgetEnforcement'];
    expect(be).toBeUndefined();
  });

  it('zero regression: a generous budget never truncates', async () => {
    const response = await dispatchRaw('query', 'tasks', 'list', {
      _budget: 1_000_000,
      _budgetMode: 'truncate',
      _projection: 'full',
    });
    expect(response.success, JSON.stringify(response.error)).toBe(true);
    const be = (response.meta as Record<string, unknown>)['_budgetEnforcement'] as Record<
      string,
      unknown
    >;
    expect(be['truncated']).toBe(false);
    expect(be['withinBudget']).toBe(true);
  });
});
