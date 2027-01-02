/**
 * `cleo worktree create <task>` (T16743): one worktree per task, at the place
 * of worktree-paths.ts, recorded with task, maker and purpose.
 *
 * @task T16743
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveNoindexWorktreeRoot } from '@cleocode/paths';
import { listRegisteredWorktrees } from '@cleocode/worktree';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTaskWorktree } from '../create.js';

vi.mock('../../store/data-accessor.js', async (original) => ({
  ...(await original<typeof import('../../store/data-accessor.js')>()),
  getTaskAccessor: async () => ({ taskExists: async (taskId: string) => taskId !== 'T999' }),
}));

let root: string;
let home: string;
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf-8', stdio: 'pipe' }).trim();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-wt-create-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-wt-home-')));
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_WORKTREE_BASE', join(home, 'Worktrees.noindex'));
  vi.stubEnv('CLEO_AGENT_ID', 'maker-a');
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('commit', '--allow-empty', '-m', 'init');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

it('makes the worktree at the known place and records task, maker, purpose and state', async () => {
  const made = await createTaskWorktree({ projectRoot: root, taskId: 'T42', purpose: 'a review' });

  const path = join(resolveNoindexWorktreeRoot(root), 'T42');
  expect(made).toMatchObject({
    success: true,
    data: { taskId: 'T42', path, branch: 'task/T42', created: true, purpose: 'a review' },
  });
  const rows = readFileSync(join(root, '.cleo/audit/worktree-lifecycle.jsonl'), 'utf-8')
    .trim()
    .split('\n')
    .map((line): Record<string, unknown> => JSON.parse(line));
  expect(rows).toContainEqual(
    expect.objectContaining({
      action: 'create',
      taskId: 'T42',
      target: path,
      actor: 'maker-a',
      purpose: 'a review',
      success: true,
    }),
  );
  expect(listRegisteredWorktrees(root).at(-1)).toMatchObject({ path, locked: false });
});

it('names the worktree a task has already, also one with a slug, and makes none', async () => {
  const first = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  const again = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  expect(again).toMatchObject({
    success: true,
    data: { path: first.success ? first.data.path : '', branch: 'task/T42', created: false },
  });

  const loose = join(home, 'loose');
  git('worktree', 'add', '-b', 'fix/T43-by-hand', loose);
  expect(await createTaskWorktree({ projectRoot: root, taskId: 'T43' })).toMatchObject({
    success: true,
    data: { path: loose, branch: 'fix/T43-by-hand', created: false },
  });
  expect(listRegisteredWorktrees(root)).toHaveLength(3);
});

/** A remote whose main is one commit ahead of this checkout. Returns that commit. */
function remoteAhead(): string {
  const remote = join(home, 'remote.git');
  git('clone', '--bare', root, remote);
  git('remote', 'add', 'origin', remote);
  git('fetch', 'origin');
  const other = join(home, 'other');
  git('clone', remote, other);
  const there = (...args: string[]): string =>
    execFileSync('git', ['-C', other, '-c', 'user.name=o', '-c', 'user.email=o@x', ...args], {
      encoding: 'utf-8',
      stdio: 'pipe',
    }).trim();
  there('commit', '--allow-empty', '-m', 'ahead');
  there('push', 'origin', 'main');
  return there('rev-parse', 'HEAD');
}

it('starts from the fetched default branch of the remote, not from HEAD here', async () => {
  const ahead = remoteAhead();
  git('checkout', '-b', 'something-else');
  const made = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  expect(made).toMatchObject({
    success: true,
    data: { created: true, base: { ref: 'origin/main', commit: ahead, fetched: true } },
  });
  if (made.success) expect(git('-C', made.data.path, 'rev-parse', 'HEAD')).toBe(ahead);
});

it('says which commit it took, and how old, without a remote or a network', async () => {
  const main = git('rev-parse', 'main');
  git('checkout', '-b', 'something-else');
  git('commit', '--allow-empty', '-m', 'not on main');
  const local = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  expect(local).toMatchObject({
    success: true,
    data: { base: { ref: 'main', commit: main, fetched: false, committedAt: expect.any(String) } },
  });
  if (local.success) expect(local.data.note).toMatch(/not fetched.*days? old/);

  git('remote', 'add', 'origin', join(home, 'gone.git'));
  const offline = await createTaskWorktree({ projectRoot: root, taskId: 'T43' });
  expect(offline).toMatchObject({
    success: true,
    data: { base: { commit: main, fetched: false } },
  });
});

it('says when the existing worktree has another base than the one asked for', async () => {
  const first = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  git('commit', '--allow-empty', '-m', 'later');
  const later = git('rev-parse', 'HEAD');
  const again = await createTaskWorktree({ projectRoot: root, taskId: 'T42', baseRef: later });
  expect(again).toMatchObject({ success: true, data: { created: false } });
  if (!again.success || !first.success) throw new Error('unreachable');
  expect(again.data.note).toContain(later.slice(0, 10));
  expect(again.data.note).toMatch(/nothing was changed/i);
  expect(git('-C', again.data.path, 'rev-parse', 'HEAD')).toBe(first.data.base?.commit);

  const same = await createTaskWorktree({ projectRoot: root, taskId: 'T42', baseRef: `${later}^` });
  expect(same.success && same.data.note).toBeUndefined();
  expect(
    await createTaskWorktree({ projectRoot: root, taskId: 'T42', baseRef: 'no-such-ref' }),
  ).toMatchObject({ success: false, error: { code: 'E_WORKTREE_BASE_INVALID' } });
});

it('never names a half-made worktree as good, and finishes it on request', async () => {
  writeFileSync(join(root, 'a.txt'), 'a');
  git('add', 'a.txt');
  git('commit', '-m', 'a');
  const made = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  if (!made.success) throw new Error('unreachable');
  // What a kill during `git worktree add` leaves: git's own lock and no full checkout.
  const admin = join(root, '.git', 'worktrees', 'T42');
  writeFileSync(join(admin, 'locked'), 'initializing');
  const young = await createTaskWorktree({ projectRoot: root, taskId: 'T42', finish: true });
  expect(young).toMatchObject({ success: false, error: { code: 'E_WORKTREE_HALF_MADE' } });
  const old = new Date(Date.now() - 600_000);
  utimesSync(join(admin, 'locked'), old, old);
  unlinkSync(join(admin, 'index'));
  writeFileSync(join(admin, 'index.lock'), '');
  unlinkSync(join(made.data.path, 'a.txt'));

  const refused = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  expect(refused).toMatchObject({
    success: false,
    error: { code: 'E_WORKTREE_HALF_MADE', fix: 'cleo worktree create T42 --finish' },
  });
  expect(JSON.stringify(refused)).toContain('git worktree remove');
  expect(existsSync(join(made.data.path, 'a.txt'))).toBe(false);

  const finished = await createTaskWorktree({ projectRoot: root, taskId: 'T42', finish: true });
  expect(finished).toMatchObject({ success: true, data: { path: made.data.path, created: true } });
  expect(git('-C', made.data.path, 'status', '--porcelain')).toBe('');
  expect(await createTaskWorktree({ projectRoot: root, taskId: 'T42' })).toMatchObject({
    success: true,
    data: { created: false },
  });
});

it('finishing never overwrites a file somebody edited, and names it', async () => {
  writeFileSync(join(root, 'a.txt'), 'a');
  writeFileSync(join(root, 'b.txt'), 'b');
  git('add', '.');
  git('commit', '-m', 'files');
  const made = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  if (!made.success) throw new Error('unreachable');
  const { path } = made.data;
  // Killed after the checkout: it looks whole, and somebody works in it.
  const locked = join(root, '.git', 'worktrees', 'T42', 'locked');
  writeFileSync(locked, 'initializing');
  utimesSync(locked, new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
  writeFileSync(join(path, 'a.txt'), 'my work');
  unlinkSync(join(path, 'b.txt'));

  const finish = () => createTaskWorktree({ projectRoot: root, taskId: 'T42', finish: true });
  const refused = await finish();
  expect(refused).toMatchObject({ success: false, error: { code: 'E_WORKTREE_HALF_MADE' } });
  const said = JSON.stringify(refused);
  expect(said).toMatch(/a\.txt.*filled in \(b\.txt\).*cut off.*git diff.*git checkout -- <file>/);
  expect(readFileSync(join(path, 'a.txt'), 'utf-8')).toBe('my work');
  expect(readFileSync(join(path, 'b.txt'), 'utf-8')).toBe('b');
  expect(existsSync(locked)).toBe(true);

  git('-C', path, 'commit', '-am', 'my work');
  unlinkSync(join(path, 'b.txt'));
  const done = await finish();
  expect(done).toMatchObject({ success: true, data: { note: expect.stringContaining('b.txt') } });
  expect(readFileSync(join(path, 'a.txt'), 'utf-8')).toBe('my work');
});

it('attaches a branch left from before as it is, with or without commits of its own', async () => {
  git('branch', 'task/T42');
  git('checkout', '-b', 'work', 'main');
  git('commit', '--allow-empty', '-m', 'real work');
  const work = git('rev-parse', 'HEAD');
  git('branch', 'task/T43');
  // The main checkout is behind both, as an old one is.
  git('checkout', '--orphan', 'elsewhere');
  git('commit', '--allow-empty', '-m', 'unrelated');

  const plain = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  expect(plain).toMatchObject({ success: true, data: { created: true, branchReused: true } });
  const own = await createTaskWorktree({ projectRoot: root, taskId: 'T43' });
  expect(own).toMatchObject({
    success: true,
    data: { branch: 'task/T43', branchReused: true, base: { commit: work } },
  });
  if (!own.success) throw new Error('unreachable');
  expect(own.data.note).toContain('task/T43');
  expect(own.data.note).toContain('1 commit(s) of its own, 0 behind main (not fetched now');
  if (plain.success) expect(plain.data.note).toContain('0 commit(s) of its own');
  expect(git('-C', own.data.path, 'rev-parse', 'HEAD')).toBe(work);
});

it('makes nothing for an unknown task', async () => {
  const result = await createTaskWorktree({ projectRoot: root, taskId: 'T999' });
  expect(result).toMatchObject({ success: false, error: { code: 'E_NOT_FOUND' } });
  expect(listRegisteredWorktrees(root)).toHaveLength(1);
});
