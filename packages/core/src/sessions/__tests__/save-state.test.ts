/**
 * One command keeps the whole state of any agent (T16577).
 *
 * @task T16577
 */

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Session, Task } from '@cleocode/contracts';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { worktreeScope } from '../../project-scope.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { createSession } from '../../store/session-store.js';
import { bindTasksDomain, closeAllDatabases, hasSavedRecords } from '../../store/sqlite.js';
import { SYNC_CATALOG } from '../../store/sync/merge/sync-catalog.generated.js';
import { classifyTable } from '../../store/table-classification.js';
import {
  isFromElsewhere,
  listSavedStates,
  parseSaveInput,
  readSavedState,
  savedStateLinks,
  savedStatesForResume,
  saveState,
} from '../save-state.js';

const seat = vi.hoisted<{ session?: string; agent: string | null }>(() => ({ agent: null }));
vi.mock('../role-guard.js', async (original) => ({
  ...(await original<typeof import('../role-guard.js')>()),
  leadSeatSession: async () => seat.session,
  leadSeatAgent: async () => seat.agent,
}));

const AT = '2026-01-01T00:00:00.000Z';
let base: string;
let root: string;
let other: string;

async function project(id: string, taskId: string, name = id): Promise<string> {
  const dir = join(base, id);
  await mkdir(join(dir, '.cleo'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{}');
  await writeFile(
    join(dir, '.cleo', 'config.json'),
    JSON.stringify({ lifecycle: { mode: 'off' }, verification: { enabled: false } }),
  );
  await writeFile(
    join(dir, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id, name }),
  );
  await writeFile(join(dir, '.cleo', 'project-info.json'), JSON.stringify({ projectId: id }));
  await (await getTaskAccessor(dir)).upsertSingleTask({
    id: taskId,
    title: `Work ${taskId}`,
    description: `Notes for ${taskId}`,
    status: 'pending',
    priority: 'medium',
    type: 'task',
    parentId: null,
    position: 1,
    positionVersion: 0,
    size: 'medium',
    createdAt: AT,
    updatedAt: AT,
  } as Task);
  return dir;
}

beforeEach(async () => {
  seat.session = undefined;
  seat.agent = null;
  for (const key of [
    'CLEO_ROOT',
    'CLEO_PROJECT_ROOT',
    'CLEO_DIR',
    'CLEO_SESSION_ID',
    'CLEO_AGENT_ID',
  ])
    vi.stubEnv(key, undefined);
  base = await realpath(await mkdtemp(join(tmpdir(), 'cleo-t16577-')));
  root = await project('one', 'T1');
  other = await project('two', 'T7');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeAllDatabases();
  await rm(base, { recursive: true, force: true });
});

describe('saveState', () => {
  it('keeps any text whole without a session, and names what it cannot sort', async () => {
    const text = 'Next: merge #12, then T1 and T999.\n{ not json\nHOLD: nobody restarts the runner';
    const saved = await saveState({ project: root, agent: 'helper', task: 'T1', text });
    expect(saved.agent).toBe('helper');
    expect(saved.read).toContain(saved.id);
    expect(saved.notes).toEqual(['Not tasks of this project: T999.']);
    expect(await readSavedState(root, saved.id)).toMatchObject({
      text,
      taskId: 'T1',
      links: { tasks: ['T1'], prs: [12], runs: [] },
      current: true,
    });
    // It stays on this device until somebody publishes it (T16694).
    expect(classifyTable('project', 'tasks_saved_records')).toMatchObject({ class: 'local-only' });
    expect(SYNC_CATALOG.project['tasks_saved_records']).toBeUndefined();
  });

  it('replaces the last state of the same agent and source only, and keeps the history', async () => {
    const save = (agent: string, text: string, source?: string) =>
      saveState({ project: root, agent, text, source });
    const first = await save('a', 'first');
    const file = await save('a', 'a file', 'file:/x/state.md');
    await save('b', 'of another agent');
    const second = await save('a', 'second');
    expect(second.replaced).toBe(first.id);
    expect(file.replaced).toBeUndefined();
    const texts = async (options: object) =>
      (await listSavedStates(root, options)).map((state) => state.text);
    expect(await texts({ agent: 'a' })).toEqual(['second', 'a file']);
    expect(await texts({ agent: 'a', history: true })).toEqual(['second', 'a file', 'first']);
    expect(await texts({})).toEqual(['second', 'of another agent', 'a file']);
  });

  it('finds every agent on a task without reviving a record after its agent moves on', async () => {
    const save = (agent: string, text: string, task?: string) =>
      saveState({ project: root, agent, text, task });
    const old = await save('a', 'first', 'T1');
    await save('b', 'other agent', 'T1');
    await save('c', 'still here', 'T1');
    await save('a', 'T1 only mentioned');
    const onTask = { taskId: 'T1' };
    const current = await listSavedStates(root, onTask);
    expect(current.map((row) => row.agent)).toEqual(['c', 'b']);
    expect(await listSavedStates(root, { ...onTask, agent: 'a', history: true })).toMatchObject([
      { id: old.id, current: false },
    ]);
    expect(await listSavedStates(root, { taskId: 'T7' })).toEqual([]);
    expect(await listSavedStates(root)).toHaveLength(3);
  });

  it('never lets two callers without a name replace each other', async () => {
    const one = await saveState({ project: root, text: 'one' });
    const two = await saveState({ project: root, text: 'two' });
    expect(one.notes[0]).toContain('CLEO_AGENT_ID');
    expect(two.replaced).toBeUndefined();
    expect(await listSavedStates(root)).toHaveLength(2);
  });

  it('finds the state of a named agent again in its next session', async () => {
    const start = async (id: string, names: object) =>
      createSession(
        {
          id,
          name: id,
          status: 'active',
          scope: { type: 'global' },
          taskWork: { taskId: null, setAt: null },
          startedAt: AT,
          ...names,
        } as Session,
        root,
      );
    await start('ses_1', { agentIdentifier: 'x', agentHandle: 'handle' });
    await start('ses_2', { agentIdentifier: 'x' });
    await start('ses_3', { agentHandle: 'handle' });
    await start('ses_4', {});
    const save = (sessionId: string, text: string, agent?: string) =>
      saveState({ project: root, sessionId, text, agent });
    const first = await save('ses_1', 'before the restart');
    expect(first.agent).toBe('x');
    expect(await save('ses_2', 'after it')).toMatchObject({ agent: 'x', replaced: first.id });
    expect((await save('ses_3', 'by handle')).agent).toBe('handle');
    expect((await save('ses_4', 'no name')).agent).toBe('ses_4');
    vi.stubEnv('CLEO_AGENT_ID', 'helper');
    expect((await save('ses_1', 'by env')).agent).toBe('helper');
    expect((await save('ses_1', 'by option', 'given')).agent).toBe('given');
  });

  it('puts each part into its own project and keeps what cannot go there', async () => {
    const saved = await saveState({
      project: root,
      agent: 'lead',
      text: 'whole',
      parts: [
        { project: other, task: 'T7', text: 'for two' },
        { project: join(base, 'gone'), text: 'for nobody' },
      ],
    });
    const [there, kept] = saved.parts ?? [];
    expect(await readSavedState(other, there?.id ?? '')).toMatchObject({
      agent: 'lead',
      taskId: 'T7',
      text: 'for two',
    });
    expect(kept).toMatchObject({ text: 'for nobody', error: expect.any(String) });
    expect((await readSavedState(root, saved.id))?.parts).toEqual(saved.parts);
    // The part does not take the place of what the agent saves there itself.
    const own = await saveState({ project: other, agent: 'lead', text: 'own' });
    expect(own.replaced).toBeUndefined();
    // And it is known as one that came from elsewhere (T16858).
    const inOther = await listSavedStates(other);
    expect(inOther.map((state) => [state.text, isFromElsewhere(state)])).toEqual([
      ['own', false],
      ['for two', true],
    ]);
  });

  it('keeps the parts of two projects with one display name apart', async () => {
    const twin = await project('three', 'T3', 'one');
    const save = (from: string, text: string) =>
      saveState({ project: from, agent: 'lead', text, parts: [{ project: other, text }] });
    const [first, second] = [await save(root, 'of one'), await save(twin, 'of its twin')];
    expect(second.project).toBe(first.project);
    await save(root, 'of one, later');
    expect((await listSavedStates(other)).map((state) => state.text)).toEqual([
      'of one, later',
      'of its twin',
    ]);
  });

  it('writes no part anywhere when the environment is bound to one project', async () => {
    const save = () =>
      saveState({
        project: root,
        agent: 'lead',
        text: 'whole',
        parts: [{ project: other, text: 'for two' }],
      });
    for (const [key, value] of [
      ['CLEO_ROOT', root],
      ['CLEO_PROJECT_ROOT', root],
      ['CLEO_DIR', join(root, '.cleo')],
    ] as const) {
      vi.stubEnv(key, value);
      expect((await save()).parts).toEqual([
        { project: other, text: 'for two', error: expect.stringContaining('bound to the store') },
      ]);
      vi.stubEnv(key, undefined);
    }
    expect(await listSavedStates(root)).toHaveLength(1);
    expect(await listSavedStates(other)).toEqual([]);
  });

  it('refuses a project other than the one the environment is bound to', async () => {
    const inside = join(root, 'packages', 'core');
    await mkdir(inside, { recursive: true });
    const save = (project: string) => saveState({ project, agent: 'a', text: project });
    expect(await save(inside)).toMatchObject({ project: 'one' });
    for (const [key, value] of [
      ['CLEO_ROOT', other],
      ['CLEO_PROJECT_ROOT', other],
      ['CLEO_DIR', join(other, '.cleo')],
    ] as const) {
      vi.stubEnv(key, value);
      await expect(save(root)).rejects.toThrow('bound to the store');
      await expect(listSavedStates(inside)).rejects.toThrow('bound to the store');
      expect(await save(other)).toMatchObject({ project: 'two' });
      vi.stubEnv(key, undefined);
    }
    const scope = { worktreeRoot: other, projectHash: 'two' };
    await expect(worktreeScope.run(scope, () => save(root))).rejects.toThrow('bound to the store');
    // A pin to the project itself changes nothing.
    vi.stubEnv('CLEO_ROOT', root);
    expect(await save(inside)).toMatchObject({ project: 'one', changed: false });
    expect(await listSavedStates(root)).toHaveLength(1);
  });

  it('writes no second row for the same text, and a new revision for a new one', async () => {
    const save = (text: string) =>
      saveState({
        project: root,
        agent: 'a',
        source: 'file:/x/state.md',
        origin: { harness: 'claude-code', tool: 'Write', path: '/x/state.md' },
        text,
      });
    const first = await save('one');
    expect(first).toMatchObject({ revision: 1, changed: true, masked: false });
    expect(await save('one')).toMatchObject({ id: first.id, revision: 1, changed: false });
    expect(await save('two')).toMatchObject({ revision: 2, changed: true, replaced: first.id });
    // Back to the first text is a new state, not the old one.
    const third = await save('one');
    expect(third).toMatchObject({ revision: 3, changed: true, digest: first.digest });
    expect(await readSavedState(root, third.id)).toMatchObject({
      origin: { harness: 'claude-code', tool: 'Write', path: '/x/state.md' },
      visibility: 'owner',
      projectId: 'one',
      current: true,
    });
    expect((await readSavedState(root, first.id))?.current).toBe(false);
  });

  it('keeps the revisions of another kind apart', async () => {
    const state = await saveState({ project: root, agent: 'a', text: 'state' });
    const plan = await saveState({ project: root, agent: 'a', kind: 'plan', text: 'plan' });
    expect(plan).toMatchObject({ revision: 1 });
    expect((await listSavedStates(root)).map(({ id, kind }) => [id, kind])).toEqual([
      [plan.id, 'plan'],
      [state.id, 'state'],
    ]);
    expect(await readSavedState(root, plan.id)).toMatchObject({ kind: 'plan', text: 'plan' });
  });

  it('gives up in time while another writer holds the store, and saves nothing', async () => {
    const other = new DatabaseSync(join(root, '.cleo', 'cleo.db'));
    other.exec('BEGIN IMMEDIATE');
    try {
      const started = performance.now();
      await expect(
        saveState({ project: root, agent: 'a', sessionId: 's', text: 'late', timeoutMs: 300 }),
      ).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(10_000);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    expect(await listSavedStates(root)).toEqual([]);
  });

  it('never stores a file that holds secrets', async () => {
    for (const path of ['/x/.env', '/x/server.pem'])
      await expect(
        saveState({ project: root, agent: 'a', source: `file:${path}`, text: 'x' }),
      ).rejects.toThrow('secrets');
    expect(await listSavedStates(root)).toEqual([]);
  });

  it('masks a credential and says so', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const saved = await saveState({ project: root, agent: 'a', text: `token ${token} in .env` });
    expect(saved.masked).toBe(true);
    expect(saved.notes).toEqual(['A credential in the text was masked.']);
    expect((await readSavedState(root, saved.id))?.text).toBe('token [REDACTED] in .env');
  });

  it('masks keys and written passwords in the text and in every part, and says where', async () => {
    const block = (end: string) => `-----${end} RSA PRIVATE KEY-----`;
    const key = [block('BEGIN'), 'MIIabcdefghijklmnop+/==', block('END')].join('\n');
    const aws = `AKIA${'A1'.repeat(8)}`;
    const saved = await saveState({
      project: root,
      agent: 'a',
      text: 'nothing secret',
      parts: [
        { project: other, text: `key:\n${key}\nthen ${aws}` },
        { project: join(base, 'gone'), text: 'password: hunter2, then go on' },
        { project: other, text: 'nothing secret either' },
      ],
    });
    const [there, kept, clean] = saved.parts ?? [];
    expect(saved.masked).toBe(true);
    expect(saved.notes.slice(0, 2)).toEqual([
      `A credential in the part for ${other} was masked.`,
      `A credential in the part for ${join(base, 'gone')} was masked.`,
    ]);
    expect((await readSavedState(other, there?.id ?? ''))?.text).toBe(
      'key:\n[REDACTED]\nthen [REDACTED]',
    );
    expect(kept?.text).toBe('password: [REDACTED] then go on');
    expect(clean?.masked).toBeUndefined();
  });

  it('refuses an empty text and a directory without a project', async () => {
    await expect(saveState({ project: root, text: ' \n' })).rejects.toThrow('no text');
    await expect(saveState({ project: base, text: 'x' })).rejects.toThrow();
  });

  it('is on disk when it answers, and leaves the store settings as they were', async () => {
    const { native } = await bindTasksDomain(root);
    const settings = () => [
      native.prepare('PRAGMA synchronous').get(),
      native.prepare('PRAGMA fullfsync').get(),
      native.prepare('PRAGMA busy_timeout').get(),
    ];
    const before = settings();
    const saved = await saveState({ project: root, agent: 'a', text: 'kept' });
    expect(settings()).toEqual(before);
    // Another process sees it while this one never closed its store.
    const script =
      "const { DatabaseSync } = require('node:sqlite');" +
      'const db = new DatabaseSync(process.argv[1], { readOnly: true });' +
      "console.log(db.prepare('SELECT count(*) n FROM tasks_saved_records WHERE id = ?').get(process.argv[2]).n);";
    const read = spawnSync(process.execPath, [
      '-e',
      script,
      join(root, '.cleo', 'cleo.db'),
      saved.id,
    ]);
    expect(read.stdout.toString().trim()).toBe('1');
  });
});

describe('savedStatesForResume', () => {
  const save = (agent: string, text: string, source?: string, kind?: string) =>
    saveState({ project: root, agent, text, source, kind });

  it('gives the lead its own state whole and one line for every other agent', async () => {
    expect(await savedStatesForResume(root)).toBeUndefined();
    expect(await hasSavedRecords(root)).toBe(false);
    await save('lead', 'old');
    expect(await hasSavedRecords(root)).toBe(true);
    const own = await save('lead', 'merge #12\nthen release');
    await save('helper', 'waits for CI\nand more');
    await save('lead', 'from a file', 'file:/x/RESUME.md', 'resume');
    // A memory file a harness keeps is newer, and still not the state.
    await save('lead', 'remember', 'file:/x/MEMORY.md', 'harness');
    vi.stubEnv('CLEO_AGENT_ID', 'lead');
    seat.session = 'ses_lead';
    seat.agent = 'lead';
    expect(await savedStatesForResume(root, { sessionId: 'ses_lead' })).toEqual({
      own: {
        agent: 'lead',
        createdAt: expect.any(String),
        text: 'merge #12\nthen release',
        read: own.read,
      },
      others: [expect.objectContaining({ agent: 'helper', text: 'waits for CI…' })],
      // Rows an earlier version kept of files. A harness's own file is counted, not shown.
      copies: {
        count: 2,
        files: [expect.objectContaining({ path: '/x/RESUME.md', agent: 'lead' })],
        read: 'cleo save --list',
      },
    });
  });

  it('gives any other caller its own state and only the count of the rest', async () => {
    await save('lead', 'private to the lead');
    await save('helper', 'waits for CI\nand more');
    vi.stubEnv('CLEO_AGENT_ID', 'helper');
    seat.session = 'ses_lead';
    seat.agent = 'lead';
    const more = { count: 1, read: 'cleo save --list' };
    // Also in the session of the lead, which helpers of one program share.
    for (const sessionId of ['ses_other', 'ses_lead'])
      expect(await savedStatesForResume(root, { sessionId })).toEqual({
        own: expect.objectContaining({ text: 'waits for CI\nand more' }),
        more,
      });
    expect(await savedStatesForResume(root, { brief: true })).toEqual({
      own: expect.objectContaining({ text: 'waits for CI…' }),
      more,
    });
    expect(await savedStatesForResume(root, { agent: 'somebody new' })).toEqual({
      more: { ...more, count: 2 },
    });
  });

  it('never answers with the states of the project the environment is bound to', async () => {
    await save('a', 'of one');
    vi.stubEnv('CLEO_ROOT', root);
    await expect(savedStatesForResume(other, { agent: 'a' })).rejects.toThrow('bound to the store');
    expect((await savedStatesForResume(root, { agent: 'a' }))?.own?.text).toBe('of one');
  });

  it('names the command for what it does not show', async () => {
    const long = await save('lead', 'x'.repeat(7000));
    for (let i = 0; i < 14; i++) await save(`helper-${i}`, `state ${i}`);
    seat.session = 'ses_lead';
    const seen = await savedStatesForResume(root, { agent: 'lead', sessionId: 'ses_lead' });
    expect(seen?.own).toMatchObject({ clipped: true, read: long.read });
    expect(seen?.others).toHaveLength(12);
    expect(seen?.more).toEqual({ count: 2, read: 'cleo save --list' });
  });
});

describe('parseSaveInput', () => {
  it('takes the fields of a JSON object and keeps every other input as text', () => {
    const fields = { text: 'whole', task: 'T1', parts: [{ project: 'two', text: 'for two' }] };
    expect(parseSaveInput(JSON.stringify(fields))).toEqual(fields);
    for (const raw of ['plain', '{ broken', '[1]', '{"text":5}', '{"text":"a","next":"b"}', '{}'])
      expect(parseSaveInput(raw)).toEqual({ text: raw });
  });
});

describe('savedStateLinks', () => {
  it('finds tasks, pull requests and runs, but no task of another project', () => {
    expect(
      savedStateLinks(
        'T1 and two:T7, PR 5, (#6), https://github.com/a/b/pull/8, https://github.com/a/b/actions/runs/99 T1',
      ),
    ).toEqual({ tasks: ['T1'], prs: [5, 6, 8], runs: ['99'] });
  });
});
