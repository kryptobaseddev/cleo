/**
 * Tests for sleep-consolidation.ts — LLM-driven background memory hygiene.
 *
 * Tests cover:
 * - runSleepConsolidation: config gate (disabled), no-API-key graceful no-op
 * - stepMergeDuplicates: structural merge fallback, LLM merge decision
 * - stepPruneStale: no candidates, LLM preserve decision, structural prune
 * - stepStrengthenPatterns: no candidates, LLM synthesis, pattern stored
 * - stepGenerateInsights: too few observations, cluster + insight stored
 * - All LLM call failures are caught and result in graceful degradation
 *
 * Uses mocked Anthropic fetch and mocked memory-sqlite / store functions.
 *
 * @task T555
 * @epic T549
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ============================================================================
// Hoisted mock factories
// ============================================================================

const {
  mockGetBrainDb,
  mockGetBrainNativeDb,
  mockStoreLearning,
  mockStorePattern,
  mockLoadConfig,
  mockResolveKey,
  mockResolveCredentials,
  mockExecuteForRole,
} = vi.hoisted(() => ({
  // Drizzle handle: the merge step records its supersedes edge through
  // insert(...).values(...).onConflictDoNothing().returning(...).all(); one
  // returned row means the edge was new (T14639, T14640).
  mockGetBrainDb: vi.fn().mockResolvedValue({
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({ returning: () => ({ all: () => [{ fromId: 'x' }] }) }),
      }),
    }),
  }),
  mockGetBrainNativeDb: vi.fn(),
  mockStoreLearning: vi.fn().mockResolvedValue({ id: 'L-test-001', stored: true }),
  mockStorePattern: vi.fn().mockResolvedValue({ id: 'P-test-001', stored: true }),
  mockLoadConfig: vi.fn(),
  mockResolveKey: vi.fn().mockReturnValue(null),
  mockResolveCredentials: vi.fn().mockReturnValue({
    provider: 'anthropic',
    apiKey: null,
    source: undefined,
    authType: 'api_key' as const,
  }),
  mockExecuteForRole: vi.fn(),
}));

vi.mock('../../store/memory-sqlite.js', () => ({
  getBrainDb: mockGetBrainDb,
  getBrainNativeDb: mockGetBrainNativeDb,
  // T14748: the dreamer upgrade opens the store through this helper, which
  // throws E_BRAIN_STORE_MISSING when the project has none.
  openProjectBrainNativeDb: async (root: string) => {
    await mockGetBrainDb(root);
    const db = mockGetBrainNativeDb(root);
    if (!db) throw new Error(`E_BRAIN_STORE_MISSING: no brain store for project ${root}`);
    return db;
  },
}));

vi.mock('../learnings.js', () => ({
  storeLearning: mockStoreLearning,
}));

vi.mock('../patterns.js', () => ({
  storePattern: mockStorePattern,
}));

vi.mock('../graph-auto-populate.js', () => ({
  addGraphEdge: vi.fn().mockResolvedValue(undefined),
  upsertGraphNode: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', () => ({
  loadConfig: mockLoadConfig,
}));

// Mock the key resolver so tests don't depend on filesystem state
// (~/.claude/.credentials.json, ~/.local/share/cleo/anthropic-key).
vi.mock('../../llm/credentials.js', async () => {
  const actual = await vi.importActual<typeof import('../../llm/credentials.js')>(
    '../../llm/credentials.js',
  );
  return {
    ...actual,
    resolveAnthropicApiKey: (...args: unknown[]) => mockResolveKey(...args),
    resolveCredentials: (...args: unknown[]) => mockResolveCredentials(...args),
    clearAnthropicKeyCache: vi.fn(),
  };
});

// T9320 routed sleep-consolidation through executeForRole (AnthropicTransport/
// ChatCompletionsTransport) which bypasses globalThis.fetch entirely.
// Mock at the module boundary instead.
vi.mock('../../llm/role-executor.js', () => ({
  executeForRole: mockExecuteForRole,
}));

// ============================================================================
// Import module under test (after all mocks)
// ============================================================================

import { runSleepConsolidation } from '../sleep-consolidation.js';

// ============================================================================
// Helpers
// ============================================================================

const FAKE_API_KEY = 'sk-ant-test-key';

function setApiKey(key: string | undefined): void {
  if (key === undefined) {
    delete process.env['ANTHROPIC_API_KEY'];
    mockResolveKey.mockReturnValue(null);
    mockResolveCredentials.mockReturnValue({
      provider: 'anthropic',
      apiKey: null,
      source: undefined,
      authType: 'api_key' as const,
    });
  } else {
    process.env['ANTHROPIC_API_KEY'] = key;
    mockResolveKey.mockReturnValue(key);
    mockResolveCredentials.mockReturnValue({
      provider: 'anthropic',
      apiKey: key,
      source: 'env' as const,
      authType: 'api_key' as const,
    });
  }
}

/** Build a Float32 embedding buffer with the given cosine direction (unit vector in first dim). */
function makeEmbedding(val: number): Buffer {
  const buf = Buffer.alloc(16); // 4 floats
  buf.writeFloatLE(val, 0);
  buf.writeFloatLE(0, 4);
  buf.writeFloatLE(0, 8);
  buf.writeFloatLE(0, 12);
  return buf;
}

type ObsRow = {
  id: string;
  title: string;
  narrative: string;
  quality_score: number;
  citation_count: number;
  memory_tier: string;
  created_at: string;
  embedding: Buffer | null;
};

type LearningRow = {
  id: string;
  insight: string;
  confidence: number;
  citation_count: number;
  source: string | null;
  memory_tier: string;
};

type PatternRow = {
  id: string;
  pattern: string;
  context: string;
  impact: string;
  frequency: number;
  memory_tier: string;
};

type TextRow = {
  id: string;
  text: string;
};

/** Build a mock native SQLite DB with per-table configurable behavior. */
function buildMockNativeDb(options: {
  obsRows?: ObsRow[];
  learningRows?: LearningRow[];
  patternRows?: PatternRow[];
  obsTextRows?: TextRow[];
  insertSucceeds?: boolean;
}) {
  const {
    obsRows = [],
    learningRows = [],
    patternRows = [],
    obsTextRows = [],
    insertSucceeds = true,
  } = options;

  const mockRun = vi.fn().mockReturnValue({ changes: 1, lastInsertRowid: 0 });

  if (!insertSucceeds) {
    mockRun.mockImplementation(() => {
      throw new Error('DB write error');
    });
  }

  // The prepare() mock captures the SQL and returns a statement mock whose
  // .all() returns rows routed by the SQL content. This correctly mirrors the
  // prepare(sql).all(params) call pattern used in sleep-consolidation.ts.
  const prepare = vi.fn().mockImplementation((sql: string) => {
    const mockAll = vi.fn().mockImplementation((..._args: unknown[]) => {
      if (sql.includes('brain_learnings')) return learningRows;
      if (sql.includes('brain_patterns')) return patternRows;
      if (sql.includes('brain_observations') && sql.includes("memory_tier = 'short'"))
        return obsRows;
      if (sql.includes('brain_observations')) return obsTextRows;
      return [];
    });
    return { run: mockRun, all: mockAll, get: vi.fn().mockReturnValue({ cnt: 0 }) };
  });

  const stmtMock = {
    run: mockRun,
    all: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue({ cnt: 0 }),
  };
  return { prepare, _stmtMock: stmtMock };
}

function mockFetchOk(responseBody: string): void {
  mockExecuteForRole.mockResolvedValue({
    content: responseBody,
    usage: { inputTokens: 100, outputTokens: 50 },
    provider: 'anthropic' as const,
    model: 'claude-sonnet-4-6',
  });
}

// executeForRole catches all transport errors internally and returns null.
// Simulate the same by resolving with null (not rejecting).
function mockFetchError(): void {
  mockExecuteForRole.mockResolvedValue(null);
}

// ============================================================================
// Tests: runSleepConsolidation (top-level gates)
// ============================================================================

describe('runSleepConsolidation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockResolvedValue({ brain: { sleepConsolidation: { enabled: true } } });
    setApiKey(undefined);
  });

  afterEach(() => {
    setApiKey(undefined);
    vi.restoreAllMocks();
  });

  it('returns ran=false when sleepConsolidation is disabled in config', async () => {
    mockLoadConfig.mockResolvedValue({
      brain: { sleepConsolidation: { enabled: false } },
    });
    mockGetBrainNativeDb.mockReturnValue(buildMockNativeDb({}));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.ran).toBe(false);
    expect(result.degraded).toBe(false);
  });

  it('returns ran=true and all-zero counts when no API key and no DB entries', async () => {
    mockGetBrainNativeDb.mockReturnValue(buildMockNativeDb({}));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.ran).toBe(true);
    expect(result.mergeDuplicates.merged).toBe(0);
    expect(result.pruneStale.pruned).toBe(0);
    expect(result.strengthenPatterns.synthesized).toBe(0);
    expect(result.generateInsights.insightsStored).toBe(0);
  });

  it('returns ran=true even when DB is unavailable (null nativeDb)', async () => {
    mockGetBrainNativeDb.mockReturnValue(null);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.ran).toBe(true);
    expect(result.mergeDuplicates.merged).toBe(0);
    // T14748: the dreamer upgrade's refusal is carried on the result.
    expect(result.dreamerUpgrade).toBeUndefined();
    expect(result.dreamerUpgradeError).toContain('E_BRAIN_STORE_MISSING');
  });

  it('never throws even when all LLM calls fail', async () => {
    setApiKey(FAKE_API_KEY);
    mockFetchError();
    mockGetBrainNativeDb.mockReturnValue(
      buildMockNativeDb({
        obsRows: [
          {
            id: 'O-001',
            title: 'Test',
            narrative: 'Some text',
            quality_score: 0.3,
            citation_count: 0,
            memory_tier: 'short',
            created_at: '2026-01-01 00:00:00',
            embedding: makeEmbedding(1.0),
          },
        ],
      }),
    );

    await expect(runSleepConsolidation('/tmp/project')).resolves.not.toThrow();
  });

  it('calls no model when the caller forbids it, and keeps every candidate (T15926)', async () => {
    setApiKey(FAKE_API_KEY);
    const stale = (id: string) => ({
      id,
      title: 'Same title',
      narrative: 'Same text',
      quality_score: 0.1,
      citation_count: 0,
      memory_tier: 'short',
      created_at: '2026-01-01 00:00:00',
      embedding: makeEmbedding(1.0),
    });
    const db = () => buildMockNativeDb({ obsRows: [stale('O-001'), stale('O-002')] });

    // The same rows do reach the model when it is allowed.
    mockGetBrainNativeDb.mockReturnValue(db());
    mockExecuteForRole.mockResolvedValue(null);
    await runSleepConsolidation('/tmp/project');
    expect(mockExecuteForRole).toHaveBeenCalled();

    mockExecuteForRole.mockClear();
    mockGetBrainNativeDb.mockReturnValue(db());
    const result = await runSleepConsolidation('/tmp/project', undefined, false);
    expect(mockExecuteForRole).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ran: true,
      mergeDuplicates: { merged: 0 },
      pruneStale: { pruned: 0 },
    });
  });

  it('defaults to enabled=true when config load fails', async () => {
    mockLoadConfig.mockRejectedValue(new Error('Config unavailable'));
    mockGetBrainNativeDb.mockReturnValue(buildMockNativeDb({}));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.ran).toBe(true);
  });
});

// ============================================================================
// Tests: Merge Duplicates (Step 1)
// ============================================================================

describe('runSleepConsolidation — merge duplicates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockResolvedValue({ brain: { sleepConsolidation: { enabled: true } } });
  });

  afterEach(() => {
    setApiKey(undefined);
    vi.restoreAllMocks();
  });

  /** Two near-identical short-tier observations (similarity 1.0). */
  function duplicatePair(): ObsRow[] {
    const embedding = makeEmbedding(1.0);
    return [
      {
        id: 'O-001',
        title: 'First',
        narrative: 'Same content',
        quality_score: 0.8,
        citation_count: 2,
        memory_tier: 'short',
        created_at: '2026-04-10 10:00:00',
        embedding,
      },
      {
        id: 'O-002',
        title: 'Second',
        narrative: 'Same content duplicate',
        quality_score: 0.5,
        citation_count: 1,
        memory_tier: 'short',
        created_at: '2026-04-10 11:00:00',
        embedding,
      },
    ];
  }

  /** SQL of every statement the step prepared that sets `invalid_at`. */
  function invalidations(mockDb: ReturnType<typeof buildMockNativeDb>): unknown[] {
    return mockDb.prepare.mock.calls.filter(([sql]) => String(sql).includes('SET invalid_at'));
  }

  it('keeps both rows of a duplicate pair and reports degraded with no credential (T13063)', async () => {
    setApiKey(undefined);
    // executeForRole returns null when no credential resolves.
    mockFetchError();
    const mockDb = buildMockNativeDb({ obsRows: duplicatePair() });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.mergeDuplicates).toMatchObject({ merged: 0, degraded: true });
    expect(result.degraded).toBe(true);
    expect(invalidations(mockDb)).toHaveLength(0);
  });

  it('keeps both rows on a malformed merge answer (T13063)', async () => {
    setApiKey(FAKE_API_KEY);
    mockFetchOk('not json at all');
    const mockDb = buildMockNativeDb({ obsRows: duplicatePair() });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.mergeDuplicates).toMatchObject({ merged: 0, degraded: true });
    // Every reply in the run was unusable, so no model answered.
    expect(result.degraded).toBe(true);
    expect(invalidations(mockDb)).toHaveLength(0);
  });

  it('merges a pair the model marks merge=true, keeping the higher-quality row', async () => {
    setApiKey(FAKE_API_KEY);
    mockFetchOk(JSON.stringify([{ pair: 0, merge: true }]));
    const mockDb = buildMockNativeDb({ obsRows: duplicatePair() });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.mergeDuplicates.merged).toBe(1);
    expect(result.mergeDuplicates.degraded).toBeUndefined();
    expect(result.degraded).toBe(false);
    expect(mockDb._stmtMock.run).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      'O-002',
    );
  });

  it('skips merge when LLM says merge=false', async () => {
    setApiKey(FAKE_API_KEY);
    const embedding = makeEmbedding(1.0);

    const mockDb = buildMockNativeDb({
      obsRows: [
        {
          id: 'O-001',
          title: 'First',
          narrative: 'Content A',
          quality_score: 0.8,
          citation_count: 1,
          memory_tier: 'short',
          created_at: '2026-04-10 10:00:00',
          embedding,
        },
        {
          id: 'O-002',
          title: 'Second',
          narrative: 'Content B',
          quality_score: 0.7,
          citation_count: 1,
          memory_tier: 'short',
          created_at: '2026-04-10 11:00:00',
          embedding,
        },
      ],
    });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    // LLM says: do not merge
    mockFetchOk(JSON.stringify([{ pair: 0, merge: false, keep: 'O-001' }]));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.mergeDuplicates.merged).toBe(0);
    expect(result.mergeDuplicates.llmDecisions).toBe(0);
  });

  it('skips entries with no embeddings (none to merge)', async () => {
    const mockDb = buildMockNativeDb({
      obsRows: [], // no embeddings available
    });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.mergeDuplicates.merged).toBe(0);
  });
});

// ============================================================================
// Tests: Prune Stale (Step 2)
// ============================================================================

describe('runSleepConsolidation — prune stale', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockResolvedValue({ brain: { sleepConsolidation: { enabled: true } } });
  });

  afterEach(() => {
    setApiKey(undefined);
    vi.restoreAllMocks();
  });

  it('keeps every stale candidate and reports degraded with no credential (T13063)', async () => {
    setApiKey(undefined);
    // executeForRole returns null when no credential resolves.
    mockFetchError();
    const staleDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);

    const staleObs: ObsRow = {
      id: 'O-stale-001',
      title: 'Stale',
      narrative: 'Old low quality',
      quality_score: 0.2,
      citation_count: 0,
      memory_tier: 'short',
      created_at: staleDate,
      embedding: null,
    };

    // obsRows is returned for short-tier queries (prune step), obsTextRows for text queries
    const mockDb = buildMockNativeDb({ obsRows: [staleObs], obsTextRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.ran).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.pruneStale).toEqual({ pruned: 0, preserved: 0, degraded: true });
    const evictions = mockDb.prepare.mock.calls.filter(([sql]) =>
      String(sql).includes('SET invalid_at'),
    );
    expect(evictions).toHaveLength(0);
  });

  it('preserves entries the LLM marks as worth keeping', async () => {
    setApiKey(FAKE_API_KEY);
    const staleDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);

    const obsRow: ObsRow = {
      id: 'O-keep-001',
      title: 'Unique decision',
      narrative: 'Contains irreplaceable context',
      quality_score: 0.3,
      citation_count: 0,
      memory_tier: 'short',
      created_at: staleDate,
      embedding: null,
    };

    const mockDb = buildMockNativeDb({ obsRows: [obsRow], obsTextRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    // LLM says: preserve this entry
    mockFetchOk(JSON.stringify({ preserve: ['O-keep-001'] }));

    const result = await runSleepConsolidation('/tmp/project');
    // pruned=0 because the only candidate was preserved
    expect(result.pruneStale.preserved).toBe(1);
    expect(result.pruneStale.pruned).toBe(0);
    expect(result.degraded).toBe(false);
  });

  it('evicts candidates the model does not preserve', async () => {
    setApiKey(FAKE_API_KEY);
    const staleDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);

    const obsRow: ObsRow = {
      id: 'O-drop-001',
      title: 'Low quality',
      narrative: 'Redundant',
      quality_score: 0.1,
      citation_count: 0,
      memory_tier: 'short',
      created_at: staleDate,
      embedding: null,
    };

    mockGetBrainNativeDb.mockReturnValue(buildMockNativeDb({ obsRows: [obsRow], obsTextRows: [] }));
    mockFetchOk(JSON.stringify({ preserve: [] }));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.pruneStale.pruned).toBe(1);
    expect(result.pruneStale.degraded).toBeUndefined();
    expect(result.degraded).toBe(false);
  });

  it('keeps every candidate when the model call fails (T13063)', async () => {
    setApiKey(FAKE_API_KEY);
    mockFetchError();

    const staleDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);

    const obsRow: ObsRow = {
      id: 'O-fallback-001',
      title: 'Low quality',
      narrative: 'Kept without a model answer',
      quality_score: 0.1,
      citation_count: 0,
      memory_tier: 'short',
      created_at: staleDate,
      embedding: null,
    };

    const mockDb = buildMockNativeDb({ obsRows: [obsRow], obsTextRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.pruneStale).toEqual({ pruned: 0, preserved: 0, degraded: true });
    expect(result.degraded).toBe(true);
  });

  /** Build `count` stale short-tier candidates with ids O-batch-001.. */
  function staleRows(count: number): ObsRow[] {
    const staleDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);
    return Array.from({ length: count }, (_, i) => ({
      id: `O-batch-${String(i + 1).padStart(3, '0')}`,
      title: 'Low quality',
      narrative: `Entry ${i + 1}`,
      quality_score: 0.1,
      citation_count: 0,
      memory_tier: 'short',
      created_at: staleDate,
      embedding: null,
    }));
  }

  /** Ids evicted on the mock DB: eviction runs as `.run(now, now, id)`. */
  function evictedIds(mockDb: ReturnType<typeof buildMockNativeDb>): string[] {
    return mockDb._stmtMock.run.mock.calls
      .filter((args: unknown[]) => args.length === 3)
      .map((args: unknown[]) => String(args[2]));
  }

  it('evicts only candidates the model judged and keeps the rest (T13063)', async () => {
    setApiKey(FAKE_API_KEY);
    const rows = staleRows(25);
    const mockDb = buildMockNativeDb({ obsRows: rows, obsTextRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);
    mockFetchOk(JSON.stringify({ preserve: ['O-batch-001'] }));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.pruneStale.preserved).toBe(1);
    // 20 judged: 1 preserved, 19 evicted; rows 21-25 were never sent and are kept.
    expect(result.pruneStale.pruned).toBe(19);
    const evicted = evictedIds(mockDb);
    expect(evicted).toHaveLength(19);
    expect(evicted).not.toContain('O-batch-001');
    for (const unjudged of rows.slice(20)) expect(evicted).not.toContain(unjudged.id);
  });

  it.each([
    0, 7,
  ])('evicts at most the %i rows the whole run may still end (T16866)', async (maxEnded) => {
    setApiKey(FAKE_API_KEY);
    const mockDb = buildMockNativeDb({ obsRows: staleRows(25), obsTextRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);
    mockFetchOk(JSON.stringify({ preserve: [] }));

    const result = await runSleepConsolidation('/tmp/project', undefined, true, maxEnded);
    expect(result.pruneStale.pruned).toBe(maxEnded);
    expect(evictedIds(mockDb)).toHaveLength(maxEnded);
  });

  it('keeps every candidate on a malformed model answer (T13063)', async () => {
    setApiKey(FAKE_API_KEY);
    const mockDb = buildMockNativeDb({ obsRows: staleRows(3), obsTextRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);
    mockFetchOk(JSON.stringify({ preserve: 'O-batch-001' }));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.pruneStale).toEqual({ pruned: 0, preserved: 0, degraded: true });
    expect(evictedIds(mockDb)).toHaveLength(0);
  });

  it('reports prune degraded when only another step answers (T13063)', async () => {
    setApiKey(FAKE_API_KEY);
    const learnings: LearningRow[] = [
      {
        id: 'L-001',
        insight: 'Always run biome before committing',
        confidence: 0.9,
        citation_count: 5,
        source: 'agent',
        memory_tier: 'medium',
      },
    ];
    const mockDb = buildMockNativeDb({ obsRows: staleRows(2), learningRows: learnings });
    mockGetBrainNativeDb.mockReturnValue(mockDb);
    // Prune's call fails; the patterns call answers.
    mockExecuteForRole.mockImplementation(async (_role: string, systemPrompt: string) =>
      systemPrompt.includes('memory curator')
        ? null
        : {
            content: JSON.stringify({
              patterns: [{ pattern: 'Run gates before commit', context: 'c', impact: 'high' }],
            }),
            usage: { inputTokens: 1, outputTokens: 1 },
            provider: 'anthropic' as const,
            model: 'claude-sonnet-4-6',
          },
    );

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.degraded).toBe(false);
    expect(result.strengthenPatterns.patternsGenerated).toBe(1);
    expect(result.pruneStale).toEqual({ pruned: 0, preserved: 0, degraded: true });
  });

  it('is not degraded when no step needed a model (idle brain, T13063)', async () => {
    setApiKey(undefined);
    mockFetchError();
    mockGetBrainNativeDb.mockReturnValue(buildMockNativeDb({}));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.ran).toBe(true);
    expect(mockExecuteForRole).not.toHaveBeenCalled();
    expect(result.degraded).toBe(false);
    expect(result.pruneStale.degraded).toBeUndefined();
  });

  it('returns zero counts when no stale candidates', async () => {
    const mockDb = buildMockNativeDb({ obsRows: [], obsTextRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.pruneStale.pruned).toBe(0);
    expect(result.pruneStale.preserved).toBe(0);
  });
});

// ============================================================================
// Tests: Strengthen Patterns (Step 3)
// ============================================================================

describe('runSleepConsolidation — strengthen patterns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockResolvedValue({ brain: { sleepConsolidation: { enabled: true } } });
    setApiKey(FAKE_API_KEY);
  });

  afterEach(() => {
    setApiKey(undefined);
    vi.restoreAllMocks();
  });

  it('synthesizes high-citation learnings into a new pattern', async () => {
    const learnings: LearningRow[] = [
      {
        id: 'L-001',
        insight: 'Always run biome before committing',
        confidence: 0.9,
        citation_count: 5,
        source: 'agent',
        memory_tier: 'medium',
      },
      {
        id: 'L-002',
        insight: 'Run pnpm build after major changes',
        confidence: 0.85,
        citation_count: 4,
        source: 'agent',
        memory_tier: 'medium',
      },
    ];

    const mockDb = buildMockNativeDb({ learningRows: learnings, patternRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    mockFetchOk(
      JSON.stringify({
        patterns: [
          {
            pattern: 'Run quality gates (biome + build) before every commit',
            context: 'Derived from repeated learnings about pre-commit hygiene',
            impact: 'high',
          },
        ],
      }),
    );

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.strengthenPatterns.synthesized).toBe(2);
    expect(result.strengthenPatterns.patternsGenerated).toBe(1);
    expect(mockStorePattern).toHaveBeenCalledOnce();
    expect(mockStorePattern).toHaveBeenCalledWith(
      '/tmp/project',
      expect.objectContaining({
        type: 'optimization',
        source: 'sleep-consolidation',
      }),
    );
  });

  it('returns zero synthesized when no high-citation learnings exist', async () => {
    const mockDb = buildMockNativeDb({ learningRows: [], patternRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.strengthenPatterns.synthesized).toBe(0);
    expect(result.strengthenPatterns.patternsGenerated).toBe(0);
    expect(mockStorePattern).not.toHaveBeenCalled();
  });

  it('handles LLM returning empty patterns array gracefully', async () => {
    const learnings: LearningRow[] = [
      {
        id: 'L-001',
        insight: 'Some insight',
        confidence: 0.9,
        citation_count: 3,
        source: 'agent',
        memory_tier: 'medium',
      },
    ];
    const mockDb = buildMockNativeDb({ learningRows: learnings, patternRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    mockFetchOk(JSON.stringify({ patterns: [] }));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.strengthenPatterns.synthesized).toBe(1);
    expect(result.strengthenPatterns.patternsGenerated).toBe(0);
    expect(mockStorePattern).not.toHaveBeenCalled();
  });

  it('skips patterns with empty or missing pattern text', async () => {
    const learnings: LearningRow[] = [
      {
        id: 'L-001',
        insight: 'Some insight',
        confidence: 0.9,
        citation_count: 3,
        source: 'agent',
        memory_tier: 'medium',
      },
    ];
    const mockDb = buildMockNativeDb({ learningRows: learnings, patternRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    mockFetchOk(JSON.stringify({ patterns: [{ pattern: '', context: 'No text', impact: 'low' }] }));

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.strengthenPatterns.patternsGenerated).toBe(0);
  });

  it('degrades gracefully when no API key is set', async () => {
    setApiKey(undefined);

    const learnings: LearningRow[] = [
      {
        id: 'L-001',
        insight: 'Some insight',
        confidence: 0.9,
        citation_count: 5,
        source: 'agent',
        memory_tier: 'medium',
      },
    ];
    const mockDb = buildMockNativeDb({ learningRows: learnings, patternRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    // synthesized count is still reported (candidates found), but no patterns stored
    expect(result.strengthenPatterns.synthesized).toBe(1);
    expect(result.strengthenPatterns.patternsGenerated).toBe(0);
    expect(mockStorePattern).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Tests: Generate Insights (Step 4)
// ============================================================================

describe('runSleepConsolidation — generate insights', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockResolvedValue({ brain: { sleepConsolidation: { enabled: true } } });
    setApiKey(FAKE_API_KEY);
  });

  afterEach(() => {
    setApiKey(undefined);
    vi.restoreAllMocks();
  });

  it('stores a cross-cutting insight from a valid cluster', async () => {
    // Need >= 5 observations to trigger clustering
    const obsTextRows: TextRow[] = Array.from({ length: 8 }, (_, i) => ({
      id: `O-${String(i + 1).padStart(3, '0')}`,
      // Intentionally share tokens "brain memory consolidation" so they cluster together
      text: `brain memory consolidation step ${i} dedup quality short tier entry update`,
    }));

    const mockDb = buildMockNativeDb({ obsRows: [], obsTextRows });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    mockFetchOk(
      JSON.stringify({
        insights: [
          {
            cluster: 0,
            insight: 'Brain consolidation runs best when short-tier entries are deduplicated first',
            confidence: 0.85,
          },
        ],
      }),
    );

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.generateInsights.clustersProcessed).toBeGreaterThanOrEqual(1);
    expect(result.generateInsights.insightsStored).toBe(1);
    expect(mockStoreLearning).toHaveBeenCalledWith(
      '/tmp/project',
      expect.objectContaining({
        source: 'sleep-consolidation',
        actionable: true,
      }),
    );
  });

  it('returns zero when fewer than 5 observations available', async () => {
    const obsTextRows: TextRow[] = [
      { id: 'O-001', text: 'only three entries' },
      { id: 'O-002', text: 'second entry' },
      { id: 'O-003', text: 'third entry' },
    ];

    const mockDb = buildMockNativeDb({ obsRows: [], obsTextRows });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.generateInsights.clustersProcessed).toBe(0);
    expect(result.generateInsights.insightsStored).toBe(0);
  });

  it('skips insights with confidence below 0.7', async () => {
    const obsTextRows: TextRow[] = Array.from({ length: 8 }, (_, i) => ({
      id: `O-${String(i + 1).padStart(3, '0')}`,
      text: `brain memory consolidation step ${i} dedup quality short tier entry update`,
    }));
    const mockDb = buildMockNativeDb({ obsRows: [], obsTextRows });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    mockFetchOk(
      JSON.stringify({
        insights: [{ cluster: 0, insight: 'Low confidence insight', confidence: 0.5 }],
      }),
    );

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.generateInsights.insightsStored).toBe(0);
    expect(mockStoreLearning).not.toHaveBeenCalled();
  });

  it('handles LLM failure gracefully', async () => {
    mockFetchError();

    const obsTextRows: TextRow[] = Array.from({ length: 8 }, (_, i) => ({
      id: `O-${String(i + 1).padStart(3, '0')}`,
      text: `brain memory consolidation step ${i} dedup quality short tier entry update`,
    }));
    const mockDb = buildMockNativeDb({ obsRows: [], obsTextRows });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.generateInsights.clustersProcessed).toBeGreaterThanOrEqual(0);
    expect(result.generateInsights.insightsStored).toBe(0);
    expect(mockStoreLearning).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Tests: JSON parse helper (via LLM response path)
// ============================================================================

describe('runSleepConsolidation — JSON response handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockResolvedValue({ brain: { sleepConsolidation: { enabled: true } } });
    setApiKey(FAKE_API_KEY);
  });

  afterEach(() => {
    setApiKey(undefined);
    vi.restoreAllMocks();
  });

  it('handles markdown-fenced JSON responses from LLM', async () => {
    const learnings: LearningRow[] = [
      {
        id: 'L-001',
        insight: 'Some insight',
        confidence: 0.9,
        citation_count: 3,
        source: 'agent',
        memory_tier: 'medium',
      },
    ];
    const mockDb = buildMockNativeDb({ learningRows: learnings, patternRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    // Simulate LLM wrapping JSON in markdown code fences
    const fencedJson =
      '```json\n' +
      JSON.stringify({
        patterns: [
          {
            pattern: 'Fenced pattern test',
            context: 'From markdown-wrapped response',
            impact: 'medium',
          },
        ],
      }) +
      '\n```';

    mockFetchOk(fencedJson);

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.strengthenPatterns.patternsGenerated).toBe(1);
  });

  it('gracefully handles invalid (non-JSON) LLM responses', async () => {
    const learnings: LearningRow[] = [
      {
        id: 'L-001',
        insight: 'Some insight',
        confidence: 0.9,
        citation_count: 3,
        source: 'agent',
        memory_tier: 'medium',
      },
    ];
    const mockDb = buildMockNativeDb({ learningRows: learnings, patternRows: [] });
    mockGetBrainNativeDb.mockReturnValue(mockDb);

    mockFetchOk('This is not JSON at all, just plain text.');

    const result = await runSleepConsolidation('/tmp/project');
    expect(result.strengthenPatterns.synthesized).toBe(1);
    expect(result.strengthenPatterns.patternsGenerated).toBe(0);
  });
});
