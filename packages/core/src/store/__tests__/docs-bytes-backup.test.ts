/**
 * The docs byte surfaces in `cleo backup add` / `cleo restore backup --id`
 * (T13704): the shared content-addressed pool and per-backup rotation
 * (T13710), the restore through {@link restoreStoreSnapshot} with its
 * live-writer refusal and pre-restore safety copy (T13708), and partial
 * restores that are never reported as clean (T13709).
 *
 * Every store lives in a temp project (createTestDb).
 *
 * @task T13704
 * @task T13708
 * @task T13709
 * @task T13710
 * @task T16488
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackup, restoreBackupById } from '../../system/backup.js';
import { docsBytePoolDir } from '../docs-bytes-backup.js';
import * as openDb from '../open-cleo-db.js';
import * as bundleScan from '../portable-bundle-scan.js';
import { restoreStoreSnapshot } from '../restore-store.js';
import { resetDbState } from '../sqlite.js';
import { createTestDb, type TestDbEnv } from './test-db-helper.js';

let env: TestDbEnv;
let cleoDir: string;
let backupDir: string;
let pool: string;

const sha = (content: string): string => createHash('sha256').update(content).digest('hex');

/** Write a blob-store byte file (named by its sha256) and return the sha. */
function addBlob(content: string): string {
  const s = sha(content);
  mkdirSync(join(cleoDir, 'blobs', 'blobs'), { recursive: true });
  writeFileSync(join(cleoDir, 'blobs', 'blobs', s), content);
  return s;
}

/** Create a WAL-mode docs database with one row. */
function makeDb(rel: string, value: string): void {
  mkdirSync(join(cleoDir, rel, '..'), { recursive: true });
  const db = new DatabaseSync(join(cleoDir, rel));
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  } finally {
    db.close();
  }
}

function dbValues(rel: string): string[] {
  const db = new DatabaseSync(join(cleoDir, rel), { readOnly: true });
  try {
    return (db.prepare('SELECT v FROM t ORDER BY rowid').all() as { v: string }[]).map((r) => r.v);
  } finally {
    db.close();
  }
}

/** Seed a doc: manifest + blob + legacy attachment + attachment index. */
function seedDocs(content: string): string {
  makeDb('blobs/manifest.db', `manifest:${content}`);
  makeDb('attachments/index.db', `index:${content}`);
  const s = addBlob(content);
  const att = join(cleoDir, 'attachments', 'sha256', s.slice(0, 2));
  mkdirSync(att, { recursive: true });
  writeFileSync(join(att, `${s.slice(2)}.md`), content);
  return s;
}

/** Back up at a distinct second (backup ids are second-resolution) with distinct mtimes. */
async function backupAt(second: number, maxSnapshots?: number): Promise<string> {
  vi.setSystemTime(new Date(Date.UTC(2026, 9, 14, 12, 0, second)));
  const { backupId } = await createBackup(env.tempDir, {
    type: 'snapshot',
    ...(maxSnapshots !== undefined ? { maxSnapshots } : {}),
  });
  // In the past: the next backup, rotated at its real mtime, is the newest.
  const t = 1_700_000_000 + second;
  for (const f of readdirSync(backupDir).filter((n) => n.endsWith(`.${backupId}`))) {
    utimesSync(join(backupDir, f), t, t);
  }
  return backupId;
}

interface DocsSidecar {
  dbs: { label: string; path: string; sha256: string }[];
  files: { path: string; sha256: string }[];
}
const sidecarOf = (id: string): DocsSidecar =>
  JSON.parse(readFileSync(join(backupDir, `docs-bytes.json.${id}`), 'utf-8')) as DocsSidecar;

/** Remove everything in `.cleo/` except the backups (the qualification's empty store). */
function wipeKeepingBackups(): void {
  resetDbState();
  const saved = join(env.tempDir, 'saved-backups');
  renameSync(join(cleoDir, 'backups'), saved);
  rmSync(cleoDir, { recursive: true, force: true });
  mkdirSync(cleoDir, { recursive: true });
  renameSync(saved, join(cleoDir, 'backups'));
}

const restoreId = (backupId: string) =>
  restoreStoreSnapshot({ projectRoot: env.tempDir, cwd: env.tempDir, backupId });

beforeEach(async () => {
  env = await createTestDb();
  cleoDir = join(env.tempDir, '.cleo');
  backupDir = join(cleoDir, 'backups', 'sqlite');
  pool = docsBytePoolDir(backupDir);
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  resetDbState();
  await env.cleanup();
});

describe('backup: one shared pool, rotation per backup (T13710)', () => {
  it('pools bytes once and keeps the databases as verified VACUUM INTO snapshots', async () => {
    const s = seedDocs('# doc one\n');
    const first = await backupAt(1);
    const second = await backupAt(2);

    // Bytes live once in the pool, never as per-backup copies.
    expect(readdirSync(pool)).toEqual([s]);
    expect(readdirSync(backupDir).some((f) => f.startsWith('blob-') || f.startsWith('att-'))).toBe(
      false,
    );
    for (const id of [first, second]) {
      const sidecar = sidecarOf(id);
      expect(sidecar.files.map((f) => f.path).sort()).toEqual(
        [`attachments/sha256/${s.slice(0, 2)}/${s.slice(2)}.md`, `blobs/blobs/${s}`].sort(),
      );
      expect(sidecar.dbs.map((d) => d.label).sort()).toEqual([
        'attachments.index.db',
        'blobs.manifest.db',
      ]);
      // The live -wal/-shm and index.db are never copied as bytes.
      expect(sidecar.files.some((f) => f.path.includes('index.db'))).toBe(false);
      for (const db of sidecar.dbs) {
        const file = join(backupDir, `${db.label}.${id}`);
        expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(db.sha256);
      }
    }
  });

  it('with more files than the cap, keeps the newest N backups whole and every blob they reference', async () => {
    seedDocs('# seed\n');
    const early = Array.from({ length: 15 }, (_, i) => addBlob(`early blob ${i}\n`));
    const b1 = await backupAt(1, 2);
    // Five early blobs leave the live tree: only b1 references them.
    for (const s of early.slice(0, 5)) rmSync(join(cleoDir, 'blobs', 'blobs', s));
    const late = addBlob('late blob\n');
    const b2 = await backupAt(2, 2);
    const b3 = await backupAt(3, 2);

    const names = readdirSync(backupDir);
    // The rotated backup went whole: store snapshot, sidecars, db snapshots.
    expect(names.filter((n) => n.includes(b1))).toEqual([]);
    for (const id of [b2, b3]) {
      expect(names).toContain(`cleo.db.${id}`);
      expect(names).toContain(`${id}.meta.json`);
      expect(names).toContain(`docs-bytes.json.${id}`);
      expect(names).toContain(`blobs.manifest.db.${id}`);
      // No blob a surviving backup references is gone.
      for (const f of sidecarOf(id).files) expect(existsSync(join(pool, f.sha256))).toBe(true);
    }
    // Only b1 referenced the five removed blobs: the sweep unlinked them.
    for (const s of early.slice(0, 5)) expect(existsSync(join(pool, s))).toBe(false);
    for (const s of [...early.slice(5), late]) expect(existsSync(join(pool, s))).toBe(true);
  });
});

describe('restore --id brings the docs bytes back (T13708)', () => {
  it('restores into an empty store through restoreStoreSnapshot; the doc bytes read back', async () => {
    const content = '# Restored doc\n\nhello bytes.\n';
    const s = seedDocs(content);
    const id = await backupAt(1);
    wipeKeepingBackups();

    const result = await restoreId(id);

    expect(result.restored).toBe(true);
    expect(result.partial).toBeUndefined();
    expect(result.docsBytes).toEqual({
      complete: true,
      dbsRestored: ['blobs/manifest.db', 'attachments/index.db'],
      filesRestored: 2,
      failed: [],
    });
    expect(readFileSync(join(cleoDir, 'blobs', 'blobs', s), 'utf-8')).toBe(content);
    expect(
      readFileSync(
        join(cleoDir, 'attachments', 'sha256', s.slice(0, 2), `${s.slice(2)}.md`),
        'utf-8',
      ),
    ).toBe(content);
    expect(dbValues('blobs/manifest.db')).toEqual([`manifest:${content}`]);
    expect(dbValues('attachments/index.db')).toEqual([`index:${content}`]);
  });

  it('restoreBackupById (dispatch) takes the same path', async () => {
    const s = seedDocs('# via dispatch\n');
    const id = await backupAt(1);
    wipeKeepingBackups();

    const result = await restoreBackupById(env.tempDir, { backupId: id, cwd: env.tempDir });

    expect(result.store?.docsBytes?.complete).toBe(true);
    expect(existsSync(join(cleoDir, 'blobs', 'blobs', s))).toBe(true);
  });

  it('keeps the live blobs and databases under the pre-restore undo backup', async () => {
    seedDocs('# in the backup\n');
    const id = await backupAt(1);
    const liveOnly = addBlob('# written after the backup\n');
    makeDb('blobs/manifest.db', 'added after the backup');

    const result = await restoreId(id);

    const undo = result.kept?.backupId;
    expect(undo).toMatch(/^pre-restore-/);
    const kept = sidecarOf(String(undo));
    expect(kept.files.map((f) => f.sha256)).toContain(liveOnly);
    expect(existsSync(join(pool, liveOnly))).toBe(true);
    expect(kept.dbs.map((d) => d.label)).toContain('blobs.manifest.db');
    // The kept manifest holds the row the restore replaced.
    const keptManifest = new DatabaseSync(join(backupDir, `blobs.manifest.db.${undo}`), {
      readOnly: true,
    });
    try {
      expect(keptManifest.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 2 });
    } finally {
      keptManifest.close();
    }
    // And the restore really replaced it.
    expect(dbValues('blobs/manifest.db')).toHaveLength(1);
  });

  it('refuses while another connection holds the live manifest open, before anything changes', async () => {
    seedDocs('# busy\n');
    const id = await backupAt(1);
    const holder = new DatabaseSync(join(cleoDir, 'blobs', 'manifest.db'));
    try {
      holder.exec('PRAGMA journal_mode = WAL');
      holder.prepare('SELECT count(*) FROM t').get();
      await expect(restoreId(id)).rejects.toThrow(/E_RESTORE_STORE_BUSY/);
    } finally {
      holder.close();
    }
    expect(readdirSync(backupDir).some((f) => f.startsWith('pre-restore-'))).toBe(false);
  });
});

describe('a partial restore is never clean (T13709)', () => {
  it('a missing or corrupt pool blob is listed, not placed, and the result is partial', async () => {
    const content = '# good\n';
    const s = seedDocs(content);
    const bad = addBlob('# to be corrupted\n');
    const gone = addBlob('# to be lost\n');
    const id = await backupAt(1);
    writeFileSync(join(pool, bad), 'flipped bits');
    rmSync(join(pool, gone));
    wipeKeepingBackups();

    const result = await restoreId(id);

    expect(result.restored).toBe(true);
    expect(result.partial).toBe(true);
    expect(result.docsBytes?.complete).toBe(false);
    expect(result.docsBytes?.failed).toEqual(
      expect.arrayContaining([
        `blobs/blobs/${bad}: sha256 mismatch`,
        `blobs/blobs/${gone}: missing from the backup pool`,
      ]),
    );
    expect(result.warnings).toHaveLength(2);
    expect(existsSync(join(cleoDir, 'blobs', 'blobs', bad))).toBe(false);
    expect(existsSync(join(cleoDir, 'blobs', 'blobs', gone))).toBe(false);
    expect(readFileSync(join(cleoDir, 'blobs', 'blobs', s), 'utf-8')).toBe(content);
  });

  it('a database snapshot that fails its sha256 or integrity_check is not placed over the live file', async () => {
    seedDocs('# db\n');
    const id = await backupAt(1);
    writeFileSync(join(backupDir, `blobs.manifest.db.${id}`), 'SQLite format 3\0garbage');
    makeDb('blobs/manifest.db', 'live row');

    const result = await restoreId(id);

    expect(result.partial).toBe(true);
    expect(result.docsBytes?.failed).toEqual(['blobs/manifest.db: sha256 mismatch']);
    expect(result.docsBytes?.dbsRestored).toEqual(['attachments/index.db']);
    // The live manifest is untouched.
    expect(dbValues('blobs/manifest.db')).toEqual(['manifest:# db\n', 'live row']);

    // A sidecar that vouches for the garbage still cannot get it past integrity_check.
    const sidecarPath = join(backupDir, `docs-bytes.json.${id}`);
    const sidecar = sidecarOf(id);
    const garbage = createHash('sha256')
      .update(readFileSync(join(backupDir, `blobs.manifest.db.${id}`)))
      .digest('hex');
    writeFileSync(
      sidecarPath,
      JSON.stringify({
        version: 1,
        ...sidecar,
        dbs: sidecar.dbs.map((d) =>
          d.label === 'blobs.manifest.db' ? { ...d, sha256: garbage } : d,
        ),
      }),
    );
    const again = await restoreId(id);
    expect(again.partial).toBe(true);
    expect(again.docsBytes?.failed[0]).toMatch(/^blobs\/manifest\.db: /);
    expect(again.docsBytes?.failed[0]).not.toMatch(/sha256 mismatch/);
    expect(dbValues('blobs/manifest.db')).toEqual(['manifest:# db\n', 'live row']);
  });
});

describe('review hardening (#2253)', () => {
  const tamper = (id: string, edit: (s: DocsSidecar) => DocsSidecar): void => {
    writeFileSync(
      join(backupDir, `docs-bytes.json.${id}`),
      JSON.stringify({ version: 1, ...edit(sidecarOf(id)) }),
    );
  };
  const storeTaskCount = (): number => {
    const db = new DatabaseSync(join(cleoDir, 'cleo.db'), { readOnly: true });
    try {
      return (db.prepare('SELECT count(*) AS n FROM tasks_tasks').get() as { n: number }).n;
    } finally {
      db.close();
    }
  };

  it('a sidecar db entry that is not a known docs database is refused (cleo.db, ../x)', async () => {
    seedDocs('# tamper\n');
    const id = await backupAt(1);
    tamper(id, (s) => ({
      ...s,
      dbs: [
        ...s.dbs,
        { ...(s.dbs[0] as DocsSidecar['dbs'][number]), path: 'cleo.db' },
        { ...(s.dbs[0] as DocsSidecar['dbs'][number]), path: '../x' },
      ],
    }));
    const before = readFileSync(join(backupDir, `cleo.db.${id}`));

    const result = await restoreId(id);

    expect(result.partial).toBe(true);
    expect(result.docsBytes?.failed).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^cleo\.db: not a docs database/),
        expect.stringMatching(/^\.\.\/x: not a docs database/),
      ]),
    );
    // The restored store is the backup's, not a docs snapshot renamed over it.
    expect(readFileSync(join(cleoDir, 'cleo.db')).equals(before)).toBe(true);
    expect(storeTaskCount()).toBe(0);
    expect(existsSync(join(env.tempDir, 'x'))).toBe(false);
  });

  it('a sidecar file path with a backslash or an absolute path is refused', async () => {
    const s = seedDocs('# paths\n');
    const id = await backupAt(1);
    tamper(id, (sc) => ({
      ...sc,
      files: [
        ...sc.files,
        { path: 'attachments\\..\\..\\evil', sha256: s },
        { path: '/tmp/evil', sha256: s },
      ],
    }));

    const result = await restoreId(id);

    expect(result.partial).toBe(true);
    expect(result.docsBytes?.failed).toEqual(
      expect.arrayContaining([
        'attachments\\..\\..\\evil: not a docs byte path',
        '/tmp/evil: not a docs byte path',
      ]),
    );
  });

  it('a backup whose meta records docs bytes but whose sidecar is gone restores as partial', async () => {
    seedDocs('# meta\n');
    const id = await backupAt(1);
    const meta = JSON.parse(readFileSync(join(backupDir, `${id}.meta.json`), 'utf-8')) as {
      docsBytes?: { files?: number };
    };
    expect(meta.docsBytes?.files).toBe(2);
    rmSync(join(backupDir, `docs-bytes.json.${id}`));
    wipeKeepingBackups();

    const dryRun = await restoreStoreSnapshot({
      projectRoot: env.tempDir,
      cwd: env.tempDir,
      backupId: id,
      dryRun: true,
    });
    expect(dryRun).toMatchObject({ partial: true, restored: false });
    const result = await restoreId(id);

    expect(result.restored).toBe(true);
    expect(result.partial).toBe(true);
    expect(result.warnings).toEqual(dryRun.warnings);
    expect(result.warnings).toEqual([
      `docs-bytes.json.${id} is missing (the backup recorded docs bytes)`,
    ]);
  });

  it('refuses an incomplete backup before restoring docs or configuration (T13755)', async () => {
    seedDocs('# captured\n');
    const config = join(cleoDir, 'config.json');
    writeFileSync(config, '{}');
    const id = await backupAt(1);
    writeFileSync(config, '{"live":true}');
    makeDb('blobs/manifest.db', 'live row');
    rmSync(join(backupDir, `cleo.db.${id}`));

    const direct = await restoreId(id);
    const dispatch = await restoreBackupById(env.tempDir, { backupId: id, cwd: env.tempDir });
    expect(direct).toMatchObject({ partial: true, restored: false, kept: null, undo: null });
    expect(direct.warnings).toEqual([expect.stringContaining('cleo.db')]);
    expect(dispatch).toMatchObject({ restored: false, filesRestored: [], store: direct });
    expect(dbValues('blobs/manifest.db')).toEqual(['manifest:# captured\n', 'live row']);
    expect(readFileSync(config, 'utf-8')).toBe('{"live":true}');

    rmSync(join(backupDir, `docs-bytes.json.${id}`));
    expect(await restoreId(id)).toMatchObject({ partial: true, restored: false });
  });

  it('reports each failed capture even with a readable store, including on dry runs (T13755)', async () => {
    const config = join(cleoDir, 'config.json');
    writeFileSync(config, '{}');
    const id = await backupAt(1);
    writeFileSync(config, '{"live":true}');
    const path = join(backupDir, `${id}.meta.json`);
    const meta = JSON.parse(readFileSync(path, 'utf-8'));
    const captureErrors = [
      { target: 'project-info.json', error: 'disk full' },
      { target: 'config.json', error: 'permission denied' },
    ];
    writeFileSync(path, JSON.stringify({ ...meta, captureErrors }));
    for (const dryRun of [true, false]) {
      const result = await restoreStoreSnapshot({
        projectRoot: env.tempDir,
        cwd: env.tempDir,
        backupId: id,
        dryRun,
      });
      expect(result).toMatchObject({ partial: true, dryRun, restored: !dryRun });
      expect(result.verification.integrity).toBe('ok');
      if (dryRun) expect(result.undo).toBeNull();
      else expect(result.undo).toMatch(/^cleo restore backup --id pre-restore-/);
      expect(result.warnings).toEqual([
        expect.stringMatching(/project-info\.json.*disk full/),
        expect.stringMatching(/config\.json.*permission denied/),
      ]);
    }

    const dispatch = await restoreBackupById(env.tempDir, { backupId: id, cwd: env.tempDir });
    expect(dispatch).toMatchObject({ restored: true, store: { partial: true } });
    expect(dispatch.filesRestored).toEqual(['cleo.db']);
    expect(readFileSync(config, 'utf-8')).toBe('{"live":true}');

    // A leftover file cannot override a failed store capture.
    writeFileSync(
      path,
      JSON.stringify({ ...meta, captureErrors: [{ target: 'cleo.db', error: 'store denied' }] }),
    );
    const denied = await restoreId(id);
    expect(denied).toMatchObject({ partial: true, restored: false, undo: null });
    expect(denied.warnings).toEqual([expect.stringMatching(/cleo\.db.*store denied/)]);

    writeFileSync(path, JSON.stringify({ ...meta, captureErrors: [{}] }));
    await expect(restoreId(id)).rejects.toThrow(/metadata/);
  });

  it('refuses an undo whose original store copy went missing (T13755)', async () => {
    seedDocs('# before\n');
    const id = await backupAt(1);
    const result = await restoreId(id);
    const undoId = result.kept?.backupId;
    expect(undoId).toBeDefined();
    rmSync(join(backupDir, `cleo.db.${undoId}`));
    expect(await restoreId(String(undoId))).toMatchObject({ partial: true, restored: false });
  });

  it('with no live store, the docs-only keep is undone by --id', async () => {
    seedDocs('# in the backup\n');
    const id = await backupAt(1);
    const liveOnly = addBlob('# live only\n');
    makeDb('blobs/manifest.db', 'live row');
    resetDbState();
    for (const suffix of ['', '-wal', '-shm'])
      rmSync(join(cleoDir, `cleo.db${suffix}`), { force: true });

    const result = await restoreId(id);
    expect(result.kept).toBeNull();
    expect(result.undo).toMatch(/^cleo restore backup --id pre-restore-/);
    expect(dbValues('blobs/manifest.db')).toHaveLength(1);

    const undoId = String(result.undo).split(' ').pop() as string;
    resetDbState();
    const undone = await restoreBackupById(env.tempDir, { backupId: undoId, cwd: env.tempDir });

    expect(undone.restored).toBe(true);
    expect(undone.filesRestored).not.toContain('cleo.db');
    expect(undone.store?.docsBytes?.complete).toBe(true);
    expect(existsSync(join(cleoDir, 'blobs', 'blobs', liveOnly))).toBe(true);
    expect(dbValues('blobs/manifest.db')).toEqual(['manifest:# in the backup\n', 'live row']);
  });
});

describe('a sound docs database with sidecars that a harmless command left (T16488)', () => {
  /** Open both databases as another program does, and end without a write. */
  const readOnly = (): void => {
    for (const rel of ['blobs/manifest.db', 'attachments/index.db']) dbValues(rel);
  };
  /** The files as a writer leaves them that is killed before its WAL is folded in. */
  const killedWriter = (): void => {
    for (const rel of ['blobs/manifest.db', 'attachments/index.db']) {
      const file = join(cleoDir, rel);
      const db = new DatabaseSync(file);
      db.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO t (v) VALUES ('in the WAL')");
      const parts = ['', '-wal', '-shm'].map((s) => [file + s, readFileSync(file + s)] as const);
      db.close();
      for (const [part, bytes] of parts) writeFileSync(part, bytes);
    }
  };

  it.each([
    ['nothing but the backup itself', () => {}],
    ['a read-only open', readOnly],
    ['a killed writer', killedWriter],
  ])('%s: restore, undo and restore are whole', async (_name, leave) => {
    seedDocs('# in the backup\n');
    const id = await backupAt(1);
    leave();
    const whole = (result: Awaited<ReturnType<typeof restoreId>>): string => {
      expect(result).toMatchObject({ restored: true, docsBytes: { complete: true, failed: [] } });
      expect(result.partial).toBeUndefined();
      expect(result.damaged).toBeUndefined();
      return String(result.undo).split(' ').pop() as string;
    };
    const undo = whole(await restoreId(id));
    expect(dbValues('attachments/index.db')).toEqual(['index:# in the backup\n']);
    whole(await restoreId(undo));
    expect(dbValues('attachments/index.db')).toEqual([
      'index:# in the backup\n',
      ...(leave === killedWriter ? ['in the WAL'] : []),
    ]);
    whole(await restoreId(id));
    expect(dbValues('attachments/index.db')).toEqual(['index:# in the backup\n']);
  });
});

it('read-only databases with commits in their WAL are kept, replaced and undone (T16481)', async () => {
  seedDocs('# in the backup\n');
  const id = await backupAt(1);
  resetDbState();
  const files = ['cleo.db', 'blobs/manifest.db', 'attachments/index.db'].map((f) =>
    join(cleoDir, f),
  );
  for (const file of files) {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    db.exec("CREATE TABLE IF NOT EXISTS t (v TEXT); INSERT INTO t (v) VALUES ('in the WAL');");
    const parts = [file, `${file}-wal`].map((part) => [part, readFileSync(part)] as const);
    db.close();
    for (const [part, bytes] of parts) {
      writeFileSync(part, bytes);
      chmodSync(part, 0o444);
    }
  }
  const result = await restoreId(id);
  expect(result).toMatchObject({ restored: true, docsBytes: { complete: true } });
  expect(result.damaged).toBeUndefined();
  expect(dbValues('attachments/index.db')).toEqual(['index:# in the backup\n']);
  const undone = await restoreId(String(result.undo).split(' ').pop() as string);
  expect(undone).toMatchObject({ restored: true, docsBytes: { complete: true } });
  expect(dbValues('cleo.db')).toEqual(['in the WAL']);
  expect(dbValues('attachments/index.db')).toEqual(['index:# in the backup\n', 'in the WAL']);
});

describe('a damaged live docs database (T16488)', () => {
  let index: string;
  let id: string;
  let holder: ChildProcess | undefined;

  const filesOf = (name: (suffix: string) => string) =>
    ['', '-wal', '-shm', '-journal'].map((s) =>
      existsSync(name(s)) ? readFileSync(name(s)).toString('base64') : null,
    );
  const live = () => filesOf((s) => `${index}${s}`);
  const keptFiles = () => readdirSync(backupDir).filter((f) => f.includes('.pre-restore-'));
  const restore = (dryRun = false) =>
    restoreStoreSnapshot({ projectRoot: env.tempDir, cwd: env.tempDir, backupId: id, dryRun });

  beforeEach(async () => {
    seedDocs('# in the backup\n');
    id = await backupAt(1);
    resetDbState();
    index = join(cleoDir, 'attachments', 'index.db');
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${index}${suffix}`, { force: true });
    const db = new DatabaseSync(index);
    db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (v TEXT);');
    const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
    for (let i = 0; i < 200; i++) insert.run(`row ${i} ${'x'.repeat(100)}`);
    db.close();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (holder) {
      const exited = once(holder, 'exit');
      holder.kill('SIGKILL');
      await exited;
      holder = undefined;
    }
  });

  /** The raw copies of the live index under the backup id `keepId`. */
  const rawFiles = (keepId: string) =>
    ['', '-wal'].map((s) => join(backupDir, `attachments.index.raw.db${s}.${keepId}`));

  /**
   * With its header destroyed it opens for nobody; with its pages destroyed it still
   * locks; with a wrong free list SQLite can still make a sound copy of it.
   */
  function damage(part: 'header' | 'pages' | 'free list'): void {
    const bytes = readFileSync(index);
    if (part === 'header') bytes.fill(0x42, 0, 100);
    else if (part === 'free list') bytes.writeUInt32BE(5, 36);
    else for (let off = 4096; off < bytes.length; off += 4096) bytes.fill(0xa5, off + 8, off + 200);
    writeFileSync(index, bytes);
    // SQLite removes this file when it closes the database: the keep must come first.
    writeFileSync(`${index}-wal`, 'left over');
  }

  it.each([
    'header',
    'pages',
    'free list',
  ] as const)('its %s destroyed, held by nobody: restored, and its files are kept byte for byte and named', async (part) => {
    damage(part);
    const before = live();
    expect((await restore(true)).blocked).toBeUndefined();
    expect(live()).toEqual(before);

    const result = await restore();
    expect(result.restored).toBe(true);
    expect(result.partial).toBeUndefined();
    expect(dbValues('attachments/index.db')).toEqual(['index:# in the backup\n']);
    const keepId = String(result.kept?.backupId);
    expect(filesOf((s) => join(backupDir, `attachments.index.raw.db${s}.${keepId}`))).toEqual(
      before,
    );
    expect(result.damaged?.files).toEqual(rawFiles(keepId));
    // The sound database has its verified capture; no raw copy of it stays.
    expect(keptFiles().filter((f) => f.startsWith('blobs.manifest.raw'))).toEqual([]);
    // The store is sound: --id brings it back with the other docs database (T16489).
    expect(result.undo).toBe(`cleo restore backup --id ${keepId}`);
    expect(result.damaged?.next).toContain('These files were damaged before the restore');
    expect(sidecarOf(keepId).dbs.map((d) => d.label)).toEqual(
      part === 'free list' ? ['blobs.manifest.db', 'attachments.index.db'] : ['blobs.manifest.db'],
    );
  });

  it.each([
    'header',
    'pages',
  ] as const)('its %s destroyed, held by a process: refused with its program and pid, nothing changed', async (part) => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `require('node:fs').openSync(process.argv[1], 'r+');
           process.stdout.write('ready\\n');
           setInterval(() => {}, 1000);`,
        index,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    holder = child;
    await once(child.stdout, 'data');
    damage(part);
    const before = live();
    const named = new RegExp(`E_RESTORE_STORE_BUSY.*index\\.db.*pid ${child.pid} \\(.*node`);
    expect((await restore(true)).blocked?.reason).toMatch(named);
    await expect(restore()).rejects.toThrow(named);
    expect(live()).toEqual(before);
    expect(keptFiles()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a byte file that the disk does not take is named, and nothing is replaced (T16490)',
    async () => {
      addBlob('# only live\n');
      const main = readFileSync(index);
      const store = readFileSync(join(cleoDir, 'cleo.db'));
      chmodSync(pool, 0o555);
      try {
        await expect(restore()).rejects.toThrow(
          new RegExp(
            `E_STORE_COPY_FAILED: a copy of 1 MiB could not be written to ${pool}: EACCES`,
          ),
        );
      } finally {
        chmodSync(pool, 0o755);
      }
      expect(readFileSync(index).equals(main)).toBe(true);
      expect(readFileSync(join(cleoDir, 'cleo.db')).equals(store)).toBe(true);
    },
  );

  it.each([
    'the file emptied',
    'a checksum of the WAL broken',
  ])('%s: SQLite drops the commits without an error, so the raw files stay', async (part) => {
    const db = new DatabaseSync(index);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    db.exec("INSERT INTO t (v) VALUES ('only in the WAL')");
    const [main, wal] = [readFileSync(index), readFileSync(`${index}-wal`)];
    db.close();
    const emptied = part === 'the file emptied';
    if (!emptied) wal.fill(0, 32 + 16, 32 + 24);
    writeFileSync(index, emptied ? '' : main);
    writeFileSync(`${index}-wal`, wal);
    const before = live();

    const result = await restore();
    const keepId = String(result.kept?.backupId);
    expect(result.damaged?.files).toEqual(rawFiles(keepId));
    expect(filesOf((s) => join(backupDir, `attachments.index.raw.db${s}.${keepId}`))).toEqual(
      before,
    );
    // sqlite3 .recover on the emptied file ends well, saves nothing and deletes the WAL.
    expect(result.damaged?.next).toContain(
      emptied ? '.recover` does not help for' : 'count the rows',
    );
    if (emptied) expect(result.damaged?.next).not.toContain('To save what is left');
  });

  it.each([
    'a row written',
    'the database made',
  ])('%s after the docs were kept and before the swap: nothing is replaced', async (part) => {
    if (part === 'the database made') rmSync(index);
    const store = readFileSync(join(cleoDir, 'cleo.db'));
    const copy = openDb.copyRepairOriginals;
    vi.spyOn(openDb, 'copyRepairOriginals').mockImplementation((from, to, sidecars) => {
      if (to.includes('cleo.db.pre-restore-')) makeDb('attachments/index.db', 'late');
      return copy(from, to, sidecars);
    });
    await expect(restore()).rejects.toThrow(
      /E_RESTORE_RACED: another process wrote to .*index\.db .*nothing was replaced/,
    );
    expect(dbValues('attachments/index.db').at(-1)).toBe('late');
    expect(readFileSync(join(cleoDir, 'cleo.db')).equals(store)).toBe(true);
  });

  it('a row written after the swap: its database is not replaced, and the restore is partial', async () => {
    const result = await restoreStoreSnapshot({
      projectRoot: env.tempDir,
      cwd: env.tempDir,
      backupId: id,
      beforeSwap: () => makeDb('attachments/index.db', 'late'),
    });
    expect(result).toMatchObject({ restored: true, partial: true });
    expect(result.docsBytes?.dbsRestored).toEqual(['blobs/manifest.db']);
    expect(result.docsBytes?.failed).toEqual([
      expect.stringMatching(/^attachments\/index\.db: E_RESTORE_RACED/),
    ]);
    expect(dbValues('attachments/index.db').at(-1)).toBe('late');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a live byte file that cannot be read stops the restore, or it would be replaced unkept',
    async () => {
      const file = join(cleoDir, 'blobs', 'blobs', addBlob('# only live\n'));
      const store = readFileSync(join(cleoDir, 'cleo.db'));
      chmodSync(file, 0o000);
      const message = expect.stringContaining(`permission denied, open '${file}'`);
      const fix = expect.stringContaining(`mv '${file}' <a folder outside .cleo>`);
      expect((await restore(true)).blocked).toEqual({ reason: message, fix });
      await expect(restore()).rejects.toMatchObject({ message, fix });
      expect(readFileSync(join(cleoDir, 'cleo.db')).equals(store)).toBe(true);
      // The way that the refusal gives works.
      renameSync(file, join(env.tempDir, 'moved away'));
      expect((await restore()).restored).toBe(true);
    },
  );

  it.each([
    'the second database',
    'the store',
  ])('%s cannot be kept: the live docs stay as they were, and copies that stay are named', async (failing) => {
    // SQLite would delete this WAL when it closes the database.
    writeFileSync(`${index}-wal`, 'left over');
    const before = live();
    const copy = openDb.copyRepairOriginals;
    vi.spyOn(openDb, 'copyRepairOriginals').mockImplementation((from, to, sidecars) => {
      if (failing === 'the store' && to.includes('cleo.db.pre-restore-'))
        throw new Error('copy failed');
      return copy(from, to, sidecars);
    });
    if (failing === 'the second database')
      vi.spyOn(bundleScan, 'vacuumSnapshot').mockImplementation(() => {
        throw new Error('copy failed');
      });
    const error = await restore().then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(/E_RESTORE_KEEP_FAILED.*copy failed/);
    expect(live()).toEqual(before);
    if (failing === 'the second database') return expect(keptFiles()).toEqual([]);
    const keepId = keptFiles()
      .find((f) => f.startsWith('attachments.index.raw.db.'))
      ?.slice('attachments.index.raw.db.'.length);
    expect(filesOf((s) => join(backupDir, `attachments.index.raw.db${s}.${keepId}`))).toEqual(
      before,
    );
    for (const file of rawFiles(String(keepId))) expect(error?.message).toContain(file);
  });

  it('when its files cannot be copied, nothing is replaced and no partial copy stays', async () => {
    damage('header');
    const before = live();
    const store = readFileSync(join(cleoDir, 'cleo.db'));
    const copy = openDb.copyRepairOriginals;
    vi.spyOn(openDb, 'copyRepairOriginals').mockImplementation((from, to, sidecars) => {
      if (!to.includes('attachments.index.raw.db.pre-restore-')) return copy(from, to, sidecars);
      writeFileSync(to, 'half');
      throw new Error('copy failed');
    });
    await expect(restore()).rejects.toThrow(/E_RESTORE_KEEP_FAILED.*copy failed/);
    expect(live()).toEqual(before);
    expect(readFileSync(join(cleoDir, 'cleo.db')).equals(store)).toBe(true);
    expect(keptFiles()).toEqual([]);
  });
});
