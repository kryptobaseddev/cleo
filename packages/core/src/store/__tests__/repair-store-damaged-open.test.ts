import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { drainWarnings } from '../../output.js';
import { resolveProjectByCwd } from '../../paths.js';
import { probeDb } from '../../system/project-health.js';
import { auditAgentRegistryKeys } from '../credential-transfer.js';
import {
  _resetDualScopeDbCache,
  assertGlobalStoreNotStopped,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
  resolveDualScopeDbPath,
} from '../dual-scope-db.js';
import { listLlmAccountRowsSync } from '../llm-accounts-accessor.js';
import { openCleoDbImmutable, openCleoDbSnapshot, storeEmptied } from '../open-cleo-db.js';
import {
  acknowledgeStoreLossFromDoctor,
  repairStore,
  repairStoresFromDoctor,
} from '../repair-store.js';
import { repairFileHash } from '../repair-store-files.js';
import { assertStoreKeepsWal, readStoreDamageNotice } from '../restore-marker.js';
import { openNativeDatabase } from '../sqlite-native.js';
import {
  damageIndex,
  env,
  live,
  loader,
  snapshot,
  values,
} from './helpers/repair-store-fixture.js';

const proc = vi.hoisted(() => ({ creating: '' }));
vi.mock('node:child_process', async (original) => {
  const child = await original<typeof import('node:child_process')>();
  return { ...child, spawnSync: vi.fn(child.spawnSync) };
});
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      const stat = fs.statSync(...args);
      // Another process fills the main file of the store it creates right after this look.
      if (proc.creating && args[0] === `${proc.creating}-wal`)
        fs.writeFileSync(proc.creating, 'page one');
      return stat;
    },
  };
});

describe('opening a badly damaged store (T15933)', () => {
  let store: string;
  let backup: string;

  /** Close every handle and leave one main file, as after a clean exit. */
  function settle(file: string): void {
    _resetDualScopeDbCache();
    const db = new DatabaseSync(file);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  }

  /** A global store with two registered projects; `backup` was taken when it held only one. */
  async function globalWithProjects(): Promise<void> {
    _resetDualScopeDbCache();
    store = resolveDualScopeDbPath('global');
    const native = getDualScopeNativeDb(await openDualScopeDbAtPath('global', store));
    native.exec('DELETE FROM nexus_project_registry');
    const add = (name: string): void => {
      native
        .prepare(
          'INSERT INTO nexus_project_registry(project_id,project_hash,project_path,name) VALUES(?,?,?,?)',
        )
        .run(`id-${name}`, `hash-${name}`, `/projects/${name}`, name);
    };
    add('one');
    const dir = join(store, '..', 'backups', 'sqlite');
    mkdirSync(dir, { recursive: true });
    backup = join(dir, 'cleo.db.snapshot-20261001-120000');
    native.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
    add('two');
    settle(store);
  }

  function projects(): string[] {
    const db = new DatabaseSync(store, { readOnly: true });
    try {
      return db
        .prepare('SELECT name FROM nexus_project_registry ORDER BY name')
        .all()
        .map((row) => String(row.name));
    } finally {
      db.close();
    }
  }

  const quarantined = (file: string): string[] => {
    const root = join(file, '..', 'quarantine');
    return existsSync(root) ? readdirSync(root) : [];
  };
  const destroy = (file: string): void =>
    writeFileSync(file, Buffer.alloc(statSync(file).size, 0xa5));
  const repairGlobal = () =>
    repairStoresFromDoctor({ projectRoot: env.tempDir, cwd: env.tempDir, scope: 'global' });

  it.each([
    'destroyed',
    'halved',
    'emptied',
  ])('a %s global store without a backup stops every open and is never replaced', async (damage) => {
    await globalWithProjects();
    rmSync(backup);
    if (damage === 'destroyed') destroy(store);
    else if (damage === 'halved') writeFileSync(store, readFileSync(store).subarray(0, 4096 * 100));
    else {
      writeFileSync(store, '');
      writeFileSync(join(store, '..', 'device-heartbeat.stamp'), 'used before');
    }
    const before = repairFileHash(store);
    for (let i = 0; i < 3; i++) {
      await expect(openDualScopeDbAtPath('global', store)).rejects.toMatchObject({
        codeName: 'E_DB_CORRUPT',
        fix: 'cleo doctor repair-store',
        message: expect.stringMatching(/may lose rows.*No verified backup.*quarantine/s),
      });
      _resetDualScopeDbCache();
    }
    expect(repairFileHash(store)).toBe(before);
    // Later opens refuse from the notice instead of examining and copying the store again.
    expect(quarantined(store)).toHaveLength(1);
    expect(repairFileHash(join(store, '..', 'quarantine', quarantined(store)[0]!, 'cleo.db'))).toBe(
      before,
    );
  });

  it.each([
    'destroyed',
    'emptied',
  ])('one command restores a %s global store from its backup and says what may be missing', async (damage) => {
    await globalWithProjects();
    if (damage === 'destroyed') destroy(store);
    else writeFileSync(store, '');
    const original = repairFileHash(store);
    const backupHash = repairFileHash(backup);
    await expect(openDualScopeDbAtPath('global', store)).rejects.toMatchObject({
      codeName: 'E_DB_CORRUPT',
      message: expect.stringContaining(backup),
    });
    _resetDualScopeDbCache();
    drainWarnings();
    const [receipt] = await repairGlobal();
    expect(receipt).toMatchObject({ status: 'repaired', snapshot: backup, possibleLoss: true });
    expect(projects()).toEqual(['one']);
    expect(drainWarnings()).toEqual([
      expect.objectContaining({
        code: 'W_DB_REPAIRED',
        message: expect.stringMatching(
          /with 1 projects.*0 projects readable.*Unknown what is missing/s,
        ),
      }),
    ]);

    // Every later process reports the loss until it is acknowledged; a rerun changes nothing.
    const repaired = repairFileHash(store);
    const attempts = quarantined(store);
    expect((await repairGlobal())[0]?.status).toBe('healthy');
    expect(repairFileHash(store)).toBe(repaired);
    expect(quarantined(store)).toEqual(attempts);
    await openDualScopeDbAtPath('global', store);
    expect(drainWarnings()).toContainEqual(
      expect.objectContaining({
        code: 'W_DB_POSSIBLE_LOSS',
        message: expect.stringContaining(backup),
      }),
    );
    const [acknowledged] = await acknowledgeStoreLossFromDoctor({
      projectRoot: env.tempDir,
      scope: 'global',
    });
    expect(acknowledged).toMatchObject({
      acknowledgedBy: expect.any(String),
      acknowledgedAt: expect.any(String),
    });
    expect(readStoreDamageNotice(store)).toBeUndefined();
    const kept = receipt?.quarantineDir ?? '';
    expect(existsSync(join(kept, 'acknowledged-loss.json'))).toBe(true);
    expect(repairFileHash(join(kept, 'cleo.db'))).toBe(original);
    expect(repairFileHash(backup)).toBe(backupHash);
  });

  it('keeps both projects when the damaged file is newer than its backup and still readable', async () => {
    await globalWithProjects();
    const bytes = readFileSync(store);
    bytes.fill(0, 0, 100);
    writeFileSync(store, bytes);
    await expect(openDualScopeDbAtPath('global', store)).rejects.toMatchObject({
      codeName: 'E_DB_CORRUPT',
    });
    const [receipt] = await repairGlobal();
    expect(projects()).toEqual(['one', 'two']);
    expect(receipt?.tables.nexus_project_registry).toMatchObject({ snapshot: 1, final: 2 });
  });

  it('stops a destroyed project store in the same way', async () => {
    destroy(live);
    await expect(openDualScopeDbAtPath('project', live)).rejects.toMatchObject({
      codeName: 'E_DB_CORRUPT',
      fix: 'cleo doctor repair-store',
      message: expect.stringContaining(snapshot),
    });
    expect(quarantined(live)).toHaveLength(1);
    await repairStoresFromDoctor({ projectRoot: env.tempDir, cwd: env.tempDir });
    expect(values()).toEqual(['base']);
  });

  // The verifier's case: nothing readable, and a backup older than the last write.
  it.each([
    'global',
    'project',
  ] as const)('never presents a %s store restored from an older backup as complete', async (scope) => {
    let file = live;
    if (scope === 'global') {
      await globalWithProjects();
      file = store;
    } else {
      const logs = join(env.cleoDir, 'logs');
      mkdirSync(logs, { recursive: true });
      const entry = (operation: string, extra: object): string =>
        `${JSON.stringify({ level: 'INFO', time: '2099-01-01T00:00:00.000Z', pid: 1, hostname: 'h', msg: 'm', subsystem: 'audit', domain: 'tasks', operation, gateway: 'mutate', success: true, ...extra })}\n`;
      writeFileSync(
        join(logs, 'cleo.2099-01-01.1.log'),
        entry('add', {}) +
          entry('show', { gateway: 'query' }) +
          entry('update', { success: false }),
      );
    }
    writeFileSync(file, Buffer.alloc(16 * 1024, 0xa5));
    const repaired = await repairStoresFromDoctor({
      projectRoot: env.tempDir,
      cwd: env.tempDir,
      scope,
    });
    const receipt = repaired.at(-1);
    expect(receipt).toMatchObject({
      status: 'repaired',
      possibleLoss: true,
      missingTaskIds: null,
      missing: expect.stringMatching(
        /^Unknown what is missing: anything written after \S+ may be\..*items deleted after it may be back/s,
      ),
    });
    expect(receipt?.missing).toContain(receipt?.snapshotAt);
    if (scope === 'project')
      expect(receipt?.missing).toContain(
        'shows 1 successful changes since then, the last at 2099-01-01T00:00:00.000Z (tasks.add)',
      );
    expect(readStoreDamageNotice(file)?.message).toContain(receipt?.missing);
  });

  it('still repairs on open when the salvage proves that nothing was lost', async () => {
    rmSync(snapshot);
    damageIndex();
    const receipt = await repairStore({
      projectRoot: env.tempDir,
      cwd: env.tempDir,
      openTime: true,
    });
    expect(receipt).toMatchObject({ status: 'repaired', snapshot: null, possibleLoss: false });
    expect(values()).toEqual(['base', 'delta']);
    expect(readStoreDamageNotice(live)).toBeUndefined();
  });

  it('treats a zero-byte file as a first run only without evidence of earlier use', async () => {
    _resetDualScopeDbCache();
    store = resolveDualScopeDbPath('global');
    rmSync(join(store, '..'), { recursive: true, force: true });
    mkdirSync(join(store, '..'), { recursive: true });
    writeFileSync(store, '');
    expect(storeEmptied(store)).toBe(false);
    drainWarnings();
    const native = getDualScopeNativeDb(await openDualScopeDbAtPath('global', store));
    expect(drainWarnings() ?? []).toEqual([]);

    const root = join(env.tempDir, 'emptied-project');
    const emptied = join(root, '.cleo', 'cleo.db');
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(emptied, '');
    expect(storeEmptied(emptied)).toBe(false);
    native
      .prepare(
        'INSERT INTO nexus_project_registry(project_id,project_hash,project_path,name) VALUES(?,?,?,?)',
      )
      .run('id-emptied', 'hash-emptied', root, 'emptied');
    expect(storeEmptied(emptied)).toBe(true);
  });

  it.each([
    ['a snapshot', (file: string) => openCleoDbSnapshot(file).close()],
    ['an immutable read', (file: string) => openCleoDbImmutable(file).close()],
    ['the native opener', (file: string) => openNativeDatabase(file).close()],
    [
      'the credential audit of cleo upgrade',
      (file: string) => auditAgentRegistryKeys(file, { dryRun: true }),
    ],
    [
      'the probe of cleo doctor --all-projects',
      async (file: string) => {
        const probe = await probeDb(file);
        expect(probe).toMatchObject({ sqliteOpenable: false, integrityOk: false });
        throw new Error(probe.error);
      },
    ],
  ] as const)('%s refuses an emptied store and leaves its WAL alone', async (_name, open) => {
    const file = join(env.tempDir, 'emptied.db');
    writeFileSync(file, '');
    writeFileSync(`${file}-wal`, 'committed rows no other file holds');
    await expect((async () => open(file))()).rejects.toThrow(/E_DB_CORRUPT.*WAL still holds/);
    expect(readFileSync(`${file}-wal`, 'utf8')).toBe('committed rows no other file holds');
    expect(statSync(file).size).toBe(0);
  });

  it.each([
    ['storeEmptied', (file: string) => expect(storeEmptied(file)).toBe(false)],
    ['assertStoreKeepsWal', (file: string) => assertStoreKeepsWal(file)],
  ] as const)('%s does not call a store that another process is creating emptied', (_name, check) => {
    const file = join(env.tempDir, 'new.db');
    writeFileSync(file, '');
    writeFileSync(`${file}-wal`, 'frames');
    proc.creating = file;
    try {
      check(file);
    } finally {
      proc.creating = '';
    }
  });

  it.each([
    ['the account list', () => listLlmAccountRowsSync()],
    ['the project lookup outside any project', () => resolveProjectByCwd(parse(tmpdir()).root)],
  ] as const)('%s keeps the WAL of an emptied global store', async (_name, open) => {
    _resetDualScopeDbCache();
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    store = resolveDualScopeDbPath('global');
    mkdirSync(join(store, '..'), { recursive: true });
    writeFileSync(store, '');
    writeFileSync(`${store}-wal`, 'committed rows no other file holds');
    await (async () => open())().catch(() => undefined);
    vi.unstubAllEnvs();
    expect(readFileSync(`${store}-wal`, 'utf8')).toBe('committed rows no other file holds');
  });

  it('keeps the WAL of an emptied store, and never replays it over the repaired one', async () => {
    await globalWithProjects();
    const writer = new DatabaseSync(store);
    writer.exec(
      "PRAGMA wal_autocheckpoint=0; UPDATE nexus_project_registry SET name='from-old-wal' WHERE name='one'",
    );
    const wal = readFileSync(`${store}-wal`);
    writer.close();
    writeFileSync(store, '');
    writeFileSync(`${store}-wal`, wal);
    expect(storeEmptied(store)).toBe(true);
    await expect(openDualScopeDbAtPath('global', store)).rejects.toMatchObject({
      codeName: 'E_DB_CORRUPT',
    });
    expect(readFileSync(`${store}-wal`).equals(wal)).toBe(true);
    expect((await repairGlobal())[0]).toMatchObject({ status: 'repaired', possibleLoss: true });
    expect(projects()).toEqual(['one']);
    const kept = quarantined(store).map((d) => join(store, '..', 'quarantine', d, 'cleo.db-wal'));
    expect(kept.some((f) => existsSync(f) && readFileSync(f).equals(wal))).toBe(true);
  }, 60_000);

  it.each([
    'validate',
    'commit',
    'checkpoint',
    'receipt',
  ] as const)('a kill at %s of an emptied store keeps the backup, and a rerun finishes', async (wanted) => {
    await globalWithProjects();
    writeFileSync(store, '');
    const backupHash = repairFileHash(backup);
    const module = new URL('../repair-store.ts', import.meta.url).href;
    const source = `const {repairStore}=await import(${JSON.stringify(module)}); await repairStore({scope:'global',projectRoot:${JSON.stringify(env.tempDir)},cwd:${JSON.stringify(env.tempDir)},onPhase(phase){if(phase===${JSON.stringify(wanted)})process.kill(process.pid,'SIGKILL')}});`;
    const child = spawn(
      process.execPath,
      ['--import', loader, '--input-type=module', '-e', source],
      { env: process.env, stdio: 'ignore' },
    );
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once('close', (exit, by) => resolve([exit, by]));
    });
    if (process.platform === 'win32') expect(code).not.toBe(0);
    else expect(signal).toBe('SIGKILL');
    expect(repairFileHash(backup)).toBe(backupHash);
    if (wanted === 'validate' || wanted === 'commit') expect(statSync(store).size).toBe(0);
    await repairGlobal();
    expect(projects()).toEqual(['one']);
    expect(readStoreDamageNotice(store)?.state).toBe('possible-loss');
    expect((await repairGlobal())[0]?.status).toBe('healthy');
  }, 60_000);

  // AC1, AC3: on a machine with a daemon, a damaged store is always held.
  it.each([
    { scope: 'global', holder: 'idle', damage: 'destroyed' },
    { scope: 'global', holder: 'writing', damage: 'destroyed' },
    { scope: 'global', holder: 'writing', damage: 'emptied' },
    { scope: 'project', holder: 'writing', damage: 'destroyed' },
  ] as const)('reports a $damage $scope store that a $holder process holds, from one probe', async ({
    scope,
    holder,
    damage,
  }) => {
    let file = live;
    if (scope === 'global') {
      await globalWithProjects();
      file = store;
    }
    // Named like CLEO, which is what made every open wait for its exit. The writer also checkpoints.
    const script = join(env.tempDir, 'cleo.js');
    const write =
      "d.exec('CREATE TABLE IF NOT EXISTS churn(b BLOB)');setInterval(()=>{try{d.exec('INSERT INTO churn VALUES(randomblob(9000));PRAGMA wal_checkpoint(PASSIVE)')}catch{}},20);";
    writeFileSync(
      script,
      `const d=new (require('node:sqlite').DatabaseSync)(process.argv[2]);d.exec('PRAGMA journal_mode=WAL');d.prepare('SELECT count(*) FROM sqlite_schema').get();${holder === 'writing' ? write : 'setInterval(()=>{},1e6);'}process.stdout.write('go')`,
    );
    const child = spawn(process.execPath, [script, file], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
    drainWarnings();
    try {
      if (damage === 'emptied') writeFileSync(file, '');
      else destroy(file);
      const before = repairFileHash(file);
      const walInode = statSync(`${file}-wal`).ino;
      const open = (): Promise<unknown> => openDualScopeDbAtPath(scope, file);
      const damaged = {
        codeName: 'E_DB_CORRUPT',
        message: expect.stringMatching(new RegExp(`the store is damaged.*pid ${child.pid} `, 's')),
        fix: expect.stringMatching(
          new RegExp(`^Close pid ${child.pid} .*Then run: cleo doctor repair-store$`, 's'),
        ),
      };
      const started = Date.now();
      await expect(open()).rejects.toMatchObject(damaged);
      expect(Date.now() - started).toBeLessThan(12_000); // was 15 s and more, for every open
      const probe = vi.mocked(spawnSync).mockClear();
      for (let i = 0; i < 3; i++) await expect(open()).rejects.toMatchObject(damaged);
      expect(probe).not.toHaveBeenCalled();
      expect(drainWarnings()?.map((w) => w.code)).toEqual(['W_DB_DAMAGED']);
      if (scope === 'global') {
        expect(() => assertGlobalStoreNotStopped()).toThrow(/the store is damaged/);
        expect(() => assertGlobalStoreNotStopped(true)).not.toThrow();
      }
      if (holder === 'idle') expect(repairFileHash(file)).toBe(before);
      // The holder's own WAL is still in place: SQLite deletes it on opening an emptied store.
      expect(statSync(`${file}-wal`).ino).toBe(walInode);
      expect(quarantined(file)).toEqual([]);
      expect(readStoreDamageNotice(file)).toBeUndefined();
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    // With the holder gone the finding expires, and the store stops or recovers as before.
    const later = Date.now() + 11_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => later);
    try {
      await expect(openDualScopeDbAtPath(scope, file)).rejects.toMatchObject({
        codeName: 'E_DB_CORRUPT',
        fix: 'cleo doctor repair-store',
      });
    } finally {
      clock.mockRestore();
    }
    expect(quarantined(file)).toHaveLength(1);
  }, 90_000);

  it('never mistakes a writer killed around a checkpoint, or a locked file, for damage', async () => {
    await globalWithProjects();
    const writer = `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(${JSON.stringify(store)});d.exec('PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS churn(id INTEGER PRIMARY KEY,b BLOB)');const w=d.prepare('INSERT INTO churn VALUES(?,randomblob(9000)) ON CONFLICT(id) DO UPDATE SET b=excluded.b');process.stdout.write('go');for(let i=0;;i++){d.exec('BEGIN IMMEDIATE');for(let k=0;k<200;k++)w.run((i*7+k)%600);d.exec('COMMIT;PRAGMA wal_checkpoint(PASSIVE)')}`;
    const locker = `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(${JSON.stringify(store)});d.exec('PRAGMA locking_mode=EXCLUSIVE;BEGIN EXCLUSIVE;CREATE TABLE held(a)');process.stdout.write('go');setTimeout(()=>{d.exec('ROLLBACK');process.exit(0)},700)`;
    for (const [script, killAfter] of [
      [writer, 30],
      [writer, 90],
      [writer, 170],
      [locker, 0],
    ] as const) {
      const child = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
      await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
      if (killAfter > 0) {
        await new Promise((resolve) => globalThis.setTimeout(resolve, killAfter));
        child.kill('SIGKILL');
        await exited;
      }
      await openDualScopeDbAtPath('global', store);
      _resetDualScopeDbCache();
      await exited;
      expect(projects()).toEqual(['one', 'two']);
      expect(quarantined(store)).toEqual([]);
      expect(readStoreDamageNotice(store)).toBeUndefined();
    }
  }, 60_000);
});
