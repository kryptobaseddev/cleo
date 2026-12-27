/**
 * A damaged store stops ordinary commands, and the printed command recovers it (T15933).
 *
 * Before the fix `cleo maintain` and others replaced the store and exited 0, leaving only the
 * current project registered. Spawns the compiled CLI against a temp project and temp homes.
 *
 * @task T15933
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
  meta?: { warnings?: { code: string; message: string }[] };
}

let sandbox: string;
let store: string;

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-T15933-')));
  store = join(sandbox, 'cleo-home', 'cleo.db');
  mkdirSync(join(sandbox, 'bin'));
  writeFileSync(join(sandbox, 'bin', 'launchctl'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(sandbox, 'bin', 'launchctl'), 0o755);
  // Commands start background `cleo` children from PATH: never the installed release.
  writeFileSync(join(sandbox, 'bin', 'cleo'), `#!/bin/sh\nexec node '${CLI_DIST}' "$@"\n`);
  chmodSync(join(sandbox, 'bin', 'cleo'), 0o755);
});
afterEach(() => rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 }));

interface Run {
  status: number | null;
  envelope: Envelope;
  stderr: string;
}

function cli(command: string, project = 'one'): Run {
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
  return { status: run.status, envelope: JSON.parse(line) as Envelope, stderr: run.stderr };
}

/** Run a printed command exactly as printed. */
function printed(command: string | undefined, project?: string): Run {
  expect(command).toMatch(/^cleo /);
  return cli((command ?? '').slice('cleo '.length), project);
}

const projectStore = (project = 'one'): string => join(sandbox, project, '.cleo', 'cleo.db');

/** Take a backup, then overwrite every byte of the store. */
function destroy(file: string): void {
  const backups = join(dirname(file), 'backups', 'sqlite');
  mkdirSync(backups, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`VACUUM INTO '${join(backups, 'cleo.db.snapshot-20261001-120000')}'`);
  db.close();
  for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, { force: true });
  writeFileSync(file, Buffer.alloc(statSync(file).size, 0xa5));
}

function healthy(file: string): boolean {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok';
  } finally {
    db.close();
  }
}

function initProjects(): void {
  for (const project of ['one', 'two']) {
    mkdirSync(join(sandbox, project), { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: join(sandbox, project) });
    expect(cli('init', project).status).toBe(0);
  }
  mkdirSync(join(sandbox, 'elsewhere'));
}

function registered(): number {
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    return Number(db.prepare('SELECT count(*) AS n FROM nexus_project_registry').get()?.n);
  } finally {
    db.close();
  }
}

describe.skipIf(!existsSync(CLI_DIST))('a damaged store', () => {
  it('stops every ordinary command until the printed command restores the registry', () => {
    initProjects();
    expect(registered()).toBe(2);
    destroy(store);

    let fix: string | undefined;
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
        error: { codeName: 'E_DB_CORRUPT', fix: 'cleo doctor repair-store' },
      });
      fix = envelope.error?.fix;
    }
    expect(cli('briefing --human').stderr).toContain(`Fix: ${fix}\n`);
    expect(readdirSync(join(dirname(store), 'quarantine'))).toHaveLength(1);

    expect(printed(fix).status).toBe(0);
    expect(registered()).toBe(2);
    expect(printed(fix).status).toBe(0); // a second run changes nothing
    let warning: string | undefined;
    for (const command of ['briefing', 'resume', 'doctor', 'maintain']) {
      const { envelope } = cli(command);
      expect(envelope.success, command).toBe(true);
      warning = envelope.meta?.warnings?.find((w) => w.code === 'W_DB_POSSIBLE_LOSS')?.message;
      expect(warning, command).toContain('Once checked: ');
    }
    expect(printed(warning?.split('Once checked: ')[1]).status).toBe(0);
    expect(cli('briefing').envelope.meta?.warnings ?? []).not.toContainEqual(
      expect.objectContaining({ code: 'W_DB_POSSIBLE_LOSS' }),
    );
  }, 180_000);

  it('names the process that holds the damaged store and what to close, on every command', async () => {
    initProjects();
    const script = join(sandbox, 'cleo.js');
    writeFileSync(
      script,
      "const d=new (require('node:sqlite').DatabaseSync)(process.argv[2]);d.prepare('SELECT count(*) FROM nexus_project_registry').get();process.stdout.write('go');setInterval(()=>{},1e6)",
    );
    const holder = spawn('node', [script, store], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise<void>((done) => holder.once('close', () => done()));
    await new Promise<void>((ready) => holder.stdout.once('data', () => ready()));
    try {
      writeFileSync(store, Buffer.alloc(statSync(store).size, 0xa5));
      const before = readFileSync(store);
      const fix = expect.stringMatching(
        new RegExp(`^Close pid ${holder.pid} .*Then run: cleo doctor repair-store$`, 's'),
      );
      for (const [command, exit] of [
        ['maintain', 3],
        ['doctor', 3],
        ['doctor --all-projects', 75],
        ['session start', 3],
        ['nexus projects list', 3],
      ] as const) {
        const { status, envelope } = cli(command);
        expect(status, command).toBe(exit);
        expect(envelope, command).toMatchObject({
          success: false,
          error: { codeName: 'E_DB_CORRUPT', fix },
        });
      }
      // Recovery information stays readable, but never without the warning.
      for (const command of ['briefing', 'resume']) {
        const { envelope } = cli(command);
        expect(envelope.success, command).toBe(true);
        const warnings = envelope.meta?.warnings?.filter((w) => w.code === 'W_DB_DAMAGED');
        expect(warnings, command).toHaveLength(1);
        expect(warnings?.[0]?.message, command).toContain(`pid ${holder.pid} `);
        expect(warnings?.[0]?.message, command).toContain('Then run: cleo doctor repair-store');
      }
      expect(readFileSync(store).equals(before)).toBe(true);
    } finally {
      holder.kill('SIGKILL');
      await exited;
    }
  }, 180_000);

  it.each([
    ...['upgrade --dry-run', 'doctor --all-projects'].flatMap((command) =>
      (['global', 'project'] as const).flatMap((scope) =>
        [true, false].map((held) => ({ command, scope, held, from: 'one' })),
      ),
    ),
    // Outside a project CLEO looks the directory up in the global store before it opens it.
    ...['upgrade --dry-run', 'doctor --all-projects', 'maintain', 'init', 'briefing'].map(
      (command) => ({ command, scope: 'global' as const, held: true, from: 'elsewhere' }),
    ),
  ])('$command in $from keeps the committed rows of an emptied $scope store (held: $held)', async ({
    command,
    scope,
    held,
    from,
  }) => {
    initProjects();
    const file = scope === 'global' ? store : projectStore();
    const script = join(sandbox, 'cleo.js');
    writeFileSync(
      script,
      "const d=new (require('node:sqlite').DatabaseSync)(process.argv[2]);d.exec('PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE only_in_wal(v);INSERT INTO only_in_wal VALUES(42)');process.stdout.write('go');setInterval(()=>{},1e6)",
    );
    const writer = spawn('node', [script, file], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise<void>((done) => writer.once('close', () => done()));
    await new Promise<void>((ready) => writer.stdout.once('data', () => ready()));
    try {
      if (!held) {
        writer.kill('SIGKILL');
        await exited;
      }
      const copy = join(sandbox, 'copy.db');
      copyFileSync(file, copy);
      writeFileSync(file, '');
      cli(command, from);
      const quarantine = join(dirname(file), 'quarantine');
      const wals = [
        `${file}-wal`,
        ...(existsSync(quarantine) ? readdirSync(quarantine) : []).map((dir) =>
          join(quarantine, dir, 'cleo.db-wal'),
        ),
      ].filter((wal) => existsSync(wal) && statSync(wal).size > 0);
      if (held) expect(wals[0]).toBe(`${file}-wal`);
      const rows = wals.map((wal) => {
        copyFileSync(wal, `${copy}-wal`);
        const db = new DatabaseSync(copy);
        try {
          return db.prepare('SELECT v FROM only_in_wal').get()?.v;
        } catch {
          return undefined;
        } finally {
          db.close();
        }
      });
      expect(rows).toContain(42);
    } finally {
      writer.kill('SIGKILL');
      await exited;
    }
  }, 180_000);

  it.each(
    (['global', 'project'] as const).flatMap((scope) =>
      [true, false].map((held) => ({ scope, held })),
    ),
  )('no command creates a store over the WAL of a missing $scope store (held: $held, T15977)', async ({
    scope,
    held,
  }) => {
    initProjects();
    const file = scope === 'global' ? store : projectStore();
    const script = join(sandbox, 'cleo.js');
    writeFileSync(
      script,
      "const d=new (require('node:sqlite').DatabaseSync)(process.argv[2]);d.exec('PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE only_in_wal(v);INSERT INTO only_in_wal VALUES(42)');process.stdout.write('go');setInterval(()=>{},1e6)",
    );
    const writer = spawn('node', [script, file], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise<void>((done) => writer.once('close', () => done()));
    await new Promise<void>((ready) => writer.stdout.once('data', () => ready()));
    try {
      if (!held) {
        writer.kill('SIGKILL');
        await exited;
      }
      const wal = readFileSync(`${file}-wal`);
      rmSync(file);
      for (const command of [
        ...['backup add', 'show T1', 'briefing', 'doctor', 'doctor repair-store'],
        ...['upgrade --dry-run', 'doctor --all-projects', 'maintain'],
      ]) {
        const { status, envelope } = cli(command);
        expect(existsSync(file), command).toBe(false);
        expect(readFileSync(`${file}-wal`).equals(wal), command).toBe(true);
        if (command !== 'maintain') continue;
        expect(status).not.toBe(0);
        expect(envelope.error).toMatchObject({
          codeName: 'E_DB_CORRUPT',
          fix: 'cleo doctor repair-store',
        });
      }
    } finally {
      writer.kill('SIGKILL');
      await exited;
    }
  }, 180_000);

  it.each([
    { damaged: ['global'], from: 'elsewhere' },
    { damaged: ['project'], from: 'one' },
    { damaged: ['global', 'project'], from: 'one' },
  ])('the printed command, run as printed from $from, heals $damaged', ({ damaged, from }) => {
    initProjects();
    const files = damaged.map((scope) => (scope === 'global' ? store : projectStore()));
    files.forEach(destroy);
    // Outside a project a healthy `doctor` answers E_CLEO_NOT_FOUND.
    const probe = from === 'elsewhere' ? 'doctor' : 'briefing';
    const { envelope } = cli(probe, from);
    expect(envelope.error?.codeName).toBe('E_DB_CORRUPT');
    expect(printed(envelope.error?.fix, from).status).toBe(0);
    expect(files.map(healthy)).toEqual(files.map(() => true));
    const after = cli(probe, from).envelope;
    if (from === 'elsewhere') expect(after.error?.codeName).toBe('E_CLEO_NOT_FOUND');
    else expect(after.success).toBe(true);
  }, 180_000);
});
