import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { vi } from 'vitest';

/** T15134. Two independent branches to detect widening a scoped read to all roots. */
export async function withContainmentFixture(check: (root: string) => Promise<void>) {
  const root = allocateScratch({ owner: 'tasks.tree', purpose: 'containment' });
  try {
    const dir = join(root, '.cleo');
    const home = join(root, 'home');
    mkdirSync(dir);
    mkdirSync(home);
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', dir);
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    const accessor = await getTaskAccessor(root);
    const save = (id: string, type: Task['type'], parentId: string | null) =>
      accessor.upsertSingleTask({
        id,
        type,
        parentId,
        title: 'Work ' + id,
        description: 'Fixture',
        status: 'pending',
        priority: 'medium',
        createdAt: new Date().toISOString(),
      });
    await save('T100', 'epic', null);
    await save('T101', 'task', 'T100');
    await save('T102', 'task', 'T100');
    await save('T103', 'subtask', 'T101');
    await save('T200', 'epic', null);
    await save('T201', 'task', 'T200');
    await check(root);
  } finally {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(root);
  }
}
