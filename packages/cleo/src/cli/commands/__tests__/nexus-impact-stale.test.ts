/**
 * `cleo nexus impact` (the direct CLI path, not dispatch) answers a stale
 * index with a W_NEXUS_INDEX_STALE warning, the freshness facts and one
 * background refresh, refusing with exit 111 only under --require-fresh
 * (T14868; was an unconditional refusal in T14008). A target missing from a
 * stale index is a retryable not-found, not exit 111 (T13922, T14868).
 *
 * @task T14008
 * @task T14868
 */

import type { GraphIndexFreshness } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockAssess, mockBackground, mockImpact, mockCliError, mockCliOutput } = vi.hoisted(() => ({
  mockAssess: vi.fn(),
  mockBackground: vi.fn(),
  mockImpact: vi.fn(),
  mockCliError: vi.fn(),
  mockCliOutput: vi.fn(),
}));

vi.mock('@cleocode/core/nexus/freshness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/nexus/freshness.js')>()),
  assessNexusFreshnessForQuery: mockAssess,
  startBackgroundNexusRefresh: mockBackground,
  readNexusStalePolicy: vi.fn(async (_root: string, options: { allowStale?: boolean }) => ({
    maxCommitsBehind: 50,
    allowStale: options.allowStale === true,
  })),
}));
vi.mock('@cleocode/core/nexus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/nexus')>()),
  getSymbolImpact: mockImpact,
}));
vi.mock('@cleocode/core/nexus/registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/nexus/registry.js')>()),
  resolveNexusQueryProjectId: vi.fn(async () => 'proj'),
}));
vi.mock('@cleocode/core/project-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/project-scope')>()),
  getProjectRoot: vi.fn(() => '/repo'),
}));
vi.mock('../../renderers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../renderers/index.js')>()),
  cliError: mockCliError,
  cliOutput: mockCliOutput,
}));

import { nexusCommand } from '../nexus.js';

/** Freshness `behindHead` commits behind HEAD and `behindBase` behind origin/main. */
function assessment(behindHead: number, behindBase: number, status: GraphIndexFreshness['status']) {
  return {
    staleFiles: new Set<string>(),
    freshness: {
      indexed: true,
      status,
      lastIndexedAt: '2026-10-24T00:00:00.000Z',
      indexedRevision: 'abc1234',
      baseRef: 'origin/main',
      baseRevision: 'def5678',
      commitsBehind: behindBase,
      commitsBehindHead: behindHead,
      ageDays: 0,
      fileCount: 10,
      staleFileCount: status === 'stale' ? 2 : 0,
      stalePaths: [],
      refreshCommand: 'cleo nexus analyze',
      refreshEstimate: 'about 1s',
      checkMs: 0,
    } satisfies GraphIndexFreshness,
  };
}

/** Run `cleo nexus impact <symbol>` with extra flags. */
async function impact(extra: Record<string, unknown> = {}): Promise<void> {
  const sub = nexusCommand.subCommands?.['impact'];
  if (!sub || typeof sub !== 'object' || !('run' in sub) || !sub.run) throw new Error('no impact');
  await sub.run({
    args: { _: [], symbol: 'alpha', depth: '3', ...extra },
    rawArgs: [],
    cmd: sub,
  } as Parameters<NonNullable<typeof sub.run>>[0]);
}

const affected = {
  query: 'alpha',
  projectId: 'proj',
  targetNodeId: 'src/a.ts::alpha',
  targetLabel: 'alpha',
  riskLevel: 'LOW',
  totalImpact: 0,
  maxDepth: 3,
  affected: [],
};

beforeEach(() => {
  mockAssess.mockReset();
  mockBackground.mockReset();
  mockBackground.mockResolvedValue({ started: true, pid: 4242, reason: 'started' });
  mockImpact.mockReset();
  mockCliError.mockReset();
  mockCliOutput.mockReset();
  process.exitCode = 0;
});

afterEach(() => {
  process.exitCode = 0;
});

describe('cleo nexus impact on a stale index (T14008 · T14868)', () => {
  it('answers an index far behind HEAD with the facts and one background refresh (T14868)', async () => {
    mockAssess.mockResolvedValue(assessment(3239, 3239, 'stale'));
    mockImpact.mockResolvedValue(affected);

    await impact();

    expect(mockCliError).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
    expect(mockBackground).toHaveBeenCalledTimes(1);
    expect(mockCliOutput.mock.calls[0]?.[0]).toMatchObject({
      targetNodeId: 'src/a.ts::alpha',
      freshness: {
        commitsBehindHead: 3239,
        staleAnswer: {
          commitsBehindHead: 3239,
          maxCommitsBehind: 50,
          staleFileCount: 2,
          backgroundRefresh: { started: true, pid: 4242 },
        },
      },
    });
  });

  it('--no-refresh answers from the index as it stands, starting nothing', async () => {
    mockAssess.mockResolvedValue(assessment(3239, 3239, 'stale'));
    mockImpact.mockResolvedValue(affected);

    await impact({ 'no-refresh': true });

    expect(mockCliError).not.toHaveBeenCalled();
    expect(mockBackground).not.toHaveBeenCalled();
    expect(mockAssess.mock.calls[0]?.[1]).toMatchObject({ refresh: false });
  });

  it('--require-fresh refuses an index far behind HEAD with exit 111 and the reindex command', async () => {
    mockAssess.mockResolvedValue(assessment(3239, 3239, 'stale'));

    await impact({ 'require-fresh': true });

    expect(mockImpact).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(111);
    const [message, code, error] = mockCliError.mock.calls[0] ?? [];
    expect(message).toContain('3239 commit(s) behind the checked-out HEAD');
    expect(code).toBe(111);
    expect(error).toMatchObject({ name: 'E_NEXUS_INDEX_STALE' });
    // T14867: the fix is exactly the runnable reindex command.
    expect(error?.fix).toBe('cleo nexus analyze "/repo"');
    // The message keeps the guidance; --require-fresh is what refused (T14868).
    expect(message).toContain('--require-fresh');
  });

  it('answers a fresh index on a branch far behind main, with the freshness block', async () => {
    mockAssess.mockResolvedValue(assessment(0, 3239, 'fresh'));
    mockImpact.mockResolvedValue(affected);

    await impact();

    expect(mockCliError).not.toHaveBeenCalled();
    expect(mockCliOutput.mock.calls[0]?.[0]).toMatchObject({
      targetNodeId: 'src/a.ts::alpha',
      freshness: { commitsBehindHead: 0, commitsBehind: 3239 },
    });
  });

  it('a target missing from a stale index is a retryable not-found after a forced refresh (T13922 · T14868)', async () => {
    mockImpact.mockResolvedValue({ ...affected, targetNodeId: null, riskLevel: 'UNKNOWN' });
    mockAssess.mockResolvedValue(assessment(3, 3, 'stale'));
    await impact();
    expect(mockAssess.mock.calls[1]?.[1]).toMatchObject({ force: true });
    expect(process.exitCode).toBe(4);
    const [message, code, error] = mockCliError.mock.calls[0] ?? [];
    expect(code).toBe(4);
    expect(message).toContain('stale for this checkout');
    expect(error).toMatchObject({
      name: 'E_NOT_FOUND',
      // T14867: the envelope agrees with its details.
      retryable: true,
      details: { retryable: true },
    });

    mockCliError.mockReset();
    process.exitCode = 0;
    mockAssess.mockResolvedValue(assessment(0, 3, 'fresh'));
    await impact();
    expect(mockCliError).not.toHaveBeenCalled();
    expect(mockCliOutput).toHaveBeenCalled();
  });

  it('--allow-stale answers the stale index', async () => {
    mockAssess.mockResolvedValue(assessment(3239, 3239, 'stale'));
    mockImpact.mockResolvedValue(affected);

    await impact({ 'allow-stale': true });

    expect(mockCliError).not.toHaveBeenCalled();
    expect(mockCliOutput.mock.calls[0]?.[0]).toMatchObject({
      freshness: { commitsBehindHead: 3239 },
    });
  });
});
