/**
 * Tests for maintain.ts — the steward maintenance pass (T14749).
 *
 * Real SQLite stores in temp project roots. The consolidation is the real
 * `runConsolidation` (AC1, AC5) or a timed stand-in (AC2–AC4).
 *
 *   MT-1: a pass writes its attempt row before any change and closes it complete (AC1)
 *   MT-2: two concurrent runs on one store — one proceeds, one skips E_MAINTAIN_LOCKED (AC2)
 *   MT-3: a killed run's lock and attempt are stale by TTL; the next run fails it and proceeds (AC3)
 *   MT-4: the pass stops at its time or batch budget and reports what remains (AC4)
 *   MT-5: a real pass deletes nothing from a portable brain table, never compacts or purges (AC5)
 *
 * @task T14749
 */

import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });

// No real model calls from the consolidation (as in dream-cycle.test.ts, T753).
vi.mock('../sleep-consolidation.js', () => ({
  runSleepConsolidation: vi.fn().mockResolvedValue({
    ran: false,
    mergeDuplicates: { merged: 0, llmDecisions: 0 },
    pruneStale: { pruned: 0, preserved: 0 },
    strengthenPatterns: { synthesized: 0, patternsGenerated: 0 },
    generateInsights: { clustersProcessed: 0, insightsStored: 0 },
  }),
}));

const lifecycle = vi.hoisted(() => ({ standIn: null as null | ((root: string) => Promise<void>) }));
vi.mock('../brain-lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../brain-lifecycle.js')>();
  return {
    ...actual,
    runConsolidation: vi.fn(async (...args: Parameters<typeof actual.runConsolidation>) => {
      if (lifecycle.standIn) {
        await lifecycle.standIn(args[0]);
        return { deduplicated: 0 };
      }
      return actual.runConsolidation(...args);
    }),
  };
});

const destructive = vi.hoisted(() => ({ compact: vi.fn(), purge: vi.fn() }));
vi.mock('../brain-maintenance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../brain-maintenance.js')>()),
  compactInvalidatedMemory: destructive.compact,
}));
vi.mock('../brain-purge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../brain-purge.js')>()),
  purgeBrainNoise: destructive.purge,
}));

const roots: string[] = [];
let savedCleoDir: string | undefined;
let savedCleoRoot: string | undefined;

/** A temp project root with a `.cleo` directory. */
async function makeProject(label: string) {
  const path = await mkdtemp(join(tmpdir(), `cleo-maintain-${label}-`));
  roots.push(path);
  await mkdir(join(path, '.cleo'), { recursive: true });
  await writeFile(join(path, '.cleo', 'config.json'), '{}');
  return { projectId: `project-${label}`, name: label, path };
}

/** The maintain attempt rows of a store. */
async function attempts(target: { projectId: string; path: string }) {
  const { getDb } = await import('../../store/sqlite.js');
  const { DurableJobStore } = await import('../../store/background-jobs.js');
  const { MAINTAIN_OPERATION } = await import('../maintain.js');
  return new DurableJobStore(await getDb(target.path), { projectId: target.projectId })
    .list()
    .filter((job) => job.operation === MAINTAIN_OPERATION);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  // One store per project root, as in the daemon (see dream-cycle MP-1).
  savedCleoDir = process.env['CLEO_DIR'];
  savedCleoRoot = process.env['CLEO_ROOT'];
  delete process.env['CLEO_DIR'];
  delete process.env['CLEO_ROOT'];
  lifecycle.standIn = null;
  destructive.compact.mockClear();
  destructive.purge.mockClear();
});

afterEach(async () => {
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases();
  if (savedCleoDir !== undefined) process.env['CLEO_DIR'] = savedCleoDir;
  if (savedCleoRoot !== undefined) process.env['CLEO_ROOT'] = savedCleoRoot;
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe('cleo maintain core (T14749)', () => {
  it('MT-1: writes a running attempt row before any change and closes it complete', async () => {
    const target = await makeProject('a');
    const seenAtStart: string[] = [];
    lifecycle.standIn = async () => {
      for (const job of await attempts(target)) seenAtStart.push(job.status);
    };
    const { runMaintain } = await import('../maintain.js');
    const result = await runMaintain({ targets: [target] });

    expect(result.stoppedBy).toBe('complete');
    expect(result.projects.map((p) => p.status)).toEqual(['succeeded']);
    expect(seenAtStart).toEqual(['running']);
    const [row] = await attempts(target);
    expect(row?.status).toBe('complete');
    expect(row?.id).toBe(result.projects[0]?.attemptId);
    expect(JSON.parse(row?.checkpointJson ?? '{}')).toMatchObject({
      pid: process.pid,
      phase: 'consolidate',
    });
  });

  it('MT-1b: a consolidation failure closes the attempt failed with a named code', async () => {
    const target = await makeProject('fail');
    lifecycle.standIn = async () => {
      throw new Error('boom');
    };
    const { maintainProject, MAINTAIN_FAIL_CONSOLIDATION } = await import('../maintain.js');
    const report = await maintainProject(target);

    expect(report).toMatchObject({ status: 'failed', code: MAINTAIN_FAIL_CONSOLIDATION });
    const [row] = await attempts(target);
    expect(row?.status).toBe('failed');
    expect(row?.error).toMatch(/^E_MAINTAIN_CONSOLIDATION_FAILED: boom/);
  });

  it('MT-2: of two concurrent runs on one store exactly one proceeds; the other skips', async () => {
    const target = await makeProject('race');
    lifecycle.standIn = () => sleep(200);
    const { maintainProject, MAINTAIN_SKIP_LOCKED } = await import('../maintain.js');
    const reports = await Promise.all([maintainProject(target), maintainProject(target)]);

    expect(reports.map((r) => r.status).sort()).toEqual(['skipped', 'succeeded']);
    expect(reports.find((r) => r.status === 'skipped')?.code).toBe(MAINTAIN_SKIP_LOCKED);
    expect((await attempts(target)).map((j) => j.status)).toEqual(['complete']);
  });

  it('MT-3: a killed run leaves a stale lock and attempt; the next run fails it and proceeds', async () => {
    const target = await makeProject('killed');
    const { getDb } = await import('../../store/sqlite.js');
    const { DurableJobStore } = await import('../../store/background-jobs.js');
    const { maintainProject, MAINTAIN_OPERATION, MAINTAIN_LOCK_TTL_MS } = await import(
      '../maintain.js'
    );
    // The killed run: its attempt row still running with a lapsed lease, and
    // its lock directory no longer refreshed for longer than the TTL.
    const killed = new DurableJobStore(await getDb(target.path), {
      projectId: target.projectId,
      actor: 'cleo maintain pid 999999',
      leaseMs: 1,
    });
    killed.insert('killed-attempt', MAINTAIN_OPERATION, Date.now());
    const lockDir = join(target.path, '.cleo', 'maintain.lock');
    await mkdir(lockDir);
    const past = new Date(Date.now() - 2 * MAINTAIN_LOCK_TTL_MS);
    await utimes(lockDir, past, past);
    await sleep(5);

    lifecycle.standIn = async () => {};
    const report = await maintainProject(target);

    expect(report).toMatchObject({ status: 'succeeded', staleAttemptsFailed: 1 });
    const rows = await attempts(target);
    const stale = rows.find((j) => j.id === 'killed-attempt');
    expect(stale?.status).toBe('failed');
    expect(stale?.error).toMatch(/^E_MAINTAIN_STALE: attempt by cleo maintain pid 999999/);
    expect(rows.find((j) => j.id === report.attemptId)?.status).toBe('complete');
  });

  it('MT-4: the pass stops at its time or batch budget and reports how far it got', async () => {
    const targets = await Promise.all(['t1', 't2', 't3'].map(makeProject));
    lifecycle.standIn = () => sleep(80);
    const { runMaintain } = await import('../maintain.js');

    const timed = await runMaintain({ targets, budget: { maxDurationMs: 40 } });
    expect(timed.stoppedBy).toBe('time-budget');
    expect(timed.projects).toHaveLength(1);
    expect(timed.remaining).toHaveLength(2);
    expect(timed.summary).toMatchObject({ total: 3, succeeded: 1 });

    // The next pass starts with the stores the first never reached.
    const batched = await runMaintain({ targets, budget: { maxProjects: 2 } });
    expect(batched.stoppedBy).toBe('batch-budget');
    expect(batched.projects.map((p) => p.path)).toEqual(timed.remaining);
    expect(batched.remaining).toEqual([timed.projects[0]?.path]);
  });

  it('MT-5: a real pass deletes nothing from a portable brain table and never compacts or purges', async () => {
    const target = await makeProject('real');
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(target.path);
    const brain = getBrainNativeDb(target.path);
    if (!brain) throw new Error('brain store unavailable');
    for (let i = 0; i < 15; i++) {
      // Duplicate low-quality, old observations: candidates for dedup and eviction.
      brain
        .prepare(
          `INSERT INTO brain_observations
             (id, type, title, narrative, source_type, quality_score, memory_tier, created_at)
           VALUES (?, 'change', 'dup obs', 'the same observation text', 'test', 0.1, 'short',
                   datetime('now', '-90 days'))`,
        )
        .run(`obs-mt5-${i}`);
    }
    const { classifyTable, isPortableTableClass } = await import(
      '../../store/table-classification.js'
    );
    const portable = (
      brain
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'brain\\_%' ESCAPE '\\'`,
        )
        .all() as { name: string }[]
    )
      .map((r) => r.name)
      .filter((name) => {
        try {
          return isPortableTableClass(classifyTable('project', name).class);
        } catch {
          return false;
        }
      });
    expect(portable).toContain('brain_observations');
    // Persistent (not TEMP) triggers fire on every connection to the store.
    brain.exec('CREATE TABLE mt5_deleted_rows (tbl TEXT)');
    for (const name of portable) {
      brain.exec(
        `CREATE TRIGGER mt5_del_${name} AFTER DELETE ON ${name}
         BEGIN INSERT INTO mt5_deleted_rows VALUES ('${name}'); END`,
      );
    }

    const { maintainProject } = await import('../maintain.js');
    const report = await maintainProject(target);

    expect(report.status).toBe('succeeded');
    const deleted = getBrainNativeDb(target.path);
    expect(deleted?.prepare('SELECT tbl FROM mt5_deleted_rows').all()).toEqual([]);
    // The detector itself fires: a deliberate delete is recorded.
    deleted?.prepare(`DELETE FROM brain_observations WHERE id = 'obs-mt5-0'`).run();
    expect(deleted?.prepare('SELECT tbl FROM mt5_deleted_rows').all()).toEqual([
      { tbl: 'brain_observations' },
    ]);
    expect(destructive.compact).not.toHaveBeenCalled();
    expect(destructive.purge).not.toHaveBeenCalled();
  });
});
