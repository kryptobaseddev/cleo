import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coreDoctorReport, getSystemHealth } from '../health.js';

// T13819: a bare doctor report must never opt into the npm update check (no network).
vi.mock('../../goal/runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../goal/runtime.js')>()),
  inspectGoalRuntime: (_env: NodeJS.ProcessEnv, options?: { checkUpdates?: boolean }) => {
    if (options?.checkUpdates === true) throw new Error('coreDoctorReport asked npm for updates');
    return { bin: null, foreign: null, version: null, latest: null, updateAvailable: false };
  },
}));

// T14980: a doctor report in a unit test never spawns the host's real agentmbx.
vi.mock('../../orchestrate/agentmbx-host.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestrate/agentmbx-host.js')>()),
  probeAgentMbxHost: async () => ({ state: 'absent' as const }),
  readAgentMbxDoctor: async () => {
    throw new Error('coreDoctorReport read agentmbx doctor in a unit test');
  },
}));

const _require = createRequire(import.meta.url);
const { DatabaseSync } = _require('node:sqlite') as typeof import('node:sqlite');

// Migration and diagnostic reads must address the explicitly seeded fixture.
beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('system health audit_log checks', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cleo-health-'));
    // T9581 fix: coreDoctorReport calls checkCleoGitignore which now uses
    // getProjectRoot(projectRoot). That call validates the project root
    // via validateProjectRoot, which requires `.cleo/` + `.git/` siblings.
    // Without the `.git/` dir the walk-up rejects the temp dir and throws
    // E_INVALID_PROJECT_ROOT. Create both sentinels so the legacy fallback
    // accepts the test fixture.
    await mkdir(join(projectRoot, '.cleo'), { recursive: true });
    await mkdir(join(projectRoot, '.git'), { recursive: true });
  });

  afterEach(async () => {
    const { closeDb } = await import('../../store/sqlite.js');
    closeDb();
    await rm(projectRoot, { recursive: true, force: true });
  });

  it('needs no legacy SignalDock file on a fresh project or after a completed import', async () => {
    const { getDb, closeDb } = await import('../../store/sqlite.js');
    await getDb(projectRoot);
    closeDb();

    const source = join(projectRoot, '.cleo', 'signaldock.db');
    const fresh = await getSystemHealth(projectRoot);
    expect(fresh.checks.find((c) => c.name === 'signaldock_db')?.status).toBe('pass');
    expect(existsSync(source)).toBe(false);

    writeFileSync(`${source}.pre-t310.bak`, 'retained backup');
    const report = await coreDoctorReport(projectRoot);
    expect(report.checks.some((c) => c.check === 'signaldock_db')).toBe(false);
    expect(existsSync(source)).toBe(false);
  });

  it('reports a readable SignalDock schema as a retained source', async () => {
    const source = join(projectRoot, '.cleo', 'signaldock.db');
    const db = new DatabaseSync(source);
    db.exec('CREATE TABLE _signaldock_meta (key TEXT, value TEXT)');
    db.exec("INSERT INTO _signaldock_meta VALUES ('schema_version', '1')");
    db.exec('CREATE TABLE messages (content TEXT)');
    db.exec('CREATE TABLE conversations (id TEXT)');
    db.close();
    const original = readFileSync(source);

    const result = await getSystemHealth(projectRoot);
    const check = result.checks.find((c) => c.name === 'signaldock_db');
    expect(check?.status).toBe('warn');
    expect(check?.message).toMatch(/reconcile.*2 tables.*v1/);
    expect(readFileSync(source)).toEqual(original);
  });

  it('warns about a retained SignalDock source even when it cannot be read', async () => {
    const { getDb, closeDb } = await import('../../store/sqlite.js');
    await getDb(projectRoot);
    closeDb();
    const source = join(projectRoot, '.cleo', 'signaldock.db');
    writeFileSync(source, 'invalid database');

    const health = await getSystemHealth(projectRoot);
    const check = health.checks.find((c) => c.name === 'signaldock_db');
    expect(check?.status).toBe('warn');
    expect(check?.message).toMatch(/signaldock.db.*reconcile.*cleo.db on a copy/);
    const report = await coreDoctorReport(projectRoot);
    expect(report.checks.find((c) => c.check === 'signaldock_db')).toMatchObject({
      status: 'warning',
      message: check?.message,
    });
    expect(readFileSync(source, 'utf8')).toBe('invalid database');
  });

  it('reports audit_log as pass when table exists', async () => {
    const { getDb, closeDb } = await import('../../store/sqlite.js');
    await getDb(projectRoot);
    closeDb();

    const result = await getSystemHealth(projectRoot);
    const auditLog = result.checks.find((c) => c.name === 'audit_log');

    expect(auditLog).toBeDefined();
    expect(auditLog?.status).toBe('pass');
    expect(auditLog?.message).toContain('audit_log table available');
  });

  it('reports audit_log as fail when table is missing', async () => {
    const cleoDir = join(projectRoot, '.cleo');
    await mkdir(cleoDir, { recursive: true });
    // E6-L1 (T11521): the tasks domain (and its audit_log check) lives in
    // the consolidated `cleo.db`, not the legacy `tasks.db`.
    const dbPath = join(cleoDir, 'cleo.db');

    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY)');
    db.close();
    expect(existsSync(dbPath)).toBe(true);

    const result = await getSystemHealth(projectRoot);
    const auditLog = result.checks.find((c) => c.name === 'audit_log');

    expect(auditLog).toBeDefined();
    expect(auditLog?.status).toBe('fail');
    expect(auditLog?.message).toContain('audit_log table missing');
  });

  it('reports whether tool:test is scoped to the affected packages (T13125)', async () => {
    writeFileSync(join(projectRoot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ name: 'root' }));
    const ctx = join(projectRoot, '.cleo', 'project-context.json');
    writeFileSync(ctx, JSON.stringify({ testing: { command: 'pnpm -r --no-bail run test' } }));
    const derived = (await getSystemHealth(projectRoot)).checks.find(
      (c) => c.name === 'affected_test_scope',
    );
    expect(derived?.status).toBe('pass');
    expect(derived?.message).toContain('pnpm {filters} --no-bail run test');

    writeFileSync(ctx, JSON.stringify({ testing: { command: 'node all-tests.mjs' } }));
    const whole = (await getSystemHealth(projectRoot)).checks.find(
      (c) => c.name === 'affected_test_scope',
    );
    expect(whole?.status).toBe('warn');
    expect(whole?.message).toMatch(/runs the whole suite/);
  });

  it('includes audit_log check in doctor report', async () => {
    const { getDb, closeDb } = await import('../../store/sqlite.js');
    await getDb(projectRoot);
    closeDb();

    const report = await coreDoctorReport(projectRoot);
    const auditLog = report.checks.find((c) => c.check === 'audit_log');

    expect(auditLog).toBeDefined();
    expect(auditLog?.status).toBe('ok');
    expect(auditLog?.message).toContain('audit_log table available');
    // T14876: the doctor report carries the read-only stuck-process row.
    const stuck = report.checks.find((c) => c.check === 'stuck_processes');
    expect(stuck).toBeDefined();
    expect(['ok', 'warning']).toContain(stuck?.status);
  });
});

describe('T929 regression: getSystemHealth DB integrity checks', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cleo-health-t929-'));
    // T9581 fix: getSystemHealth → underlying validator chain requires the
    // canonical `.cleo/` + `.git/` sibling pair. Without `.git/` the
    // walk-up rejects the temp dir as a project root.
    await mkdir(join(projectRoot, '.cleo'), { recursive: true });
    await mkdir(join(projectRoot, '.git'), { recursive: true });
  });

  afterEach(async () => {
    try {
      const { closeDb } = await import('../../store/sqlite.js');
      closeDb();
    } catch {
      /* ignore */
    }
    await rm(projectRoot, { recursive: true, force: true });
  });

  it('reports tasks_db as pass with integrity ok when the database is a valid SQLite file', async () => {
    const { getDb, closeDb } = await import('../../store/sqlite.js');
    await getDb(projectRoot);
    closeDb();

    const result = await getSystemHealth(projectRoot);
    const check = result.checks.find((c) => c.name === 'tasks_db');

    expect(check).toBeDefined();
    expect(check?.status).toBe('pass');
    expect(check?.message).toContain('integrity ok');
  });

  it('reports tasks_db as fail when the file contains random bytes (not a valid SQLite DB)', async () => {
    const cleoDir = join(projectRoot, '.cleo');
    await mkdir(cleoDir, { recursive: true });
    // E6-L1 (T11521): the tasks-domain integrity probe targets `cleo.db`.
    const dbPath = join(cleoDir, 'cleo.db');
    // Write 1 KiB of non-SQLite content — simulates the corrupt-DB repro case.
    const junk = Buffer.alloc(1024, 0xde);
    writeFileSync(dbPath, junk);

    const result = await getSystemHealth(projectRoot);
    const check = result.checks.find((c) => c.name === 'tasks_db');

    expect(check).toBeDefined();
    expect(check?.status).toBe('fail');
    // Must NOT report a size-only pass like "tasks.db: 1024 bytes"
    expect(check?.message).not.toMatch(/^\d+ bytes$/);
  });
});

describe('heavy-command hook checks (T13124)', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cleo-health-hook-'));
    await mkdir(join(projectRoot, '.cleo'), { recursive: true });
    await mkdir(join(projectRoot, '.git'), { recursive: true });
    // Claude Code counts as in use through the project's own .claude/.
    await mkdir(join(projectRoot, '.claude'), { recursive: true });
  });

  afterEach(async () => {
    const { closeDb } = await import('../../store/sqlite.js');
    closeDb();
    await rm(projectRoot, { recursive: true, force: true });
  });

  it('plain `cleo doctor` warns while a harness in use has no hook, with the remedy', async () => {
    const result = await getSystemHealth(projectRoot);
    const hook = result.checks.find((c) => c.name === 'heavy_command_hook_claude_code');
    expect(hook?.status).toBe('warn');
    expect(hook?.message).toMatch(/missing.*Remedy: run: cleo doctor heavy-command-hook --fix/);
  });

  it('the comprehensive report flags a cleo on PATH that cannot answer an installed hook', async () => {
    const { deliverHeavyCommandHooks } = await import(
      '../../resources/heavy-command-hook-delivery.js'
    );
    await deliverHeavyCommandHooks(projectRoot, { providers: ['claude-code'] });
    const bin = join(projectRoot, 'bin');
    await mkdir(bin);
    writeFileSync(join(bin, 'cleo'), '#!/bin/sh\necho "Unknown command hook" >&2\nexit 127\n', {
      mode: 0o755,
    });
    vi.stubEnv('PATH', `${bin}:/usr/bin:/bin`);
    const report = await coreDoctorReport(projectRoot);
    const installed = report.checks.find((c) => c.check === 'heavy_command_hook_claude_code');
    expect(installed?.status).toBe('ok');
    const cli = report.checks.find((c) => c.check === 'heavy_command_hook_cli');
    expect(cli?.status).toBe('warning');
    expect(cli?.message).toMatch(/older, .*predates `cleo hook`/);
    expect(cli?.fix).toMatch(/upgrade the cleo at/);
  });
});

describe('log_file check reads the dated log files (T14641)', () => {
  let projectRoot: string;
  let cleoHome: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cleo-health-log-'));
    cleoHome = await mkdtemp(join(tmpdir(), 'cleo-health-home-'));
    await mkdir(join(projectRoot, '.cleo'), { recursive: true });
    await mkdir(join(projectRoot, '.git'), { recursive: true });
    vi.stubEnv('CLEO_HOME', cleoHome);
    vi.stubEnv('CLEO_LOG_FILE', undefined);
  });

  afterEach(async () => {
    const { closeLogger } = await import('../../logger.js');
    await closeLogger();
    await rm(projectRoot, { recursive: true, force: true });
    await rm(cleoHome, { recursive: true, force: true });
  });

  it('warns before any CLI call and reports the dated file as healthy after one', async () => {
    const cleoDir = join(projectRoot, '.cleo');
    const before = await getSystemHealth(projectRoot, { detailed: true });
    expect(before.checks.find((c) => c.name === 'log_file')?.status).toBe('warn');

    // The CLI startup path: start the file logger, write a line, exit.
    const { closeLogger, getLogger, startFileLogger } = await import('../../logger.js');
    expect(startFileLogger(cleoDir)).toBe(true);
    getLogger('test').warn('a CLI call');
    await closeLogger();

    const dated = /cleo\.\d{4}-\d{2}-\d{2}\.1\.log$/;
    const health = await getSystemHealth(projectRoot, { detailed: true });
    const healthLog = health.checks.find((c) => c.name === 'log_file');
    expect(healthLog?.status).toBe('pass');
    expect(healthLog?.message).toMatch(dated);

    const report = await coreDoctorReport(projectRoot);
    const reportLog = report.checks.find((c) => c.check === 'log_file');
    expect(reportLog?.status).toBe('ok');
    expect(reportLog?.message).toMatch(dated);
  });
});

describe('tasks wipe guard counts the live task table (T14858)', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cleo-wipe-guard-'));
    await mkdir(join(projectRoot, '.cleo', 'backups', 'sqlite'), { recursive: true });
    await mkdir(join(projectRoot, '.git'), { recursive: true });
    // A backup must exist for the guard to have anything to alarm about.
    writeFileSync(join(projectRoot, '.cleo', 'backups', 'sqlite', 'tasks-20261213-153604.db'), 'x');
  });

  afterEach(async () => {
    const { closeDb } = await import('../../store/sqlite.js');
    closeDb();
    await rm(projectRoot, { recursive: true, force: true });
  });

  function seed(sql: string): void {
    const db = new DatabaseSync(join(projectRoot, '.cleo', 'cleo.db'));
    db.exec(sql);
    db.close();
  }

  async function guard() {
    const result = await getSystemHealth(projectRoot);
    return result.checks.find((c) => c.name === 'tasks_wipe_guard');
  }

  it('passes when tasks_tasks holds the tasks and the legacy tasks table is empty (the cleo-nexus false alarm)', async () => {
    seed(
      "CREATE TABLE tasks(id TEXT PRIMARY KEY); CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY); INSERT INTO tasks_tasks VALUES ('T1'),('T2');",
    );
    const check = await guard();
    expect(check?.status).toBe('pass');
    expect(check?.message).toContain('2 task(s) present');
  });

  it('passes when only the legacy tasks table has rows', async () => {
    seed("CREATE TABLE tasks(id TEXT PRIMARY KEY); INSERT INTO tasks VALUES ('T1');");
    expect((await guard())?.status).toBe('pass');
  });

  it('passes when tasks_tasks exists with rows and no legacy table', async () => {
    seed("CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY); INSERT INTO tasks_tasks VALUES ('T1');");
    expect((await guard())?.status).toBe('pass');
  });

  it('still raises the WIPE ALERT when both tables are empty and a backup exists', async () => {
    seed('CREATE TABLE tasks(id TEXT PRIMARY KEY); CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY);');
    const check = await guard();
    expect(check?.status).toBe('fail');
    expect(check?.message).toContain('WIPE ALERT');
  });
  it('raises the WIPE ALERT when tasks_tasks is empty but stale legacy rows remain and a backup exists', async () => {
    seed(
      "CREATE TABLE tasks(id TEXT PRIMARY KEY); INSERT INTO tasks VALUES ('T1'),('T2'); CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY);",
    );
    const check = await guard();
    expect(check?.status).toBe('fail');
    expect(check?.message).toContain('WIPE ALERT');
  });

  it('passes when tasks_tasks holds the tasks and the legacy table keeps stale rows', async () => {
    seed(
      "CREATE TABLE tasks(id TEXT PRIMARY KEY); INSERT INTO tasks VALUES ('T1'); CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY); INSERT INTO tasks_tasks VALUES ('T1'),('T2'),('T3');",
    );
    const check = await guard();
    expect(check?.status).toBe('pass');
    expect(check?.message).toContain('3 task(s) present');
  });

  it('raises the WIPE ALERT when neither task table exists and a backup does', async () => {
    seed('CREATE TABLE other(id TEXT PRIMARY KEY);');
    const check = await guard();
    expect(check?.status).toBe('fail');
    expect(check?.message).toContain('WIPE ALERT');
  });

  it('warns only when every backup was made before the first task, and names one that has tasks (T16481)', async () => {
    const backups = join(projectRoot, '.cleo', 'backups', 'sqlite');
    await rm(join(backups, 'tasks-20261213-153604.db'));
    const backup = (name: string, sql: string) => {
      const db = new DatabaseSync(join(backups, name));
      db.exec(`CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY); ${sql}`);
      db.close();
    };
    seed('CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY);');
    backup('tasks-20261214-100000.db', '');
    const fresh = await getSystemHealth(projectRoot);
    expect(fresh.checks.find((c) => c.name === 'tasks_wipe_guard')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('none of its 1 backup(s) holds one'),
    });

    backup('tasks-20261213-100000.db', "INSERT INTO tasks_tasks VALUES ('T1');");
    const wiped = await getSystemHealth(projectRoot);
    expect(wiped.overall).toBe('error');
    const check = wiped.checks.find((c) => c.name === 'tasks_wipe_guard');
    expect(check?.status).toBe('fail');
    expect(check?.message).toContain(
      `cleo restore backup --snapshot ${join(backups, 'tasks-20261213-100000.db')} --dry-run`,
    );
  });

  it('names no restore for a backup that cannot be read, and quotes the path of one that can (T16481)', async () => {
    seed('CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY);');
    const unread = await guard();
    expect(unread).toMatchObject({ status: 'fail' });
    expect(unread?.message).toContain('session-end-20261213-153604: E_RESTORE_SNAPSHOT_CORRUPT');
    expect(unread?.message).not.toContain('--snapshot');
    expect(unread?.message).not.toContain('Latest with tasks');

    const root = join(projectRoot, 'a folder');
    const backups = join(root, '.cleo', 'backups', 'sqlite');
    await mkdir(backups, { recursive: true });
    await mkdir(join(root, '.git'));
    for (const [path, sql] of [
      [join(root, '.cleo', 'cleo.db'), ''],
      [join(backups, 'tasks-20261213-100000.db'), "INSERT INTO tasks_tasks VALUES ('T1');"],
    ] as const) {
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY); ${sql}`);
      db.close();
    }
    const spaced = await getSystemHealth(root);
    expect(spaced.checks.find((c) => c.name === 'tasks_wipe_guard')?.message).toContain(
      `--snapshot '${join(backups, 'tasks-20261213-100000.db')}' --dry-run`,
    );
  });

  it('warns, without a WIPE ALERT, when the store has no tasks and no backup exists', async () => {
    await rm(join(projectRoot, '.cleo', 'backups', 'sqlite', 'tasks-20261213-153604.db'));
    seed('CREATE TABLE tasks(id TEXT PRIMARY KEY); CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY);');
    const check = await guard();
    expect(check?.status).toBe('warn');
    expect(check?.message).not.toContain('WIPE ALERT');
  });

  it('fails with the way out when an interrupted restore left a WAL that no command opens past (T16488)', async () => {
    seed("CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY); INSERT INTO tasks_tasks VALUES('T1');");
    const store = join(projectRoot, '.cleo', 'cleo.db');
    const aside = `${store}.restore-1-a.live-wal`;
    writeFileSync(aside, 'of another store');
    writeFileSync(`${store}.restoring`, '');
    const past = new Date(Date.now() - 60_000);
    utimesSync(`${store}.restoring`, past, past);
    const { checks } = await getSystemHealth(projectRoot);
    expect(checks.find((c) => c.name === 'interrupted_restore')).toEqual({
      name: 'interrupted_restore',
      status: 'fail',
      message: expect.stringContaining(`mv '${aside}' <another folder>`),
    });
  });
});

describe('the backup that doctor names (T16812)', () => {
  const OWN = 'a1722720-1e62-43dc-87a3-b103490afdaf';
  let projectRoot: string;
  let backups: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cleo-task-backup-'));
    backups = join(projectRoot, '.cleo', 'backups', 'sqlite');
    await mkdir(backups, { recursive: true });
    await mkdir(join(projectRoot, '.git'));
    writeFileSync(
      join(projectRoot, '.cleo', 'project.json'),
      JSON.stringify({ schemaVersion: 1, id: OWN, name: 'p' }),
    );
    store(join(projectRoot, '.cleo', 'cleo.db'), 0);
  });
  afterEach(() => rm(projectRoot, { recursive: true, force: true }));

  function store(path: string, tasks: number): void {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY)');
    for (let i = 0; i < tasks; i++) db.exec(`INSERT INTO tasks_tasks VALUES ('T${i}')`);
    db.close();
  }
  /** A backup as `cleo backup add` leaves it, made on `day` of December. */
  function add(day: number, tasks: number, meta: object = {}, dir = backups): string {
    const backupId = `snapshot-202612${day}-100000`;
    store(join(dir, `cleo.db.${backupId}`), tasks);
    const timestamp = `2026-12-${day}T10:00:00.000Z`;
    writeFileSync(
      join(dir, `${backupId}.meta.json`),
      JSON.stringify({ backupId, type: 'snapshot', timestamp, files: ['cleo.db'], ...meta }),
    );
    return backupId;
  }
  async function check(name = 'tasks_wipe_guard') {
    return (await getSystemHealth(projectRoot)).checks.find((c) => c.name === name);
  }

  it('sees a backup of cleo backup add, and stays a warning while none holds a task', async () => {
    add(10, 0);
    expect(await check()).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('none of its 1 backup(s) holds one'),
    });
    const id = add(9, 2);
    expect(await check()).toMatchObject({
      status: 'fail',
      message: expect.stringMatching(
        new RegExp(`Latest with tasks: ${id} .*2 task.*cleo restore backup --id ${id} --dry-run`),
      ),
    });
    expect(readdirSync(backups).filter((f) => /-(wal|shm|journal)$/.test(f))).toEqual([]);

    await rm(join(projectRoot, '.cleo', 'cleo.db'));
    expect(await check('tasks_db')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining(`not found. Latest with tasks: ${id}`),
    });
  });

  it('names no damaged, foreign or storeless backup, and an incomplete one only for want of a complete one', async () => {
    const damaged = add(20, 1);
    truncateSync(join(backups, `cleo.db.${damaged}`), 5000);
    expect((await check())?.message).toContain(`cannot be used: ${damaged}: E_RESTORE_SNAPSHOT_`);

    const foreign = add(19, 1);
    writeFileSync(
      join(backups, `project-info.json.${foreign}`),
      JSON.stringify({ projectId: '11111111-2222-4333-8444-555555555555' }),
    );
    expect((await check())?.message).not.toContain('--dry-run');

    const incomplete = add(17, 1, { docsBytes: { error: 'disk full' } });
    expect((await check())?.message).toMatch(
      new RegExp(
        `does not record which project it is of.*partial: docs bytes were not captured: disk full.*--id ${incomplete} `,
      ),
    );
    const good = add(16, 1);
    writeFileSync(join(backups, `project-info.json.${good}`), JSON.stringify({ projectId: OWN }));
    const named = (await check())?.message;
    expect(named).toContain(`--id ${good} --dry-run`);
    expect(named).not.toContain('does not record which project');
  });

  it('takes a store copy that failed or is gone for a possible loss, and a backup made without a store for none', async () => {
    const meta = (day: number, more: object): string => {
      const backupId = `snapshot-202612${day}-100000`;
      const timestamp = `2026-12-${day}T10:00:00.000Z`;
      writeFileSync(
        join(backups, `${backupId}.meta.json`),
        JSON.stringify({ backupId, type: 'snapshot', timestamp, ...more }),
      );
      return backupId;
    };
    meta(20, { files: ['config.json'] });
    expect(await check()).toMatchObject({ status: 'warn' });

    const gone = meta(21, { files: ['cleo.db'] });
    expect(await check()).toMatchObject({
      status: 'fail',
      message: expect.stringContaining(`cleo.db is missing from backup ${gone}`),
    });
    meta(22, { files: [], captureErrors: [{ target: 'cleo.db', error: 'disk full' }] });
    expect(await check()).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('cleo.db was not captured: disk full'),
    });
    const good = add(19, 1);
    expect((await check())?.message).toMatch(
      new RegExp(`Latest with tasks: ${good} .*A newer one is not named: .*disk full`),
    );
  });

  it('orders session-end snapshots by the stamp in their name, not by the time of the file', async () => {
    for (const [stamp, tasks, time] of [
      ['20261210-100000', 1, '2026-12-30'],
      ['20261211-100000', 2, '2026-12-29'],
    ] as const) {
      const file = join(backups, `tasks-${stamp}.db`);
      store(file, tasks);
      utimesSync(file, new Date(time), new Date(time));
    }
    expect((await check())?.message).toContain('Latest with tasks: session-end-20261211-100000');
    const newer = add(12, 3);
    expect((await check())?.message).toContain(`Latest with tasks: ${newer}`);
  });

  it('stops after a few failed checks and says how many it left', async () => {
    for (let day = 10; day < 20; day++) {
      const file = join(backups, `cleo.db.${add(day, 1)}`);
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE other(x BLOB); INSERT INTO other VALUES (randomblob(100000))');
      db.close();
      // Damage that only the full check finds.
      const bytes = readFileSync(file);
      bytes.fill(0xff, 12_288, 16_384);
      writeFileSync(file, bytes);
    }
    expect(await check()).toMatchObject({
      status: 'fail',
      message: expect.stringMatching(
        /snapshot-20261219-100000: E_RESTORE_SNAPSHOT_CORRUPT.*7 more that may hold tasks were not checked.*--id snapshot-20261216-100000 --dry-run/,
      ),
    });
  });

  it('is a warning while the store is the empty one that a restore put there, and an alert after a loss', async () => {
    const live = join(projectRoot, '.cleo', 'cleo.db');
    await rm(live);
    const full =
      'CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY); CREATE TABLE tasks_audit_log(task_id TEXT, timestamp TEXT);';
    const make = (path: string, sql = '') => {
      const db = new DatabaseSync(path);
      db.exec(full + sql);
      db.close();
    };
    make(live, "INSERT INTO tasks_tasks VALUES ('T1')");
    const empty = join(backups, 'tasks-20261201-100000.db');
    make(empty);
    const { restoreStoreSnapshot } = await import('../../store/restore-store.js');
    const { kept } = await restoreStoreSnapshot({
      projectRoot,
      cwd: projectRoot,
      snapshot: empty,
    });
    expect(await check()).toMatchObject({
      status: 'warn',
      message: expect.stringMatching(
        new RegExp(`a restore put .*cleo restore backup --id ${kept?.backupId}$`),
      ),
    });

    const later = new Date(Date.now() + 60_000).toISOString();
    const db = new DatabaseSync(live);
    db.exec(`INSERT INTO tasks_audit_log VALUES ('system', '${later}')`);
    expect(await check()).toMatchObject({ status: 'warn' });
    db.exec(`INSERT INTO tasks_audit_log VALUES ('T2', '${later}')`);
    db.close();
    expect(await check()).toMatchObject({ status: 'fail' });

    // Another file in its place is not what the restore put there.
    await rm(live);
    make(live);
    expect(await check()).toMatchObject({ status: 'fail' });
  });

  it('names a backup of the old folder by its file, which --id does not find', async () => {
    const old = join(projectRoot, '.cleo', 'backups', 'snapshot');
    await mkdir(old);
    const id = add(10, 1, {}, old);
    expect((await check())?.message).toContain(
      `--snapshot ${join(old, `cleo.db.${id}`)} --dry-run`,
    );
  });

  it('counts tasks that a store kept by a restore still has in its WAL', async () => {
    const id = 'pre-restore-20261221-100000-abc';
    const live = join(projectRoot, 'live.db');
    const db = new DatabaseSync(live);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE tasks_tasks(id TEXT PRIMARY KEY)');
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO tasks_tasks VALUES ('T1')");
    copyFileSync(live, join(backups, `cleo.db.${id}`));
    copyFileSync(`${live}-wal`, join(backups, `cleo.db-wal.${id}`));
    db.close();
    const timestamp = '2026-12-21T10:00:00.000Z';
    writeFileSync(
      join(backups, `${id}.meta.json`),
      JSON.stringify({ backupId: id, type: 'pre-restore', timestamp, files: ['cleo.db'] }),
    );
    expect((await check())?.message).toContain(`cleo restore backup --id ${id} --dry-run`);
  });

  it('does not read in full a backup without tasks', async () => {
    for (const day of [21, 22]) {
      const file = join(backups, `cleo.db.${add(day, 0)}`);
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE other(x BLOB); INSERT INTO other VALUES (randomblob(100000))');
      db.close();
      // Damage that only the integrity check of the whole file finds.
      const bytes = readFileSync(file);
      bytes.fill(0xff, 12_288, 16_384);
      writeFileSync(file, bytes);
      expect(() => {
        const damaged = new DatabaseSync(file, { readOnly: true });
        try {
          const row = damaged.prepare('PRAGMA integrity_check').get();
          if (row?.['integrity_check'] !== 'ok') throw new Error('damaged');
        } finally {
          damaged.close();
        }
      }).toThrow();
    }
    const id = add(20, 1);
    const { findTaskBackup } = await import('../backup.js');
    expect(await findTaskBackup(projectRoot)).toMatchObject({
      total: 3,
      best: { backupId: id, tasks: 1, command: `cleo restore backup --id ${id}` },
      passedOver: null,
    });
  });
});

describe('a project whose store is missing or read-only (T16481)', () => {
  let projectRoot: string;
  const store = async () =>
    (await getSystemHealth(projectRoot)).checks.find((c) => c.name === 'tasks_db');

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'cleo-no-store-'));
    await mkdir(join(projectRoot, '.cleo'));
    await mkdir(join(projectRoot, '.git'));
  });
  afterEach(async () => {
    await chmod(join(projectRoot, '.cleo'), 0o755);
    await rm(projectRoot, { recursive: true, force: true });
  });

  it('warns on a fresh clone, and fails once anything that a store leaves is there', async () => {
    expect(await store()).toMatchObject({ status: 'fail' });

    const manifest = {
      schemaVersion: 1,
      id: 'a1722720-1e62-43dc-87a3-b103490afdaf',
      name: 'my project',
    };
    writeFileSync(join(projectRoot, '.cleo', 'project.json'), JSON.stringify(manifest));
    writeFileSync(join(projectRoot, '.cleo', '.gitignore'), '*');
    expect(await store()).toMatchObject({
      status: 'warn',
      message: expect.stringMatching(
        /or everything that git ignores was deleted.*first: cleo cloud restore 'my project' \(or its id from cleo cloud projects\).*cleo init$/,
      ),
    });

    for (const trace of ['backups', 'cleo.db-wal', 'project-info.json', 'audit']) {
      writeFileSync(join(projectRoot, '.cleo', trace), '');
      expect(await store(), trace).toMatchObject({ status: 'fail' });
      await rm(join(projectRoot, '.cleo', trace));
    }
  });

  it('fails when this computer knew a store here, tells a move and a new clone, and trusts no plain location', async () => {
    const projectId = 'a1722720-1e62-43dc-87a3-b103490afdaf';
    const manifest = { schemaVersion: 1, id: projectId, name: 'p' };
    writeFileSync(join(projectRoot, '.cleo', 'project.json'), JSON.stringify(manifest));
    const home = await mkdtemp(join(tmpdir(), 'cleo-no-store-home-'));
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('CI', undefined);
    const { getNexusRegistryDb } = await import('../../store/nexus-sqlite.js');
    const { recordProjectCheckout } = await import('../../nexus/path-map.js');
    const db = await getNexusRegistryDb(home);
    // Later than the .git of this test, so it is the checkout that had the store.
    const record = { projectId, projectPath: projectRoot, now: '2999-01-01T00:00:00.000Z' };

    // Any command records a clone, doctor too: that proves no store.
    recordProjectCheckout(db, record);
    expect(await store()).toMatchObject({ status: 'warn' });

    const checkoutNonce = 'a'.repeat(32);
    recordProjectCheckout(db, { ...record, checkoutNonce });
    expect(await store()).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('The store and its backups are gone'),
    });

    vi.stubEnv('CI', 'true');
    expect(await store()).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('CI is set'),
    });
    vi.stubEnv('CI', undefined);

    // The .git is younger than the checkout with this nonce: a new clone.
    const older = { ...record, now: '2020-01-01T00:00:00.000Z' };
    recordProjectCheckout(db, { ...older, checkoutNonce: 'b'.repeat(32) });
    expect(await store()).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('a new clone'),
    });
    // The new clone got a store of its own, with its own nonce, and lost it.
    recordProjectCheckout(db, { ...record, checkoutNonce });
    expect(await store()).toMatchObject({ status: 'fail' });

    const moved = join(home, 'moved');
    await mkdir(join(moved, '.cleo'), { recursive: true });
    writeFileSync(join(moved, '.cleo', 'cleo.db'), '');
    recordProjectCheckout(db, { ...record, projectPath: moved, checkoutNonce });
    expect(await store()).toMatchObject({
      status: 'warn',
      message: expect.stringContaining(`is now in ${moved}`),
    });

    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
    for (const suffix of ['-wal', '-shm'])
      await rm(join(home, `cleo.db${suffix}`), { force: true });
    writeFileSync(join(home, 'cleo.db'), 'not a database');
    expect(await store()).toMatchObject({ status: 'warn' });
    await rm(home, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'raises the wipe alert on a read-only store too',
    async () => {
      const backups = join(projectRoot, '.cleo', 'backups', 'sqlite');
      await mkdir(backups, { recursive: true });
      for (const [path, sql] of [
        [join(projectRoot, '.cleo', 'cleo.db'), 'PRAGMA journal_mode=WAL;'],
        [join(backups, 'tasks-20261213-100000.db'), ''],
      ] as const) {
        const db = new DatabaseSync(path);
        db.exec(`${sql} CREATE TABLE tasks_tasks(id TEXT);`);
        if (sql === '') db.exec("INSERT INTO tasks_tasks VALUES ('T1');");
        db.close();
      }
      await chmod(join(projectRoot, '.cleo'), 0o555);
      const health = await getSystemHealth(projectRoot);
      expect(health.checks.find((c) => c.name === 'tasks_wipe_guard')).toMatchObject({
        status: 'fail',
        message: expect.stringContaining('WIPE ALERT'),
      });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not call a read-only store damaged',
    async () => {
      const db = new DatabaseSync(join(projectRoot, '.cleo', 'cleo.db'));
      db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE tasks_tasks(id TEXT); INSERT INTO tasks_tasks VALUES ('T1');",
      );
      db.close();
      await chmod(join(projectRoot, '.cleo'), 0o555);
      expect(await store()).toMatchObject({
        status: 'pass',
        message: expect.stringContaining('read-only'),
      });

      await chmod(join(projectRoot, '.cleo'), 0o755);
      writeFileSync(join(projectRoot, '.cleo', 'cleo.db-wal'), 'waiting');
      await chmod(join(projectRoot, '.cleo'), 0o555);
      expect(await store()).toMatchObject({
        status: 'info',
        message: expect.stringContaining('cannot check tasks.db: it is read-only here'),
      });
    },
  );
});
