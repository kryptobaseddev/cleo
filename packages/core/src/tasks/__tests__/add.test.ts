/**
 * Tests for task creation (add).
 * @task T4460
 * @epic T4454
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { AcceptanceGate, Task, TasksAddParams } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setConfigValue } from '../../config.js';
import { CleoError } from '../../errors.js';
import {
  createTestDb,
  seedLegacyTextAcceptance,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb, resetDbState } from '../../store/sqlite.js';
import {
  addTask,
  findRecentDuplicate,
  getNextPosition,
  getTaskDepth,
  inferTaskType,
  normalizeAcceptance,
  validateLabels,
  validateParent,
  validatePhaseFormat,
  validatePriority,
  validateSize,
  validateStatus,
  validateTaskType,
  validateTitle,
} from '../add.js';
import { tasksAddOp } from '../ops.js';
import { reqAdd } from '../req.js';
import { addTaskWithSessionScope } from '../session-scope.js';

describe('normalizeAcceptance', () => {
  it('trims acceptance arrays and drops empty entries', () => {
    expect(normalizeAcceptance([' first ', '', '  ', 'second'])).toEqual(['first', 'second']);
    expect(normalizeAcceptance(undefined)).toBeUndefined();
    expect(normalizeAcceptance([' ', ''])).toEqual([]);
    expect(normalizeAcceptance([])).toEqual([]);
    expect(normalizeAcceptance([' literal a|b ', "mode: 'a'|'b'"])).toEqual([
      'literal a|b',
      "mode: 'a'|'b'",
    ]);
  });
});

describe('validateTitle — tasks/add', () => {
  it('accepts valid titles', () => {
    expect(() => validateTitle('Implement auth')).not.toThrow();
    expect(() => validateTitle('Fix bug #123')).not.toThrow();
  });

  it('rejects empty titles', () => {
    expect(() => validateTitle('')).toThrow('title is required');
    expect(() => validateTitle('   ')).toThrow('title is required');
  });

  it('rejects titles over 200 characters', () => {
    expect(() => validateTitle('a'.repeat(201))).toThrow('200 characters');
  });
});

describe('validateStatus', () => {
  it('accepts valid statuses', () => {
    expect(() => validateStatus('pending')).not.toThrow();
    expect(() => validateStatus('active')).not.toThrow();
    expect(() => validateStatus('done')).not.toThrow();
  });

  it('rejects invalid statuses', () => {
    expect(() => validateStatus('invalid')).toThrow('Invalid status');
  });
});

describe('validatePriority — tasks/add', () => {
  it('accepts valid priorities', () => {
    expect(() => validatePriority('critical')).not.toThrow();
    expect(() => validatePriority('low')).not.toThrow();
  });

  it('rejects invalid priorities', () => {
    expect(() => validatePriority('urgent')).toThrow('Invalid priority');
  });
});

describe('validateTaskType', () => {
  it('accepts saga, epic, task, subtask', () => {
    expect(() => validateTaskType('saga')).not.toThrow();
    expect(() => validateTaskType('epic')).not.toThrow();
    expect(() => validateTaskType('task')).not.toThrow();
    expect(() => validateTaskType('subtask')).not.toThrow();
  });

  it('rejects invalid types', () => {
    expect(() => validateTaskType('story')).toThrow('Invalid task type');
  });
});

describe('validateSize', () => {
  it('accepts small, medium, large', () => {
    expect(() => validateSize('small')).not.toThrow();
    expect(() => validateSize('medium')).not.toThrow();
    expect(() => validateSize('large')).not.toThrow();
  });

  it('rejects invalid sizes', () => {
    expect(() => validateSize('xl')).toThrow('Invalid size');
  });
});

describe('validateLabels', () => {
  it('accepts valid labels', () => {
    expect(() => validateLabels(['bug', 'v0.5.0', 'security'])).not.toThrow();
  });

  it('rejects invalid label format', () => {
    expect(() => validateLabels(['UPPERCASE'])).toThrow('Invalid label format');
    expect(() => validateLabels(['has space'])).toThrow('Invalid label format');
  });

  // T9824 — uppercase task-ID-shaped labels are canonical per ADR-073 and
  // MUST be accepted so agents can tag tasks with their parent task ID.
  it('accepts uppercase task-ID-shaped labels (T9824 / ADR-073)', () => {
    expect(() => validateLabels(['T9813'])).not.toThrow();
    expect(() => validateLabels(['T9813', 'T9814'])).not.toThrow();
    expect(() => validateLabels(['T123'])).not.toThrow();
    expect(() => validateLabels(['T99999'])).not.toThrow();
    // Mixed: task-ID labels alongside conventional lowercase labels
    expect(() => validateLabels(['T9813', 'bug', 'security'])).not.toThrow();
  });

  it('still rejects malformed task-ID-like labels (T9824)', () => {
    // Lowercase 't' is not a canonical task-ID prefix — must remain rejected
    expect(() => validateLabels(['t9813'])).not.toThrow(); // already matches lowercase rule
    // Too few digits (< 3) — not a real task ID shape
    expect(() => validateLabels(['T1'])).toThrow('Invalid label format');
    expect(() => validateLabels(['T12'])).toThrow('Invalid label format');
    // Wrong shape — still rejected
    expect(() => validateLabels(['T9813x'])).toThrow('Invalid label format');
    expect(() => validateLabels(['XT9813'])).toThrow('Invalid label format');
  });
});

describe('validatePhaseFormat', () => {
  it('accepts valid phase slugs', () => {
    expect(() => validatePhaseFormat('testing')).not.toThrow();
    expect(() => validatePhaseFormat('phase-1')).not.toThrow();
  });

  it('rejects invalid formats', () => {
    expect(() => validatePhaseFormat('Phase1')).toThrow('Invalid phase format');
    expect(() => validatePhaseFormat('123')).toThrow('Invalid phase format');
  });
});

describe('inferTaskType', () => {
  it('returns task for root level', () => {
    expect(inferTaskType(null, [])).toBe('task');
  });

  it('returns task for epic parent', () => {
    const tasks = [{ id: 'T001', type: 'epic' }] as Task[];
    expect(inferTaskType('T001', tasks)).toBe('task');
  });

  it('returns subtask for task parent', () => {
    const tasks = [{ id: 'T001', type: 'task' }] as Task[];
    expect(inferTaskType('T001', tasks)).toBe('subtask');
  });
});

describe('getTaskDepth', () => {
  it('returns 0 for root tasks', () => {
    const tasks = [{ id: 'T001', parentId: null }] as Task[];
    expect(getTaskDepth('T001', tasks)).toBe(0);
  });

  it('returns correct depth for nested tasks', () => {
    const tasks = [
      { id: 'T001', parentId: null },
      { id: 'T002', parentId: 'T001' },
      { id: 'T003', parentId: 'T002' },
    ] as Task[];
    expect(getTaskDepth('T003', tasks)).toBe(2);
  });
});

describe('getNextPosition', () => {
  it('returns 1 for empty parent', () => {
    expect(getNextPosition(null, [])).toBe(1);
  });

  it('returns max + 1', () => {
    const tasks = [
      { id: 'T001', parentId: 'T000', position: 1 },
      { id: 'T002', parentId: 'T000', position: 3 },
    ] as Task[];
    expect(getNextPosition('T000', tasks)).toBe(4);
  });
});

describe('validateParent', () => {
  it('throws if parent not found', () => {
    expect(() => validateParent('T999', [])).toThrow('Parent task not found');
  });

  it('throws if parent is subtask', () => {
    const tasks = [{ id: 'T001', type: 'subtask' }] as Task[];
    expect(() => validateParent('T001', tasks)).toThrow('subtasks cannot have children');
  });
});

describe('findRecentDuplicate', () => {
  it('returns null when no duplicate', () => {
    expect(findRecentDuplicate('New task', undefined, [])).toBeNull();
  });

  it('detects recent duplicate by title', () => {
    const now = new Date().toISOString();
    const tasks = [{ id: 'T001', title: 'Test task', createdAt: now }] as Task[];
    expect(findRecentDuplicate('Test task', undefined, tasks))?.toEqual(
      expect.objectContaining({ id: 'T001' }),
    );
  });

  it('ignores old tasks outside window', () => {
    const old = new Date(Date.now() - 120000).toISOString();
    const tasks = [{ id: 'T001', title: 'Test task', createdAt: old }] as Task[];
    expect(findRecentDuplicate('Test task', undefined, tasks, 60)).toBeNull();
  });
});

describe('addTask (integration)', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;

  beforeEach(async () => {
    env = await createTestDb();
    accessor = env.accessor;
    // Pin CLEO_DIR to the test cleoDir so concurrent workers cannot contaminate the path
    process.env['CLEO_DIR'] = env.cleoDir;
  });

  afterEach(async () => {
    delete process.env['CLEO_DIR'];
    resetDbState();
    await env.cleanup();
  });

  it('says on creation what closing a research task will need, and nothing for a work task (T16529)', async () => {
    const add = (title: string, kind: 'research' | 'spike' | 'work') =>
      addTask(
        {
          title,
          description: `${title} in full`,
          acceptance: ['Report the findings'],
          kind,
          skipContainmentInvariant: true,
        },
        env.tempDir,
        accessor,
      );
    for (const kind of ['research', 'spike'] as const) {
      const { task, warnings } = await add(`Compare two ${kind} stores`, kind);
      const note = warnings?.find((line) => line.startsWith(`To close ${task.id} without code`));
      expect(note).toContain(`--linked-task ${task.id}`);
      expect(note).toContain('## Question, ## Findings, ## Sources');
    }
    const work = await add('Build the export button', 'work');
    expect(work.warnings?.join(' ') ?? '').not.toContain('To close');
  });

  it.each([
    '["valid", 1]',
    '["valid", null]',
    '["valid", false]',
    '["valid", {}]',
    '["valid", []]',
  ])('rejects invalid acceptance before saving any task: %s', async (raw) => {
    await expect(
      addTask(
        {
          title: 'Invalid acceptance fixture',
          description: 'No partial criteria or task may survive',
          acceptance: JSON.parse(raw),
          skipContainmentInvariant: true,
        },
        env.tempDir,
        accessor,
      ),
    ).rejects.toMatchObject({ code: ExitCode.VALIDATION_ERROR });
    expect((await accessor.queryTasks({})).tasks).toEqual([]);
    expect(await accessor.getAcRows('T001')).toEqual([]);
  });

  it.each([
    'engine',
    'operation',
  ] as const)('forwards creation waiver through the %s entry point', async (entryPoint) => {
    const params: TasksAddParams = {
      title: 'Entry point waiver fixture',
      description: 'Preserve original reason through public creation inputs',
      type: 'saga',
      priority: 'critical',
      dependsWaiver: 'Critical restoration without prerequisite work',
    };
    if (entryPoint === 'engine') {
      const result = await addTaskWithSessionScope(env.tempDir, params);
      expect(result.success).toBe(true);
    } else {
      await tasksAddOp(env.tempDir, params);
    }
    const entries = await accessor.queryAuditLog({ actions: ['task_created'] });
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0]!.detailsJson!)).toMatchObject({
      dependsWaiver: params.dependsWaiver,
    });
    expect((await accessor.queryTasks({})).tasks[0]?.priority).toBe('critical');
  });

  it.each([
    'engine',
    'operation',
  ] as const)('rejects critical creation without dependencies or a waiver through %s', async (entryPoint) => {
    const input: TasksAddParams = {
      title: 'Critical policy fixture',
      description: 'Canonical input must enforce dependency policy',
      type: 'saga',
      priority: 'critical',
    };
    if (entryPoint === 'engine') {
      const result = await addTaskWithSessionScope(env.tempDir, input);
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('declare at least one dependency');
    } else {
      await expect(tasksAddOp(env.tempDir, input)).rejects.toThrow(
        'declare at least one dependency',
      );
    }
    expect((await accessor.queryTasks({})).tasks).toEqual([]);
    expect(await accessor.queryAuditLog({ actions: ['task_created'] })).toEqual([]);
  });

  it('persists creation dependency-waiver provenance in the task audit', async () => {
    const dependsWaiver = 'Independent critical restoration';
    const result = await addTask(
      {
        title: 'Creation waiver fixture',
        description: 'Audit provenance verification',
        priority: 'critical',
        dependsWaiver,
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    const entries = await accessor.queryAuditLog({
      taskIds: [result.task.id],
      actions: ['task_created'],
    });
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0]!.detailsJson!)).toMatchObject({ dependsWaiver });
  });

  it.each([
    { priority: 'critical' as const, dependsWaiver: '' },
    { priority: 'high' as const, dependsWaiver: 'No critical-priority context' },
  ])('rejects invalid creation waiver without inserting a task: %j', async (input) => {
    await expect(
      addTask(
        {
          title: 'Invalid waiver fixture',
          description: 'Atomic input rejection verification',
          skipContainmentInvariant: true,
          ...input,
        },
        env.tempDir,
        accessor,
      ),
    ).rejects.toThrow('Dependency waiver');
    expect((await accessor.queryTasks({})).tasks).toEqual([]);
  });

  it('rolls back task creation when dependency-waiver audit persistence fails', async () => {
    const faultAccessor: DataAccessor = {
      ...accessor,
      async transaction(callback) {
        return accessor.transaction((tx) =>
          callback({
            ...tx,
            async appendLog() {
              throw new Error('Injected creation audit failure');
            },
          }),
        );
      },
    };
    await expect(
      addTask(
        {
          title: 'Creation audit rollback fixture',
          description: 'Audit failure rollback verification',
          priority: 'critical',
          dependsWaiver: 'Independent restoration',
          skipContainmentInvariant: true,
        },
        env.tempDir,
        faultAccessor,
      ),
    ).rejects.toThrow('Injected creation audit failure');
    expect((await accessor.queryTasks({})).tasks).toEqual([]);
    expect(await accessor.queryAuditLog({ actions: ['task_created'] })).toEqual([]);
  });

  it('creates a task with default values', async () => {
    // DEBUG: verify CLEO_DIR and config are correct
    const { existsSync, readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const cleoDir = process.env['CLEO_DIR'];
    console.log('DEBUG CLEO_DIR:', cleoDir);
    console.log('DEBUG env.cleoDir:', env.cleoDir);
    console.log('DEBUG match:', cleoDir === env.cleoDir);
    console.log('DEBUG cleoDir exists:', existsSync(cleoDir!));
    if (existsSync(cleoDir!)) {
      console.log('DEBUG cleoDir contents:', readdirSync(cleoDir!));
    }
    const result = await addTask(
      {
        title: 'Test task',
        description: 'A test task for defaults',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    expect(result.task.id).toBe('T001');
    expect(result.task.title).toBe('Test task');
    expect(result.task.status).toBe('pending');
    expect(result.task.priority).toBe('medium');
    expect(result.task.type).toBe('task');
    expect(result.duplicate).toBeUndefined();
  });

  it('creates a task with all options', async () => {
    const result = await addTask(
      {
        title: 'Full task',
        status: 'active',
        priority: 'high',
        type: 'epic',
        size: 'large',
        description: 'A detailed description',
        labels: ['bug', 'security'],
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    expect(result.task.status).toBe('active');
    expect(result.task.priority).toBe('high');
    expect(result.task.type).toBe('epic');
    expect(result.task.size).toBe('large');
    expect(result.task.description).toBe('A detailed description');
    expect(result.task.labels).toEqual(['bug', 'security']);
  });

  it('generates sequential IDs', async () => {
    const r1 = await addTask(
      { title: 'Task 1', description: 'First task', skipContainmentInvariant: true },
      env.tempDir,
      accessor,
    );
    const r2 = await addTask(
      { title: 'Task 2', description: 'Second task', skipContainmentInvariant: true },
      env.tempDir,
      accessor,
    );
    expect(r1.task.id).toBe('T001');
    expect(r2.task.id).toBe('T002');
  });

  it('detects duplicates', async () => {
    await addTask(
      {
        title: 'Duplicate me',
        description: 'Duplicate detection test',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    const r2 = await addTask(
      {
        title: 'Duplicate me',
        description: 'Duplicate detection test',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    expect(r2.duplicate).toBe(true);
    expect(r2.task.id).toBe('T001'); // Returns existing
  });

  it('handles dry run', async () => {
    const result = await addTask(
      { title: 'Dry run task', description: 'Testing dry run mode', dryRun: true },
      env.tempDir,
      accessor,
    );
    expect(result.dryRun).toBe(true);
    // Dry run does not allocate a real sequence ID — the task is a preview only
    expect(result.task.id).toBe('T???');
    expect(result.task.title).toBe('Dry run task');
  });

  it('validates parent hierarchy', async () => {
    // Create parent
    await addTask(
      {
        title: 'Parent',
        description: 'Parent epic task',
        type: 'epic',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    // Create child
    const child = await addTask(
      { title: 'Child', description: 'Child of parent epic', parentId: 'T001' },
      env.tempDir,
      accessor,
    );
    expect(child.task.parentId).toBe('T001');
    expect(child.task.type).toBe('task');
  });

  it('the sibling cap refusal has no fix and names both ways out (T14867)', async () => {
    await setConfigValue('hierarchy', { maxSiblings: 1, maxActiveSiblings: 0 }, env.tempDir);
    const parent = await addTask(
      { title: 'Capped parent', type: 'epic', skipContainmentInvariant: true },
      env.tempDir,
      accessor,
    );
    await addTask({ title: 'Only child', parentId: parent.task.id }, env.tempDir, accessor);
    const err = (await addTask(
      { title: 'One too many', parentId: parent.task.id },
      env.tempDir,
      accessor,
    ).catch((e: Error) => e)) as CleoError;
    expect(err).toMatchObject({ code: ExitCode.SIBLING_LIMIT });
    expect(err.fix).toBeUndefined();
    expect(err.recovery()).toEqual({ retryable: false, fix: null });
    expect(err.message).toContain('cleo config set hierarchy.maxSiblings <n>');
  });

  it('the active sibling cap refusal lists the children to close (T14867)', async () => {
    await setConfigValue('hierarchy', { maxSiblings: 0, maxActiveSiblings: 1 }, env.tempDir);
    const parent = await addTask(
      { title: 'Busy parent', type: 'epic', skipContainmentInvariant: true },
      env.tempDir,
      accessor,
    );
    await addTask({ title: 'Open child', parentId: parent.task.id }, env.tempDir, accessor);
    const err = (await addTask(
      { title: 'Second open child', parentId: parent.task.id },
      env.tempDir,
      accessor,
    ).catch((e: Error) => e)) as CleoError;
    expect(err).toMatchObject({ code: ExitCode.SIBLING_LIMIT });
    expect(err.fix).toBe(`cleo list --parent ${parent.task.id} --limit 0`);
    expect(err.message).toContain('Complete or cancel one of them');
  });

  it.each([
    { name: 'preset only', hierarchy: { enforcementProfile: 'human-cognitive' }, limited: true },
    {
      name: 'explicit unlimited caps',
      hierarchy: { enforcementProfile: 'human-cognitive', maxSiblings: 0, maxActiveSiblings: 0 },
      limited: false,
    },
    { name: 'no profile', hierarchy: {}, limited: false },
  ])('honors loaded hierarchy caps for $name', async ({ hierarchy, limited }) => {
    await setConfigValue('hierarchy', hierarchy, env.tempDir);
    const parent = await addTask(
      { title: 'Profile parent', type: 'epic', skipContainmentInvariant: true },
      env.tempDir,
      accessor,
    );
    for (const title of ['Alpha', 'Bravo', 'Charlie']) {
      await addTask({ title, parentId: parent.task.id }, env.tempDir, accessor);
    }
    const next = addTask({ title: 'Delta', parentId: parent.task.id }, env.tempDir, accessor);
    if (limited) {
      await expect(next).rejects.toMatchObject({ code: ExitCode.SIBLING_LIMIT });
    } else {
      expect((await next).task.parentId).toBe(parent.task.id);
    }
  });

  it('preserves typed parent gates when a later child adds its projection', async () => {
    const gate: AcceptanceGate = {
      kind: 'test',
      req: 'PARENT-TYPED',
      description: 'Parent harness remains executable',
      command: 'node',
      args: ['absent-parent.mjs'],
      expect: 'exit0',
      timeoutMs: 1800000,
    };
    // T12292: gate JSON passed as text acceptance is now refused (AC3), so the
    // parent's text criterion is real prose; the typed gate still comes from reqAdd.
    const literal = 'Parent harness stays documented in prose';
    await addTask(
      {
        title: 'Parent gate first',
        description: 'Typed parent ordering fixture',
        type: 'epic',
        acceptance: [literal],
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    await reqAdd(env.tempDir, 'T001', gate, accessor);
    const before = await accessor.getAcRows('T001');
    for (const title of ['First child', 'Second child']) {
      await addTask(
        { title, description: 'Preserve all existing parent criteria', parentId: 'T001' },
        env.tempDir,
        accessor,
      );
    }
    const persisted = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { DatabaseSync } from 'node:sqlite'; const db=new DatabaseSync(process.argv[1],{readOnly:true}); try { process.stdout.write(db.prepare(\"SELECT acceptance_json FROM tasks_tasks WHERE id='T001'\").get().acceptance_json); } finally { db.close(); }",
        join(env.cleoDir, 'cleo.db'),
      ],
      { encoding: 'utf8', timeout: 10000 },
    );
    expect(persisted.status, persisted.stderr).toBe(0);
    expect(JSON.parse(persisted.stdout)).toEqual([
      literal,
      gate,
      'Complete child T002: First child',
      'Complete child T003: Second child',
    ]);
    expect((await accessor.loadSingleTask('T001'))?.acceptance).toEqual(
      JSON.parse(persisted.stdout),
    );
    expect((await accessor.getAcRows('T001')).slice(0, 2)).toEqual(before);
  });

  it('keeps a legacy gate-JSON text row beside a typed gate when children project (T14635)', async () => {
    const gate: AcceptanceGate = {
      kind: 'test',
      req: 'PARENT-TYPED',
      description: 'Parent harness remains executable',
      command: 'node',
      args: ['absent-parent.mjs'],
      expect: 'exit0',
      timeoutMs: 1800000,
    };
    // Stored before T12292 refused gate JSON as text; seeded past that boundary.
    const legacy = JSON.stringify(gate);
    await addTask(
      {
        title: 'Legacy parent',
        description: 'Legacy gate-JSON text beside a typed gate',
        type: 'epic',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    await seedLegacyTextAcceptance(accessor, 'T001', legacy);
    await reqAdd(env.tempDir, 'T001', gate, accessor);
    const before = await accessor.getAcRows('T001');
    expect(before.map((row) => row.kind)).toEqual(['text', 'evidence_bound']);

    await addTask(
      { title: 'Only child', description: 'Projects onto the legacy parent', parentId: 'T001' },
      env.tempDir,
      accessor,
    );

    expect((await accessor.loadSingleTask('T001'))?.acceptance).toEqual([
      legacy,
      gate,
      'Complete child T002: Only child',
    ]);
    expect((await accessor.getAcRows('T001')).slice(0, 2)).toEqual(before);
  });

  it('rolls child and parent typed projections back when the parent write fails', async () => {
    await addTask(
      {
        title: 'Fault parent',
        description: 'Atomic typed parent fixture',
        type: 'epic',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    await reqAdd(
      env.tempDir,
      'T001',
      {
        kind: 'test',
        req: 'PARENT-FAULT',
        description: 'Typed requirement retained on failure',
        command: 'node',
        args: ['absent.mjs'],
        expect: 'exit0',
      },
      accessor,
    );
    const before = await accessor.loadSingleTask('T001');
    const rows = await accessor.getAcRows('T001');
    getNativeTasksDb(env.tempDir)!.exec(
      "CREATE TRIGGER reject_parent_projection BEFORE UPDATE OF acceptance_json ON tasks_tasks WHEN OLD.id='T001' BEGIN SELECT RAISE(ABORT,'parent projection fault'); END",
    );
    await expect(
      addTask(
        {
          title: 'Rejected child',
          description: 'Do not leave partially projected child',
          parentId: 'T001',
        },
        env.tempDir,
        accessor,
      ),
    ).rejects.toThrow();
    expect(await accessor.loadSingleTask('T001')).toEqual(before);
    expect(await accessor.getAcRows('T001')).toEqual(rows);
    expect(await accessor.getChildren('T001')).toEqual([]);
  });

  it('normalizes child acceptance, creates parent child AC projection, and returns created IDs', async () => {
    await addTask(
      {
        title: 'Parent',
        description: 'Parent epic task',
        type: 'epic',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    const child = await addTask(
      {
        title: 'Child projection',
        description: 'Child of parent epic with acceptance projection',
        parentId: 'T001',
        acceptance: [' child ac one ', '', 'child ac two  '],
      },
      env.tempDir,
      accessor,
    );

    expect(child.task.id).toBe('T002');
    expect(child.task.acceptance).toEqual(['child ac one', 'child ac two']);
    expect(child.createdIds?.tasks).toEqual(['T002']);
    expect(child.createdIds?.acceptanceCriteria).toHaveLength(3);

    const childRows = await accessor.getAcRows('T002');
    expect(childRows.map((row) => row.text)).toEqual(['child ac one', 'child ac two']);

    const parentRows = await accessor.getAcRows('T001');
    expect(parentRows).toHaveLength(1);
    expect(parentRows[0]?.text).toBe('Complete child T002: Child projection');
    expect(parentRows[0]?.kind).toBe('child_task');
    expect(parentRows[0]?.sourceKey).toBe('child:T002');
    expect(parentRows[0]?.targetTaskId).toBe('T002');
    expect(parentRows[0]?.projection).toBe('parent-child');
    expect(child.createdIds?.acceptanceCriteria).toContain(parentRows[0]?.id);

    const parent = await accessor.loadSingleTask('T001');
    expect(parent?.acceptance).toEqual(['Complete child T002: Child projection']);
  });

  it('projects one typed child_task acceptance row per direct child with unique source keys', async () => {
    await addTask(
      {
        title: 'Parent',
        description: 'Parent epic task',
        type: 'epic',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    await addTask(
      { title: 'First child', description: 'First direct child', parentId: 'T001' },
      env.tempDir,
      accessor,
    );
    await addTask(
      { title: 'Second child', description: 'Second direct child', parentId: 'T001' },
      env.tempDir,
      accessor,
    );

    const parentRows = await accessor.getAcRows('T001');
    expect(parentRows).toHaveLength(2);
    expect(parentRows.map((row) => row.kind)).toEqual(['child_task', 'child_task']);
    expect(parentRows.map((row) => row.targetTaskId)).toEqual(['T002', 'T003']);
    expect(parentRows.map((row) => row.sourceKey)).toEqual(['child:T002', 'child:T003']);
    expect(new Set(parentRows.map((row) => row.sourceKey)).size).toBe(parentRows.length);
    expect(parentRows.every((row) => row.targetTaskId !== null)).toBe(true);

    const parent = await accessor.loadSingleTask('T001');
    expect(parent?.acceptance).toEqual([
      'Complete child T002: First child',
      'Complete child T003: Second child',
    ]);
  });

  it('rejects invalid parent', async () => {
    await expect(
      addTask(
        { title: 'Child', description: 'Child with invalid parent', parentId: 'T999' },
        env.tempDir,
        accessor,
      ),
    ).rejects.toThrow('not found');
  });

  // T11491 — DHQ-044: depth cap error message improvement
  // Both cases below build the FULL canonical spine — saga(0) → epic(1) →
  // task(2) → subtask(3) — and then attempt a fifth level. They used to stop a
  // tier short and attempt a child of the depth-2 task, which only failed
  // because the guard was mis-calibrated (`parentDepth + 1 >= maxDepth`); that
  // is the very defect that made `--type subtask` unreachable. Under the
  // corrected inclusive rule a depth-2 task takes children normally, so the
  // depth cap has to be provoked one level deeper to be exercised at all.
  //
  // The intermediate containers carry NO free-text ACs: a parent is either a
  // text-AC leaf or a container, never both (PM-Core V2 design-point 3 / T11576).

  /** saga → epic → task → subtask, returning the subtask's id. */
  async function seedFullSpine(env: TestDbEnv, accessor: DataAccessor): Promise<string> {
    await addTask({ title: 'Saga', description: 'Root saga', type: 'saga' }, env.tempDir, accessor); // T001 depth=0
    await addTask(
      { title: 'Epic', description: 'Epic under saga', type: 'epic', parentId: 'T001' },
      env.tempDir,
      accessor,
    ); // T002 depth=1
    await addTask(
      { title: 'Task', description: 'Task under epic', type: 'task', parentId: 'T002' },
      env.tempDir,
      accessor,
    ); // T003 depth=2
    await addTask(
      { title: 'Subtask', description: 'Subtask under task', type: 'subtask', parentId: 'T003' },
      env.tempDir,
      accessor,
    ); // T004 depth=3 — the deepest tier the cap admits
    return 'T004';
  }

  it('reports a clear actionable message when the depth cap is exceeded', async () => {
    const deepest = await seedFullSpine(env, accessor);

    await expect(
      addTask(
        {
          title: 'Too deep',
          description: 'Would exceed depth cap',
          parentId: deepest,
          acceptance: ['ac1'],
        },
        env.tempDir,
        accessor,
      ),
    ).rejects.toThrow(/past the hierarchy cap/i);
  });

  it('depth cap error names a suggested target that is LEGAL for the requested tier', async () => {
    const deepest = await seedFullSpine(env, accessor);

    const err = await addTask(
      {
        title: 'Too deep item',
        description: 'Below subtask',
        type: 'subtask',
        parentId: deepest,
        acceptance: ['ac1'],
      },
      env.tempDir,
      accessor,
    ).catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    // It must point at T003, the task — the only tier that may hold a subtask.
    // Naming a shallower-but-illegal container (the epic T002) is what sent
    // field reports from exit 11 straight into exit 6.
    expect(err.message).toMatch(/T003/);
    expect(err.message).not.toMatch(/--parent T002/);
    expect(err.message.toLowerCase()).toMatch(/parent/);
  });
});

// =============================================================================
// PM-Core V2 design-point 3 (T11576): a non-container leaf may not mix its own
// free-text ACs with machine-managed child_task projections.
// =============================================================================
describe('addTask mixed parent-text-AC + children guard (T11576)', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;

  beforeEach(async () => {
    env = await createTestDb();
    accessor = env.accessor;
    process.env['CLEO_DIR'] = env.cleoDir;
  });

  afterEach(async () => {
    delete process.env['CLEO_DIR'];
    resetDbState();
    await env.cleanup();
  });

  it('rejects adding a child under a task that has free-text ACs of its own', async () => {
    // A leaf task authored with its own text ACs.
    const leaf = await addTask(
      {
        title: 'Leaf with text ACs',
        description: 'a leaf',
        type: 'task',
        acceptance: ['do work'],
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    const err = await addTask(
      { title: 'Surprise child', description: 'turns leaf into container', parentId: leaf.task.id },
      env.tempDir,
      accessor,
    ).catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message.toLowerCase()).toMatch(/free-text acceptance|design-point 3/);
    expect((err as { details?: { reason?: string } }).details?.reason).toBe(
      'mixed_parent_text_ac_plus_child',
    );
  });

  it('names the sibling-under-epic + --relates / --add-depends path in the fix (T12756)', async () => {
    const epic = await addTask(
      {
        title: 'Owning epic',
        description: 'container',
        type: 'epic',
        acceptance: ['epic outcome'],
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    const leaf = await addTask(
      {
        title: 'Leaf under epic',
        description: 'a leaf',
        type: 'task',
        parentId: epic.task.id,
        acceptance: ['do work'],
      },
      env.tempDir,
      accessor,
    );

    const err = (await addTask(
      {
        title: 'Follow-up work',
        description: 'related work',
        type: 'subtask',
        parentId: leaf.task.id,
      },
      env.tempDir,
      accessor,
    ).catch((e: Error) => e)) as CleoError;

    expect(err).toBeInstanceOf(CleoError);
    const leafId = leaf.task.id;
    const epicId = epic.task.id;
    // T14867: the fix is the caller's own add refiled as a sibling (a
    // subtask becomes a task under the epic, related to the leaf), runnable
    // as printed; the dependency edge step is named in the message.
    const sibling =
      `cleo add --title 'Follow-up work' --type task --parent ${epicId} ` +
      `--description 'related work' --relates ${leafId}`;
    expect(err.fix).toBe(sibling);
    expect(err.message).toContain(`cleo update ${leafId} --add-depends <new>`);
    expect(err.alternatives?.map((a) => a.command)).toEqual([
      sibling,
      `cleo update ${leafId} --add-depends <new>`,
      `cleo decompose ${leafId}`,
    ]);
  });

  it('suggests --type subtask when --type task is filed under a task (T12756)', async () => {
    const parent = await addTask(
      {
        title: 'Parent task',
        description: 'a task',
        type: 'task',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    const err = (await addTask(
      {
        title: 'Wrong tier',
        description: 'task under task',
        type: 'task',
        parentId: parent.task.id,
      },
      env.tempDir,
      accessor,
    ).catch((e: Error) => e)) as CleoError;

    expect(err).toBeInstanceOf(CleoError);
    expect(err.message).toMatch(/Invalid parent type for task/);
    // T14870: the fix is the caller's own add with --type changed, not a template.
    expect(err.message).toContain('Use --type subtask');
    const retry = `cleo add --title 'Wrong tier' --type subtask --parent ${parent.task.id} --description 'task under task'`;
    expect(err.fix).toBe(retry);
    expect(err.alternatives?.[0]?.command).toBe(retry);
  });

  it('rejects the same mix on a dry-run add (no write either way)', async () => {
    const leaf = await addTask(
      {
        title: 'Leaf task',
        description: 'authored as a leaf',
        type: 'task',
        acceptance: ['do work'],
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    const err = await addTask(
      {
        title: 'Dry-run child',
        description: 'previewed child of the leaf',
        parentId: leaf.task.id,
        dryRun: true,
      },
      env.tempDir,
      accessor,
    ).catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as { details?: { reason?: string } }).details?.reason).toBe(
      'mixed_parent_text_ac_plus_child',
    );
  });

  it('ALLOWS an epic (container by design) to carry text ACs and gain children', async () => {
    const epic = await addTask(
      {
        title: 'Epic',
        description: 'a container',
        type: 'epic',
        acceptance: ['epic outcome 1', 'epic outcome 2'],
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    const child = await addTask(
      { title: 'Child', description: 'child work', parentId: epic.task.id },
      env.tempDir,
      accessor,
    );
    expect(child.task.parentId).toBe(epic.task.id);
  });

  it('ALLOWS a container task (no text ACs) to gain multiple children', async () => {
    const container = await addTask(
      {
        title: 'Container task',
        description: 'no text ACs',
        type: 'task',
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );

    const c1 = await addTask(
      { title: 'Child 1', description: 'c1', parentId: container.task.id, acceptance: ['c1 ac'] },
      env.tempDir,
      accessor,
    );
    // Parent now holds a child_task projection but no text AC of its own — a
    // second child must still be allowed (single-mode container).
    const c2 = await addTask(
      { title: 'Child 2', description: 'c2', parentId: container.task.id, acceptance: ['c2 ac'] },
      env.tempDir,
      accessor,
    );
    expect(c1.task.parentId).toBe(container.task.id);
    expect(c2.task.parentId).toBe(container.task.id);
  });
});

describe('cleo add refusals name the exact flag and hand back a runnable fix (T14870)', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;

  beforeEach(async () => {
    env = await createTestDb();
    accessor = env.accessor;
    process.env['CLEO_DIR'] = env.cleoDir;
  });

  afterEach(async () => {
    delete process.env['CLEO_DIR'];
    resetDbState();
    await env.cleanup();
  });

  async function refusal(options: Parameters<typeof addTask>[0]): Promise<CleoError> {
    const err = await addTask(options, env.tempDir, accessor).catch((e: Error) => e);
    expect(err).toBeInstanceOf(CleoError);
    return err as CleoError;
  }

  it('critical without dependencies names --depends / --depends-waiver and returns the retry', async () => {
    const err = await refusal({
      title: "Fix the user's login",
      description: 'Login breaks on reload',
      type: 'saga',
      priority: 'critical',
    });
    expect(err.message).toContain('--depends T123 (the task this waits on)');
    expect(err.message).toContain('--depends-waiver "<why it waits on nothing>"');
    // T14867: only the caller knows what it waits on, so no runnable fix; the
    // alternatives name both commands to complete.
    expect(err.fix).toBeUndefined();
    expect(err.recovery()).toEqual({ retryable: false, fix: null });
    expect(err.alternatives?.map((a) => a.command)).toEqual([
      `cleo add --title 'Fix the user'\\''s login' --type saga --priority critical ` +
        `--description 'Login breaks on reload' --depends '<T### this waits on>'`,
      `cleo add --title 'Fix the user'\\''s login' --type saga --priority critical ` +
        `--description 'Login breaks on reload' --depends-waiver '<why it waits on nothing>'`,
    ]);
  });

  it('the dispatch path (MCP tasks.add) returns the same runnable fix', async () => {
    const result = await addTaskWithSessionScope(env.tempDir, {
      title: 'Ship the fix',
      description: 'urgent work',
      type: 'saga',
      priority: 'critical',
    });
    expect(result.success).toBe(false);
    // T14867: no placeholder fix on the engine path either (dispatch stamps
    // the absent fix as null); the alternative names it.
    expect(result.error?.fix).toBeUndefined();
    expect(result.error?.alternatives?.[0]?.command).toBe(
      "cleo add --title 'Ship the fix' --type saga --priority critical " +
        "--description 'urgent work' --depends '<T### this waits on>'",
    );
  });

  it('a missing parent names --parent, lists real candidates, and fills the best one in', async () => {
    const saga = await addTask(
      { title: 'Root saga', description: 'the root', type: 'saga' },
      env.tempDir,
      accessor,
    );
    const epic = await addTask(
      {
        title: 'Login epic',
        description: 'login work',
        type: 'epic',
        parentId: saga.task.id,
        acceptance: ['login works'],
      },
      env.tempDir,
      accessor,
    );

    const err = await refusal({
      title: 'Add retry button',
      description: 'retry on failure',
      acceptance: ['button shows', 'retry works'],
    });
    expect(err.message).toContain('Add --parent <id>');
    expect(err.message).toContain(`--parent ${epic.task.id}`);
    expect(err.message).toContain(`Candidates: ${epic.task.id} "Login epic" (epic)`);
    expect(err.fix).toBe(
      `cleo add --title 'Add retry button' --description 'retry on failure' ` +
        `--acceptance 'button shows|retry works' --parent ${epic.task.id}`,
    );
  });

  it('a subtask without a parent has no fix: only the caller can name it (T14867)', async () => {
    const err = await refusal({
      title: 'Orphan step',
      description: 'no parent given',
      type: 'subtask',
      skipContainmentInvariant: true,
    });
    expect(err.message).toContain('pass --parent');
    expect(err.fix).toBeUndefined();
    expect(err.recovery()).toEqual({ retryable: false, fix: null });
  });

  it('a missing parent with no candidate has no fix: only the caller can name it (T14867)', async () => {
    await addTask(
      { title: 'Root saga', description: 'the root', type: 'saga' },
      env.tempDir,
      accessor,
    );
    const err = await refusal({ title: 'Lonely task', description: 'no epic exists' });
    // A `<placeholder>` fix would run verbatim; the typed form is an alternative.
    expect(err.fix).toBeUndefined();
    expect(err.recovery()).toEqual({ retryable: false, fix: null });
    expect(err.message).toContain('Add --parent <id> to file it under an epic');
    expect(err.alternatives?.map((a) => a.command)).toEqual([
      "cleo add --title 'Lonely task' --description 'no epic exists' --parent '<id of an epic>'",
    ]);
  });

  it('an invalid parent type names the allowed parents and both ways out', async () => {
    const saga = await addTask(
      { title: 'Root saga', description: 'the root', type: 'saga' },
      env.tempDir,
      accessor,
    );
    const err = await refusal({
      title: 'Wrong tier task',
      description: 'a task under a saga',
      type: 'task',
      parentId: saga.task.id,
    });
    expect(err.message).toContain('A task may only be filed under an epic');
    expect(err.message).toContain('Use --type epic');
    expect(err.message).toContain('--parent <id of an epic> to keep --type task');
    expect(err.fix).toBe(
      `cleo add --title 'Wrong tier task' --type epic --parent ${saga.task.id} ` +
        `--description 'a task under a saga'`,
    );
    expect(err.alternatives?.map((a) => a.command)).toEqual([
      err.fix,
      `cleo add --title 'Wrong tier task' --type task --parent '<id of an epic>' ` +
        `--description 'a task under a saga'`,
    ]);
  });
});
