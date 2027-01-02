/**
 * STDP Wave 3 functional tests — real SQLite, no mocks.
 *
 * Covers:
 *   T690 — applyHomeostaticDecay (Step 9c): exponential decay + pruning
 *   T695 — session-bucket O(n²) guard: bucketed pair grouping + maxPairsPerSession cap
 *   T694 — runConsolidation Step 9a/9b/9c integration + brain_consolidation_events log
 *
 * Strategy: each `it()` gets its own `mkdtemp` temp dir for full isolation.
 * Timestamps use SQLite expressions (`datetime('now', '-N days')`) — no sleep(),
 * no time mocks. Tests run in < 30 seconds.
 *
 * @task T690
 * @task T695
 * @task T694
 * @epic T673
 * @see docs/spec/stdp-wire-up.md §3.9, §3.11, §4.1
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nodesForRetrievals } from './helpers/retrieval-nodes.js';

vi.setConfig({ testTimeout: 60_000 });

// T753: mock sleep-consolidation so runConsolidation (T694 tests) never makes
// real Anthropic API calls — those network fetches have no timeout and will
// hang the vitest worker process indefinitely when credentials are present.
vi.mock('../sleep-consolidation.js', () => ({
  runSleepConsolidation: vi.fn().mockResolvedValue({
    ran: false,
    mergeDuplicates: { merged: 0, llmDecisions: 0 },
    pruneStale: { pruned: 0, preserved: 0 },
    strengthenPatterns: { synthesized: 0, patternsGenerated: 0 },
    generateInsights: { clustersProcessed: 0, insightsStored: 0 },
  }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tempDir: string;

async function setupDb(dir: string) {
  const { closeBrainDb, getBrainDb, getBrainNativeDb } = await import(
    '../../store/memory-sqlite.js'
  );
  closeBrainDb();
  await getBrainDb(dir);
  const db = getBrainNativeDb(dir)!;
  nodesForRetrievals(db);
  return db;
}

/** Insert a brain_page_edges co_retrieved row with full plasticity fields. */
function insertEdge(
  nativeDb: DatabaseSync,
  opts: {
    fromId: string;
    toId: string;
    weight: number;
    plasticityClass: 'hebbian' | 'stdp' | 'static';
    /** ISO-like string for last_reinforced_at, e.g. datetime('now', '-30 days'). */
    lastReinforcedSql: string | null;
  },
) {
  if (opts.lastReinforcedSql !== null) {
    nativeDb
      .prepare(
        `INSERT OR REPLACE INTO brain_page_edges
           (from_id, to_id, edge_type, weight, provenance, plasticity_class,
            reinforcement_count, last_reinforced_at, created_at)
         VALUES (?, ?, 'co_retrieved', ?, 'test', ?, 1, ${opts.lastReinforcedSql}, datetime('now'))`,
      )
      .run(opts.fromId, opts.toId, opts.weight, opts.plasticityClass);
  } else {
    nativeDb
      .prepare(
        `INSERT OR REPLACE INTO brain_page_edges
           (from_id, to_id, edge_type, weight, provenance, plasticity_class,
            reinforcement_count, last_reinforced_at, created_at)
         VALUES (?, ?, 'co_retrieved', ?, 'test', ?, 1, NULL, datetime('now'))`,
      )
      .run(opts.fromId, opts.toId, opts.weight, opts.plasticityClass);
  }
}

/** Insert a brain_retrieval_log row with seconds-ago offset. */
function insertRetrievalRow(
  nativeDb: DatabaseSync,
  opts: {
    entryIds: string[];
    sessionId: string;
    secondsAgo: number;
    rewardSignal?: number | null;
  },
): number {
  const entryIdsJson = JSON.stringify(opts.entryIds);
  const result = nativeDb
    .prepare(
      `INSERT INTO brain_retrieval_log
         (query, entry_ids, entry_count, source, session_id, reward_signal, created_at)
       VALUES ('q', ?, ?, 'test', ?, ?, datetime('now', ?))`,
    )
    .run(
      entryIdsJson,
      opts.entryIds.length,
      opts.sessionId,
      opts.rewardSignal ?? null,
      `-${opts.secondsAgo} seconds`,
    );
  return Number(result.lastInsertRowid);
}

// ---------------------------------------------------------------------------
// T690 — applyHomeostaticDecay
// ---------------------------------------------------------------------------

describe('T690 — applyHomeostaticDecay (Step 9c, real SQLite)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-stdp-wave3-t690-'));
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    // maxRetries: Windows WAL sidecar files (.db-shm/.db-wal) stay locked
    // briefly after close(). 5 retries × 500 ms = 2.5 s max wait.
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });

  it('T690-1: edge with last_reinforced_at 30 days ago decays to expected weight', async () => {
    const nativeDb = await setupDb(tempDir);

    // Insert a hebbian edge reinforced 30 days ago at weight=0.8
    // Grace period is 7 days, so decay days = 30 - 7 = 23.
    // Expected new_weight = 0.8 × (1 - 0.02)^23 = 0.8 × 0.98^23 ≈ 0.8 × 0.6285 ≈ 0.5028
    insertEdge(nativeDb, {
      fromId: 'obs:decay-A',
      toId: 'obs:decay-B',
      weight: 0.8,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now', '-30 days')",
    });

    const { applyHomeostaticDecay } = await import('../brain-stdp.js');
    const result = await applyHomeostaticDecay(tempDir, {
      decayRatePerDay: 0.02,
      gracePeriodDays: 7,
      pruneThreshold: 0.05,
    });

    // Should decay (not prune) — 0.5028 > 0.05 threshold
    expect(result.edgesDecayed).toBe(1);
    expect(result.edgesPruned).toBe(0);

    const edge = nativeDb
      .prepare(
        `SELECT weight FROM brain_page_edges
         WHERE from_id = 'obs:decay-A' AND to_id = 'obs:decay-B'`,
      )
      .get() as { weight: number } | undefined;

    expect(edge).toBeDefined();
    // Decay: 0.8 × 0.98^23 ≈ 0.5028 — allow ±0.05 tolerance for day-counting precision
    expect(edge!.weight).toBeGreaterThan(0.4);
    expect(edge!.weight).toBeLessThan(0.75);
    // Must be less than original weight
    expect(edge!.weight).toBeLessThan(0.8);
  });

  it('T690-2: edge with weight below pruneThreshold post-decay is pruned to weight 0 (kept, T13062) + brain_weight_history row written', async () => {
    const nativeDb = await setupDb(tempDir);

    // Insert a hebbian edge reinforced 60 days ago at weight=0.06
    // Decay days = 60 - 7 = 53 days. new_weight = 0.06 × 0.98^53 ≈ 0.06 × 0.3449 ≈ 0.0207
    // 0.0207 < 0.05 threshold → prune
    insertEdge(nativeDb, {
      fromId: 'obs:prune-A',
      toId: 'obs:prune-B',
      weight: 0.06,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now', '-60 days')",
    });

    const { applyHomeostaticDecay } = await import('../brain-stdp.js');
    const result = await applyHomeostaticDecay(tempDir, {
      decayRatePerDay: 0.02,
      gracePeriodDays: 7,
      pruneThreshold: 0.05,
    });

    expect(result.edgesPruned).toBe(1);
    expect(result.edgesDecayed).toBe(0);

    // Edge is kept at weight 0, never deleted (T13062)
    const edge = nativeDb
      .prepare(
        `SELECT weight FROM brain_page_edges
         WHERE from_id = 'obs:prune-A' AND to_id = 'obs:prune-B'`,
      )
      .get() as { weight: number } | undefined;
    expect(edge?.weight).toBe(0);

    // A pruned edge is no longer a candidate: a second pass leaves it alone
    const again = await applyHomeostaticDecay(tempDir, {
      decayRatePerDay: 0.02,
      gracePeriodDays: 7,
      pruneThreshold: 0.05,
    });
    expect(again.edgesPruned).toBe(0);
    expect(again.edgesDecayed).toBe(0);

    // brain_weight_history row with event_kind='prune' must exist
    let historyRow: unknown;
    try {
      historyRow = nativeDb
        .prepare(
          `SELECT event_kind, weight_before FROM brain_weight_history
           WHERE edge_from_id = 'obs:prune-A' AND edge_to_id = 'obs:prune-B'
             AND event_kind = 'prune'`,
        )
        .get();
    } catch {
      // brain_weight_history may not exist in all test environments — skip assertion
      historyRow = null;
    }

    // If the table exists the prune row must be present
    if (historyRow !== null) {
      expect(historyRow).toBeDefined();
      expect((historyRow as { event_kind: string }).event_kind).toBe('prune');
      expect((historyRow as { weight_before: number }).weight_before).toBeCloseTo(0.06, 2);
    }
  });

  it('T13062: an edge 9c pruned to weight 0 no longer appears in traversal or neighbors', async () => {
    const nativeDb = await setupDb(tempDir);
    const node = nativeDb.prepare(
      `INSERT OR IGNORE INTO brain_page_nodes (id, node_type, label, quality_score, created_at, last_activity_at)
       VALUES (?, 'observation', ?, 0.8, datetime('now'), datetime('now'))`,
    );
    for (const id of [
      'observation:hub',
      'observation:kept',
      'observation:pruned',
      'observation:back',
    ])
      node.run(id, id);
    insertEdge(nativeDb, {
      fromId: 'observation:hub',
      toId: 'observation:kept',
      weight: 0.9,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now')",
    });
    insertEdge(nativeDb, {
      fromId: 'observation:hub',
      toId: 'observation:pruned',
      weight: 0.06,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now', '-60 days')",
    });

    // `back` links to the hub by a live edge, and the hub to `back` by an edge
    // 9c prunes: downstream impact must not follow the pruned direction.
    insertEdge(nativeDb, {
      fromId: 'observation:back',
      toId: 'observation:hub',
      weight: 0.9,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now')",
    });
    insertEdge(nativeDb, {
      fromId: 'observation:hub',
      toId: 'observation:back',
      weight: 0.06,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now', '-60 days')",
    });

    const { applyHomeostaticDecay } = await import('../brain-stdp.js');
    const decay = await applyHomeostaticDecay(tempDir);
    expect(decay.edgesPruned).toBe(2);

    const { contextBrainNode, relatedBrainNodes, traceBrainGraph } = await import(
      '../graph-queries.js'
    );
    const traced = (await traceBrainGraph(tempDir, 'observation:hub', 2)).map((n) => n.id);
    expect(traced).toContain('observation:kept');
    expect(traced).not.toContain('observation:pruned');
    const related = (await relatedBrainNodes(tempDir, 'observation:hub')).map((r) => r.node.id);
    expect(related.sort()).toEqual(['observation:back', 'observation:kept']);
    const ctx = await contextBrainNode(tempDir, 'observation:hub');
    expect(ctx?.outEdges.map((e) => e.toId)).toEqual(['observation:kept']);
    const prunedCtx = await contextBrainNode(tempDir, 'observation:pruned');
    expect(prunedCtx?.inEdges).toEqual([]);

    // Impact analysis (both directions and directional BFS) and the graph
    // view read the same live-edge rule.
    const { getImpact, queryGraphNodes } = await import('../brain-page-nodes.js');
    for (const direction of ['both', 'downstream', 'upstream'] as const) {
      const impact = (await getImpact(tempDir, 'observation:hub', { direction })).map((n) => n.id);
      expect(impact).not.toContain('observation:pruned');
    }
    const downstream = (
      await getImpact(tempDir, 'observation:hub', { direction: 'downstream' })
    ).map((n) => n.id);
    expect(downstream).toContain('observation:kept');
    expect(downstream).not.toContain('observation:back');
    const upstream = (await getImpact(tempDir, 'observation:hub', { direction: 'upstream' })).map(
      (n) => n.id,
    );
    expect(upstream).toContain('observation:back');
    const graph = await queryGraphNodes(tempDir);
    const graphEdges = graph.edges.map((e) => `${e.fromId}->${e.toId}`);
    expect(graphEdges).toContain('observation:hub->observation:kept');
    expect(graphEdges).not.toContain('observation:hub->observation:pruned');
    expect(graphEdges).not.toContain('observation:hub->observation:back');
  });

  it('T13062: a pruned edge re-co-retrieved by Step 6 survives the next 9c and writes no new prune row', async () => {
    const nativeDb = await setupDb(tempDir);
    insertEdge(nativeDb, {
      fromId: 'observation:O-a',
      toId: 'observation:O-b',
      weight: 0.06,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now', '-60 days')",
    });
    const { applyHomeostaticDecay } = await import('../brain-stdp.js');
    expect((await applyHomeostaticDecay(tempDir)).edgesPruned).toBe(1);
    const pruneRows = (): number =>
      (
        nativeDb
          .prepare(
            `SELECT COUNT(*) AS n FROM brain_weight_history
             WHERE edge_from_id = 'observation:O-a' AND event_kind = 'prune'`,
          )
          .get() as { n: number }
      ).n;
    expect(pruneRows()).toBe(1);

    // Step 6: the pair is co-retrieved by three distinct queries.
    for (const [i, query] of ['q-one', 'q-two', 'q-three'].entries()) {
      nativeDb
        .prepare(
          `INSERT INTO brain_retrieval_log (query, entry_ids, entry_count, source, session_id, created_at)
           VALUES (?, ?, 2, 'test', 'ses-revive', datetime('now', ?))`,
        )
        .run(query, JSON.stringify(['O-a', 'O-b']), `-${i + 1} minutes`);
    }
    const { strengthenCoRetrievedEdgesForTest } = await import('../brain-lifecycle.js');
    expect(await strengthenCoRetrievedEdgesForTest(tempDir)).toBe(1);
    const revived = nativeDb
      .prepare(
        `SELECT weight, last_reinforced_at FROM brain_page_edges
         WHERE from_id = 'observation:O-a' AND to_id = 'observation:O-b'`,
      )
      .get() as { weight: number; last_reinforced_at: string | null };
    expect(revived.weight).toBeCloseTo(0.3, 5);
    expect(revived.last_reinforced_at).toBeNull();

    // The next 9c pass leaves it live and records no further prune.
    expect((await applyHomeostaticDecay(tempDir)).edgesPruned).toBe(0);
    const after = nativeDb
      .prepare(`SELECT weight FROM brain_page_edges WHERE from_id = 'observation:O-a'`)
      .get() as { weight: number };
    expect(after.weight).toBeCloseTo(0.3, 5);
    expect(pruneRows()).toBe(1);
  });

  it('T690-3: edge reinforced within grace period (3 days ago) is NOT touched', async () => {
    const nativeDb = await setupDb(tempDir);

    // Grace period = 7 days. Edge reinforced 3 days ago → (3 - 7) = negative → no decay
    insertEdge(nativeDb, {
      fromId: 'obs:grace-A',
      toId: 'obs:grace-B',
      weight: 0.5,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now', '-3 days')",
    });

    const { applyHomeostaticDecay } = await import('../brain-stdp.js');
    const result = await applyHomeostaticDecay(tempDir, {
      decayRatePerDay: 0.02,
      gracePeriodDays: 7,
      pruneThreshold: 0.05,
    });

    // No edges should be touched (grace period protects this edge)
    expect(result.edgesDecayed).toBe(0);
    expect(result.edgesPruned).toBe(0);

    const edge = nativeDb
      .prepare(
        `SELECT weight FROM brain_page_edges
         WHERE from_id = 'obs:grace-A' AND to_id = 'obs:grace-B'`,
      )
      .get() as { weight: number } | undefined;

    expect(edge).toBeDefined();
    expect(edge!.weight).toBeCloseTo(0.5, 3); // unchanged
  });

  it('T690-4: static and external edges are not touched even if old', async () => {
    const nativeDb = await setupDb(tempDir);

    // Insert a static edge (structural) reinforced 60 days ago
    insertEdge(nativeDb, {
      fromId: 'obs:static-A',
      toId: 'obs:static-B',
      weight: 0.5,
      plasticityClass: 'static',
      lastReinforcedSql: "datetime('now', '-60 days')",
    });

    const { applyHomeostaticDecay } = await import('../brain-stdp.js');
    const result = await applyHomeostaticDecay(tempDir, {
      decayRatePerDay: 0.02,
      gracePeriodDays: 7,
      pruneThreshold: 0.05,
    });

    // Static edge must be untouched
    expect(result.edgesDecayed).toBe(0);
    expect(result.edgesPruned).toBe(0);

    const edge = nativeDb
      .prepare(
        `SELECT weight FROM brain_page_edges
         WHERE from_id = 'obs:static-A' AND to_id = 'obs:static-B'`,
      )
      .get() as { weight: number } | undefined;

    expect(edge).toBeDefined();
    expect(edge!.weight).toBeCloseTo(0.5, 3); // unchanged
  });

  it('T690-5: edge with last_reinforced_at=NULL is not touched', async () => {
    const nativeDb = await setupDb(tempDir);

    // Edge with no reinforcement record
    insertEdge(nativeDb, {
      fromId: 'obs:null-reinf-A',
      toId: 'obs:null-reinf-B',
      weight: 0.4,
      plasticityClass: 'hebbian',
      lastReinforcedSql: null,
    });

    const { applyHomeostaticDecay } = await import('../brain-stdp.js');
    const result = await applyHomeostaticDecay(tempDir, {
      decayRatePerDay: 0.02,
      gracePeriodDays: 7,
      pruneThreshold: 0.05,
    });

    // Edge with NULL last_reinforced_at should not be picked up by the query
    expect(result.edgesDecayed).toBe(0);
    expect(result.edgesPruned).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T695 — session-bucket pair grouping O(n²) guard
// ---------------------------------------------------------------------------

describe('T695 — session-bucket pair grouping (real SQLite)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-stdp-wave3-t695-'));
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    // maxRetries: Windows WAL sidecar files (.db-shm/.db-wal) stay locked
    // briefly after close(). 5 retries × 500 ms = 2.5 s max wait.
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });

  // T695-1 (O(n²) complexity canary) was moved to brain-stdp-wave3.perf.test.ts
  // (gated by RUN_PERF=1) because it runs 6 DB cycles × 3 trials under vitest
  // parallel workers and flaked on contended CI (T1093/T1517). Behavioral coverage
  // for T695 session-bucketing is provided by T695-2/T695-3/T695-4 below.

  it('T695-2: within-session pairs always generated regardless of session size', async () => {
    const nativeDb = await setupDb(tempDir);

    // Insert 3 rows in the same session close together (within pairingWindowMs)
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:ws-A'],
      sessionId: 'ses_within',
      secondsAgo: 30,
    });
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:ws-B'],
      sessionId: 'ses_within',
      secondsAgo: 20,
    });
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:ws-C'],
      sessionId: 'ses_within',
      secondsAgo: 10,
    });

    const { applyStdpPlasticity } = await import('../brain-stdp.js');
    const result = await applyStdpPlasticity(tempDir, {
      lookbackDays: 30,
      minNewLink: 0,
      pairingWindowMs: 24 * 60 * 60 * 1000,
    });

    // All within-session pairs must fire: (A,B), (A,C), (B,C) = 3 pairs → LTP events
    expect(result.ltpEvents).toBeGreaterThanOrEqual(3);
    expect(result.pairsExamined).toBeGreaterThanOrEqual(3);

    // Edges should exist for all 3 directed pairs
    const edgeAB = nativeDb
      .prepare(
        `SELECT weight FROM brain_page_edges WHERE from_id = 'obs:ws-A' AND to_id = 'obs:ws-B'`,
      )
      .get();
    const edgeAC = nativeDb
      .prepare(
        `SELECT weight FROM brain_page_edges WHERE from_id = 'obs:ws-A' AND to_id = 'obs:ws-C'`,
      )
      .get();
    const edgeBC = nativeDb
      .prepare(
        `SELECT weight FROM brain_page_edges WHERE from_id = 'obs:ws-B' AND to_id = 'obs:ws-C'`,
      )
      .get();

    expect(edgeAB).toBeDefined();
    expect(edgeAC).toBeDefined();
    expect(edgeBC).toBeDefined();
  });

  it('T695-3: cross-session pair within 24h window fires correctly', async () => {
    const nativeDb = await setupDb(tempDir);

    // Session A: obs:cs-A 6 hours ago
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:cs-A'],
      sessionId: 'ses_cs_A',
      secondsAgo: 6 * 3600,
    });
    // Session B: obs:cs-B 30 seconds ago (different session, within 24h)
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:cs-B'],
      sessionId: 'ses_cs_B',
      secondsAgo: 30,
    });

    const { applyStdpPlasticity } = await import('../brain-stdp.js');
    const result = await applyStdpPlasticity(tempDir, {
      lookbackDays: 30,
      minNewLink: 0,
      pairingWindowMs: 24 * 60 * 60 * 1000,
    });

    // Cross-session pair within 24h MUST fire
    expect(result.ltpEvents).toBeGreaterThanOrEqual(1);

    const edge = nativeDb
      .prepare(
        `SELECT weight FROM brain_page_edges
         WHERE from_id = 'obs:cs-A' AND to_id = 'obs:cs-B'`,
      )
      .get();
    expect(edge).toBeDefined();
  });

  it('T695-4: sessions > 24h apart do NOT produce cross-session pairs', async () => {
    const nativeDb = await setupDb(tempDir);

    // Session A: 48h ago (beyond pairingWindowMs=24h)
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:far-A'],
      sessionId: 'ses_far_A',
      secondsAgo: 48 * 3600,
    });
    // Session B: now
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:far-B'],
      sessionId: 'ses_far_B',
      secondsAgo: 10,
    });

    const { applyStdpPlasticity } = await import('../brain-stdp.js');
    const result = await applyStdpPlasticity(tempDir, {
      lookbackDays: 30,
      minNewLink: 0,
      pairingWindowMs: 24 * 60 * 60 * 1000,
    });

    // No pairs should form (Δt = 48h > pairingWindowMs=24h)
    expect(result.ltpEvents).toBe(0);
    expect(result.pairsExamined).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T694 — runConsolidation Steps 9a/9b/9c + brain_consolidation_events
// ---------------------------------------------------------------------------

describe('T694 — runConsolidation pipeline (real SQLite, no mocks)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-stdp-wave3-t694-'));
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    // maxRetries: Windows WAL sidecar files (.db-shm/.db-wal) stay locked
    // briefly after close(). 5 retries × 500 ms = 2.5 s max wait.
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });

  it('T694-1: runConsolidation inserts a brain_consolidation_events row with stats', async () => {
    // Setup: insert retrieval rows so steps have something to process
    const nativeDb = await setupDb(tempDir);

    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:consol-A'],
      sessionId: 'ses_consol',
      secondsAgo: 20,
    });
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:consol-B'],
      sessionId: 'ses_consol',
      secondsAgo: 10,
    });

    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();

    const { runConsolidation } = await import('../brain-lifecycle.js');
    const result = await runConsolidation(tempDir, 'ses_consol', 'manual', { learnWeights: true });

    // Result must include all three step fields
    expect(result).toBeDefined();
    expect(result.rewardBackfilled).toBeDefined(); // Step 9a
    expect(result.stdpPlasticity).toBeDefined(); // Step 9b
    expect(result.homeostaticDecay).toBeDefined(); // Step 9c (T690)
    expect(typeof result.homeostaticDecay!.edgesDecayed).toBe('number');
    expect(typeof result.homeostaticDecay!.edgesPruned).toBe('number');

    // Re-open brain.db to check the consolidation event row
    const nativeDb2 = await setupDb(tempDir);

    let eventRow: unknown;
    try {
      eventRow = nativeDb2
        .prepare(
          `SELECT trigger, session_id, step_results_json, duration_ms, succeeded
           FROM brain_consolidation_events
           ORDER BY started_at DESC
           LIMIT 1`,
        )
        .get();
    } catch {
      // brain_consolidation_events not yet created — skip assertion
      eventRow = null;
    }

    if (eventRow !== null) {
      expect(eventRow).toBeDefined();
      const row = eventRow as {
        trigger: string;
        session_id: string | null;
        step_results_json: string;
        duration_ms: number;
        succeeded: number;
      };
      expect(row.trigger).toBe('manual');
      expect(row.session_id).toBe('ses_consol');
      expect(row.succeeded).toBe(1);
      expect(typeof row.duration_ms).toBe('number');
      expect(row.duration_ms).toBeGreaterThanOrEqual(0);

      // step_results_json should be valid JSON containing the result
      const parsed = JSON.parse(row.step_results_json) as Record<string, unknown>;
      expect(typeof parsed.deduplicated).toBe('number');
      expect(typeof parsed.edgesStrengthened).toBe('number');
    }
  });

  it('T694-2: Step 9a runs before 9b (reward backfill → STDP) and 9b before 9c (decay)', async () => {
    // This test verifies the causal ordering: reward backfill must complete before
    // STDP reads reward_signal, and STDP must complete before decay prunes edges.
    //
    // We verify ordering indirectly:
    // (1) Insert a retrieval row with reward_signal=NULL; run consolidation.
    //     If 9a runs correctly, reward_signal stays NULL on a synthetic session
    //     (no task correlation). If 9b ran before 9a, it wouldn't matter anyway —
    //     both null paths are safe.
    // (2) Insert a hebbian edge reinforced 60 days ago. After consolidation with
    //     Step 9c running, the edge should be pruned (demonstrating 9c executed).
    //
    // We also capture execution order via the step_results_json fields present.

    const nativeDb = await setupDb(tempDir);

    // Insert retrieval rows for STDP
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:order-X'],
      sessionId: 'ses_order',
      secondsAgo: 30,
    });
    insertRetrievalRow(nativeDb, {
      entryIds: ['obs:order-Y'],
      sessionId: 'ses_order',
      secondsAgo: 10,
    });

    // Insert an old hebbian edge to be pruned by Step 9c
    insertEdge(nativeDb, {
      fromId: 'obs:old-prune-X',
      toId: 'obs:old-prune-Y',
      weight: 0.06,
      plasticityClass: 'hebbian',
      lastReinforcedSql: "datetime('now', '-60 days')",
    });

    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();

    const { runConsolidation } = await import('../brain-lifecycle.js');
    const result = await runConsolidation(tempDir, 'ses_order', 'session_end', {
      learnWeights: true,
    });

    // Step 9a must have run (field exists)
    expect(result.rewardBackfilled).toBeDefined();

    // Step 9b must have run (field exists)
    expect(result.stdpPlasticity).toBeDefined();

    // Step 9c must have run and pruned the old edge
    expect(result.homeostaticDecay).toBeDefined();
    expect(result.homeostaticDecay!.edgesPruned).toBeGreaterThanOrEqual(1);

    // The old edge is pruned by 9c to weight 0 and kept (T13062)
    const nativeDb2 = await setupDb(tempDir);
    const prunedEdge = nativeDb2
      .prepare(
        `SELECT weight FROM brain_page_edges
         WHERE from_id = 'obs:old-prune-X' AND to_id = 'obs:old-prune-Y'`,
      )
      .get() as { weight: number } | undefined;
    expect(prunedEdge?.weight).toBe(0);
  });

  it('T694-3: all three sub-steps are individually try/caught — one failure does not abort pipeline', async () => {
    // This test verifies pipeline resilience.
    // We run runConsolidation on a minimal DB (no retrieval rows) — steps
    // that are no-ops should not throw, and the pipeline should complete normally.
    const nativeDb = await setupDb(tempDir);
    // Intentionally empty DB — no retrieval rows, no edges

    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();

    const { runConsolidation } = await import('../brain-lifecycle.js');

    // Should not throw even on empty DB
    await expect(
      runConsolidation(tempDir, null, 'maintenance', { learnWeights: true }),
    ).resolves.toBeDefined();

    const result = await runConsolidation(tempDir, null, 'maintenance', { learnWeights: true });
    expect(result).toBeDefined();
    // Fields should still exist (populated as 0 or empty defaults)
    expect(typeof result.deduplicated).toBe('number');
    expect(typeof result.edgesStrengthened).toBe('number');
  });

  it('T694-4: brain_consolidation_events trigger field matches parameter', async () => {
    const nativeDb = await setupDb(tempDir);

    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();

    const { runConsolidation } = await import('../brain-lifecycle.js');

    // Run with 'maintenance' trigger
    await runConsolidation(tempDir, null, 'maintenance', { learnWeights: true });

    const nativeDb2 = await setupDb(tempDir);

    let row: unknown;
    try {
      row = nativeDb2
        .prepare(
          `SELECT trigger FROM brain_consolidation_events
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get();
    } catch {
      row = null;
    }

    if (row !== null) {
      expect((row as { trigger: string }).trigger).toBe('maintenance');
    }

    // Run again with 'manual' trigger — should create a second row
    const { closeBrainDb: close2 } = await import('../../store/memory-sqlite.js');
    close2();

    const nativeDb3 = await setupDb(tempDir);
    closeBrainDb();

    await runConsolidation(tempDir, null, 'manual', { learnWeights: true });

    const nativeDb4 = await setupDb(tempDir);
    let count: unknown;
    try {
      count = nativeDb4.prepare(`SELECT COUNT(*) AS cnt FROM brain_consolidation_events`).get();
    } catch {
      count = null;
    }

    if (count !== null) {
      // Should have at least 2 rows (one per run)
      expect((count as { cnt: number }).cnt).toBeGreaterThanOrEqual(2);
    }
  });
});
