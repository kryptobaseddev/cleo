/**
 * Tests for T10348 retention discipline (`pruneStaleHistory`).
 *
 * The T10301 RCA (Saga T10281 / Epic T10286) established that the two
 * STDP-driven append-only event tables grew without bound:
 *
 * - `brain_plasticity_events`: 19K → 3.57M rows (182×) in 19 days (458 MB)
 * - `brain_weight_history`:    19K → 3.57M rows (182×) in 19 days (446 MB)
 *
 * The cause: every `runConsolidation()` call appends rows but no DELETE path
 * ever ran. T10348 adds `pruneStaleHistory()` which runs after each
 * consolidation pass with a two-stage prune:
 *
 * 1. Age-based: delete rows older than `retentionDays`.
 * 2. No row cap: recent rows and `prune` receipts are never deleted (D11257, T13062).
 *
 * Operator override: `CLEO_BRAIN_HISTORY_RETENTION_DAYS=0` disables the step.
 *
 * @task T10348
 * @epic T10286
 * @saga T10281
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let tempDir: string;
let cleoDir: string;

/** Open brain.db and return the raw node:sqlite DatabaseSync handle. */
async function openBrainDb(root: string): Promise<DatabaseSync> {
  const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
  await getBrainDb(root);
  const db = getBrainNativeDb(root);
  if (!db) throw new Error('brain.db unavailable');
  return db;
}

/**
 * Insert N rows into brain_plasticity_events with the given timestamp offset.
 * Uses a single transaction for performance — 100k rows × per-statement
 * round-trips would otherwise dominate the test runtime.
 */
function insertPlasticityEvents(db: DatabaseSync, count: number, ageOffsetDays: number): void {
  const tsBase = Date.now() + ageOffsetDays * 24 * 60 * 60 * 1000;
  const stmt = db.prepare(
    `INSERT INTO brain_plasticity_events
       (source_node, target_node, delta_w, kind, timestamp)
     VALUES (?, ?, ?, ?, ?)`,
  );
  // Spread rows across 60s so timestamps don't all collide on the same ISO second
  db.exec('BEGIN');
  try {
    for (let i = 0; i < count; i++) {
      const ts = new Date(tsBase + (i % 60_000)).toISOString().replace('T', ' ').slice(0, 19);
      stmt.run(`obs:src-${i}`, `obs:tgt-${i}`, 0.01, i % 2 === 0 ? 'ltp' : 'ltd', ts);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Insert N rows into brain_weight_history. */
function insertWeightHistory(db: DatabaseSync, count: number, ageOffsetDays: number): void {
  const tsBase = Date.now() + ageOffsetDays * 24 * 60 * 60 * 1000;
  const stmt = db.prepare(
    `INSERT INTO brain_weight_history
       (edge_from_id, edge_to_id, edge_type, weight_before, weight_after,
        delta_weight, event_kind, changed_at)
     VALUES (?, ?, 'co_retrieved', ?, ?, ?, 'ltp', ?)`,
  );
  db.exec('BEGIN');
  try {
    for (let i = 0; i < count; i++) {
      const ts = new Date(tsBase + (i % 60_000)).toISOString().replace('T', ' ').slice(0, 19);
      stmt.run(`obs:src-${i}`, `obs:tgt-${i}`, 0.1, 0.11, 0.01, ts);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

describe('pruneStaleHistory — T10348 retention discipline', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-prune-history-'));
    cleoDir = join(tempDir, '.cleo');
    await mkdir(cleoDir, { recursive: true });
    process.env['CLEO_DIR'] = cleoDir;
    // Ensure no leftover env override from prior tests
    delete process.env['CLEO_BRAIN_HISTORY_RETENTION_DAYS'];
  });

  afterEach(async () => {
    try {
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
    } catch {
      /* may not be loaded */
    }
    delete process.env['CLEO_DIR'];
    delete process.env['CLEO_BRAIN_HISTORY_RETENTION_DAYS'];
    await Promise.race([
      rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
    ]);
  });

  // ===========================================================================
  // Test 1: Age-based prune — old rows deleted, recent rows kept
  // ===========================================================================

  it('deletes plasticity_events older than retention window', async () => {
    const db = await openBrainDb(tempDir);

    // 100 ancient rows (60d old) + 50 recent rows (5d old)
    insertPlasticityEvents(db, 100, -60);
    insertPlasticityEvents(db, 50, -5);

    const { pruneStaleHistory } = await import('../brain-stdp.js');
    const result = await pruneStaleHistory(tempDir, { retentionDays: 30 });

    expect(result.skipped).toBe(false);
    expect(result.plasticityEventsDeleted).toBe(100);

    const remaining = db.prepare('SELECT COUNT(*) AS cnt FROM brain_plasticity_events').get() as {
      cnt: number;
    };
    expect(remaining.cnt).toBe(50);
  });

  it('deletes weight_history rows older than retention window', async () => {
    const db = await openBrainDb(tempDir);

    insertWeightHistory(db, 80, -45);
    insertWeightHistory(db, 30, -1);

    const { pruneStaleHistory } = await import('../brain-stdp.js');
    const result = await pruneStaleHistory(tempDir, { retentionDays: 30 });

    expect(result.weightHistoryDeleted).toBe(80);
    const remaining = db.prepare('SELECT COUNT(*) AS cnt FROM brain_weight_history').get() as {
      cnt: number;
    };
    expect(remaining.cnt).toBe(30);
  });

  // ===========================================================================
  // Test 2: No row cap; prune receipts kept (T13062)
  // ===========================================================================

  it('never deletes recent rows: there is no row cap (D11257, T13062)', async () => {
    const db = await openBrainDb(tempDir);

    insertPlasticityEvents(db, 200, -1);
    insertWeightHistory(db, 150, -2);

    const { pruneStaleHistory } = await import('../brain-stdp.js');
    const result = await pruneStaleHistory(tempDir, { retentionDays: 30 });

    expect(result.plasticityEventsDeleted).toBe(0);
    expect(result.weightHistoryDeleted).toBe(0);
    const count = (table: string): number =>
      (db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number }).cnt;
    expect(count('brain_plasticity_events')).toBe(200);
    expect(count('brain_weight_history')).toBe(150);
  });

  it('never deletes prune rows (Step 9c receipts) and returns the deleted ids', async () => {
    const db = await openBrainDb(tempDir);

    insertWeightHistory(db, 3, -60);
    db.prepare(
      `INSERT INTO brain_weight_history
         (edge_from_id, edge_to_id, edge_type, weight_before, weight_after, delta_weight, event_kind, changed_at)
       VALUES ('obs:a', 'obs:b', 'co_retrieved', 0.06, 0, -0.06, 'prune', datetime('now', '-60 days'))`,
    ).run();
    const oldIds = (
      db
        .prepare("SELECT id FROM brain_weight_history WHERE event_kind != 'prune' ORDER BY id")
        .all() as Array<{ id: number }>
    ).map((r) => r.id);

    const { pruneStaleHistory } = await import('../brain-stdp.js');
    const result = await pruneStaleHistory(tempDir, { retentionDays: 30 });

    expect(result.weightHistoryDeleted).toBe(3);
    expect(result.ids?.weightHistory).toEqual(oldIds);
    const left = db.prepare('SELECT event_kind FROM brain_weight_history').all() as Array<{
      event_kind: string;
    }>;
    expect(left).toEqual([{ event_kind: 'prune' }]);
  });

  // ===========================================================================
  // Test 3: Operator env override disables retention
  // ===========================================================================

  it('CLEO_BRAIN_HISTORY_RETENTION_DAYS=0 disables retention (skipped:true)', async () => {
    const db = await openBrainDb(tempDir);

    insertPlasticityEvents(db, 50, -100); // very old
    insertWeightHistory(db, 50, -100);

    process.env['CLEO_BRAIN_HISTORY_RETENTION_DAYS'] = '0';

    const { pruneStaleHistory } = await import('../brain-stdp.js');
    const result = await pruneStaleHistory(tempDir);

    expect(result.skipped).toBe(true);
    expect(result.plasticityEventsDeleted).toBe(0);
    expect(result.weightHistoryDeleted).toBe(0);

    const pe = db.prepare('SELECT COUNT(*) AS cnt FROM brain_plasticity_events').get() as {
      cnt: number;
    };
    const wh = db.prepare('SELECT COUNT(*) AS cnt FROM brain_weight_history').get() as {
      cnt: number;
    };
    expect(pe.cnt).toBe(50);
    expect(wh.cnt).toBe(50);
  });

  it('positive env override replaces default retention window', async () => {
    const db = await openBrainDb(tempDir);

    insertPlasticityEvents(db, 20, -10); // 10 days old

    // With default retentionDays=30, all 20 rows would be kept.
    // With env=5, all 20 rows should be deleted (10d > 5d).
    process.env['CLEO_BRAIN_HISTORY_RETENTION_DAYS'] = '5';

    const { pruneStaleHistory } = await import('../brain-stdp.js');
    const result = await pruneStaleHistory(tempDir);

    expect(result.skipped).toBe(false);
    expect(result.plasticityEventsDeleted).toBe(20);
  });

  it('explicit option overrides env var', async () => {
    const db = await openBrainDb(tempDir);

    insertPlasticityEvents(db, 20, -10);

    // env says 5 days, but explicit option says 60 days — option wins.
    process.env['CLEO_BRAIN_HISTORY_RETENTION_DAYS'] = '5';

    const { pruneStaleHistory } = await import('../brain-stdp.js');
    const result = await pruneStaleHistory(tempDir, { retentionDays: 60 });

    expect(result.plasticityEventsDeleted).toBe(0);
    const remaining = db.prepare('SELECT COUNT(*) AS cnt FROM brain_plasticity_events').get() as {
      cnt: number;
    };
    expect(remaining.cnt).toBe(20);
  });

  // ===========================================================================
  // Test 4: Acceptance criterion — 100k synthetic rows reduced to ≤ retention
  // ===========================================================================

  it('AC4: runConsolidation only reports old history; the explicit compaction removes it (T13062)', async () => {
    const db = await openBrainDb(tempDir);

    // T10348 AC4 used a 100k synthetic store; 10_000 rows exercise the same SQL.
    // Since T13062 the dream cycle never deletes: Step 9d is a dry run, and the
    // rows go only through the explicit, receipted compactInvalidatedMemory.
    // 120 days old: past the 30-day retention and past the 90-day purge floor.
    insertPlasticityEvents(db, 10_000, -120);
    insertWeightHistory(db, 10_000, -120);

    const { runConsolidation } = await import('../brain-lifecycle.js');
    const result = await runConsolidation(tempDir, null, 'manual');

    expect(result.historyRetention).toBeDefined();
    expect(result.historyRetention?.skipped).toBe(false);
    expect(result.historyRetention?.dryRun).toBe(true);
    expect(result.historyRetention?.plasticityEventsDeleted).toBe(10_000);
    expect(result.historyRetention?.weightHistoryDeleted).toBe(10_000);

    const count = (table: string): number =>
      (db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number }).cnt;
    expect(count('brain_plasticity_events')).toBe(10_000);
    expect(count('brain_weight_history')).toBe(10_000);

    const { compactInvalidatedMemory } = await import('../brain-maintenance.js');
    const compacted = await compactInvalidatedMemory(tempDir, { apply: true });
    expect(compacted.history.plasticityEventsDeleted).toBe(10_000);
    expect(compacted.history.weightHistoryDeleted).toBe(10_000);
    expect(compacted.receiptPath).toBeTruthy();
    expect(count('brain_plasticity_events')).toBe(0);
    expect(count('brain_weight_history')).toBe(0);
  }, 30_000);

  // ===========================================================================
  // Test 5: Best-effort semantics — missing tables don't throw
  // ===========================================================================

  it('returns zero-deletion result when tables are absent (best-effort)', async () => {
    // Don't seed any rows — table might or might not be auto-created by
    // getBrainDb. Either way, pruneStaleHistory must not throw.
    await openBrainDb(tempDir);

    const { pruneStaleHistory } = await import('../brain-stdp.js');
    const result = await pruneStaleHistory(tempDir, { retentionDays: 30 });

    expect(result.skipped).toBe(false);
    expect(result.plasticityEventsDeleted).toBe(0);
    expect(result.weightHistoryDeleted).toBe(0);
  });
});
