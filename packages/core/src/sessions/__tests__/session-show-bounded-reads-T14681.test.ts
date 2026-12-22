/**
 * Session handoff, debrief show and chain show read sessions by id (T14681).
 *
 * After T14680 bounded `cleo session end`, `getHandoff`, `sessionDebriefShow`
 * and `sessionChainShow` still loaded EVERY session row, debrief and handoff
 * JSON included, so `cleo session handoff|debrief|chain show` could exhaust the
 * heap on a store with thousands of sessions.
 *
 * Proves, on a real store holding more large-debrief sessions than one page:
 *  1. Every `loadSessions` call they make is filtered by id and returns at
 *     most one row, so memory is bounded by the chain, not the table.
 *  2. Their output is what the stored rows say.
 *
 * @task T14681
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, SessionLoadFilter } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Every `loadSessions` call: the filter it passed and how many rows came back. */
const loadCalls: { filter: SessionLoadFilter | undefined; rows: number }[] = [];

vi.mock('../../store/data-accessor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/data-accessor.js')>();
  return {
    ...actual,
    getTaskAccessor: async (...args: Parameters<typeof actual.getTaskAccessor>) => {
      const accessor = await actual.getTaskAccessor(...args);
      return new Proxy(accessor, {
        get(target, prop, receiver) {
          if (prop === 'loadSessions') {
            return async (filter?: SessionLoadFilter) => {
              const rows = await target.loadSessions(filter);
              loadCalls.push({ filter, rows: rows.length });
              return rows;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
});

import { sessionChainShow, sessionDebriefShow } from '../../session/engine-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getHandoff } from '../handoff.js';

/** More than one page of ended sessions (the page size is 50). */
const SEEDED_SESSIONS = 120;

let tempDir: string;

/** Seed id for `index`. */
function seedId(index: number): string {
  return `ses_seed_${String(index).padStart(4, '0')}`;
}

/**
 * An ended global session with a large debrief and a handoff. With `linked`,
 * sessions 10–12 form one chain (10 → 11 → 12); every other session stands alone.
 */
function seededSession(index: number, linked = false): Session {
  const endedAt = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
  const inChain = linked && index >= 10 && index <= 12;
  return {
    id: seedId(index),
    name: `seed-${index}`,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: endedAt,
    endedAt,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    ...(inChain && index > 10 ? { previousSessionId: seedId(index - 1) } : {}),
    ...(inChain && index < 12 ? { nextSessionId: seedId(index + 1) } : {}),
    handoffJson: JSON.stringify({ note: `handoff-${index}` }),
    // A large debrief: the payload whose whole-table load exhausted the heap.
    debriefJson: JSON.stringify({ note: `debrief-${index}`, padding: 'x'.repeat(4096) }),
  } as Session;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  loadCalls.length = 0;
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-t14681-'));
  const cleoDir = join(tempDir, '.cleo');
  await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(cleoDir, 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  const accessor = await getTaskAccessor(tempDir);
  for (let i = 0; i < SEEDED_SESSIONS; i++) {
    await accessor.upsertSingleSession(seededSession(i));
  }
  // Link the chain once every row exists (the links are foreign keys).
  for (const i of [10, 11, 12]) {
    await accessor.upsertSingleSession(seededSession(i, true));
  }
  loadCalls.length = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
    () => {},
  );
});

/** Every recorded read was filtered by id and returned at most one row. */
function expectOnlyIdReads(): void {
  expect(loadCalls.length).toBeGreaterThan(0);
  for (const call of loadCalls) {
    expect(call.filter?.id).toBeDefined();
    expect(call.rows).toBeLessThanOrEqual(1);
  }
}

describe('session show commands read sessions by id (T14681)', () => {
  it('getHandoff returns the stored handoff from a one-row read', async () => {
    expect(await getHandoff(tempDir, seedId(42))).toEqual({ note: 'handoff-42' });
    expect(await getHandoff(tempDir, 'ses_missing')).toBeNull();
    expectOnlyIdReads();
  });

  it('T15478 clears stored PR verdicts on debrief and labels legacy handoffs unknown', async () => {
    const accessor = await getTaskAccessor(tempDir);
    const action = { nextAction: 'Merge #3277' };
    const rich = { handoff: { ...action, actionPrStatus: 'verified-open' }, note: 'preserved' };
    await accessor.upsertSingleSession({ ...seededSession(42), debriefJson: JSON.stringify(rich) });
    await accessor.upsertSingleSession({
      ...seededSession(43),
      debriefJson: undefined,
      handoffJson: JSON.stringify(action),
    });
    const handoff = { ...action, actionPrStatus: 'unknown' };
    expect((await sessionDebriefShow(tempDir, seedId(42))).data).toEqual({ ...rich, handoff });
    expect((await sessionDebriefShow(tempDir, seedId(43))).data).toEqual({
      handoff,
      fallback: true,
    });
    expectOnlyIdReads();
  });

  it('sessionDebriefShow returns the stored debrief from a one-row read', async () => {
    const shown = await sessionDebriefShow(tempDir, seedId(42));
    expect(shown.error?.message).toBeUndefined();
    expect(shown.data).toMatchObject({ note: 'debrief-42' });
    const missing = await sessionDebriefShow(tempDir, 'ses_missing');
    expect(missing.error?.code).toBe('E_NOT_FOUND');
    expectOnlyIdReads();
  });

  it('sessionChainShow walks the chain one link at a time', async () => {
    const chain = await sessionChainShow(tempDir, seedId(11));
    expect(chain.error?.message).toBeUndefined();
    expect(chain.data?.map((c) => [c.id, c.position, c.status])).toEqual([
      [seedId(10), 1, 'ended'],
      [seedId(11), 2, 'ended'],
      [seedId(12), 3, 'ended'],
    ]);
    // One read per chain link, each cached: never the table.
    expect(loadCalls.length).toBe(3);
    const missing = await sessionChainShow(tempDir, 'ses_missing');
    expect(missing.error?.code).toBe('E_NOT_FOUND');
    expectOnlyIdReads();
  });
});
