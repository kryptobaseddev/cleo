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
import { readBriefingRecoverySection } from '../briefing-recovery.js';
import { getLastHandoff, getProjectHandoff, PROJECT_HANDOFF_SESSION_WINDOW } from '../handoff.js';
import { computeResumeBoard } from '../resume-board.js';

let root: string;

/** An ended session with a handoff. */
function ended(
  id: string,
  endedAt: string,
  handoff: {
    lastTask: string | null;
    note: string;
    nextSuggested?: string[];
    openBlockers?: string[];
    nextAction?: string | null;
    tasksCompleted?: string[];
    continuation?: { nextActions: string[] };
  },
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
      tasksCompleted: handoff.tasksCompleted ?? [],
      tasksCreated: [],
      decisionsRecorded: 0,
      nextSuggested: handoff.nextSuggested ?? [],
      openBlockers: handoff.openBlockers ?? [],
      openBugs: [],
      note: handoff.note,
      noteChars: handoff.note.length,
      nextAction: handoff.nextAction ?? null,
      nextActionChars: handoff.nextAction?.length ?? 0,
      continuation: handoff.continuation,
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

  it('retains the project map after more than twenty empty global sessions (T15276)', async () => {
    const accessor = await getTaskAccessor(root);
    for (let i = 0; i < 26; i++) {
      const at = new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString();
      await accessor.upsertSingleSession(ended(`ses_empty${i}`, at, { lastTask: null, note: '' }));
    }

    const full = await getProjectHandoff(root);
    expect(full).toMatchObject({ sessionsRead: 29, truncated: true });
    expect(full.workstreams).toHaveLength(20);
    expect(full.workstreams.at(-1)).toMatchObject({ key: 'task:T100', note: 'main project map' });
    expect(full.workstreams[0]?.sessionId).toBe('ses_empty25');
    const briefing = await computeBriefing(root, { scope: 'global' });
    expect(briefing.projectHandoff).toEqual(full);
    const board = await computeResumeBoard(root, { prs: false });
    expect(board.projectHandoff.workstreams.map((w) => w.sessionId)).toEqual([
      'ses_empty25',
      'ses_worker',
      'ses_epic',
      'ses_lead',
    ]);
    expect(board.sections.projectHandoff).toEqual({
      total: 20,
      returned: 4,
      truncated: true,
      full: 'cleo briefing inject --section projectHandoff --full',
    });
  });

  it('keeps a single copy of the repeated Axiom snapshot with the real next action (T15276)', async () => {
    const accessor = await getTaskAccessor(root);
    const openBlockers = Array.from({ length: 92 }, (_, i) => `T${5000 + i}`);
    const nextSuggested = ['T1', 'T2', 'T3'];
    for (let i = 0; i < 20; i++) {
      const at = new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString();
      await accessor.upsertSingleSession(
        ended(`ses_repeat${i}`, at, {
          lastTask: i === 12 ? 'T4168' : null,
          note: '',
          nextSuggested,
          openBlockers,
          nextAction: i === 12 ? 'Verify the queued review' : null,
        }),
      );
    }
    const board = await computeResumeBoard(root, { prs: false });
    const preview = board.projectHandoff;
    const repeats = preview.workstreams.filter((w) => w.sessionId.startsWith('ses_repeat'));
    expect(repeats).toEqual([
      expect.objectContaining({
        sessionId: 'ses_repeat12',
        nextAction: 'Verify the queued review',
        nextSuggested,
        openBlockers,
      }),
    ]);
    expect(preview.openBlockers).toEqual(openBlockers);
    const raw = await readBriefingRecoverySection(root, 'projectHandoff', { full: true });
    expect(raw.truncated).toBe(false);
    const full = JSON.parse(raw.content ?? '');
    expect(full.workstreams).toHaveLength(20);
    expect(full.workstreams[0].sessionId).toBe('ses_repeat19');
    expect(preview.nextSuggested).toEqual(full.nextSuggested);
    expect(board.sections.projectHandoff).toMatchObject({
      returned: 4,
      total: 20,
      truncated: true,
      full: raw.full,
    });
    expect(JSON.stringify(preview).length).toBeLessThan(JSON.stringify(full).length / 4);
  });

  it('keeps both task orders and only the newest identical snapshot below the cap (T15292)', async () => {
    const accessor = await getTaskAccessor(root);
    const steps = [
      ['T1', 'T2'],
      ['T1', 'T2'],
      ['T2', 'T1'],
    ];
    for (const [i, nextSuggested] of steps.entries()) {
      await accessor.upsertSingleSession(
        ended(`ses_order${i}`, new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString(), {
          note: '',
          lastTask: null,
          nextSuggested,
        }),
      );
    }
    const board = await computeResumeBoard(root, { prs: false, mbx: false });
    const ordered = board.projectHandoff.workstreams.filter((w) =>
      w.sessionId.startsWith('ses_order'),
    );
    expect(ordered.map((w) => [w.sessionId, w.nextSuggested])).toEqual([
      ['ses_order2', ['T2', 'T1']],
      ['ses_order1', ['T1', 'T2']],
    ]);
  });

  it('keeps distinct evidence and the latest representative for each ordered snapshot (T15276)', async () => {
    const accessor = await getTaskAccessor(root);
    const rows: Array<Partial<Parameters<typeof ended>[2]>> = [
      { nextAction: 'Run review' },
      { tasksCompleted: ['T77'] },
      { note: 'One note' },
      { note: 'One note' },
      { continuation: { nextActions: ['Continue from the saved branch'] } },
      { nextSuggested: ['T1', 'T2'] },
      { nextSuggested: ['T1', 'T2'], note: '   ' },
      { nextSuggested: ['T2', 'T1'] },
      { openBlockers: ['T9'] },
    ];
    for (const [i, fields] of rows.entries()) {
      await accessor.upsertSingleSession(
        ended(`ses_diff${i}`, new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString(), {
          note: '',
          lastTask: null,
          ...fields,
        }),
      );
    }
    const board = await computeResumeBoard(root, { prs: false });
    const selected = board.projectHandoff.workstreams;
    expect(selected.map((w) => w.sessionId)).toEqual([
      'ses_diff8',
      'ses_diff7',
      'ses_diff4',
      'ses_diff3',
      'ses_diff2',
      'ses_diff1',
      'ses_diff0',
      'ses_worker',
      'ses_epic',
      'ses_lead',
    ]);
    expect(selected.find((w) => w.sessionId === 'ses_diff4')?.nextAction).toBe(
      'Continue from the saved branch',
    );
    expect(board.projectHandoff.openBlockers).toEqual(['T9']);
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

  it('reads a handoff stored with a full coverage report as if it had none (T15476)', async () => {
    const accessor = await getTaskAccessor(root);
    const at = '2026-01-06T00:00:00.000Z';
    const note = 'quoted ,"lastTask":"T999" and {"knowledgeCoverage":{';
    const lean = ended('ses_big', at, { lastTask: 'T400', note });
    const knowledgeCoverage = { status: 'failed', reasons: ['x ,"lastTask":"T998"'] };
    const full = { knowledgeCoverage, ...JSON.parse(lean.handoffJson as string) };
    await accessor.upsertSingleSession({ ...lean, handoffJson: JSON.stringify(full) });
    const { workstreams } = await getProjectHandoff(root);
    expect(workstreams[0]).toMatchObject({ key: 'task:T400', sessionId: 'ses_big', note });
    expect((await getLastHandoff(root))?.handoff).toEqual(full);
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
