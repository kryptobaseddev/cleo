/** Side files no tool call showed: taken in at the end of a turn, stopped at a commit (T16578). */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureSideFiles, type SaveSideFile, type SideFileCopy } from '../side-file-capture.js';
import { sideFilesInCommit, takeInSideFiles } from '../side-file-take-in.js';

let root: string;
let home: string;
let repo: string;
let saved: SideFileCopy[];
let broken: boolean;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-take-in-')));
  home = join(root, 'home');
  repo = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  saved = [];
  broken = false;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const save: SaveSideFile = async (input) => {
  if (broken) throw new Error('store is busy');
  saved.push(input);
  return {
    id: `id${saved.length}`,
    read: 'cleo save --show',
    masked: input.text.includes('sk-ant-'),
  };
};

const session = (named: readonly string[] = []) => ({
  provider: 'claude-code',
  sessionId: 's1',
  cwd: repo,
  project: repo,
  started: Date.now() - 60_000,
  named: (file: string) => named.includes(file),
});
const env = (mode = 'enforce') => ({ HOME: home, CLEO_SIDE_FILES: mode });
const turn = (mode?: string, named?: readonly string[]) =>
  takeInSideFiles(session(named), env(mode), save);
const put = (name: string, text = 'where I am') => {
  const path = join(repo, name);
  writeFileSync(path, text);
  const before = new Date(Date.now() - 1_000);
  utimesSync(path, before, before);
  return path;
};

describe('takeInSideFiles', () => {
  it('stores a new side file a script wrote, tells once, and leaves the file', async () => {
    const path = put('RESUME.md');
    put('findings.md');
    put('a.ts');
    expect(await turn()).toEqual([{ path, kind: 'resume', id: 'id1', read: 'cleo save --show' }]);
    expect(saved).toMatchObject([{ text: 'where I am', path }]);
    expect(await turn()).toEqual([]);
    expect(saved).toHaveLength(1);
    // Written again: the next version is stored without another word.
    put('RESUME.md', 'further');
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    expect(await turn()).toEqual([]);
    expect(saved[1]?.text).toBe('further');
    expect(existsSync(path)).toBe(true);
  });

  it('finds a new file in a repository below the Documents of the person', async () => {
    repo = join(home, 'Documents', 'app');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    const path = put('RESUME.md');
    expect(await turn()).toMatchObject([{ path, id: 'id1' }]);
  });

  it('stores a page a script wrote without a word, and lets it be committed', async () => {
    const path = put('project-plan.html', '<p>step one</p>');
    expect(await turn()).toEqual([]);
    expect(saved).toMatchObject([{ kind: 'plan', path }]);
    expect(await sideFilesInCommit(session(), [path], env(), save)).toEqual([]);
  });

  it('leaves files alone that were there before the session, that git tracks, or a person asked for', async () => {
    const old = put('TODO.md');
    utimesSync(old, new Date(0), new Date(0));
    put('RESUME.md');
    execFileSync('git', ['-C', repo, 'add', 'RESUME.md']);
    put('handoff.md');
    expect(await turn('enforce', ['handoff.md'])).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('takes in a file the write could not store, and tries again until it can', async () => {
    broken = true;
    const input = { file_path: put('RESUME.md'), content: 'where I am' };
    expect(await captureSideFiles({ ...session(), input }, env(), save)).toEqual([]);
    expect(await turn()).toEqual([]);
    expect(saved).toEqual([]);
    broken = false;
    expect(await turn()).toHaveLength(1);
    expect(saved).toHaveLength(1);
  });

  it('finds every new file again after CLEO could not store the first', async () => {
    put('RESUME.md');
    put('TODO.md');
    broken = true;
    expect(await turn()).toEqual([]);
    broken = false;
    expect(await turn()).toHaveLength(2);
  });

  it('never reads a file that a secret was copied into, at the end of a turn or at a commit', async () => {
    writeFileSync(join(root, '.env'), 'A=1');
    const call = { ...session(), input: { command: 'cp ../.env TODO.md && mv ../.env plan.md' } };
    expect(await captureSideFiles(call, env(), save)).toEqual([]);
    const paths = [put('TODO.md', 'A=1'), put('plan.md', 'A=1')];
    expect(await turn()).toEqual([]);
    expect(await sideFilesInCommit(session(), paths, env(), save)).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('takes in nothing from behind an ignored link (T16759)', async () => {
    const keep = join(root, 'keep');
    mkdirSync(keep);
    execFileSync('git', ['init', '-q', keep]);
    symlinkSync(keep, join(repo, 'notes'));
    writeFileSync(join(repo, '.gitignore'), 'notes\n');
    // A write nobody could see or keep is looked at again when the turn ends.
    const call = { ...session(), input: { command: 'date > notes/RESUME.md' } };
    await captureSideFiles(call, env(), save);
    await captureSideFiles({ ...call, project: null }, env(), save);
    const path = put('notes/RESUME.md');
    expect(await turn()).toEqual([]);
    // The session itself works behind the link.
    const there = { ...session(), cwd: join(repo, 'notes'), sessionId: 's2' };
    expect(await takeInSideFiles(there, env(), save)).toEqual([]);
    expect(await sideFilesInCommit(there, [path], env(), save)).toEqual([
      { path: join(keep, 'RESUME.md'), kind: 'resume' },
    ]);
    expect(saved).toEqual([]);
  });

  it('says nothing when only observing, and does nothing when off', async () => {
    put('RESUME.md');
    expect(await turn('observe')).toEqual([]);
    utimesSync(put('TODO.md'), new Date(), new Date(Date.now() + 5_000));
    expect(await turn('off')).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('does not tell the agent to drop a file whose copy has a masked secret', async () => {
    put('RESUME.md', 'key sk-ant-xxxx');
    expect(await turn()).toEqual([]);
    expect(saved).toHaveLength(1);
  });
});

describe('sideFilesInCommit', () => {
  const commit = (paths: readonly string[], mode?: string, named?: readonly string[]) =>
    sideFilesInCommit(session(named), paths, env(mode), save);

  it('stores and holds back a staged side file, and lets the others through', async () => {
    const path = put('RESUME.md');
    const others = [put('README.md'), put('findings.md'), put('.env'), join(repo, 'gone.md')];
    execFileSync('git', ['-C', repo, 'add', 'RESUME.md']);
    expect(await commit([...others, path])).toMatchObject([{ path, id: 'id1' }]);
    expect(saved).toHaveLength(1);
  });

  it('keeps nothing from a worktree of a private project, whatever git tells its hook (T16765)', async () => {
    const project = join(repo, 'clones', 'other');
    const tree = join(home, 'Worktrees.noindex', 'p', 'T9');
    execFileSync('git', ['init', '-q', project]);
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'clones/\n');
    const git = ['-C', project, '-c', 'user.name=a', '-c', 'user.email=a@example.org'];
    execFileSync('git', [...git, 'commit', '-q', '--allow-empty', '-m', 'x']);
    execFileSync('git', [...git, 'worktree', 'add', '-q', '--detach', tree]);
    const path = join(tree, 'RESUME.md');
    writeFileSync(path, 'x');
    // A commit in a linked worktree names its own repository to the hook.
    vi.stubEnv('GIT_DIR', join(project, '.git', 'worktrees', 'T9'));
    expect(await commit([path])).toEqual([{ path, kind: 'resume' }]);
    expect(saved).toEqual([]);
  });

  it('lets it through when the person named it, when observing, off, masked or broken', async () => {
    const path = put('RESUME.md');
    expect(await commit([path], 'enforce', ['RESUME.md'])).toEqual([]);
    expect(await commit([path], 'observe')).toEqual([]);
    expect(await commit([path], 'off')).toEqual([]);
    expect(await commit([put('TODO.md', 'sk-ant-xxxx')])).toEqual([]);
    broken = true;
    expect(await commit([path])).toEqual([]);
  });
});
