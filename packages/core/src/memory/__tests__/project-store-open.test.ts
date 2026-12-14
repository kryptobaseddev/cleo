/**
 * Background brain writers open the store of the project they are given
 * (T14748).
 *
 *   PS-1: runDeriverBatch works THIS project's queue while two are open
 *   PS-2: trackMemoryUsage writes THIS project's usage log while two are open
 *   PS-3: a project with no store fails E_BRAIN_STORE_MISSING (deriver, usage
 *         tracking, maintenance) and creates none
 *   PS-4: default maintenance, consolidation and the dream trigger fail before
 *         any step can create the store
 *   PS-5: two consecutive ticks both refuse a missing store and never create it
 *   PS-6: a legacy-only project (tasks.db, no cleo.db) is migrated, not refused
 *   PS-7: legacy files with no copyable rows (empty or 0-byte) are refused, no store created
 *   PS-8: a completion marker beside legacy rows is refused with the reconcile remedy
 *   PS-9: a root that resolves to no CLEO project fails by name, not project resolution's error
 *
 * @task T14748
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  countRowsInFile,
  LEGACY_TASK_IDS,
  seedLegacyTasksStore,
} from '../../store/__tests__/fixtures/legacy-tasks-store.js';

vi.setConfig({ testTimeout: 30_000 });

let projA: string;
let projB: string;
let savedCleoDir: string | undefined;
let savedCleoRoot: string | undefined;

/** Make a project directory: `.cleo/` marks its root, with no store yet. */
async function makeProject(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(dir, '.cleo'), { recursive: true });
  return dir;
}

/** Open both stores and prove the ambient (project-less) lookup is null. */
async function openBoth(): Promise<void> {
  const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
  await getBrainDb(projA);
  await getBrainDb(projB);
  expect(getBrainNativeDb()).toBeNull();
}

beforeEach(async () => {
  // CLEO_DIR and the fork's CLEO_ROOT pin every project to one store; unset
  // them so each project resolves to its own store, as in the daemon.
  savedCleoDir = process.env['CLEO_DIR'];
  savedCleoRoot = process.env['CLEO_ROOT'];
  delete process.env['CLEO_DIR'];
  delete process.env['CLEO_ROOT'];
  projA = await makeProject('cleo-ps-a-');
  projB = await makeProject('cleo-ps-b-');
});

afterEach(async () => {
  const { closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  if (savedCleoDir === undefined) delete process.env['CLEO_DIR'];
  else process.env['CLEO_DIR'] = savedCleoDir;
  if (savedCleoRoot === undefined) delete process.env['CLEO_ROOT'];
  else process.env['CLEO_ROOT'] = savedCleoRoot;
  for (const dir of [projA, projB]) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => {});
  }
});

describe('background brain writers name their project (T14748)', () => {
  it('PS-1: runDeriverBatch claims from the queue of the project it was given', async () => {
    await openBoth();
    const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    const { enqueueDerivation } = await import('../../deriver/enqueue.js');
    enqueueDerivation('observation', 'O-ps1-missing', { db: getBrainNativeDb(projA) });

    const { runDeriverBatch } = await import('../../deriver/consumer.js');
    const onB = await runDeriverBatch(projB);
    expect(onB.attempted).toBe(0);

    const onA = await runDeriverBatch(projA);
    expect(onA.attempted).toBe(1);
    const row = getBrainNativeDb(projA)!
      .prepare(`SELECT retry_count, error_msg FROM deriver_queue WHERE item_id = ?`)
      .get('O-ps1-missing') as { retry_count: number; error_msg: string | null } | undefined;
    // The item has no observation, so the batch fails it back to the queue.
    expect(row?.retry_count).toBe(1);
    expect(row?.error_msg).toBeTruthy();
  });

  it('PS-2: trackMemoryUsage writes the usage log of the project it was given', async () => {
    await openBoth();
    const { trackMemoryUsage } = await import('../quality-feedback.js');
    await trackMemoryUsage(projB, 'O-ps2', true, 'T1', 'success');

    const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    const count = (root: string): number =>
      (
        getBrainNativeDb(root)!
          .prepare(`SELECT COUNT(*) AS n FROM brain_usage_log WHERE entry_id = 'O-ps2'`)
          .get() as { n: number }
      ).n;
    expect(count(projB)).toBe(1);
    expect(count(projA)).toBe(0);
  });

  it('PS-3: a project with no store fails by name and creates none', async () => {
    const storePath = join(projA, '.cleo', 'cleo.db');
    const { runDeriverBatch } = await import('../../deriver/consumer.js');
    const { trackMemoryUsage } = await import('../quality-feedback.js');

    await expect(runDeriverBatch(projA)).rejects.toMatchObject({
      codeName: 'E_BRAIN_STORE_MISSING',
      message: expect.stringContaining(projA),
    });
    await expect(trackMemoryUsage(projA, 'O-ps3', true)).rejects.toMatchObject({
      codeName: 'E_BRAIN_STORE_MISSING',
    });

    const { runBrainMaintenance } = await import('../brain-maintenance.js');
    await expect(
      runBrainMaintenance(projA, {
        skipDecay: true,
        skipConsolidation: true,
        skipReconciliation: true,
        skipTierPromotion: true,
        skipEmbeddings: true,
        skipPruneSweep: true,
      }),
    ).rejects.toMatchObject({ codeName: 'E_BRAIN_STORE_MISSING' });
    expect(existsSync(storePath)).toBe(false);
  });

  it('PS-4: multi-step entries fail before any step can create the store', async () => {
    const storePath = join(projA, '.cleo', 'cleo.db');
    await writeFile(
      join(projA, '.cleo', 'config.json'),
      JSON.stringify({ brain: { dream: { auto: true } } }),
    );

    // Default maintenance: decay runs first and would open (create) the store.
    const { runBrainMaintenance } = await import('../brain-maintenance.js');
    await expect(runBrainMaintenance(projA)).rejects.toMatchObject({
      codeName: 'E_BRAIN_STORE_MISSING',
      message: expect.stringContaining(projA),
    });
    const { runConsolidation } = await import('../brain-lifecycle.js');
    await expect(runConsolidation(projA, null, 'maintenance')).rejects.toMatchObject({
      codeName: 'E_BRAIN_STORE_MISSING',
    });
    const { checkAndDream } = await import('../dream-cycle.js');
    const dream = await checkAndDream(projA, { volumeThreshold: 0, inline: true });
    expect(dream.triggered).toBe(false);
    expect(dream.skippedReason).toContain('E_BRAIN_STORE_MISSING');

    expect(existsSync(storePath)).toBe(false);
  });

  it('PS-5: every tick refuses a missing store, and nothing creates it', async () => {
    const storePath = join(projA, '.cleo', 'cleo.db');
    const { getBrainDb } = await import('../../store/memory-sqlite.js');
    const { safeRunTick } = await import('../../sentient/tick.js');
    let picked = 0;
    const tick = () =>
      safeRunTick({
        projectRoot: projA,
        statePath: join(projA, '.cleo', 'sentient-state.json'),
        // The real picker opens cleo.db, which creates an empty store.
        pickTask: async (root) => {
          picked++;
          await getBrainDb(root);
          return null;
        },
        spawn: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        skipReVerify: true,
        checkAndDream: async () => ({ triggered: false, tier: null, skippedReason: 'test' }),
        runEmbeddingBackfill: false,
        hygieneScan: null,
        stageDriftScan: null,
        dreamCycle: null,
        contextStalenessScan: null,
      });

    for (let i = 0; i < 2; i++) {
      const outcome = await tick();
      expect(outcome.kind).toBe('error');
      expect(outcome.detail).toContain('E_BRAIN_STORE_MISSING');
      expect(outcome.detail).toContain(projA);
    }
    expect(picked).toBe(0);
    expect(existsSync(storePath)).toBe(false);
  });

  it('PS-6: a legacy-only project (tasks.db, no cleo.db) is migrated, not refused', async () => {
    const cleoDir = join(projA, '.cleo');
    seedLegacyTasksStore(cleoDir);
    // Grant the exodus migration its db-heavy slot, independent of host pressure.
    const governorModule = await import('../../resources/governor.js');
    const acquire = vi.spyOn(governorModule.governor, 'acquire').mockResolvedValue({
      deferred: false,
      class: 'db-heavy',
      slot: 0,
      acquiredAtMs: Date.now(),
      release: async () => {},
    });
    try {
      const { assertProjectBrainStore, openProjectBrainNativeDb } = await import(
        '../../store/memory-sqlite.js'
      );
      await expect(assertProjectBrainStore(projA)).resolves.toBeUndefined();
      await expect(openProjectBrainNativeDb(projA)).resolves.toBeTruthy();
    } finally {
      acquire.mockRestore();
    }
    expect(countRowsInFile(join(cleoDir, 'cleo.db'), 'tasks_tasks')).toBe(LEGACY_TASK_IDS.length);
  });

  it('PS-7: legacy files with no copyable rows are refused, and no store is created', async () => {
    // An empty legacy tasks.db (schema, no rows) and a 0-byte one: exodus-on-open
    // would migrate nothing and leave an empty cleo.db, so the probe refuses.
    const emptyDb = new DatabaseSync(join(projA, '.cleo', 'tasks.db'));
    emptyDb.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL)');
    emptyDb.close();
    await writeFile(join(projB, '.cleo', 'tasks.db'), '');

    const { openProjectBrainNativeDb } = await import('../../store/memory-sqlite.js');
    const { maintainProject } = await import('../maintain.js');
    for (const root of [projA, projB]) {
      await expect(openProjectBrainNativeDb(root)).rejects.toMatchObject({
        codeName: 'E_BRAIN_STORE_MISSING',
      });
      const report = await maintainProject({ projectId: root, name: root, path: root });
      expect(report).toMatchObject({ status: 'failed', code: 'E_BRAIN_STORE_MISSING' });
      expect(existsSync(join(root, '.cleo', 'cleo.db'))).toBe(false);
    }
  });

  it('PS-8: a completion marker beside legacy rows is refused with the reconcile remedy', async () => {
    // On open, the marker forbids re-migrating, and the empty store's writes
    // refuse (on-open's `sealed` + stranded abort). The probe refuses the same
    // project and names the remedy on-open names, never a restore or init.
    const cleoDir = join(projA, '.cleo');
    seedLegacyTasksStore(cleoDir);
    const { writeExodusCompleteMarker } = await import('../../store/exodus/archive.js');
    writeExodusCompleteMarker('project', ['tasks'], projA);

    const { openProjectBrainNativeDb } = await import('../../store/memory-sqlite.js');
    const refusal = await openProjectBrainNativeDb(projA).catch((err: unknown) => err);
    expect(refusal).toMatchObject({
      codeName: 'E_BRAIN_STORE_MISSING',
      message: expect.stringContaining('still hold rows'),
      fix: expect.stringContaining('cleo doctor superseded-store --reconcile --dry-run'),
    });
    expect(existsSync(join(cleoDir, 'cleo.db'))).toBe(false);
  });

  it('PS-9: a root that is no CLEO project fails E_BRAIN_STORE_MISSING naming that root', async () => {
    const bare = await mkdtemp(join(tmpdir(), 'cleo-ps-bare-'));
    try {
      const { runBrainMaintenance } = await import('../brain-maintenance.js');
      await expect(runBrainMaintenance(bare)).rejects.toMatchObject({
        codeName: 'E_BRAIN_STORE_MISSING',
        message: expect.stringContaining(bare),
      });
      expect(existsSync(join(bare, '.cleo'))).toBe(false);
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });
});
