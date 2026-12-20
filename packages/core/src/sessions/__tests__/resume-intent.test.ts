/**
 * Intent as a byproduct of normal work (T14997 · D11268): what `cleo resume`
 * shows per in-flight task is read from what agents already write, and a fresh
 * session in another harness, with no handoff doc and no session-end note,
 * picks up an in-flight PR train from it.
 *
 * @task T14997
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LinkedPr, ResumeMergeQueue, Session, Task } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storeDecision } from '../../memory/decisions.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { taskUpdate } from '../../tasks/update.js';
import { computeResumeBoard } from '../resume-board.js';
import {
  buildIntent,
  mbxIntentFromSearch,
  noteIntent,
  prBodySummary,
  readMbxIntents,
  waitOf,
} from '../resume-intent.js';

const AT = '2026-12-01T00:00:00.000Z';
const PAST = '2026-12-02T00:00:00.000Z';

describe('intent sources (T14997)', () => {
  it('reads the newest stamped task note', () => {
    expect(
      noteIntent(
        JSON.stringify(['2026-12-16 10:00:00 UTC: old', '2026-12-16 11:00:00 UTC: rebase #7']),
      ),
    ).toEqual({ source: 'note', at: '2026-12-16T11:00:00.000Z', text: 'rebase #7', ref: null });
    expect(noteIntent('[]')).toBeNull();
    expect(noteIntent('not json')).toBeNull();
  });

  it('takes the first prose line of a PR body, skipping headings and directives', () => {
    expect(
      prBodySummary('## Summary\n\nCloses: T1 AC1\n- Resume reads intent from notes.\nmore'),
    ).toBe('Resume reads intent from notes.');
    expect(prBodySummary('Refs: T1 AC1\n<!-- x -->')).toBeNull();
  });

  it('orders sources newest first and names each source', () => {
    const verdictPr: LinkedPr = {
      taskId: 'T1',
      prNumber: 7,
      headSha: 'h2',
      state: 'OPEN',
      ciState: 'success',
      refreshedAt: '2026-12-16T09:00:00.000Z',
      verdicts: [
        {
          id: 'V1',
          ac: 'AC1',
          verdict: 'met',
          reviewer: { sessionId: 's', agentId: 'rev' },
          headSha: 'h1',
          stale: true,
          createdAt: '2026-12-16T12:00:00.000Z',
        },
      ],
      staleVerdictCount: 1,
    };
    const intent = buildIntent({
      notesJson: JSON.stringify(['2026-12-16 11:00:00 UTC: waiting on CI']),
      commit: { sha: 'abc1234', at: '2026-12-16T10:00:00.000Z', subject: 'feat(T1): x' },
      linkedPrs: [verdictPr],
      prBodies: [{ number: 7, body: 'Adds x.', at: '2026-12-16T09:00:00.000Z' }],
      ownerQuestion: null,
      decisions: [
        {
          id: 'D9',
          decision: 'do not merge #7 until #6 lands',
          rationale: 'shared migration',
          decidedBy: 'owner',
          state: 'accepted',
          at: '2026-12-16T13:00:00.000Z',
        },
      ],
      mbx: null,
    });
    expect(intent.sources.map((s) => s.source)).toEqual([
      'decision',
      'verdict',
      'note',
      'commit',
      'pr',
    ]);
    expect(intent.latest).toMatchObject({
      source: 'decision',
      text: 'do not merge #7 until #6 lands (why: shared migration)',
      ref: 'D9',
    });
    expect(intent.sources[1]).toMatchObject({
      text: 'AC1 met on #7 by rev (stale head)',
      ref: 'V1',
    });
    expect(intent.sources[3]).toMatchObject({ ref: 'abc1234', text: 'feat(T1): x' });
    expect(intent.sources[4]).toMatchObject({ ref: '#7', text: 'Adds x.' });
  });

  it('marks a wait due once its time has passed', () => {
    expect(waitOf(null, 'x', null, AT)).toBeNull();
    expect(waitOf('person', 'kimi-dev replies', PAST, AT)).toEqual({
      on: 'person',
      for: 'kimi-dev replies',
      until: PAST,
      due: false,
    });
    expect(waitOf('pr', null, AT, PAST)?.due).toBe(true);
  });

  it('keeps successful mailbox reads on either side of a failed search', async () => {
    expect(
      mbxIntentFromSearch(
        JSON.stringify([
          { id: 'm1', from: 'a', subject: 'old', created_at: '2026-12-16T01:00:00Z' },
          { id: 'm2', from: 'b', subject: 'T1 rebased', created_at: '2026-12-16T02:00:00Z' },
        ]),
      ),
    ).toEqual({ source: 'mbx', at: '2026-12-16T02:00:00.000Z', text: 'b: T1 rebased', ref: 'm2' });
    const calls: string[] = [];
    const read = await readMbxIntents(['T1', 'T2', 'T3'], async (id) => {
      calls.push(id);
      if (id === 'T2') throw new Error('no current identity lease');
      return { source: 'mbx', at: AT, text: id, ref: null };
    });
    expect(calls).toEqual(['T1', 'T2', 'T3']);
    expect([...read.byTask.keys()]).toEqual(['T1', 'T3']);
    expect(read.warning).toBe('mbx threads: not read (no current identity lease)');
  });
});

it('starts ten searches together and stops waiting for only the stalled one', async () => {
  vi.useFakeTimers();
  try {
    const ids = Array.from({ length: 11 }, (_, i) => `T${i}`);
    const reader = vi.fn(async (id: string) => {
      if (id === 'T1') return new Promise<never>(() => {});
      return { source: 'mbx' as const, at: AT, text: id, ref: null };
    });
    const pending = readMbxIntents(ids, reader);
    expect(reader.mock.calls.flat()).toEqual(ids.slice(0, 10));
    await vi.advanceTimersByTimeAsync(2000);
    const result = await pending;
    expect(result.warning).toContain('deadline exceeded');
    expect([...result.byTask.keys()]).toEqual(ids.slice(0, 10).filter((id) => id !== 'T1'));
  } finally {
    vi.useRealTimers();
  }
});

let root: string;

/** A session row in one harness. */
function session(id: string, agent: string, provider: string, status: Session['status']): Session {
  return {
    id,
    name: id,
    status,
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: AT,
    agentIdentifier: agent,
    providerId: provider,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
  } as Session;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-t14997-'));
  await mkdir(join(root, '.cleo', 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

it('reuses mailbox intent only for the same bound identity, project and page', async () => {
  const mbx = await import('../../orchestrate/agentmbx.js');
  const paths = await import('@cleocode/paths');
  const platform = paths.getCleoPlatformPaths();
  const location = vi
    .spyOn(paths, 'getCleoPlatformPaths')
    .mockReturnValue({ ...platform, cache: root });
  let name = 'alice';
  const search = vi.fn();
  const runner = vi.spyOn(mbx, 'runnerOf').mockReturnValue(async (args) => {
    if (args[0] === 'search') search();
    const stdout = JSON.stringify(
      args[0] === 'status'
        ? { identity: { name, state: name ? 'bound' : 'unbound' } }
        : [{ subject: name }],
    );
    return { stdout, stderr: '', exitCode: 0, missing: false };
  });
  try {
    const read = async (id = 'T1', project = root) =>
      (await readMbxIntents([id], undefined, project)).byTask.get(id)?.text;
    expect(await read()).toBe('alice');
    expect(await read()).toBe('alice');
    expect(search).toHaveBeenCalledTimes(1);
    name = 'bob';
    expect(await read()).toBe('bob');
    await read('T2');
    await read('T2', join(root, 'other'));
    expect(search).toHaveBeenCalledTimes(4);
    name = '';
    expect(await read('T2')).toBeUndefined();
  } finally {
    runner.mockRestore();
    location.mockRestore();
  }
});

describe('a fresh session resumes an in-flight PR train with no handoff (T14997)', () => {
  it('shows intent, wait and decisions written by a crashed worker in another harness', async () => {
    const accessor = await getTaskAccessor(root);
    // Harness A (claude) worked T9101 and T9102, then crashed: no session end, no note, no doc.
    await accessor.upsertSingleSession(
      session('ses_claude', 'claude-worker', 'claude-code', 'active'),
    );
    for (const id of ['T9101', 'T9102'])
      await accessor.upsertSingleTask({
        id,
        title: `Train ${id}`,
        description: '',
        status: 'pending',
        priority: 'high',
        type: 'task',
        parentId: null,
        position: Number(id.slice(1)),
        positionVersion: 0,
        size: 'small',
        createdAt: AT,
        updatedAt: AT,
      } as Task);
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    db.prepare(
      `UPDATE tasks_tasks SET status = 'active', claimed_by_session = 'ses_claude',
         claimed_by_agent = 'claude-worker', claimed_at = ?, lease_expires_at = ? WHERE id IN ('T9101', 'T9102')`,
    ).run(AT, PAST);

    // What harness A wrote during normal work.
    expect(
      (await taskUpdate(root, 'T9101', { notes: 'rebased on main; rerun CI on #501 next' }))
        .success,
    ).toBe(true);
    expect(
      (
        await taskUpdate(root, 'T9102', {
          waitingOn: 'pr',
          waitingFor: '#501 merged',
          waitingUntil: '2026-12-01T06:00:00Z',
        })
      ).success,
    ).toBe(true);
    await storeDecision(root, {
      type: 'process',
      decision: 'do not merge #502 until #501 lands',
      rationale: 'both touch the same migration',
      confidence: 'high',
      contextTaskId: 'T9102',
    });
    await linkTaskPr(
      root,
      { taskId: 'T9101', prNumber: 501 },
      { readPr: async () => ({ headSha: 'c'.repeat(40), state: 'OPEN', ciState: 'pending' }) },
      { CLEO_AGENT_ID: 'claude-worker' },
    );
    const queue: ResumeMergeQueue = {
      available: true,
      prs: [
        {
          number: 501,
          headSha: 'c'.repeat(40),
          review: 'ready',
          action: 'wait',
          reason: 'CI',
          tasks: ['T9101'],
        },
        {
          number: 502,
          headSha: 'd'.repeat(40),
          review: 'ready',
          action: 'wait',
          reason: 'after #501',
          tasks: ['T9102'],
        },
      ],
    };
    const bodies = new Map([
      [501, '## Summary\nMoves the importer onto the new store.\n\nCloses: T9101 AC1'],
      [502, 'Retires the old importer once #501 lands.\nCloses: T9102 AC1'],
    ]);

    // Harness B (codex), fresh: knows only the project path.
    vi.stubEnv('CLEO_AGENT_ID', 'codex-lead');
    const board = await computeResumeBoard(root, {
      readMergeQueue: async () => ({ queue, bodies }),
      mbx: false,
    });
    const byId = new Map(board.tasks.items.map((item) => [item.id, item]));
    const t1 = byId.get('T9101');
    const t2 = byId.get('T9102');

    // Both are paused (lease lapsed): respawnable, with what to do next.
    expect(t1?.stateClass).toBe('paused');
    expect(t1?.intent?.latest).toMatchObject({
      source: 'note',
      text: 'rebased on main; rerun CI on #501 next',
    });
    expect(t1?.intent?.sources.map((s) => s.source)).toEqual(
      expect.arrayContaining(['note', 'pr']),
    );
    expect(t1?.intent?.sources.find((s) => s.source === 'pr')).toMatchObject({
      ref: '#501',
      text: 'Moves the importer onto the new store.',
    });
    expect(t1?.linkedPrs.map((pr) => pr.prNumber)).toEqual([501]);

    // The external wait is task state with its trigger, due once its time passed.
    expect(t2?.waitingOn).toBe('pr');
    expect(t2?.wait).toEqual({
      on: 'pr',
      for: '#501 merged',
      until: '2026-12-01T06:00:00.000Z',
      due: true,
    });
    // The owner fence sits on the task it fences, with its reason.
    expect(t2?.decisions[0]).toMatchObject({
      decision: 'do not merge #502 until #501 lands',
      rationale: 'both touch the same migration',
    });
    expect(t2?.intent?.sources.map((s) => s.source)).toEqual(
      expect.arrayContaining(['decision', 'pr']),
    );
    expect(board.respawn.map((r) => r.taskId).sort()).toEqual(['T9101', 'T9102']);
    // Nothing came from a handoff: no session ended, so continuity holds none.
    expect(board.continuity).toEqual([]);
  });

  it('refuses a wait trigger on a task that waits on nothing, and clears it with the wait', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleTask({
      id: 'T9201',
      title: 'Lone',
      description: '',
      status: 'pending',
      priority: 'medium',
      type: 'task',
      parentId: null,
      position: 1,
      positionVersion: 0,
      size: 'small',
      createdAt: AT,
      updatedAt: AT,
    } as Task);
    const refused = await taskUpdate(root, 'T9201', { waitingFor: 'someone' });
    expect(refused.success).toBe(false);
    expect((await taskUpdate(root, 'T9201', { waitingUntil: 'soon' })).success).toBe(false);
    expect(
      (await taskUpdate(root, 'T9201', { waitingOn: 'person', waitingFor: 'kimi-dev replies' }))
        .success,
    ).toBe(true);
    expect((await accessor.loadSingleTask('T9201'))?.waitingFor).toBe('kimi-dev replies');
    // Moving the wait elsewhere drops the old trigger; the same value keeps it.
    expect(
      (await taskUpdate(root, 'T9201', { waitingUntil: '2026-12-20T00:00:00Z' })).success,
    ).toBe(true);
    expect((await taskUpdate(root, 'T9201', { waitingOn: 'person' })).success).toBe(true);
    expect((await accessor.loadSingleTask('T9201'))?.waitingFor).toBe('kimi-dev replies');
    expect((await taskUpdate(root, 'T9201', { waitingOn: 'pr' })).success).toBe(true);
    const moved = await accessor.loadSingleTask('T9201');
    expect(moved?.waitingOn).toBe('pr');
    expect(moved?.waitingFor ?? null).toBeNull();
    expect(moved?.waitingUntil ?? null).toBeNull();
    expect(
      (await taskUpdate(root, 'T9201', { waitingOn: 'ci', waitingFor: 'main green' })).success,
    ).toBe(true);
    expect((await accessor.loadSingleTask('T9201'))?.waitingFor).toBe('main green');
    expect((await taskUpdate(root, 'T9201', { waitingOn: 'none' })).success).toBe(true);
    const cleared = await accessor.loadSingleTask('T9201');
    expect(cleared?.waitingOn ?? null).toBeNull();
    expect(cleared?.waitingFor ?? null).toBeNull();
  });
});
