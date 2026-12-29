/**
 * T15084: `cleo worktree list --bindings` runs on the CLI entry's fast path,
 * before startup maintenance, and writes one LAFS envelope.
 *
 * Spawns the BUILT CLI (`dist/cli/index.js`); skipped when it is not built.
 *
 * @task T15084
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI_DIST = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'dist',
  'cli',
  'index.js',
);
const CLI_DIST_AVAILABLE = existsSync(CLI_DIST);

let base = '';
let repo = '';
let linked = '';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function cli(...args: string[]): { status: number | null; envelope: Record<string, unknown> } {
  const env = {
    ...process.env,
    HOME: base,
    CLEO_HOME: join(base, 'cleo-home'),
    XDG_DATA_HOME: join(base, 'data'),
  };
  delete env['CLEO_ROOT'];
  delete env['CLEO_PROJECT_ROOT'];
  delete env['CLEO_DIR'];
  const result = spawnSync(process.execPath, [CLI_DIST, ...args], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  const line = result.stdout.trim().split('\n').at(-1) ?? '';
  return { status: result.status, envelope: JSON.parse(line) as Record<string, unknown> };
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-bindings-')));
  repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'init');
  mkdirSync(join(repo, '.cleo'));
  linked = join(base, 'linked');
  git(repo, 'worktree', 'add', '-q', '-b', 'task/T7-x', linked);
});

afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

describe('cleo worktree list --bindings (T15084)', () => {
  it.skipIf(!CLI_DIST_AVAILABLE)('writes the bindings envelope and opens no store', () => {
    const { status, envelope } = cli('worktree', 'list', '--bindings', '--json');
    expect(status).toBe(0);
    expect(envelope['success']).toBe(true);
    expect((envelope['meta'] as Record<string, unknown>)['operation']).toBe('worktree.list');
    const data = envelope['data'] as { worktrees: Array<Record<string, unknown>> };
    expect(data.worktrees).toContainEqual({ path: linked, branch: 'task/T7-x', taskId: 'T7' });
    for (const row of data.worktrees)
      expect(Object.keys(row).sort()).toEqual(['branch', 'path', 'taskId']);
    // Startup maintenance would have created the project store.
    expect(readdirSync(join(repo, '.cleo'))).toEqual([]);
  });

  it.skipIf(!CLI_DIST_AVAILABLE)('--unexplained refuses a classification flag (T16296)', () => {
    const { status, envelope } = cli('worktree', 'list', '--unexplained', '--days=3', '--json');
    expect(status).toBe(6);
    expect((envelope['error'] as Record<string, unknown>)['message']).toContain('--unexplained');
    expect(readdirSync(join(repo, '.cleo'))).toEqual([]);
  });

  it.skipIf(!CLI_DIST_AVAILABLE)('refuses --status and --days alongside --bindings', () => {
    for (const extra of [['--status', 'keep'], ['--days=3']]) {
      const { status, envelope } = cli('worktree', 'list', '--bindings', ...extra, '--json');
      expect(status).toBe(6);
      expect(envelope['success']).toBe(false);
      expect((envelope['error'] as Record<string, unknown>)['message']).toContain(
        extra[0]?.split('=')[0],
      );
    }
  });
});

it.skipIf(!CLI_DIST_AVAILABLE).each(['doctor worktrees', 'worktrees'])(
  '%s lists task changes without startup writes (T15781)',
  (command) => {
    writeFileSync(join(linked, 'a.txt'), 'dirty\n');
    const { status, envelope } = cli(...command.split(' '), '--json');
    expect(status).toBe(0);
    expect(envelope).toMatchObject({
      success: true,
      meta: { operation: 'doctor.worktrees.run' },
      data: {
        summary: { total: 2, dirty: 1 },
        worktrees: expect.arrayContaining([
          expect.objectContaining({ taskId: 'T7', path: linked, dirtyTracked: ['a.txt'] }),
        ]),
      },
    });
    expect(readdirSync(join(repo, '.cleo'))).toEqual([]);
    const home = join(base, 'cleo-home');
    expect(existsSync(home) ? readdirSync(home) : []).toEqual([]);
  },
);
