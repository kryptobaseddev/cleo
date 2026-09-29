/**
 * T12706 — the bulk writers that change an EXISTING task's ranking inputs
 * (priority, severity, kind, depends) write a `ranking_changed` row like
 * `cleo update` does: snapshot import, file import with overwrite, task
 * import with overwrite, and the dependency add in phases/deps.
 *
 * @task T12706
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importTasks } from '../../admin/import.js';
import { addRelation } from '../../phases/deps.js';
import { importSnapshot, type Snapshot } from '../../snapshot/index.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { listRankingHistory } from '../ranking-audit.js';
import { coreTaskImport } from '../task-import.js';

let env: TestDbEnv;
let accessor: DataAccessor;

beforeEach(async () => {
  env = await createTestDb();
  accessor = env.accessor;
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_AGENT_ID', 'agent-bulk');
  vi.stubEnv('CLEO_SESSION_ID', 'ses_bulk');
  await writeFile(
    join(env.cleoDir, 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  await seedTasks(accessor, [
    { id: 'T001', title: 'Existing', status: 'pending', priority: 'medium' },
    { id: 'T002', title: 'Prerequisite', status: 'pending', priority: 'low' },
  ]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await env.cleanup();
});

const history = (id: string) => listRankingHistory(id, env.tempDir);

describe('bulk writers audit ranking changes on existing tasks', () => {
  it('snapshot import that overwrites a task records who, source and before/after', async () => {
    const snapshot: Snapshot = {
      $schema: 'cleo-snapshot',
      _meta: {
        format: 'cleo-snapshot',
        version: '1',
        createdAt: new Date().toISOString(),
        source: { project: 'p', cleoVersion: '0' },
        checksum: '',
        taskCount: 1,
      },
      project: { name: 'p' },
      tasks: [
        {
          id: 'T001',
          title: 'Existing',
          status: 'pending',
          priority: 'high',
          depends: ['T002'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2999-01-01T00:00:00.000Z',
        },
        {
          id: 'T003',
          title: 'Brand new',
          status: 'pending',
          priority: 'low',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };
    const result = await importSnapshot(snapshot, env.tempDir);
    expect(result).toMatchObject({ added: 1, updated: 1 });
    const [entry, ...rest] = await history('T001');
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      actor: 'agent-bulk',
      sessionId: 'ses_bulk',
      source: 'snapshot-import',
      fields: ['priority', 'depends'],
      before: { priority: 'medium', depends: [] },
      after: { priority: 'high', depends: ['T002'] },
    });
    expect(await history('T003')).toEqual([]);
  });

  it('file import with --on-duplicate overwrite', async () => {
    const file = join(env.tempDir, 'export.json');
    await writeFile(
      file,
      JSON.stringify({ tasks: [{ id: 'T001', title: 'Existing', priority: 'critical' }] }),
    );
    await importTasks(env.tempDir, { file, onDuplicate: 'overwrite' });
    expect((await history('T001'))[0]).toMatchObject({
      source: 'import',
      before: { priority: 'medium' },
      after: { priority: 'critical' },
    });
  });

  it('task import with overwrite', async () => {
    await coreTaskImport(
      env.tempDir,
      JSON.stringify([{ id: 'T001', title: 'Existing', status: 'pending', priority: 'low' }]),
      true,
    );
    expect((await history('T001'))[0]).toMatchObject({
      source: 'import',
      after: { priority: 'low' },
    });
  });

  it('phases addRelation records the added dependency', async () => {
    await addRelation('T001', 'T002', env.tempDir, accessor);
    expect((await history('T001'))[0]).toMatchObject({
      source: 'add-relation',
      fields: ['depends'],
      before: { depends: [] },
      after: { depends: ['T002'] },
    });
  });
});
