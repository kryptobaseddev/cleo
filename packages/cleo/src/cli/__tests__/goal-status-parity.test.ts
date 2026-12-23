/**
 * `cleo goal status --json` answers the same whether the installed CLEO Goal is
 * read in-process or spawned (T15534 AC2). Both sides are the built CLI on one
 * fixture store, and the spawned runtime reads CLEO through the built `cleo`, so
 * refused and partial reads carry the real CLI's own exit codes and replies.
 *
 * @task T15534
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '@cleocode/core/store/__tests__/test-db-helper';
import { resetDbState } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CLI = join(PKG, 'dist/cli/index.js');
const GOAL_CLI = join(
  dirname(createRequire(join(PKG, '../core/package.json')).resolve('@cleocode/goal/status')),
  'cli.js',
);

let fixture: TestDbEnv;
let root: string;

beforeEach(async () => {
  fixture = await createTestDb();
  root = realpathSync(fixture.tempDir);
  await seedTasks(fixture.accessor, [
    { id: 'T001', title: 'Epic', type: 'epic', status: 'active' },
    { id: 'T002', title: 'Child', type: 'task', parentId: 'T001', acceptance: ['a', 'b'] },
    { id: 'T003', title: 'Loose', type: 'task', status: 'pending', acceptance: ['c'] },
    { id: 'T004', title: 'Childless', type: 'epic', status: 'pending' },
    { id: 'T005', title: 'Loose too', type: 'task', status: 'pending', acceptance: ['d'] },
  ]);
  resetDbState();
});

afterEach(async () => {
  await fixture.cleanup();
});

/** Environment with only fixture-owned stores and the given bins ahead of node's and git's. */
function environment(name: string, bins: Record<string, string>): NodeJS.ProcessEnv {
  const bin = join(root, name);
  mkdirSync(bin, { recursive: true });
  for (const [file, body] of Object.entries(bins)) {
    writeFileSync(join(bin, file), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  return {
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    HOME: join(root, 'home'),
    CLEO_HOME: join(root, '.cleo-home'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'),
    CLEO_HOOK_PROVIDER: 'claude-code',
    NO_COLOR: '1',
  };
}

/** Start a live goal whose contract names these CLEO records. */
function liveGoal(cleo: string): void {
  const dir = join(root, '.opencode', 'goals', 'ship-a');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, 'home'));
  writeFileSync(
    join(dir, 'goal.yaml'),
    [
      'schema: goal/v1',
      'id: ship-a',
      'title: Ship A',
      'intent: {verbatim: Ship A}',
      'outcome: done.txt exists',
      'non_goals: [anything else]',
      `cleo: ${cleo}`,
      'criteria:',
      '  - {id: C1, statement: s, essential: true, check: {kind: command, run: "test -f done.txt"}}',
      '',
    ].join('\n'),
  );
  const run = (file: string, args: string[]) =>
    execFileSync(file, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: environment('setup', {}),
    });
  writeFileSync(join(root, '.gitignore'), '*\n');
  run('git', ['init', '-q']);
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
  run('git', [...who, 'commit', '--allow-empty', '-qm', 'x']);
  run(process.execPath, [GOAL_CLI, 'start', 'ship-a', '--session', 's1', '--json']);
}

/** `data` of the built `cleo goal status --json`, without the per-run ids and times it may quote. */
function status(env: NodeJS.ProcessEnv): string {
  const run = spawnSync(process.execPath, [CLI, 'goal', 'status', '--json'], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(run.status, `${run.stderr}\n${run.stdout}`).toBe(0);
  return JSON.stringify(JSON.parse(run.stdout).data, null, 1)
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/(timestamp\\":\\")[^"\\]+/g, '$1<time>');
}

/** The same status read in-process and through the spawned runtime. */
function both(cleo: string): { inProcess: string; spawned: string } {
  liveGoal(cleo);
  // A wrapper script is not the package's own bin, so CLEO spawns it.
  const spawned = environment('spawned', {
    'cleo-goal': `exec "${process.execPath}" "${GOAL_CLI}" "$@"`,
    cleo: `echo "$*" >> "${root}/spawned.log"; exec "${process.execPath}" "${CLI}" "$@"`,
  });
  const inProcess = environment('in-process', { cleo: `touch "${root}/leaked"; exit 9` });
  symlinkSync(GOAL_CLI, join(root, 'in-process', 'cleo-goal'));
  const answer = { inProcess: status(inProcess), spawned: status(spawned) };
  expect(existsSync(join(root, 'leaked')), 'in-process status spawned cleo').toBe(false);
  expect(existsSync(join(root, 'spawned.log')), 'spawned status ran no cleo').toBe(true);
  return answer;
}

it('has the built CLI in CI, so the parity below is never skipped there', () => {
  if (process.env['CI']) expect(existsSync(CLI)).toBe(true);
});

describe.skipIf(!existsSync(CLI))('goal status parity through the built CLI', () => {
  it.each([
    ['every read answered', '{epics: [T001], tasks: [T002, T003, T005]}', []],
    [
      'one task of a batch missing: the whole batch is unread',
      '{tasks: [T003, T999]}',
      [/^cleo show T003 T999 --full → exit 1: \{"success":true,"data":\{"tasks":\[\{"id":"T003"/],
    ],
    [
      'every task of a batch missing',
      '{tasks: [T998, T999]}',
      [/^cleo show T998 T999 --full → exit 1: .*"notFound":\[\{"taskId":"T998"/],
    ],
    [
      'a single missing task',
      '{tasks: [T999]}',
      [/^cleo show T999 --full → exit 4: Task not found: T999$/],
    ],
    [
      'an epic with no children',
      '{epics: [T004], tasks: [T003]}',
      [/^cleo list --parent T004 --full --limit 0 → exit 100: .*"tasks":\[\]/],
    ],
    [
      'a missing epic',
      '{epics: [T999]}',
      [/^cleo show T999 → exit 4: /, /^cleo list --parent T999 --full --limit 0 → exit 100: /],
    ],
    [
      'a saga id that is not a saga',
      '{saga: T001}',
      [/^cleo saga members T001 → exit 4: /, /^cleo saga rollup T001 → exit 4: /],
    ],
  ])('%s', { timeout: 120_000 }, (_name, cleo, unread) => {
    const { inProcess, spawned } = both(cleo);
    expect(inProcess).toBe(spawned);
    expect(JSON.parse(inProcess).live.cleo.unread).toEqual(
      unread.map((line) => expect.stringMatching(line)),
    );
  });
});
