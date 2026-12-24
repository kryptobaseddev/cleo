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
import { computeHandoff, persistHandoff, readSessionHoldPage } from '../../sessions/handoff.js';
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

  it('refuses text that would not fit, and says how to make room', async () => {
    await addLeadDirective(root, { text: 'x'.repeat(DIRECTIVE_BUDGET_BYTES - 400) });
    await expect(addLeadDirective(root, { text: 'y'.repeat(400) })).rejects.toMatchObject({
      fix: expect.stringMatching(/replace.*retire/),
    });
    expect(await listLeadDirectives(root)).toHaveLength(1);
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

  it('adds nothing on a retry, even after the directive was retired', async () => {
    const handoff = { note: 'STOP. Do not deploy.' };
    const [id] = await captureSessionHolds(root, 'ses_a', handoff);
    expect(await captureSessionHolds(root, 'ses_a', handoff)).toEqual([]);
    expect(await captureSessionHolds(root, 'ses_b', handoff)).toEqual([]);
    await retireLeadDirective(root, { id: id ?? '', reason: 'Deployed' });
    expect(await captureSessionHolds(root, 'ses_a', handoff)).toEqual([]);
    expect(await captureSessionHolds(root, 'ses_b', handoff)).toHaveLength(1);
  });

  it('points at the session when the text does not fit, and never stores a credential', async () => {
    const long = `STOP ${'x'.repeat(DIRECTIVE_BUDGET_BYTES)}`;
    await captureSessionHolds(root, 'ses_long', { note: long });
    expect(await texts()).toEqual([
      expect.stringContaining('cleo session show ses_long --include debrief'),
    ]);
    const secret = `${'ghp_'}${'a1B2'.repeat(9)}`;
    await captureSessionHolds(root, 'ses_key', { note: `STOP using ${secret} today` });
    expect(JSON.stringify(await texts())).not.toContain(secret);
    expect(await texts()).toHaveLength(2);
  });

  it('takes an instruction, not a mention', () => {
    expect(sessionHolds('Done. STOP, wait for review.\n- HOLD: PR 4')).toHaveLength(1);
    expect(sessionHolds('## STOP a\n\n> - **HOLD** b\n\n⛔ STOP c\n\n1. __STOP__ d')).toEqual([
      'STOP a',
      '**HOLD** b',
      '⛔ STOP c',
      '__STOP__ d',
    ]);
    expect(sessionHolds(null, ['CI is red. HOLD the tag'])).toEqual(['CI is red. HOLD the tag']);
    expect(sessionHolds('- hold: the tag\n\nStop: no deploys')).toEqual([
      'hold: the tag',
      'Stop: no deploys',
    ]);
    for (const note of [
      null,
      'I stopped the job.',
      'Hold on, this passed.',
      'Fixed the non-STOP path.',
      'STOPPED cleanly.',
    ])
      expect(sessionHolds(note)).toEqual([]);
  });
});
