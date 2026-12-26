/**
 * T14856: an unfiltered session read that would exhaust the heap is refused
 * with a typed E_HEAP_PRESSURE error and a next step, never a V8 abort.
 *
 * @task T14856
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const heap = vi.hoisted(() => ({
  reading: null as null | { used_heap_size: number; heap_size_limit: number },
}));

vi.mock('node:v8', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:v8')>();
  return {
    ...actual,
    getHeapStatistics: () =>
      heap.reading
        ? { ...actual.getHeapStatistics(), ...heap.reading }
        : actual.getHeapStatistics(),
  };
});

import { CleoError } from '../../errors.js';
import { getTaskAccessor } from '../data-accessor.js';

let tempDir: string;

async function makeProject(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const cleoDir = join(dir, '.cleo');
  await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(cleoDir, 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  return dir;
}

function endedSession(index: number, endedAt: string, padding: number): Session {
  return {
    id: `ses_t14856_${String(index).padStart(4, '0')}`,
    name: `seed-${index}`,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: endedAt,
    endedAt,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    debriefJson: JSON.stringify({ handoff: { note: `h-${index}` }, padding: 'x'.repeat(padding) }),
  } as Session;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

const MB = 1024 * 1024;

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  heap.reading = null;
  tempDir = await makeProject('cleo-t14856-guard-');
  const accessor = await getTaskAccessor(tempDir);
  // 20 sessions x ~256 KB of debrief = ~5 MB stored.
  for (let i = 0; i < 20; i++) {
    await accessor.upsertSingleSession(
      endedSession(i, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), 256 * 1024),
    );
  }
});

describe('loadSessions heap guard (T14856)', () => {
  it('refuses an unfiltered read that does not fit the heap with E_HEAP_PRESSURE', async () => {
    const accessor = await getTaskAccessor(tempDir);
    // 8 MB limit, 4 MB used: 85% of 8 - 4 = ~2.8 MB free, far below 2 x ~5 MB.
    heap.reading = { used_heap_size: 4 * MB, heap_size_limit: 8 * MB };
    const error = await accessor.loadSessions().then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(CleoError);
    expect((error as CleoError).codeName).toBe('E_HEAP_PRESSURE');
    expect((error as CleoError).code).toBe(1);
    expect((error as CleoError).fix).toContain('cleo session archive');
  });

  it('still serves filtered reads under the same pressure', async () => {
    const accessor = await getTaskAccessor(tempDir);
    heap.reading = { used_heap_size: 4 * MB, heap_size_limit: 8 * MB };
    const rows = await accessor.loadSessions({ id: 'ses_t14856_0003' });
    expect(rows.map((s) => s.id)).toEqual(['ses_t14856_0003']);
  });

  it('keeps the unfiltered read working when the heap has room', async () => {
    const accessor = await getTaskAccessor(tempDir);
    const rows = await accessor.loadSessions();
    expect(rows).toHaveLength(20);
  });
});
