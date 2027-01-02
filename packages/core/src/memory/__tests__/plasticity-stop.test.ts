/**
 * The plasticity steps stop inside themselves when asked, keep what they wrote and leave no open
 * transaction; a run that may not learn weights writes none (T15928). Real store in a temp dir.
 *
 * @task T15928
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nodesForRetrievals } from './helpers/retrieval-nodes.js';

let tempDir: string;
let db: DatabaseSync;
const rows = (sql: string): number => Number(db.prepare(sql).get()?.n);
const EVENTS = 'SELECT COUNT(*) AS n FROM brain_plasticity_events';
const DECAYED = 'SELECT COUNT(*) AS n FROM brain_page_edges WHERE weight < 0.9';

/** A clock that runs 60 ms further at every look, so a batch of 100 ms is over after two. */
function fastClock(): void {
  let at = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => (at += 60));
}

/** Nothing for the first two questions, then a reason. */
function stopThird(): () => string | null {
  let asked = 0;
  return () => (++asked > 2 ? 'time-budget' : null);
}

describe('plasticity steps under a stop (T15928)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-plasticity-stop-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);
    const handle = getBrainNativeDb(tempDir);
    if (!handle) throw new Error('no brain handle');
    db = handle;
    nodesForRetrievals(db);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  function retrievals(): void {
    const insert = db.prepare(
      `INSERT INTO brain_retrieval_log (query, entry_ids, entry_count, source, session_id, created_at)
       VALUES ('q', ?, 1, 'find', 'ses_stop', datetime('now', '-' || ? || ' seconds'))`,
    );
    for (let i = 0; i < 20; i++) insert.run(JSON.stringify([`observation:O-${i}`]), 100 - i);
  }

  it('STDP keeps the pairs it did and stops', async () => {
    retrievals();
    const { applyStdpPlasticity } = await import('../brain-stdp.js');
    fastClock();
    const stopped = await applyStdpPlasticity(tempDir, { shouldStop: stopThird() });
    expect(stopped.ltpEvents).toBeGreaterThan(0);
    expect(stopped.ltpEvents).toBeLessThan(190);
    expect(rows(EVENTS)).toBe(stopped.ltpEvents);
    expect(db.isTransaction).toBe(false);

    const none = await applyStdpPlasticity(tempDir, { shouldStop: () => 'time-budget' });
    expect(none.pairsExamined).toBe(0);
  });

  it('homeostatic decay keeps the links it did and stops', async () => {
    const insert = db.prepare(
      `INSERT INTO brain_page_edges (from_id, to_id, edge_type, weight, plasticity_class, last_reinforced_at)
       VALUES (?, 'observation:x', 'co_retrieved', 0.9, 'stdp', datetime('now', '-20 days'))`,
    );
    for (let i = 0; i < 20; i++) insert.run(`observation:O-${i}`);
    const { applyHomeostaticDecay } = await import('../brain-stdp.js');
    fastClock();
    const stopped = await applyHomeostaticDecay(tempDir, { shouldStop: stopThird() });
    expect(stopped.edgesDecayed).toBeGreaterThan(0);
    expect(stopped.edgesDecayed).toBeLessThan(20);
    expect(rows(DECAYED)).toBe(stopped.edgesDecayed);
    expect(db.isTransaction).toBe(false);
  });

  it('the scan for links to code keeps its links and stops; the next scan finds the rest', async () => {
    const { getNexusDb, getNexusNativeDb } = await import('../../store/nexus-sqlite.js');
    await getNexusDb(tempDir);
    getNexusNativeDb(tempDir)
      ?.prepare(
        `INSERT INTO nexus_nodes (id, kind, label, name, file_path)
         VALUES ('src/a.ts::openStore', 'function', 'openStore', 'openStore', 'src/a.ts')`,
      )
      .run();
    const insert = db.prepare(
      `INSERT INTO brain_page_nodes (id, node_type, label, quality_score, last_activity_at, created_at, updated_at)
       VALUES (?, 'observation', 'openStore failed', ?, datetime('now'), datetime('now'), datetime('now'))`,
    );
    for (const [id, quality] of [
      ['observation:O-1', 0.9],
      ['observation:O-2', 0.8],
      ['observation:O-3', 0.7],
    ] as const)
      insert.run(id, quality);

    const { autoLinkMemories } = await import('../graph-memory-bridge.js');
    // Asked twice while it sets up, then before each memory.
    let asked = 0;
    const early = await autoLinkMemories(tempDir, () => (++asked > 1 ? 'time-budget' : null));
    expect([early.links, asked]).toEqual([[], 2]);
    asked = 0;
    const stopped = await autoLinkMemories(tempDir, () => (++asked > 3 ? 'time-budget' : null));
    expect(stopped.links.map((l) => l.brainNodeId)).toEqual(['observation:O-1']);
    const rest = await autoLinkMemories(tempDir, () => null);
    expect(rest.links.map((l) => l.brainNodeId)).toEqual(['observation:O-2', 'observation:O-3']);
  });

  it('a run that may not learn weights writes no event, and one on request does', async () => {
    retrievals();
    const { runConsolidation } = await import('../brain-lifecycle.js');
    const options = { callModels: false, includeGlobalSteps: false };
    const quiet = await runConsolidation(tempDir, null, 'maintenance', options);
    expect([quiet.stdpPlasticity?.ltpEvents, quiet.homeostaticDecay]).toEqual([0, undefined]);
    expect(rows(EVENTS)).toBe(0);
    await runConsolidation(tempDir, null, 'manual', { ...options, learnWeights: true });
    expect(rows(EVENTS)).toBeGreaterThan(0);
  });
});
