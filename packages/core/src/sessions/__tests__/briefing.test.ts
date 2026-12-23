/**
 * Tests for session briefing scope filtering.
 *
 * Validates that computeBriefing correctly scope-filters nextTasks, openBugs,
 * blockedTasks, and activeEpics based on the active session scope.
 *
 * @task T4916
 * @epic T4914
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock data-accessor before importing briefing module
vi.mock('../../store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  // canonical replacement (T9054) — briefing.ts calls getTaskAccessor
  getTaskAccessor: vi.fn(),
  createDataAccessor: vi.fn(),
}));

// Mock handoff module — getLastHandoff is called by computeLastSession
vi.mock('../handoff.js', () => ({
  getLastHandoff: vi.fn().mockResolvedValue(null),
}));

// Mock lifecycle pipeline — computePipelineStage dynamically imports this
let mockPipeline: unknown = null;
vi.mock('../../lifecycle/pipeline.js', () => ({
  getPipeline: vi.fn().mockImplementation(() => Promise.resolve(mockPipeline)),
}));

import type { DataAccessor, TaskQueryFilters } from '@cleocode/contracts';
import { getAccessor, getTaskAccessor } from '../../store/data-accessor.js';
import { computeBriefing } from '../briefing.js';
import { subtreeCompletionFromFixture } from './helpers/subtree-completion-fixture.js';
import { queryTasksFromFixture } from './helpers/task-query-fixture.js';

// ---------------------------------------------------------------------------
// Shared test data
// ---------------------------------------------------------------------------

/**
 * Task hierarchy:
 *
 *   T100 (epic, active)
 *     T101 (pending, medium)
 *     T102 (blocked, medium)
 *     T103 (pending, low)      — child of T101
 *
 *   T200 (pending, high)       — outside T100 hierarchy
 *   T300 (active, bug, high)   — outside T100 hierarchy
 *   T400 (epic, active)        — separate epic outside T100
 *     T401 (pending, medium)
 *   T500 (pending, has unresolved dep on T200)
 */
function makeMockTasks() {
  return [
    {
      id: 'T100',
      status: 'active',
      parentId: undefined,
      title: 'Epic A',
      description: 'Epic task A',
      type: 'epic',
      priority: 'high',
    },
    {
      id: 'T101',
      status: 'pending',
      parentId: 'T100',
      title: 'Child 1',
      description: 'Child task 1',
      priority: 'medium',
    },
    {
      id: 'T102',
      status: 'blocked',
      parentId: 'T100',
      title: 'Child 2 (blocked)',
      description: 'Blocked child',
      priority: 'medium',
      blockedBy: 'T999',
    },
    {
      id: 'T103',
      status: 'pending',
      parentId: 'T101',
      title: 'Grandchild',
      description: 'Grandchild task',
      priority: 'low',
    },
    {
      id: 'T200',
      status: 'pending',
      parentId: undefined,
      title: 'Outside epic',
      description: 'Not in scope',
      priority: 'high',
    },
    {
      id: 'T300',
      status: 'active',
      parentId: undefined,
      title: 'Bug outside scope',
      description: 'Bug task',
      type: 'bug',
      labels: ['bug'],
      priority: 'high',
      origin: 'bug-report',
    },
    {
      id: 'T400',
      status: 'active',
      parentId: undefined,
      title: 'Epic B',
      description: 'Another epic',
      type: 'epic',
      priority: 'medium',
    },
    {
      id: 'T401',
      status: 'pending',
      parentId: 'T400',
      title: 'Epic B child',
      description: 'Child of epic B',
      priority: 'medium',
    },
    {
      id: 'T500',
      status: 'pending',
      parentId: undefined,
      title: 'Dependent task',
      description: 'Has unresolved dep',
      priority: 'medium',
      depends: ['T200'],
    },
  ];
}

function setupMockAccessor(tasks: unknown[] = makeMockTasks(), meta: Record<string, unknown> = {}) {
  const focus = { currentTask: null, currentPhase: null };
  const fileMeta = { schemaVersion: '2.10.0', ...meta };
  const metaStore: Record<string, unknown> = {
    focus_state: focus,
    file_meta: fileMeta,
  };
  const mockAccessor = {
    loadSessions: vi.fn().mockResolvedValue([]),
    saveSessions: vi.fn().mockResolvedValue(undefined),
    getActiveSession: vi.fn().mockResolvedValue(null),
    resolveCurrentSession: vi.fn().mockResolvedValue(null),
    upsertSingleSession: vi.fn().mockResolvedValue(undefined),
    removeSingleSession: vi.fn().mockResolvedValue(undefined),
    queryTasks: vi.fn((filters?: TaskQueryFilters) =>
      Promise.resolve(queryTasksFromFixture(tasks, filters)),
    ),
    // T14453: epic completion is one count query on the accessor.
    countSubtreeCompletion: vi.fn(function (
      this: Pick<DataAccessor, 'queryTasks'>,
      ids: readonly string[],
    ) {
      return subtreeCompletionFromFixture(this, ids);
    }),
    loadTasks: vi.fn().mockResolvedValue([]),
    loadSingleTask: vi.fn((id: string) => Promise.resolve(tasks.find((t) => t.id === id) ?? null)),
    getMetaValue: vi
      .fn()
      .mockImplementation((key: string) => Promise.resolve(metaStore[key] ?? null)),
    setMetaValue: vi.fn().mockImplementation((key: string, value: unknown) => {
      metaStore[key] = value;
      return Promise.resolve();
    }),
    loadArchive: vi.fn().mockResolvedValue(null),
    saveArchive: vi.fn().mockResolvedValue(undefined),
    appendLog: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    engine: 'sqlite' as const,
  };

  // Both deprecated shim and canonical replacement (T9054)
  (getAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);
  (getTaskAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);
  (getTaskAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);
  return mockAccessor;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('computeBriefing scope filtering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.runIf(process.platform !== 'win32')(
    'T14956 caches only the bounded project alarm and preserves the idle warning',
    async () => {
      setupMockAccessor();
      const { mkdtemp, readFile, readdir, rm, writeFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      const { tmpdir } = await import('node:os');
      const paths = await import('@cleocode/paths');
      const root = await mkdtemp(join(tmpdir(), 'cleo-wake-'));
      const bin = join(root, 'agentmbx');
      const log = join(root, 'calls');
      const platform = paths.getCleoPlatformPaths();
      const spy = vi
        .spyOn(paths, 'getCleoPlatformPaths')
        .mockReturnValue({ ...platform, cache: root });
      try {
        const row = {
          name: 'idle-agent',
          registered: true,
          state: 'idle',
          projects: ['/fake/project'],
          holder: { cli: 'claude', session_id: 'PRIVATE' },
          unread: 2,
        };
        const roster =
          'idle-agent@mac\tidle\tlead\tclaude\tstamp\tdesc\tidle; 2 woken work message(s) untaken for over 15 min';
        await writeFile(
          bin,
          `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(log)},'x');
if(process.argv[2]==='agents' && process.env.MBX_HOME==='broken') process.exit(1);
console.log(process.argv[2]==='agents'?${JSON.stringify(roster)}:${JSON.stringify(JSON.stringify({ host: 'mac', identities: [row] }))});
`,
          { mode: 0o700 },
        );
        vi.stubEnv('CLEO_AGENTMBX_BIN', bin);
        vi.stubEnv('MBX_HOME', root);
        vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
        const read = () => computeBriefing('/fake/project');
        const calls = async () => (await readFile(log, 'utf8')).length;
        const one = await read();
        expect(one.stuckAgents).toMatchObject([{ name: 'idle-agent', idle: true, failedWakes: 2 }]);
        expect(
          one.warnings?.some((w) => w.includes('idle-agent') && w.includes('W_STUCK_AGENTS')),
        ).toBe(true);
        expect((await read()).stuckAgents).toEqual(one.stuckAgents);
        expect(await calls()).toBe(2);
        const cacheDir = join(root, 'resume');
        const files = await readdir(cacheDir);
        expect(files).toHaveLength(1);
        const path = join(cacheDir, files[0]!);
        const saved = await readFile(path, 'utf8');
        expect(saved).not.toContain('PRIVATE');
        await writeFile(path, JSON.stringify({ ...JSON.parse(saved), at: Date.now() - 11000 }));
        expect((await read()).stuckAgents).toEqual(one.stuckAgents);
        expect(await calls()).toBe(4);
        vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
        expect((await read()).stuckAgents).toBeUndefined();
        expect(await calls()).toBe(4);
        vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
        vi.stubEnv('MBX_HOME', 'broken');
        expect((await read()).stuckAgents).toBeUndefined();
        expect((await read()).stuckAgents).toBeUndefined();
        expect(await calls()).toBe(8);
      } finally {
        vi.unstubAllEnvs();
        spy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('scope-filters nextTasks with epic scope', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {
      scope: 'epic:T100',
    });

    // nextTasks should only include pending tasks under T100
    const nextIds = briefing.nextTasks.map((t) => t.id);

    // T101, T103 are pending and under T100
    expect(nextIds).toContain('T101');
    expect(nextIds).toContain('T103');

    // T200, T401, T500 are outside T100 hierarchy
    expect(nextIds).not.toContain('T200');
    expect(nextIds).not.toContain('T401');
    expect(nextIds).not.toContain('T500');
  });

  it('scope-filters openBugs — bugs outside scope excluded', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {
      scope: 'epic:T100',
    });

    // T300 is a bug but outside T100 hierarchy
    const bugIds = briefing.openBugs.map((b) => b.id);
    expect(bugIds).not.toContain('T300');
  });

  it('scope-filters blockedTasks — blocked tasks outside scope excluded', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {
      scope: 'epic:T100',
    });

    // T102 is blocked and within T100 scope — should appear
    const blockedIds = briefing.blockedTasks.map((b) => b.id);
    expect(blockedIds).toContain('T102');

    // T500 has unresolved deps but is outside T100 — should not appear
    expect(blockedIds).not.toContain('T500');
  });

  it('scope-filters activeEpics — only in-scope epics appear', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {
      scope: 'epic:T100',
    });

    const epicIds = briefing.activeEpics.map((e) => e.id);

    // T100 is the epic itself and is active — may or may not appear depending on
    // whether computeActiveEpics filters by hierarchy. T400 is outside scope.
    expect(epicIds).not.toContain('T400');
  });

  it('global scope includes all tasks', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {
      scope: 'global',
    });

    const nextIds = briefing.nextTasks.map((t) => t.id);
    const bugIds = briefing.openBugs.map((b) => b.id);

    // Global scope should include tasks from everywhere
    expect(nextIds).toContain('T101');
    expect(nextIds).toContain('T200');

    // T300 is a bug — should appear in global scope
    expect(bugIds).toContain('T300');

    // T400 is an active epic — should appear
    const epicIds = briefing.activeEpics.map((e) => e.id);
    expect(epicIds).toContain('T400');
  });

  it('no scope returns all tasks (no filtering)', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {});

    const nextIds = briefing.nextTasks.map((t) => t.id);

    // Without scope, all pending tasks should appear
    expect(nextIds).toContain('T101');
    expect(nextIds).toContain('T200');
  });

  it('returns empty arrays when no tasks exist', async () => {
    setupMockAccessor([]);

    const briefing = await computeBriefing('/fake/project', {
      scope: 'global',
    });

    expect(briefing.nextTasks).toHaveLength(0);
    expect(briefing.openBugs).toHaveLength(0);
    expect(briefing.blockedTasks).toHaveLength(0);
    expect(briefing.activeEpics).toHaveLength(0);
    expect(briefing.currentTask).toBeNull();
  });

  it('respects maxNextTasks limit', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {
      scope: 'global',
      maxNextTasks: 2,
    });

    expect(briefing.nextTasks.length).toBeLessThanOrEqual(2);
  });

  it('currentTask is null when no focus set', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {
      scope: 'global',
    });

    expect(briefing.currentTask).toBeNull();
  });

  it('currentTask is populated when focus is set', async () => {
    const tasks = makeMockTasks();
    const focusState = { currentTask: 'T101', currentPhase: null };
    const fileMetaVal = { schemaVersion: '2.10.0' };
    const inlineMetaStore: Record<string, unknown> = {
      focus_state: focusState,
      file_meta: fileMetaVal,
    };
    const mockAccessor = {
      loadSessions: vi.fn().mockResolvedValue([]),
      saveSessions: vi.fn().mockResolvedValue(undefined),
      getActiveSession: vi.fn().mockResolvedValue(null),
      resolveCurrentSession: vi.fn().mockResolvedValue(null),
      upsertSingleSession: vi.fn().mockResolvedValue(undefined),
      removeSingleSession: vi.fn().mockResolvedValue(undefined),
      queryTasks: vi.fn((filters?: TaskQueryFilters) =>
        Promise.resolve(queryTasksFromFixture(tasks, filters)),
      ),
      // T14453: epic completion is one count query on the accessor.
      countSubtreeCompletion: vi.fn(function (
        this: Pick<DataAccessor, 'queryTasks'>,
        ids: readonly string[],
      ) {
        return subtreeCompletionFromFixture(this, ids);
      }),
      loadSingleTask: vi.fn((id: string) =>
        Promise.resolve(tasks.find((t) => t.id === id) ?? null),
      ),
      getMetaValue: vi
        .fn()
        .mockImplementation((key: string) => Promise.resolve(inlineMetaStore[key] ?? null)),
      setMetaValue: vi.fn().mockImplementation((key: string, value: unknown) => {
        inlineMetaStore[key] = value;
        return Promise.resolve();
      }),
      loadArchive: vi.fn().mockResolvedValue(null),
      saveArchive: vi.fn().mockResolvedValue(undefined),
      appendLog: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      engine: 'sqlite' as const,
    };

    (getAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);
    (getTaskAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);

    const briefing = await computeBriefing('/fake/project', {
      scope: 'global',
    });

    expect(briefing.currentTask).not.toBeNull();
    expect(briefing.currentTask!.id).toBe('T101');
    expect(briefing.currentTask!.title).toBe('Child 1');
  });

  it('pipelineStage is included when active lifecycle pipeline exists', async () => {
    // Mock the lifecycle pipeline BEFORE calling computeBriefing
    mockPipeline = { currentStage: 'implementation', status: 'active', isActive: true };

    // Set up focus state pointing to a task that has a pipeline
    const focus = { currentTask: 'T100', currentPhase: null };
    const metaStore: Record<string, unknown> = { focus_state: focus };
    const tasks = makeMockTasks();
    const mockAccessor = {
      loadSessions: vi.fn().mockResolvedValue([]),
      queryTasks: vi.fn((filters?: TaskQueryFilters) =>
        Promise.resolve(queryTasksFromFixture(tasks, filters)),
      ),
      // T14453: epic completion is one count query on the accessor.
      countSubtreeCompletion: vi.fn(function (
        this: Pick<DataAccessor, 'queryTasks'>,
        ids: readonly string[],
      ) {
        return subtreeCompletionFromFixture(this, ids);
      }),
      loadSingleTask: vi.fn((id: string) =>
        Promise.resolve(tasks.find((t) => t.id === id) ?? null),
      ),
      getMetaValue: vi
        .fn()
        .mockImplementation((key: string) => Promise.resolve(metaStore[key] ?? null)),
      setMetaValue: vi.fn().mockResolvedValue(undefined),
      loadArchive: vi.fn().mockResolvedValue(null),
      saveArchive: vi.fn().mockResolvedValue(undefined),
      appendLog: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      engine: 'sqlite' as const,
    };
    (getAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);
    (getTaskAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);

    const briefing = await computeBriefing('/fake/project', {
      scope: 'global',
    });

    expect(briefing.pipelineStage).toBeDefined();
    expect(briefing.pipelineStage!.currentStage).toBe('implementation');

    // Reset
    mockPipeline = null;
  });

  it('blocked tasks include those with unresolved dependencies', async () => {
    setupMockAccessor();

    const briefing = await computeBriefing('/fake/project', {
      scope: 'global',
    });

    const blockedIds = briefing.blockedTasks.map((b) => b.id);

    // T500 depends on T200 which is pending (not done) — should be blocked
    expect(blockedIds).toContain('T500');

    // T102 has status 'blocked' with blockedBy — should also appear
    expect(blockedIds).toContain('T102');
  });

  it('T1894: activeEpics excludes test-fixture epics by id pattern or title heuristic', async () => {
    // Inject fixture-shaped rows alongside real epics
    const tasks = [
      ...makeMockTasks(),
      // id ^E\d+$ pattern — should be excluded
      {
        id: 'E1',
        status: 'active',
        type: 'epic',
        title: 'Test Epic',
        parentId: undefined,
        priority: 'high',
      },
      // id ^T\d+EP$ pattern — should be excluded
      {
        id: 'T932EP',
        status: 'active',
        type: 'epic',
        title: 'T932 standalone epic with no files',
        parentId: undefined,
        priority: 'medium',
      },
      // title contains 'fixture' — should be excluded
      {
        id: 'T999',
        status: 'active',
        type: 'epic',
        title: 'A fixture epic for testing',
        parentId: undefined,
        priority: 'low',
      },
    ];
    setupMockAccessor(tasks);

    const briefing = await computeBriefing('/fake/project', { scope: 'global' });
    const epicIds = briefing.activeEpics.map((e) => e.id);

    // Test-fixture rows must not appear
    expect(epicIds).not.toContain('E1');
    expect(epicIds).not.toContain('T932EP');
    expect(epicIds).not.toContain('T999');

    // Real epics must still appear
    expect(epicIds).toContain('T100');
    expect(epicIds).toContain('T400');
  });
});

describe('briefing retains canonical execution blockers', () => {
  it.each([
    ['done', false],
    ['archived', false],
    ['cancelled', true],
  ] as const)('uses %s evidence outside the selection', async (status, blocked) => {
    const tasks = makeMockTasks();
    const dependency = tasks.find((task) => task.id === 'T200');
    if (!dependency) throw new Error('Expected fixture prerequisite');
    dependency.status = status;
    dependency.parentId = 'T400';
    const selectedChild = tasks.find((task) => task.id === 'T401');
    if (!selectedChild) throw new Error('Expected selected epic child');
    selectedChild.status = 'done';
    const accessor = setupMockAccessor(tasks.filter((task) => task.id !== 'T200'));
    accessor.loadTasks.mockResolvedValue([dependency]);
    const briefing = await computeBriefing('/fake/project', { scope: 'global' });
    expect(briefing.blockedTasks.some((task) => task.id === 'T500')).toBe(blocked);
    expect(briefing.activeEpics.find((epic) => epic.id === 'T400')?.completionPercent).toBe(100);
  });

  it('does not hide a missing declared prerequisite', async () => {
    setupMockAccessor(makeMockTasks().filter((task) => task.id !== 'T200'));
    const briefing = await computeBriefing('/fake/project', { scope: 'global' });
    expect(briefing.blockedTasks.find((task) => task.id === 'T500')?.blockedBy).toContain('T200');
  });

  it('propagates a failed required dependency read', async () => {
    const accessor = setupMockAccessor(makeMockTasks().filter((task) => task.id !== 'T200'));
    accessor.loadTasks.mockRejectedValue(new Error('required dependency read failed'));
    await expect(computeBriefing('/fake/project', { scope: 'global' })).rejects.toThrow(
      'required dependency read failed',
    );
  });
});
