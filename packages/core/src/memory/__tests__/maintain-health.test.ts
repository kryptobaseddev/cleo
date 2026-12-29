/**
 * Tests for maintain-health.ts — the steward watchdog (T14751).
 *
 * Real SQLite stores in temp project roots; attempt rows are written through
 * the same DurableJobStore `cleo maintain` uses. The clock is moved with the
 * `now` option.
 *
 *   MH-1: never maintained (no attempt row) is overdue, in the briefing and doctor (AC1–AC3)
 *   MH-2: a recent complete attempt is healthy: no briefing line, doctor passes (AC1, AC2)
 *   MH-3: an old complete attempt is overdue with its age and last attempt (AC1)
 *   MH-4: a failed attempt newer than the last success is failing, with its named code (AC1)
 *   MH-5: a visit that failed before writing a row is recorded and shown (no-row failure)
 *   MH-6: a project with no store fails E_BRAIN_STORE_MISSING; the watchdog names it
 *   MH-7: doctor and the watchdog on a project with no cleo.db create no store (read-only)
 *   MH-8: doctor shows the steward unit's own line (T14750); the watchdog line never names the unit
 *
 * @task T14751
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });

const open = vi.hoisted(() => ({ fail: false }));
vi.mock('../../store/sqlite.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/sqlite.js')>();
  return {
    ...actual,
    getDb: vi.fn(async (...args: Parameters<typeof actual.getDb>) => {
      if (open.fail) throw new Error('store locked by a test');
      return actual.getDb(...args);
    }),
  };
});

const HOUR = 60 * 60 * 1000;
const roots: string[] = [];
let savedCleoDir: string | undefined;
let savedCleoRoot: string | undefined;

/** A temp project root with a `.cleo` directory. */
async function makeProject(
  label: string,
): Promise<{ projectId: string; name: string; path: string }> {
  const path = await mkdtemp(join(tmpdir(), `cleo-maintain-health-${label}-`));
  roots.push(path);
  await mkdir(join(path, '.cleo'), { recursive: true });
  await writeFile(join(path, '.cleo', 'config.json'), '{}');
  return { projectId: `project-${label}`, name: label, path };
}

/** Write one closed maintain attempt row, as `cleo maintain` does. */
async function attempt(root: string, outcome: 'complete' | { error: string }): Promise<void> {
  const { getDb } = await import('../../store/sqlite.js');
  const { DurableJobStore } = await import('../../store/background-jobs.js');
  const { MAINTAIN_OPERATION } = await import('../maintain.js');
  const store = new DurableJobStore(await getDb(root), { projectId: 'p', actor: 'test' });
  const id = crypto.randomUUID();
  store.insert(id, MAINTAIN_OPERATION, Date.now());
  if (outcome === 'complete') store.complete(id, {}, Date.now());
  else store.fail(id, outcome.error, Date.now());
  // Distinct start times, so "newest" is well defined.
  await new Promise((resolve) => setTimeout(resolve, 5));
}

async function health(root: string, nowOffsetMs = 0) {
  const { readProjectMaintainHealth } = await import('../maintain-health.js');
  return readProjectMaintainHealth(root, { now: Date.now() + nowOffsetMs });
}

/** Create the project store (empty of attempt rows), as `cleo init` would. */
async function createStore(root: string): Promise<void> {
  const { getDb } = await import('../../store/sqlite.js');
  await getDb(root);
}

beforeEach(() => {
  savedCleoDir = process.env['CLEO_DIR'];
  savedCleoRoot = process.env['CLEO_ROOT'];
  delete process.env['CLEO_DIR'];
  delete process.env['CLEO_ROOT'];
  open.fail = false;
  // The briefing and doctor read global stores too: keep them off the real home.
  const home = join(tmpdir(), `cleo-maintain-health-home-${process.pid}`);
  roots.push(home);
  vi.stubEnv('CLEO_HOME', home);
  // The steward unit record lives in the state dir (XDG_STATE_HOME on Linux).
  vi.stubEnv('XDG_STATE_HOME', join(home, 'xdg-state'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases();
  if (savedCleoDir !== undefined) process.env['CLEO_DIR'] = savedCleoDir;
  if (savedCleoRoot !== undefined) process.env['CLEO_ROOT'] = savedCleoRoot;
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe('steward watchdog (T14751)', () => {
  it('MH-1: a store with no attempt row is overdue (never maintained), noted by doctor only', async () => {
    const { path } = await makeProject('never');
    await createStore(path);
    const { maintainHealthLine } = await import('../maintain-health.js');
    const h = await health(path);

    expect(h).toMatchObject({ state: 'overdue', overdue: true, ageMs: null, lastAttempt: null });
    const line = maintainHealthLine(h);
    expect(line).toContain('W_MAINTENANCE_OVERDUE: BRAIN maintenance has never run');
    expect(line).toContain('no attempt recorded');
    // No line may send an agent to the pass that is not safe yet (T15928).
    expect(line).not.toMatch(/Fix:|cleo maintain/);

    const { computeBriefing } = await import('../../sessions/briefing.js');
    const briefing = await computeBriefing(path, { scope: 'global' });
    // Nothing consolidates on a schedule, so no session is told to (T15928).
    expect(briefing.warnings?.join('\n') ?? '').not.toContain('W_MAINTENANCE');

    const { getSystemHealth } = await import('../../system/health.js');
    const check = (await getSystemHealth(path)).checks.find((c) => c.name === 'brain_maintenance');
    expect(check?.status).toBe('info');
    expect(check?.message).not.toMatch(/Fix:|cleo maintain/);
  });

  it('MH-2: a complete attempt within a day is healthy: no briefing line, doctor passes', async () => {
    const { path } = await makeProject('healthy');
    await attempt(path, 'complete');
    const { maintainHealthLine } = await import('../maintain-health.js');
    const h = await health(path, HOUR);

    expect(h.state).toBe('healthy');
    expect(h.lastAttempt?.status).toBe('complete');
    expect(maintainHealthLine(h)).toBeNull();

    const { computeBriefing } = await import('../../sessions/briefing.js');
    const briefing = await computeBriefing(path, { scope: 'global' });
    expect(briefing.warnings?.join('\n') ?? '').not.toContain('W_MAINTENANCE');

    const { getSystemHealth } = await import('../../system/health.js');
    const check = (await getSystemHealth(path)).checks.find((c) => c.name === 'brain_maintenance');
    expect(check?.status).toBe('pass');
  });

  it('MH-3: a complete attempt older than a day is overdue with its age and last attempt', async () => {
    const { path } = await makeProject('overdue');
    await attempt(path, 'complete');
    const { maintainHealthLine } = await import('../maintain-health.js');
    const h = await health(path, 3 * 24 * HOUR + HOUR);

    expect(h.state).toBe('overdue');
    expect(h.lastFailure).toBeNull();
    const line = maintainHealthLine(h);
    expect(line).toMatch(
      /^W_MAINTENANCE_OVERDUE: BRAIN maintenance overdue: last success 3d 1h ago/,
    );
    expect(line).toContain(`last attempt ${h.lastAttempt?.startedAt} complete`);
  });

  it('MH-4: a failed attempt after the last success is failing, with its named code', async () => {
    const { path } = await makeProject('failed');
    await attempt(path, 'complete');
    await attempt(path, { error: 'E_MAINTAIN_CONSOLIDATION_FAILED: disk I/O error' });
    const { maintainHealthLine } = await import('../maintain-health.js');
    const h = await health(path, HOUR);

    expect(h.state).toBe('failing');
    expect(h.overdue).toBe(false);
    expect(h.lastFailure).toMatchObject({
      code: 'E_MAINTAIN_CONSOLIDATION_FAILED',
      message: 'disk I/O error',
    });
    expect(h.lastFailure?.attemptId).toBe(h.lastAttempt?.id);
    const line = maintainHealthLine(h);
    expect(line).toMatch(/^W_MAINTENANCE_FAILING: BRAIN maintenance failing/);
    expect(line).toContain('E_MAINTAIN_CONSOLIDATION_FAILED: disk I/O error');

    // A later success clears it.
    await attempt(path, 'complete');
    expect((await health(path, HOUR)).state).toBe('healthy');
  });

  it('MH-5: a visit that failed before writing an attempt row is recorded and shown', async () => {
    const target = await makeProject('norow');
    await createStore(target.path);
    open.fail = true;
    const { maintainProject } = await import('../maintain.js');
    const report = await maintainProject(target);
    expect(report).toMatchObject({ status: 'failed', code: 'E_MAINTAIN_STORE_FAILED' });
    expect(report.attemptId).toBeUndefined();
    open.fail = false;

    const { maintainHealthLine } = await import('../maintain-health.js');
    const h = await health(target.path);
    expect(h.state).toBe('failing');
    expect(h.lastAttempt).toBeNull();
    expect(h.lastFailure).toMatchObject({
      code: 'E_MAINTAIN_STORE_FAILED',
      message: 'store locked by a test',
    });
    expect(h.lastFailure?.attemptId).toBeUndefined();
    expect(maintainHealthLine(h)).toContain('E_MAINTAIN_STORE_FAILED: store locked by a test');
  });

  it('MH-6: a project with no store fails E_BRAIN_STORE_MISSING and the watchdog names it', async () => {
    const target = await makeProject('storeless');
    const { maintainProject } = await import('../maintain.js');
    const report = await maintainProject(target);
    expect(report).toMatchObject({ status: 'failed', code: 'E_BRAIN_STORE_MISSING' });
    expect(report.attemptId).toBeUndefined();

    const { maintainHealthLine } = await import('../maintain-health.js');
    const h = await health(target.path);
    expect(h.state).toBe('no-store');
    expect(h.lastFailure?.code).toBe('E_BRAIN_STORE_MISSING');
    const line = maintainHealthLine(h);
    expect(line).toMatch(
      /^W_MAINTENANCE_NO_STORE: BRAIN maintenance cannot run: no project store at /,
    );
    expect(line).toContain('last failure');
    expect(line).toContain('E_BRAIN_STORE_MISSING');
    expect(existsSync(join(target.path, '.cleo', 'cleo.db'))).toBe(false);
  });

  it('MH-7: doctor and the watchdog on a project with no cleo.db create no store', async () => {
    const { path } = await makeProject('readonly');
    const before = (await readdir(join(path, '.cleo'))).sort();

    const h = await health(path);
    expect(h.state).toBe('no-store');

    const { getSystemHealth } = await import('../../system/health.js');
    const check = (await getSystemHealth(path)).checks.find((c) => c.name === 'brain_maintenance');
    expect(check?.status).toBe('info');
    expect(check?.message).toContain('W_MAINTENANCE_NO_STORE');

    expect((await readdir(join(path, '.cleo'))).sort()).toEqual(before);
  });

  it("MH-8: doctor shows the steward unit's own line; the watchdog line never names the unit", async () => {
    const { path } = await makeProject('unit');
    await attempt(path, 'complete');
    const { getCleoStateDir } = await import('@cleocode/paths');
    const stateDir = join(getCleoStateDir(), 'steward');
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, 'unit.json'),
      JSON.stringify({
        status: 'failed',
        platform: process.platform,
        files: [],
        nodePath: process.execPath,
        cliPath: '/x/cleo.js',
        reason: 'launchctl bootstrap refused',
        recordedAt: new Date().toISOString(),
      }),
    );

    const { getSystemHealth } = await import('../../system/health.js');
    const check = (await getSystemHealth(path)).checks.find((c) => c.name === 'brain_maintenance');
    expect(check?.status).toBe('warn');
    expect(check?.message).toContain('BRAIN maintenance ran');
    expect(check?.message).toContain('W_STEWARD_UNIT: no scheduled `cleo maintain`');

    await writeFile(
      join(stateDir, 'last-run.json'),
      JSON.stringify({ startedAt: new Date().toISOString(), ok: true, failed: 2 }),
    );
    const partly = (await getSystemHealth(path)).checks.find((c) => c.name === 'brain_maintenance');
    expect(partly?.message).toContain('could not read 2 project(s)');

    const { maintainHealthLine } = await import('../maintain-health.js');
    const overdue = maintainHealthLine(await health(path, 3 * 24 * HOUR));
    expect(overdue).not.toMatch(/unit|scheduler/i);
  });

  it('MH-9: latest attempt lookups use bounded composite indexes without full scan or temp sort (T15809)', async () => {
    const { path } = await makeProject('indexed');
    await createStore(path);
    const { getNativeTasksDb } = await import('../../store/sqlite.js');
    const { MAINTAIN_OPERATION } = await import('../maintain.js');
    const db = getNativeTasksDb(path);
    expect(db).toBeDefined();
    if (!db) return;

    const explain = (sql: string, params: string[]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
        .map((row) => row.detail)
        .join('\n');

    const overallPlan = explain(
      'SELECT id, status, started_at, completed_at, error FROM main.background_jobs WHERE operation = ? ORDER BY started_at DESC LIMIT 1',
      [MAINTAIN_OPERATION],
    );
    expect(overallPlan).toContain('idx_background_jobs_operation_started_at');
    expect(overallPlan).not.toContain('SCAN main.background_jobs');
    expect(overallPlan).not.toContain('TEMP B-TREE FOR ORDER BY');

    for (const status of ['complete', 'failed'] as const) {
      const statusPlan = explain(
        'SELECT id, status, started_at, completed_at, error FROM main.background_jobs WHERE operation = ? AND status = ? ORDER BY started_at DESC LIMIT 1',
        [MAINTAIN_OPERATION, status],
      );
      expect(statusPlan).toContain('idx_background_jobs_operation_status_started_at');
      expect(statusPlan).not.toContain('SCAN main.background_jobs');
      expect(statusPlan).not.toContain('TEMP B-TREE FOR ORDER BY');
    }
  });

  it('MH-10: preserves overall, completed, failed, running and no-table behavior (T15809)', async () => {
    const { path } = await makeProject('mixed');
    await attempt(path, 'complete');
    await attempt(path, { error: 'E_MAINTAIN_CONSOLIDATION_FAILED: disk full' });
    // A newer running attempt must not hide the failed outcome or earlier success.
    const { getDb } = await import('../../store/sqlite.js');
    const { DurableJobStore } = await import('../../store/background-jobs.js');
    const { MAINTAIN_OPERATION } = await import('../maintain.js');
    const store = new DurableJobStore(await getDb(path), { projectId: 'p', actor: 'test' });
    const runningId = crypto.randomUUID();
    store.insert(runningId, MAINTAIN_OPERATION, Date.now());

    const h = await health(path, HOUR);
    expect(h.state).toBe('failing');
    expect(h.lastAttempt?.id).toBe(runningId);
    expect(h.lastAttempt?.status).toBe('running');
    expect(h.lastSuccessAt).not.toBeNull();
    expect(h.lastFailure).toMatchObject({
      code: 'E_MAINTAIN_CONSOLIDATION_FAILED',
      message: 'disk full',
    });

    // A store without background_jobs still reports overdue (never maintained).
    const { DatabaseSync } = await import('node:sqlite');
    const { readMaintainHealth } = await import('../maintain-health.js');
    const emptyDb = new DatabaseSync(':memory:');
    try {
      const noTable = readMaintainHealth(emptyDb, join(path, '.cleo'));
      expect(noTable).toMatchObject({
        state: 'overdue',
        overdue: true,
        ageMs: null,
        lastAttempt: null,
        lastFailure: null,
      });
    } finally {
      emptyDb.close();
    }
  });
});
