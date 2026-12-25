/**
 * Standing lead directives (T15642): shown in full whatever is written later,
 * never edited or dropped, and a STOP written only at session end is kept.
 *
 * @task T15642
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Session, Task } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capEnvelopeData } from '../../dispatch/mvi-projection.js';
import { writeProjectResumeAnchors } from '../../project-info.js';
import {
  computeHandoff,
  isSessionHold,
  persistHandoff,
  readSessionHoldPage,
} from '../../sessions/handoff.js';
import { createLeadStartup } from '../../sessions/lead-startup.js';
import {
  computeFittedResumeBoard,
  computeResumeSummary,
  readResumeLead,
} from '../../sessions/resume-board.js';
import { getTaskAccessor } from '../data-accessor.js';
import { resolveDualScopeDbPath } from '../dual-scope-db.js';
import {
  addLeadDirective,
  captureSessionHolds,
  DIRECTIVE_BUDGET_BYTES,
  fitDirectives,
  listLeadDirectives,
  readResumeDirectives,
  replaceLeadDirective,
  retireLeadDirective,
  sessionHolds,
} from '../lead-directives.js';
import { getNativeTasksDb } from '../sqlite.js';

const AT = '2026-01-01T00:00:00.000Z';
const PROJECT = 'lead-directive-project';
let root: string;

const task = (id: string): Task =>
  ({
    id,
    title: `Work ${id}`,
    description: `Notes for ${id}`,
    status: 'pending',
    priority: 'medium',
    type: 'task',
    parentId: null,
    position: 1,
    positionVersion: 0,
    size: 'medium',
    createdAt: AT,
    updatedAt: AT,
  }) as Task;

/** Store an ended session, then persist its handoff as `cleo session end` does. */
async function end(id: string, note: string, blockers: string[] = []): Promise<void> {
  await (await getTaskAccessor(root)).upsertSingleSession({
    id,
    name: id,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: AT,
    endedAt: AT,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    agentIdentifier: `agent-${id}`,
  } as Session);
  const handoff = await computeHandoff(root, {
    sessionId: id,
    note,
    ...(blockers.length && { continuation: { blockers } }),
  });
  await persistHandoff(root, id, handoff);
}

const texts = async () => (await readResumeDirectives(root))?.current.map((d) => d.text);

beforeEach(async () => {
  for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CLEO_SESSION_ID', 'CLEO_AGENT_ID'])
    vi.stubEnv(key, undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-t15642-'));
  await mkdir(join(root, '.cleo', 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  await writeFile(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: PROJECT, name: 'Directives' }),
  );
  await writeFile(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  const accessor = await getTaskAccessor(root);
  for (const id of ['T1', 'T2']) await accessor.upsertSingleTask(task(id));
  writeProjectResumeAnchors(root, PROJECT, {
    schemaVersion: 1,
    projectId: PROJECT,
    rootTaskIds: ['T2'],
    source: { kind: 'task', id: 'T1' },
    continuation: { kind: 'task', id: 'T1' },
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

describe('standing directives on every lead read (T15642 AC1)', () => {
  it('stay in full on the board, resume and the hook evidence behind 30 later notes', async () => {
    const first = `Ship stable releases, not only canaries. ${'Keep this. '.repeat(60)}End.`;
    await addLeadDirective(root, { text: first });
    await addLeadDirective(root, { text: 'Never merge with --admin.', taskId: 'T2' });
    const note = getNativeTasksDb(root)?.prepare(
      'UPDATE tasks_tasks SET notes_json = ? WHERE id = ?',
    );
    const notes = Array.from({ length: 30 }, (_, i) => `Later note ${i} ${'x'.repeat(6000)}`);
    for (const id of ['T1', 'T2']) note?.run(JSON.stringify(notes), id);

    const expected = [
      expect.objectContaining({ taskId: 'T1', text: first }),
      expect.objectContaining({ taskId: 'T2', text: 'Never merge with --admin.' }),
    ];
    const board = await readResumeLead(root, false);
    expect(board).toMatchObject({ directives: { current: expected } });
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    // The notes gave way: only one of the two fits beside the directives.
    expect(board.roots.some((r) => r.withheld)).toBe(true);

    const summary = await computeResumeSummary(root);
    expect(summary.projectAnchors.directives?.current).toEqual(expected);
    const fitted = await computeFittedResumeBoard(root, {
      mbx: false,
      readMergeQueue: async () => ({ available: true, prs: [] }),
    });
    expect(fitted.board.summary?.projectAnchors.directives?.current).toEqual(expected);
    // The projection an agent reads is cut to a byte cap; the directives are not.
    const cut = capEnvelopeData(
      { ...fitted.board.summary, filler: Array(400).fill('y'.repeat(200)) },
      { fullView: 'cleo resume --full' },
    );
    expect(cut.capped).toBe(true);
    expect(cut.data).toMatchObject({ projectAnchors: { directives: { current: expected } } });

    const hook = await createLeadStartup(async () => ({
      success: true,
      data: await readResumeLead(root, false),
    }))({ projectRoot: root, projectId: PROJECT });
    expect(hook.board?.directives?.current).toEqual(expected);
  });

  it('binds the directives to the board cursor and leaves a project without any unchanged', async () => {
    getNativeTasksDb(root)
      ?.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
      .run('["Review the queue"]', 'T1');
    const none = await readResumeLead(root, false);
    expect(none).not.toHaveProperty('directives');
    expect(none.recheckCursor).toBeTruthy();
    await addLeadDirective(root, { text: 'Hold releases.' });
    expect((await readResumeLead(root, false)).recheckCursor).not.toBe(none.recheckCursor);
  });

  it('preserves standing write order across session ends in one millisecond', async () => {
    const expected = Array.from({ length: 12 }, (_, i) => `STOP merging lane ${i}.`);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(AT));
    try {
      for (let i = 0; i < expected.length; i += 3) {
        await captureSessionHolds(root, `ses_${i}`, {
          note: expected.slice(i, i + 2).join('\n\n'),
        });
        await addLeadDirective(root, { text: expected[i + 2]! });
      }
    } finally {
      now.mockRestore();
    }
    const all = await listLeadDirectives(root);
    expect(all.map((d) => d.createdAt)).toEqual(expected.map(() => AT));
    expect(all.map((d) => d.text)).toEqual(expected);
    expect((await readResumeLead(root, false)).directives?.current.map((d) => d.text)).toEqual(
      expected,
    );
  });

  it('never refuses a directive for size: a read counts what does not fit and names the list', async () => {
    const stop = (i: number) => `STOP merging lane ${i} until its review is recorded.`;
    for (let i = 0; i < 45; i++) await captureSessionHolds(root, `ses_${i}`, { note: stop(i) });
    for (let i = 0; i < 4; i++)
      await addLeadDirective(root, { text: `Rule ${i}. ${'Keep this. '.repeat(60)}` });
    const all = await listLeadDirectives(root);
    expect(all).toHaveLength(49);

    const board = await readResumeLead(root, false);
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    const shown = board.directives?.current.map((d) => d.text) ?? [];
    // Every STOP whole, before any other directive.
    expect(shown).toEqual(Array.from({ length: 45 }, (_, i) => stop(i)));
    expect(board.directives?.omitted).toEqual({
      holds: 0,
      others: 4,
      read: 'cleo session directive list',
    });
    const hook = await createLeadStartup(async () => ({ success: true, data: board }))({
      projectRoot: root,
      projectId: PROJECT,
    });
    expect(hook.incomplete).toContain('directives');
    // The full board has the room, so it shows every STOP.
    const { board: full } = await computeFittedResumeBoard(root, {
      mbx: false,
      readMergeQueue: async () => ({ available: true, prs: [] }),
    });
    expect(full.summary?.projectAnchors.directives).toMatchObject({
      current: all.slice(0, 45).map(({ id, text }) => ({ id, text })),
      omitted: { holds: 0, others: 4 },
    });
  });

  it('refuses blank text, a credential and an unknown task without writing', async () => {
    const secret = `Use ${'ghp_'}${'a1B2'.repeat(9)}`;
    for (const input of [{ text: '  ' }, { text: secret }, { text: 'Go', taskId: 'T404' }])
      await expect(addLeadDirective(root, input)).rejects.toMatchObject({
        fix: expect.any(String),
      });
    expect(await listLeadDirectives(root)).toEqual([]);
  });
});

describe('replacing and retiring a directive (T15642 AC2)', () => {
  it('keeps the old text listed as superseded or retired, with why', async () => {
    const { directive: a } = await addLeadDirective(root, { text: 'Three reviewers.' });
    const { directive: b, superseded } = await replaceLeadDirective(root, {
      id: a.id,
      text: 'Two reviewers.',
      reason: 'Owner changed it',
    });
    expect(superseded).toMatchObject({ id: a.id, state: 'superseded', supersededBy: [b.id] });
    expect(b).toMatchObject({ state: 'current', supersedes: a.id, taskId: 'T1' });
    expect(await readResumeDirectives(root)).toMatchObject({
      current: [{ id: b.id, text: 'Two reviewers.', supersedes: a.id }],
      superseded: 1,
      retired: 0,
      cli: 'cleo session directive list',
    });

    await retireLeadDirective(root, { id: b.id, reason: 'Release shipped' });
    expect(await listLeadDirectives(root)).toMatchObject([
      { text: 'Three reviewers.', state: 'superseded', reason: 'Owner changed it' },
      { text: 'Two reviewers.', state: 'retired', reason: 'Release shipped' },
    ]);
    expect(await readResumeDirectives(root)).toMatchObject({
      current: [],
      superseded: 1,
      retired: 1,
    });
    for (const id of [a.id, b.id, 'missing']) {
      await expect(replaceLeadDirective(root, { id, text: 'Again' })).rejects.toThrow();
      await expect(retireLeadDirective(root, { id, reason: 'Again' })).rejects.toThrow();
    }
    expect(await listLeadDirectives(root)).toHaveLength(2);
  });

  it('refuses the later of two concurrent replacements and keeps every concurrent add', async () => {
    const { directive } = await addLeadDirective(root, { text: 'Base' });
    // A second writer on its own connection holds the write lock with an uncommitted replacement.
    const peer = new Worker(
      `const { DatabaseSync } = require('node:sqlite');
       const { parentPort, workerData } = require('node:worker_threads');
       const db = new DatabaseSync(workerData.file);
       db.exec('BEGIN IMMEDIATE');
       const add = db.prepare("INSERT INTO tasks_lead_records (id, kind, body_json, supersedes, created_at) VALUES (?, 'directive', ?, ?, '2099-01-01T00:00:00.000Z')");
       add.run('peer-replace', '{"text":"Peer replacement"}', workerData.id);
       add.run('peer-add', '{"text":"Peer hold"}', null);
       parentPort.postMessage('locked');
       setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);`,
      {
        eval: true,
        workerData: { file: resolveDualScopeDbPath('project', root), id: directive.id },
      },
    );
    const exited = new Promise((resolve) => peer.once('exit', resolve));
    await new Promise((resolve, reject) => {
      peer.once('message', resolve);
      peer.once('error', reject);
    });
    await expect(
      replaceLeadDirective(root, { id: directive.id, text: 'My replacement' }),
    ).rejects.toMatchObject({
      code: ExitCode.VERSION_CONFLICT,
      message: expect.stringContaining('peer-replace'),
      fix: expect.stringContaining('cleo session directive list'),
    });
    await exited;
    await addLeadDirective(root, { text: 'My hold' });
    expect((await texts())?.sort()).toEqual(['My hold', 'Peer hold', 'Peer replacement']);
  });

  it('shows both when two devices replaced the same directive, and names an unreadable one', async () => {
    const { directive } = await addLeadDirective(root, { text: 'Base' });
    const insert = getNativeTasksDb(root)?.prepare(
      `INSERT INTO tasks_lead_records (id, kind, body_json, supersedes, created_at)
       VALUES (?, ?, ?, ?, '2099-01-01T00:00:00.000Z')`,
    );
    insert?.run('peer-1', 'directive', '{"text":"From A"}', directive.id);
    insert?.run('peer-2', 'directive', '{"text":"From B"}', directive.id);
    insert?.run('peer-3', 'directive', 'not json', null);
    insert?.run('peer-4', 'a-later-kind', '{}', null);
    expect(await texts()).toEqual([
      'From A',
      'From B',
      expect.stringContaining('Unreadable directive peer-3'),
    ]);
  });
});

describe('automatic task-note holds (T15688)', () => {
  const stop = 'STOP: release pending QA';
  const stamped = '2026-01-01 00:00:00 UTC: ' + stop;
  const raw = () => getNativeTasksDb(root);
  const stored = () =>
    raw()?.prepare('SELECT id FROM tasks_lead_records WHERE kind = ?').all('directive');
  const pending = () => raw()?.prepare('SELECT task_id FROM tasks_pending_note_holds').all();
  const legacy = (notes: string) =>
    raw()?.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?').run(notes, 'T2');

  // A cursor needs a continuation note even when the only write under test is to T2.
  beforeEach(async () => {
    await (await getTaskAccessor(root)).updateTaskFields('T1', {
      notesJson: JSON.stringify(['Review the queue']),
    });
  });

  it('stores unanchored batch and claim notes before any lead read', async () => {
    const { addBatchTasks } = await import('../../tasks/add-batch.js');
    const accessor = await getTaskAccessor(root);
    const { tasks } = await addBatchTasks(
      {
        tasks: [stop, 'Watcher started'].map((notes, i) => ({
          title: i ? 'Record a watcher' : 'Check the release',
          description: 'Check batch task note capture',
          acceptance: [
            'Verify the worker report',
            'Preserve the release gate',
            'Keep original task notes',
          ],
          notes,
          skipContainmentInvariant: true,
        })),
      },
      accessor,
      root,
    );
    const id = tasks[0]!.task.id;
    expect(stored()).toHaveLength(1);
    expect(pending()).toEqual([]);
    const sessionId = 'ses_worker';
    await accessor.claimTask(id, { sessionId, agentId: null, mode: 'acquire' });
    await accessor.claimTask(id, {
      sessionId,
      agentId: null,
      mode: 'renew',
      note: 'HOLD: pending reply',
    });
    await accessor.unclaimTask(id, { sessionId, note: 'STOP: do not send' });
    expect(stored()).toHaveLength(3);
    expect(pending()).toEqual([]);
    const board = await readResumeLead(root, false);
    expect(board.directives?.current).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: id, source: 'task-note', text: stop }),
        expect.objectContaining({ taskId: id, text: 'HOLD: pending reply' }),
        expect.objectContaining({ taskId: id, text: 'STOP: do not send' }),
      ]),
    );
    expect(board.directives?.taskHolds).toEqual({
      captured: 3,
      recovered: 0,
      unreadable: 0,
      omitted: 0,
    });
  });

  it('keeps note three across 30 updates by two workers, retirement, replay and an identical new order', async () => {
    const { runWithWriteActor } = await import('../sync/write-actor.js');
    const accessor = await getTaskAccessor(root);
    const notes = ['Watch A', 'Watch B', stamped];
    await runWithWriteActor({ session: 'ses_a', agent: 'writer-a' }, () =>
      accessor.upsertSingleTask({ ...task('T2'), notes }),
    );
    expect(stored()).toHaveLength(1);
    for (let n = 1; n <= 30; n++) {
      notes.push('Watcher update ' + n);
      await runWithWriteActor({ agent: n % 2 ? 'writer-a' : 'writer-b' }, () =>
        accessor.updateTaskFields('T2', { notesJson: JSON.stringify(notes) }),
      );
      expect((await readResumeDirectives(root))?.current).toMatchObject([{ text: stop }]);
    }
    const [first] = await listLeadDirectives(root);
    expect(first).toMatchObject({ beforeNote: 3, agent: 'writer-a', sessionId: 'ses_a' });
    expect((await readResumeLead(root, false)).directives?.current).toMatchObject([{ text: stop }]);
    await retireLeadDirective(root, { id: first!.id, reason: 'QA approved' });
    legacy(JSON.stringify([...notes, 'Older client']));
    expect((await readResumeLead(root, false)).directives?.current).toEqual([]);
    legacy(JSON.stringify([...notes, stamped]));
    const replay = await readResumeLead(root, false);
    expect(replay.directives).toMatchObject({
      taskHolds: { captured: 2, recovered: 1, unreadable: 0, omitted: 0 },
      current: [{ text: stop }],
      retired: 1,
    });
    expect(replay.directives?.current[0]?.id).toBeTruthy();
    expect(replay.directives?.current[0]?.id).not.toBe(first!.id);
    expect(pending()).toEqual([]);
    expect(replay.recheckCursor).toBeTruthy();
    expect((await readResumeLead(root, false)).recheckCursor).toBe(replay.recheckCursor);
    expect((await accessor.loadSingleTask('T2'))?.notes).toEqual([...notes, stamped]);
  });

  it('rolls back the note and hold together, then catches legacy writes even without a version change', async () => {
    const accessor = await getTaskAccessor(root);
    await expect(
      accessor.transaction(async () => {
        await accessor.updateTaskFields('T2', { notesJson: JSON.stringify([stamped]) });
        expect(stored()).toHaveLength(1);
        throw Error('abort fixture');
      }),
    ).rejects.toThrow('abort fixture');
    expect(stored()).toEqual([]);
    expect(pending()).toEqual([]);
    expect((await readResumeLead(root, false)).recheckCursor).toBeTruthy();
    legacy(JSON.stringify([stamped, null, 'Worker finished']));
    const partial = await readResumeLead(root, false);
    expect(partial.directives).toMatchObject({
      current: [{ text: stop }],
      taskHolds: { unreadable: 1, recovered: 1 },
    });
    expect(partial.recheckCursor).toBeNull();
    legacy(JSON.stringify([stamped, 'Worker finished']));
    const repaired = await readResumeLead(root, false);
    expect(repaired.directives?.taskHolds).toMatchObject({ captured: 1, unreadable: 0 });
    expect(repaired.recheckCursor).toBeTruthy();
    expect(pending()).toEqual([]);
  });

  it('marks the latest retired note as history on every lead read and preserves the original page', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.updateTaskFields('T1', { notesJson: JSON.stringify([stamped]) });
    const [first] = await listLeadDirectives(root);
    await retireLeadDirective(root, { id: first!.id, reason: 'Release approved' });
    const board = await readResumeLead(root, false);
    expect(board.roots.find((r) => r.id === 'T1')?.note).toContain('withdrawn');
    expect(board.leadTransfer.reviewHoldsOn ?? []).not.toContain('T1');
    expect(JSON.stringify(board)).not.toContain(stop);
    const hook = await createLeadStartup(async () => ({ success: true, data: board }))({
      projectRoot: root,
      projectId: PROJECT,
    });
    expect(hook.board?.roots).toBeDefined();
    expect(JSON.stringify(hook)).not.toContain(stop);
    expect(JSON.stringify((await computeResumeSummary(root)).projectAnchors)).not.toContain(stop);
    expect((await accessor.loadSingleTask('T1'))?.notes).toEqual([stamped]);
    await accessor.updateTaskFields('T1', { notesJson: JSON.stringify([stamped, stamped]) });
    expect((await readResumeLead(root, false)).directives?.current).toMatchObject([{ text: stop }]);
  });

  it('recovers a missing trigger and credits no later worker for a preexisting hold', async () => {
    const accessor = await getTaskAccessor(root);
    legacy(JSON.stringify([stamped]));
    await accessor.updateTaskFields('T2', {
      notesJson: JSON.stringify([stamped, 'Watcher started']),
    });
    expect(stored()).toHaveLength(1);
    expect(await listLeadDirectives(root)).toMatchObject([
      { recovered: true, agent: null, sessionId: null },
    ]);
    raw()?.exec('DROP TRIGGER tasks_note_holds_au');
    legacy(JSON.stringify([stamped, 'HOLD: legacy deployment']));
    await accessor.transaction(async () => {
      expect((await readResumeDirectives(root))?.taskHolds).toMatchObject({
        captured: 2,
        recovered: 2,
      });
    });
    expect(pending()).toEqual([]);
    legacy(JSON.stringify(['Watcher stopped']));
    expect(pending()).toHaveLength(1);
  });

  it('tracks a replacement birth across overwrite, retirement and the next ordinary append', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.transaction(async (tx) => {
      await tx.upsertSingleTask({
        ...task('T2'),
        createdAt: '2026-01-02T00:00:00.000Z',
        notes: [stamped],
      });
      await tx.clearTaskIdentity?.('T2');
    });
    const [first] = await listLeadDirectives(root);
    await retireLeadDirective(root, { id: first!.id, reason: 'Approved' });
    await accessor.updateTaskFields('T2', {
      notesJson: JSON.stringify([stamped, 'Worker update']),
    });
    expect(await listLeadDirectives(root)).toMatchObject([{ state: 'retired' }]);
  });

  it('retires identical task and session holds independently across replay', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.updateTaskFields('T2', { notesJson: JSON.stringify([stamped]) });
    await end('ses_same', stop);
    const [taskHold] = await listLeadDirectives(root, 'T2');
    const [sessionHold] = await listLeadDirectives(root, 'T1');
    expect(taskHold?.source).toBe('task-note');
    expect(sessionHold?.source).toBe('session-end');
    await retireLeadDirective(root, { id: taskHold!.id, reason: 'Worker cleared' });
    expect(await texts()).toEqual([stop]);
    await retireLeadDirective(root, { id: sessionHold!.id, reason: 'Lead cleared' });
    legacy(JSON.stringify([stamped, 'Worker update']));
    expect(await captureSessionHolds(root, 'ses_same', { note: stop })).toEqual([]);
    for (let read = 0; read < 2; read++) {
      const board = await readResumeLead(root, false);
      expect(board.directives).toMatchObject({ current: [], retired: 2 });
      expect(JSON.stringify(board)).not.toContain(stop);
    }
  });

  it('keeps an ordinary standing rule beside task holds when they fit', async () => {
    const rule = 'Keep the owner informed';
    await addLeadDirective(root, { text: rule });
    await (await getTaskAccessor(root)).upsertSingleTask({ ...task('T3'), notes: [stop] });
    const board = await readResumeLead(root, false);
    expect(board.directives?.current.map((row) => row.text)).toEqual([rule, stop]);
    expect(board.directives?.taskHolds?.omitted).toBe(0);
    expect(board.directives).not.toHaveProperty('omitted');
  });

  it('shares exact text across task and session holds only after removing IDs', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.updateTaskFields('T2', {
      notesJson: JSON.stringify([stamped, stamped, stamped + '!']),
    });
    await end('ses_identical', stop);
    const all = await listLeadDirectives(root);
    const compact = (holdBytes: number) => fitDirectives(all, { detail: 'text', holdBytes });
    expect(all).toHaveLength(4);
    expect(
      new Set(fitDirectives(all, { detail: 'id', holdBytes: 8192 })?.current.map((row) => row.id))
        .size,
    ).toBe(4);
    const shared = { text: stop, copies: 3 };
    const budget = Buffer.byteLength(JSON.stringify([shared])) + 1;
    expect(compact(8192)?.current).toEqual([shared, { text: stop + '!' }]);
    expect(compact(budget)).toMatchObject({
      current: [shared],
      taskHolds: { captured: 3, omitted: 1 },
      omitted: { holds: 1 },
    });
    expect(compact(0)).toMatchObject({
      current: [],
      taskHolds: { omitted: 3 },
      omitted: { holds: 4 },
    });
    await retireLeadDirective(root, {
      id: all.find((row) => row.source === 'session-end')!.id,
      reason: 'Session cleared',
    });
    expect(
      fitDirectives(await listLeadDirectives(root), { detail: 'text', holdBytes: 8192 })?.current,
    ).toContainEqual({ text: stop, copies: 2 });
  });

  it('does not charge a full page of task holds against the standing rule allowance', async () => {
    const rule = { taskId: 'T2', text: 'Do not send without owner signoff' };
    await addLeadDirective(root, rule);
    const notes = Array.from(
      { length: 7 },
      (_, i) => `HOLD job ${i} pending ${'review '.repeat(44)}QA`,
    );
    expect(Buffer.byteLength(JSON.stringify(notes))).toBeGreaterThan(DIRECTIVE_BUDGET_BYTES);
    await (await getTaskAccessor(root)).upsertSingleTask({ ...task('T3'), notes });
    const board = await readResumeLead(root, false);
    expect(board.directives?.current).toContainEqual(expect.objectContaining(rule));
    expect(board.directives?.current.map((row) => row.text)).toEqual([
      rule.text,
      ...notes.toReversed(),
    ]);
    expect(board.directives?.omitted).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
  });

  it('keeps a scoped owner instruction and new STOP when recovered holds overflow', async () => {
    const rule = { taskId: 'T2', text: 'Do not send without owner signoff' };
    await addLeadDirective(root, rule);
    const backlog = Array.from(
      { length: 80 },
      (_, i) => `HOLD job ${i} until ${'review '.repeat(30)}`,
    );
    getNativeTasksDb(root)
      ?.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
      .run(JSON.stringify(backlog), 'T2');
    await (await getTaskAccessor(root)).upsertSingleTask({ ...task('T3'), notes: [stop] });
    const board = await readResumeLead(root, false);
    for (const view of [board.directives, await readResumeDirectives(root)]) {
      expect(view?.current).toContainEqual(expect.objectContaining(rule));
      expect(view?.current).toContainEqual(expect.objectContaining({ text: stop }));
      expect(view?.taskHolds?.recovered).toBe(backlog.length);
      expect(view?.omitted?.holds).toBeGreaterThan(0);
    }
    expect(board.recheckCursor).toBeNull();
    expect(board.handoff.success).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
  });

  it('protects a standing STOP and counts every redacted task hold that does not fit', async () => {
    const rule = 'STOP: wait for owner signoff';
    await addLeadDirective(root, { text: rule });
    const secret = 'ghp_' + 'a1B2'.repeat(9);
    const notes = Array.from(
      { length: 40 },
      (_, i) => `2099-01-01 00:00:00 UTC: HOLD: job ${i} pending ${'review '.repeat(40)}${secret}`,
    );
    await (await getTaskAccessor(root)).upsertSingleTask({ ...task('T3'), notes });
    const board = await readResumeLead(root, false);
    const shown = board.directives?.current.map((row) => row.text) ?? [];
    expect(shown[0]).toBe(rule);
    expect(shown[1]).toContain('HOLD: job 39 pending');
    const omitted = notes.length - (shown.length - 1);
    expect(omitted).toBeGreaterThan(0);
    expect(board.directives?.taskHolds).toEqual({
      captured: notes.length,
      recovered: 0,
      unreadable: 0,
      omitted,
    });
    expect(board.directives?.omitted).toEqual({
      holds: omitted,
      others: 0,
      read: 'cleo session directive list',
    });
    expect(board.recheckCursor).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    expect(JSON.stringify(board)).not.toContain(secret);
    const listed = await listLeadDirectives(root, 'T3');
    expect(listed).toHaveLength(notes.length);
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect((await listLeadDirectives(root)).map((row) => row.text)).toContain(rule);
  });
});

describe('a STOP written only at session end (T15642 AC3)', () => {
  it('stays on the lead board after a later unrelated session ends', async () => {
    const stop = 'STOP: no merges until the owner replies.\nPR 81 is not reviewed.';
    await end('ses_lead', `Reviewed the queue.\n\n${stop}\n\nNext, read the plan.`, [
      'HOLD the release for receipt 7',
      'Waiting on CI',
    ]);
    await end('ses_worker', 'Stopped the watcher after the build. Nothing on hold.');
    const board = await readResumeLead(root, false);
    expect(board).toMatchObject({
      directives: {
        current: [
          { taskId: 'T1', text: stop, source: 'session-end', sessionId: 'ses_lead' },
          { text: 'HOLD the release for receipt 7', source: 'session-end' },
        ],
      },
      // The scan of old handoffs repeats only what no directive carries.
      recentSessionHolds: [{ sessionId: 'ses_lead', blockers: ['Waiting on CI'] }],
    });
    expect(board).not.toHaveProperty('recentSessionHolds.0.note');
    expect((await listLeadDirectives(root))[0]?.agent).toBe('agent-ses_lead');
  });

  it('leaves every lead view once retired, while a hold from before directives existed stays', async () => {
    await end('ses_new', 'STOP: wait for signoff');
    const accessor = await getTaskAccessor(root);
    const [session] = await accessor.loadSessions({ id: 'ses_new' });
    if (!session) throw new Error('no session');
    // Stored straight on the session, as a build without directives left it.
    await accessor.upsertSingleSession({
      ...session,
      id: 'ses_old',
      handoffJson: JSON.stringify({ note: 'HOLD: old release' }),
      debriefJson: null,
    });
    const [directive] = await listLeadDirectives(root);
    await retireLeadDirective(root, { id: directive?.id ?? '', reason: 'Signed off' });
    const board = await readResumeLead(root, false);
    expect(board).toMatchObject({
      directives: { current: [], retired: 1 },
      recentSessionHolds: [{ sessionId: 'ses_old', note: 'HOLD: old release' }],
    });
    expect(JSON.stringify(board)).not.toContain('wait for signoff');
    expect(JSON.stringify((await computeResumeSummary(root)).projectAnchors)).not.toContain(
      'wait for signoff',
    );
    // The history read and the directive list still have it.
    expect((await readSessionHoldPage(root))?.holds).toHaveLength(2);
    expect(await listLeadDirectives(root)).toMatchObject([{ state: 'retired' }]);
  });

  it('records every hold of a note, and shows the note while one of them is not recorded', async () => {
    const first = 'STOP: no merges until review.';
    const second = 'Hold the release until QA signs off.';
    await end('ses_two', `${first}\n\n${second}`);
    expect(await texts()).toEqual([first, second]);
    expect(await readResumeLead(root, false)).not.toHaveProperty('recentSessionHolds');
    // The handoff gains a hold that no capture saw.
    const accessor = await getTaskAccessor(root);
    const [session] = await accessor.loadSessions({ id: 'ses_two' });
    if (!session) throw new Error('no session');
    const note = `${first}\n\n${second}\n\n- [ ] STOP the canary.`;
    await accessor.upsertSingleSession({
      ...session,
      handoffJson: JSON.stringify({ note }),
      debriefJson: null,
    });
    expect(await readResumeLead(root, false)).toMatchObject({
      recentSessionHolds: [{ sessionId: 'ses_two', note }],
    });
  });

  it('records every form, and keeps it past the scan window', async () => {
    await end('ses_forms', '[STOP] No deploys.\n\n- [ ] STOP the canary.', [
      'Stop merging until the owner replies',
    ]);
    const forms = [
      '[STOP] No deploys.',
      '- [ ] STOP the canary.',
      'Stop merging until the owner replies',
    ];
    expect(await texts()).toEqual(forms);
    const accessor = await getTaskAccessor(root);
    const [session] = await accessor.loadSessions({ id: 'ses_forms' });
    if (!session) throw new Error('no session');
    // Two holds from before directives existed, then more ends than one scan reads.
    for (const [id, at] of [
      ['ses_legacy_a', '2025-01-01T00:00:00.000Z'],
      ['ses_legacy_b', '2025-01-02T00:00:00.000Z'],
    ] as const)
      await accessor.upsertSingleSession({
        ...session,
        id,
        endedAt: at,
        handoffJson: JSON.stringify({ note: `HOLD: ${id}` }),
        debriefJson: null,
      });
    for (let i = 0; i < 51; i++)
      await accessor.upsertSingleSession({
        ...session,
        id: `ses_later_${i}`,
        endedAt: '2026-02-01T00:00:00.000Z',
        handoffJson: JSON.stringify({ note: 'Routine.' }),
        debriefJson: null,
      });
    const board = await readResumeLead(root, false);
    expect(board.directives?.current.map((d) => d.text)).toEqual(forms);
    // One routine end, ses_forms and the two legacy holds lie past the 50 scanned.
    expect(board).toMatchObject({
      unscannedSessions: 4,
      sessionHoldsIncomplete: expect.stringMatching(/^cleo session board --lead --cursor holds\./),
    });
    const command = 'sessionHoldsIncomplete' in board ? board.sessionHoldsIncomplete : undefined;
    const older = await readSessionHoldPage(root, command?.split(' ').at(-1));
    expect(older?.holds.map((row) => row.sessionId)).toEqual([
      'ses_forms',
      'ses_legacy_b',
      'ses_legacy_a',
    ]);
    expect(older).not.toHaveProperty('unscannedSessions');
    const hook = await createLeadStartup(async () => ({ success: true, data: board }))({
      projectRoot: root,
      projectId: PROJECT,
    });
    expect(hook.board).toMatchObject({ unscannedSessions: 4 });
  });

  it('adds nothing on a retry, even after the directive was retired', async () => {
    const handoff = { note: 'STOP. Do not deploy.' };
    const [id] = await captureSessionHolds(root, 'ses_a', handoff);
    expect(await captureSessionHolds(root, 'ses_a', handoff)).toEqual([]);
    expect(await captureSessionHolds(root, 'ses_b', handoff)).toEqual([]);
    await retireLeadDirective(root, { id: id ?? '', reason: 'Deployed' });
    expect(await captureSessionHolds(root, 'ses_a', handoff)).toEqual([]);
    expect(await captureSessionHolds(root, 'ses_b', handoff)).toHaveLength(1);
  });

  it('records a long hold whole, counts it where it does not fit, and never stores a credential', async () => {
    const long = `STOP ${'x'.repeat(DIRECTIVE_BUDGET_BYTES)}`;
    await captureSessionHolds(root, 'ses_long', { note: long });
    expect(await listLeadDirectives(root)).toMatchObject([{ text: long }]);
    expect(await readResumeDirectives(root)).toMatchObject({
      current: [],
      omitted: { holds: 1, others: 0 },
    });
    expect((await readResumeLead(root, false)).directives).toMatchObject({
      current: [{ text: long }],
    });
    const secret = `${'ghp_'}${'a1B2'.repeat(9)}`;
    await captureSessionHolds(root, 'ses_key', { note: `STOP using ${secret} today` });
    expect(JSON.stringify(await listLeadDirectives(root))).not.toContain(secret);
    expect(await listLeadDirectives(root)).toHaveLength(2);
  });

  it('takes each paragraph from its first hold line on, as isSessionHold decides', () => {
    expect(sessionHolds('Routine.\nSTOP a\nwhy\nHOLD b\n\nDone.\n\n- [ ] STOP c')).toEqual([
      'STOP a\nwhy\nHOLD b',
      '- [ ] STOP c',
    ]);
    expect(sessionHolds(null, ['HOLD the tag', 'Waiting on CI'])).toEqual(['HOLD the tag']);
    expect(sessionHolds('Stop hook fixed.\n\nDone. Stop the server.')).toEqual([]);
    // One detector: what counts as a hold is tested with it, never decided here.
    for (const text of [
      '[STOP] now',
      'Stop merging until review',
      'Hold: the tag',
      'Done. STOP, wait.',
      'Done. Stop the server.',
      'Stop hook fixed.',
      'I stopped the job.',
      'STOPPED cleanly.',
    ]) {
      const kept = isSessionHold(text) ? [text] : [];
      expect(sessionHolds(text)).toEqual(kept);
      expect(sessionHolds(null, [text])).toEqual(kept);
    }
  });
});
