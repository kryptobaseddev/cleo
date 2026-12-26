/**
 * Memory/Pipeline Engine Compatibility Layer Tests
 *
 * Tests EngineResult wrappers around core/memory and pipeline-manifest functions.
 * Migrated from mcp/engine/__tests__/research-engine.test.ts.
 * Updated for T5241 cutover: manifest ops moved to pipeline-manifest-compat.
 *
 * @epic T4820
 * @task T5241
 */

import type { SearchBrainCompactParams } from '@cleocode/contracts';
import { formatProjectManifest, readDeclaredProjectIdentity } from '@cleocode/paths';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainWarnings } from '../../output.js';
import { runWithConnectionHandle } from '../../sessions/connection-session-handle.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
} from '../../store/dual-scope-db.js';
import { addGlobalObservation, getBrainAccessor } from '../../store/memory-accessor.js';
import { createSession, updateSession } from '../../store/session-store.js';
import { closeAllDatabases } from '../../store/sqlite.js';
import {
  memoryDecisionFind,
  memoryDecisionStore,
  memoryFetch,
  memoryFind,
  memoryObserve,
  memoryShow,
} from '../engine-compat.js';
import { mentalModelQueue } from '../mental-model-queue.js';
import {
  pipelineManifestAppend,
  pipelineManifestArchive,
  pipelineManifestCompact,
  pipelineManifestContradictions,
  pipelineManifestFind,
  pipelineManifestLink,
  pipelineManifestList,
  pipelineManifestPending,
  pipelineManifestRead,
  pipelineManifestStats,
  pipelineManifestSuperseded,
  pipelineManifestValidate,
} from '../pipeline-manifest-sqlite.js';

const SAMPLE_ENTRIES = [
  {
    id: 'T001-research',
    file: 'out/T001.md',
    title: 'First Research',
    date: '2026-01-15',
    status: 'completed',
    agent_type: 'research',
    topics: ['async-ops', 'engine'],
    key_findings: ['finding1', 'finding2', 'finding3'],
    actionable: true,
    linked_tasks: ['T001'],
    needs_followup: [],
  },
  {
    id: 'T002-spec',
    file: 'out/T002.md',
    title: 'Specification Doc',
    date: '2026-02-01',
    status: 'partial',
    agent_type: 'specification',
    topics: ['spec', 'api'],
    key_findings: ['spec1'],
    actionable: false,
    linked_tasks: ['T002'],
    needs_followup: ['T003'],
  },
  {
    id: 'T003-impl',
    file: 'out/T003.md',
    title: 'Implementation',
    date: '2026-02-10',
    status: 'blocked',
    agent_type: 'implementation',
    topics: ['engine', 'native'],
    key_findings: [],
    actionable: true,
    linked_tasks: ['T001', 'T003'],
  },
];

// Read and write the selected project's manifest and bridge fixtures.
beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('Memory Engine Compat', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(tmpdir(), 'cleo-engine-compat-brain-'));
    mkdirSync(join(testRoot, '.cleo'), { recursive: true });
    // validateProjectRoot requires .git/ sibling (legacy-fallback path).
    mkdirSync(join(testRoot, '.git'), { recursive: true });
  });

  afterEach(async () => {
    try {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* ignore */
    }
    if (existsSync(testRoot)) {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  describe('owner memory coverage (T15288)', () => {
    const ownerId = 'O-owner';
    const localId = 'O-local';
    let home: string;
    beforeEach(async () => {
      home = join(testRoot, 'home');
      mkdirSync(home);
      vi.stubEnv('CLEO_HOME', home);
      vi.stubEnv('CLEO_DIR', join(testRoot, '.cleo'));
      vi.stubEnv('CLEO_ROOT', testRoot);
      _resetDualScopeDbCache();
      const lesson = {
        type: 'lesson' as const,
        title: 'Check mailbox binding',
        narrative: 'Confirm the current provider session.',
        sourceType: 'manual' as const,
      };
      await (await getBrainAccessor(testRoot)).addObservation({ ...lesson, id: localId });
      await addGlobalObservation({
        ...lesson,
        id: ownerId,
        contentHash: 'owner-lesson',
        agent: 'fixture',
        sourceConfidence: 'agent',
        verified: false,
        qualityScore: 0.8,
        createdAt: '2026-12-01 00:00:00',
      });
      _resetDualScopeDbCache();
      // A file at the owner home prevents opening that store without changing its contents.
      const blocked = join(testRoot, 'unavailable');
      writeFileSync(blocked, '');
      vi.stubEnv('CLEO_HOME', blocked);
      drainWarnings();
    });
    afterEach(() => {
      _resetDualScopeDbCache();
      drainWarnings();
    });

    it('distinguishes an unresolved owner ID from a project-only miss and recovers on retry', async () => {
      const ids = [localId, ownerId, 'P-missing', 'D999'];
      const partial = await memoryFetch({ ids }, testRoot);
      expect(partial).toMatchObject({
        success: true,
        data: {
          results: [{ id: localId }],
          unavailableScopes: ['global'],
          notFound: ['P-missing'],
          unresolved: expect.arrayContaining([ownerId, 'D999']),
        },
      });
      expect(JSON.stringify(partial)).not.toContain(testRoot);
      expect(drainWarnings()).toContainEqual(
        expect.objectContaining({ code: 'W_GLOBAL_BRAIN_UNAVAILABLE' }),
      );
      vi.stubEnv('CLEO_HOME', home);
      _resetDualScopeDbCache();
      const complete = await memoryFetch({ ids }, testRoot);
      expect(complete).toMatchObject({
        success: true,
        data: {
          results: [{ id: localId }, { id: ownerId, scope: 'global' }],
          notFound: expect.arrayContaining(['D999', 'P-missing']),
        },
      });
      expect(complete).not.toHaveProperty('data.unresolved');
      expect(complete).not.toHaveProperty('data.unavailableScopes');
    });

    it('marks partial coverage even for a project hit and leaves project-only IDs conclusive', async () => {
      expect(await memoryFetch({ ids: [localId] }, testRoot)).toMatchObject({
        data: { results: [{ id: localId }], notFound: [], unavailableScopes: ['global'] },
      });
      const local = await memoryFetch({ ids: ['L-missing'] }, testRoot);
      expect(local).toMatchObject({ data: { results: [], notFound: ['L-missing'] } });
      expect(local).not.toHaveProperty('data.unavailableScopes');
    });

    it.each([
      { query: 'mailbox', compact: true },
      { query: 'mailbox', lessons: true },
      { query: 'mailbox lessons' },
    ])('preserves available hits and discloses the failed scope once for %o', async (args) => {
      const found = await memoryFind(args, testRoot);
      expect(found).toMatchObject({
        success: true,
        data: { results: [{ id: localId }], unavailableScopes: ['global'] },
      });
      expect(JSON.stringify(found)).not.toContain(testRoot);
    });

    it.each([
      true,
      false,
    ])('answers a default partial question from the project and refuses a requested one, lessons=%s (T15659)', async (lessons) => {
      const args = {
        query: 'How do I verify the mailbox binding after rollout?',
        lessons,
        includePartial: true,
      };
      const fix = expect.stringContaining('cleo doctor repair-store --global --dry-run');
      const found = await memoryFind({ ...args, allowIncomplete: true }, testRoot);
      expect(found).toMatchObject({
        success: true,
        data: { results: [{ id: localId, partial: true }], unavailableScopes: ['global'], fix },
      });
      expect(await memoryFind(args, testRoot)).toMatchObject({
        success: false,
        error: { code: 'E_BRAIN_SEARCH', fix },
      });
      vi.stubEnv('CLEO_HOME', home);
      _resetDualScopeDbCache();
      const healthy = await memoryFind({ ...args, allowIncomplete: true }, testRoot);
      expect(healthy).toMatchObject({ success: true });
      expect(healthy).not.toHaveProperty('data.fix');
    });

    it('reports both unavailable stores on lesson search and keeps surviving owner lessons', async () => {
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
      vi.stubEnv('CLEO_DIR', join(testRoot, 'unavailable'));
      const read = () => memoryFind({ query: 'mailbox', lessons: true }, join(testRoot, 'nowhere'));
      expect(await read()).toMatchObject({
        data: { results: [], unavailableScopes: ['project', 'global'] },
      });
      vi.stubEnv('CLEO_HOME', home);
      _resetDualScopeDbCache();
      expect(await read()).toMatchObject({
        data: { results: [{ id: ownerId, scope: 'global' }], unavailableScopes: ['project'] },
      });
    });

    it('keeps a zero-hit search distinct from a conclusive miss', async () => {
      const args = { query: 'absentterm', compact: true };
      expect(await memoryFind(args, testRoot)).toMatchObject({
        data: { results: [], unavailableScopes: ['global'] },
      });
      vi.stubEnv('CLEO_HOME', home);
      _resetDualScopeDbCache();
      const healthy = await memoryFind(args, testRoot);
      expect(healthy).toMatchObject({ data: { results: [], total: 0 } });
      expect(healthy).not.toHaveProperty('data.unavailableScopes');
    });
  });

  describe('memoryShow', () => {
    it('should return error for unknown ID prefix', async () => {
      // T001-research is a manifest ID, not a brain.db ID — memoryShow now only handles brain.db
      const result = await memoryShow('T001-research', testRoot);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_INPUT');
    });

    it('should return error for missing brain.db entry', async () => {
      // D-prefix is valid (decision) but entry won't exist in test brain.db
      const result = await memoryShow('D-missing', testRoot);
      expect(result.success).toBe(false);
      // Will fail with E_NOT_FOUND or E_BRAIN_SHOW depending on brain.db init
    });

    it('should return error for empty ID', async () => {
      const result = await memoryShow('', testRoot);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_INPUT');
    });
  });
});

describe('Pipeline Manifest SQLite (moved from memory domain)', () => {
  let testRoot: string;

  async function seedEntries(): Promise<void> {
    for (const entry of SAMPLE_ENTRIES) {
      await pipelineManifestAppend(entry as any, testRoot);
    }
  }

  beforeEach(() => {
    testRoot = mkdtempSync(join(tmpdir(), 'cleo-engine-compat-manifest-'));
    mkdirSync(join(testRoot, '.cleo'), { recursive: true });
    // validateProjectRoot requires .git/ sibling (legacy-fallback path).
    mkdirSync(join(testRoot, '.git'), { recursive: true });
  });

  afterEach(async () => {
    try {
      const { resetDbState } = await import('../../store/sqlite.js');
      resetDbState();
    } catch {
      /* ignore */
    }
    if (existsSync(testRoot)) {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  describe('pipelineManifestList', () => {
    it('should list all entries', async () => {
      await seedEntries();
      const result = await pipelineManifestList({}, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).total).toBe(3);
    });

    it('should filter by status', async () => {
      await seedEntries();
      const result = await pipelineManifestList({ status: 'completed' }, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).filtered).toBe(1);
    });

    it('should filter by topic', async () => {
      await seedEntries();
      const result = await pipelineManifestList({ topic: 'engine' }, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).filtered).toBe(2);
    });

    it('should filter by type', async () => {
      await seedEntries();
      const result = await pipelineManifestList({ type: 'research' }, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).filtered).toBe(1);
    });

    it('should apply limit', async () => {
      await seedEntries();
      const result = await pipelineManifestList({ limit: 2 }, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).entries.length).toBe(2);
    });
  });

  describe('pipelineManifestFind', () => {
    it('should search by title', async () => {
      await seedEntries();
      const result = await pipelineManifestFind('Research', {}, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).total).toBeGreaterThan(0);
    });

    it('should search by topic', async () => {
      await seedEntries();
      const result = await pipelineManifestFind('async-ops', {}, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).total).toBeGreaterThan(0);
    });

    it('should return error for empty query', async () => {
      const result = await pipelineManifestFind('', {}, testRoot);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_INPUT');
    });

    it('should apply confidence threshold', async () => {
      await seedEntries();
      const result = await pipelineManifestFind('Research', { confidence: 0.5 }, testRoot);
      expect(result.success).toBe(true);
    });
  });

  describe('pipelineManifestPending', () => {
    it('should return partial and blocked entries', async () => {
      await seedEntries();
      const result = await pipelineManifestPending(undefined, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).total).toBe(2);
    });

    it('should filter by epicId', async () => {
      await seedEntries();
      const result = await pipelineManifestPending('T002', testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).total).toBe(1);
    });
  });

  describe('pipelineManifestStats', () => {
    it('should compute stats', async () => {
      await seedEntries();
      const result = await pipelineManifestStats(undefined, testRoot);
      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.total).toBe(3);
      expect(data.byStatus.completed).toBe(1);
      expect(data.byStatus.partial).toBe(1);
      expect(data.actionable).toBe(2);
    });

    it('should filter by epicId', async () => {
      await seedEntries();
      const result = await pipelineManifestStats('T001', testRoot);
      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.total).toBe(2);
    });
  });

  describe('pipelineManifestLink', () => {
    it('should link task to research entry', async () => {
      await seedEntries();
      const result = await pipelineManifestLink('T999', 'T001-research', undefined, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).linked).toBe(true);
    });

    it('should handle already linked', async () => {
      await seedEntries();
      const result = await pipelineManifestLink('T001', 'T001-research', undefined, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).alreadyLinked).toBe(true);
    });

    it('should return error for missing entry', async () => {
      const result = await pipelineManifestLink('T999', 'T999-missing', undefined, testRoot);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_NOT_FOUND');
    });
  });

  describe('pipelineManifestAppend', () => {
    it('should append valid entry', async () => {
      const newEntry = {
        id: 'T004-new',
        file: 'out/T004.md',
        title: 'New Entry',
        date: '2026-02-13',
        status: 'completed' as const,
        agent_type: 'research',
        topics: ['test'],
        actionable: true,
        key_findings: [],
        linked_tasks: [],
        needs_followup: [],
      };
      const result = await pipelineManifestAppend(newEntry, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).appended).toBe(true);
    });

    it('should reject invalid entry', async () => {
      const result = await pipelineManifestAppend({} as any, testRoot);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_VALIDATION_FAILED');
    });
  });

  describe('pipelineManifestArchive', () => {
    it('should archive entries before date', async () => {
      await seedEntries();
      const result = await pipelineManifestArchive('2026-02-01', testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).archived).toBe(1);
      expect((result.data as any).remaining).toBe(2);
    });

    it('should return 0 when no entries match', async () => {
      await seedEntries();
      const result = await pipelineManifestArchive('2020-01-01', testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).archived).toBe(0);
    });
  });

  describe('pipelineManifestContradictions', () => {
    it('should return empty array when no contradictions', async () => {
      await seedEntries();
      const result = await pipelineManifestContradictions(testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).contradictions).toBeDefined();
    });
  });

  describe('pipelineManifestSuperseded', () => {
    it('should return empty array when no superseded entries', async () => {
      await seedEntries();
      const result = await pipelineManifestSuperseded(testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).superseded).toBeDefined();
    });
  });

  describe('pipelineManifestCompact', () => {
    it('should compact manifest successfully', async () => {
      await seedEntries();
      const result = await pipelineManifestCompact(testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).compacted).toBe(true);
      expect((result.data as any).remainingEntries).toBe(3);
    });

    it('should handle empty table', async () => {
      const result = await pipelineManifestCompact(testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).compacted).toBe(false);
    });
  });

  describe('pipelineManifestValidate', () => {
    it('validates only explicit task links and reports missing evidence output', async () => {
      await seedEntries();
      expect(await pipelineManifestValidate('T001', testRoot)).toMatchObject({
        success: true,
        data: { taskId: 'T001', valid: false, entriesFound: 2 },
      });
    });

    it('returns an error for empty taskId', async () => {
      expect(await pipelineManifestValidate('', testRoot)).toMatchObject({
        success: false,
        error: { code: 'E_INVALID_INPUT' },
      });
    });

    it('does not validate a task with no entries', async () => {
      expect(await pipelineManifestValidate('T999', testRoot)).toMatchObject({
        success: true,
        data: { entriesFound: 0, valid: false, errorCount: 1 },
      });
    });
  });

  describe('pipelineManifestRead', () => {
    it('should read all entries without filter', async () => {
      await seedEntries();
      const result = await pipelineManifestRead(undefined, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).total).toBe(3);
    });

    it('should apply filter', async () => {
      await seedEntries();
      const result = await pipelineManifestRead({ status: 'completed' }, testRoot);
      expect(result.success).toBe(true);
      expect((result.data as any).total).toBe(1);
    });
  });
});

describe('capture bound context', () => {
  let dir: string;
  let project: string;
  const projectId = 'a1111111-1111-4111-8111-111111111111';
  const boundId = 'S-capture-bound';
  const agent = 'capture-fixture-agent';

  beforeEach(async () => {
    drainWarnings();
    for (const key of [
      'CLEO_SESSION_ID',
      'CLEO_SESSION',
      'CLAUDE_SESSION_ID',
      'AIDER_SESSION_ID',
      'CLEO_AGENT_ID',
      'CLEO_SENTIENT_DAEMON',
      'CLAUDE_CODE_SESSION_ID',
      'CODEX_THREAD_ID',
      'GEMINI_SESSION_ID',
      'KIMI_CODE_SESSION_ID',
      'OPENCODE_SESSION_ID',
      'ANTIGRAVITY_CONVERSATION_ID',
      'TMUX',
      'TMUX_PANE',
      'ZELLIJ_PANE_ID',
      'WEZTERM_PANE',
      'WT_SESSION',
      'TERM_SESSION_ID',
      'ITERM_SESSION_ID',
    ])
      vi.stubEnv(key, '');
    dir = mkdtempSync(join(tmpdir(), 'cleo-capture-context-'));
    project = join(dir, 'project');
    mkdirSync(join(project, '.cleo'), { recursive: true });
    mkdirSync(join(project, '.git'), { recursive: true });
    writeFileSync(
      join(project, '.cleo', 'project.json'),
      formatProjectManifest({
        schemaVersion: 1,
        id: projectId,
        name: 'Capture fixture',
      }),
    );
    expect(readDeclaredProjectIdentity(project)?.projectId).toBe(projectId);
    vi.stubEnv('CLEO_HOME', join(dir, 'home'));
    vi.stubEnv('CLEO_ROOT', project);
    vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
    await createSession(
      {
        id: boundId,
        name: 'Bound fixture',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: '2026-01-01T00:00:00Z',
      },
      project,
    );
    expect(await updateSession(boundId, { agentIdentifier: agent }, project)).toMatchObject({
      id: boundId,
      agentIdentifier: agent,
    });
    vi.stubEnv('CLEO_SESSION_ID', boundId);
  });

  afterEach(async () => {
    await mentalModelQueue.flush();
    await closeAllDatabases();
    _resetDualScopeDbCache();
    vi.restoreAllMocks();
    drainWarnings();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });

  async function native(scope: Parameters<typeof openDualScopeDb>[0]) {
    const db = getDualScopeNativeDb(
      await openDualScopeDb(scope, scope === 'project' ? project : undefined),
    );
    expect(db.prepare('PRAGMA database_list').all()).toContainEqual(
      expect.objectContaining({
        name: 'main',
        file:
          scope === 'project' ? join(project, '.cleo', 'cleo.db') : join(dir, 'home', 'cleo.db'),
      }),
    );
    return db;
  }

  async function capture(params: Parameters<typeof memoryObserve>[0], root = project) {
    const result = await memoryObserve(params, root);
    expect(result.success).toBe(true);
    const data = result.data;
    if (
      !result.success ||
      !data ||
      typeof data !== 'object' ||
      !('id' in data) ||
      typeof data.id !== 'string'
    ) {
      throw new Error('Expected an actual observation receipt');
    }
    return data.id;
  }

  async function reopen(id: string, scope: Parameters<typeof openDualScopeDb>[0]) {
    await closeAllDatabases();
    _resetDualScopeDbCache();
    return (await native(scope)).prepare('SELECT * FROM brain_observations WHERE id = ?').get(id);
  }

  describe('decision observation recall (T15449)', () => {
    const query = 'T4247 handover';
    const typed = { query, tables: ['decisions'] };
    const evidence = {
      type: 'observation',
      observationType: 'decision',
      verified: false,
    };

    async function projectReaders() {
      const { Cleo } = await import('../../cleo.js');
      const { searchBrain } = await import('../../brain-tools/brain-search.js');
      const { searchBrainCompact } = await import('../retrieval/search.js');
      return [
        (p: SearchBrainCompactParams) => searchBrainCompact(project, p),
        (p: SearchBrainCompactParams) => Cleo.forProject(project).memory.find(p),
        async (params: SearchBrainCompactParams) =>
          (await searchBrain.invoke({ projectRoot: project, params })).result,
      ];
    }

    it('T15461 reopens the same scoped evidence in the SDK, direct search and agent tool', async () => {
      const { getSessionMemoryContext } = await import('../session-memory.js');
      const owner = await capture({
        type: 'decision',
        scope: 'global',
        text: 'T4247 handover owner only.',
      });
      const id = await capture({
        type: 'decision',
        title: 'T4247',
        text: 'Keep the handover hold for review.',
      });
      await capture({ type: 'discovery', text: 'T4247 handover irrelevant discovery.' });
      const db = await native('project');
      db.prepare('UPDATE brain_observations SET peer_id = ?, created_at = ? WHERE id = ?').run(
        'alpha',
        '2026-12-01 12:34:56',
        id,
      );
      expect(await reopen(id, 'project')).toMatchObject({ peer_id: 'alpha', verified: 0 });
      const readers = await projectReaders();
      const lookup: SearchBrainCompactParams = { query, tables: ['decisions'] };
      const hit = { ...evidence, id, _next: { fetch: `cleo memory fetch ${id}` } };
      for (const read of readers) {
        await closeAllDatabases();
        _resetDualScopeDbCache();
        expect(await read(lookup)).toMatchObject({ results: [hit], total: 1, tokensEstimated: 50 });
        expect(await read({ ...lookup, peerId: 'beta' })).toMatchObject({ results: [] });
        expect(await read({ ...lookup, since: '2026-12-01T12:34:57Z' })).toMatchObject({
          results: [],
        });
        expect(await read({ ...lookup, dateEnd: '2026-11-30' })).toMatchObject({ results: [] });
        expect(
          await read({
            ...lookup,
            tables: ['decisions', 'observations'],
            peerId: 'alpha',
            includeGlobal: false,
          }),
        ).toMatchObject({ results: [{ id }], total: 1 });
      }
      expect(
        (await getSessionMemoryContext(project, { type: 'task', rootTaskId: 'T4247' }))
          .recentDecisions,
      ).toEqual([]);
      const accessor = await getBrainAccessor(project);
      await accessor.updateObservation(id, { invalidAt: new Date().toISOString(), verified: true });
      for (const read of readers) {
        expect(await read(lookup)).toMatchObject({ results: [] });
        expect(
          await read({ ...lookup, includeHistory: true, peerId: 'alpha', includeGlobal: false }),
        ).toMatchObject({ results: [{ ...hit, verified: true }], total: 1 });
      }
      expect(await memoryFind(typed, project)).toMatchObject({
        data: { results: [{ id: owner, scope: 'global' }] },
      });
    });

    it('T15461 keeps a formal decision first and only counts each project observation once', async () => {
      const { awaitBackgroundOps } = await import('../../store/background-ops.js');
      const decision = 'Keep the release gate';
      expect(
        (
          await memoryDecisionStore(
            { decision, rationale: query, confirmationState: 'accepted' },
            project,
          )
        ).success,
      ).toBe(true);
      const id = await capture({
        type: 'decision',
        title: query,
        text: 'T4247 handover alternative still under review.',
      });
      (await native('project'))
        .prepare('UPDATE brain_observations SET created_at = ? WHERE id = ?')
        .run('2099-01-01 00:00:00', id);
      await reopen(id, 'project');
      const params: SearchBrainCompactParams = { query, tables: ['decisions'], limit: 1 };
      const expected = {
        results: [{ type: 'decision', title: decision }],
        total: 1,
        tokensEstimated: 50,
      };
      const both = {
        results: [...expected.results, { ...evidence, id }],
        total: 2,
        tokensEstimated: 100,
      };
      for (const read of await projectReaders()) {
        expect(await read(params)).toMatchObject(expected);
        expect(await read({ ...params, limit: 2 })).toMatchObject(both);
        expect(await read({ ...params, peerId: 'beta', includeGlobal: false })).toMatchObject({
          results: [],
        });
      }
      await awaitBackgroundOps();
      const rows = (await native('project'))
        .prepare(
          'SELECT entry_ids, tokens_used FROM brain_retrieval_log WHERE query = ? ORDER BY id',
        )
        .all(query);
      expect(rows).toHaveLength(6);
      for (const row of rows) {
        const ids = JSON.parse(String(row.entry_ids));
        expect(ids).toEqual(
          row.tokens_used === 50
            ? [expect.stringMatching(/^D/)]
            : [expect.stringMatching(/^D/), id],
        );
      }
      expect((await memoryFind(typed, project)).data).toMatchObject(both);
    });

    it('T15461 honors strict peer scope even in chronological tool reads', async () => {
      const { searchBrain } = await import('../../brain-tools/brain-search.js');
      expect(
        (await memoryDecisionStore({ decision: query, rationale: 'Shared peer' }, project)).success,
      ).toBe(true);
      const params: SearchBrainCompactParams = {
        query,
        tables: ['decisions'],
        mode: 'recency',
        peerId: 'beta',
      };
      expect((await searchBrain.invoke({ projectRoot: project, params })).result.total).toBe(1);
      expect(
        (
          await searchBrain.invoke({
            projectRoot: project,
            params: { ...params, includeGlobal: false },
          })
        ).result.total,
      ).toBe(0);
    });

    it('recovers a saved decision after reopen without turning it into an accepted decision', async () => {
      const id = await capture({
        title: 'T4247',
        text: 'Preserve the handover hold until review.',
        type: 'decision',
      });
      await capture({ text: 'T4247 handover unrelated discovery.', type: 'discovery' });
      expect(await reopen(id, 'project')).toMatchObject({ type: 'decision', verified: 0 });
      const hit = { id, ...evidence, _next: { fetch: `cleo memory fetch ${id}` } };
      for (const compact of [false, true]) {
        expect(await memoryFind({ ...typed, compact }, project)).toMatchObject({
          success: true,
          data: { results: [hit], total: 1 },
        });
      }
      expect(await memoryDecisionFind({ query }, project)).toMatchObject({
        success: true,
        data: { decisions: [], decisionObservations: [hit], total: 1 },
      });
      expect(await memoryDecisionFind({ limit: 0 }, project)).toMatchObject({
        data: { decisions: [], decisionObservations: [hit], total: 1 },
      });
      expect(await memoryFind({ ...typed, query: 'T42%7' }, project)).toMatchObject({
        data: { results: [] },
      });
      expect(await memoryDecisionFind({ taskId: 'T4247' }, project)).toMatchObject({
        data: { decisions: [], total: 0 },
      });
      expect(await memoryFind({ ...typed, dateEnd: '2001-01-01' }, project)).toMatchObject({
        data: { results: [] },
      });
      expect(await reopen(id, 'project')).toMatchObject({ type: 'decision', verified: 0 });
    });

    it('filters existing records before limiting, preserves authority and respects retirement', async () => {
      const accessor = await getBrainAccessor(project);
      const id = 'O-legacy';
      await accessor.addObservation({
        id,
        type: 'decision',
        title: query,
        narrative: 'Historical context',
        sourceType: 'manual',
        verified: true,
      });
      const decision = 'T4247 handover formal decision';
      expect(
        (await memoryDecisionStore({ decision, rationale: 'Recorded separately' }, project))
          .success,
      ).toBe(true);
      expect(await memoryDecisionFind({ query, limit: 1 }, project)).toMatchObject({
        data: { decisions: [{ decision }], total: 1 },
      });
      expect(await memoryDecisionFind({ query }, project)).toMatchObject({
        data: {
          decisions: [{ decision }],
          decisionObservations: [{ ...evidence, id, verified: true }],
          total: 2,
        },
      });
      await accessor.updateObservation(id, { invalidAt: new Date().toISOString() });
      expect(await memoryDecisionFind({ query }, project)).toMatchObject({ data: { total: 1 } });
      expect(await memoryFind(typed, project)).toMatchObject({
        data: { results: [{ type: 'decision' }] },
      });
      expect((await memoryFind({ ...typed, includeHistory: true }, project)).data).toMatchObject({
        results: expect.arrayContaining([
          expect.objectContaining({ id, ...evidence, verified: true }),
        ]),
      });
    });

    it.each([
      'project',
      'global',
    ] as const)('preserves a %s owner decision ahead of newer exact-title evidence at limit one', async (scope) => {
      const decision = 'Keep the release gate';
      const stored = await memoryDecisionStore(
        { scope, decision, rationale: query, confirmationState: 'accepted', decidedBy: 'owner' },
        project,
      );
      expect(stored.success).toBe(true);
      // An exact title would otherwise beat the body-only match. Two owner
      // observations also fill the entire global pool before the final cut.
      for (const [i, source] of (['project', 'global', 'global'] as const).entries()) {
        const id = await capture({
          scope: source,
          type: 'decision',
          title: query,
          text: `Pending handover note ${i} for T4247.`,
        });
        (await native(source))
          .prepare('UPDATE brain_observations SET created_at = ? WHERE id = ?')
          .run('2099-01-01 00:00:00', id);
      }
      if (scope === 'project') {
        expect(await memoryDecisionFind({ query, limit: 1 }, project)).toMatchObject({
          data: { decisions: [{ decision }], total: 1 },
        });
      }
      for (const compact of [false, true]) {
        expect(await memoryFind({ ...typed, limit: 1, compact }, project)).toMatchObject({
          data: { results: [{ type: 'decision', ...(scope === 'global' ? { scope } : {}) }] },
        });
      }
      const all = await memoryFind({ ...typed, limit: 4 }, project);
      expect(all).toMatchObject({
        data: { results: [{ type: 'decision' }, evidence, evidence, evidence] },
      });
    });

    it('includes owner evidence in both-brain search once, keeping project filters local', async () => {
      const id = await capture({
        text: 'T4247 handover owner rule.',
        type: 'decision',
        scope: 'global',
      });
      await capture({
        text: 'T4247 handover owner discovery.',
        type: 'discovery',
        scope: 'global',
      });
      await reopen(id, 'global');
      expect(await memoryDecisionFind({ query }, project)).toMatchObject({
        data: { decisions: [], total: 0 },
      });
      expect(await memoryFind({ ...typed, compact: true, limit: 1 }, project)).toMatchObject({
        data: { results: [{ id, ...evidence, scope: 'global' }], total: 1 },
      });
      expect(await memoryFind({ ...typed, dateStart: '2001-01-01' }, project)).toMatchObject({
        data: { results: [] },
      });
      expect(
        await memoryFind({ query, tables: ['decisions', 'observations'] }, project),
      ).toMatchObject({
        data: { total: 2 },
      });
    });
  });

  it.each([
    'project',
    'global',
  ] as const)('fills only bound provenance in %s after physical reopen without rerouting', async (scope) => {
    const queue = vi.spyOn(mentalModelQueue, 'enqueue');
    const id = await capture({
      text: 'Synthetic caller-bound capture retains its source context.',
      type: 'discovery',
      scope,
    });
    expect(queue).not.toHaveBeenCalled();
    expect(await reopen(id, scope)).toMatchObject({
      project: projectId,
      source_session_id: boundId,
      agent,
      source_confidence: 'agent',
      verified: 0,
      attachments_json: null,
      origin: null,
      provenance_chain: null,
    });
  });

  it.each([
    'project',
    'global',
  ] as const)('preserves explicit metadata and historical owner data in %s', async (scope) => {
    const source = {
      id: 'O-capture-source',
      type: 'discovery' as const,
      title: 'Historical fixture',
      narrative: 'Synthetic historical source, preserved unchanged.',
      contentHash: 'capture-source-hash',
      sourceType: 'manual' as const,
      agent: 'historical-source',
      sourceConfidence: 'owner' as const,
      verified: true,
      qualityScore: 0.8,
      createdAt: '2026-01-01 00:00:00',
    };
    if (scope === 'global') await addGlobalObservation(source);
    else await (await getBrainAccessor(project)).addObservation(source);
    const before = (await native(scope))
      .prepare('SELECT * FROM brain_observations WHERE id = ?')
      .get(source.id);
    await createSession(
      {
        id: 'S-explicit-source',
        name: 'Explicit earlier source',
        status: 'ended',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: '2026-01-01T00:00:00Z',
      },
      project,
    );
    const id = await capture({
      text: 'Synthetic explicit source metadata remains separate from the caller defaults.',
      title: 'Preserve the supplied capture provenance',
      type: 'lesson',
      scope,
      project: 'explicit-project',
      sourceSessionId: 'S-explicit-source',
      agent: 'explicit-writer',
      attachmentRefs: ['a'.repeat(64)],
      origin: 'test',
      provenanceChain: [source.id],
    });
    expect(await reopen(id, scope)).toMatchObject({
      project: 'explicit-project',
      source_session_id: 'S-explicit-source',
      agent: 'explicit-writer',
      source_confidence: 'agent',
      verified: 0,
      attachments_json: JSON.stringify(['a'.repeat(64)]),
      origin: 'test',
      provenance_chain: JSON.stringify([source.id]),
    });
    expect(
      (await native(scope)).prepare('SELECT * FROM brain_observations WHERE id = ?').get(source.id),
    ).toEqual(before);
  });

  it.each([
    'project',
    'global',
  ] as const)('does not infer provenance from an ended caller in %s', async (scope) => {
    expect(
      await updateSession(boundId, { status: 'ended', endedAt: '2026-01-02T00:00:00Z' }, project),
    ).toMatchObject({
      id: boundId,
      status: 'ended',
      agentIdentifier: agent,
    });
    const id = await capture({
      text: 'Synthetic ended caller remains a historical session, not the publisher.',
      type: 'discovery',
      scope,
    });
    expect(await reopen(id, scope)).toMatchObject({
      project: projectId,
      source_session_id: null,
      agent: null,
    });
  });

  it.each([
    'project',
    'global',
  ] as const)('does not borrow an inherited daemon identity in %s', async (scope) => {
    vi.stubEnv('CLEO_SENTIENT_DAEMON', '1');
    const queue = vi.spyOn(mentalModelQueue, 'enqueue');
    const id = await capture({
      text: 'Synthetic unattended digest cannot borrow the launching terminal identity.',
      type: 'discovery',
      scope,
    });
    expect(queue).not.toHaveBeenCalled();
    expect(await reopen(id, scope)).toMatchObject({
      project: projectId,
      source_session_id: null,
      agent: null,
    });
  });

  it('retains an active request-scoped connection in a daemon host', async () => {
    vi.stubEnv('CLEO_SENTIENT_DAEMON', '1');
    vi.stubEnv('CLEO_SESSION_ID', 'S-not-the-request');
    const id = await runWithConnectionHandle(
      'capture-request',
      () =>
        capture({
          text: 'Synthetic request owns its publisher context independently of daemon environment.',
          type: 'discovery',
          scope: 'global',
        }),
      boundId,
    );
    expect(await reopen(id, 'global')).toMatchObject({
      project: projectId,
      source_session_id: boundId,
      agent,
    });
  });

  it('persists a global lesson with a warning when the project session store is unreadable', async () => {
    await closeAllDatabases();
    _resetDualScopeDbCache();
    const projectDb = join(project, '.cleo', 'cleo.db');
    rmSync(projectDb);
    mkdirSync(projectDb);
    const id = await capture({
      text: 'Synthetic global lessons remain writable when optional project provenance cannot be read.',
      type: 'lesson',
      title: 'Keep global capture available when project provenance is unreadable',
    });
    expect(drainWarnings()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'W_MEMORY_CAPTURE_CONTEXT_UNAVAILABLE', severity: 'warn' }),
      ]),
    );
    expect(await reopen(id, 'global')).toMatchObject({
      project: projectId,
      source_session_id: null,
      agent: null,
      source_confidence: 'agent',
      verified: 0,
    });
  });

  it('does not attribute an unbound caller to the newest active session or a raw agent hint', async () => {
    vi.stubEnv('CLEO_SESSION_ID', '');
    vi.stubEnv('CLEO_AGENT_ID', 'unbound-environment-hint');
    const id = await capture({
      text: 'Synthetic unbound caller has no source session.',
      type: 'discovery',
    });
    expect(await reopen(id, 'project')).toMatchObject({
      project: projectId,
      source_session_id: null,
      agent: null,
    });
  });

  it('does not borrow a source session from a foreign project', async () => {
    const foreign = join(dir, 'foreign');
    mkdirSync(join(foreign, '.cleo'), { recursive: true });
    mkdirSync(join(foreign, '.git'), { recursive: true });
    writeFileSync(
      join(foreign, '.cleo', 'project.json'),
      formatProjectManifest({
        schemaVersion: 1,
        id: 'b2222222-2222-4222-8222-222222222222',
        name: 'Foreign fixture',
      }),
    );
    await createSession(
      {
        id: 'S-foreign-caller',
        name: 'Foreign source',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: '2026-01-01T00:00:00Z',
      },
      foreign,
    );
    expect(
      await updateSession('S-foreign-caller', { agentIdentifier: 'foreign-agent' }, foreign),
    ).toMatchObject({
      id: 'S-foreign-caller',
      agentIdentifier: 'foreign-agent',
    });
    vi.stubEnv('CLEO_SESSION_ID', 'S-foreign-caller');
    const id = await capture({
      text: 'Synthetic foreign session is not this caller.',
      type: 'discovery',
    });
    expect(await reopen(id, 'project')).toMatchObject({
      project: projectId,
      source_session_id: null,
      agent: null,
    });
  });

  it('keeps global capture outside a project honest without creating a project store', async () => {
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    const id = await capture(
      { text: 'Synthetic global capture outside a declared project.', scope: 'global' },
      outside,
    );
    expect(existsSync(join(outside, '.cleo'))).toBe(false);
    expect(await reopen(id, 'global')).toMatchObject({
      project: null,
      source_session_id: null,
      agent: null,
    });
  });

  it('preserves the explicitly agent-tagged mental-model route and persisted receipt', async () => {
    const queue = vi.spyOn(mentalModelQueue, 'enqueue');
    const id = await capture({
      text: 'Synthetic explicit agent capture keeps its established route.',
      type: 'discovery',
      agent: 'explicit-writer',
    });
    expect(queue).toHaveBeenCalledOnce();
    expect(await reopen(id, 'project')).toMatchObject({
      project: projectId,
      source_session_id: boundId,
      agent: 'explicit-writer',
    });
  });

  it('retains global capture when optional project discovery is unavailable', async () => {
    const paths = await import('../../paths.js');
    const root = vi.spyOn(paths, 'getProjectRoot').mockImplementation(() => {
      throw new Error('No project is available');
    });
    let id: string;
    try {
      const result = await memoryObserve({
        text: 'Synthetic global capture without optional project discovery.',
        scope: 'global',
      });
      expect(result.success).toBe(true);
      const data = result.data;
      if (!data || typeof data !== 'object' || !('id' in data) || typeof data.id !== 'string') {
        throw new Error('Expected an actual global observation receipt');
      }
      id = data.id;
    } finally {
      root.mockRestore();
    }
    expect(await reopen(id, 'global')).toMatchObject({
      project: null,
      source_session_id: null,
      agent: null,
    });
  });

  it('retains the existing invalid explicit source-session handling instead of rescuing it with the bound id', async () => {
    const id = await capture({
      text: 'Synthetic invalid explicit source stays invalid.',
      type: 'discovery',
      sourceSessionId: 'S-does-not-exist',
    });
    expect(await reopen(id, 'project')).toMatchObject({ source_session_id: null });
  });
});
