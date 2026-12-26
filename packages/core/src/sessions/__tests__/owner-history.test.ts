/** Owner module-load hints on repositories with linked worktrees. T15469 / T15470. */
import { type ExecFileOptions, execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasOwnerHistory,
  proveOwnerSettingsHistorySync,
  rememberOwnerHistory,
} from '../owner-history.js';

vi.mock('node:child_process', { spy: true });

let dir: string;
let root: string;
let home: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function writeEnrollment(cwd: string): string {
  mkdirSync(join(cwd, '.cleo'), { recursive: true });
  writeFileSync(join(cwd, '.cleo', 'owner-settings.json'), '{}');
  git(cwd, 'add', '-f', '.cleo/owner-settings.json');
  git(cwd, 'commit', '-qm', 'fixture');
  return git(cwd, 'rev-parse', 'HEAD');
}

/** The Git operations issued asynchronously: the proof, the tip checks and the walk. */
function asyncGit(): string[][] {
  return vi.mocked(execFile).mock.calls.map(([, args]) => (Array.isArray(args) ? args : []));
}
const walked = (): boolean => asyncGit().some((args) => args.includes('--reflog'));

/** Answer a matching asynchronous Git call with `error`; run every other one for real. */
async function failGit(match: (args: string[]) => boolean, error: Error): Promise<void> {
  const native = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const impl = (file: string, args: string[], options: ExecFileOptions, done: GitDone) => {
    if (!match(args)) return native.execFile(file, args, options, done);
    return native.execFile('git', ['--version'], options, () => done(error, '', ''));
  };
  vi.mocked(execFile).mockImplementation(impl as typeof execFile);
}
type GitDone = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void;

function record(): string {
  const dir = join(home, 'owner-history-v2');
  const entries = readdirSync(dir);
  expect(entries).toHaveLength(1);
  return join(dir, entries[0] as string, 'state');
}

describe('owner history probe', () => {
  beforeEach(() => {
    for (const key of Object.keys(process.env))
      if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
    dir = mkdtempSync(join(tmpdir(), 'cleo-owner-history-'));
    root = join(dir, 'repo');
    home = join(dir, 'home');
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'commit', '--allow-empty', '-qm', 'base');
    for (let i = 0; i < 8; i++)
      git(root, 'worktree', 'add', '-q', '--detach', '--no-checkout', join(dir, 'w' + i));
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('proves an empty history once, then sees a commit surviving only in another HEAD reflog', async () => {
    const base = git(root, 'rev-parse', 'HEAD');
    expect(await hasOwnerHistory(root, home)).toBe(false);
    const cache = join(home, 'owner-history-v2');
    expect(readdirSync(cache)).toHaveLength(1);
    expect(asyncGit().some((args) => args.includes('--batch-all-objects'))).toBe(true);
    expect(walked()).toBe(false);
    vi.clearAllMocks();
    expect(await hasOwnerHistory(root, home)).toBe(false);
    expect(vi.mocked(spawnSync).mock.calls.map(([, args]) => args?.[2])).toEqual(['rev-parse']);
    expect(walked()).toBe(false);
    const linked = join(dir, 'w2');
    const hit = writeEnrollment(linked);
    git(linked, 'switch', '--detach', base);
    expect(git(root, 'log', '--all', '--format=%H', '--', '.cleo/owner-settings.json')).toBe('');
    expect(
      git(root, 'log', '--all', '--reflog', '--format=%H', '--', '.cleo/owner-settings.json'),
    ).toContain(hit);
    expect(await hasOwnerHistory(root, home)).toBe(true);
    git(root, 'reflog', 'expire', '--expire=now', '--all');
    expect(
      git(root, 'log', '--all', '--reflog', '--format=%H', '--', '.cleo/owner-settings.json'),
    ).toBe('');
    expect(await hasOwnerHistory(root, home)).toBe(true);
  });

  it('shares one proof and a monotonic owner hint across linked worktrees', async () => {
    const other = join(dir, 'w2');
    expect(await hasOwnerHistory(root, home)).toBe(false);
    const file = record();
    vi.clearAllMocks();
    expect(await hasOwnerHistory(other, home)).toBe(false);
    expect(walked()).toBe(false);
    expect(vi.mocked(spawnSync).mock.calls.map(([, args]) => args?.[2])).toEqual(['rev-parse']);
    await rememberOwnerHistory(other, home);
    expect(await hasOwnerHistory(root, home)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('seen');
    rmSync(file);
    expect(await hasOwnerHistory(other, home)).toBe(true);
  });

  it('skips the history walk and stays under 100 ms on a warm single checkout', async () => {
    const only = join(dir, 'only');
    git(root, 'clone', '-q', root, only);
    expect(await hasOwnerHistory(only, home)).toBe(false);
    vi.clearAllMocks();
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      expect(await hasOwnerHistory(only, home)).toBe(false);
      times.push(performance.now() - start);
    }
    expect(walked()).toBe(false);
    expect(vi.mocked(spawnSync).mock.calls.every(([, args]) => args?.[2] === 'rev-parse')).toBe(
      true,
    );
    expect(times.sort((a, b) => a - b)[2]).toBeLessThan(100);
  });

  it('independently checks branch tips and linked HEADs before reusing a matching stamp', async () => {
    expect(await hasOwnerHistory(root, home)).toBe(false);
    vi.clearAllMocks();
    expect(await hasOwnerHistory(root, home)).toBe(false);
    const calls = vi
      .mocked(execFile)
      .mock.calls.map(([, args]) => (Array.isArray(args) ? args[2] : null));
    expect(calls).toContain('for-each-ref');
    expect(calls).toContain('worktree');
    expect(calls.filter((op) => op === 'cat-file')).toHaveLength(2);
  });

  it('rechecks the untracked stash parent even with a matching absence record', async () => {
    const path = '.cleo/owner-settings.json';
    mkdirSync(join(root, '.cleo'));
    writeFileSync(join(root, path), '{}');
    git(root, 'stash', 'push', '--include-untracked', '--quiet');
    expect(git(root, 'ls-tree', 'refs/stash', '--', path)).toBe('');
    expect(git(root, 'ls-tree', 'refs/stash^3', '--', path)).toContain(path);

    // Simulate an incorrect earlier proof in this disposable repository.
    // Only its final log result is stubbed. The entire repeat runs real Git.
    const native = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(execFile).mockImplementation(((
      file: string,
      args: string[],
      options: ExecFileOptions,
      done: GitDone,
    ) =>
      native.execFile(
        file,
        args.includes('--stdin') ? ['log', '--', 'unused'] : args,
        options,
        done,
      )) as typeof execFile);
    await hasOwnerHistory(root, home);
    vi.mocked(execFile).mockImplementation(native.execFile);
    expect(readFileSync(record(), 'utf8')).toMatch(/^[a-f0-9]{64}$/);
    vi.clearAllMocks();
    const found = await hasOwnerHistory(root, home);
    expect(found).toBe(true);
  });

  it('refuses a symlink, oversized state or directory in place of a record', async () => {
    expect(await hasOwnerHistory(root, home)).toBe(false);
    const file = record();
    const target = join(dir, 'target');
    writeFileSync(target, readFileSync(file));
    rmSync(file);
    symlinkSync(target, file);
    expect(await hasOwnerHistory(root, home)).toBe(true);
    rmSync(file);
    writeFileSync(file, '0'.repeat(4096));
    expect(await hasOwnerHistory(root, home)).toBe(true);
    rmSync(file);
    mkdirSync(file);
    expect(await hasOwnerHistory(root, home)).toBe(true);
  });

  it('finds a new ref after repacking and retains the hit after deletion and replacement', async () => {
    git(root, 'repack', '-adq');
    expect(await hasOwnerHistory(root, home)).toBe(false);
    const base = git(root, 'rev-parse', 'HEAD');
    git(root, 'switch', '-c', 'feature');
    const hit = writeEnrollment(root);
    git(root, 'rm', '.cleo/owner-settings.json');
    git(root, 'commit', '-qm', 'remove');
    git(root, 'replace', hit, base);
    expect(await hasOwnerHistory(root, home)).toBe(true);
    git(root, 'switch', 'main');
    git(root, 'branch', '-D', 'feature');
    git(root, 'reflog', 'expire', '--expire=now', '--all');
    expect(await hasOwnerHistory(root, home)).toBe(true);
  });

  it('does not reuse absence when a dangling commit becomes reachable with no new objects', async () => {
    const linked = join(dir, 'w3');
    const hit = writeEnrollment(linked);
    git(linked, 'switch', '--detach', git(root, 'rev-parse', 'HEAD'));
    git(root, 'reflog', 'expire', '--expire=now', '--all');
    expect(await hasOwnerHistory(root, home)).toBe(false);
    git(root, 'update-ref', 'refs/heads/restored', hit);
    expect(await hasOwnerHistory(root, home)).toBe(true);
  });

  it('does not issue an absence proof for shallow history or a promisor pack', async () => {
    const marker = join(root, '.git', 'objects', 'pack', 'fixture.promisor');
    writeFileSync(marker, '');
    expect(await hasOwnerHistory(root, home)).toBe(false);
    expect(readdirSync(dir)).not.toContain('home');
    rmSync(marker);
    writeFileSync(join(root, '.git', 'shallow'), git(root, 'rev-parse', 'HEAD') + '\n');
    expect(await hasOwnerHistory(root, home)).toBe(false);
    expect(readdirSync(dir)).not.toContain('home');
  });

  it('keeps checking with Git when proof storage is unavailable', async () => {
    writeFileSync(home, 'not a directory');
    expect(await hasOwnerHistory(root, home)).toBe(false);
    writeEnrollment(root);
    expect(await hasOwnerHistory(root, home)).toBe(true);
  });

  it('lets a local enrollment supersede an absence proof, even after deletion', async () => {
    expect(await hasOwnerHistory(root, home)).toBe(false);
    await rememberOwnerHistory(root, home);
    expect(await hasOwnerHistory(root, home)).toBe(true);
    expect(await hasOwnerHistory(root, join(dir, 'other-home'))).toBe(false);
  });

  it('falls back to the full walk on an oversized inventory and surfaces a failed walk', async () => {
    writeEnrollment(root);
    // Only a reflog still holds the enrollment, so the refs-only walk misses it.
    git(root, 'reset', '-q', '--hard', 'HEAD~1');
    await failGit((args) => args.includes('--batch-all-objects'), new Error('ENOBUFS'));
    expect(await hasOwnerHistory(root, home)).toBe(true);
    expect(asyncGit().some((args) => args.includes('--batch-all-objects'))).toBe(true);
    expect(walked()).toBe(true);
    await expect(hasOwnerHistory(join(dir, 'missing'), home)).rejects.toThrow();
  });

  it('answers unknown, never absent, and records nothing when the walk hits its bound (T15476)', async () => {
    const killed = Object.assign(new Error('timed out'), { killed: true });
    await failGit(
      (args) => args.includes('--batch-all-objects') || args.includes('--reflog'),
      killed,
    );
    expect(await hasOwnerHistory(root, home)).toBe('unknown');
    expect(readdirSync(dir)).not.toContain('home');
  });

  it('answers unknown without a reflog walk when the refs walk hits its bound (T15476)', async () => {
    const killed = Object.assign(new Error('timed out'), { killed: true });
    // The reflog walk stays real: it would finish in time and answer "none".
    await failGit(
      (args) =>
        args.includes('--batch-all-objects') ||
        (args.includes('--full-history') && !args.includes('--reflog')),
      killed,
    );
    expect(await hasOwnerHistory(root, home)).toBe('unknown');
    expect(walked()).toBe(false);
    expect(readdirSync(dir)).not.toContain('home');
  });

  it('finds an enrollment that a merge held only by a reflog had dropped (T15476)', async () => {
    const base = git(root, 'rev-parse', 'HEAD');
    const side = writeEnrollment(join(dir, 'w5'));
    // Expire the side commit's own entry, so only the merge's second parent leads to it.
    git(join(dir, 'w5'), 'reset', '-q', '--hard', base);
    git(root, 'reflog', 'expire', '--expire=now', '--all');
    const merge = git(root, 'commit-tree', base + '^{tree}', '-p', base, '-p', side, '-m', 'm');
    git(root, 'reset', '-q', '--hard', merge);
    git(root, 'reset', '-q', '--hard', base);
    await failGit((args) => args.includes('--batch-all-objects'), new Error('ENOBUFS'));
    expect(await hasOwnerHistory(root, home)).toBe(true);
  });

  it('keeps its proof when another agent adds objects meanwhile, and rechecks them next (T15476)', async () => {
    const native = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    let added = false;
    vi.mocked(execFile).mockImplementation(((
      file: string,
      args: string[],
      options: ExecFileOptions,
      done: GitDone,
    ) => {
      if (args.includes('--stdin') && !added) {
        added = true;
        writeEnrollment(join(dir, 'w4'));
      }
      return native.execFile(file, args, options, done);
    }) as typeof execFile);
    // The commit list was read before the enrollment; `--all` covers linked HEADs only
    // through refs, so either answer is allowed now, but absence must not persist.
    await hasOwnerHistory(root, home);
    expect(added).toBe(true);
    expect(await hasOwnerHistory(root, home)).toBe(true);
  });

  it('proveOwnerSettingsHistorySync proves absence and reflog-only presence via object inventory without --reflog (T15529)', () => {
    vi.clearAllMocks();
    expect(proveOwnerSettingsHistorySync(root)).toBe('none');
    const calls = vi
      .mocked(spawnSync)
      .mock.calls.map(([, args]) => (Array.isArray(args) ? args : []));
    expect(calls.some((args) => args.includes('--batch-all-objects'))).toBe(true);
    expect(calls.some((args) => args.includes('--reflog'))).toBe(false);

    // Enrollment only in a linked worktree reflog (branch detached) is still detected as present.
    const base = git(root, 'rev-parse', 'HEAD');
    const linked = join(dir, 'w2');
    writeEnrollment(linked);
    git(linked, 'switch', '--detach', base);
    vi.clearAllMocks();
    expect(proveOwnerSettingsHistorySync(root)).toBe('present');
    const presentCalls = vi
      .mocked(spawnSync)
      .mock.calls.map(([, args]) => (Array.isArray(args) ? args : []));
    expect(presentCalls.some((args) => args.includes('--batch-all-objects'))).toBe(true);
    expect(presentCalls.some((args) => args.includes('--reflog'))).toBe(false);
  });

  it('proveOwnerSettingsHistorySync reports unavailable on git timeout and never reads timeout as none (T15529)', async () => {
    const native = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const timeoutErr = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const mockTimeout = (match: (args: readonly string[]) => boolean) => {
      vi.mocked(spawnSync).mockImplementation(((
        file: string,
        args?: readonly string[],
        opts?: Parameters<typeof spawnSync>[2],
      ) => {
        if (file === 'git' && Array.isArray(args) && match(args)) {
          return {
            pid: 0,
            output: [null, '', ''],
            stdout: '',
            stderr: '',
            status: null,
            signal: 'SIGTERM',
            error: timeoutErr,
          };
        }
        return native.spawnSync(file, args as string[], opts);
      }) as typeof spawnSync);
    };

    // Timeout on initial work-tree check must never be misread as "not a git repo" ('none').
    mockTimeout((args) => args.includes('--is-inside-work-tree'));
    expect(proveOwnerSettingsHistorySync(root)).toBe('unavailable');

    // Timeout on object-inventory scan must return 'unavailable', never 'none'.
    mockTimeout((args) => args.includes('--batch-all-objects'));
    expect(proveOwnerSettingsHistorySync(root)).toBe('unavailable');

    // Timeout on bounded log --stdin walk must return 'unavailable', never 'none'.
    mockTimeout((args) => args.includes('--stdin'));
    expect(proveOwnerSettingsHistorySync(root)).toBe('unavailable');

    // Outside any git repository still returns 'none'.
    vi.mocked(spawnSync).mockRestore();
    const nonGit = mkdtempSync(join(tmpdir(), 'cleo-owner-history-nongit-'));
    try {
      expect(proveOwnerSettingsHistorySync(nonGit)).toBe('none');
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }
  });
});
