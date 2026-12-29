/** Real CLI/public-core explicit-use reporting with isolated persisted receipts (T15117). */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryUsageReceipt } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { LafsEnvelope } from '@cleocode/contracts/lafs';
import { getGlobalMemoryUsage } from '@cleocode/core/memory/quality-feedback';
import { captureProjectScope, worktreeScope } from '@cleocode/core/project-scope';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
} from '@cleocode/core/store/dual-scope-db';
import { addGlobalObservation, getBrainAccessor } from '@cleocode/core/store/memory-accessor';
import { getBrainDb, getBrainNativeDb } from '@cleocode/core/store/memory-sqlite';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { renderUsage, runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryHandler } from '../../../dispatch/domains/memory.js';
import { COMMAND_TOOL_INDEX } from '../../generated/command-dispatches.js';
import { COMMAND_MANIFEST } from '../../generated/command-manifest.js';
import { getOutputMode, setOutputMode } from '../../output-context.js';
import { brainCommand } from '../brain.js';
import { memoryCommand } from '../memory.js';

const PROJECT_ID = 'b4dc1054-2283-40e9-9adf-534bb17791be';
const FOREIGN_ID = '25e78576-d0d7-45d1-ab38-02fe2931781c';
let dir: string;
let project: string;
let db: DatabaseSync;

async function seedProject(root: string, identity: string, memoryId: string, taskId: string) {
  mkdirSync(join(root, '.cleo'), { recursive: true });
  writeFileSync(join(root, '.cleo', 'project-id'), `${identity}\n`);
  return worktreeScope.run(captureProjectScope(root, undefined), async () => {
    await getBrainDb(root);
    const native = getBrainNativeDb(root);
    if (!native) throw new Error('Synthetic project store did not open');
    const now = new Date().toISOString();
    const insert = native.prepare(
      `INSERT INTO main.tasks_tasks (id, title, status, priority, type, parent_id, created_at, updated_at)
       VALUES (?, ?, 'pending', 'medium', ?, ?, ?, ?)`,
    );
    insert.run('T1', 'Usage fixture epic', 'epic', null, now, now);
    insert.run(taskId, 'Apply sourced memory', 'task', 'T1', now, now);
    await (await getBrainAccessor(root)).addObservation({
      id: memoryId,
      type: 'discovery',
      title: 'Source memory fixture',
      narrative: 'Retrieval and links alone do not establish memory application.',
      sourceType: 'agent',
      sourceConfidence: 'agent',
      verified: false,
    });
    return native;
  });
}

function usageCount(native = db): number {
  if (!native.prepare("SELECT 1 FROM sqlite_master WHERE name = 'brain_usage_log'").get()) return 0;
  return Number(native.prepare('SELECT COUNT(*) AS n FROM main.brain_usage_log').get()?.n);
}

function noWriteSnapshot(native = db) {
  const rows = (table: string) =>
    native.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(table)
      ? native.prepare(`SELECT * FROM main.${table}`).all()
      : null;
  return {
    usage: rows('brain_usage_log'),
    capture: rows('_sync_capture'),
    observations: rows('brain_observations'),
    tasks: rows('tasks_tasks'),
  };
}

async function runMemory(
  argv: string[],
  command: Parameters<typeof runCommand>[0] = memoryCommand,
) {
  const writes: string[] = [];
  const stdout = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
  try {
    await runCommand(command, { rawArgs: argv });
    return writes.join('');
  } finally {
    stdout.mockRestore();
  }
}

beforeEach(async () => {
  const sandbox = process.env.CLEO_TEST_ALLOWED_DB_ROOTS;
  if (!sandbox) throw new Error('Usage fixtures require the standard Vitest sandbox');
  expect(basename(sandbox)).toMatch(/^cleo-vitest-fork-/);
  expect(existsSync(join(sandbox, '.cleo-test-sandbox'))).toBe(true);
  expect(process.env.CLEO_TEST_ALLOW_PROJECT_DB).toBeUndefined();
  expect(process.env.CLEO_SESSION_ID).toBeUndefined();
  dir = mkdtempSync(join(tmpdir(), 'cleo-memory-usage-'));
  const relativeFixture = relative(sandbox, dir);
  expect(isAbsolute(relativeFixture)).toBe(false);
  expect(relativeFixture).not.toMatch(/^\.\.(?:[/\\]|$)/);
  project = join(dir, 'project');
  mkdirSync(join(dir, 'home'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'home'));
  vi.stubEnv('CLEO_ROOT', project);
  vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
  db = await seedProject(project, PROJECT_ID, 'O-local', 'T100');
  const global = getDualScopeNativeDb(await openDualScopeDb('global'));
  for (const [native, path] of [
    [db, join(project, '.cleo', 'cleo.db')],
    [global, join(dir, 'home', 'cleo.db')],
  ] as const) {
    expect(native.prepare('PRAGMA database_list').all()).toContainEqual(
      expect.objectContaining({ name: 'main', file: path }),
    );
  }
  expect(usageCount()).toBe(0);
});

afterEach(async () => {
  await closeAllDatabases();
  _resetDualScopeDbCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('explicit memory-use front door (T15117)', () => {
  it.each([
    true,
    false,
  ])('CLI first used=%s report commits a source-bound receipt across reopen', async (used) => {
    const original = db
      .prepare('SELECT * FROM main.brain_observations WHERE id = ?')
      .get('O-local');
    const envelope = JSON.parse(
      await runMemory(['usage-report', 'O-local', '--task', 'T100', '--used', String(used)]),
    ) as LafsEnvelope<MemoryUsageReceipt>;
    expect(envelope.success).toBe(true);
    if (!envelope.success) throw new Error(envelope.error.message);
    expect(envelope.data).toEqual({
      usageId: expect.any(Number),
      projectId: PROJECT_ID,
      projectRoot: project,
      memoryId: 'O-local',
      taskId: 'T100',
      used,
      outcome: 'unknown',
      createdAt: expect.any(String),
    });
    expect(usageCount()).toBe(1);
    expect(db.isTransaction).toBe(false);
    await closeAllDatabases();
    _resetDualScopeDbCache();
    expect(db.isOpen).toBe(false);
    await getBrainDb(project);
    const reopened = getBrainNativeDb(project);
    if (!reopened) throw new Error('Synthetic project store did not reopen');
    expect(reopened === db).toBe(false);
    expect(
      reopened
        .prepare(
          'SELECT id, entry_id, task_id, used, outcome, created_at FROM main.brain_usage_log',
        )
        .all(),
    ).toEqual([
      {
        id: envelope.data.usageId,
        entry_id: 'O-local',
        task_id: 'T100',
        used: used ? 1 : 0,
        outcome: 'unknown',
        created_at: envelope.data.createdAt,
      },
    ]);
    expect(
      reopened.prepare('SELECT * FROM main.brain_observations WHERE id = ?').get('O-local'),
    ).toEqual(original);
    expect(
      reopened.prepare('SELECT status FROM main.tasks_tasks WHERE id = ?').get('T100'),
    ).toEqual({ status: 'pending' });
    const persisted = reopened
      .prepare('SELECT * FROM main.brain_usage_log WHERE id = ?')
      .get(envelope.data.usageId);
    expect(persisted).toMatchObject({ uid: expect.any(String), birth_fp: expect.any(String) });
    await closeAllDatabases();
    _resetDualScopeDbCache();
    expect(reopened.isOpen).toBe(false);
    await getBrainDb(project);
    expect(
      getBrainNativeDb(project)
        ?.prepare('SELECT * FROM main.brain_usage_log WHERE id = ?')
        .get(envelope.data.usageId),
    ).toEqual(persisted);
  });

  it.each([
    true,
    false,
  ])('reports global used=%s explicitly and refuses implicit collisions', async (used) => {
    await addGlobalObservation({
      id: 'O-local',
      type: 'lesson',
      title: 'Shared display ID',
      narrative: 'A different memory in the owner store',
      contentHash: 'shared-id',
      sourceType: 'agent',
      agent: null,
      sourceConfidence: 'agent',
      verified: false,
      qualityScore: 0.5,
      createdAt: '2026-01-01 00:00:00',
    });
    const argv = ['usage-report', 'O-local', '--task', 'T100', '--used', String(used)];
    await expect(runMemory(argv)).rejects.toThrow(/scope/i);
    await expect(runMemory([...argv, '--scope', 'other'])).rejects.toThrow(/scope/i);
    const handler = new MemoryHandler();
    expect(await handler.query('fetch', { ids: ['O-local'] })).toMatchObject({
      success: true,
      data: {
        globalRetrieval: 'recorded',
        results: expect.arrayContaining([
          expect.objectContaining({ id: 'O-local', scope: 'global' }),
        ]),
      },
    });
    expect(await getGlobalMemoryUsage(project)).toMatchObject({
      reports: 0,
      unreportedRetrieved: 1,
    });
    const envelope = JSON.parse(await runMemory([...argv, '--scope', 'global']));
    expect(envelope).toMatchObject({
      success: true,
      data: {
        projectId: PROJECT_ID,
        taskId: 'T100',
        scope: 'global',
        memoryId: 'O-local',
        used,
        outcome: 'unknown',
      },
    });
    expect(usageCount()).toBe(0);
    await closeAllDatabases();
    _resetDualScopeDbCache();
    expect(await getGlobalMemoryUsage(project)).toMatchObject({
      reports: 1,
      used: Number(used),
      unused: Number(!used),
      unreportedRetrieved: 0,
    });
    expect(JSON.parse(await runMemory([...argv, '--scope', 'project']))).toMatchObject({
      success: true,
      data: { used },
    });
    expect(
      JSON.parse(await runMemory(['quality', '--scope', 'global'], brainCommand)),
    ).toMatchObject({
      success: true,
      data: { scope: 'global', projectId: PROJECT_ID, reports: 1, recordedRetrievals: 1 },
    });
  });

  it.each([
    ['pattern', '--pattern-type', 'workflow'],
    ['learning', '--min-confidence', '0.9'],
    ['learning', '--actionable'],
  ])('rejects partial search instead of dropping %s filter %s', async (...args: string[]) => {
    await expect(
      runMemory(['find', 'fixture', '--include-partial', '--type', ...args]),
    ).rejects.toThrow(/--include-partial cannot be combined/);
  });

  it('rejects conflicting partial match flags', async () => {
    await expect(
      runMemory(['find', 'fixture', '--exact-only', '--include-partial']),
    ).rejects.toThrow(/--include-partial cannot be combined with --exact-only/);
  });

  it('forwards partial lesson queries through CLI and dispatch (T15579)', async () => {
    const { observeGlobalBrain } = await import('@cleocode/core/memory/global-brain');
    const { id } = await observeGlobalBrain({
      type: 'lesson',
      title: 'Keep a separate deployment ledger',
      text: 'The ledger records the previous release for rollback.',
    });
    const query = 'How do I recover the deployment ledger after a failed rollout?';
    const args = ['find', query, '--type', 'lesson', '--compact'];
    const strict = JSON.parse(await runMemory([...args, '--exact-only']));
    expect(strict.data).toMatchObject({ results: [], partialMatches: { included: false } });
    const expanded = JSON.parse(await runMemory(args));
    expect(expanded.data.results).toMatchObject([{ id, scope: 'global', partial: true }]);
    expect(expanded.data).toMatchObject({ wordsCovered: { best: 2, of: 6 }, weakMatch: true });
    const adapter = await new MemoryHandler().query('find', {
      query,
      lessons: true,
      compact: true,
      includePartial: true,
    });
    expect(adapter.data).toEqual(expanded.data);
  });

  it.each([
    'project',
    'global',
  ])('recovers %s lesson history only on request (T15953)', async (scope) => {
    const query = 'queuecanary';
    const save = await runMemory([
      'observe',
      'Original hold',
      '--type',
      'lesson',
      '--scope',
      scope,
      '--title',
      'Check queuecanary first',
    ]);
    const original = JSON.parse(save).data.id;
    const replace = await runMemory([
      'lesson-replace',
      original,
      'Corrected hold',
      '--title',
      'Check all queuecanary heads',
      '--scope',
      scope,
    ]);
    const replacement = JSON.parse(replace).data.id;
    // Newer unrelated owner history must not hide older matches in either store.
    getDualScopeNativeDb(await openDualScopeDb('global')).exec(`
      WITH RECURSIVE noise(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM noise WHERE n<1000)
      INSERT INTO main.brain_observations
        (id, type, title, narrative, source_type, created_at, invalid_at)
      SELECT 'O-noise-' || n, 'lesson', 'Unrelated rule ' || n, 'Old incident', 'manual',
        '2099-01-01 00:00:00', '2099-01-02 00:00:00' FROM noise
    `);
    const args = ['find', query, '--type', 'lesson', '--compact'];
    expect(JSON.parse(await runMemory(args)).data.results).toMatchObject([{ id: replacement }]);
    const mixed = JSON.parse(await runMemory([...args, '--history', '--limit', '0'])).data;
    expect(mixed.results).toHaveLength(2);
    expect(mixed.results).toContainEqual(expect.objectContaining({ id: replacement }));
    expect(mixed.results).not.toContainEqual(
      expect.objectContaining({ id: replacement, historical: true }),
    );
    // Newer partial matches must also leave room for an older exact match on a short page.
    db.exec(`
      WITH RECURSIVE suggestions(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM suggestions WHERE n<8)
      INSERT INTO main.brain_observations
        (id, type, title, narrative, source_type, created_at)
      SELECT 'O-suggestion-' || n, 'lesson', 'Check all releases ' || n, 'Check releases', 'manual',
        '2099-01-01 00:00:00' FROM suggestions
    `);
    const shortPage = await runMemory([
      'find',
      'check all queuecanary',
      '--type',
      'lesson',
      '--limit',
      '1',
      '--include-partial',
    ]);
    expect(JSON.parse(shortPage).data.results).toMatchObject([{ id: replacement }]);
    const partial = [
      'find',
      'queuecanary heads missing',
      '--type',
      'lesson',
      '--history',
      '--include-partial',
    ];
    expect(JSON.parse(await runMemory(partial)).data.results).toMatchObject([
      { id: replacement, partial: true },
    ]);
    await runMemory(['lesson-retire', replacement, '--reason', 'Released', '--scope', scope]);
    expect(JSON.parse(await runMemory(args)).data.results).toEqual([]);
    expect(JSON.parse(await runMemory(partial)).data.results).toEqual([]);
    const history = JSON.parse(await runMemory([...args, '--history', '--limit', '0'])).data;
    expect(history.results).toHaveLength(2);
    for (const id of [original, replacement]) {
      expect(history.results).toContainEqual(
        expect.objectContaining({
          id,
          historical: true,
          ...(scope === 'global' ? { scope } : {}),
        }),
      );
    }
    const adapter = await new MemoryHandler().query('find', {
      query,
      lessons: true,
      includeHistory: true,
      compact: true,
    });
    expect(adapter.data).toEqual(history);
    expect(
      await new MemoryHandler().query('find', { query, lessons: true, limit: -1 }),
    ).toMatchObject({
      success: false,
      error: { code: 'E_INVALID_INPUT' },
    });
  });

  it('answers default questions from the project when the main brain is unreadable (T15659)', async () => {
    await (await getBrainAccessor(project)).addObservation({
      id: 'O-ledger',
      type: 'lesson',
      title: 'Keep a separate deployment ledger',
      narrative: 'The ledger records each rollout for rollback.',
      sourceType: 'manual',
    });
    _resetDualScopeDbCache();
    const blocked = join(dir, 'unavailable');
    writeFileSync(blocked, '');
    vi.stubEnv('CLEO_HOME', blocked);
    const fix = expect.stringContaining('cleo doctor repair-store --global --dry-run');
    for (const args of [
      ['find', 'which ledger rollout'],
      ['find', 'which ledger rollout', '--type', 'lesson'],
    ]) {
      expect(JSON.parse(await runMemory(args))).toMatchObject({
        success: true,
        data: { results: [{ id: 'O-ledger' }], unavailableScopes: ['global'], fix },
      });
    }
    const previous = process.exitCode;
    try {
      // A requested partial search still refuses; the refusal's fix is asserted in core.
      await expect(
        runMemory(['find', 'which ledger rollout', '--include-partial']),
      ).rejects.toThrow('process.exit unexpectedly called with "1"');
    } finally {
      process.exitCode = previous;
    }
  });

  it('exposes the same partial search switch through CLI and memory dispatch (T15269)', async () => {
    const query = 'fixture nonexistentword';
    const base = ['find', query, '--type', 'observation', '--compact'];
    const strict = JSON.parse(await runMemory([...base, '--exact-only']));
    expect(strict.data).toMatchObject({ results: [], partialMatches: { included: false } });
    const expanded = JSON.parse(await runMemory(base));
    expect(expanded.data.results).toMatchObject([{ id: 'O-local', partial: true }]);
    expect(JSON.parse(await runMemory([...base, '--include-partial'])).data).toEqual(expanded.data);
    const handler = new MemoryHandler();
    const adapter = await handler.query('find', {
      query,
      tables: ['observations'],
      compact: true,
      includePartial: true,
    });
    expect(adapter.data).toEqual(expanded.data);
  });

  it.each([
    'envelope',
    'silent',
  ] as const)('invalid brain quality scope exits with validation in %s mode', async (mode) => {
    const previous = process.exitCode;
    const output = getOutputMode();
    const global = getDualScopeNativeDb(await openDualScopeDb('global'));
    const before = [noWriteSnapshot(), noWriteSnapshot(global)];
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      process.exitCode = 0;
      setOutputMode(mode);
      const stdout = await runMemory(['quality', '--scope', 'wrong'], brainCommand);
      expect(process.exitCode).toBe(ExitCode.VALIDATION_ERROR);
      if (mode === 'silent') {
        expect(stdout).toBe('');
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining('E_VALIDATION'));
      } else {
        expect(JSON.parse(stdout)).toMatchObject({
          success: false,
          error: { codeName: 'E_VALIDATION' },
        });
      }
      expect([noWriteSnapshot(), noWriteSnapshot(global)]).toEqual(before);
    } finally {
      stderr.mockRestore();
      process.exitCode = previous;
      setOutputMode(output);
    }
  });

  it('global source-bound explicit use via the public API and memory adapter', async () => {
    const { reportMemoryUsage } = await import('@cleocode/core/memory');
    const { observeGlobalBrain } = await import('@cleocode/core/memory/global-brain');
    const { id: memoryId } = await observeGlobalBrain({
      type: 'lesson',
      title: 'Persist the source',
      text: 'Keep the original project identity.',
    });
    const handler = new MemoryHandler();
    expect(handler.getSupportedOperations().mutate).toContain('usage.report');
    const params = { memoryId, taskId: 'T100', scope: 'global', used: false } as const;
    for (const bad of [
      { used: 'false' },
      { projectId: FOREIGN_ID },
      { outcome: 'success' },
      { taskId: 'T999' },
      { scope: 'other' },
    ]) {
      expect((await handler.mutate('usage.report', { ...params, ...bad })).success).toBe(false);
    }
    expect(await handler.query('quality', { scope: 'global' })).toMatchObject({
      success: true,
      data: { reports: 0 },
    });
    const first = await handler.mutate('usage.report', params);
    expect(first).toMatchObject({
      success: true,
      data: { ...params, projectId: PROJECT_ID, outcome: 'unknown' },
    });
    await closeAllDatabases();
    _resetDualScopeDbCache();
    expect(await reportMemoryUsage(project, params)).toEqual(first.data);
    expect(await handler.query('quality', { scope: 'global' })).toMatchObject({
      success: true,
      data: { projectId: PROJECT_ID, scope: 'global', reports: 1, unused: 1, used: 0 },
    });
  });

  it('documents true/false, unreported absence and unknown outcome through native help/catalogs', async () => {
    const subs = await (typeof memoryCommand.subCommands === 'function'
      ? memoryCommand.subCommands()
      : memoryCommand.subCommands);
    const entry = subs?.['usage-report'];
    const command = await (typeof entry === 'function' ? entry() : entry);
    if (!command) throw new Error('Usage report command is missing');
    const help = await renderUsage(command, memoryCommand);
    expect(help).toMatch(/--task/);
    expect(help).toMatch(/--used/);
    expect(help).toMatch(/true.*false/);
    expect(help).toMatch(/unreported/i);
    expect(help).toMatch(/unknown/i);
    const schema = await (typeof command.args === 'function' ? command.args() : command.args);
    expect(schema?.used).toMatchObject({ required: true });
    expect(COMMAND_MANIFEST.find((entry) => entry.name === 'memory')?.description).toMatch(
      /usage-report/,
    );
    const tools = COMMAND_TOOL_INDEX.find((entry) => entry.name === 'memory');
    expect(tools?.description).toMatch(/usage-report/);
    expect(tools?.dispatches).toContain('memory.usage.report');
    expect(usageCount()).toBe(0);
  });

  it('omitted CLI state refuses rather than recording unused', async () => {
    const before = noWriteSnapshot();
    await expect(runMemory(['usage-report', 'O-local', '--task', 'T100'])).rejects.toThrow(/used/i);
    expect(noWriteSnapshot()).toEqual(before);
  });

  it('the ordinary CLI accepts explicit unused with global JSON output', async () => {
    const envelope = JSON.parse(
      await runMemory(['usage-report', 'O-local', '--task', 'T100', '--used=false', '--json']),
    ) as LafsEnvelope<MemoryUsageReceipt>;
    expect(envelope).toMatchObject({
      success: true,
      data: {
        projectId: PROJECT_ID,
        projectRoot: project,
        memoryId: 'O-local',
        taskId: 'T100',
        used: false,
        outcome: 'unknown',
      },
    });
    expect(usageCount()).toBe(1);
  });

  it.each([
    { name: 'missing memory', params: { taskId: 'T100', used: true } },
    { name: 'unrecognized state', params: { memoryId: 'O-local', taskId: 'T100', used: 'maybe' } },
    { name: 'numeric state', params: { memoryId: 'O-local', taskId: 'T100', used: 0 } },
    { name: 'null state', params: { memoryId: 'O-local', taskId: 'T100', used: null } },
    { name: 'task-shaped memory', params: { memoryId: 'T100', taskId: 'T100', used: true } },
    {
      name: 'criterion-shaped memory',
      params: { memoryId: 'T100.AC1', taskId: 'T100', used: true },
    },
    { name: 'unknown memory', params: { memoryId: 'O-missing', taskId: 'T100', used: true } },
    { name: 'missing task', params: { memoryId: 'O-local', used: true } },
    { name: 'malformed task', params: { memoryId: 'O-local', taskId: 'not-a-task', used: true } },
    { name: 'unknown task', params: { memoryId: 'O-local', taskId: 'T999', used: true } },
    {
      name: 'claimed outcome',
      params: { memoryId: 'O-local', taskId: 'T100', used: true, outcome: 'success' },
    },
    {
      name: 'foreign scope override',
      params: { memoryId: 'O-local', taskId: 'T100', used: true, scope: 'global' },
    },
  ])('refuses $name before any usage write', async ({ params }) => {
    const before = noWriteSnapshot();
    const { memoryId, ...flags } = params;
    const argv = Object.entries(flags).flatMap(([key, value]) => [
      `--${key === 'taskId' ? 'task' : key}`,
      String(value),
    ]);
    const global = getDualScopeNativeDb(await openDualScopeDb('global'));
    const globalBefore = noWriteSnapshot(global);
    await expect(
      runMemory(['usage-report', ...(memoryId === undefined ? [] : [memoryId]), ...argv]),
    ).rejects.toThrow();
    expect(noWriteSnapshot()).toEqual(before);
    expect(noWriteSnapshot(global)).toEqual(globalBefore);
  });

  it.each([
    'task',
    'project memory',
    'global memory',
  ])('refuses a foreign %s before any usage write', async (kind) => {
    const foreign = await seedProject(join(dir, 'foreign'), FOREIGN_ID, 'O-foreign', 'T200');
    await addGlobalObservation({
      id: 'O-global-only',
      type: 'discovery',
      title: 'Global fixture',
      narrative: 'Only global source memory',
      contentHash: 'global-fixture',
      sourceType: 'agent',
      agent: null,
      sourceConfidence: 'agent',
      verified: false,
      qualityScore: 0.5,
      createdAt: '2026-01-01 00:00:00',
    });
    const memoryId =
      kind === 'task' ? 'O-local' : kind === 'project memory' ? 'O-foreign' : 'O-global-only';
    const before = noWriteSnapshot();
    const foreignBefore = noWriteSnapshot(foreign);
    const global = getDualScopeNativeDb(await openDualScopeDb('global'));
    const globalBefore = noWriteSnapshot(global);
    await expect(
      runMemory([
        'usage-report',
        memoryId,
        '--task',
        kind === 'task' ? 'T200' : 'T100',
        '--used',
        'true',
      ]),
    ).rejects.toThrow();
    expect(noWriteSnapshot(global)).toEqual(globalBefore);
    expect(noWriteSnapshot()).toEqual(before);
    expect(noWriteSnapshot(foreign)).toEqual(foreignBefore);
  });

  it('retrieval and linking alone leave utility unreported', async () => {
    const handler = new MemoryHandler();
    expect((await handler.query('fetch', { ids: ['O-local'] })).success).toBe(true);
    expect((await handler.mutate('link', { entryId: 'O-local', taskId: 'T100' })).success).toBe(
      true,
    );
    expect(usageCount()).toBe(0);
  });
});
