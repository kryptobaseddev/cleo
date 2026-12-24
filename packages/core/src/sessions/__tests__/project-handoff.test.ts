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
import {
  getLastHandoff,
  getProjectHandoff,
  PROJECT_HANDOFF_SESSION_WINDOW,
  prioritizeHandoffs,
} from '../handoff.js';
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

  describe('T15587 automatic activity and written instructions', () => {
    const closed = (minute: number, patch: object = {}, extra: Partial<Session> = {}) => {
      const at = new Date(Date.UTC(2026, 1, 1, 0, minute)).toISOString();
      return ended(
        'ses_event' + minute,
        at,
        { lastTask: null, note: '' },
        {
          handoffJson: JSON.stringify({
            lastTask: null,
            openBlockers: Array.from({ length: 92 }, (_, i) => 'T' + (5000 + i)),
            nextSuggested: ['T1', 'T2'],
            orphan: { reason: 'harness-gone', closedAt: at, claims: [] },
            continuation: { changedWork: ['T4289: gate.set'] },
            ...patch,
          }),
          name: 'implicit session',
          ...extra,
        },
      );
    };

    it('T15615 keeps ordered steps before 25 newer generated claim actions in all three views', async () => {
      const accessor = await getTaskAccessor(root);
      const scope = { type: 'epic', rootTaskId: 'T800', epicId: 'T800' } as const;
      const steps = ['Check the pending review', 'Verify the owner hold'];
      await accessor.upsertSingleSession(
        closed(
          0,
          {
            lastTask: 'T801',
            continuation: { nextActions: steps },
            orphan: undefined,
          },
          { scope },
        ),
      );
      for (let i = 1; i <= 25; i++) {
        const id = 'T' + (900 + i);
        const action = 'continue ' + id + ' (task): cleo claim adopt ses_event' + i;
        const at = new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString();
        await accessor.upsertSingleSession(
          closed(
            i,
            {
              orphan: { reason: 'harness-gone', closedAt: at, claims: [id] },
              lastTask: id,
              generatedContinuation: true,
              nextAction: action,
              continuation: { nextActions: [action], prHeads: ['#41@aaaaaaa'] },
            },
            { agentIdentifier: 'worker-' + i },
          ),
        );
      }
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      const full = await getProjectHandoff(root, undefined, true);
      for (const view of [board.continuity, board.projectHandoff.workstreams, full.workstreams]) {
        expect(view).toContainEqual(
          expect.objectContaining({
            epicId: 'T800',
            continuation: expect.objectContaining({ nextActions: steps }),
          }),
        );
        expect(view).toContainEqual(
          expect.objectContaining({
            generatedContinuation: true,
            continuation: expect.objectContaining({
              nextActions: [expect.stringContaining('cleo claim adopt')],
            }),
          }),
        );
      }
      expect(board.projectHandoff.cut).toMatchObject({ instructions: 0, holds: 0 });
      expect(full.history?.filter((row) => row.generatedContinuation)).toHaveLength(25);
    });

    it.each([
      5, 10, 20,
    ])('T15615 reserves only one ordinary note when distinct holds overflow %i rows', (limit) => {
      for (const count of [limit + 1, 2 * limit, 4 * limit]) {
        const notes = Array.from({ length: 22 }, (_, i) => ({
          note: 'Updated ' + i,
          lastTask: 'T' + (600 + i),
        }));
        const holds = Array.from({ length: count }, (_, i) => ({ note: 'HOLD ' + i }));
        const view = prioritizeHandoffs([...notes, ...holds], limit).slice(0, limit);
        expect(view).toContain(notes[0]);
        expect(view.filter((row) => row.note.startsWith('HOLD'))).toEqual(
          holds.slice(0, limit - 1),
        );
      }
    });

    it('T15615 ranks a plain update by its own content when the same task has a hold', () => {
      const notes = ['T600', 'T601'].map((lastTask) => ({ lastTask, note: 'Update ' + lastTask }));
      const holds = ['T600', 'T601', 'T600', 'T601'].map((lastTask, i) => ({
        lastTask,
        note: 'HOLD ' + i,
      }));
      const view = prioritizeHandoffs([...notes, ...holds], 5).slice(0, 5);
      expect(view).toEqual([...holds, notes[0]]);
    });

    it('T15615 keeps distinct unscoped HOLDs ahead of 22 task notes without promoting repeated copies', async () => {
      const accessor = await getTaskAccessor(root);
      const plain = { orphan: undefined, continuation: undefined, openBlockers: [] };
      const holds = ['HOLD until release approval', 'HOLD: wait for inventory'];
      for (let i = 0; i < 8; i++)
        await accessor.upsertSingleSession(closed(i, { ...plain, note: holds[i === 0 ? 0 : 1] }));
      for (let i = 8; i < 30; i++)
        await accessor.upsertSingleSession(
          closed(i, { ...plain, lastTask: 'T' + (600 + i), note: 'Updated ' + i }),
        );
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      for (const view of [
        board.continuity,
        board.projectHandoff.workstreams,
        (await getProjectHandoff(root)).workstreams,
      ]) {
        expect(view.map((row) => row.note)).toEqual(expect.arrayContaining(holds));
        expect(view.filter((row) => row.note === holds[1])).toHaveLength(1);
        expect(view.some((row) => row.note === 'Updated 29')).toBe(true);
      }
    });

    it.each([
      'lastTask',
      'blockers',
      'epics',
    ])('T15615 protects distinct global stops under pressure from %s', async (kind) => {
      const accessor = await getTaskAccessor(root);
      const plain = { orphan: undefined, openBlockers: [], continuation: undefined };
      const holds = ['HOLD for the owner', 'STOP awaiting review'];
      for (let i = 0; i < 2; i++) {
        const instruction =
          kind === 'blockers' ? { continuation: { blockers: [holds[i]] } } : { note: holds[i] };
        await accessor.upsertSingleSession(
          closed(i, { ...plain, ...instruction, lastTask: kind === 'lastTask' ? 'T654' : null }),
        );
      }
      for (let i = 2; i < 24; i++) {
        const id = 'T' + (600 + i);
        const epic = { type: 'epic', epicId: id, rootTaskId: id } as const;
        await accessor.upsertSingleSession(
          closed(
            i,
            { ...plain, note: 'Update ' + i, lastTask: id },
            kind === 'epics' ? { scope: epic } : {},
          ),
        );
      }
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      for (const view of [
        board.continuity,
        board.projectHandoff.workstreams,
        (await getProjectHandoff(root)).workstreams,
      ]) {
        expect(view.map((row) => row.continuation?.blockers?.[0] ?? row.note)).toEqual(
          expect.arrayContaining(holds),
        );
      }
    });

    it('preserves epic instructions and an unattributed task hold through newer activity', async () => {
      const accessor = await getTaskAccessor(root);
      const scope = { type: 'epic', rootTaskId: 'T900', epicId: 'T900' } as const;
      const plan = { nextActions: ['Read reviews'], blockers: ['Wait for CI'] };
      const hold = 'HOLD for approval';
      for (const row of [
        closed(0, { orphan: undefined, continuation: plan }, { scope }),
        closed(1, { lastTask: 'T990', note: hold, orphan: undefined, continuation: undefined }),
        closed(2, {}, { scope }),
        closed(3, { lastTask: 'T990' }),
      ])
        await accessor.upsertSingleSession(row);
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      for (const data of [board.projectHandoff, (await computeBriefing(root)).projectHandoff]) {
        expect(data?.workstreams).toContainEqual(
          expect.objectContaining({
            sessionId: 'ses_event0',
            key: 'epic:T900',
            continuation: expect.objectContaining(plan),
          }),
        );
        expect(data?.workstreams).toContainEqual(
          expect.objectContaining({ sessionId: 'ses_event1', note: hold }),
        );
        expect(data).toMatchObject({ truncated: false });
        expect(data?.workstreams.map((w) => w.sessionId)).toEqual(
          expect.arrayContaining(['ses_event2', 'ses_event3']),
        );
      }
    });

    it.each([
      false,
      true,
    ])('protects each epic’s instruction from a burst of newer holds on another epic (own hold = %s)', async (ownHold) => {
      const accessor = await getTaskAccessor(root);
      const scope = (id: string) => ({
        scope: { type: 'epic' as const, epicId: id, rootTaskId: id },
      });
      const plan = {
        lastTask: 'T801',
        note: 'Rebase T801',
        orphan: undefined,
        continuation: undefined,
      };
      await accessor.upsertSingleSession(closed(0, plan, scope('T800')));
      if (ownHold)
        await accessor.upsertSingleSession(
          closed(1, { ...plan, note: 'HOLD until reviewed' }, scope('T800')),
        );
      for (let i = 2; i < 26; i++)
        await accessor.upsertSingleSession(
          closed(
            i,
            {
              lastTask: 'T901',
              note: 'HOLD from writer ' + i,
              continuation: { nextActions: ['Check ' + i] },
            },
            scope('T900'),
          ),
        );
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      for (const view of [
        board.continuity,
        board.projectHandoff.workstreams,
        (await computeBriefing(root)).projectHandoff?.workstreams,
      ]) {
        for (const note of ownHold ? ['Rebase T801', 'HOLD until reviewed'] : ['Rebase T801'])
          expect(view).toContainEqual(
            expect.objectContaining({ note, epicId: 'T800', lastTask: 'T801' }),
          );
        expect(
          view
            ?.filter((row) => row.note?.startsWith('HOLD from writer'))
            .every((row) => row.epicId === 'T900'),
        ).toBe(true);
      }
      expect(board.projectHandoff.truncated).toBe(true);
    });

    it('retains every distinct changed work item and PR head on the same anonymous task', async () => {
      const accessor = await getTaskAccessor(root);
      for (const [i, change] of ['A', 'B', 'C'].entries()) {
        await accessor.upsertSingleSession(
          closed(i, {
            lastTask: 'T5',
            continuation: { changedWork: [change], prHeads: ['#' + (i + 1)] },
          }),
        );
      }
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      for (const view of [board.projectHandoff, (await computeBriefing(root)).projectHandoff]) {
        const changes = view?.workstreams
          .filter((w) => w.lastTask === 'T5')
          .map((w) => w.continuation);
        expect(changes).toMatchObject([
          { changedWork: ['C'], prHeads: ['#3'] },
          { changedWork: ['B'], prHeads: ['#2'] },
          { changedWork: ['A'], prHeads: ['#1'] },
        ]);
      }
    });

    it('keeps the newest non-hold instruction even when the latest note is a hold', async () => {
      const accessor = await getTaskAccessor(root);
      for (let i = 0; i < 23; i++)
        await accessor.upsertSingleSession(
          closed(i, { note: i === 21 ? 'Rebase T5' : 'HOLD for reviewer ' + i, orphan: undefined }),
        );
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      for (const rows of [board.continuity, board.projectHandoff.workstreams]) {
        expect(rows.slice(0, 2).map((row) => row.note)).toEqual([
          'HOLD for reviewer 22',
          'Rebase T5',
        ]);
      }
    });

    // Isolate single-scope burst cases from the three independently authored
    // project fixtures, each of which now receives a reserved slot.
    async function clearSeedHandoffs() {
      const accessor = await getTaskAccessor(root);
      for (const id of ['ses_worker', 'ses_epic', 'ses_lead']) {
        await accessor.upsertSingleSession(
          ended(
            id,
            '2026-01-02T00:00:00.000Z',
            { lastTask: null, note: '' },
            { handoffJson: undefined },
          ),
        );
      }
    }

    it('keeps an empty full section null', async () => {
      await clearSeedHandoffs();
      const raw = await readBriefingRecoverySection(root, 'projectHandoff', { full: true });
      expect(raw).toMatchObject({ content: null, totalTokens: 0, truncated: false });
    });

    it('keeps deliberate completions and counts supersession separately from overflow', async () => {
      const accessor = await getTaskAccessor(root);
      const scope = { type: 'epic', rootTaskId: 'T900', epicId: 'T900' } as const;
      const done = {
        orphan: undefined,
        tasksCompleted: ['T1'],
        continuation: { prHeads: ['head'] },
        openBlockers: [],
      };
      for (const row of [
        closed(
          0,
          { note: 'Do T1', orphan: undefined, openBlockers: ['T999'], continuation: undefined },
          { scope },
        ),
        closed(1, done, { scope }),
        closed(
          2,
          { lastTask: 'T990', orphan: undefined, note: 'Written update' },
          { agentIdentifier: 'worker-a' },
        ),
        closed(3, { ...done, lastTask: 'T990' }, { agentIdentifier: 'worker-b' }),
      ])
        await accessor.upsertSingleSession(row);
      const board = await getProjectHandoff(root);
      expect(board.workstreams[0]).toMatchObject({
        key: 'task:T990',
        sessionId: 'ses_event3',
        tasksCompleted: ['T1'],
      });
      expect(board.workstreams[1]).toMatchObject({
        sessionId: 'ses_event2',
        note: 'Written update',
      });
      expect(board.workstreams[2]).toMatchObject({
        key: 'epic:T900',
        sessionId: 'ses_event1',
        tasksCompleted: ['T1'],
        continuation: { prHeads: ['head'] },
      });
      expect(board.openBlockers).not.toContain('T999');
      expect(board).toMatchObject({ superseded: 1, truncated: false });
    });

    it('keeps earlier holds and blockers through a later note and distinct orphan heads', async () => {
      await clearSeedHandoffs();
      const accessor = await getTaskAccessor(root);
      const notes = ['HOLD for a maintainer', 'Blocked on approval', 'Written update'];
      for (const [i, note] of notes.entries())
        await accessor.upsertSingleSession(
          closed(i, { note, orphan: undefined, continuation: undefined }),
        );
      for (let i = 3; i < 25; i++)
        await accessor.upsertSingleSession(
          closed(i, { lastTask: 'T' + (600 + i), continuation: { prHeads: [String(i)] } }),
        );
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      const section = await readBriefingRecoverySection(root, 'projectHandoff', {
        tokenBound: 1500,
      });
      for (const note of notes) {
        expect(board.continuity).toContainEqual(expect.objectContaining({ note }));
        expect(board.projectHandoff.workstreams).toContainEqual(expect.objectContaining({ note }));
        expect(JSON.parse(section.content!).workstreams).toContainEqual(
          expect.objectContaining({ note }),
        );
      }
      expect(board.projectHandoff.truncated).toBe(true);
    });

    it('keeps a new blocker-only ending and an older HOLD over plain notes from other tasks', async () => {
      const accessor = await getTaskAccessor(root);
      const plain = { orphan: undefined, continuation: undefined, openBlockers: [] };
      const hold = 'HOLD for audit';
      const stop = 'Wait for review';
      await accessor.upsertSingleSession(closed(0, { ...plain, note: hold, lastTask: 'T500' }));
      for (let i = 1; i <= 22; i++) {
        await accessor.upsertSingleSession(
          closed(i, { ...plain, note: 'Updated ' + i, lastTask: 'T' + (500 + i) }),
        );
      }
      await accessor.upsertSingleSession(
        closed(23, { ...plain, continuation: { blockers: [stop] } }),
      );
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      for (const view of [
        board.continuity,
        board.projectHandoff.workstreams,
        (await getProjectHandoff(root)).workstreams,
      ]) {
        expect(view[0]?.continuation?.blockers).toEqual([stop]);
        expect(view).toContainEqual(expect.objectContaining({ note: hold }));
      }
      expect(board.projectHandoff.cut?.holds).toBe(0);
    });

    it('protects the newest instruction from older holds without treating status prose as a hold', async () => {
      const accessor = await getTaskAccessor(root);
      for (let i = 0; i < 21; i++)
        await accessor.upsertSingleSession(
          closed(i, {
            orphan: undefined,
            continuation: { blockers: ['Wait ' + i] },
          }),
        );
      await accessor.upsertSingleSession(
        closed(21, { note: 'Done, no blockers', orphan: undefined }),
      );
      await accessor.upsertSingleSession(
        closed(22, { note: 'Rerun the checks', orphan: undefined }),
      );
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      expect(board.continuity[0]?.note).toBe('Rerun the checks');
      expect(board.projectHandoff.workstreams[0]?.note).toBe('Rerun the checks');
      // Nine distinct stops and the latest plain instruction fit. The
      // three seed notes and older status update remain in history.
      expect(board.projectHandoff.cut).toMatchObject({ holds: 12, instructions: 4 });
      expect(board.continuity.filter((row) => row.continuation?.blockers.length)).toHaveLength(4);
      const full = await getProjectHandoff(root, undefined, true);
      expect(full.history?.map((row) => row.sessionId)).toEqual(
        expect.arrayContaining(['ses_lead', 'ses_epic', 'ses_worker', 'ses_event21']),
      );
      expect(board.continuity).toContainEqual(expect.objectContaining({ id: 'ses_event20' }));
      expect(board.projectHandoff.full).toContain('--full');
      expect(board.continuity.some((row) => row.note === 'Done, no blockers')).toBe(false);
    });

    it('keeps named epic activity and every earlier instruction available on a full read', async () => {
      const accessor = await getTaskAccessor(root);
      const scope = { type: 'epic', rootTaskId: 'T900', epicId: 'T900' } as const;
      await accessor.upsertSingleSession(
        closed(0, { note: 'HOLD: do not merge', orphan: undefined }, { scope }),
      );
      await accessor.upsertSingleSession(
        closed(
          1,
          { continuation: { prHeads: ['unique head'] } },
          { scope, agentIdentifier: 'worker' },
        ),
      );
      await accessor.upsertSingleSession(
        closed(2, { note: 'Rebase T5, rerun CI', orphan: undefined }),
      );
      for (let i = 3; i < 26; i++)
        await accessor.upsertSingleSession(closed(i, { continuation: { prHeads: [String(i)] } }));
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      for (const note of ['HOLD: do not merge', 'Rebase T5, rerun CI'])
        expect(board.projectHandoff.workstreams).toContainEqual(expect.objectContaining({ note }));
      const full = await readBriefingRecoverySection(root, 'projectHandoff', { full: true });
      const all = JSON.parse(full.content!);
      expect(all.history).toHaveLength(all.sessionsRead);
      expect(all.history).toContainEqual(
        expect.objectContaining({
          sessionId: 'ses_event1',
          continuation: expect.objectContaining({ prHeads: ['unique head'] }),
        }),
      );
      expect(all.history).toContainEqual(
        expect.objectContaining({ sessionId: 'ses_event0', note: 'HOLD: do not merge' }),
      );
    });

    it('reserves the newest written hold in a capped section before filling it with actions', async () => {
      const accessor = await getTaskAccessor(root);
      for (let i = 0; i < 19; i++) {
        await accessor.upsertSingleSession(
          closed(i, {
            orphan: undefined,
            continuation: { nextActions: ['a'.repeat(200)] },
          }),
        );
      }
      const note = 'HOLD' + 'x'.repeat(796);
      await accessor.upsertSingleSession(
        closed(20, { note, orphan: undefined, continuation: undefined }),
      );
      const section = await readBriefingRecoverySection(root, 'projectHandoff', {
        tokenBound: 1500,
      });
      expect(section.truncated).toBe(true);
      expect(JSON.parse(section.content!).workstreams[0]?.note).toBe(note);
      expect(Buffer.byteLength(section.content!)).toBeLessThanOrEqual(6000);
    });

    it('retains the latest plain note ahead of older actions even after automatic closures', async () => {
      await clearSeedHandoffs();
      const accessor = await getTaskAccessor(root);
      for (let i = 0; i < 21; i++) {
        await accessor.upsertSingleSession(
          closed(i, { continuation: { nextActions: ['Continue T' + i] } }),
        );
      }
      await accessor.upsertSingleSession(
        closed(21, { orphan: undefined, continuation: undefined, note: 'HOLD: do not merge' }),
      );
      await accessor.upsertSingleSession(closed(22));
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      expect(board.continuity).toHaveLength(5);
      expect(board.continuity[0]).toMatchObject({ id: 'ses_event21', note: 'HOLD: do not merge' });
      expect(board.continuity.slice(1).map((row) => row.id)).toEqual([
        'ses_event20',
        'ses_event19',
        'ses_event18',
        'ses_event17',
      ]);
      const hold = expect.objectContaining({
        sessionId: 'ses_event21',
        note: 'HOLD: do not merge',
      });
      expect(board.projectHandoff.workstreams).toContainEqual(hold);
      expect((await computeBriefing(root)).projectHandoff?.workstreams).toContainEqual(hold);
      for (let i = 23; i < 44; i++) {
        await accessor.upsertSingleSession(closed(i, { continuation: { prHeads: [String(i)] } }));
      }
      const later = await computeResumeBoard(root, { prs: false, mbx: false });
      expect(later.projectHandoff.workstreams).toContainEqual(hold);
      expect((await computeBriefing(root)).projectHandoff?.workstreams).toContainEqual(hold);
    });

    it('recovers the written steps and hold after newer duplicate automatic closures', async () => {
      const accessor = await getTaskAccessor(root);
      const continuation = {
        nextActions: ['Verify checks', 'Read review'],
        blockers: ['Wait for sign-off'],
      };
      await accessor.upsertSingleSession(closed(0, { orphan: undefined, continuation }));
      for (let i = 1; i <= 25; i++) await accessor.upsertSingleSession(closed(i));
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      const selected = board.projectHandoff.workstreams;
      expect(selected.map((w) => w.sessionId)).toEqual([
        'ses_event25',
        'ses_event0',
        'ses_worker',
        'ses_epic',
        'ses_lead',
      ]);
      expect(selected[0]).toMatchObject({
        recoveredActivity: true,
        continuation: { changedWork: ['T4289: gate.set'] },
      });
      expect(selected[1]).toMatchObject({ continuation, nextAction: 'Verify checks' });
      expect(board.continuity.map((row) => row.id)).toEqual(selected.map((row) => row.sessionId));
      expect(board.continuity[0]).toMatchObject({ recoveredActivity: true });
      expect(board.sections.projectHandoff).toMatchObject({
        total: 20,
        returned: 5,
        truncated: true,
      });
      const preview = await readBriefingRecoverySection(root, 'projectHandoff');
      expect(preview.truncated).toBe(true);
      expect(Buffer.byteLength(preview.content!)).toBeLessThanOrEqual(8000);
      const rows = JSON.parse(preview.content!).workstreams;
      expect(rows[0]).toMatchObject({ sessionId: 'ses_event25', recoveredActivity: true });
      expect(rows[1]).toMatchObject({ sessionId: 'ses_event0', continuation });
      const full = await readBriefingRecoverySection(root, 'projectHandoff', { full: true });
      const { history: allRows, ...history } = JSON.parse(full.content!);
      expect(allRows).toHaveLength(29);
      expect(allRows[0].sessionId).toBe('ses_event25');
      expect(history).toMatchObject({ sessionsRead: 29, truncated: true });
      expect(history.workstreams).toHaveLength(20);
      expect(history.workstreams[0].sessionId).toBe('ses_event25');
      expect(history.workstreams[16]).toMatchObject({ sessionId: 'ses_event0', continuation });
      expect(history.openBlockers).toEqual(board.projectHandoff.openBlockers);
      expect((await computeBriefing(root)).projectHandoff).toEqual(history);
    });

    it('retains separate holds and actions even when newer changes are all distinct', async () => {
      const accessor = await getTaskAccessor(root);
      // The three shared setup notes are authored instructions. Isolate this
      // case so the two remaining slots actually exercise distinct activity.
      for (const id of ['ses_lead', 'ses_worker', 'ses_epic'])
        await accessor.upsertSingleSession({
          ...ended(id, '2026-01-01T00:01:00.000Z', { lastTask: null, note: '' }),
          handoffJson: undefined,
        });
      await accessor.upsertSingleSession(
        closed(0, { orphan: undefined, continuation: { blockers: ['Keep the hold'] } }),
      );
      await accessor.upsertSingleSession(
        closed(1, { orphan: undefined, nextAction: 'Check the queue' }),
      );
      for (let i = 2; i <= 26; i++) {
        await accessor.upsertSingleSession(
          closed(i, {
            orphan: undefined,
            note: i === 2 ? 'Written status' : undefined,
            continuation: { changedWork: ['Change ' + i] },
          }),
        );
      }
      const board = await computeResumeBoard(root, { prs: false, mbx: false });
      const rows = board.projectHandoff.workstreams;
      expect(rows).toHaveLength(10);
      expect(rows.every((row) => !row.recoveredActivity)).toBe(true);
      expect(board.continuity.map((row) => row.id)).toEqual([
        'ses_event26',
        'ses_event25',
        'ses_event2',
        'ses_event1',
        'ses_event0',
      ]);
      expect(board.continuity.at(-3)?.note).toBe('Written status');
      expect(board.continuity.at(-1)?.continuation?.blockers).toEqual(['Keep the hold']);
      expect(board.continuity.at(-2)).toMatchObject({
        nextAction: 'Check the queue',
        actionPrStatus: 'unknown',
      });
      const preview = await readBriefingRecoverySection(root, 'projectHandoff');
      const parsed = JSON.parse(preview.content!);
      expect(parsed.openBlockers).toEqual(board.projectHandoff.openBlockers);
      expect(parsed.nextSuggested).toEqual(['T1', 'T2']);
      expect(parsed.workstreams.every((row: object) => !('openBlockers' in row))).toBe(true);
      expect(Buffer.byteLength(preview.content!)).toBeLessThanOrEqual(8000);
      expect(rows.slice(-3)).toMatchObject([
        { sessionId: 'ses_event2', note: 'Written status' },
        { sessionId: 'ses_event1', nextAction: 'Check the queue' },
        { sessionId: 'ses_event0', continuation: { blockers: ['Keep the hold'] } },
      ]);
    });

    it('does not fold authors, task orders, claims, refs, or manually recorded work', async () => {
      const accessor = await getTaskAccessor(root);
      const changes = { changedWork: ['T4289: gate.set'] };
      const repeated = [
        closed(0),
        closed(1, { orphan: undefined }),
        closed(2, { orphan: undefined }),
        closed(3, { nextSuggested: ['T2', 'T1'] }),
        closed(4, { openBlockers: ['T90'] }),
        closed(5, { continuation: { changedWork: ['T4289: complete'] } }),
        closed(6, { continuation: { ...changes, refs: ['D1'] } }),
        closed(7, {}, { agentHandle: 'writer' }),
        closed(8, {
          orphan: { reason: 'harness-gone', closedAt: '2026-02-01T00:08:00.000Z', claims: ['T90'] },
        }),
        closed(9),
      ];
      for (const row of repeated) await accessor.upsertSingleSession(row);
      const all = await getProjectHandoff(root);
      expect(all.workstreams).toHaveLength(13);
      expect(all.truncated).toBe(false);
      const { selectHandoffWorkstreams } = await import('../handoff.js');
      const selected = selectHandoffWorkstreams(all.workstreams, 20, 'resume');
      expect(selected.map((w) => w.sessionId)).toEqual(
        all.workstreams.filter((w) => w.sessionId !== 'ses_event0').map((w) => w.sessionId),
      );
      expect(selected.filter((w) => w.recoveredActivity).map((w) => w.sessionId)).toEqual([
        'ses_event9',
        'ses_event5',
        'ses_event4',
        'ses_event3',
      ]);
    });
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
