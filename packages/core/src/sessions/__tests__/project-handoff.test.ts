/**
 * Project handoff aggregated across sessions (T14958, axiom requirement 3):
 * ending a small worker never replaces the main project map or hides another
 * workstream, and actor names are provenance, never needed to recover.
 *
 * @task T14958
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { computeBriefing } from '../briefing.js';
import { getLastHandoff, getProjectHandoff, PROJECT_HANDOFF_SESSION_WINDOW } from '../handoff.js';
import { computeResumeBoard } from '../resume-board.js';

let root: string;

/** An ended session with a handoff. */
function ended(
  id: string,
  endedAt: string,
  handoff: { lastTask: string | null; note: string; nextSuggested?: string[] },
  extra: Partial<Session> = {},
): Session {
  return {
    id,
    name: id,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    handoffJson: JSON.stringify({
      lastTask: handoff.lastTask,
      tasksCompleted: [],
      tasksCreated: [],
      decisionsRecorded: 0,
      nextSuggested: handoff.nextSuggested ?? [],
      openBlockers: [],
      openBugs: [],
      note: handoff.note,
      noteChars: handoff.note.length,
      nextAction: null,
      nextActionChars: 0,
    }),
    ...extra,
  } as Session;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-t14958-'));
  await mkdir(join(root, '.cleo', 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  const accessor = await getTaskAccessor(root);
  // The lead's main map, then an epic workstream, then a small worker ends last.
  await accessor.upsertSingleSession(
    ended(
      'ses_lead',
      '2026-01-02T00:00:00.000Z',
      { lastTask: 'T100', note: 'main project map', nextSuggested: ['T101', 'T102'] },
      { agentIdentifier: 'lead' },
    ),
  );
  await accessor.upsertSingleSession(
    ended(
      'ses_epic',
      '2026-01-03T00:00:00.000Z',
      { lastTask: 'T201', note: 'epic lane', nextSuggested: ['T202'] },
      { scope: { type: 'epic', rootTaskId: 'T200', epicId: 'T200' } },
    ),
  );
  await accessor.upsertSingleSession(
    ended(
      'ses_worker',
      '2026-01-04T00:00:00.000Z',
      { lastTask: 'T300', note: 'small worker done', nextSuggested: ['T102'] },
      { agentIdentifier: 'worker-T300' },
    ),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

describe('project handoff aggregated across sessions (T14958)', () => {
  it('keeps every workstream when a small worker ends last', async () => {
    // The newest single handoff is the worker's alone: the old replacement.
    expect((await getLastHandoff(root))?.sessionId).toBe('ses_worker');

    const handoff = await getProjectHandoff(root);
    expect(handoff.workstreams.map((w) => [w.key, w.sessionId])).toEqual([
      ['task:T300', 'ses_worker'],
      ['epic:T200', 'ses_epic'],
      ['task:T100', 'ses_lead'],
    ]);
    expect(handoff.workstreams.find((w) => w.key === 'task:T100')?.note).toBe('main project map');
    expect(handoff.nextSuggested).toEqual(['T102', 'T202', 'T101']);
    expect(handoff).toMatchObject({ sessionsRead: 3, truncated: false });
  });

  it('replaces a workstream only with a newer handoff on the same workstream', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleSession(
      ended('ses_worker2', '2026-01-05T00:00:00.000Z', { lastTask: 'T300', note: 'worker again' }),
    );
    const { workstreams } = await getProjectHandoff(root);
    expect(workstreams).toHaveLength(3);
    expect(workstreams[0]).toMatchObject({ key: 'task:T300', sessionId: 'ses_worker2' });
    expect(workstreams.find((w) => w.key === 'task:T100')?.sessionId).toBe('ses_lead');
  });

  it('records agent names as provenance and needs none to read', async () => {
    const { workstreams } = await getProjectHandoff(root);
    expect(workstreams.map((w) => w.agent)).toEqual(['worker-T300', null, 'lead']);
  });

  it('reads a bounded window of ended sessions and says when it truncated', async () => {
    const accessor = await getTaskAccessor(root);
    for (let i = 0; i < PROJECT_HANDOFF_SESSION_WINDOW; i++) {
      const at = new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString();
      await accessor.upsertSingleSession(ended(`ses_n${i}`, at, { lastTask: null, note: `n${i}` }));
    }
    const handoff = await getProjectHandoff(root);
    expect(handoff.sessionsRead).toBe(PROJECT_HANDOFF_SESSION_WINDOW);
    expect(handoff.truncated).toBe(true);
    expect(handoff.workstreams.length).toBeLessThanOrEqual(20);
  });

  it('cleo briefing and cleo resume both carry the aggregated handoff', async () => {
    const briefing = await computeBriefing(root, { scope: 'global' });
    expect(briefing.projectHandoff?.workstreams.map((w) => w.sessionId)).toEqual([
      'ses_worker',
      'ses_epic',
      'ses_lead',
    ]);
    const board = await computeResumeBoard(root, { prs: false });
    expect(board.projectHandoff.workstreams.map((w) => w.key)).toContain('task:T100');
  });
});
