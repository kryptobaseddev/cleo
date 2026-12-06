/**
 * Background brain writers open the store of the project they are given
 * (T14748).
 *
 *   PS-1: runDeriverBatch works THIS project's queue while two are open
 *   PS-2: trackMemoryUsage writes THIS project's usage log while two are open
 *   PS-3: a project with no store fails E_BRAIN_STORE_MISSING (deriver, usage
 *         tracking), creates no store, and brain maintenance records it
 *
 * @task T14748
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    const result = await runBrainMaintenance(projA, {
      skipDecay: true,
      skipConsolidation: true,
      skipReconciliation: true,
      skipTierPromotion: true,
      skipEmbeddings: true,
      skipPruneSweep: true,
    });
    expect(result.deriver.error).toContain('E_BRAIN_STORE_MISSING');
    expect(result.deriver.error).toContain(projA);
    expect(existsSync(storePath)).toBe(false);
  });
});
