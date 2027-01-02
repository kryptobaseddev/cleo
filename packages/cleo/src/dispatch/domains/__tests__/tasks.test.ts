import { OPERATIONS } from '@cleocode/contracts';
import {
  completionEvaluationSchema,
  completionExplanationSchema,
  completionListResultSchema,
} from '@cleocode/contracts/tasks';
import {
  tasksFrontierResultSchema,
  tasksRollupResultSchema,
  tasksTraverseResultSchema,
  tasksTreeResultSchema,
  tasksWorkGraphAuditResultSchema,
} from '@cleocode/contracts/workgraph.js';
import { trackTaskMemoryOutcome } from '@cleocode/core/memory/quality-feedback';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { reconcileSaga } from '@cleocode/core/sagas';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { parseGateJson, reqAdd, reqList, reqMigrate } from '@cleocode/core/tasks/req';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { startHttpServer } from '@cleocode/runtime/gateway/http';
import { callTool, stdioOperations } from '@cleocode/runtime/gateway/mcp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withContainmentFixture } from './helpers/containment-fixture.js';

vi.mock('@cleocode/core/memory/quality-feedback', () => ({
  trackTaskMemoryOutcome: vi.fn().mockResolvedValue(undefined),
}));

// Mock @cleocode/core/internal — createAttachmentStore added by T9966
vi.mock('@cleocode/core/internal', () => ({
  createAttachmentStore: () => ({
    listByOwner: vi.fn().mockResolvedValue([]),
    getExtras: vi.fn().mockResolvedValue(null),
  }),
}));

// Mock only the requirement service boundary; use its real canonical JSON validator.
// T13126: the tasks domain loads the req operations from their leaf module.
vi.mock('@cleocode/core/tasks/req', async () => {
  const actual = await vi.importActual<typeof import('../../../../../core/src/tasks/req.js')>(
    '../../../../../core/src/tasks/req.js',
  );
  return {
    parseGateJson: actual.parseGateJson,
    reqAdd: vi.fn(),
    reqList: vi.fn(),
    reqMigrate: vi.fn(),
  };
});

vi.mock('@cleocode/core/sagas', async () => ({
  ...(await vi.importActual<typeof import('@cleocode/core/sagas')>('@cleocode/core/sagas')),
  reconcileSaga: vi.fn(),
}));

// Mock engine functions before importing the handler
// T13126: the tasks domain imports each op from its CORE leaf module, so each
// leaf is mocked there (the gateway re-exports reach the same mocked module).
vi.mock('@cleocode/core/tasks/show', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/show')>()),
  taskShow: vi.fn(),
  taskShowOperation: vi.fn(),
  taskShowWithHistory: vi.fn(),
  taskExists: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/list', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/list')>()),
  taskList: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/find', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/find')>()),
  taskFind: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/session-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/session-scope')>()),
  addTaskWithSessionScope: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/update', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/update')>()),
  taskUpdate: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/complete', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/complete')>()),
  taskComplete: vi.fn(),
  completeTaskStrict: vi.fn(),
}));
// The claim fence reads a real store; claim-fence.test.ts covers it (T16850).
vi.mock('@cleocode/core/tasks/claim-fence', () => ({
  checkClaimFence: vi.fn().mockResolvedValue({ success: true, data: {} }),
}));
vi.mock('@cleocode/core/tasks/delete', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/delete')>()),
  taskDelete: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/archive', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/archive')>()),
  taskArchive: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/engine-wrap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/engine-wrap')>()),
  taskNext: vi.fn(),
  taskBlockers: vi.fn(),
  taskRelates: vi.fn(),
  taskRelatesAdd: vi.fn(),
  taskRelatesRemove: vi.fn(),
  taskAnalyze: vi.fn(),
  taskRestore: vi.fn(),
  taskReorder: vi.fn(),
  taskReparent: vi.fn(),
  taskPromote: vi.fn(),
  taskRelatesFind: vi.fn(),
  taskCancel: vi.fn(),
  taskReopen: vi.fn(),
  taskUnarchive: vi.fn(),
  taskImpact: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/engine-wrap-ops', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/engine-wrap-ops')>()),
  taskComplexityEstimate: vi.fn(),
  taskDepends: vi.fn(),
  taskHistory: vi.fn(),
  taskClaim: vi.fn(),
  taskUnclaim: vi.fn(),
  taskDepsCycles: vi.fn(),
  taskDepsOverview: vi.fn(),
}));
// T13126: `tasks.current` loads taskCurrentGet from its leaf module.
vi.mock('@cleocode/core/session/task-current', () => ({
  taskCurrentGet: vi.fn(),
}));
vi.mock('@cleocode/core/session/engine-ops', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/session/engine-ops')>()),
  taskStart: vi.fn(),
  taskStop: vi.fn(),
  taskWorkHistory: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/sync-ops', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/sync-ops')>()),
  taskSyncReconcile: vi.fn(),
  taskSyncLinks: vi.fn(),
  taskSyncLinksRemove: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/labels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/labels')>()),
  taskLabelList: vi.fn(),
}));
vi.mock('@cleocode/core/tasks/plan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/plan')>()),
  taskPlan: vi.fn(),
}));

// Mock getProjectRoot where the tasks domain imports it from (T13126) …
vi.mock('@cleocode/core/project-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/project-scope')>()),
  getProjectRoot: vi.fn(() => '/mock/project'),
}));
// … and on core's paths module, which re-exports it for other callers.
vi.mock('../../../../../core/src/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../../core/src/paths.js')>(
    '../../../../../core/src/paths.js',
  );
  return {
    ...actual,
    getProjectRoot: vi.fn(() => '/mock/project'),
  };
});

import { taskStart, taskStop } from '@cleocode/core/session/engine-ops';
import { taskCurrentGet } from '@cleocode/core/session/task-current';
import { taskArchive } from '@cleocode/core/tasks/archive';
import { completeTaskStrict } from '@cleocode/core/tasks/complete';
import { taskDelete } from '@cleocode/core/tasks/delete';
import {
  taskAnalyze,
  taskBlockers,
  taskCancel,
  taskNext,
  taskRelates,
  taskRelatesAdd,
  taskRelatesRemove,
  taskReorder,
  taskReparent,
  taskRestore,
  taskTree,
} from '@cleocode/core/tasks/engine-wrap';
import {
  taskClaim,
  taskComplexityEstimate,
  taskDepends,
} from '@cleocode/core/tasks/engine-wrap-ops';
import { taskFind } from '@cleocode/core/tasks/find';
import { taskList } from '@cleocode/core/tasks/list';
import { addTaskWithSessionScope } from '@cleocode/core/tasks/session-scope';
import { taskShowOperation } from '@cleocode/core/tasks/show';
import { taskUpdate } from '@cleocode/core/tasks/update';
import * as typedAdapter from '../../adapters/typed.js';
import { TasksHandler } from '../tasks.js';

describe('TasksHandler', () => {
  let handler: TasksHandler;

  beforeEach(() => {
    vi.clearAllMocks();
    handler = new TasksHandler();
  });

  // -----------------------------------------------------------------------
  // getSupportedOperations
  // -----------------------------------------------------------------------

  describe('getSupportedOperations', () => {
    it('should list all query operations', () => {
      const ops = handler.getSupportedOperations();
      expect(ops.query).toEqual([
        'show',
        'list',
        'find',
        'traverse',
        'tree',
        'rollup',
        'frontier',
        'workgraph.audit',
        'completion.list',
        'completion.evaluate',
        'completion.explain',
        'blockers',
        'claim.show',
        'depends',
        'slice',
        'context',
        'deps.validate',
        'deps.tree',
        'analyze',
        'impact',
        'next',
        'plan',
        'plans',
        'relates',
        'complexity.estimate',
        'history',
        'current',
        'label.list',
        'sync.links',
        // ADR-073 — saga sub-domain (T9521 / T10125).
        'saga.list',
        'saga.members',
        'saga.rollup',
        'req.list',
        'req.migrate.preview',
      ]);
    });

    it('should list all mutate operations', () => {
      const ops = handler.getSupportedOperations();
      expect(ops.mutate).toEqual([
        'add',
        'add-batch',
        'update',
        'complete',
        // T9947 regression lock: `cancel` MUST appear in the dispatch registry
        // so `cleo cancel <taskId>` is routable. Pre-T9947 ship the verb was
        // surfaced in `--help` but absent from the registry — invoking it
        // returned E_NOT_FOUND.
        'cancel',
        'decompose',
        'reconcile-scope',
        'delete',
        'archive',
        'restore',
        'reparent',
        'reorder',
        'reorder-rank',
        'bulk-move',
        'assignee',
        'relates.add',
        'relates.add-batch',
        'relates.remove',
        'ranking.revert',
        'start',
        'stop',
        'sync.reconcile',
        'sync.links.remove',
        'claim',
        'unclaim',
        // ADR-073 — saga sub-domain (T9521 / T10125).
        'saga.create',
        'saga.add',
        'saga.repair',
        'saga.detach',
        'saga.reconcile',
        'req.add',
        'req.replace',
        'req.move',
        'req.migrate',
      ]);
    });
  });

  // -----------------------------------------------------------------------
  // Query operations
  // -----------------------------------------------------------------------

  describe('query', () => {
    it('show - delegates to canonical taskShowOperation', async () => {
      const mockTask = {
        id: 'T001',
        title: 'Test',
        description: 'test',
        status: 'pending',
        priority: 'medium',
        createdAt: '2026-01-01',
        updatedAt: null,
      };
      // T9966: taskShow core result shape must include view (may be null)
      vi.mocked(taskShowOperation).mockResolvedValue({
        success: true,
        data: { task: mockTask, view: null, attachments: [] },
      });

      const result = await handler.query('show', { taskId: 'T001' });

      expect(result.success).toBe(true);
      // T9966: result now includes attachments: [] alongside task+view
      expect(result.data).toMatchObject({ task: mockTask, view: null, attachments: [] });
      expect(taskShowOperation).toHaveBeenCalledWith('/mock/project', { taskId: 'T001' });
    });

    it('keeps an explicit MCP note page bounded without CLI middleware (T15346)', async () => {
      const notes = ['unrelated older note', 'checkpoint', 'newer note'];
      const notePage = {
        items: [notes[1]],
        total: 3,
        nextBeforeNote: 1,
        newer: { count: 1, params: { taskId: 'T001', recentNotes: 1, beforeNote: 3 } },
      };
      const task = {
        id: 'T001',
        title: 'Board',
        description: 'Test checkpoint history',
        status: 'pending',
        priority: 'medium',
        createdAt: '2026-01-01',
        updatedAt: null,
        notes,
        notePage,
      };
      vi.mocked(taskShowOperation).mockResolvedValue({
        success: true,
        data: { task, view: null, attachments: [] },
      });
      const params = { taskId: task.id, recentNotes: 1, beforeNote: 2 };
      const page = await handler.query('show', params, 'mcp');
      expect(page.success).toBe(true);
      expect(page.data).toMatchObject({
        task: { notePage, _withheld: { notes: expect.any(Number) } },
      });
      expect(page.data).not.toHaveProperty('task.notes');
      expect((await handler.query('show', params, 'cli')).data).toHaveProperty('task.notes', notes);
      expect((await handler.query('show', { taskId: task.id }, 'mcp')).data).toHaveProperty(
        'task.notes',
        notes,
      );
    });

    it('list - delegates to taskList', async () => {
      const mockData = {
        tasks: [{ id: 'T001', title: 'Test', status: 'pending', priority: 'medium' }],
        total: 1,
        filtered: 1,
      };
      vi.mocked(taskList).mockResolvedValue({
        success: true,
        data: mockData,
        page: { mode: 'none' },
      });

      const result = await handler.query('list', { status: 'pending' });

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockData);
      expect(result.page).toEqual({ mode: 'none' });
      expect(taskList).toHaveBeenCalledWith('/mock/project', {
        parent: undefined,
        status: 'pending',
        priority: undefined,
        type: undefined,
        phase: undefined,
        label: undefined,
        children: undefined,
        limit: undefined,
        offset: undefined,
        compact: undefined,
      });
    });

    it('list - passes compact param to taskList', async () => {
      const mockData = [{ id: 'T001', title: 'Test', status: 'pending', priority: 'medium' }];
      vi.mocked(taskList).mockResolvedValue({
        success: true,
        data: { tasks: mockData, total: 1, filtered: 1 },
        page: { mode: 'none' },
      });

      const result = await handler.query('list', {
        parent: 'T100',
        status: 'pending',
        priority: 'high',
        type: 'task',
        phase: 'build',
        label: 'bug',
        children: true,
        limit: 5,
        offset: 10,
        compact: true,
      });

      expect(result.success).toBe(true);
      expect(taskList).toHaveBeenCalledWith('/mock/project', {
        parent: 'T100',
        status: 'pending',
        priority: 'high',
        type: 'task',
        phase: 'build',
        label: 'bug',
        children: true,
        limit: 5,
        offset: 10,
        compact: true,
      });
    });

    it('find - delegates to taskFind', async () => {
      const mockData = {
        results: [{ id: 'T001', title: 'Test', status: 'pending', priority: 'medium' }],
        total: 1,
      };
      vi.mocked(taskFind).mockResolvedValue({ success: true, data: mockData });

      const result = await handler.query('find', { query: 'test', limit: 10 });

      expect(result.success).toBe(true);
      expect(taskFind).toHaveBeenCalledWith('/mock/project', 'test', 10, {
        id: undefined,
        exact: undefined,
        status: undefined,
        includeArchive: undefined,
        offset: undefined,
      });
    });

    it('find - passes extra filters to taskFind', async () => {
      const mockData = {
        results: [{ id: 'T001', title: 'Test', status: 'pending', priority: 'medium' }],
        total: 1,
      };
      vi.mocked(taskFind).mockResolvedValue({ success: true, data: mockData });

      const result = await handler.query('find', {
        query: 'test',
        status: 'active',
        id: 'T00',
        exact: true,
        includeArchive: true,
        offset: 5,
      });

      expect(result.success).toBe(true);
      expect(taskFind).toHaveBeenCalledWith('/mock/project', 'test', undefined, {
        id: 'T00',
        exact: true,
        status: 'active',
        includeArchive: true,
        offset: 5,
      });
    });

    it('T16213 advertises only task tools supported by the resolved handler', () => {
      const ops = handler.getSupportedOperations();
      for (const tool of stdioOperations().filter((op) => op.domain === 'tasks')) {
        expect(ops[tool.gateway]).toContain(tool.operation);
      }
    });

    it('T16213 reads scoped progress, blocked work and unmet criteria through MCP', async () => {
      await withContainmentFixture(async (root) => {
        vi.mocked(getProjectRoot).mockReturnValue(root);
        try {
          const store = await getTaskAccessor(root);
          const child = await store.loadSingleTask('T102');
          if (!child) throw new Error('Fixture missing T102');
          await store.upsertSingleTask({ ...child, kind: 'bug', depends: ['T101'] });
          await store.transaction(async (tx) => {
            await tx.insertAcRows([
              { id: 'T101AC1', taskId: 'T101', ordinal: 1, text: 'Check evidence' },
            ]);
          });
          const gateway = createGatewayHandler({ handlers: new Map([['tasks', handler]]) });
          const read = async (name: string, params: Record<string, unknown>) => {
            const tool = await callTool(gateway, 'cleo_tasks_' + name, params);
            const response = JSON.parse(tool.content[0].text);
            expect(response).toMatchObject({ success: true });
            return response.data;
          };
          const scope = { rootId: 'T100' };
          const rollup = tasksRollupResultSchema.parse(
            await read('rollup', {
              ...scope,
              expectedDirectRollup: JSON.stringify({ total: 0, byStatus: {}, byType: {} }),
            }),
          );
          expect(rollup).toMatchObject({
            direct: { total: 2 },
            subtree: { total: 3 },
            staleProjection: true,
          });
          const frontier = tasksFrontierResultSchema.parse(await read('frontier', scope));
          expect(frontier.groups.ready.map((t) => t.id).sort()).toEqual(['T101', 'T103']);
          expect(frontier.groups.blocked).toMatchObject([
            { id: 'T102', dependencyBlockers: [{ taskId: 'T101' }] },
          ]);
          expect(await read('frontier', { ...scope, role: 'bug' })).toMatchObject({
            groups: { ready: [], blocked: [{ id: 'T102' }] },
          });
          const task = { taskId: 'T101' };
          const evaluation = completionEvaluationSchema.parse(
            await read('completion_evaluate', task),
          );
          expect(evaluation).toMatchObject({ ready: false, totals: { unsatisfied: 1 } });
          expect(evaluation.contextPack).toBeUndefined();
          const since = '2026-01-01T00:00:00Z';
          expect(
            await read('completion_evaluate', {
              ...task,
              includeContext: true,
              limit: 1,
              since,
              relationDepth: 0,
            }),
          ).toMatchObject({
            contextPack: {
              window: { limit: 1, since, relationDepth: 0, relatedTaskIds: ['T101'] },
            },
          });
          for (const op of ['rollup', 'frontier', 'completion.evaluate']) {
            const key = op === 'completion.evaluate' ? 'taskId' : 'rootId';
            expect(await handler.query(op, { [key]: 'T999' })).toMatchObject({
              success: false,
              error: { code: 'E_NOT_FOUND' },
            });
            expect(await handler.query(op, { [key]: ' ' })).toMatchObject({ success: false });
          }
          expect(
            await handler.query('rollup', { ...scope, expectedDirectRollup: '{' }),
          ).toMatchObject({ success: false });
          expect(
            await handler.query('rollup', { ...scope, expectedDirectRollup: '{}' }),
          ).toMatchObject({ success: false });
          expect(await handler.query('frontier', { ...scope, role: ' ' })).toMatchObject({
            success: false,
          });
          expect(await handler.query('completion.evaluate', { ...task, limit: 0 })).toMatchObject({
            success: false,
          });
        } finally {
          vi.mocked(getProjectRoot).mockReturnValue('/mock/project');
        }
      });
    });

    it('T16222 shares frontier pages across dispatch and MCP and rejects stale cursors', async () => {
      await withContainmentFixture(async (root) => {
        vi.mocked(getProjectRoot).mockReturnValue(root);
        try {
          const gateway = createGatewayHandler({ handlers: new Map([['tasks', handler]]) });
          const params = { rootId: 'T100', limit: 1 };
          const ids: string[] = [];
          let cursor: string | undefined;
          let firstCursor: string | undefined;
          for (let i = 0; i < 3; i++) {
            const input = cursor ? { ...params, cursor } : params;
            const response = await handler.query('frontier', input);
            const tool = await callTool(gateway, 'cleo_tasks_frontier', input);
            expect(JSON.parse(tool.content[0].text).data).toEqual(response.data);
            const { pageInfo, groups } = tasksFrontierResultSchema.parse(response.data);
            expect(pageInfo).toMatchObject({ total: 3, ready: 3, blocked: 0, hasMore: i < 2 });
            expect(groups.ready).toHaveLength(1);
            ids.push(...groups.ready.map((task) => task.id));
            cursor = pageInfo.nextCursor;
            firstCursor ??= cursor;
          }
          expect(cursor).toBeUndefined();
          expect(ids.sort()).toEqual(['T101', 'T102', 'T103']);
          const store = await getTaskAccessor(root);
          const child = await store.loadSingleTask('T103');
          if (!child) throw new Error('Fixture missing T103');
          await store.upsertSingleTask({ ...child, title: 'Changed out of page' });
          const stale = { ...params, cursor: firstCursor };
          const tool = await callTool(gateway, 'cleo_tasks_frontier', stale);
          for (const result of [
            await handler.query('frontier', stale),
            JSON.parse(tool.content[0].text),
          ]) {
            expect(result).toMatchObject({ success: false, error: { code: 'E_CURSOR_STALE' } });
          }
          for (const limit of [0, 501, 1.1]) {
            expect(await handler.query('frontier', { ...params, limit })).toMatchObject({
              success: false,
            });
          }
        } finally {
          vi.mocked(getProjectRoot).mockReturnValue('/mock/project');
        }
      });
    });

    it('T16223 marks a missing prerequisite unknown in both dispatch and MCP', async () => {
      // Simulate a partial replica in this disposable test database only.
      vi.stubEnv('CLEO_TEST_FOREIGN_KEYS_OFF', '1');
      await withContainmentFixture(async (root) => {
        vi.mocked(getProjectRoot).mockReturnValue(root);
        try {
          const store = await getTaskAccessor(root);
          const child = await store.loadSingleTask('T102');
          if (!child) throw new Error('Fixture missing T102');
          await store.upsertSingleTask({ ...child, depends: ['T999'] });
          const gateway = createGatewayHandler({ handlers: new Map([['tasks', handler]]) });
          const scope = { rootId: 'T100' };
          const mcp = await callTool(gateway, 'cleo_tasks_frontier', scope);
          const direct = await handler.query('frontier', scope);
          for (const result of [direct, JSON.parse(mcp.content[0].text)]) {
            expect(result.success).toBe(true);
            const { groups } = tasksFrontierResultSchema.parse(result.data);
            expect(groups.ready.map((t) => t.id).sort()).toEqual(['T101', 'T103']);
            expect(groups.blocked).toMatchObject([
              { id: 'T102', dependencyBlockers: [{ taskId: 'T999', status: 'unknown' }] },
            ]);
          }
        } finally {
          vi.mocked(getProjectRoot).mockReturnValue('/mock/project');
        }
      });
    });

    it('T16465 serves registered scoped graph and completion queries over HTTP', async () => {
      await withContainmentFixture(async (root) => {
        const store = await getTaskAccessor(root);
        const child = await store.loadSingleTask('T102');
        if (!child) throw new Error('Fixture missing T102');
        await store.upsertSingleTask({ ...child, depends: ['T101'] });
        await store.transaction(async (tx) => {
          await tx.insertAcRows([
            { id: 'T101AC1', taskId: 'T101', ordinal: 1, text: 'Check evidence' },
          ]);
        });
        const gateway = createGatewayHandler({ handlers: new Map([['tasks', handler]]) });
        const token = 'test-token';
        const http = await startHttpServer(gateway, { port: 0, token });
        vi.mocked(getProjectRoot).mockReturnValue(root);
        try {
          const read = async (op: string, params: Record<string, unknown>, error?: string) => {
            const response = await fetch('http://127.0.0.1:' + http.port + '/query/tasks/' + op, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}` },
              body: JSON.stringify(params),
            });
            const body = JSON.parse(await response.text());
            expect(body, op).toMatchObject(
              error ? { success: false, error: { code: error } } : { success: true },
            );
            expect(response.status).toBe(!error ? 200 : error === 'E_NOT_FOUND' ? 404 : 400);
            return body.data;
          };
          const scope = { rootId: 'T100', limit: 1 };
          const traversal = (params: Record<string, unknown>) =>
            read('traverse', params).then((data) => tasksTraverseResultSchema.parse(data));
          const initial = await traversal({ rootId: 'T103', direction: 'ancestors', limit: 1 });
          expect(initial.nodes.map((n) => n.id)).toEqual(['T101']);
          expect(
            (
              await traversal({
                rootId: 'T103',
                direction: 'ancestors',
                cursor: initial.pageInfo.nextCursor,
              })
            ).nodes.map((n) => n.id),
          ).toEqual(['T100']);
          expect(
            (await traversal({ rootId: 'T100', direction: 'descendants', maxDepth: 1 })).nodes.map(
              (n) => n.id,
            ),
          ).toEqual(['T101', 'T102']);
          for (const [direction, rootId, id] of [
            ['upstream', 'T102', 'T101'],
            ['downstream', 'T101', 'T102'],
          ]) {
            expect(await traversal({ rootId, direction })).toMatchObject({
              nodes: [{ id }],
              edges: [{ fromId: 'T102', toId: 'T101', kind: 'depends_on' }],
            });
          }
          const audit = tasksWorkGraphAuditResultSchema.parse(await read('workgraph.audit', scope));
          expect(audit).toMatchObject({
            hierarchy: { valid: true },
            traversal: { nodes: [{ id: 'T101' }] },
            rollup: { subtree: { total: 3 } },
            frontier: { pageInfo: { total: 3 } },
          });
          const next = await read('workgraph.audit', {
            ...scope,
            cursor: audit.traversal.pageInfo.nextCursor,
          });
          const last = await read('workgraph.audit', {
            ...scope,
            cursor: next.traversal.pageInfo.nextCursor,
          });
          expect(last).toMatchObject({
            hierarchy: { valid: true },
            traversal: { nodes: [{ id: 'T103' }] },
          });
          const moreReady = await read('frontier', {
            ...scope,
            cursor: audit.frontier.pageInfo.nextCursor,
          });
          expect(moreReady.pageInfo.total).toBe(3);
          expect(moreReady.groups).not.toEqual(audit.frontier.groups);
          expect(
            await read('workgraph.audit', { rootId: 'T102', includeRelations: true }),
          ).toMatchObject({
            relationEdges: { edges: [{ kind: 'depends_on', toId: 'T101' }] },
          });
          const task = { taskId: 'T101' };
          const list = completionListResultSchema.parse(
            await read('completion.list', { ...task, kind: 'text' }),
          );
          expect(list.criteria.map((row) => row.acId)).toEqual(['T101AC1']);
          expect(
            (await read('completion.list', { ...task, status: 'satisfied' })).criteria,
          ).toEqual([]);
          const explanation = completionExplanationSchema.parse(
            await read('completion.explain', task),
          );
          expect(explanation.blockers).toEqual(list.criteria);
          expect(explanation.contextPack).toBeUndefined();
          await store.addRelation('T100', 'T200', 'related', 'not a dependency');
          const related = await read('traverse', {
            rootId: 'T100',
            direction: 'descendants',
            includeRelations: true,
          });
          expect(related.edges).toContainEqual({
            fromId: 'T100',
            toId: 'T200',
            kind: 'relates_to',
          });
          expect(related.nodes).toHaveLength(3);
          await store.addRelation('T100', 'T201', 'related', 'another out-of-scope reference');
          const linked = { ...scope, includeRelations: true };
          const clipped = await traversal({ ...linked, direction: 'descendants' });
          expect(clipped.truncated).toBe(true);
          expect(clipped.edges.filter((edge) => edge.kind === 'relates_to')).toHaveLength(1);
          const edges = tasksWorkGraphAuditResultSchema.parse(
            await read('workgraph.audit', linked),
          ).relationEdges;
          expect(edges?.truncated).toBe(true);
          expect(edges?.edges).toHaveLength(1);
          expect((await traversal({ rootId: 'T100', direction: 'upstream' })).nodes).toEqual([]);
          // A shared prerequisite appears once on the next page with both discovery edges.
          await store.upsertSingleTask({ ...child, depends: ['T101', 'T103'] });
          for (const id of ['T101', 'T103']) {
            const row = await store.loadSingleTask(id);
            if (!row) throw new Error('Fixture missing ' + id);
            await store.upsertSingleTask({ ...row, depends: ['T201'] });
          }
          const walk = { rootId: 'T102', direction: 'upstream' };
          const first = await traversal({ ...walk, limit: 2 });
          expect(first.nodes.map((n) => n.id)).toEqual(['T101', 'T103']);
          const rest = await traversal({ ...walk, cursor: first.pageInfo.nextCursor });
          expect(rest.nodes.map((n) => n.id)).toEqual(['T201']);
          expect(rest.edges.map((edge) => edge.fromId)).toEqual(['T101', 'T103']);
          const bounded = await traversal({ ...walk, cursor: first.pageInfo.nextCursor, limit: 1 });
          expect(bounded.truncated).toBe(true);
          expect(bounded.edges).toHaveLength(1);
          expect(rest.pageInfo.hasMore).toBe(false);
          expect((await traversal({ ...walk, maxDepth: 0 })).nodes).toEqual([]);
          await store.upsertSingleTask({ ...child, type: 'subtask' });
          expect((await read('workgraph.audit', scope)).hierarchy).toMatchObject({
            valid: false,
            violations: [{ taskId: 'T102', parentId: 'T100' }],
          });
          const otherChild = await store.loadSingleTask('T101');
          if (!otherChild) throw new Error('Fixture missing T101');
          await store.upsertSingleTask({ ...otherChild, type: 'subtask' });
          const invalid = tasksWorkGraphAuditResultSchema.parse(
            await read('workgraph.audit', scope),
          ).hierarchy;
          expect(invalid).toMatchObject({ valid: false, truncated: true });
          expect(invalid.violations).toHaveLength(1);
          await read('workgraph.audit', { ...scope, cursor: 'bad' }, 'E_INVALID_INPUT');
          await read('traverse', { ...scope, direction: 'none' }, 'E_INVALID_INPUT');
          await read('completion.list', { ...task, kind: 'bogus' }, 'E_INVALID_INPUT');
          await read('completion.explain', { ...task, since: 'bogus' }, 'E_INVALID_INPUT');
          for (const op of [
            'completion.list',
            'completion.explain',
            'traverse',
            'workgraph.audit',
          ]) {
            const params = op.startsWith('completion.')
              ? { taskId: 'T999' }
              : { rootId: 'T999', ...(op === 'traverse' && { direction: 'descendants' }) };
            await read(op, params, 'E_NOT_FOUND');
            await read(op, { ...params, limit: -1 }, 'E_INVALID_INPUT');
          }
        } finally {
          vi.mocked(getProjectRoot).mockReturnValue('/mock/project');
          await http.close();
        }
      });
    });

    it('tasks.tree WorkGraph contract scopes real dispatch and MCP pages to one root', async () => {
      await withContainmentFixture(async (root) => {
        vi.mocked(getProjectRoot).mockReturnValue(root);
        try {
          const gateway = createGatewayHandler({ handlers: new Map([['tasks', handler]]) });
          const query = (params: Record<string, unknown>) =>
            gateway.handle({
              gateway: 'query',
              domain: 'tasks',
              operation: 'tree',
              params,
              source: 'http',
              requestId: 'T15134',
            });
          const page = async (params: Record<string, unknown>) => {
            const response = await query(params);
            expect(response.success).toBe(true);
            return tasksTreeResultSchema.parse(response.data);
          };
          const params = { rootId: 'T100', maxDepth: 1, limit: 1 };
          const first = await page(params);
          expect(first).toMatchObject({
            rootId: 'T100',
            nodes: [{ id: 'T101', depth: 1 }],
            edges: [{ fromId: 'T100', toId: 'T101', kind: 'contains' }],
            pageInfo: { hasMore: true, nextCursor: expect.any(String) },
          });
          expect(await page({ ...params, cursor: first.pageInfo.nextCursor })).toMatchObject({
            nodes: [{ id: 'T102', depth: 1 }],
            pageInfo: { hasMore: false },
          });
          expect((await page({ rootId: 'T100' })).nodes.map((n) => n.id)).toEqual([
            'T101',
            'T102',
            'T103',
          ]);
          expect((await page({ rootId: 'T100', maxDepth: 0 })).nodes).toEqual([]);
          const tool = await callTool(gateway, 'cleo_tasks_tree', params);
          expect(JSON.parse(tool.content[0].text).data).toEqual(first);
          for (const bad of [
            {},
            { taskId: 'T100' },
            { rootId: ' ' },
            { rootId: 'T999' },
            { ...params, maxDepth: -1 },
            { ...params, limit: 0 },
            { ...params, limit: 501 },
            { ...params, cursor: '' },
          ]) {
            expect(await query(bad)).toMatchObject({ success: false });
          }
          expect(await taskTree(root, 'T100')).toMatchObject({
            success: true,
            data: { tree: expect.any(Array) },
          });
        } finally {
          vi.mocked(getProjectRoot).mockReturnValue('/mock/project');
        }
      });
    });

    it('blockers - delegates to taskBlockers', async () => {
      vi.mocked(taskBlockers).mockResolvedValue({
        success: true,
        data: { blockedTasks: [], criticalBlockers: [], summary: '', total: 0, limit: 10 },
      });

      const result = await handler.query('blockers', { analyze: true });

      expect(result.success).toBe(true);
      expect(taskBlockers).toHaveBeenCalledWith('/mock/project', { analyze: true });
    });

    it('depends - delegates to taskDepends', async () => {
      vi.mocked(taskDepends).mockResolvedValue({
        success: true,
        data: { taskId: 'T001', upstream: [], downstream: [] },
      });

      const result = await handler.query('depends', { taskId: 'T001', direction: 'both' });

      expect(result.success).toBe(true);
      expect(taskDepends).toHaveBeenCalledWith('/mock/project', 'T001', 'both', undefined);
    });

    it('analyze - delegates to taskAnalyze', async () => {
      vi.mocked(taskAnalyze).mockResolvedValue({
        success: true,
        data: {
          recommended: null,
          bottlenecks: [],
          tiers: { critical: [], high: [], normal: [] },
          metrics: { totalTasks: 0, actionable: 0, blocked: 0, avgLeverage: 0 },
          tierLimit: 10,
        },
      });

      const result = await handler.query('analyze', { taskId: 'T001' });

      expect(result.success).toBe(true);
      expect(taskAnalyze).toHaveBeenCalledWith('/mock/project', 'T001', { tierLimit: undefined });
    });

    it('next - delegates to taskNext', async () => {
      vi.mocked(taskNext).mockResolvedValue({
        success: true,
        data: { suggestions: [], totalCandidates: 0 },
      });

      const result = await handler.query('next', { count: 5 });

      expect(result.success).toBe(true);
      expect(taskNext).toHaveBeenCalledWith('/mock/project', { count: 5 });
    });

    it('relates - delegates to taskRelates', async () => {
      vi.mocked(taskRelates).mockResolvedValue({
        success: true,
        data: { taskId: 'T001', direction: 'both', relations: [], count: 0 },
      });

      const result = await handler.query('relates', { taskId: 'T001' });

      expect(result.success).toBe(true);
      expect(taskRelates).toHaveBeenCalledWith('/mock/project', 'T001', {
        direction: undefined,
        type: undefined,
        includeDependencies: undefined,
      });
    });

    it('relates - delegates type/direction filters and dependency visibility', async () => {
      vi.mocked(taskRelates).mockResolvedValue({
        success: true,
        data: {
          taskId: 'T001',
          direction: 'in',
          relations: [
            {
              taskId: 'T002',
              type: 'depends',
              direction: 'in',
              source: 'dependency',
              ready: false,
              status: 'pending',
            },
          ],
          count: 1,
        },
      });

      const result = await handler.query('relates', {
        taskId: 'T001',
        direction: 'in',
        type: 'depends',
        includeDependencies: true,
      });

      expect(result.success).toBe(true);
      expect(taskRelates).toHaveBeenCalledWith('/mock/project', 'T001', {
        direction: 'in',
        type: 'depends',
        includeDependencies: true,
      });
      expect(result.data).toMatchObject({ count: 1, relations: [{ ready: false }] });
    });

    it('complexity.estimate - delegates to taskComplexityEstimate', async () => {
      vi.mocked(taskComplexityEstimate).mockResolvedValue({
        success: true,
        data: {
          size: 'small',
          score: 3,
          factors: [],
          dependencyDepth: 0,
          subtaskCount: 0,
          fileCount: 0,
        },
      });

      const result = await handler.query('complexity.estimate', { taskId: 'T001' });

      expect(result.success).toBe(true);
      expect(taskComplexityEstimate).toHaveBeenCalledWith('/mock/project', { taskId: 'T001' });
    });

    it('current - delegates to taskCurrentGet', async () => {
      vi.mocked(taskCurrentGet).mockResolvedValue({
        success: true,
        data: { currentTask: 'T001', currentPhase: null },
      });

      const result = await handler.query('current');

      expect(result.success).toBe(true);
      expect(taskCurrentGet).toHaveBeenCalledWith('/mock/project');
    });

    it('unsupported operation returns error', async () => {
      const result = await handler.query('nonexistent');

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_OPERATION');
    });

    it('handles engine exceptions gracefully', async () => {
      vi.mocked(taskShowOperation).mockRejectedValue(new Error('Connection failed'));

      const result = await handler.query('show', { taskId: 'T001' });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INTERNAL');
      expect(result.error?.message).toBe('Connection failed');
    });
  });

  // -----------------------------------------------------------------------
  // Mutate operations
  // -----------------------------------------------------------------------

  describe('saga reconciliation dispatch identity', () => {
    it('passes only the saga result and operation to the shared result adapter', async () => {
      const data = {
        total: 0,
        closed: 0,
        noOp: 0,
        blocked: 0,
        pending: 0,
        errors: 0,
        dryRun: true,
        entries: [],
      };
      vi.mocked(reconcileSaga).mockResolvedValue({ success: true, data });
      const adapter = vi.spyOn(typedAdapter, 'wrapCoreResult');
      try {
        const response = await handler.mutate('saga.reconcile', { sagaId: 'SG-1', dryRun: true });
        expect(reconcileSaga).toHaveBeenCalledWith('/mock/project', {
          sagaId: 'SG-1',
          dryRun: true,
        });
        expect(response.success).toBe(true);
        expect(response.data).toEqual(data);
        expect(adapter).toHaveBeenCalledTimes(1);
        // Requirement operation names are not saga fallback data or positional arguments.
        expect(adapter).toHaveBeenCalledWith({ success: true, data }, 'saga.reconcile');
      } finally {
        adapter.mockRestore();
      }
    });

    it('preserves a real saga service error without converting it into a requirement response', async () => {
      vi.mocked(reconcileSaga).mockResolvedValue({
        success: false,
        error: { code: 'E_RECONCILE_FAILED', message: 'Explicit saga read failure' },
      });
      const response = await handler.mutate('saga.reconcile', { sagaId: 'SG-2', dryRun: true });
      expect(response.success).toBe(false);
      expect(response.error).toMatchObject({
        code: 'E_RECONCILE_FAILED',
        message: 'Explicit saga read failure',
      });
    });
  });

  describe('mutate', () => {
    it('add - delegates to addTaskWithSessionScope', async () => {
      const mockTask = {
        task: {
          id: 'T001',
          title: 'New Task',
          description: 'Desc',
          status: 'pending',
          priority: 'medium',
          createdAt: '2026-01-01',
          updatedAt: null,
        },
        duplicate: false,
      };
      vi.mocked(addTaskWithSessionScope).mockResolvedValue({ success: true, data: mockTask });

      const result = await handler.mutate('add', { title: 'New Task', description: 'Desc' });

      expect(result.success).toBe(true);
      expect(addTaskWithSessionScope).toHaveBeenCalledWith(
        '/mock/project',
        expect.objectContaining({ title: 'New Task' }),
      );
    });

    it('add - forwards parent param to engine (ADR-057 D2 canonical wire field)', async () => {
      const mockTask = {
        task: {
          id: 'T002',
          title: 'Child Task',
          description: 'Desc',
          status: 'pending',
          priority: 'medium',
          createdAt: '2026-01-01',
          updatedAt: null,
        },
        duplicate: false,
      };
      vi.mocked(addTaskWithSessionScope).mockResolvedValue({ success: true, data: mockTask });

      const result = await handler.mutate('add', {
        title: 'Child Task',
        description: 'Desc',
        parent: 'T001',
      });

      expect(result.success).toBe(true);
      expect(addTaskWithSessionScope).toHaveBeenCalledWith(
        '/mock/project',
        expect.objectContaining({
          title: 'Child Task',
          parent: 'T001',
        }),
      );
    });

    it('add - uses parent canonical wire field for parent task ID', async () => {
      const mockTask = {
        task: {
          id: 'T002',
          title: 'Child Task',
          description: '',
          status: 'pending',
          priority: 'medium',
          createdAt: '2026-01-01',
          updatedAt: null,
        },
        duplicate: false,
      };
      vi.mocked(addTaskWithSessionScope).mockResolvedValue({ success: true, data: mockTask });

      const result = await handler.mutate('add', {
        title: 'Child Task',
        parent: 'T100',
      });

      expect(result.success).toBe(true);
      expect(addTaskWithSessionScope).toHaveBeenCalledWith(
        '/mock/project',
        expect.objectContaining({
          parent: 'T100',
        }),
      );
    });

    it('add - passes description: undefined to core when no description provided (FIX-2.5 regression)', async () => {
      const mockTask = {
        task: {
          id: 'T003',
          title: 'Same',
          description: '',
          status: 'pending',
          priority: 'medium',
          createdAt: '2026-01-01',
          updatedAt: null,
        },
        duplicate: false,
      };
      vi.mocked(addTaskWithSessionScope).mockResolvedValue({ success: true, data: mockTask });

      await handler.mutate('add', { title: 'Same' });

      expect(addTaskWithSessionScope).toHaveBeenCalledWith(
        '/mock/project',
        expect.objectContaining({
          description: undefined,
        }),
      );
    });

    it('add - does NOT fall back to title when description is absent (FIX-2.5 regression)', async () => {
      const mockTask = {
        task: {
          id: 'T004',
          title: 'TitleOnly',
          description: '',
          status: 'pending',
          priority: 'medium',
          createdAt: '2026-01-01',
          updatedAt: null,
        },
        duplicate: false,
      };
      vi.mocked(addTaskWithSessionScope).mockResolvedValue({ success: true, data: mockTask });

      await handler.mutate('add', { title: 'TitleOnly' });

      const call = vi.mocked(addTaskWithSessionScope).mock.calls[0];
      const options = call[1] as Record<string, unknown>;
      expect(options.description).toBeUndefined();
      expect(options.description).not.toBe('TitleOnly');
    });

    it('add - forwards provided description to core unchanged (FIX-2.5 regression)', async () => {
      const mockTask = {
        task: {
          id: 'T005',
          title: 'X',
          description: 'Y',
          status: 'pending',
          priority: 'medium',
          createdAt: '2026-01-01',
          updatedAt: null,
        },
        duplicate: false,
      };
      vi.mocked(addTaskWithSessionScope).mockResolvedValue({ success: true, data: mockTask });

      await handler.mutate('add', { title: 'X', description: 'Y' });

      expect(addTaskWithSessionScope).toHaveBeenCalledWith(
        '/mock/project',
        expect.objectContaining({
          description: 'Y',
        }),
      );
    });

    it('update - delegates to taskUpdate', async () => {
      vi.mocked(taskUpdate).mockResolvedValue({
        success: true,
        data: {
          task: {
            id: 'T001',
            title: 'Updated',
            description: 'test',
            status: 'pending',
            priority: 'medium',
            createdAt: '2026-01-01',
            updatedAt: null,
          },
        },
      });

      const result = await handler.mutate('update', { taskId: 'T001', title: 'Updated' });

      expect(result.success).toBe(true);
      expect(taskUpdate).toHaveBeenCalledWith(
        '/mock/project',
        'T001',
        expect.objectContaining({ title: 'Updated' }),
      );
    });

    it('update - forwards parent param to engine (ADR-057 D2 canonical wire field)', async () => {
      vi.mocked(taskUpdate).mockResolvedValue({
        success: true,
        data: {
          task: {
            id: 'T001',
            title: 'Test',
            description: 'test',
            status: 'pending',
            priority: 'medium',
            createdAt: '2026-01-01',
            updatedAt: null,
          },
        },
      });

      const result = await handler.mutate('update', { taskId: 'T001', parent: 'T002' });

      expect(result.success).toBe(true);
      expect(taskUpdate).toHaveBeenCalledWith(
        '/mock/project',
        'T001',
        expect.objectContaining({
          parent: 'T002',
        }),
      );
    });

    it('update - forwards blockedBy param to engine (gh#1106 — was dropped, only clear was wired)', async () => {
      vi.mocked(taskUpdate).mockResolvedValue({
        success: true,
        data: {
          task: {
            id: 'T001',
            title: 'Test',
            description: 'test',
            status: 'pending',
            priority: 'medium',
            createdAt: '2026-01-01',
            updatedAt: null,
          },
        },
      });

      const result = await handler.mutate('update', {
        taskId: 'T001',
        blockedBy: 'waiting on cloud creds',
      });

      expect(result.success).toBe(true);
      expect(taskUpdate).toHaveBeenCalledWith(
        '/mock/project',
        'T001',
        expect.objectContaining({
          blockedBy: 'waiting on cloud creds',
        }),
      );
    });

    it('complete - delegates to taskCompleteStrict', async () => {
      vi.mocked(completeTaskStrict).mockResolvedValue({
        success: true,
        data: {
          task: {
            id: 'T001',
            title: 'Test',
            description: 'test',
            status: 'done',
            priority: 'medium',
            createdAt: '2026-01-01',
            updatedAt: null,
          },
        },
      });

      const result = await handler.mutate('complete', { taskId: 'T001', notes: 'Done' });

      expect(result.success).toBe(true);
      await awaitBackgroundOps();
      // The core completion path owns correlation, including merge-close. Do not enqueue it twice.
      expect(trackTaskMemoryOutcome).not.toHaveBeenCalled();
      // T832/ADR-051: completeTaskStrict no longer accepts the force parameter.
      // T1632: notes/overrideReason/acknowledgeRisk passed as options object.
      // T10509: waiveAc/waiveReason (AC-coverage gate waiver).
      // T10538: cancelledChildWaiverReason (cancelled-child waiver, agent-trust).
      expect(completeTaskStrict).toHaveBeenCalledWith('/mock/project', 'T001', {
        notes: 'Done',
        overrideReason: undefined,
        acknowledgeRisk: undefined,
        waiveAc: undefined,
        waiveReason: undefined,
        cancelledChildWaiverReason: undefined,
      });
    });

    it('complete - rejects --force with E_FLAG_REMOVED (T832/ADR-051)', async () => {
      const result = await handler.mutate('complete', {
        taskId: 'T001',
        notes: 'Forced',
        force: true,
      });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_FLAG_REMOVED');
      expect(completeTaskStrict).not.toHaveBeenCalled();
    });

    it('complete - propagates a strict enforcement rejection (E_EVIDENCE_STALE)', async () => {
      vi.mocked(completeTaskStrict).mockResolvedValue({
        success: false,
        error: {
          code: 'E_EVIDENCE_STALE',
          message: "Task T001 evidence is stale. Gate 'implemented': file changed",
          details: {
            taskId: 'T001',
            staleGates: [{ gate: 'implemented', failures: ['file changed'] }],
          },
          fix: "Re-capture evidence for the stale gates via 'cleo verify T001 --gate <gate> --evidence <updated>' then retry 'cleo complete T001'. See ADR-051.",
        },
      });

      const result = await handler.mutate('complete', { taskId: 'T001' });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_EVIDENCE_STALE');
      await awaitBackgroundOps();
      expect(trackTaskMemoryOutcome).not.toHaveBeenCalled();
      // T832/ADR-051: force parameter removed from completeTaskStrict signature.
      // T1632: notes/overrideReason/acknowledgeRisk now passed as options object.
      expect(completeTaskStrict).toHaveBeenCalledWith('/mock/project', 'T001', {
        notes: undefined,
        overrideReason: undefined,
        acknowledgeRisk: undefined,
      });
    });

    it('update - forwards pipelineStage to engine (T832 / T834)', async () => {
      vi.mocked(taskUpdate).mockResolvedValue({
        success: true,
        data: {
          task: {
            id: 'T500',
            title: 'Test',
            description: 'test',
            status: 'active',
            priority: 'medium',
            createdAt: '2026-01-01',
            updatedAt: null,
            pipelineStage: 'consensus',
          },
          changes: ['pipelineStage'],
        },
      });

      const result = await handler.mutate('update', {
        taskId: 'T500',
        pipelineStage: 'consensus',
      });

      expect(result.success).toBe(true);
      expect(taskUpdate).toHaveBeenCalledWith(
        '/mock/project',
        'T500',
        expect.objectContaining({ pipelineStage: 'consensus' }),
      );
    });

    it('update - forwards files to engine (T1014 — parity with add)', async () => {
      vi.mocked(taskUpdate).mockResolvedValue({
        success: true,
        data: {
          task: {
            id: 'T1014',
            title: 'Fix update --files',
            description: 'test',
            status: 'active',
            priority: 'medium',
            createdAt: '2026-01-01',
            updatedAt: null,
            files: ['packages/core/src/memory/brain-retrieval.ts'],
          },
          changes: ['files'],
        },
      });

      const result = await handler.mutate('update', {
        taskId: 'T1014',
        files: ['packages/core/src/memory/brain-retrieval.ts'],
      });

      expect(result.success).toBe(true);
      expect(taskUpdate).toHaveBeenCalledWith(
        '/mock/project',
        'T1014',
        expect.objectContaining({
          files: ['packages/core/src/memory/brain-retrieval.ts'],
        }),
      );
    });

    it('delete - delegates to taskDelete', async () => {
      vi.mocked(taskDelete).mockResolvedValue({
        success: true,
        data: {
          deletedTask: {
            id: 'T001',
            title: 'Test',
            description: 'test',
            status: 'pending',
            priority: 'medium',
            createdAt: '2026-01-01',
            updatedAt: null,
          },
          deleted: true,
        },
      });

      const result = await handler.mutate('delete', { taskId: 'T001', force: true });

      expect(result.success).toBe(true);
      expect(taskDelete).toHaveBeenCalledWith('/mock/project', 'T001', true, undefined);
    });

    // -------------------------------------------------------------------
    // cancel — T9947 regression lock
    //
    // Two bugs reported against `cleo cancel`:
    //   1. `cleo update <taskId> --status cancelled` returned E_NOT_INITIALIZED on
    //      tasks whose verification gates had never been initialized (closed by
    //      T9838-D — `taskUpdate` wrapper now surfaces real CleoError codes via
    //      cleoErrorToEngineResult).
    //   2. `cleo cancel <taskId>` was in `--help` output but invoking it returned
    //      E_NOT_FOUND because the `cancel` operation was not reachable through
    //      the dispatch registry.
    //
    // These tests lock both fixes in place against the TasksHandler:
    //   - The 'cancel' op is dispatch-routable (handler.mutate('cancel', ...) returns
    //     a real envelope rather than E_UNKNOWN_OPERATION).
    //   - The cancel handler delegates to `taskCancel(projectRoot, taskId, options)`.
    //   - `--reason` is forwarded to the engine.
    // -------------------------------------------------------------------
    it('cancel - delegates to taskCancel (T9947 regression lock)', async () => {
      vi.mocked(taskCancel).mockResolvedValue({
        success: true,
        data: {
          task: 'T001',
          cancelled: true,
          cancelledAt: '2026-05-24T00:00:00.000Z',
        },
      });

      const result = await handler.mutate('cancel', { taskId: 'T001' });

      expect(result.success).toBe(true);
      expect(taskCancel).toHaveBeenCalledWith('/mock/project', 'T001', {
        reason: undefined,
        children: undefined,
        reparentTo: undefined,
        force: undefined,
        cascadeThreshold: undefined,
        allowCascade: undefined,
      });
    });

    it('cancel - forwards --reason to engine (T9947)', async () => {
      vi.mocked(taskCancel).mockResolvedValue({
        success: true,
        data: {
          task: 'T002',
          cancelled: true,
          reason: 'Superseded by T003',
          cancelledAt: '2026-05-24T00:00:00.000Z',
        },
      });

      const result = await handler.mutate('cancel', {
        taskId: 'T002',
        reason: 'Superseded by T003',
      });

      expect(result.success).toBe(true);
      expect(taskCancel).toHaveBeenCalledWith('/mock/project', 'T002', {
        reason: 'Superseded by T003',
        children: undefined,
        reparentTo: undefined,
        force: undefined,
        cascadeThreshold: undefined,
        allowCascade: undefined,
      });
    });

    it('cancel - surfaces idempotent re-cancel (alreadyCancelled=true) (T9947 / T9838)', async () => {
      vi.mocked(taskCancel).mockResolvedValue({
        success: true,
        data: {
          task: 'T003',
          cancelled: true,
          cancelledAt: '2026-05-20T00:00:00.000Z',
          alreadyCancelled: true,
        },
      });

      const result = await handler.mutate('cancel', { taskId: 'T003' });

      expect(result.success).toBe(true);
      // The wrapped engine payload propagates the alreadyCancelled flag.
      expect((result.data as { alreadyCancelled?: boolean }).alreadyCancelled).toBe(true);
    });

    it('cancel - propagates engine error (E_INVALID_STATE for done task) (T9947)', async () => {
      vi.mocked(taskCancel).mockResolvedValue({
        success: false,
        error: {
          code: 'E_INVALID_STATE',
          message: 'Cannot cancel a completed task',
        },
      });

      const result = await handler.mutate('cancel', { taskId: 'T_DONE' });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_STATE');
    });

    it('archive - delegates to taskArchive', async () => {
      vi.mocked(taskArchive).mockResolvedValue({
        success: true,
        data: { archivedCount: 2, archivedTasks: [{ id: 'T001' }, { id: 'T002' }] },
      });

      const result = await handler.mutate('archive', {});

      expect(result.success).toBe(true);
      expect(taskArchive).toHaveBeenCalledWith('/mock/project', undefined, undefined, {
        taskIds: undefined,
        includeCancelled: undefined,
        dryRun: undefined,
      });
    });

    it('restore - delegates to taskRestore', async () => {
      vi.mocked(taskRestore).mockResolvedValue({
        success: true,
        data: { task: 'T001', restored: ['T001'], count: 1 },
      });

      const result = await handler.mutate('restore', { taskId: 'T001' });

      expect(result.success).toBe(true);
      expect(taskRestore).toHaveBeenCalledWith('/mock/project', 'T001', {
        cascade: undefined,
        notes: undefined,
      });
    });

    it('reparent - delegates to taskReparent', async () => {
      vi.mocked(taskReparent).mockResolvedValue({
        success: true,
        data: { task: 'T001', reparented: true, oldParent: null, newParent: 'T002' },
      });

      const result = await handler.mutate('reparent', { taskId: 'T001', newParentId: 'T002' });

      expect(result.success).toBe(true);
      expect(taskReparent).toHaveBeenCalledWith('/mock/project', 'T001', 'T002');
    });

    it('reorder - delegates to taskReorder', async () => {
      vi.mocked(taskReorder).mockResolvedValue({
        success: true,
        data: { task: 'T001', reordered: true, newPosition: 3, totalSiblings: 5 },
      });

      const result = await handler.mutate('reorder', { taskId: 'T001', position: 3 });

      expect(result.success).toBe(true);
      expect(taskReorder).toHaveBeenCalledWith('/mock/project', 'T001', 3);
    });

    it('relates.add - delegates to taskRelatesAdd', async () => {
      vi.mocked(taskRelatesAdd).mockResolvedValue({
        success: true,
        data: { from: 'T001', to: 'T002', type: 'blocks', added: true },
      });

      const result = await handler.mutate('relates.add', {
        taskId: 'T001',
        relatedId: 'T002',
        type: 'blocks',
      });

      expect(result.success).toBe(true);
      expect(taskRelatesAdd).toHaveBeenCalledWith(
        '/mock/project',
        'T001',
        'T002',
        'blocks',
        undefined,
      );
    });

    it('relates.add - returns error when params missing', async () => {
      const result = await handler.mutate('relates.add', { taskId: 'T001' });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_INPUT');
    });

    it('relates.remove - delegates to taskRelatesRemove', async () => {
      vi.mocked(taskRelatesRemove).mockResolvedValue({
        success: true,
        data: { from: 'T001', to: 'T002', removed: true },
      });

      const result = await handler.mutate('relates.remove', {
        taskId: 'T001',
        relatedId: 'T002',
      });

      expect(result.success).toBe(true);
      expect(taskRelatesRemove).toHaveBeenCalledWith('/mock/project', 'T001', 'T002', undefined);
    });

    it('relates.remove - returns error when relatedId missing', async () => {
      const result = await handler.mutate('relates.remove', { taskId: 'T001' });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_INPUT');
    });

    it('start - delegates to taskStart', async () => {
      vi.mocked(taskStart).mockResolvedValue({
        success: true,
        data: { taskId: 'T001', previousTask: null },
      });

      const result = await handler.mutate('start', { taskId: 'T001' });

      expect(result.success).toBe(true);
      expect(taskStart).toHaveBeenCalledWith('/mock/project', 'T001', {
        takeOver: false,
        forceClaim: false,
      });
    });

    it('start - forwards the claim overrides (T12502)', async () => {
      vi.mocked(taskStart).mockResolvedValue({
        success: true,
        data: { taskId: 'T001', previousTask: null },
      });

      await handler.mutate('start', { taskId: 'T001', takeOver: true });

      expect(taskStart).toHaveBeenCalledWith('/mock/project', 'T001', {
        takeOver: true,
        forceClaim: false,
      });
    });

    it('claim - forwards the lease params to taskClaim (T12502)', async () => {
      vi.mocked(taskClaim).mockResolvedValue({
        success: true,
        data: {
          taskId: 'T001',
          agentId: null,
          claim: {
            sessionId: 'ses-a',
            agentId: null,
            claimedAt: '2026-09-29T00:00:00.000Z',
            leaseExpiresAt: '2026-09-29T00:30:00.000Z',
          },
        },
      });

      const result = await handler.mutate('claim', { taskId: 'T001', renew: true });

      expect(result.success).toBe(true);
      expect(taskClaim).toHaveBeenCalledWith('/mock/project', { taskId: 'T001', renew: true });
    });

    it('stop - delegates to taskStop', async () => {
      vi.mocked(taskStop).mockResolvedValue({
        success: true,
        data: { cleared: true, previousTask: null },
      });

      const result = await handler.mutate('stop');

      expect(result.success).toBe(true);
      expect(taskStop).toHaveBeenCalledWith('/mock/project');
    });

    it('unsupported operation returns error', async () => {
      const result = await handler.mutate('nonexistent');

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_OPERATION');
    });

    it('handles engine exceptions gracefully', async () => {
      vi.mocked(addTaskWithSessionScope).mockRejectedValue(new Error('Disk full'));

      const result = await handler.mutate('add', { title: 'New Task' });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INTERNAL');
    });

    it('wraps engine error responses correctly', async () => {
      vi.mocked(taskShowOperation).mockResolvedValue({
        success: false,
        error: { code: 'E_NOT_FOUND', message: 'Task not found' },
      });

      const result = await handler.query('show', { taskId: 'T999' });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_NOT_FOUND');
      expect(result.error?.message).toBe('Task not found');
    });
  });
});

describe('typed requirement dispatch', () => {
  const handler = new TasksHandler();
  const gateJson = JSON.stringify({
    kind: 'test',
    command: 'node',
    args: ['missing-harness.mjs'],
    expect: 'exit0',
    description: 'The task harness must pass',
    req: 'PARTNER-121',
    timeoutMs: 1800000,
  });
  beforeEach(() => vi.clearAllMocks());

  it('declares all existing requirement CLI operations in the canonical registry', () => {
    for (const [gateway, operation] of [
      ['mutate', 'req.add'],
      ['query', 'req.list'],
      ['query', 'req.migrate.preview'],
      ['mutate', 'req.migrate'],
    ]) {
      expect(
        OPERATIONS.find(
          (op) => op.domain === 'tasks' && op.gateway === gateway && op.operation === operation,
        ),
      ).toBeDefined();
    }
  });

  it('keeps requirement operation gateway inference unambiguous', () => {
    const operations = OPERATIONS.filter(
      (operation) => operation.domain === 'tasks' && operation.operation.startsWith('req.'),
    );
    expect(new Set(operations.map((operation) => operation.operation)).size).toBe(
      operations.length,
    );
    // T12988 + T14200: req.add, req.replace, req.move, req.list, req.migrate.preview, req.migrate.
    expect(operations).toHaveLength(6);
  });

  it('parses a validated gate and delegates creation without executing it', async () => {
    const gate = parseGateJson(gateJson);
    vi.mocked(reqAdd).mockResolvedValue({ task: { id: 'T121', acceptance: [gate] } });
    const result = await handler.mutate('req.add', { taskId: 'T121', gate: gateJson });
    expect(result.success).toBe(true);
    expect(reqAdd).toHaveBeenCalledWith('/mock/project', 'T121', gate);
    expect(result.data).toEqual({ task: { id: 'T121', acceptance: [gate] } });
  });

  it.each([
    '{bad JSON',
    '{"kind":"test"}',
    '{"kind":"manual","description":"Review","prompt":"Approve?","unsupported":true}',
  ])('rejects malformed gates before delegating: %s', async (gate) => {
    const result = await handler.mutate('req.add', { taskId: 'T121', gate });
    expect(result.success).toBe(false);
    expect(result.error?.code).not.toBe('E_INVALID_OPERATION');
    expect(reqAdd).not.toHaveBeenCalled();
  });

  it('delegates requirement listing and preserves returned identities', async () => {
    const data = {
      taskId: 'T121',
      gates: [
        {
          index: 2,
          req: 'PARTNER-121',
          kind: 'test' as const,
          description: 'Harness',
          advisory: false,
        },
      ],
    };
    vi.mocked(reqList).mockResolvedValue(data);
    const result = await handler.query('req.list', { taskId: 'T121' });
    expect(result.success).toBe(true);
    expect(result.data).toEqual(data);
    expect(reqList).toHaveBeenCalledWith('/mock/project', 'T121');
  });

  it('keeps migration query read-only and requires explicit apply for mutation', async () => {
    vi.mocked(reqMigrate).mockResolvedValue({ proposals: [] });
    expect(
      (await handler.query('req.migrate.preview', { taskId: 'T121', apply: false })).success,
    ).toBe(true);
    expect(reqMigrate).toHaveBeenLastCalledWith('/mock/project', 'T121', false);
    expect((await handler.mutate('req.migrate', { taskId: 'T121', apply: true })).success).toBe(
      true,
    );
    expect(reqMigrate).toHaveBeenLastCalledWith('/mock/project', 'T121', true);
    vi.mocked(reqMigrate).mockClear();
    expect(
      (await handler.query('req.migrate.preview', { taskId: 'T121', apply: true })).success,
    ).toBe(false);
    expect((await handler.mutate('req.migrate', { taskId: 'T121', apply: false })).success).toBe(
      false,
    );
    expect(reqMigrate).not.toHaveBeenCalled();
  });

  it('surfaces service failures rather than returning an empty requirement list', async () => {
    vi.mocked(reqList).mockRejectedValue(new Error('injected diagnostic read failure'));
    const result = await handler.query('req.list', { taskId: 'T121' });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('injected diagnostic read failure');
  });
});
