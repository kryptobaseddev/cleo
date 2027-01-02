/**
 * Tests for the agent scratch part of `cleo gc --report` (T16368).
 *
 * @task T16368
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  collectScratch,
  folderTaskId,
  openFolders,
  parseSnapshots,
  SCRATCH_DEAD_AFTER_MS,
  scratchpads,
  scratchState,
  unsavedWork,
  vouchingCheckout,
  walkScratch,
} from '../scratch.js';

const NOW = Date.parse('2026-12-29T06:00:00.000Z');
const MIB = 1024 * 1024;
const soon = (): number => Date.now() + 60_000;

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gc-scratch-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  ).trim();
}

/** A repository with one commit. */
function repo(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), name);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}

/** Every path below `dir` with its size, change time and content. */
function image(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .sort()
    .map((p) => {
      const st = statSync(join(dir, p));
      return `${p} ${st.mtimeMs} ${st.isFile() ? readFileSync(join(dir, p)).toString('base64') : 'dir'}`;
    });
}

describe('scratchState', () => {
  const old = NOW - 2 * SCRATCH_DEAD_AFTER_MS;
  const done = { id: 'T100', status: 'done', claimed: false };
  const quiet = {
    openBy: null,
    processesKnown: true,
    task: done,
    newestMs: old,
    incomplete: false,
    now: NOW,
  };

  it('is live with an open file or a live claim', () => {
    expect(scratchState({ ...quiet, openBy: 'node (pid 7)' })).toEqual({
      state: 'live',
      reason: 'node (pid 7) has a file open here',
    });
    expect(scratchState({ ...quiet, task: { ...done, claimed: true } }).state).toBe('live');
  });

  it('is dead only when every proof is there', () => {
    expect(scratchState(quiet).state).toBe('dead');
    for (const gap of [
      { processesKnown: false },
      { task: null },
      { task: { ...done, status: 'active' } },
      { newestMs: NOW - 1000 },
      { newestMs: 0 },
      { incomplete: true },
    ])
      expect(scratchState({ ...quiet, ...gap })).toMatchObject({
        state: 'unknown',
        reason: expect.stringMatching(/\S/),
      });
  });
});

describe('reading what other tools say', () => {
  it('takes a task id only from a t-number, never from a bare number that may be a PR', () => {
    const task = (name: string) =>
      folderTaskId(`/tmp/claude-5/-home-me-app/1/scratchpad/${name}`, '/home/me/app');
    expect(task('t15236')).toBe('T15236');
    expect(task('author-T15967')).toBe('T15967');
    expect(task('r3670')).toBeNull();
    expect(task('test1234')).toBeNull();
    // Two tasks: neither alone says whose folder it is.
    expect(task('t15236-t15967')).toBeNull();
  });

  it('takes no task id from a folder not shown to belong to this project', () => {
    const task = (project: string, root: string | null) =>
      folderTaskId(`/tmp/claude-5/${project}/1/scratchpad/t15236`, root);
    expect(task('-home-me-other', '/home/me/app')).toBeNull();
    expect(task('s', '/home/me/app')).toBeNull();
    expect(task('-home-me-app', null)).toBeNull();
  });

  it('leaves out snapshots that hold no data', () => {
    expect(
      parseSnapshots(
        'Snapshots for disk /:\ncom.apple.TimeMachine.2026-12-23-010200.local (dataless)\ncom.apple.TimeMachine.2026-12-28-010233.local\n',
      ),
    ).toEqual(['com.apple.TimeMachine.2026-12-28-010233.local']);
  });

  it('gives each folder the first command with a path in it', () => {
    const out = 'p7\ncnode\nfcwd\nn/pad/a/x\nf3\nn/pad/ab\np8\ncvim\nf4\nn/pad/a/y\nn/pad/b\n';
    expect([...openFolders(out, ['/pad/a', '/pad/b', '/pad/c'])]).toEqual([
      ['/pad/a', 'node (pid 7)'],
      ['/pad/b', 'vim (pid 8)'],
    ]);
  });

  it('finds scratchpads in both layouts', () => {
    for (const d of [
      'claude-5/s/1/scratchpad',
      'claude-5/-p/uuid/scratchpad',
      'claude-5/-p/uuid/tasks',
    ])
      mkdirSync(join(base, d), { recursive: true });
    expect(scratchpads(base, 5).sort()).toEqual([
      join(base, 'claude-5/-p/uuid/scratchpad'),
      join(base, 'claude-5/s/1/scratchpad'),
    ]);
    expect(scratchpads(base, 6)).toEqual([]);
  });
});

describe('unsavedWork', () => {
  it('names an unpushed commit, a stash and an untracked file', async () => {
    const main = repo('main');
    const work = repo('work');
    writeFileSync(join(work, 'a.txt'), 'changed');
    git(work, 'stash', '-q');
    writeFileSync(join(work, 'new.txt'), 'x');
    expect(await unsavedWork(work, main, soon())).toEqual({
      checkout: work,
      commits: 1,
      stashes: 1,
      files: 1,
    });
  });

  it('reports nothing for a clean clone whose commits the main checkout has', async () => {
    const main = repo('main');
    git(base, 'clone', '-q', main, 'copy');
    expect(await unsavedWork(join(base, 'copy'), main, soon())).toBeNull();
    // The remote is a folder on this machine, so alone it proves nothing.
    expect(await unsavedWork(join(base, 'copy'), null, soon())).toMatchObject({ commits: 1 });
  });

  it('reports a commit only a linked worktree holds, though it shares the store', async () => {
    const main = repo('main');
    const linked = join(base, 'linked');
    git(main, 'worktree', 'add', '-q', '--detach', linked);
    expect(await unsavedWork(linked, main, soon())).toBeNull();
    git(linked, 'commit', '-q', '--allow-empty', '-m', 'two');
    expect(await unsavedWork(linked, main, soon())).toMatchObject({ commits: 1 });
    git(linked, 'branch', 'kept');
    expect(await unsavedWork(linked, main, soon())).toBeNull();
  });

  it('does not let a project inside a scratchpad vouch for itself', async () => {
    const main = repo('main');
    const pad = join(base, 'pad');
    const linked = join(pad, 'linked');
    git(main, 'worktree', 'add', '-q', '--detach', linked);
    expect(await vouchingCheckout(main, [pad], soon())).toBe(main);
    expect(await vouchingCheckout(linked, [pad], soon())).toBeNull();
    expect(await vouchingCheckout(linked, [main], soon())).toBeNull();
  });

  it('sees untracked files when the git config hides them', async () => {
    const main = repo('main');
    git(main, 'config', 'status.showUntrackedFiles', 'no');
    writeFileSync(join(main, 'new.txt'), 'x');
    expect(await unsavedWork(main, main, soon())).toMatchObject({ files: 1 });
  });

  it('calls a checkout it cannot read, or did not reach, unchecked', async () => {
    repo('.');
    const broken = join(base, 'broken');
    mkdirSync(join(broken, '.git'), { recursive: true });
    expect(await unsavedWork(broken, null, soon())).toMatchObject({
      unchecked: 'git could not read it',
    });
    expect(await unsavedWork(base, null, Date.now() - 1)).toMatchObject({
      unchecked: 'not reached in time',
    });
  });
});

describe('walkScratch', () => {
  it('names store copies, checkouts and key files, without their content', async () => {
    const dir = join(base, 'copies');
    mkdirSync(join(dir, 'home'), { recursive: true });
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    writeFileSync(join(dir, 'cleo.db'), Buffer.alloc(2 * MIB, 1));
    writeFileSync(join(dir, 'home', 'nexus-vault.json'), '{"key":"do-not-show"}');
    writeFileSync(join(dir, 'repo', 'secret-scan.test.ts'), 'code');
    const walk = await walkScratch([dir], soon(), soon());
    expect(walk?.folders[0]).toMatchObject({
      path: dir,
      partial: false,
      unreadable: 0,
      checkouts: [join(dir, 'repo')],
      stores: { count: 1, names: ['cleo.db'] },
      keyFiles: { count: 1, names: ['home/nexus-vault.json'] },
    });
    expect(JSON.stringify(walk)).not.toContain('do-not-show');
  });

  it('names common key files, whatever their extension', async () => {
    const keys = ['.netrc', '.npmrc', 'global-salt', 'id_ecdsa', 'secrets.yaml'];
    for (const name of [...keys, 'secret-notes.md']) writeFileSync(join(base, name), 'x');
    const found = (await walkScratch([base], soon(), soon()))?.folders[0]?.keyFiles;
    expect([...(found?.names ?? [])].sort()).toEqual(keys);
  });

  it('counts a copy that kept its old times as changed now', async () => {
    const file = join(base, 'copy');
    writeFileSync(file, 'x');
    utimesSync(file, 1, 1);
    utimesSync(base, 1, 1);
    const newest = (await walkScratch([base], soon(), soon()))?.folders[0]?.newestMs;
    expect(newest).toBeGreaterThan(Date.now() - 60_000);
  });

  it('marks what the time did not reach', async () => {
    const walk = await walkScratch([base], Date.now() - 1_500, soon());
    expect(walk?.partial).toBe(true);
    expect(walk?.folders[0]?.partial).toBe(true);
    expect(await walkScratch([base], soon(), Date.now() - 1)).toMatchObject({
      folders: [],
      partial: true,
    });
  });

  it.skipIf(process.platform === 'darwin')('says unknown, not zero, off macOS', async () => {
    writeFileSync(join(base, 'f'), Buffer.alloc(MIB, 1));
    expect((await walkScratch([base], soon(), soon()))?.total).toMatchObject({
      freesNow: null,
      sharedHere: null,
      heldElsewhere: null,
    });
  });

  it.runIf(process.platform === 'darwin')('counts the shared blocks of a clone once', async () => {
    const one = join(base, 'one');
    const two = join(base, 'two');
    mkdirSync(one);
    mkdirSync(two);
    writeFileSync(join(one, 'a'), Buffer.alloc(8 * MIB, 7));
    // Node refuses a forced clone on macOS (ENOSYS); its cp makes one.
    execFileSync('cp', ['-c', join(one, 'a'), join(one, 'b')]);
    writeFileSync(join(two, 'c'), Buffer.alloc(4 * MIB, 9));
    execFileSync('sync');
    const [pair, single] = (await walkScratch([one, two], soon(), soon()))?.folders ?? [];
    expect(pair?.duBytes).toBeGreaterThanOrEqual(16 * MIB);
    expect(pair?.sharedHere).toBe(8 * MIB);
    expect(pair?.freesNow).toBeLessThan(MIB);
    expect(single?.freesNow).toBeGreaterThanOrEqual(4 * MIB);
  });
});

describe('collectScratch', () => {
  it('reports folders by session and helper and changes nothing', async () => {
    const pad = join(base, 's', '42', 'scratchpad');
    mkdirSync(join(pad, 'small'), { recursive: true });
    mkdirSync(join(pad, 'helper'));
    writeFileSync(join(pad, 'helper', 'cleo.db'), Buffer.alloc(2 * MIB, 1));
    const before = image(base);
    const report = await collectScratch({
      projectRoot: null,
      deadline: soon(),
      now: Date.now(),
      pads: [pad],
      minBytes: MIB,
    });
    expect(image(base)).toEqual(before);
    expect(report?.folders).toHaveLength(1);
    expect(report?.folders[0]).toMatchObject({ session: '42', helper: 'helper', state: 'unknown' });
    expect(report?.total.duBytes).toBeGreaterThanOrEqual(2 * MIB);
  });
});
