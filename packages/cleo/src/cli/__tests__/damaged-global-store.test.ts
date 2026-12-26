/**
 * A damaged global store stops ordinary commands, and the command in `fix` recovers it (T15933).
 *
 * Before the fix `cleo maintain` and others replaced the store and exited 0, leaving only the
 * current project registered. Spawns the compiled CLI against a temp project and temp homes.
 *
 * @task T15933
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CLI_DIST = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'dist',
  'cli',
  'index.js',
);

interface Envelope {
  success: boolean;
  error?: { codeName?: string; fix?: string };
  meta?: { warnings?: { code: string }[] };
}

let sandbox: string;
let store: string;

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-T15933-')));
  store = join(sandbox, 'cleo-home', 'cleo.db');
  mkdirSync(join(sandbox, 'bin'));
  writeFileSync(join(sandbox, 'bin', 'launchctl'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(sandbox, 'bin', 'launchctl'), 0o755);
});
afterEach(() => rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 }));

function cli(command: string, project = 'one'): { status: number | null; envelope: Envelope } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(sandbox, 'home'),
    CLEO_HOME: dirname(store),
    PATH: `${join(sandbox, 'bin')}${delimiter}${process.env['PATH']}`,
    CLEO_DISABLE_AUTO_SYNC: '1',
    CLEO_STEWARD_UNIT_DISABLE: '1',
    CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    CLEO_OUTPUT_FORMAT: 'json',
  };
  for (const pinned of ['CLEO_ROOT', 'CLEO_DIR', 'CLEO_PROJECT_ROOT', 'CLEO_SESSION_ID'])
    delete env[pinned];
  const run = spawnSync('node', [CLI_DIST, ...command.split(' ')], {
    cwd: join(sandbox, project),
    env,
    encoding: 'utf-8',
    timeout: 90_000,
  });
  const line = run.stdout.split('\n').find((l) => l.startsWith('{"success"')) ?? '{}';
  return { status: run.status, envelope: JSON.parse(line) as Envelope };
}

function registered(): number {
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    return Number(db.prepare('SELECT count(*) AS n FROM nexus_project_registry').get()?.n);
  } finally {
    db.close();
  }
}

describe.skipIf(!existsSync(CLI_DIST))('a damaged global store', () => {
  it('stops every ordinary command until the command in `fix` restores the registry', () => {
    for (const project of ['one', 'two']) {
      mkdirSync(join(sandbox, project), { recursive: true });
      spawnSync('git', ['init', '-q'], { cwd: join(sandbox, project) });
      expect(cli('init', project).status).toBe(0);
    }
    expect(registered()).toBe(2);
    const backups = join(dirname(store), 'backups', 'sqlite');
    mkdirSync(backups, { recursive: true });
    const db = new DatabaseSync(store);
    db.exec(`VACUUM INTO '${join(backups, 'cleo.db.snapshot-20261001-120000')}'`);
    db.close();
    for (const suffix of ['-wal', '-shm']) rmSync(store + suffix, { force: true });
    writeFileSync(store, Buffer.alloc(statSync(store).size, 0xa5));

    let fix = '';
    for (const command of [
      'maintain',
      'doctor',
      'briefing',
      'resume',
      'show T1',
      'session start',
    ]) {
      const { status, envelope } = cli(command);
      expect(status, command).not.toBe(0);
      expect(envelope, command).toMatchObject({
        success: false,
        error: { codeName: 'E_DB_CORRUPT' },
      });
      fix = envelope.error?.fix ?? '';
    }
    expect(readdirSync(join(dirname(store), 'quarantine'))).toHaveLength(1);

    expect(fix).toBe('cleo doctor repair-store');
    expect(cli(fix.replace('cleo ', '')).status).toBe(0);
    expect(registered()).toBe(2);
    // Outside any project the same command also works, and a second run changes nothing.
    mkdirSync(join(sandbox, 'elsewhere'));
    expect(cli(fix.replace('cleo ', ''), 'elsewhere').status).toBe(0);
    for (const command of ['briefing', 'resume', 'doctor', 'maintain']) {
      const { envelope } = cli(command);
      expect(envelope.success, command).toBe(true);
      expect(envelope.meta?.warnings, command).toContainEqual(
        expect.objectContaining({ code: 'W_DB_POSSIBLE_LOSS' }),
      );
    }
    expect(cli(`${fix.replace('cleo ', '')} --acknowledge-loss`).status).toBe(0);
    expect(cli('briefing').envelope.meta?.warnings ?? []).not.toContainEqual(
      expect.objectContaining({ code: 'W_DB_POSSIBLE_LOSS' }),
    );
  }, 180_000);
});
