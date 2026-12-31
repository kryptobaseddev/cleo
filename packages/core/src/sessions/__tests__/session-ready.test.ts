/**
 * Whether a fresh session could go on, and what it would not find (T16612).
 *
 * @task T16612
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as copyStamp from '../../goal/copy-stamp.js';
import * as mbx from '../../orchestrate/agentmbx.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { createSession, resolveBoundSession } from '../../store/session-store.js';
import { closeAllDatabases, getNativeTasksDb } from '../../store/sqlite.js';
import { updateTask } from '../../tasks/update.js';
import { saveState } from '../save-state.js';
import { readSessionReady } from '../session-ready.js';

vi.mock('../../goal/copy-stamp.js', { spy: true });
vi.mock('../../store/session-store.js', { spy: true });

const AT = '2026-01-01T00:00:00.000Z';
let base: string;
let root: string;

const sh = (command: string, cwd = root) =>
  execFileSync('sh', ['-c', command], { cwd, encoding: 'utf8', stdio: 'pipe' });

/** The only backup, of this age. Every write starts one of its own in the background. */
async function backupFrom(at: Date) {
  await awaitBackgroundOps();
  const dir = join(root, '.cleo', 'backups', 'sqlite');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'tasks-20260101-000000.db');
  writeFileSync(file, 'x');
  utimesSync(file, at, at);
}

async function claim(taskId: string, agentId: string) {
  const sessionId = `ses_${agentId}`;
  await createSession(
    {
      id: sessionId,
      name: agentId,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: AT,
      agentIdentifier: agentId,
    } as Session,
    root,
  );
  await (await getTaskAccessor(root)).claimTask(taskId, { sessionId, agentId, mode: 'acquire' });
}

const ask = async () => {
  const ready = await readSessionReady(root);
  return { ...ready, of: (what: string) => ready.items.find((row) => row.what === what) };
};

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t16612-')));
  root = join(base, 'one');
  for (const key of ['CLEO_ROOT', 'CLEO_PROJECT_ROOT', 'CLEO_DIR', 'CLEO_SESSION_ID'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('CLEO_AGENT_ID', 'helper');
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(base, 'claude'));
  vi.stubEnv('CODEX_HOME', join(base, 'codex'));
  for (const who of ['AUTHOR', 'COMMITTER']) {
    vi.stubEnv(`GIT_${who}_NAME`, 'a');
    vi.stubEnv(`GIT_${who}_EMAIL`, 'a@example.com');
  }
  mkdirSync(join(root, '.cleo'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.cleo/\n');
  writeFileSync(join(root, 'work.txt'), 'first');
  writeFileSync(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: 'one', name: 'one' }),
  );
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: 'one' }));
  writeFileSync(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({ lifecycle: { mode: 'off' }, verification: { enabled: false } }),
  );
  sh(
    'git init -q --bare ../remote.git && git init -q -b main && git remote add origin ../remote.git && git add -A && git commit -qm first && git push -q origin main',
  );
  const accessor = await getTaskAccessor(root);
  for (const id of ['T1', 'T2'])
    await accessor.upsertSingleTask({
      id,
      title: `Work ${id}`,
      description: 'Fixture',
      status: 'pending',
      priority: 'medium',
      type: 'task',
      createdAt: AT,
      updatedAt: AT,
    } as Task);
  vi.spyOn(process, 'cwd').mockReturnValue(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await awaitBackgroundOps();
  await closeAllDatabases();
  rmSync(base, { recursive: true, force: true });
});

it('names what a fresh session would not find, with the command that stores it, until all is stored', async () => {
  await claim('T1', 'helper');
  await backupFrom(new Date(Date.now() - 25 * 3_600_000));
  writeFileSync(join(root, 'work.txt'), 'changed');
  writeFileSync(join(root, 'key.pem'), 'secret');
  for (let i = 0; i < 9; i++) writeFileSync(join(root, `note-${i}.md`), 'x');
  const before = await ask();
  expect(before).toMatchObject({ state: 'not-ready', seat: 'helper' });
  const work = `work in ${root}`;
  const missing = before.items.filter(({ state }) => state === 'missing');
  expect(missing.map(({ what }) => what).sort()).toEqual(
    ['backup', 'next action', 'note of T1', 'saved state', work].sort(),
  );
  for (const { what, fix } of missing) {
    expect(fix, what).toBeTruthy();
    expect(before.line).toContain(what);
  }
  expect(before.items.slice(0, missing.length)).toEqual(missing);

  // The printed command itself saves the change, not onto the trunk and without the untracked key.
  sh(before.of(work)?.fix ?? 'false');
  expect(sh('git log --all --format=%s')).toContain('(T1)');
  expect(sh('git show origin/main:work.txt')).toBe('first');
  const pushed = 'refs/remotes/origin/$(git rev-parse --abbrev-ref HEAD)';
  expect(sh(`git fetch -q && git show ${pushed}:work.txt`)).toBe('changed');
  expect(sh(`git ls-tree -r --name-only ${pushed}`)).not.toContain('key.pem');
  const untracked = before.of(`untracked files in ${root}`);
  expect(untracked).toMatchObject({
    state: 'check',
    detail: expect.stringMatching(/^10 files only here: key\.pem, note-0\.md, .*, note-8\.md\./),
    read: expect.stringContaining('status'),
  });
  expect(untracked).not.toHaveProperty('fix');
  rmSync(join(root, 'key.pem'));
  sh('rm note-*.md');
  await updateTask({ taskId: 'T1', notes: 'half done, the parser is next' }, root);
  await new Promise((done) => setTimeout(done, 1100));
  await saveState({ project: root, agent: 'helper', text: 'T1: the parser is next' });
  await backupFrom(new Date());
  const after = await ask();
  expect(after.items.filter(({ state }) => state === 'missing' || state === 'check')).toEqual([]);
  expect(after).toMatchObject({ state: 'ready', firstRead: { gaps: [] } });
  expect(after.firstRead.view).toMatchObject({
    savedStates: { own: { text: 'T1: the parser is next' } },
  });
});

it('offers a push of its commits, and asks again after a note newer than the saved state', async () => {
  await claim('T1', 'helper');
  await backupFrom(new Date());
  await saveState({ project: root, agent: 'helper', text: 'T1 runs' });
  await new Promise((done) => setTimeout(done, 1100));
  await updateTask({ taskId: 'T1', notes: 'changed course' }, root);
  sh('git switch -qc task/T1 && git commit -q --allow-empty -m wip');
  const ready = await ask();
  const work = ready.of(`work in ${root}`);
  expect(work).toMatchObject({
    state: 'missing',
    detail: '0 changed files, 1 unpushed commit',
  });
  sh(work?.fix ?? 'false');
  const pushed = await ask();
  expect(pushed.of(`work in ${root}`)).toMatchObject({ state: 'stored' });
  expect(pushed.of('saved state')).toMatchObject({
    state: 'check',
    detail: expect.stringContaining('T1'),
  });
  expect(pushed.state).toBe('check');
  expect(pushed.line).toContain('cannot tell');
});

it('answers for the asking seat and lists the others apart', async () => {
  await claim('T1', 'helper');
  await claim('T2', 'other');
  await saveState({ project: root, agent: 'other', text: 'T2 runs' });
  writeFileSync(join(root, 'work.txt'), 'changed');
  const ready = await ask();
  expect(ready.seats).toEqual([
    { seat: 'helper', own: true, savedAt: null, tasks: [{ id: 'T1', notedAt: null }] },
    { seat: 'other', savedAt: expect.any(String), tasks: [{ id: 'T2', notedAt: null }] },
  ]);
  expect(ready.of('note of T2')).toBeUndefined();
  // Nobody can tell whose files lie in a shared checkout, so no command adds them all.
  const shared = ready.of(`work in ${root}`);
  expect(shared).toMatchObject({
    state: 'check',
    detail: expect.stringContaining('1 changed file: work.txt.'),
  });
  expect(shared).not.toHaveProperty('fix');
  // A commit has no such doubt: its command saves it, and leaves the changed file alone.
  expect(ready.of(`commits in ${root}`)).toBeUndefined();
  sh('git commit -q --allow-empty -m made');
  const commits = (await ask()).of(`commits in ${root}`);
  expect(commits).toMatchObject({ state: 'missing', detail: '1 unpushed commit' });
  sh(commits?.fix ?? 'false');
  expect(sh('git status --short')).toBe(' M work.txt\n');
  expect(sh('git fetch -q && git log --remotes --not origin/main --format=%s')).toBe('made\n');
  expect((await ask()).of(`commits in ${root}`)).toBeUndefined();

  vi.stubEnv('CLEO_AGENT_ID', undefined);
  const nobody = await ask();
  expect(nobody.seat).toBeNull();
  expect(nobody.of('saved state')).toMatchObject({ state: 'check' });
  expect(nobody.state).not.toBe('ready');
});

it('asks a helper about what stands under the name of the session it shares', async () => {
  await claim('T1', 'the-lead');
  await saveState({ project: root, agent: 'helper', text: 'helps' });
  await backupFrom(new Date());
  expect((await ask()).state).toBe('ready');
  vi.mocked(resolveBoundSession).mockResolvedValueOnce({
    session: { id: 'ses_the-lead', agentIdentifier: 'the-lead' } as Session,
    via: 'terminal',
  });
  const ready = await ask();
  expect(ready).toMatchObject({ state: 'check', seat: 'helper' });
  expect(ready.of('tasks claimed as the-lead')).toMatchObject({
    state: 'check',
    detail: expect.stringContaining('T1'),
  });
});

it('does not take a file a hook caught for a saved state, nor a cut one for a whole', async () => {
  await backupFrom(new Date());
  const file = { project: root, agent: 'helper', text: 'a list', source: 'file:/x/TODO.md' };
  await saveState(file);
  const caught = await ask();
  expect(caught.seats[0]).toMatchObject({ seat: 'helper', savedAt: null });
  expect(caught.of('saved state')).toMatchObject({
    state: 'check',
    detail: expect.stringContaining('TODO.md'),
  });
  expect(caught.of('next action')).toMatchObject({ state: 'missing' });
  await saveState({ project: root, agent: 'helper', text: 'x'.repeat(6001) });
  const cut = await ask();
  expect(cut.of('saved state')).toMatchObject({ state: 'stored' });
  expect(cut).toMatchObject({ state: 'check' });
  expect(cut.of('what cleo resume shows')).toMatchObject({ state: 'check' });
});

it('looks at the checkout however the caller reached it, and says when it looked at none', async () => {
  const real = root;
  writeFileSync(join(real, 'work.txt'), 'changed');
  root = join(base, 'link');
  symlinkSync(real, root);
  vi.mocked(process.cwd).mockReturnValue(root);
  const linked = (await ask()).items.filter(({ what }) => what.startsWith('work in'));
  expect(linked).toEqual([expect.objectContaining({ state: 'missing' })]);
  rmSync(join(real, '.git'), { recursive: true });
  const none = (await ask()).items.filter(({ what }) => what.startsWith('work in'));
  expect(none).toEqual([expect.objectContaining({ state: 'check' })]);
});

it('names the scratch files of this harness session only', async () => {
  const session = randomUUID();
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', session);
  vi.stubEnv('TMPDIR', join(base, 'tmp'));
  const short = BigInt(`0x${createHash('sha256').update(session).digest('hex')}`) % 10n ** 12n;
  const pad = (name: string) =>
    join(base, 'tmp', `claude-${process.getuid?.()}`, 's', name, 'scratchpad');
  mkdirSync(pad('000000000001'), { recursive: true });
  writeFileSync(join(pad('000000000001'), 'theirs.md'), 'x');
  expect((await ask()).of('scratch files')).toMatchObject({ state: 'none' });
  const mine = pad(short.toString().padStart(12, '0'));
  mkdirSync(mine, { recursive: true });
  writeFileSync(join(mine, 'plan.md'), 'x');
  vi.stubEnv('CLEO_HOME', join(base, 'home'));
  const scratch = (await ask()).of('scratch files');
  expect(scratch).toMatchObject({
    state: 'check',
    detail: expect.stringContaining(`1 files and folders in ${mine}: plan.md.`),
  });
  // The printed command itself keeps the files, on this computer.
  sh(scratch?.fix ?? 'false');
  expect(sh('find ../home -name plan.md')).toContain('plan.md');

  // Two folders of one session can hold the same name. Both files stay, also after a second run.
  mkdirSync(pad(session), { recursive: true });
  writeFileSync(join(pad(session), 'plan.md'), 'another');
  const both = (await ask()).of('scratch files')?.fix ?? 'false';
  rmSync(join(base, 'home', 'kept-scratch'), { recursive: true });
  sh(both);
  const kept = () => sh('find ../home/kept-scratch -name plan.md -exec cat {} +');
  expect([...kept()].sort().join('')).toBe([...'another', 'x'].sort().join(''));
  writeFileSync(join(pad(session), 'plan.md'), 'changed');
  expect(() => sh(both)).toThrow();
  expect(kept()).toContain('another');
});

it('names the changed files of a checkout with an unfinished merge', async () => {
  sh(
    'git switch -qc side && echo side > work.txt && git commit -qam side && git switch -q main && echo main > work.txt && git commit -qam main',
  );
  expect(() => sh('git merge side')).toThrow();
  expect((await ask()).of(`work in ${root}`)).toMatchObject({
    state: 'check',
    detail: expect.stringMatching(/1 changed file: work\.txt.*unfinished/),
  });
});

it('names the mailbox in the command that shows unread mail', async () => {
  const counts = { deliveries: 2, messages: 2, urgent: 1, unknownScope: 0, digestCovered: null };
  const run = vi.fn<mbx.MbxRunner>().mockImplementation(async ([verb]) => ({
    exitCode: 0,
    missing: false,
    stdout: JSON.stringify(
      verb === 'whoami' ? { agent: 'shop-desk' } : { project: root, ...counts },
    ),
    stderr: '',
  }));
  vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
  expect((await ask()).of('mail')).toEqual({
    what: 'mail',
    state: 'check',
    detail: '2 messages unresolved, 1 urgent. They stay in the mailbox',
    read: 'agentmbx inbox --as shop-desk',
  });
});

it('changes nothing, and reports a goal the store does not hold instead of storing it', async () => {
  await claim('T1', 'helper');
  const goal = join(root, '.cleo', 'goals', 'ship-a');
  mkdirSync(goal, { recursive: true });
  writeFileSync(
    join(goal, 'goal.yaml'),
    'schema: goal/v1\nid: ship-a\ntitle: Ship A\nintent: {verbatim: Ship it}\noutcome: It is live.\ncriteria:\n  - {id: C1, statement: It is fast., check: {kind: verifier, ask: q}}\n',
  );
  await ask(); // The store and its connection are open from here on.
  const db = getNativeTasksDb(root);
  const changes = () => Object.values(db?.prepare('SELECT total_changes() AS n').get() ?? {})[0];
  const before = changes();
  const ready = await ask();
  expect(ready.of('open goals')).toMatchObject({ state: 'missing', fix: 'cleo goal store' });
  expect(changes()).toBe(before);
  expect(sh('git status --short')).toBe('');
  // Outside this read a changed goal starts a copy. In it, none starts.
  vi.stubEnv('VITEST', undefined);
  const inside = await copyStamp.withoutGoalCopy(() =>
    copyStamp.copyChangedGoalsInBackground(root),
  );
  expect(inside).toBe(false);
});

it('never counts what it cannot read as stored', async () => {
  await backupFrom(new Date());
  await saveState({ project: root, agent: 'helper', text: 'nothing runs' });
  expect((await ask()).state).toBe('ready');
  vi.mocked(copyStamp.goalsNotStored).mockRejectedValueOnce(new Error('unreadable'));
  const ready = await ask();
  expect(ready.of('open goals')).toMatchObject({
    state: 'check',
    detail: expect.stringContaining('unreadable'),
  });
  expect(ready.state).toBe('check');
});
