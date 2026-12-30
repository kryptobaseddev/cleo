/**
 * Goals in a real linked git worktree, through the built CLI, the Stop hook and the
 * published goal runtime (T16656). Nothing here names a path to CLEO: every command is
 * started in the folder a person or an agent stands in.
 *
 * @task T16656
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { goalCopyLock } from '@cleocode/core/goal/copy-stamp.js';
import { acquireLock } from '@cleocode/core/store/lock.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('../../../bin/cleo.js', import.meta.url));
const BUILT = existsSync(fileURLToPath(new URL('../../../dist/cli/index.js', import.meta.url)));
const RUNTIME = join(
  dirname(
    createRequire(new URL('../../../../core/package.json', import.meta.url)).resolve(
      '@cleocode/goal/status',
    ),
  ),
  'cli.js',
);
const HOLDER = 'aaaaaaaa-1111-4111-8111-111111111111';
const NEXT = 'bbbbbbbb-2222-4222-8222-222222222222';

let dir: string;
let main: string;

/** Run something in `cwd`, with every path of CLEO inside the temp folder. */
function run(cwd: string, session: string | null, command: string, args: string[], input = '') {
  return spawnSync(command, args, {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: `${join(dir, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: join(dir, 'home'),
      CLEO_HOME: join(dir, 'cleo-home'),
      XDG_DATA_HOME: join(dir, 'data'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      CLEO_STEWARD_UNIT_DISABLE: '1',
      CLEO_AGENTMBX_DISABLE: '1',
      ...(session && { CLAUDE_CODE_SESSION_ID: session }),
    },
  });
}

/** The answer of a cleo command. */
function cleo(cwd: string, session: string | null, ...args: string[]) {
  const { stdout, stderr } = run(cwd, session, 'cleo', args);
  const line = stdout.trim().split('\n').at(-1) ?? '';
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`cleo ${args.join(' ')}: ${stdout}${stderr}`);
  }
}

const git = (...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd: main, stdio: 'pipe' },
  );

const goalIn = (checkout: string) => join(checkout, '.cleo', 'goals', 'ship-a');
const runOf = (checkout: string) =>
  JSON.parse(readFileSync(join(goalIn(checkout), 'run.json'), 'utf8'));

/** The end of a turn, as the harness reports it in the folder it works in. */
const stop = (checkout: string) =>
  run(
    checkout,
    HOLDER,
    'cleo',
    ['hook', 'stop', '--provider', 'claude-code'],
    JSON.stringify({
      session_id: HOLDER,
      transcript_path: '',
      cwd: checkout,
      stop_hook_active: false,
    }),
  );

/** Wait until the detached copy has stored the files as they are now. */
async function stored(checkout: string): Promise<void> {
  const file = join(goalIn(checkout), 'run.json');
  const stamps = join(checkout, '.cleo', 'cache', 'goal-copy.json');
  for (let i = 0; i < 100; i++) {
    const { size, mtimeMs } = statSync(file);
    if (existsSync(stamps) && readFileSync(stamps, 'utf8').includes(`${size}:${mtimeMs}|`)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`the goal in ${checkout} was not stored`);
}

describe.skipIf(!BUILT || process.platform === 'win32')('a goal in a git worktree (T16656)', () => {
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t16656-')));
    main = join(dir, 'project');
    for (const path of ['project', 'home', 'bin']) mkdirSync(join(dir, path));
    for (const [name, script] of [
      ['cleo', CLI],
      ['cleo-goal', RUNTIME],
    ] as const) {
      const file = join(dir, 'bin', name);
      writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      chmodSync(file, 0o755);
    }
    git('init', '-q', '-b', 'main');
    expect(cleo(main, null, 'init').success).toBe(true);
    git('add', '-f', '.cleo/project.json', '.cleo/project-id');
    git('commit', '-qm', 'project');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  /** A real worktree with a goal that the published runtime started in it. */
  function worktreeWithGoal(where: string): string {
    const tree = join(dir, where);
    mkdirSync(dirname(tree), { recursive: true });
    git('worktree', 'add', '-q', '-b', 'other', tree);
    mkdirSync(goalIn(tree), { recursive: true });
    writeFileSync(
      join(goalIn(tree), 'goal.yaml'),
      [
        'schema: goal/v1',
        'id: ship-a',
        'title: Ship A',
        'intent: {verbatim: Ship A}',
        'outcome: done.txt exists',
        'non_goals: [anything else]',
        'criteria:',
        '  - {id: C1, statement: done.txt exists, check: {kind: file, path: done.txt}}',
        'verification: {mode: host}',
        '',
      ].join('\n'),
    );
    const args = ['start', 'ship-a', '--session', HOLDER, '--json'];
    const started = run(tree, HOLDER, 'cleo-goal', args);
    expect(started.stdout, started.stderr).toContain('"ok":true');
    return tree;
  }

  it('is ended in the worktree once the runtime has paused it', () => {
    const tree = worktreeWithGoal('elsewhere/tree');
    expect(cleo(tree, NEXT, 'goal', 'end', 'ship-a').error.code).toBe('E_GOAL_DRIVEN');
    // Turns that change nothing: the runtime pauses the goal by itself.
    for (let i = 0; i < 12 && runOf(tree).status !== 'paused'; i++) stop(tree);
    expect(runOf(tree).status).toBe('paused');
    expect(cleo(tree, NEXT, 'goal', 'end', 'ship-a').data).toMatchObject({ goal: 'ship-a' });
    for (const from of [main, tree])
      expect(cleo(from, null, 'goal', 'status', '--open').data.goals).toEqual([]);
  }, 180_000);

  it.each([
    'elsewhere/tree',
    'cleo-home/worktrees/p/T1',
  ])('is stored at each turn end, found from everywhere and got back when %s is removed', async (where) => {
    const tree = worktreeWithGoal(where);

    // The copy waits while another checkout is copied.
    const release = await acquireLock(goalCopyLock(main));
    expect(stop(tree).stdout).toContain('"decision":"block"');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await release();
    await stored(tree);
    const { revision, turn } = runOf(tree);
    expect(turn).toBe(1);

    const row = { goal: 'ship-a', folder: goalIn(tree), revision };
    for (const from of [main, tree])
      expect(cleo(from, null, 'goal', 'status', '--open').data.goals).toMatchObject([row]);
    for (const from of [main, tree])
      expect(cleo(from, null, 'resume', '--no-prs').data.summary.goal.line).toContain(
        '| ship-a | 0/1 |',
      );
    for (const from of [main, tree])
      expect(cleo(from, null, 'goal', 'store', 'ship-a').data.goals).toMatchObject([
        { slug: 'ship-a' },
      ]);
    // Bare status is about one checkout; from another one it never passes for "no goal".
    const inside = cleo(tree, null, 'goal', 'status').data;
    expect(inside).toMatchObject({ live: { goal: 'ship-a' }, goals: [{ slug: 'ship-a' }] });
    expect(inside.elsewhere).toBeUndefined();
    const outside = cleo(main, null, 'goal', 'status').data;
    expect(outside.live?.goal ?? null).toBeNull();
    expect(outside).toMatchObject({
      goals: [],
      elsewhere: { folders: [tree], read: 'cleo goal status --open' },
    });
    expect(cleo(main, NEXT, 'goal', 'resume', 'ship-a').error).toMatchObject({
      code: 'E_TAKEOVER_ELSEWHERE',
      fix: expect.stringContaining(`cd ${tree} && cleo goal resume ship-a`),
    });
    // Inside the worktree the goal is taken over where it is.
    expect(cleo(tree, NEXT, 'goal', 'resume', 'ship-a', '--from', HOLDER).data).toMatchObject({
      dir: goalIn(tree),
      restored: false,
    });
    await stored(tree);
    const last = runOf(tree);
    expect(last.bound.sessionID).toBe(NEXT);

    git('worktree', 'remove', '--force', tree);
    expect(existsSync(tree)).toBe(false);
    expect(cleo(main, null, 'goal', 'status', '--open').data.goals).toMatchObject([
      { goal: 'ship-a', status: 'files-missing', revision: last.revision },
    ]);
    expect(cleo(main, HOLDER, 'goal', 'resume', 'ship-a', '--from', NEXT).data).toMatchObject({
      dir: goalIn(main),
      restored: true,
    });
    expect(runOf(main)).toMatchObject({ runId: last.runId, turn: last.turn });
  }, 180_000);
});
