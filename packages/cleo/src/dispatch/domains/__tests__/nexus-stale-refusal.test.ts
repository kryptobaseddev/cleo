/**
 * Index-sensitive nexus answers carry `data.freshness`. An index trailing HEAD
 * by more than `nexus.freshness.maxCommitsBehind` (default 50) answers with the
 * facts in `freshness.staleAnswer` and one background refresh; it is refused
 * with E_NEXUS_INDEX_STALE only under `requireFresh` (T14868; T14008 refused
 * unconditionally). A target missing from a stale index is a retryable
 * not-found (T13922, T14868).
 *
 * @task T14008
 * @task T14868
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GraphIndexFreshness } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '@cleocode/core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockAssess, mockBackground, mockContext, mockImpact, mockResolve, root } = vi.hoisted(
  () => ({
    mockImpact: vi.fn(),
    mockResolve: vi.fn(async (_root: string, id?: string) => id ?? 'proj'),
    mockAssess: vi.fn(),
    mockBackground: vi.fn(),
    mockContext: vi.fn(),
    root: { path: '' },
  }),
);

vi.mock('@cleocode/core/nexus/freshness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/nexus/freshness')>()),
  assessNexusFreshnessForQuery: mockAssess,
  startBackgroundNexusRefresh: mockBackground,
}));
vi.mock('@cleocode/core/nexus/context', () => ({ nexusContext: mockContext }));
vi.mock('@cleocode/core/nexus/impact', () => ({ nexusImpact: mockImpact }));
vi.mock('@cleocode/core/nexus/registry.js', () => ({
  resolveNexusQueryProjectId: mockResolve,
}));
vi.mock('@cleocode/core/project-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/project-scope')>()),
  getProjectRoot: vi.fn(() => root.path),
}));

import { NexusHandler } from '../nexus.js';

/**
 * An indexed project `behindHead` commits behind its checked-out HEAD, and
 * `behindBase` (default the same) behind origin/main.
 */
function assessment(
  behindHead: number,
  status: GraphIndexFreshness['status'] = 'stale',
  behindBase = behindHead,
) {
  return {
    staleFiles: new Set<string>(),
    freshness: {
      indexed: true,
      status,
      lastIndexedAt: '2026-09-25T00:00:00.000Z',
      indexedRevision: '8ad8b52',
      baseRef: 'origin/main',
      baseRevision: 'abc1234',
      commitsBehind: behindBase,
      commitsBehindHead: behindHead,
      ageDays: 29,
      fileCount: 10,
      staleFileCount: status === 'stale' ? 3 : 0,
      stalePaths: [],
      refreshCommand: 'cleo nexus analyze',
      refreshEstimate: 'about 1s',
      checkMs: 0,
    } satisfies GraphIndexFreshness,
  };
}

const found = { success: true, data: { matchCount: 1, results: [{ name: 'alpha' }] } };
const none = { success: true, data: { matchCount: 0, results: [] } };

let handler: NexusHandler;

beforeEach(() => {
  root.path = mkdtempSync(join(tmpdir(), 'cleo-nexus-stale-'));
  handler = new NexusHandler();
  mockAssess.mockReset();
  mockImpact.mockReset();
  mockResolve.mockClear();
  mockContext.mockReset();
  mockBackground.mockReset();
  mockBackground.mockResolvedValue({ started: true, pid: 4242, reason: 'started' });
  delete process.env['CLEO_NEXUS_ALLOW_STALE'];
});

afterEach(() => {
  delete process.env['CLEO_NEXUS_ALLOW_STALE'];
  rmSync(root.path, { recursive: true, force: true });
});

describe('stale nexus answers (T14008 · T14868)', () => {
  it('T15575 refuses a foreign impact project before any refresh or graph read', async () => {
    const malformed = await handler.query('impact', { symbol: 'alpha', projectId: 123 });
    expect(malformed.error?.code).toBe('E_INVALID_INPUT');
    expect(mockResolve).not.toHaveBeenCalled();
    mockResolve.mockRejectedValueOnce(new CleoError(ExitCode.INVALID_INPUT, 'Foreign project'));
    mockAssess.mockResolvedValue(assessment(3239));
    mockImpact.mockResolvedValue({ success: true, data: { targetNodeId: null } });
    const result = await handler.query('impact', { symbol: 'alpha', projectId: 'other' });
    expect(result.success).toBe(false);
    expect(result.error?.exitCode).toBe(ExitCode.INVALID_INPUT);
    expect(mockResolve).toHaveBeenCalledWith(root.path, 'other');
    expect(mockAssess).not.toHaveBeenCalled();
    expect(mockBackground).not.toHaveBeenCalled();
    expect(mockImpact).not.toHaveBeenCalled();
  });

  it('T15575 forwards coverage detail and the resolved project for both impact attempts', async () => {
    mockResolve.mockResolvedValueOnce('canonical');
    mockAssess.mockResolvedValueOnce(assessment(10)).mockResolvedValueOnce(assessment(0, 'fresh'));
    mockImpact
      .mockResolvedValueOnce({ success: true, data: { targetNodeId: null } })
      .mockResolvedValueOnce({
        success: true,
        data: { targetNodeId: 'src/a.ts::alpha', totalImpact: 0, affected: [] },
      });
    const result = await handler.query('impact', {
      symbol: 'alpha',
      projectId: 'alias',
      coverageDetail: true,
      depth: 2,
      why: true,
    });
    expect(result.data).toMatchObject({
      targetNodeId: 'src/a.ts::alpha',
      totalImpact: 0,
      affected: [],
    });
    expect(mockAssess.mock.calls[1]?.[1]).toMatchObject({ force: true });
    expect(mockResolve).toHaveBeenCalledTimes(1);
    for (const call of [1, 2])
      expect(mockImpact).toHaveBeenNthCalledWith(call, root.path, {
        symbol: 'alpha',
        projectId: 'canonical',
        coverageDetail: true,
        depth: 2,
        why: true,
      });
  });

  it('T15575 distinguishes stale, explicitly allowed, strict and fresh impact misses', async () => {
    mockAssess.mockResolvedValue(assessment(10));
    mockImpact.mockResolvedValue({
      success: true,
      data: { targetNodeId: null, riskLevel: 'UNKNOWN' },
    });
    const params = { symbol: 'missing', noRefresh: true };
    const stale = await handler.query('impact', params);
    expect(stale.error).toMatchObject({
      code: 'E_NOT_FOUND',
      retryable: true,
      details: { retryable: true },
    });
    expect((await handler.query('impact', { ...params, allowStale: true })).success).toBe(true);
    const strict = await handler.query('impact', {
      ...params,
      allowStale: true,
      requireFresh: true,
    });
    expect(strict.error?.code).toBe('E_NEXUS_INDEX_STALE');
    mockAssess.mockResolvedValue(assessment(0, 'fresh'));
    const fresh = await handler.query('impact', params);
    expect(fresh.success).toBe(true);
    expect(fresh.data).toMatchObject({ targetNodeId: null, riskLevel: 'UNKNOWN' });
    expect(mockBackground).not.toHaveBeenCalled();
  });

  it('answers an index past the threshold with the facts and one background refresh (T14868)', async () => {
    mockAssess.mockResolvedValue(assessment(3239));
    mockContext.mockResolvedValue(found);

    const result = await handler.query('context', { symbol: 'alpha', projectId: 'proj' });

    expect(result.success).toBe(true);
    expect(mockBackground).toHaveBeenCalledTimes(1);
    expect(result.data).toMatchObject({
      matchCount: 1,
      freshness: {
        commitsBehindHead: 3239,
        staleAnswer: {
          maxCommitsBehind: 50,
          staleFileCount: 3,
          backgroundRefresh: { started: true, pid: 4242 },
        },
      },
    });
  });

  it('refuses an index past the threshold under requireFresh, naming the reindex command', async () => {
    mockAssess.mockResolvedValue(assessment(3239));
    mockContext.mockResolvedValue(found);

    const result = await handler.query('context', {
      symbol: 'alpha',
      projectId: 'proj',
      requireFresh: true,
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_NEXUS_INDEX_STALE');
    expect(result.error?.message).toContain('3239 commit(s) behind the checked-out HEAD');
    // T14867: the fix is exactly the runnable reindex command.
    expect(result.error?.fix).toBe(`cleo nexus analyze ${JSON.stringify(root.path)}`);
    expect(result.error?.details).toMatchObject({ commitsBehind: 3239, maxCommitsBehind: 50 });
    expect(mockContext).not.toHaveBeenCalled();
  });

  it('answers with data.freshness when the caller allows a stale answer', async () => {
    mockAssess.mockResolvedValue(assessment(3239));
    mockContext.mockResolvedValue(found);

    const viaParam = await handler.query('context', {
      symbol: 'alpha',
      projectId: 'proj',
      allowStale: true,
    });
    process.env['CLEO_NEXUS_ALLOW_STALE'] = '1';
    const viaEnv = await handler.query('context', { symbol: 'alpha', projectId: 'proj' });

    for (const result of [viaParam, viaEnv]) {
      expect(result.success).toBe(true);
      expect((result.data as { freshness: unknown }).freshness).toMatchObject({
        status: 'stale',
        indexedRevision: '8ad8b52',
        baseRef: 'origin/main',
        commitsBehind: 3239,
        commitsBehindHead: 3239,
        changedFilesSinceIndex: null,
        refreshCooldownUntil: null,
        ageDays: 29,
        lastIndexedAt: '2026-09-25T00:00:00.000Z',
        missingFileCount: null,
        missingPaths: [],
        communitiesSkipped: null,
      });
    }
  });

  it('carries indexed files gone from disk in data.freshness (T14021)', async () => {
    const withMissing = assessment(10);
    mockAssess.mockResolvedValue({
      ...withMissing,
      freshness: {
        ...withMissing.freshness,
        missingFileCount: 2,
        missingPaths: ['clone/a.ts', 'clone/b.ts'],
      },
    });
    mockContext.mockResolvedValue(found);

    const result = await handler.query('context', { symbol: 'alpha', projectId: 'proj' });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      freshness: { missingFileCount: 2, missingPaths: ['clone/a.ts', 'clone/b.ts'] },
    });
  });

  it('answers within the threshold and carries the freshness block', async () => {
    mockAssess.mockResolvedValue(assessment(10));
    mockContext.mockResolvedValue(found);

    const result = await handler.query('context', { symbol: 'alpha', projectId: 'proj' });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ matchCount: 1, freshness: { commitsBehind: 10 } });
  });

  it('a symbol missing from a stale index is a retryable not-found, a fresh one a genuine no-match', async () => {
    mockContext.mockResolvedValue(none);
    mockAssess.mockResolvedValue(assessment(10));
    const stale = await handler.query('context', { symbol: 'newSymbol', projectId: 'proj' });
    expect(mockAssess.mock.calls[1]?.[1]).toMatchObject({ force: true });
    expect(stale.success).toBe(false);
    expect(stale.error?.code).toBe('E_NOT_FOUND');
    expect(stale.error?.message).toContain('missing from an index that is stale for this checkout');
    expect(stale.error?.details).toMatchObject({ retryable: true });
    // T14867: the envelope agrees with its details.
    expect(stale.error?.retryable).toBe(true);
    // Under requireFresh it is still refused as stale.
    const strict = await handler.query('context', {
      symbol: 'newSymbol',
      projectId: 'proj',
      requireFresh: true,
    });
    expect(strict.error?.code).toBe('E_NEXUS_INDEX_STALE');

    // Fresh for this checkout, though its branch is far behind main: a genuine no-match.
    mockAssess.mockResolvedValue(assessment(0, 'fresh', 3239));
    const fresh = await handler.query('context', { symbol: 'newSymbol', projectId: 'proj' });
    expect(fresh.success).toBe(true);
    expect(fresh.data).toMatchObject({
      matchCount: 0,
      freshness: { commitsBehindHead: 0, commitsBehind: 3239 },
    });
  });

  it('a fresh index on a branch or worktree far behind main answers normally', async () => {
    // Reindexed where it stands after main moved on: nothing to refuse.
    mockAssess.mockResolvedValue(assessment(0, 'fresh', 3239));
    mockContext.mockResolvedValue(found);

    const result = await handler.query('context', { symbol: 'alpha', projectId: 'proj' });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ matchCount: 1, freshness: { commitsBehind: 3239 } });
  });
});
