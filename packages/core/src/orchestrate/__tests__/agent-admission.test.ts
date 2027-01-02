/**
 * Agent admission tests (T12000, Epic T11992) — Never-OOM wave/spawn gating.
 *
 * Covers:
 *  - {@link computeAgentAdmission}: ungated (off / unbounded) admits everything;
 *    a finite budget splits admitted vs deferred preserving order; budget 0
 *    defers everything; empty input is empty.
 *  - `orchestrateReady` / `orchestrateWaves`: the additive `admission` annotation
 *    under a forced zero-budget governor (everything deferred) and a full-budget
 *    governor (today's `readyTasks`/`total` output is unchanged — AC3).
 *  - `orchestrateSpawnExecute`: a denied `agent-session` grant short-circuits to
 *    a retryable `E_RESOURCE_DEFERRED` BEFORE any worktree/process is provisioned
 *    (AC1 — no partial artifacts).
 *
 * The governor singleton is spied so budgets are deterministic and host-/CI-
 * core-count independent.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as governorModule from '../../resources/governor.js';
import { ResourceMonitor } from '../../resources/monitor.js';
import { spawnRegistry } from '../../spawn/adapter-registry.js';
import { computeAgentAdmission } from '../admission.js';
import { orchestrateReady, orchestrateWaves } from '../query-ops.js';
import { orchestrateSpawn, orchestrateSpawnExecute, SPAWN_BUDGET_MS } from '../spawn-ops.js';

let TEST_ROOT: string;

/** Epic T900 with three ready, no-dependency children (T901/T902/T903). */
async function seedTasks(testRoot: string): Promise<void> {
  const cleoDir = join(testRoot, '.cleo');
  mkdirSync(cleoDir, { recursive: true });
  const { getDb, createTask } = await import('@cleocode/core/internal');
  await getDb(testRoot);

  const tasks = [
    {
      id: 'T900',
      title: 'Admission Test Epic',
      description: 'Parent epic',
      type: 'epic',
      status: 'active',
      priority: 'high',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: null,
    },
    ...['T901', 'T902', 'T903'].map((id, i) => ({
      id,
      title: `Ready task ${id}`,
      description: 'No dependencies, pending',
      type: 'task',
      status: 'pending',
      priority: 'medium',
      parentId: 'T900',
      files: [`packages/core/src/${id.toLowerCase()}-placeholder.ts`],
      createdAt: `2026-01-01T00:0${i}:00Z`,
      updatedAt: null,
    })),
  ];

  for (const task of tasks) {
    await createTask(task as Parameters<typeof createTask>[0], testRoot);
  }
}

beforeEach(async () => {
  // Explicit cwd must resolve this fixture rather than the shared setup project.
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  TEST_ROOT = await mkdtemp(join(tmpdir(), 'cleo-admission-'));
  mkdirSync(join(TEST_ROOT, '.git'), { recursive: true });
  await seedTasks(TEST_ROOT);
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    const { closeAllDatabases } = await import('@cleocode/core/internal');
    await closeAllDatabases();
  } catch {
    // ignore cleanup errors
  }
  await rm(TEST_ROOT, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// computeAgentAdmission — unit
// ---------------------------------------------------------------------------

describe('computeAgentAdmission', () => {
  it('admits everything when the governor is ungated (Infinity budget)', async () => {
    vi.spyOn(governorModule.governor, 'available').mockResolvedValue(Number.POSITIVE_INFINITY);
    const a = await computeAgentAdmission(['T1', 'T2', 'T3']);
    expect(a.admitted).toEqual(['T1', 'T2', 'T3']);
    expect(a.deferred).toEqual([]);
    expect(a.agentBudget).toBe(3);
  });

  it('splits admitted vs deferred at a finite budget, preserving order', async () => {
    vi.spyOn(governorModule.governor, 'available').mockResolvedValue(2);
    const a = await computeAgentAdmission(['T1', 'T2', 'T3', 'T4']);
    expect(a.admitted).toEqual(['T1', 'T2']);
    expect(a.deferred).toEqual(['T3', 'T4']);
    expect(a.agentBudget).toBe(2);
  });

  it('defers everything at budget 0', async () => {
    vi.spyOn(governorModule.governor, 'available').mockResolvedValue(0);
    const a = await computeAgentAdmission(['T1', 'T2']);
    expect(a.admitted).toEqual([]);
    expect(a.deferred).toEqual(['T1', 'T2']);
    expect(a.agentBudget).toBe(0);
  });

  it('is empty for an empty candidate set', async () => {
    vi.spyOn(governorModule.governor, 'available').mockResolvedValue(5);
    const a = await computeAgentAdmission([]);
    expect(a.admitted).toEqual([]);
    expect(a.deferred).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// orchestrateReady / orchestrateWaves — admission annotation
// ---------------------------------------------------------------------------

type ReadyData = {
  readyTasks: Array<{ id: string }>;
  total: number;
  admission: { agentBudget: number; admitted: string[]; deferred: string[] };
};

describe('orchestrateReady — admission annotation', () => {
  it('full-budget governor reproduces today’s ready output unchanged (AC3)', async () => {
    vi.spyOn(governorModule.governor, 'available').mockResolvedValue(Number.POSITIVE_INFINITY);
    const result = await orchestrateReady('T900', TEST_ROOT);
    expect(result.success).toBe(true);
    const data = result.data as ReadyData;

    const ids = data.readyTasks.map((t) => t.id).sort();
    expect(ids).toEqual(['T901', 'T902', 'T903']);
    expect(data.total).toBe(3);
    // Annotation is additive: everything admitted, nothing deferred.
    expect(data.admission.admitted.sort()).toEqual(['T901', 'T902', 'T903']);
    expect(data.admission.deferred).toEqual([]);
  });

  it('zero-budget governor defers every ready task while preserving readyTasks/total', async () => {
    vi.spyOn(governorModule.governor, 'available').mockResolvedValue(0);
    const result = await orchestrateReady('T900', TEST_ROOT);
    expect(result.success).toBe(true);
    const data = result.data as ReadyData;

    // The full ready set is still reported (non-destructive)...
    expect(data.readyTasks).toHaveLength(3);
    expect(data.total).toBe(3);
    // ...but every task is annotated as deferred for the orchestrator to retry.
    expect(data.admission.admitted).toEqual([]);
    expect(data.admission.deferred).toHaveLength(3);
    expect(data.admission.agentBudget).toBe(0);
  });

  it('clamps the admitted set to a finite budget', async () => {
    vi.spyOn(governorModule.governor, 'available').mockResolvedValue(1);
    const result = await orchestrateReady('T900', TEST_ROOT);
    const data = result.data as ReadyData;
    expect(data.admission.admitted).toHaveLength(1);
    expect(data.admission.deferred).toHaveLength(2);
  });
});

describe('orchestrateWaves — admission annotation', () => {
  it('annotates the first actionable wave under a finite budget', async () => {
    vi.spyOn(governorModule.governor, 'available').mockResolvedValue(2);
    const result = await orchestrateWaves('T900', TEST_ROOT);
    expect(result.success).toBe(true);
    const data = result.data as {
      waves: Array<{ taskIds: string[] }>;
      admission: { admitted: string[]; deferred: string[] };
    };
    // Wave 1 holds all three no-dep tasks; admission clamps to 2.
    expect(data.admission.admitted).toHaveLength(2);
    expect(data.admission.deferred).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// orchestrateSpawnExecute — hard admission gate (AC1)
// ---------------------------------------------------------------------------

describe('orchestrateSpawnExecute — agent-session admission gate', () => {
  it('short-circuits to a retryable E_RESOURCE_DEFERRED when no slot is grantable', async () => {
    vi.spyOn(governorModule.governor, 'tryAcquire').mockResolvedValue({
      deferred: true,
      class: 'agent-session',
      retryAfterMs: 2000,
      reason: 'agent-session at capacity under pressure',
    });

    const result = await orchestrateSpawnExecute('T901', undefined, undefined, TEST_ROOT);

    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected deferral');
    expect(result.error.code).toBe('E_RESOURCE_DEFERRED');
    expect(result.error.exitCode).toBe(75);
    const details = result.error.details as { class: string; retryAfterMs: number };
    expect(details.class).toBe('agent-session');
    expect(details.retryAfterMs).toBe(2000);
  });

  it('fails open when the governor cannot write its state: the spawn proceeds ungated (#1777 R8-1)', async () => {
    vi.spyOn(governorModule.governor, 'tryAcquire').mockRejectedValue(
      Object.assign(new Error("EACCES: permission denied, mkdir '…/slot-0.lock.lock'"), {
        code: 'EACCES',
      }),
    );
    const logger = await import('../../logger.js');
    const log = logger.getLogger('engine:orchestrate');
    const warn = vi.spyOn(log, 'warn');
    vi.spyOn(logger, 'getLogger').mockReturnValue(log);
    // Stop right after admission: no adapter, so nothing is ever spawned.
    vi.spyOn(spawnRegistry, 'listSpawnCapable').mockResolvedValue([]);

    const result = await orchestrateSpawnExecute('T901', undefined, undefined, TEST_ROOT);

    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected no adapter');
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('spawning ungated'),
    );
    expect(result.error.code).toBe('E_SPAWN_NO_ADAPTER'); // past the gate, not deferred
  });

  it('any other governor error still propagates', async () => {
    const lane = vi.spyOn(await import('../lane-admission.js'), 'admitSpawnToLane');
    const session = vi.spyOn(await import('../../spawn/agent-identity.js'), 'requireSpawnSession');
    const worktree = vi.spyOn(await import('../../sentient/worktree-dispatch.js'), 'spawnWorktree');
    const start = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const failure = new TypeError('boom');
    vi.spyOn(governorModule.governor, 'tryAcquire').mockRejectedValue(failure);
    await expect(orchestrateSpawnExecute('T901', undefined, undefined, TEST_ROOT)).rejects.toBe(
      failure,
    );
    const timer = start.mock.calls.findIndex(([, ms]) => ms === SPAWN_BUDGET_MS);
    expect(timer).toBeGreaterThanOrEqual(0);
    expect(clear).toHaveBeenCalledWith(start.mock.results[timer]?.value);
    expect(lane).not.toHaveBeenCalled();
    expect(session).not.toHaveBeenCalled();
    expect(worktree).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// T14133 — a packet spawn's lease and in-flight reporting (VidaPeps T2374)
// ---------------------------------------------------------------------------

describe('a spawned task is in flight and its lease holds a slot (T14133)', () => {
  const MB = 1024 ** 2;
  /** A budget of three spawned sessions (T14283: a lease count, set by maxSessions). */
  const OPTS = {
    sample: {
      sampledAtMs: 1,
      pressureAvailable: true,
      memAvailableBytes: 2048 * MB + 3 * 4096 * MB,
      globalPressure: {
        some: { avg10: 0, avg60: 0, avg300: 0, totalUs: 0 },
        full: { avg10: 0, avg60: 0, avg300: 0, totalUs: 0 },
      },
      slicePressure: null,
      walObservations: [],
    },
    cpuCount: 16,
    totalMemBytes: 64 * 1024 ** 3,
    agentMaxSessions: 3,
  } as const;

  beforeEach(async () => {
    // The spawn path reads the budget from the project's config (T14283).
    const configPath = join(TEST_ROOT, '.cleo', 'config.json');
    const existing = existsSync(configPath)
      ? (JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>)
      : {};
    mkdirSync(join(TEST_ROOT, '.cleo'), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ ...existing, resources: { agentSession: { maxSessions: 3 } } }),
    );
    vi.stubEnv('CLEO_HOME', await mkdtemp(join(tmpdir(), 'cleo-admission-home-')));
    vi.stubEnv('CLEO_RESOURCES_MODE', 'local');
    governorModule._resetGovernorStateForTest();
    const real = governorModule.ResourceGovernor.prototype;
    const g = governorModule.governor;
    vi.spyOn(g, 'available').mockImplementation((cls) => real.available.call(g, cls, OPTS));
    vi.spyOn(g, 'tryAcquire').mockImplementation((cls) =>
      real.acquire.call(g, cls, { ...OPTS, blocking: false }),
    );
    // The spawn path samples the host itself: give it the same calm sample.
    vi.spyOn(ResourceMonitor.prototype, 'sample').mockResolvedValue(OPTS.sample);
  });
  afterEach(() => {
    governorModule._resetGovernorStateForTest();
  });

  type Admission = {
    agentBudget: number;
    admitted: string[];
    deferred: string[];
    inFlight: string[];
  };

  it('T2374: admit 3, spawn one, and the spawned task stays in flight, never deferred', async () => {
    const before = (await orchestrateReady('T900', TEST_ROOT)).data as {
      admission: Admission;
    };
    expect(before.admission.agentBudget).toBe(3);
    expect(before.admission.admitted.sort()).toEqual(['T901', 'T902', 'T903']);

    // What a packet spawn of T903 does: lease a slot, then claim for its session.
    const taken = await governorModule.takeAgentSessionLease('T903', TEST_ROOT, 3_600_000, OPTS);
    if (!('lease' in taken) || taken.lease === null) throw new Error('expected a lease');
    const { writeAgentLease } = await import('../../resources/agent-lease.js');
    writeAgentLease({ ...taken.lease, sessionId: 'ses_spawned_t903' });
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    await (await getTaskAccessor(TEST_ROOT)).claimTask('T903', {
      sessionId: 'ses_spawned_t903',
      agentId: null,
      mode: 'acquire',
    });

    const after = (await orchestrateReady('T900', TEST_ROOT)).data as {
      readyTasks: Array<{ id: string }>;
      admission: Admission;
    };
    expect(after.admission.agentBudget).toBe(2);
    expect(after.admission.inFlight).toEqual(['T903']);
    expect(after.admission.admitted.sort()).toEqual(['T901', 'T902']);
    expect(after.admission.deferred).toEqual([]);
    expect(after.readyTasks.map((t) => t.id)).not.toContain('T903');

    // The session ends: its lease frees the slot.
    const { releaseAgentLeasesForSession } = await import('../../resources/agent-lease.js');
    releaseAgentLeasesForSession('ses_spawned_t903');
    expect(
      ((await orchestrateReady('T900', TEST_ROOT)).data as { admission: Admission }).admission
        .agentBudget,
    ).toBe(3);
  });

  it('a spawn in a lane that already runs its cap of sessions is queued, naming the holders (T14805)', async () => {
    const { writeAgentLease } = await import('../../resources/agent-lease.js');
    for (const id of ['a', 'b']) {
      writeAgentLease({
        id,
        taskId: 'TL' + id,
        projectRoot: TEST_ROOT,
        sessionId: 'ses_' + id,
        takenAtMs: Date.now(),
        expiresAtMs: Date.now() + 3_600_000,
      });
    }
    const result = await orchestrateSpawn('T901', undefined, TEST_ROOT, 0, true);
    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected a queued spawn');
    expect(result.error.code).toBe('E_SPAWN_QUEUED');
    expect(result.error.message).toContain('TLa');
    expect(result.error.message).toContain('--override');
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    expect(
      (await (await getTaskAccessor(TEST_ROOT)).loadSingleTask('T901'))?.claim,
    ).toBeUndefined();
  });

  it('with RESOURCES_MODE=off a spawned session still holds its lane slot through a lane lease (T14805)', async () => {
    vi.stubEnv('CLEO_RESOURCES_MODE', 'off');
    governorModule._resetGovernorStateForTest();
    const { liveAgentLeases } = await import('../../resources/agent-lease.js');
    const { laneQueueFile } = await import('../lane-admission.js');
    const spawned = await orchestrateSpawn('T901', undefined, TEST_ROOT, 0, true);
    expect(spawned.success).toBe(true);
    // The governor gave no lease in off mode; the lane wrote its own, tied to the session.
    const leases = liveAgentLeases().filter((l) => l.taskId === 'T901');
    expect(leases).toHaveLength(1);
    expect(leases[0]?.sessionId).toEqual(expect.any(String));
    // Its reservation was handed over to that lease, not left to lapse after 5 minutes.
    const state = JSON.parse(readFileSync(laneQueueFile(TEST_ROOT), 'utf8')) as {
      reservations: unknown[];
    };
    expect(state.reservations).toEqual([]);
  });

  it('a successful spawn reports its lane: holders, queue and limits (T14805 follow-up)', async () => {
    const spawned = await orchestrateSpawn('T901', undefined, TEST_ROOT, 0, true);
    expect(spawned.success).toBe(true);
    if (!spawned.success) throw new Error('expected a spawn');
    const lane = (spawned.data as { lane?: Record<string, unknown> }).lane;
    expect(lane).toMatchObject({
      overridden: false,
      holders: [],
      queue: [],
      maxPerLane: 2,
      loadQueueThreshold: expect.any(Number),
      load1: expect.any(Number),
    });
  });

  it('a lane lock that cannot be had refuses the spawn as retryable, nothing claimed (T14805 follow-up)', async () => {
    const { laneQueueFile } = await import('../lane-admission.js');
    const lock = laneQueueFile(TEST_ROOT) + '.lock';
    mkdirSync(join(lock, '..'), { recursive: true });
    // A live holder: fresh (not stale), so the 5 s wait runs out.
    writeFileSync(lock, '999999:held-by-another-spawn');
    const result = await orchestrateSpawn('T901', undefined, TEST_ROOT, 0, true);
    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected a refusal, not an ungated spawn');
    expect(result.error.code).toBe('E_SPAWN_LANE_UNAVAILABLE');
    expect(result.error.exitCode).toBe(75);
    expect(result.error.details).toMatchObject({
      retryable: true,
      retryAfterMs: 30_000,
      lockFile: lock,
    });
    expect(result.error.fix).toContain('Retry after 30s');
    expect(result.error.fix).toContain('--override');
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    expect(
      (await (await getTaskAccessor(TEST_ROOT)).loadSingleTask('T901'))?.claim,
    ).toBeUndefined();
  }, 20_000);

  it('an override without a reason of 10 characters is refused (T14805)', async () => {
    const result = await orchestrateSpawn(
      'T901',
      undefined,
      TEST_ROOT,
      0,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { reason: 'short' },
    );
    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected a refusal');
    expect(result.error.code).toBe('E_INVALID_INPUT');
  });

  it('a packet spawn with no lease available is refused as retryable before any claim', async () => {
    const { writeAgentLease } = await import('../../resources/agent-lease.js');
    for (const id of ['a', 'b', 'c']) {
      writeAgentLease({
        id,
        taskId: 'TX',
        projectRoot: TEST_ROOT,
        sessionId: `ses_${id}`,
        takenAtMs: Date.now(),
        expiresAtMs: Date.now() + 3_600_000,
      });
    }
    // T14805: the lane cap (2) sits below the governor's slots, so this test bypasses it
    // (audited) to reach the governor's own refusal.
    const result = await orchestrateSpawn(
      'T901',
      undefined,
      TEST_ROOT,
      0,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { reason: 'exercise the governor refusal below the lane cap' },
    );
    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected a deferral');
    expect(result.error.code).toBe('E_RESOURCE_DEFERRED');
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    expect(
      (await (await getTaskAccessor(TEST_ROOT)).loadSingleTask('T901'))?.claim,
    ).toBeUndefined();
  });

  const leaseFor = (taskId: string, sessionId: string | null, id = `lease-${taskId}`) => ({
    id,
    taskId,
    projectRoot: TEST_ROOT,
    sessionId,
    takenAtMs: Date.now(),
    expiresAtMs: Date.now() + 3_600_000,
  });

  const activeSession = (id: string) => {
    const now = new Date().toISOString();
    return {
      id,
      name: 'spawned',
      status: 'active' as const,
      scope: { type: 'global' as const },
      taskWork: { taskId: null, setAt: null },
      startedAt: now,
      lastActivity: now,
    };
  };

  it("`cleo session end` (sessionEnd) releases the ended session's lease", async () => {
    const { writeAgentLease, liveAgentLeases } = await import('../../resources/agent-lease.js');
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    await (await getTaskAccessor(TEST_ROOT)).upsertSingleSession(
      activeSession('ses_20261028000000_e1e1e1'),
    );
    writeAgentLease(leaseFor('T902', 'ses_20261028000000_e1e1e1'));
    const { sessionEnd } = await import('../../session/engine-ops.js');
    const ended = await sessionEnd(TEST_ROOT, 'done', {
      sessionId: 'ses_20261028000000_e1e1e1',
    });
    expect(ended.success).toBe(true);
    // T14151: released after the write commits, before sessionEnd returns.
    expect(liveAgentLeases()).toEqual([]);
  });

  it('a heartbeat on an ended session does not renew its lease', async () => {
    const { writeAgentLease, liveAgentLeases } = await import('../../resources/agent-lease.js');
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    const accessor = await getTaskAccessor(TEST_ROOT);
    const session = activeSession('ses_20261028000000_e2e2e2');
    await accessor.upsertSingleSession(session);
    const { heartbeatProjectSession } = await import('../../task-work/claims.js');
    const soon = Date.now() + 60_000;
    writeAgentLease({ ...leaseFor('T902', session.id), expiresAtMs: soon });
    await heartbeatProjectSession(TEST_ROOT, session.id);
    expect(liveAgentLeases()[0]?.expiresAtMs).toBeGreaterThan(soon); // active: renewed
    await accessor.upsertSingleSession({ ...session, status: 'ended', endedAt: session.startedAt });
    expect(liveAgentLeases()).toEqual([]);
    // A lease written back after the end (a race) is never renewed: it lapses.
    writeAgentLease({ ...leaseFor('T902', session.id), expiresAtMs: soon });
    await heartbeatProjectSession(TEST_ROOT, session.id);
    expect(liveAgentLeases()[0]?.expiresAtMs).toBe(soon);
  });

  it('a failed spawn releases a new lease but keeps a reused one', async () => {
    const { writeAgentLease, liveAgentLeases } = await import('../../resources/agent-lease.js');
    // --resume with no worktree fails after the lease is taken.
    const fresh = await orchestrateSpawn(
      'T901',
      undefined,
      TEST_ROOT,
      0,
      false,
      undefined,
      undefined,
      true,
    );
    expect(fresh.success).toBe(false);
    expect(liveAgentLeases()).toEqual([]);
    writeAgentLease(leaseFor('T902', 'ses_working'));
    const resumed = await orchestrateSpawn(
      'T902',
      undefined,
      TEST_ROOT,
      0,
      false,
      undefined,
      undefined,
      true,
    );
    expect(resumed.success).toBe(false);
    expect(liveAgentLeases()).toEqual([
      expect.objectContaining({ taskId: 'T902', sessionId: 'ses_working' }),
    ]);
  });

  it('an expired claim stops counting in flight, on the epic and the saga path', async () => {
    const { createTask } = await import('@cleocode/core/internal');
    const base = {
      status: 'active',
      priority: 'high',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: null,
    };
    for (const task of [
      { ...base, id: 'T950', title: 'Saga', description: 'A saga', type: 'saga' },
      {
        ...base,
        id: 'T960',
        title: 'Member epic',
        description: 'Saga member',
        type: 'epic',
        parentId: 'T950',
      },
      {
        ...base,
        id: 'T961',
        title: 'Saga child',
        description: 'Ready saga child',
        type: 'task',
        status: 'pending',
        priority: 'medium',
        parentId: 'T960',
        files: ['packages/core/src/t961-placeholder.ts'],
      },
    ]) {
      await createTask(task as Parameters<typeof createTask>[0], TEST_ROOT);
    }
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    const accessor = await getTaskAccessor(TEST_ROOT);
    const inFlight = async (id: string) =>
      ((await orchestrateReady(id, TEST_ROOT)).data as { admission: Admission }).admission.inFlight;
    await accessor.claimTask('T901', { sessionId: 'ses_a', agentId: null, mode: 'acquire' });
    await accessor.claimTask('T961', { sessionId: 'ses_b', agentId: null, mode: 'acquire' });
    expect(await inFlight('T900')).toEqual(['T901']);
    expect(await inFlight('T950')).toEqual(['T961']);
    // The claims lapse: an expired claim is no longer in flight.
    for (const [taskId, sessionId] of [
      ['T901', 'ses_a'],
      ['T961', 'ses_b'],
    ] as const) {
      await accessor.claimTask(taskId, { sessionId, agentId: null, mode: 'renew', leaseMs: -1 });
    }
    expect(await inFlight('T900')).toEqual([]);
    expect(await inFlight('T950')).toEqual([]);
  });

  describe('lease release follows the committed session status (T14151)', () => {
    it('a rolled-back end keeps the lease; a suspended session keeps it too', async () => {
      const { writeAgentLease, liveAgentLeases } = await import('../../resources/agent-lease.js');
      const { getTaskAccessor } = await import('../../store/data-accessor.js');
      const accessor = await getTaskAccessor(TEST_ROOT);
      const session = activeSession('ses_20261029000000_f1f1f1');
      await accessor.upsertSingleSession(session);
      writeAgentLease(leaseFor('T902', session.id));
      await expect(
        accessor.transaction(async () => {
          await accessor.upsertSingleSession({ ...session, status: 'ended' });
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(liveAgentLeases()).toHaveLength(1);
      await accessor.upsertSingleSession({ ...session, status: 'suspended' });
      expect(liveAgentLeases()).toHaveLength(1);
      await accessor.upsertSingleSession({ ...session, status: 'ended' });
      expect(liveAgentLeases()).toEqual([]);
    });

    it('a session ended in a rolled-back savepoint keeps its lease when the outer commits (T14157)', async () => {
      const { writeAgentLease, liveAgentLeases } = await import('../../resources/agent-lease.js');
      const { getTaskAccessor } = await import('../../store/data-accessor.js');
      const accessor = await getTaskAccessor(TEST_ROOT);
      const session = activeSession('ses_20261029000000_s1s1s1');
      await accessor.upsertSingleSession(session);
      writeAgentLease(leaseFor('T902', session.id));
      await accessor.transaction(async () => {
        await accessor
          .transaction(async () => {
            await accessor.upsertSingleSession({ ...session, status: 'ended' });
            throw new Error('inner roll back');
          })
          .catch(() => {
            // The savepoint rolled back; the outer transaction goes on and commits.
          });
      });
      expect(liveAgentLeases()).toHaveLength(1);
    });

    it('a bulk save ending N sessions reads the lease directory once', async () => {
      const leaseModule = await import('../../resources/agent-lease.js');
      const { getTaskAccessor } = await import('../../store/data-accessor.js');
      const accessor = await getTaskAccessor(TEST_ROOT);
      const ids = [
        'ses_20261029000000_b1b1b1',
        'ses_20261029000000_b2b2b2',
        'ses_20261029000000_b3b3b3',
      ];
      for (const [i, id] of ids.entries()) {
        leaseModule.writeAgentLease(leaseFor(`T90${i + 1}`, id, `bulk-${i}`));
      }
      const release = vi.spyOn(leaseModule, 'releaseAgentLeasesForSessions');
      await accessor.saveSessions(
        ids.map((id) => ({ ...activeSession(id), status: 'ended' as const })),
      );
      expect(release).toHaveBeenCalledTimes(1);
      expect([...(release.mock.calls[0]?.[0] ?? [])].sort()).toEqual(ids);
      expect(leaseModule.liveAgentLeases()).toEqual([]);
    });
  });
});
