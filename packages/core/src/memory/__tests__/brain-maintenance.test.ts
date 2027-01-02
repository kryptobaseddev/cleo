/**
 * Tests for the Step 9f prune sweep (runPruneSweep) and the explicit
 * compaction (compactInvalidatedMemory) in brain-maintenance.ts.
 *
 * Covers the predicate: prune_candidate=1 AND quality_score<0.2
 * AND citation_count=0 AND age>30d. Qualifying rows are invalidated with a
 * receipt, never deleted (T13062). Also tests the dry-run default, the
 * configurable cap, idempotency, and that a dream run issues zero DELETEs.
 *
 * @task T995
 * @task T13062
 * @epic T991
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DatabaseSync, constants as sqliteConstants } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunConsolidationResult } from '../brain-lifecycle.js';

let tempDir: string;
let cleoDir: string;

/** Whether the sqlite-vec native extension is available in this environment. */
function isSqliteVecAvailable(): boolean {
  try {
    createRequire(import.meta.url)('sqlite-vec');
    return true;
  } catch {
    return false;
  }
}

/** Open brain.db and return the raw node:sqlite DatabaseSync handle. */
async function openBrainDb(root: string) {
  const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
  await getBrainDb(root);
  const db = getBrainNativeDb(root);
  if (!db) throw new Error('brain.db unavailable');
  return db;
}

/** Ensure prune_candidate column exists on brain_observations (lazy migration). */
function ensurePruneCol(db: DatabaseSync) {
  for (const tbl of [
    'brain_observations',
    'brain_decisions',
    'brain_patterns',
    'brain_learnings',
  ]) {
    try {
      db.prepare(`ALTER TABLE ${tbl} ADD COLUMN prune_candidate INTEGER DEFAULT 0`).run();
    } catch {
      /* already exists */
    }
    try {
      db.prepare(`ALTER TABLE ${tbl} ADD COLUMN quality_score REAL DEFAULT 0.5`).run();
    } catch {
      /* already exists */
    }
    try {
      db.prepare(`ALTER TABLE ${tbl} ADD COLUMN citation_count INTEGER DEFAULT 0`).run();
    } catch {
      /* already exists */
    }
  }
}

/** Ensure brain_consolidation_events table exists (M4 migration). */
function ensureConsolidationEvents(db: DatabaseSync) {
  db.prepare(
    `CREATE TABLE IF NOT EXISTS brain_consolidation_events (
       id              INTEGER PRIMARY KEY AUTOINCREMENT,
       trigger         TEXT    NOT NULL,
       session_id      TEXT,
       step_results_json TEXT,
       duration_ms     INTEGER NOT NULL DEFAULT 0,
       succeeded       INTEGER NOT NULL DEFAULT 1,
       created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
     )`,
  ).run();
}

/**
 * Insert a row into brain_observations with full prune-sweep predicate control.
 * `ageOffsetDays` negative = old (e.g. -40 means 40 days ago).
 */
function insertObs(
  db: DatabaseSync,
  opts: {
    id: string;
    pruneCandidate: number;
    qualityScore: number;
    citationCount: number;
    ageOffsetDays: number; // negative = old
  },
) {
  const createdAt = new Date(Date.now() + opts.ageOffsetDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);

  db.prepare(
    `INSERT OR IGNORE INTO brain_observations
       (id, type, title, narrative, memory_tier, prune_candidate, quality_score, citation_count, created_at)
     VALUES (?, 'observation', ?, ?, 'short', ?, ?, ?, ?)`,
  ).run(
    opts.id,
    `obs-${opts.id}`,
    `narrative for ${opts.id}`,
    opts.pruneCandidate,
    opts.qualityScore,
    opts.citationCount,
    createdAt,
  );
}

describe('runPruneSweep — Step 9f prune sweep', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-prune-sweep-'));
    cleoDir = join(tempDir, '.cleo');
    await mkdir(cleoDir, { recursive: true });
    process.env['CLEO_DIR'] = cleoDir;
  });

  afterEach(async () => {
    try {
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
    } catch {
      /* may not be loaded */
    }
    delete process.env['CLEO_DIR'];
    await Promise.race([
      rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
    ]);
  });

  // =========================================================================
  // Test 1: 50 noise rows deleted, 50 clean rows retained
  // =========================================================================

  it('invalidates qualifying rows, deletes none, and leaves clean rows current', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);
    ensureConsolidationEvents(db);

    // 50 noise: prune_candidate=1, quality=0.1, citation=0, age=40d old
    for (let i = 0; i < 50; i++) {
      insertObs(db, {
        id: `noise-${i.toString().padStart(3, '0')}`,
        pruneCandidate: 1,
        qualityScore: 0.1,
        citationCount: 0,
        ageOffsetDays: -40,
      });
    }

    // 50 clean: various reasons they should be retained
    for (let i = 0; i < 50; i++) {
      insertObs(db, {
        id: `clean-${i.toString().padStart(3, '0')}`,
        pruneCandidate: 0, // not flagged
        qualityScore: 0.7,
        citationCount: 0,
        ageOffsetDays: -40,
      });
    }

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir, { dryRun: false });

    expect(result.invalidated).toBe(50);
    expect(result.dryRun).toBe(false);

    const current = db
      .prepare('SELECT COUNT(*) AS cnt FROM brain_observations WHERE invalid_at IS NULL')
      .get() as { cnt: number };
    expect(current.cnt).toBe(50);
    // Nothing is deleted (T13062): all 100 rows remain.
    const total = db.prepare('SELECT COUNT(*) AS cnt FROM brain_observations').get() as {
      cnt: number;
    };
    expect(total.cnt).toBe(100);
  });

  // =========================================================================
  // Test 2: dry-run mode — no mutations
  // =========================================================================

  it('dry-run mode: returns would-delete count but makes zero DB mutations', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);

    for (let i = 0; i < 10; i++) {
      insertObs(db, {
        id: `noise-dry-${i}`,
        pruneCandidate: 1,
        qualityScore: 0.05,
        citationCount: 0,
        ageOffsetDays: -35,
      });
    }

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir, { dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.invalidated).toBe(0);
    expect(result.wouldInvalidate).toBeGreaterThanOrEqual(10);

    // DB unchanged
    const count = db.prepare('SELECT COUNT(*) AS cnt FROM brain_observations').get() as {
      cnt: number;
    };
    expect(count.cnt).toBe(10);
  });

  // =========================================================================
  // Test 3: maxDeletePerRun cap
  // =========================================================================

  it('maxPerRun cap limits invalidations', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);

    for (let i = 0; i < 50; i++) {
      insertObs(db, {
        id: `capped-${i.toString().padStart(3, '0')}`,
        pruneCandidate: 1,
        qualityScore: 0.1,
        citationCount: 0,
        ageOffsetDays: -40,
      });
    }

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir, { dryRun: false, maxPerRun: 10 });

    expect(result.invalidated).toBe(10);
    expect(result.cap).toBe(10);

    const current = db
      .prepare('SELECT COUNT(*) AS cnt FROM brain_observations WHERE invalid_at IS NULL')
      .get() as { cnt: number };
    expect(current.cnt).toBe(40);
  });

  // =========================================================================
  // Test 4: high-quality rows NOT deleted (quality_score >= 0.2)
  // =========================================================================

  it('preserves rows with quality_score >= 0.2 even when other flags set', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);

    insertObs(db, {
      id: 'high-quality-1',
      pruneCandidate: 1,
      qualityScore: 0.25, // >= 0.2 → must NOT be deleted
      citationCount: 0,
      ageOffsetDays: -40,
    });

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir, { dryRun: false });

    expect(result.invalidated).toBe(0);
    const row = db
      .prepare('SELECT id FROM brain_observations WHERE id = ? AND invalid_at IS NULL')
      .get('high-quality-1');
    expect(row).toBeTruthy();
  });

  // =========================================================================
  // Test 5: cited rows NOT deleted (citation_count > 0)
  // =========================================================================

  it('preserves rows with citation_count > 0 even when prune_candidate=1', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);

    insertObs(db, {
      id: 'cited-1',
      pruneCandidate: 1,
      qualityScore: 0.05, // low quality
      citationCount: 1, // has citation → must NOT be deleted
      ageOffsetDays: -40,
    });

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir, { dryRun: false });

    expect(result.invalidated).toBe(0);
    const row = db
      .prepare('SELECT id FROM brain_observations WHERE id = ? AND invalid_at IS NULL')
      .get('cited-1');
    expect(row).toBeTruthy();
  });

  // =========================================================================
  // Test 6: sweep result struct carries deleted count (audit via Step 9e)
  // =========================================================================

  it('result struct carries the invalidated count, byTable breakdown and receipt', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);
    ensureConsolidationEvents(db);

    for (let i = 0; i < 3; i++) {
      insertObs(db, {
        id: `audit-${i}`,
        pruneCandidate: 1,
        qualityScore: 0.05,
        citationCount: 0,
        ageOffsetDays: -40,
      });
    }

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir, { dryRun: false });

    // Sweep returns correct counts — audit is captured in Step 9e event JSON
    // when invoked from runConsolidation (result.pruneSweep embedded in event).
    expect(result.invalidated).toBe(3);
    expect(result.wouldInvalidate).toBeGreaterThanOrEqual(3);
    expect(result.dryRun).toBe(false);
    expect(typeof result.byTable['brain_observations']).toBe('number');

    // The receipt names every invalidated id and the invalid_at it wrote.
    const receipt = result.receipt;
    expect(receipt?.ids['brain_observations']?.sort()).toEqual(['audit-0', 'audit-1', 'audit-2']);
    const stamped = db
      .prepare('SELECT COUNT(*) AS cnt FROM brain_observations WHERE invalid_at = ?')
      .get(receipt?.invalidatedAt ?? '') as { cnt: number };
    expect(stamped.cnt).toBe(3);
  });

  // =========================================================================
  // Test 7: recent rows NOT deleted (age <= 30d)
  // =========================================================================

  it('preserves rows created within the last 30 days', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);

    insertObs(db, {
      id: 'recent-1',
      pruneCandidate: 1,
      qualityScore: 0.05,
      citationCount: 0,
      ageOffsetDays: -10, // only 10 days old → must NOT be deleted
    });

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir, { dryRun: false });

    expect(result.invalidated).toBe(0);
    const row = db
      .prepare('SELECT id FROM brain_observations WHERE id = ? AND invalid_at IS NULL')
      .get('recent-1');
    expect(row).toBeTruthy();
  });

  // =========================================================================
  // Test 8: idempotency — second run after first deletes nothing extra
  // =========================================================================

  it('is idempotent: second run after first invalidates nothing', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);
    ensureConsolidationEvents(db);

    for (let i = 0; i < 5; i++) {
      insertObs(db, {
        id: `idem-${i}`,
        pruneCandidate: 1,
        qualityScore: 0.05,
        citationCount: 0,
        ageOffsetDays: -40,
      });
    }

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const first = await runPruneSweep(tempDir, { dryRun: false });
    const second = await runPruneSweep(tempDir, { dryRun: false });

    expect(first.invalidated).toBe(5);
    expect(second.invalidated).toBe(0);
  });

  it('never ends a decision or a verified row, and a dry run counts what the run ends (T16865)', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);
    for (const id of ['noise', 'verified'])
      insertObs(db, {
        id,
        pruneCandidate: 1,
        qualityScore: 0.05,
        citationCount: 0,
        ageOffsetDays: -40,
      });
    db.prepare("UPDATE brain_observations SET verified = 1 WHERE id = 'verified'").run();
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(tempDir);
    await accessor.addDecision({
      id: 'D-noise',
      type: 'technical',
      decision: 'a decision',
      rationale: 'a reason',
      confidence: 'low',
      qualityScore: 0.05,
      createdAt: '2020-01-01 00:00:00',
    });
    db.prepare("UPDATE brain_decisions SET prune_candidate = 1 WHERE id = 'D-noise'").run();

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const dry = await runPruneSweep(tempDir);
    const run = await runPruneSweep(tempDir, { dryRun: false });
    expect([dry.wouldInvalidate, run.invalidated]).toEqual([1, 1]);
    expect(run.byTable).toEqual(dry.byTable);
    expect(run.receipt?.ids).toEqual({ brain_observations: ['noise'] });
  });

  // =========================================================================
  // T13062: dry run is the default; the cap is configurable
  // =========================================================================

  it('defaults to a dry run that changes nothing', async () => {
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);
    insertObs(db, {
      id: 'default-dry',
      pruneCandidate: 1,
      qualityScore: 0.05,
      citationCount: 0,
      ageOffsetDays: -40,
    });

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir);

    expect(result.dryRun).toBe(true);
    expect(result.invalidated).toBe(0);
    expect(result.wouldInvalidate).toBe(1);
    expect(result.receipt).toBeUndefined();
    const row = db
      .prepare('SELECT invalid_at FROM brain_observations WHERE id = ?')
      .get('default-dry') as { invalid_at: string | null };
    expect(row.invalid_at).toBeNull();
  });

  it('reads the per-run cap from brain.sweeper.maxPerRun', async () => {
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({ brain: { sweeper: { maxPerRun: 3 } } }),
    );
    const db = await openBrainDb(tempDir);
    ensurePruneCol(db);
    for (let i = 0; i < 5; i++) {
      insertObs(db, {
        id: `cfg-cap-${i}`,
        pruneCandidate: 1,
        qualityScore: 0.05,
        citationCount: 0,
        ageOffsetDays: -40,
      });
    }

    const { runPruneSweep } = await import('../brain-maintenance.js');
    const result = await runPruneSweep(tempDir, { dryRun: false });

    expect(result.cap).toBe(3);
    expect(result.invalidated).toBe(3);
  });

  // =========================================================================
  // T13062 AC1: a dream run issues zero DELETEs on brain tables
  // =========================================================================

  it.skipIf(!isSqliteVecAvailable())(
    'runConsolidation, through Step 10, deletes only from tables classified derived',
    async () => {
      const db = await openBrainDb(tempDir);
      ensurePruneCol(db);

      // 9f: prune-sweep candidates
      for (let i = 0; i < 4; i++) {
        insertObs(db, {
          id: `dream-noise-${i}`,
          pruneCandidate: 1,
          qualityScore: 0.05,
          citationCount: 0,
          ageOffsetDays: -40,
        });
      }
      // 9c: an idle hebbian edge whose decayed weight falls under the floor
      db.prepare(
        `INSERT INTO brain_page_edges
           (from_id, to_id, edge_type, weight, plasticity_class, last_reinforced_at)
         VALUES ('obs:dream-A', 'obs:dream-B', 'co_retrieved', 0.06, 'hebbian', datetime('now', '-60 days'))`,
      ).run();
      // 9d: history rows past retention
      db.prepare(
        `INSERT INTO brain_weight_history
           (edge_from_id, edge_to_id, edge_type, weight_before, weight_after, delta_weight, event_kind, changed_at)
         VALUES ('obs:x', 'obs:y', 'co_retrieved', 0.5, 0.6, 0.1, 'ltp', datetime('now', '-60 days'))`,
      ).run();
      // Step 10 (dreamer upgrade): current observations with current-model
      // vectors, so the surprisal tree is rebuilt this cycle.
      const { ensureEmbeddingProvider, getEmbeddingProvider } = await import(
        '../brain-embedding.js'
      );
      await ensureEmbeddingProvider(tempDir);
      const model = getEmbeddingProvider()?.model ?? '';
      const insertVec = db.prepare(
        'INSERT INTO brain_embeddings (id, embedding, model) VALUES (?, ?, ?)',
      );
      for (let i = 0; i < 3; i++) {
        insertObs(db, {
          id: `dream-live-${i}`,
          pruneCandidate: 0,
          qualityScore: 0.8,
          citationCount: 1,
          ageOffsetDays: -1,
        });
        const vec = new Float32Array(384);
        vec[i] = 1;
        insertVec.run(`dream-live-${i}`, Buffer.from(vec.buffer), model);
      }

      // Step 1: exact duplicates (same content_hash) are superseded.
      for (const id of ['dream-dup-1', 'dream-dup-2']) {
        insertObs(db, {
          id,
          pruneCandidate: 0,
          qualityScore: 0.6,
          citationCount: 0,
          ageOffsetDays: -2,
        });
      }
      db.prepare(
        `UPDATE brain_observations SET content_hash = 'dream-dup-hash' WHERE id LIKE 'dream-dup-%'`,
      ).run();
      // Step 4b: near-duplicate patterns within the one-hour window.
      const patternAt = (secondsAgo: number): string =>
        new Date(Date.now() - secondsAgo * 1000).toISOString();
      for (const [id, ago] of [
        ['P-dream-dup-1', 120],
        ['P-dream-dup-2', 60],
      ] as const) {
        db.prepare(
          `INSERT INTO brain_patterns (id, type, pattern, context, frequency, extracted_at, peer_id, peer_scope, memory_tier, memory_type, verified, valid_at, quality_score, content_hash)
           VALUES (?, 'workflow', 'Dream pattern seen twice', 'ctx', 1, ?, 'global', 'project', 'medium', 'procedural', 0, ?, 0.5, ?)`,
        ).run(id, patternAt(ago), patternAt(ago), `hash-${id}`);
      }
      // Step 5: a low-quality medium-tier entry past 30 days is soft-evicted.
      insertObs(db, {
        id: 'dream-medium',
        pruneCandidate: 0,
        qualityScore: 0.1,
        citationCount: 0,
        ageOffsetDays: -40,
      });
      db.prepare(
        `UPDATE brain_observations SET memory_tier = 'medium' WHERE id = 'dream-medium'`,
      ).run();

      // Record every DELETE the connection compiles, virtual tables and their
      // shadows included. A dream may DELETE only from a table classified
      // `derived` (a local cache rebuilt from synced rows, never replicated);
      // the classification is read, not hand-listed.
      const { classifyTable } = await import('../../store/table-classification.js');
      const deletes = new Set<string>();
      db.setAuthorizer((action, table) => {
        if (action === sqliteConstants.SQLITE_DELETE && table?.startsWith('brain_')) {
          deletes.add(table);
        }
        return sqliteConstants.SQLITE_OK;
      });
      let result: RunConsolidationResult;
      try {
        const { runConsolidation } = await import('../brain-lifecycle.js');
        result = await runConsolidation(tempDir, null, 'manual', { learnWeights: true });
      } finally {
        db.setAuthorizer(null);
      }

      const forbidden = [...deletes].filter((t) => {
        const c = classifyTable('project', t);
        return !('class' in c) || c.class !== 'derived';
      });
      expect(forbidden).toEqual([]);
      // Step 10 ran: it rebuilt the derived surprisal tree.
      expect(deletes.has('brain_memory_trees')).toBe(true);

      // The steps still pruned: the noise rows are kept but invalidated (by the
      // sweep or an earlier eviction step), the edge sits at weight 0, and the
      // history was only counted.
      expect(result.pruneSweep?.dryRun).toBe(false);
      const noise = db
        .prepare(`SELECT invalid_at FROM brain_observations WHERE id LIKE 'dream-noise-%'`)
        .all() as Array<{ invalid_at: string | null }>;
      expect(noise).toHaveLength(4);
      expect(noise.every((r) => r.invalid_at !== null)).toBe(true);
      expect(result.homeostaticDecay?.edgesPruned).toBe(1);
      expect(result.historyRetention?.dryRun).toBe(true);
      // Steps 1, 4b and 5 ran on their seeds, and their rows are kept.
      expect(result.deduplicated).toBeGreaterThanOrEqual(1);
      expect(result.patternDeduped).toBe(1);
      expect(result.softEvicted).toBeGreaterThanOrEqual(1);
      const kept = db
        .prepare(
          `SELECT COUNT(*) AS n FROM brain_observations WHERE id IN ('dream-dup-1', 'dream-dup-2', 'dream-medium')`,
        )
        .get() as { n: number };
      expect(kept.n).toBe(3);
      const patterns = db
        .prepare(`SELECT COUNT(*) AS n FROM brain_patterns WHERE id LIKE 'P-dream-dup-%'`)
        .get() as { n: number };
      expect(patterns.n).toBe(2);
      const edge = db
        .prepare(`SELECT weight FROM brain_page_edges WHERE from_id = 'obs:dream-A'`)
        .get() as { weight: number } | undefined;
      expect(edge?.weight).toBe(0);
    },
    60_000,
  );

  // =========================================================================
  // T13062 AC2: explicit, receipted compaction
  // =========================================================================

  it('compactInvalidatedMemory is a dry run by default; applied, it purges only history over 90 days old, never prune receipts, and lists the ids', async () => {
    const db = await openBrainDb(tempDir);
    const insertHistory = db.prepare(
      `INSERT INTO brain_weight_history
         (edge_from_id, edge_to_id, edge_type, weight_before, weight_after, delta_weight, event_kind, changed_at)
       VALUES ('obs:x', 'obs:y', 'co_retrieved', 0.5, 0.6, 0.1, ?, datetime('now', ?))`,
    );
    const oldLtp = Number(insertHistory.run('ltp', '-120 days').lastInsertRowid);
    insertHistory.run('ltp', '-60 days'); // past the 30-day retention, not past 90 (D11257)
    insertHistory.run('prune', '-120 days'); // a Step 9c receipt: never purged

    const { compactInvalidatedMemory } = await import('../brain-maintenance.js');
    const plan = await compactInvalidatedMemory(tempDir);
    expect(plan.dryRun).toBe(true);
    expect(plan.receiptPath).toBeNull();
    expect(plan.history.weightHistoryDeleted).toBe(1);
    const kinds = (): string[] =>
      (
        db.prepare('SELECT event_kind FROM brain_weight_history ORDER BY id').all() as Array<{
          event_kind: string;
        }>
      ).map((r) => r.event_kind);
    expect(kinds()).toEqual(['ltp', 'ltp', 'prune']);

    const done = await compactInvalidatedMemory(tempDir, { apply: true });
    expect(done.dryRun).toBe(false);
    expect(kinds()).toEqual(['ltp', 'prune']);
    expect(done.history.ids?.weightHistory).toEqual([oldLtp]);
    const receipt = JSON.parse(await readFile(done.receiptPath ?? '', 'utf8')) as {
      status: string;
      history: { weightHistoryDeleted: number; ids: { weightHistory: number[] } };
    };
    expect(receipt.status).toBe('complete');
    expect(receipt.history.weightHistoryDeleted).toBe(1);
    expect(receipt.history.ids.weightHistory).toEqual([oldLtp]);
  });

  it.skipIf(!isSqliteVecAvailable())(
    'compactInvalidatedMemory removes only embeddings of memories invalidated over 90 days ago',
    async () => {
      const db = await openBrainDb(tempDir);
      ensurePruneCol(db);
      for (const id of ['O-live', 'O-recent', 'O-old']) {
        insertObs(db, {
          id,
          pruneCandidate: 0,
          qualityScore: 0.7,
          citationCount: 0,
          ageOffsetDays: -200,
        });
      }
      const invalidate = db.prepare('UPDATE brain_observations SET invalid_at = ? WHERE id = ?');
      invalidate.run(new Date().toISOString(), 'O-recent');
      invalidate.run(new Date(Date.now() - 100 * 86_400_000).toISOString(), 'O-old');
      const vec = new Float32Array(384);
      vec[0] = 1;
      const insert = db.prepare(
        "INSERT INTO brain_embeddings (id, embedding, model) VALUES (?, ?, 'test-model')",
      );
      for (const id of ['O-live', 'O-recent', 'O-old']) insert.run(id, Buffer.from(vec.buffer));

      const { compactInvalidatedMemory } = await import('../brain-maintenance.js');
      const plan = await compactInvalidatedMemory(tempDir);
      expect(plan.embeddingIds).toEqual(['O-old']);
      const ids = (): string[] =>
        (
          db.prepare('SELECT id FROM brain_embeddings ORDER BY id').all() as Array<{ id: string }>
        ).map((r) => r.id);
      expect(ids()).toEqual(['O-live', 'O-old', 'O-recent']);

      const done = await compactInvalidatedMemory(tempDir, { apply: true });
      expect(done.embeddingIds).toEqual(['O-old']);
      expect(ids()).toEqual(['O-live', 'O-recent']);
      const receipt = JSON.parse(await readFile(done.receiptPath ?? '', 'utf8')) as {
        embeddingIds: string[];
      };
      expect(receipt.embeddingIds).toEqual(['O-old']);
    },
  );
  // =========================================================================
  // T13062: invalidated observations do not re-enter Step 10
  // =========================================================================

  it.skipIf(!isSqliteVecAvailable())(
    'Step 10 and surprisal priors skip invalidated observations',
    async () => {
      const db = await openBrainDb(tempDir);
      ensurePruneCol(db);
      const { ensureEmbeddingProvider, getEmbeddingProvider } = await import(
        '../brain-embedding.js'
      );
      await ensureEmbeddingProvider(tempDir);
      const model = getEmbeddingProvider()?.model ?? '';
      const insertVec = db.prepare(
        'INSERT INTO brain_embeddings (id, embedding, model) VALUES (?, ?, ?)',
      );
      const unit = (i: number): Float32Array => {
        const v = new Float32Array(384);
        v[i] = 1;
        return v;
      };
      // Two current observations and one invalidated twin of the query vector.
      for (const [id, axis] of [
        ['O-cur-a', 0],
        ['O-cur-b', 1],
        ['O-gone', 2],
      ] as const) {
        insertObs(db, {
          id,
          pruneCandidate: 0,
          qualityScore: 0.8,
          citationCount: 0,
          ageOffsetDays: -1,
        });
        insertVec.run(id, Buffer.from(unit(axis).buffer), model);
      }
      db.prepare(
        `UPDATE brain_observations SET invalid_at = datetime('now') WHERE id = 'O-gone'`,
      ).run();

      // Surprisal priors: the invalidated twin is not a prior.
      const { computeSurprisalScore } = await import('../surprisal.js');
      const scored = computeSurprisalScore(
        { id: 'O-query', embedding: Array.from(unit(2)) },
        { db },
      );
      expect(scored.maxSimilarity ?? 0).toBeLessThan(0.5);

      // Step 10 (dreamer upgrade) scores only the current observations.
      const { runSleepConsolidation } = await import('../sleep-consolidation.js');
      const sleep = await runSleepConsolidation(tempDir);
      expect(sleep.dreamerUpgrade?.surprisalScored).toBe(2);
    },
    60_000,
  );
});
