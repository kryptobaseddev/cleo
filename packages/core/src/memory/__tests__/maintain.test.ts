/**
 * Tests for maintain.ts — the steward maintenance pass (T14749).
 *
 * Real SQLite stores in temp project roots. The consolidation is the real
 * `runConsolidation` (AC1, AC5) or a timed stand-in (AC2–AC4).
 *
 *   MT-1: a pass writes its attempt row before any change and closes it complete (AC1)
 *   MT-2: two concurrent runs on one store — one proceeds, one skips E_MAINTAIN_LOCKED (AC2)
 *   MT-3: a killed run's lock and attempt are stale by TTL; the next run fails it and proceeds (AC3)
 *   MT-4: the pass stops at its time or batch budget and records how far it got (AC4)
 *   MT-4b: the time budget stops a store between consolidation steps (AC4)
 *   MT-5: a real pass deletes nothing from a portable brain table, never compacts or purges (AC5)
 *   MT-6: two stores in one pass decay the global NEXUS weights once
 *   MT-7: a dream lock held by another process makes maintain and every dream entry skip (T14747)
 *   MT-8: a lease that lapsed after the work committed is reclaimed, not reported failed
 *   MT-9: a registered project with no store fails E_BRAIN_STORE_MISSING, gets no
 *         store, and the pass moves on to the next project (T14748)
 *
 * @task T14749
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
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

type StandInOptions = {
  shouldStop?: () => string | null;
  callModels?: boolean;
  learnWeights?: boolean;
  maxEnded?: number;
};
type StandInResult = { stoppedBefore?: { step: string; reason: string } };
const lifecycle = vi.hoisted(() => ({
  standIn: null as
    | null
    | ((root: string, options: StandInOptions) => Promise<StandInResult | unknown>),
}));
vi.mock('../brain-lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../brain-lifecycle.js')>();
  return {
    ...actual,
    runConsolidation: vi.fn(async (...args: Parameters<typeof actual.runConsolidation>) => {
      if (lifecycle.standIn) {
        const out = await lifecycle.standIn(args[0], args[3] ?? {});
        return { deduplicated: 0, ...(typeof out === 'object' && out !== null ? out : {}) };
      }
      return actual.runConsolidation(...args);
    }),
  };
});

const plasticity = vi.hoisted(() => ({ decay: vi.fn() }));
vi.mock('../nexus-plasticity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nexus-plasticity.js')>();
  plasticity.decay.mockImplementation(actual.applyPlasticityDecay);
  return { ...actual, applyPlasticityDecay: plasticity.decay };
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

/**
 * A temp project root with a `.cleo` directory and, unless `noStore` is
 * set, a store (an empty file is an empty SQLite store): maintain refuses a
 * project without one (T14748).
 */
async function makeProject(label: string, options?: { noStore?: boolean }) {
  const path = await mkdtemp(join(tmpdir(), `cleo-maintain-${label}-`));
  roots.push(path);
  await mkdir(join(path, '.cleo'), { recursive: true });
  await writeFile(join(path, '.cleo', 'config.json'), '{}');
  if (options?.noStore !== true) await writeFile(join(path, '.cleo', 'cleo.db'), '');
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
  plasticity.decay.mockClear();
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
    const { maintainProject, MAINTAIN_OPERATION } = await import('../maintain.js');
    const { DREAM_LOCK_TTL_MS } = await import('../dream-lock.js');
    // The killed run: its attempt row still running with a lapsed lease, and
    // its lock directory no longer refreshed for longer than the TTL.
    const killed = new DurableJobStore(await getDb(target.path), {
      projectId: target.projectId,
      actor: 'cleo maintain pid 999999',
      leaseMs: 1,
    });
    killed.insert('killed-attempt', MAINTAIN_OPERATION, Date.now());
    const lockDir = join(target.path, '.cleo', 'dream.lock');
    await mkdir(lockDir);
    const past = new Date(Date.now() - 2 * DREAM_LOCK_TTL_MS);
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
    // The attempt row records how far the pass got.
    const [row] = await attempts(timed.projects[0] ?? targets[0]);
    expect((row?.result as { pass?: unknown })?.pass).toEqual({
      passId: timed.passId,
      stoppedBy: 'time-budget',
      storesDone: [timed.projects[0]?.path],
      storesRemaining: timed.remaining,
    });

    // The next pass starts with the stores the first never reached.
    const batched = await runMaintain({ targets, budget: { maxProjects: 2 } });
    expect(batched.stoppedBy).toBe('batch-budget');
    expect(batched.projects.map((p) => p.path)).toEqual(timed.remaining);
    expect(batched.remaining).toEqual([timed.projects[0]?.path]);
  });

  it('MT-4b: the time budget stops a store between its consolidation steps', async () => {
    const target = await makeProject('long');
    await attempts(target); // open the store first, so the budget measures the steps only
    const started: string[] = [];
    lifecycle.standIn = async (_root, options) => {
      for (const step of ['1', '2', '3', '4']) {
        const reason = options.shouldStop?.() ?? null;
        if (reason !== null) return { stoppedBefore: { step, reason } };
        started.push(step);
        await sleep(300);
      }
    };
    const { runMaintain } = await import('../maintain.js');
    const result = await runMaintain({ targets: [target], budget: { maxDurationMs: 450 } });

    expect(started).toEqual(['1', '2']);
    expect(result.stoppedBy).toBe('time-budget');
    expect(result.projects[0]?.stoppedBefore).toEqual({ step: '3', reason: 'time-budget' });
    expect(result.remaining).toEqual([target.path]);
    const [row] = await attempts(target);
    expect(row?.status).toBe('complete');
    expect((row?.result as { pass?: unknown })?.pass).toMatchObject({
      stoppedBy: 'time-budget',
      storesDone: [],
      storesRemaining: [target.path],
    });
  });

  it('MT-4c: a store that never finishes does not keep the others from their turn (T15928)', async () => {
    const [endless, second, third] = await Promise.all(['endless', 'x2', 'x3'].map(makeProject));
    if (!endless || !second || !third) throw new Error('no projects');
    const { runMaintain } = await import('../maintain.js');
    const visited: string[] = [];
    lifecycle.standIn = async (root) => {
      visited.push(root);
      // The marker of each visit gets a time of its own.
      await sleep(20);
      return root === endless.path ? { stoppedBefore: { step: '2', reason: 'time-budget' } } : {};
    };
    const targets = [endless, second, third];
    for (let pass = 0; pass < 4; pass++) await runMaintain({ targets, budget: { maxProjects: 1 } });
    expect(visited).toEqual([endless.path, second.path, third.path, endless.path]);
  });

  it('MT-4d: a store that waits for a migration takes its turn and no more (T15928)', async () => {
    const [waiting, second, third] = await Promise.all(['mig', 'y2', 'y3'].map(makeProject));
    if (!waiting || !second || !third) throw new Error('no projects');
    const { runMaintain, MAINTAIN_SKIP_MIGRATION } = await import('../maintain.js');
    // Its newest brain migration is taken off the record, as in a store of an older CLEO.
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(waiting.path);
    const journal = getBrainNativeDb(waiting.path)
      ?.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%drizzle%'")
      .all()
      .map((row) => String(row.name));
    for (const name of journal ?? [])
      getBrainNativeDb(waiting.path)
        ?.prepare(`DELETE FROM "${name}" WHERE id = (SELECT max(id) FROM "${name}")`)
        .run();
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();

    lifecycle.standIn = () => sleep(20);
    const visited: unknown[] = [];
    for (let pass = 0; pass < 4; pass++) {
      const result = await runMaintain({
        targets: [waiting, second, third],
        budget: { maxProjects: 1 },
      });
      for (const p of result.projects) visited.push([p.name, p.code]);
      await sleep(20);
    }
    expect(visited).toEqual([
      ['mig', MAINTAIN_SKIP_MIGRATION],
      ['y2', undefined],
      ['y3', undefined],
      ['mig', MAINTAIN_SKIP_MIGRATION],
    ]);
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

  it('MT-6: two stores in one pass decay the global NEXUS weights once', async () => {
    const targets = await Promise.all(['g1', 'g2'].map(makeProject));
    const { runMaintain } = await import('../maintain.js');
    const result = await runMaintain({ targets });

    expect(result.projects.map((p) => p.status)).toEqual(['succeeded', 'succeeded']);
    expect(plasticity.decay).toHaveBeenCalledTimes(1);

    // A lone runConsolidation still runs its global step (default).
    const { runConsolidation } = await import('../brain-lifecycle.js');
    await runConsolidation(targets[0]?.path ?? '', null, 'manual');
    expect(plasticity.decay).toHaveBeenCalledTimes(2);
  });

  it('MT-7: a dream lock held by another process makes maintain and every dream entry skip', async () => {
    const target = await makeProject('xproc');
    await writeFile(
      join(target.path, '.cleo', 'config.json'),
      JSON.stringify({ brain: { dream: { auto: true } } }),
    );
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(target.path);
    for (let i = 0; i < 12; i++) {
      getBrainNativeDb(target.path)
        ?.prepare(
          `INSERT INTO brain_observations (id, type, title, narrative, source_type, created_at)
           VALUES (?, 'change', 'o', 'n', 'test', datetime('now', '-60 seconds'))`,
        )
        .run(`obs-mt7-${i}`);
    }
    const { DREAM_LOCK_TTL_MS, DREAM_LOCK_REFRESH_MS } = await import('../dream-lock.js');
    const lockfilePath = createRequire(import.meta.url).resolve('proper-lockfile');
    const holder: ChildProcess = spawn(
      process.execPath,
      [
        '-e',
        `require(${JSON.stringify(lockfilePath)})
          .lock(${JSON.stringify(join(target.path, '.cleo', 'dream'))},
            { stale: ${DREAM_LOCK_TTL_MS}, update: ${DREAM_LOCK_REFRESH_MS}, realpath: false, retries: 0 })
          .then(() => process.stdout.write('held\\n'));
        setInterval(() => {}, 1000);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('held')) resolve();
        });
        holder.on('exit', (code) => reject(new Error(`lock holder exited ${code}`)));
      });

      const { maintainProject, MAINTAIN_SKIP_LOCKED } = await import('../maintain.js');
      expect(await maintainProject(target)).toMatchObject({
        status: 'skipped',
        code: MAINTAIN_SKIP_LOCKED,
      });
      const { checkAndDream, triggerManualDream, getDreamStatus } = await import(
        '../dream-cycle.js'
      );
      const check = await checkAndDream(target.path, { inline: true });
      expect(check.triggered).toBe(false);
      expect(check.skippedReason).toMatch(/E_DREAM_LOCKED/);
      await expect(triggerManualDream(target.path)).rejects.toThrow(/E_DREAM_LOCKED/);
      expect((await getDreamStatus(target.path)).dreamInFlight).toBe(true);
      expect(await attempts(target)).toEqual([]);
    } finally {
      holder.kill('SIGKILL');
    }
  });

  it('MT-8: a lease that lapsed after the work committed is reclaimed, not reported failed', async () => {
    const target = await makeProject('lapse');
    lifecycle.standIn = async () => {
      // The heartbeat missed: the row's lease is already past when the work ends.
      const { getNativeDb } = await import('../../store/sqlite.js');
      getNativeDb(target.path)
        ?.prepare(
          `UPDATE background_jobs SET lease_expires_at = ? WHERE operation = 'brain.maintain'`,
        )
        .run(Date.now() - 1000);
    };
    const { maintainProject } = await import('../maintain.js');
    const report = await maintainProject(target);

    expect(report).toMatchObject({ status: 'succeeded' });
    expect(report.message).toBeUndefined();
    expect((await attempts(target)).map((j) => j.status)).toEqual(['complete']);
  });

  it('MT-9: a project with no store fails by name, gets none, and the pass moves on', async () => {
    const missing = await makeProject('nostore', { noStore: true });
    const healthy = await makeProject('healthy');
    lifecycle.standIn = () => Promise.resolve();
    const { runMaintain } = await import('../maintain.js');

    const result = await runMaintain({ targets: [missing, healthy] });

    const byPath = new Map(result.projects.map((p) => [p.path, p]));
    expect(byPath.get(missing.path)).toMatchObject({
      status: 'failed',
      code: 'E_BRAIN_STORE_MISSING',
      message: expect.stringContaining(missing.path),
    });
    expect(byPath.get(healthy.path)).toMatchObject({ status: 'succeeded' });
    expect(result.summary).toMatchObject({ total: 2, succeeded: 1, failed: 1 });
    expect(existsSync(join(missing.path, '.cleo', 'cleo.db'))).toBe(false);
  });

  it('MT-10: a pass started outside every project still visits the registered ones (T15926)', async () => {
    const target = await makeProject('from-root');
    const { nexusRegister } = await import('../../nexus/registry.js');
    await nexusRegister(target.path);
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
    // launchd and systemd start the unit in `/`.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/');
    try {
      const { runMaintain } = await import('../maintain.js');
      const result = await runMaintain();
      const visited = result.projects.find((p) => p.path.endsWith(target.path));
      expect(visited?.status).toBe('succeeded');
    } finally {
      cwd.mockRestore();
    }
  });

  it('MT-11: a pass calls no model, learns no link weights and has one limit for what it ends (T15926, T15928, T16866)', async () => {
    const target = await makeProject('no-model');
    const seen: unknown[] = [];
    lifecycle.standIn = async (_root, options) => {
      seen.push(options.callModels, options.learnWeights, options.maxEnded);
    };
    const { runMaintain } = await import('../maintain.js');
    await runMaintain({ targets: [target] });
    expect(seen).toEqual([false, false, 50]);
  });

  it('MT-13: a check-only pass reads every store and writes nothing (T15926)', async () => {
    const good = await makeProject('check-good');
    const damaged = await makeProject('check-damaged');
    const missing = await makeProject('check-missing', { noStore: true });
    const { closeAllDatabases, getDb } = await import('../../store/sqlite.js');
    await getDb(good.path);
    await closeAllDatabases();
    await writeFile(join(damaged.path, '.cleo', 'cleo.db'), 'not a database '.repeat(500));
    const listing = async () =>
      Promise.all(
        [good, damaged, missing].map(async ({ path }) =>
          // SQLite's own sidecars aside: any read of a WAL store makes them.
          (await readdir(join(path, '.cleo'))).filter((name) => !/-(wal|shm)$/.test(name)).sort(),
        ),
      );
    const before = [await listing(), await readFile(join(good.path, '.cleo', 'cleo.db'))];

    lifecycle.standIn = async () => {
      throw new Error('a check-only pass must not consolidate');
    };
    const { runMaintain } = await import('../maintain.js');
    const result = await runMaintain({
      targets: [good, damaged, missing],
      checkOnly: true,
      budget: { maxProjects: 1, maxRssBytes: Number.MAX_SAFE_INTEGER },
    });
    const status = (path: string) => result.projects.find((p) => p.path === path)?.status;
    expect([good, damaged, missing].map(({ path }) => status(path))).toEqual([
      'checked',
      'failed',
      'failed',
    ]);
    expect(result.summary).toMatchObject({ total: 3, checked: 1, failed: 2 });
    expect([await listing(), await readFile(join(good.path, '.cleo', 'cleo.db'))]).toEqual(before);
  });

  it('MT-14: missing projects and a removed worktree cost other projects nothing (T15926)', async () => {
    const { getCleoWorktreesRoots } = await import('@cleocode/paths');
    const removed = {
      projectId: 'removed',
      name: 'removed',
      path: join(getCleoWorktreesRoots()[0] ?? '', 'mt14-no-project', 'T1'),
    };
    const gone = Array.from({ length: 3 }, (_, i) => ({
      projectId: `gone-${i}`,
      name: `gone-${i}`,
      path: join(tmpdir(), `cleo-mt14-gone-${i}`),
    }));
    const live = [await makeProject('live-a'), await makeProject('live-b')];
    lifecycle.standIn = async () => undefined;
    const { runMaintain } = await import('../maintain.js');
    const result = await runMaintain({
      targets: [removed, ...gone, ...live],
      // The test process itself can outgrow the default memory budget.
      budget: { maxProjects: 1, maxRssBytes: Number.MAX_SAFE_INTEGER },
    });
    const status = (path: string) => result.projects.find((p) => p.path === path);
    expect(status(removed.path)).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('E_WT_STORE_ROOT_GONE'),
    });
    // The missing ones used no place in the batch of one; the second live one waits.
    expect(status(live[0]?.path ?? '')?.status).toBe('succeeded');
    expect(result.stoppedBy).toBe('batch-budget');
    expect(result.remaining).toEqual([live[1]?.path]);
  });

  it('MT-12: a store that opening would migrate is skipped untouched (T15926)', async () => {
    const target = await makeProject('behind');
    const { maintainProject, MAINTAIN_SKIP_MIGRATION } = await import('../maintain.js');
    const { closeAllDatabases, getDb } = await import('../../store/sqlite.js');
    const { getBrainDb } = await import('../../store/memory-sqlite.js');
    await getDb(target.path);
    await getBrainDb(target.path);
    await closeAllDatabases();
    // A current store is maintained.
    expect((await maintainProject(target)).status).toBe('succeeded');
    await closeAllDatabases();

    // Forget the newest brain migration, as in a store an older CLI last opened.
    const { readMigrationFilesCached } = await import('../../store/migration-files.js');
    const { resolveBrainMigrationsFolder } = await import('../../store/memory-sqlite.js');
    const newest = readMigrationFilesCached(resolveBrainMigrationsFolder()).at(-1);
    const dbPath = join(target.path, '.cleo', 'cleo.db');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    expect(
      db.prepare('DELETE FROM __drizzle_migrations WHERE hash = ?').run(newest?.hash ?? '').changes,
    ).toBe(1);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    const before = await readFile(dbPath);
    expect(await maintainProject(target)).toMatchObject({
      status: 'skipped',
      code: MAINTAIN_SKIP_MIGRATION,
    });
    expect((await readFile(dbPath)).equals(before)).toBe(true);
  });
});
