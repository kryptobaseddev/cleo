/**
 * `cleo goal status` through `bin/cleo.js` answers without the CLI bootstrap
 * (T15623): the same bytes as the full CLI, and no store opened.
 *
 * The parity half runs the BUILT CLI; it is skipped when that is not built.
 *
 * @task T15623
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { plainStatusArgs } from '../goal-status-entry.js';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN = join(PKG, 'bin/cleo.js');
const FULL = join(PKG, 'dist/cli/index.js');
const FAST = join(PKG, 'dist/cli/goal-status-entry.js');
const GOAL_CLI = join(
  dirname(createRequire(join(PKG, '../core/package.json')).resolve('@cleocode/goal/status')),
  'cli.js',
);

describe('plainStatusArgs', () => {
  it('takes --json and one --task value; anything else needs the full CLI', () => {
    expect(plainStatusArgs([])).toEqual({});
    expect(plainStatusArgs(['--json'])).toEqual({});
    expect(plainStatusArgs(['--task', 'T1', '--json'])).toEqual({ task: 'T1' });
    expect(plainStatusArgs(['--task=T1'])).toEqual({ task: 'T1' });
    for (const args of [
      ['--human'],
      ['--help'],
      ['--field', '/data'],
      ['--task'],
      ['--task='],
      ['--task', '--json'],
      ['--task', 'T1', '--task', 'T2'],
      ['extra'],
    ]) {
      expect(plainStatusArgs(args), args.join(' ')).toBeNull();
    }
  });
});

it('has the built CLI in CI, so the parity below is never skipped there', () => {
  if (process.env['CI']) expect(existsSync(FAST)).toBe(true);
});

describe.skipIf(!existsSync(FAST))('goal status through the installed binary', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-goal-fast-')));
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'home'));
    symlinkSync(GOAL_CLI, join(root, 'bin', 'cleo-goal'));
    mkdirSync(join(root, 'project', '.cleo'), { recursive: true });
    writeFileSync(
      join(root, 'project', '.cleo', 'project.json'),
      '{"schemaVersion":1,"id":"goal-fast-path","name":"fixture"}',
    );
    run('git', ['init', '-q']);
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
    run('git', [...who, 'commit', '--allow-empty', '-qm', 'x']);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(file: string, args: readonly string[]) {
    const child = spawnSync(file, [...args], {
      cwd: join(root, 'project'),
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: [join(root, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
        HOME: join(root, 'home'),
        CLEO_HOME: join(root, 'home', '.cleo'),
        XDG_DATA_HOME: join(root, 'data'),
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_CACHE_HOME: join(root, 'cache'),
        CLEO_ORIGIN_SESSION_ID: 'origin',
        CLEO_EXECUTION_SESSION_ID: 'execution',
        CI: '1',
        NO_COLOR: '1',
      },
    });
    expect(child.status, `${args.join(' ')}\n${child.stderr}\n${child.stdout}`).toBe(0);
    return child.stdout;
  }

  /** Draft a goal; `live` starts it in its own session. */
  function goal(slug: string, live: boolean, task: string): void {
    const dir = join(root, 'project', '.opencode', 'goals', slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'goal.yaml'),
      [
        'schema: goal/v1',
        `id: ${slug}`,
        `title: ${slug}`,
        `intent: {verbatim: ${slug}}`,
        `outcome: ${slug}.txt exists`,
        'non_goals: [anything else]',
        'criteria:',
        `  - {id: C1, statement: ${slug} written, essential: true, check: {kind: command, run: "test -f ${slug}.txt"}, proves: ["${task}#AC1"]}`,
        '',
      ].join('\n'),
    );
    if (live) run(process.execPath, [GOAL_CLI, 'start', slug, '--session', slug, '--json']);
  }

  /** The bytes printed, minus the two values that differ on every run. */
  const printed = (entry: string, args: readonly string[]) =>
    run(process.execPath, [entry, 'goal', 'status', ...args]).replace(
      /"(requestId|timestamp)":"[^"]+"/g,
      '"$1":"*"',
    );

  const databases = () =>
    readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.db'));

  it.each([
    ['no goals', [], 0],
    ['one active goal', ['ship-a'], 1],
    ['several goals', ['ship-a', 'paint-harbour', 'later'], 3],
  ])('prints the full CLI’s bytes and opens no store: %s', (_name, slugs, count) => {
    // Two running goals on one task are refused, and an older runtime gives only the newest run in
    // full (T16691): that one alone serves T3.
    const newest = slugs.findLast((slug) => slug !== 'later');
    for (const slug of slugs) goal(slug, slug !== 'later', slug === newest ? 'T3' : 'T4');
    for (const args of [[], ['--json'], ['--task', 'T3'], ['--task', 'T9']]) {
      const fast = printed(BIN, args);
      // Before the full CLI runs: it records the project in the global store.
      if (args.length === 0) {
        expect(databases()).toEqual([]);
        const { data } = JSON.parse(fast);
        expect(data.runtime).toBe('installed');
        expect(data.goals).toHaveLength(count);
        expect(data.live.status).toBe(count === 0 ? 'none' : 'running');
      }
      expect(fast, args.join(' ')).toBe(printed(FULL, args));
    }
    // The check above can fail: the full CLI does open one.
    expect(databases()).not.toEqual([]);
  });
});
