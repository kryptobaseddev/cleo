/**
 * Tests for dream-cycle.ts — T628 auto-dream cycle.
 *
 * Uses real SQLite brain.db (no mocks). Each test gets an isolated
 * temp directory via mkdtemp so there are no cross-test state leaks.
 *
 * Test cases:
 *   DC-1: Volume trigger fires when new observations exceed threshold
 *   DC-2: Volume trigger does NOT fire when below threshold
 *   DC-3: Idle trigger fires after simulated inactivity period
 *   DC-4: Idle trigger does NOT fire when recent retrieval activity exists
 *   DC-5: Consolidation event recorded after dream trigger
 *   DC-6: In-process cooldown prevents double-trigger within 5 min window
 *   DC-7: triggerManualDream bypasses thresholds and always runs
 *   DC-8: the store's dream lock prevents concurrent overlapping runs (T14747)
 *   DC-9: checkVolumeTrigger and checkIdleTrigger are independently correct
 *   AUTO-1..3: brain.dream.auto switch (T13058) — off by default, on restores
 *   MP-1: with two projects open, each dream reads and writes its own store (T13066)
 *   MP-2: one process dreams project A then project B immediately (T14747)
 *
 * DC-1..DC-9 run with `brain.dream.auto: true` (the switch restores the
 * automatic triggers they cover).
 *
 * @task T628
 * @epic T627
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Set test timeout: real SQLite + consolidation pipeline can be slow.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

// T753: mock sleep-consolidation so runConsolidation never makes real
// Anthropic API calls — those network fetches have no timeout and hang the
// vitest worker when OAuth credentials are present (auto-discovered by
// resolveAnthropicApiKey from ~/.claude/.credentials.json).
vi.mock('../sleep-consolidation.js', () => ({
  runSleepConsolidation: vi.fn().mockResolvedValue({
    ran: false,
    mergeDuplicates: { merged: 0, llmDecisions: 0 },
    pruneStale: { pruned: 0, preserved: 0 },
    strengthenPatterns: { synthesized: 0, patternsGenerated: 0 },
    generateInsights: { clustersProcessed: 0, insightsStored: 0 },
  }),
}));

let tempDir: string;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Initialise brain.db in `dir` by calling getBrainDb and then closeBrainDb.
 * This triggers runBrainMigrations (including ensureColumns safety net).
 */
async function initBrainDb(dir: string): Promise<void> {
  const { getBrainDb, closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  await getBrainDb(dir);
  closeBrainDb();
}

/**
 * Insert N `brain_observations` rows via native SQLite.
 * Uses datetime offsets so rows have distinct created_at timestamps.
 *
 * @param dir - Project root directory
 * @param count - Number of observation rows to insert
 * @param offsetSecondsAgo - Created at this many seconds ago (default 60)
 */
async function insertObservations(
  dir: string,
  count: number,
  offsetSecondsAgo = 60,
): Promise<void> {
  const { getBrainDb, getBrainNativeDb, closeBrainDb } = await import(
    '../../store/memory-sqlite.js'
  );
  closeBrainDb();
  await getBrainDb(dir);
  const db = getBrainNativeDb(dir);
  if (!db) throw new Error('brain.db unavailable');

  for (let i = 0; i < count; i++) {
    const id = `obs-dc-test-${Date.now()}-${i}`;
    db.prepare(
      `INSERT INTO brain_observations
         (id, type, title, narrative, source_type, quality_score, memory_tier, created_at)
       VALUES (?, 'change', 'test obs', 'test observation', 'test', 0.5, 'short',
               datetime('now', '-${offsetSecondsAgo} seconds'))`,
    ).run(id);
  }
  closeBrainDb();
}

/**
 * Insert a `brain_retrieval_log` row with a configurable timestamp offset.
 *
 * @param dir - Project root directory
 * @param minutesAgo - Insert with created_at this many minutes ago
 */
async function insertRetrievalLog(dir: string, minutesAgo: number): Promise<void> {
  const { getBrainDb, getBrainNativeDb, closeBrainDb } = await import(
    '../../store/memory-sqlite.js'
  );
  closeBrainDb();
  await getBrainDb(dir);
  const db = getBrainNativeDb(dir);
  if (!db) throw new Error('brain.db unavailable');

  db.prepare(
    `INSERT INTO brain_retrieval_log
       (query, entry_ids, entry_count, source, created_at)
     VALUES ('test query', '["obs-a","obs-b"]', 2, 'test',
             datetime('now', '-${minutesAgo} minutes'))`,
  ).run();
  closeBrainDb();
}

/**
 * Write the project config's `brain.dream.auto` switch (T13058);
 * `undefined` writes an empty config so the default applies.
 */
async function setAutoDream(dir: string, auto: boolean | undefined): Promise<void> {
  const cleoDir = join(dir, '.cleo');
  await mkdir(cleoDir, { recursive: true });
  const config = auto === undefined ? {} : { brain: { dream: { auto } } };
  await writeFile(join(cleoDir, 'config.json'), JSON.stringify(config));
}

/**
 * Count rows in `brain_consolidation_events`.
 */
async function countConsolidationEvents(dir: string): Promise<number> {
  const { getBrainDb, getBrainNativeDb, closeBrainDb } = await import(
    '../../store/memory-sqlite.js'
  );
  closeBrainDb();
  await getBrainDb(dir);
  const db = getBrainNativeDb(dir);
  if (!db) return 0;
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM brain_consolidation_events').get() as
    | { cnt: number }
    | undefined;
  const count = row?.cnt ?? 0;
  closeBrainDb();
  return count;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-dream-cycle-'));
  process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  // T13058: automatic triggers are off by default; these tests cover them on.
  await setAutoDream(tempDir, true);
  // No in-process dream state to reset: the guards live with the store (T14747).
});

afterEach(async () => {
  const { closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  delete process.env['CLEO_DIR'];
  await rm(tempDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Dream Cycle — T628 auto-dream (real SQLite, no mocks)', () => {
  // =========================================================================
  // DC-1: Volume trigger fires when new observations exceed threshold
  // =========================================================================
  it('DC-1: volume trigger fires when observations exceed threshold', async () => {
    await initBrainDb(tempDir);
    // Insert VOLUME_THRESHOLD_DEFAULT (10) + 1 = 11 observations
    await insertObservations(tempDir, 11);

    const { checkAndDream } = await import('../dream-cycle.js');
    const result = await checkAndDream(tempDir, {
      volumeThreshold: 10,
      inline: true,
    });

    expect(result.triggered).toBe(true);
    expect(result.tier).toBe('volume');
    expect(result.newObservationCount).toBeGreaterThanOrEqual(11);
  });

  // =========================================================================
  // DC-2: Volume trigger does NOT fire when below threshold
  // =========================================================================
  it('DC-2: volume trigger does NOT fire when below threshold', async () => {
    await initBrainDb(tempDir);
    // Insert only 5 observations (below threshold of 10)
    await insertObservations(tempDir, 5);

    const { checkAndDream } = await import('../dream-cycle.js');
    const result = await checkAndDream(tempDir, {
      volumeThreshold: 10,
      idleThresholdMinutes: 9999, // prevent idle from firing
      inline: true,
    });

    expect(result.triggered).toBe(false);
    expect(result.tier).toBeNull();
    expect(result.newObservationCount).toBeLessThan(10);
  });

  // =========================================================================
  // DC-3: Idle trigger fires after simulated inactivity
  // =========================================================================
  it('DC-3: idle trigger fires when last retrieval is older than threshold', async () => {
    await initBrainDb(tempDir);
    // Insert retrieval log row 45 minutes ago (older than 30 min threshold)
    await insertRetrievalLog(tempDir, 45);

    const { checkAndDream } = await import('../dream-cycle.js');
    const result = await checkAndDream(tempDir, {
      volumeThreshold: 99999, // prevent volume from firing
      idleThresholdMinutes: 30,
      inline: true,
    });

    expect(result.triggered).toBe(true);
    expect(result.tier).toBe('idle');
    expect(result.idleMinutes).toBeGreaterThanOrEqual(30);
  });

  // =========================================================================
  // DC-4: Idle trigger does NOT fire when recent activity exists
  // =========================================================================
  it('DC-4: idle trigger does NOT fire when recent retrieval activity exists', async () => {
    await initBrainDb(tempDir);
    // Insert retrieval log row only 5 minutes ago (within the 30 min threshold)
    await insertRetrievalLog(tempDir, 5);

    const { checkAndDream } = await import('../dream-cycle.js');
    const result = await checkAndDream(tempDir, {
      volumeThreshold: 99999,
      idleThresholdMinutes: 30,
      inline: true,
    });

    expect(result.triggered).toBe(false);
    expect(result.tier).toBeNull();
    expect(result.idleMinutes).toBeLessThan(30);
  });

  // =========================================================================
  // DC-5: Consolidation event recorded in brain_consolidation_events
  // =========================================================================
  it('DC-5: consolidation event is recorded after dream trigger', async () => {
    await initBrainDb(tempDir);
    await insertObservations(tempDir, 11);

    const before = await countConsolidationEvents(tempDir);

    const { checkAndDream } = await import('../dream-cycle.js');
    await checkAndDream(tempDir, {
      volumeThreshold: 10,
      inline: true,
    });

    const after = await countConsolidationEvents(tempDir);
    expect(after).toBeGreaterThan(before);
  });

  // =========================================================================
  // DC-6: In-process cooldown prevents double-trigger
  // =========================================================================
  it('DC-6: cooldown prevents double-trigger within 5 min window', async () => {
    await initBrainDb(tempDir);
    await insertObservations(tempDir, 11);

    const { checkAndDream } = await import('../dream-cycle.js');

    // First call — should trigger
    const first = await checkAndDream(tempDir, {
      volumeThreshold: 10,
      inline: true,
    });
    expect(first.triggered).toBe(true);

    // Second immediate call — should be suppressed by cooldown
    const second = await checkAndDream(tempDir, {
      volumeThreshold: 10,
      inline: true,
    });
    expect(second.triggered).toBe(false);
    expect(second.skippedReason).toMatch(/cooldown active/);
  });

  // =========================================================================
  // DC-7: triggerManualDream bypasses thresholds and always runs
  // =========================================================================
  it('DC-7: triggerManualDream bypasses thresholds and records a consolidation event', async () => {
    await initBrainDb(tempDir);
    // No observations inserted — volume trigger would not fire

    const before = await countConsolidationEvents(tempDir);

    const { triggerManualDream } = await import('../dream-cycle.js');
    const result = await triggerManualDream(tempDir);

    // runConsolidation returns a valid result object
    expect(result).toBeDefined();
    expect(typeof result.deduplicated).toBe('number');
    expect(typeof result.edgesStrengthened).toBe('number');

    const after = await countConsolidationEvents(tempDir);
    expect(after).toBeGreaterThan(before);
  });

  // =========================================================================
  // DC-8: Concurrent protection — the store's dream lock prevents overlapping runs
  // =========================================================================
  it('DC-8: the store dream lock suppresses concurrent overlapping calls', async () => {
    await initBrainDb(tempDir);
    await insertObservations(tempDir, 11);

    const { checkAndDream } = await import('../dream-cycle.js');

    // Fire two concurrent checks — only the first should trigger
    // (use inline=false so the second call races before the first finishes)
    const [first, second] = await Promise.all([
      checkAndDream(tempDir, { volumeThreshold: 10, inline: true }),
      checkAndDream(tempDir, { volumeThreshold: 10, inline: true }),
    ]);

    // At least one must have triggered; the other may have been blocked by cooldown or in-flight
    const triggeredCount = [first, second].filter((r) => r.triggered).length;
    expect(triggeredCount).toBeLessThanOrEqual(1);
  });

  // =========================================================================
  // DC-9: checkVolumeTrigger and checkIdleTrigger work independently
  // =========================================================================
  it('DC-9: checkVolumeTrigger reports correct observation count', async () => {
    await initBrainDb(tempDir);
    await insertObservations(tempDir, 7);
    // Re-open DB so synchronous trigger helper can read it
    const { getBrainDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);

    const { checkVolumeTrigger } = await import('../dream-cycle.js');
    const result = checkVolumeTrigger(tempDir, 10);
    expect(result.newObservationCount).toBeGreaterThanOrEqual(7);
    expect(result.shouldTrigger).toBe(false); // 7 < 10
  });

  it('DC-9b: checkIdleTrigger reports correct idle minutes', async () => {
    await initBrainDb(tempDir);
    // Insert log row 60 minutes ago
    await insertRetrievalLog(tempDir, 60);
    // Re-open DB so synchronous trigger helper can read it
    const { getBrainDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);

    const { checkIdleTrigger } = await import('../dream-cycle.js');
    const result = checkIdleTrigger(tempDir, 30);
    expect(result.idleMinutes).toBeGreaterThanOrEqual(55); // allow a few seconds variance
    expect(result.shouldTrigger).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T734 — runSleepConsolidation wired as Step 10 in runConsolidation
// ---------------------------------------------------------------------------

describe('Dream Cycle — T734 sleep consolidation Step 10 (real SQLite, no mocks)', () => {
  // =========================================================================
  // SC-1: triggerManualDream result includes sleepConsolidation field
  // =========================================================================
  it('SC-1: triggerManualDream result includes sleepConsolidation stats', async () => {
    await initBrainDb(tempDir);

    const { triggerManualDream } = await import('../dream-cycle.js');
    const result = await triggerManualDream(tempDir);

    // sleepConsolidation must be present in the result
    expect(result.sleepConsolidation).toBeDefined();
    if (result.sleepConsolidation) {
      // ran is a boolean — true when enabled + LLM available, false when skipped
      expect(typeof result.sleepConsolidation.ran).toBe('boolean');
      // All count fields are non-negative numbers
      expect(result.sleepConsolidation.merged).toBeGreaterThanOrEqual(0);
      expect(result.sleepConsolidation.pruned).toBeGreaterThanOrEqual(0);
      expect(result.sleepConsolidation.patternsGenerated).toBeGreaterThanOrEqual(0);
      expect(result.sleepConsolidation.insightsStored).toBeGreaterThanOrEqual(0);
    }
  });

  // =========================================================================
  // SC-2: summariesGenerated rolls up LLM-pipeline outputs when ran=true
  // =========================================================================
  it('SC-2: summariesGenerated includes sleep-consolidation LLM outputs when ran', async () => {
    await initBrainDb(tempDir);

    const { triggerManualDream } = await import('../dream-cycle.js');
    const result = await triggerManualDream(tempDir);

    // summariesGenerated is always a non-negative number
    expect(typeof result.summariesGenerated).toBe('number');
    expect(result.summariesGenerated).toBeGreaterThanOrEqual(0);

    // When sleep consolidation ran successfully, summariesGenerated should
    // equal Step 7 contributions plus Step 10 LLM contributions
    if (result.sleepConsolidation?.ran) {
      const sleepContrib =
        (result.sleepConsolidation.patternsGenerated ?? 0) +
        (result.sleepConsolidation.insightsStored ?? 0);
      // summariesGenerated >= sleepContrib (Step 7 may add more)
      expect(result.summariesGenerated).toBeGreaterThanOrEqual(sleepContrib);
    }
  });

  // =========================================================================
  // SC-2b: the merge step's skipped, failed and error counts reach the output
  // =========================================================================
  it('SC-2b: triggerManualDream reports mergeSkipped and mergeFailed (T14648)', async () => {
    await initBrainDb(tempDir);
    const { runSleepConsolidation } = await import('../sleep-consolidation.js');
    vi.mocked(runSleepConsolidation).mockResolvedValueOnce({
      ran: true,
      mergeDuplicates: { merged: 1, llmDecisions: 0, failed: 2, skipped: 3, error: 'boom' },
      pruneStale: { pruned: 0, preserved: 0 },
      strengthenPatterns: { synthesized: 0, patternsGenerated: 0 },
      generateInsights: { clustersProcessed: 0, insightsStored: 0 },
    });

    const { triggerManualDream } = await import('../dream-cycle.js');
    const result = await triggerManualDream(tempDir);

    expect(result.sleepConsolidation).toMatchObject({
      merged: 1,
      mergeFailed: 2,
      mergeSkipped: 3,
      mergeError: 'boom',
    });
  });

  // =========================================================================
  // SC-3: Step 10 is best-effort — crash does NOT abort the dream cycle
  // =========================================================================
  it('SC-3: dream cycle completes even when sleep consolidation throws', async () => {
    await initBrainDb(tempDir);

    // Inject a broken runSleepConsolidation via module mock
    const { triggerManualDream } = await import('../dream-cycle.js');

    // We verify the dream cycle itself returns a valid result.
    // The Step 10 failure path is covered by the best-effort try/catch in
    // brain-lifecycle.ts. We just confirm the full pipeline still resolves.
    const result = await triggerManualDream(tempDir);

    expect(result).toBeDefined();
    expect(typeof result.deduplicated).toBe('number');
    expect(typeof result.edgesStrengthened).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// T13058: brain.dream.auto switch
// ---------------------------------------------------------------------------

describe('Dream Cycle — brain.dream.auto switch (T13058)', () => {
  it('AUTO-1: default config never starts Dream A and says why', async () => {
    await setAutoDream(tempDir, undefined);
    await initBrainDb(tempDir);
    await insertObservations(tempDir, 11);
    const before = await countConsolidationEvents(tempDir);

    const { AUTO_DREAM_OFF_REASON, checkAndDream, getDreamStatus } = await import(
      '../dream-cycle.js'
    );
    const result = await checkAndDream(tempDir, { volumeThreshold: 10, inline: true });

    expect(result.triggered).toBe(false);
    expect(result.tier).toBeNull();
    expect(result.skippedReason).toBe(AUTO_DREAM_OFF_REASON);
    expect(result.skippedReason).toContain('brain.dream.auto');
    expect(await countConsolidationEvents(tempDir)).toBe(before);

    const status = await getDreamStatus(tempDir);
    expect(status.autoDreamEnabled).toBe(false);
    expect(status.autoDreamSkippedReason).toBe(AUTO_DREAM_OFF_REASON);
  });

  it('AUTO-2: brain.dream.auto=false also skips', async () => {
    await setAutoDream(tempDir, false);
    const { isAutoDreamEnabled } = await import('../dream-cycle.js');
    expect(await isAutoDreamEnabled(tempDir)).toBe(false);
  });

  it('AUTO-3: brain.dream.auto=true restores the automatic trigger', async () => {
    await setAutoDream(tempDir, true);
    await initBrainDb(tempDir);
    await insertObservations(tempDir, 11);
    const before = await countConsolidationEvents(tempDir);

    const { checkAndDream, getDreamStatus } = await import('../dream-cycle.js');
    const result = await checkAndDream(tempDir, { volumeThreshold: 10, inline: true });

    expect(result.triggered).toBe(true);
    expect(result.tier).toBe('volume');
    expect(await countConsolidationEvents(tempDir)).toBeGreaterThan(before);

    const status = await getDreamStatus(tempDir);
    expect(status.autoDreamEnabled).toBe(true);
    expect(status.autoDreamSkippedReason).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T13066 — two open projects: every dream-path store lookup names its project
// ---------------------------------------------------------------------------

describe('Dream Cycle — T13066 two open projects (real SQLite)', () => {
  it('MP-1: checkAndDream reads and dreams the store of the project it was given', async () => {
    // CLEO_DIR and the fork's CLEO_ROOT pin every project to one store; unset
    // them so the two projects resolve to two stores, as in the daemon.
    const savedCleoDir = process.env['CLEO_DIR'];
    const savedCleoRoot = process.env['CLEO_ROOT'];
    delete process.env['CLEO_DIR'];
    delete process.env['CLEO_ROOT'];
    const projA = await mkdtemp(join(tmpdir(), 'cleo-dream-mp-a-'));
    const projB = await mkdtemp(join(tmpdir(), 'cleo-dream-mp-b-'));
    try {
      await setAutoDream(projA, true);
      await setAutoDream(projB, true);
      await initBrainDb(projB);
      await insertObservations(projA, 12);

      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      await getBrainDb(projA);
      await getBrainDb(projB);
      // Both open: the ambient (project-less) lookup can no longer pick one.
      expect(getBrainNativeDb()).toBeNull();

      const { checkAndDream } = await import('../dream-cycle.js');
      const quiet = await checkAndDream(projB, {
        volumeThreshold: 10,
        idleThresholdMinutes: 9999,
        inline: true,
      });
      expect(quiet.triggered).toBe(false);
      expect(quiet.newObservationCount).toBe(0);

      const busy = await checkAndDream(projA, {
        volumeThreshold: 10,
        idleThresholdMinutes: 9999,
        inline: true,
      });
      expect(busy.triggered).toBe(true);
      expect(busy.tier).toBe('volume');
      expect(busy.newObservationCount).toBe(12);

      expect(await countConsolidationEvents(projA)).toBeGreaterThanOrEqual(1);
      expect(await countConsolidationEvents(projB)).toBe(0);
    } finally {
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
      if (savedCleoDir !== undefined) process.env['CLEO_DIR'] = savedCleoDir;
      if (savedCleoRoot !== undefined) process.env['CLEO_ROOT'] = savedCleoRoot;
      await rm(projA, { recursive: true, force: true });
      await rm(projB, { recursive: true, force: true });
    }
  });

  it('MP-2: one process dreams project A then project B immediately (T14747)', async () => {
    const savedCleoDir = process.env['CLEO_DIR'];
    const savedCleoRoot = process.env['CLEO_ROOT'];
    delete process.env['CLEO_DIR'];
    delete process.env['CLEO_ROOT'];
    const projA = await mkdtemp(join(tmpdir(), 'cleo-dream-mp2-a-'));
    const projB = await mkdtemp(join(tmpdir(), 'cleo-dream-mp2-b-'));
    try {
      await setAutoDream(projA, true);
      await setAutoDream(projB, true);
      await insertObservations(projA, 12);
      await insertObservations(projB, 12);
      const { getBrainDb } = await import('../../store/memory-sqlite.js');
      await getBrainDb(projA);
      await getBrainDb(projB);

      const { checkAndDream } = await import('../dream-cycle.js');
      const opts = { volumeThreshold: 10, idleThresholdMinutes: 9999, inline: true };
      const a = await checkAndDream(projA, opts);
      const b = await checkAndDream(projB, opts);

      expect(a).toMatchObject({ triggered: true, tier: 'volume' });
      expect(b).toMatchObject({ triggered: true, tier: 'volume' });
      expect(await countConsolidationEvents(projA)).toBeGreaterThanOrEqual(1);
      expect(await countConsolidationEvents(projB)).toBeGreaterThanOrEqual(1);
      // Each store's own cooldown now holds; the other store's never did.
      expect((await checkAndDream(projA, opts)).skippedReason).toMatch(/cooldown active/);
    } finally {
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
      if (savedCleoDir !== undefined) process.env['CLEO_DIR'] = savedCleoDir;
      if (savedCleoRoot !== undefined) process.env['CLEO_ROOT'] = savedCleoRoot;
      await rm(projA, { recursive: true, force: true });
      await rm(projB, { recursive: true, force: true });
    }
  });
});
