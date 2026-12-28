/**
 * A project command never falls back to the tasks that belong to no project
 * (T16053): outside a project each task verb is refused, and with a pinned root
 * that is no project it never reaches the account tasks.
 *
 * Runs the BUILT CLI in an empty directory with a scratch home. Skipped when
 * the CLI has not been built.
 *
 * @task T16053
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = resolve(import.meta.dirname, '../../../dist/cli/index.js');
let dir: string;
let ref: string;

/** Run the CLI in the empty directory, with no CLEO or session binding but `extra`. */
function cleo(args: string[], extra: Record<string, string> = {}) {
  const inherited = Object.entries(process.env).filter(
    ([k]) => !/^(CLEO_|VITEST|CLAUDE|TMUX)/.test(k),
  );
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: join(dir, 'empty'),
    env: {
      ...Object.fromEntries(inherited),
      HOME: join(dir, 'home'),
      CLEO_HOME: join(dir, 'home', '.cleo'),
      XDG_DATA_HOME: join(dir, 'home', 'data'),
      XDG_CONFIG_HOME: join(dir, 'home', 'config'),
      CLEO_STEWARD_UNIT_DISABLE: '1',
      CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
      ...extra,
    },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  return { status: r.status, json: JSON.parse(r.stdout.trim().split('\n')[0] ?? '') };
}
const accountTasks = () => cleo(['account-task', 'list', '--all']).json.data;

describe.skipIf(!existsSync(CLI))('project task verbs without a project (T16053)', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cleo-account-scope-'));
    mkdirSync(join(dir, 'home'));
    mkdirSync(join(dir, 'empty'));
    ref = cleo(['account-task', 'add', 'Renew the domain']).json.data.task.ref;
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ['list', []],
    ['show', ['REF']],
    ['add', ['Another task', '--acceptance', 'one']],
    ['update', ['REF', '--title', 'changed']],
    ['complete', ['REF']],
    ['cancel', ['REF', '--reason', 'no']],
  ])(
    'cleo %s never reaches the account tasks',
    (verb, args) => {
      const before = accountTasks();
      expect(before.total).toBe(1);
      const call = [verb, ...args.map((a) => (a === 'REF' ? ref : a))];
      const r = cleo(call);
      expect(r.json.error?.message, JSON.stringify(r.json)).toContain('Not inside a CLEO project');
      expect(r.status).not.toBe(0);
      expect(readdirSync(join(dir, 'empty'))).toEqual([]);

      // CLEO_ROOT is an override that opens whatever it names, so `add` may write there.
      const pinned = cleo(call, { CLEO_ROOT: join(dir, 'no-such-project') });
      expect(JSON.stringify(pinned.json)).not.toContain('Renew the domain');
      expect(accountTasks()).toEqual(before);
    },
    120_000,
  );
});
