/**
 * Round-trip tests for the portable (manifest v2) bundle.
 *
 * Every fixture lives in a temp directory; no real project, CLEO home or
 * config home is touched (homes are passed explicitly, never via ambient env).
 *
 * @task T12318
 * @epic T12317
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import type { PortableBundleManifest } from '@cleocode/contracts';
import { create as tarCreate, extract as tarExtract, list as tarList } from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateProjectHash } from '../../nexus/hash.js';
import {
  computeManifestHash,
  exportPortableBundle,
  isTempProjectPath,
  PortableBundleError,
} from '../portable-bundle.js';
import { importPortableBundle } from '../portable-bundle-import.js';
import {
  GLOBAL_HOME_RULES,
  LEGACY_STORE_BASENAMES,
  PRIMARY_STORE_BASENAME,
  PROJECT_SECTION_RULES,
  scanSection,
} from '../portable-bundle-scan.js';
import {
  bareTableDigest,
  LegacyOnlyStoreError,
  legacyStrands,
  recordBareAccounts,
  SYNC_FLAGS,
  setSyncFlag,
} from '../sync/flags.js';

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

const PROJECT_ID = 'proj-0000-1111';

/** Create a project-scope cleo.db with the prefixed tables export counts. */
function seedProjectDb(dbPath: string, root: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE brain_observations (id TEXT PRIMARY KEY, narrative TEXT);
    CREATE TABLE attachments (id TEXT PRIMARY KEY, attachment_json TEXT);
    CREATE TABLE tasks_sessions (id TEXT PRIMARY KEY, owner_auth_token TEXT);
    INSERT INTO tasks_sessions VALUES ('S1', 'OWNER-TOKEN-SECRET-9f3a'), ('S2', NULL);
  `);
  const ins = db.prepare('INSERT INTO tasks_tasks VALUES (?, ?)');
  for (let i = 0; i < 25; i++) ins.run(`T${i}`, `task ${i}`);
  db.prepare('INSERT INTO brain_observations VALUES (?, ?)').run(
    'O1',
    `edited ${root}/src/app.ts by hand`,
  );
  db.prepare('INSERT INTO attachments VALUES (?, ?)').run(
    'A1',
    JSON.stringify({ kind: 'local-file', path: `${root}/docs/spec.md` }),
  );
  db.prepare('INSERT INTO attachments VALUES (?, ?)').run(
    'A2',
    JSON.stringify({ kind: 'local-file', path: '/elsewhere/outside.md' }),
  );
  db.close();
}

/** Create a project root with a live store, content, secrets and excluded dirs. */
function seedProject(root: string, name = 'demo'): void {
  const cleo = path.join(root, '.cleo');
  fs.mkdirSync(path.join(cleo, 'agent-outputs'), { recursive: true });
  fs.mkdirSync(path.join(cleo, 'keys'), { recursive: true });
  fs.mkdirSync(path.join(cleo, 'backups', 'sqlite'), { recursive: true });
  seedProjectDb(path.join(cleo, 'cleo.db'), root);
  // legacy pre-E6 file still on disk
  const legacy = new DatabaseSync(path.join(cleo, 'tasks.db'));
  legacy.exec('CREATE TABLE tasks (id TEXT); INSERT INTO tasks VALUES (1);');
  legacy.close();
  fs.writeFileSync(
    path.join(cleo, 'project-info.json'),
    JSON.stringify({ projectId: PROJECT_ID, projectHash: generateProjectHash(root), name }),
  );
  fs.writeFileSync(path.join(cleo, 'config.json'), JSON.stringify({ worktreeRoot: `${root}/wt` }));
  fs.writeFileSync(path.join(cleo, 'agent-outputs', 'note.md'), `see ${root}/README.md\n`);
  fs.writeFileSync(path.join(cleo, 'keys', 'cleo-identity.json'), '{"secret":"x"}');
  fs.writeFileSync(path.join(cleo, 'backups', 'sqlite', 'old.db'), Buffer.alloc(4096));
  fs.symlinkSync('agent-outputs/note.md', path.join(cleo, 'latest-note.md'));
  // outside-root file must never be bundled
  fs.writeFileSync(path.join(root, '.env.local'), 'SECRET=do-not-bundle');
}

/** Create a global home with a registry row for `projectRoot`. */
function seedGlobalHome(home: string, projectRoot: string): void {
  fs.mkdirSync(path.join(home, 'worktrees', 'abc'), { recursive: true });
  fs.writeFileSync(path.join(home, 'worktrees', 'abc', 'big.bin'), Buffer.alloc(2048));
  const db = new DatabaseSync(path.join(home, 'cleo.db'));
  db.exec(`CREATE TABLE nexus_project_registry (
    project_id TEXT PRIMARY KEY, project_hash TEXT NOT NULL, project_path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, last_seen TEXT, brain_db_path TEXT, tasks_db_path TEXT)`);
  db.prepare('INSERT INTO nexus_project_registry VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    PROJECT_ID,
    generateProjectHash(projectRoot),
    projectRoot,
    'demo',
    'x',
    `${projectRoot}/.cleo/brain.db`,
    `${projectRoot}/.cleo/tasks.db`,
  );
  db.close();
  const g = new DatabaseSync(path.join(home, 'cleo.db'));
  g.exec(`CREATE TABLE agent_registry_agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, api_key_encrypted TEXT NOT NULL);
    INSERT INTO agent_registry_agents VALUES ('a1', 'worker', 'AGENT-KEY-SECRET-77b1');`);
  g.close();
  fs.writeFileSync(path.join(home, 'global-salt'), crypto.randomBytes(32));
  fs.writeFileSync(path.join(home, 'device-id'), 'dev-1');
  fs.writeFileSync(path.join(home, 'machine-key'), crypto.randomBytes(32));
}

async function archiveEntries(bundle: string): Promise<string[]> {
  const entries: string[] = [];
  await tarList({ file: bundle, onReadEntry: (e) => entries.push(e.path) });
  return entries;
}

describe('legacy store basenames (T13245)', () => {
  it('come from the inventory legacy files and never name the live store', () => {
    for (const name of ['tasks.db', 'brain.db', 'conduit.db']) {
      expect(LEGACY_STORE_BASENAMES.project.has(name), name).toBe(true);
    }
    expect(LEGACY_STORE_BASENAMES.project.has(PRIMARY_STORE_BASENAME)).toBe(false);
    expect(LEGACY_STORE_BASENAMES.global.has(PRIMARY_STORE_BASENAME)).toBe(false);
  });
});

describe('portable bundle v2 (T12318)', () => {
  let tmp: string;
  let projectRoot: string;
  let home: string;
  let configHome: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-t12318-'));
    projectRoot = path.join(tmp, 'src-root', 'demo');
    home = path.join(tmp, 'home');
    configHome = path.join(tmp, 'config');
    fs.mkdirSync(projectRoot, { recursive: true });
    seedProject(projectRoot);
    seedGlobalHome(home, projectRoot);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('T15423 never even measures the global runner tree', () => {
    for (const dir of ['run/jobs', 'other/run', 'runner']) {
      fs.mkdirSync(path.join(home, dir), { recursive: true });
      fs.writeFileSync(path.join(home, dir, 'job.json'), '{}');
    }
    const project = scanSection(home, PROJECT_SECTION_RULES);
    const reads = vi.spyOn(fs, 'readdirSync');
    let local: ReturnType<typeof scanSection>;
    try {
      local = scanSection(home, GLOBAL_HOME_RULES);
      expect(reads.mock.calls.map(([dir]) => dir)).not.toContain(path.join(home, 'run'));
    } finally {
      reads.mockRestore();
    }
    expect(project.files).toContain('run/jobs/job.json');
    expect(local.files).toEqual(expect.arrayContaining(['runner/job.json', 'other/run/job.json']));
    expect(local.files).not.toContain('run/jobs/job.json');
    expect(local.excluded.find((f) => f.relPath === 'run')).toMatchObject({
      sizeComplete: false,
      bytes: 0,
      fileCount: 0,
    });
  });

  it.each([
    'absolute',
    'parent',
    'drive',
    'link-target',
    'link-runtime',
    'link-ancestor',
    'link-collision',
    'link-absolute',
    'link-existing-target',
    'link-real-file',
    'link-machine-key',
    'link-real-directory',
    'file-directory',
    'dot-alias',
    'space-alias',
    'win-device',
    'link-dot',
    'leaf',
    'directory',
    'root',
    'archive-link',
    'database',
  ])('T15423 rejects unsafe %s placement before a single live write', async (variant) => {
    const staging = path.join(tmp, 'stage');
    const dest = path.join(tmp, 'dest');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(staging);
    fs.mkdirSync(dest);
    fs.mkdirSync(outside);
    const sentinel = path.join(outside, 'keep');
    fs.writeFileSync(sentinel, 'local');
    fs.mkdirSync(path.join(home, 'notes'));
    fs.writeFileSync(path.join(home, 'notes', 'keep'), 'restored');
    fs.writeFileSync(path.join(home, 'aaa'), 'must not place');
    const original = path.join(tmp, 'original.tar.gz');
    await exportPortableBundle({
      scope: 'global',
      outputPath: original,
      label: 'safe',
      cleoHome: home,
      configHome,
    });
    await tarExtract({ file: original, cwd: staging });
    const file = path.join(staging, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as PortableBundleManifest;
    const section = manifest.global?.home;
    const entry = section?.files.find((f) => f.relPath === 'notes/keep');
    if (!entry || !section) throw new Error('missing fixture');
    if (variant === 'absolute') entry.relPath = '/run/keep';
    if (variant === 'parent') entry.relPath = '../outside/keep';
    if (variant === 'drive') entry.relPath = 'C:\\run\\keep';
    if (variant === 'link-target')
      section.symlinks.push({ relPath: 'alias', target: '../outside' });
    if (variant === 'link-runtime') section.symlinks.push({ relPath: 'alias', target: 'run/jobs' });
    if (variant === 'dot-alias') entry.relPath = 'run./job.json';
    if (variant === 'space-alias') entry.relPath = 'notes /child';
    if (variant === 'win-device') entry.relPath = 'notes/LpT2.txt';
    if (variant === 'link-dot') section.symlinks.push({ relPath: 'alias', target: 'run./job' });
    if (variant === 'file-directory')
      fs.mkdirSync(path.join(dest, 'notes', 'keep'), { recursive: true });
    if (['link-real-file', 'link-machine-key', 'link-real-directory'].includes(variant)) {
      const relPath = variant === 'link-machine-key' ? 'machine-key' : 'alias';
      if (variant === 'link-real-directory') fs.mkdirSync(path.join(dest, relPath));
      else fs.writeFileSync(path.join(dest, relPath), 'preserve');
      section.symlinks.push({ relPath, target: 'notes/keep' });
    }
    if (variant === 'link-ancestor') section.symlinks.push({ relPath: 'notes', target: 'other' });
    if (variant === 'link-collision')
      section.symlinks.push({ relPath: 'cleo.db', target: 'notes/keep' });
    if (variant === 'link-absolute') section.symlinks.push({ relPath: 'alias', target: outside });
    if (variant === 'link-existing-target') {
      fs.symlinkSync(outside, path.join(dest, 'elsewhere'));
      section.symlinks.push({ relPath: 'alias', target: 'elsewhere/keep' });
    }
    if (variant === 'directory') fs.symlinkSync(outside, path.join(dest, 'notes'));
    if (variant === 'leaf') {
      fs.mkdirSync(path.join(dest, 'notes'));
      fs.symlinkSync(sentinel, path.join(dest, 'notes', 'keep'));
    }
    if (variant === 'root') {
      fs.rmdirSync(dest);
      fs.symlinkSync(outside, dest);
    }
    if (variant === 'database') fs.symlinkSync(sentinel, path.join(dest, 'cleo.db'));
    if (variant === 'archive-link') {
      fs.unlinkSync(path.join(staging, entry.bundlePath));
      fs.writeFileSync(path.join(staging, 'copy'), 'restored');
      fs.symlinkSync(
        path.relative(path.dirname(entry.bundlePath), 'copy'),
        path.join(staging, entry.bundlePath),
      );
    }
    manifest.integrity.manifestHash = computeManifestHash(manifest);
    fs.writeFileSync(file, JSON.stringify(manifest));
    const bundlePath = path.join(tmp, 'restore.tar.gz');
    await tarCreate({ gzip: true, file: bundlePath, cwd: staging }, [
      'manifest.json',
      ...fs.readdirSync(staging).filter((n) => n !== 'manifest.json'),
    ]);
    await expect(
      importPortableBundle({
        bundlePath,
        cwd: '/',
        cleoHome: dest,
        configHome: path.join(tmp, 'dest-config'),
        force: true,
      }),
    ).rejects.toMatchObject({ code: 'E_BUNDLE_INTEGRITY' });
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('local');
    expect(fs.existsSync(path.join(dest, 'aaa'))).toBe(false);
    if (variant === 'link-machine-key')
      expect(fs.readFileSync(path.join(dest, 'machine-key'), 'utf8')).toBe('preserve');
    if (variant === 'link-real-file')
      expect(fs.readFileSync(path.join(dest, 'alias'), 'utf8')).toBe('preserve');
  });

  it('T15423 cleans an interrupted copy without replacing the destination', async () => {
    const dest = path.join(tmp, 'dest');
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'marker'), 'before');
    fs.writeFileSync(path.join(home, 'marker'), 'after');
    const bundlePath = path.join(tmp, 'global.tar.gz');
    await exportPortableBundle({
      scope: 'global',
      outputPath: bundlePath,
      label: 'temp',
      cleoHome: home,
      configHome,
    });
    const copy = fs.copyFileSync;
    const spy = vi.spyOn(fs, 'copyFileSync').mockImplementation((src, dst, mode) => {
      if (path.dirname(String(dst)) === dest && path.basename(String(src)) === 'marker') {
        fs.writeFileSync(dst, 'partial', { flag: 'wx' });
        throw new Error('interrupted');
      }
      copy(src, dst, mode);
    });
    try {
      await expect(
        importPortableBundle({ bundlePath, cwd: '/', cleoHome: dest, configHome, force: true }),
      ).rejects.toThrow('interrupted');
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(path.join(dest, 'marker'), 'utf8')).toBe('before');
    expect(fs.readdirSync(dest).filter((n) => n.startsWith('.import-'))).toEqual([]);
  });

  it('T15423 a verified legacy bundle cannot place global runner files, databases or links', async () => {
    const staging = path.join(tmp, 'staging');
    const dest = path.join(tmp, 'dest');
    const original = path.join(tmp, 'out', 'global.tar.gz');
    fs.mkdirSync(staging);
    fs.mkdirSync(path.join(home, 'old'));
    fs.writeFileSync(path.join(home, 'old', 'job.json'), 'source');
    // Named warm.token only in the manifest below: the export leaves a token file out (T16873).
    fs.writeFileSync(path.join(home, 'old', 'warm.txt'), 'fixture');
    const db = new DatabaseSync(path.join(home, 'old', 'local.db'));
    db.exec('CREATE TABLE transient (id TEXT)');
    db.close();
    await exportPortableBundle({
      scope: 'global',
      outputPath: original,
      label: 'global',
      cleoHome: home,
      configHome,
    });
    await tarExtract({ file: original, cwd: staging });
    const file = path.join(staging, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as PortableBundleManifest;
    const section = manifest.global?.home;
    if (!section) throw new Error('missing home');
    // Older snapshots named these destinations under run/. Keep the archived bytes intact.
    for (const entry of [...section.files, ...section.databases]) {
      entry.relPath = entry.relPath.replace(/^old\//, 'run/');
      if (entry.relPath === 'run/warm.txt') entry.relPath = 'RUN/warm.token';
    }
    section.symlinks.push({ relPath: 'run/link', target: 'job.json' });
    manifest.integrity.manifestHash = computeManifestHash(manifest);
    fs.writeFileSync(file, JSON.stringify(manifest));
    const bundlePath = path.join(tmp, 'legacy.tar.gz');
    await tarCreate({ gzip: true, file: bundlePath, cwd: staging }, [
      'manifest.json',
      ...fs.readdirSync(staging).filter((name) => name !== 'manifest.json'),
    ]);
    fs.mkdirSync(path.join(dest, 'run'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'run', 'job.json'), 'local');
    const result = await importPortableBundle({
      bundlePath,
      cwd: '/',
      cleoHome: dest,
      configHome: path.join(tmp, 'dest-config'),
      force: true,
    });
    expect(fs.readFileSync(path.join(dest, 'run', 'job.json'), 'utf8')).toBe('local');
    expect(fs.readdirSync(path.join(dest, 'run'))).toEqual(['job.json']);
    const skipped = result.sections.find((s) => s.kind === 'global-home')?.hashSkipped;
    expect(skipped).toEqual(expect.arrayContaining(['run/job.json', 'run/local.db']));
    if (fs.existsSync(path.join(dest, 'RUN', 'job.json')))
      expect(skipped).toContain('RUN/warm.token');
    else expect(fs.readFileSync(path.join(dest, 'RUN', 'warm.token'), 'utf8')).toBe('fixture');
  });

  it('no bundle carries what agents saved or a goal, not even in an old copy of the store; a local safety copy does (T16694)', async () => {
    const cleo = path.join(projectRoot, '.cleo');
    for (const name of ['cleo.db', 'tasks.db']) {
      const db = new DatabaseSync(path.join(cleo, name));
      db.exec(`CREATE TABLE tasks_saved_records (id TEXT PRIMARY KEY, text TEXT);
        INSERT INTO tasks_saved_records VALUES ('s1', 'PRIVATE-SAVED-TEXT');
        CREATE TABLE tasks_goal (idempotency_key TEXT PRIMARY KEY, intent TEXT);
        INSERT INTO tasks_goal VALUES ('g1', 'PRIVATE-SAVED-TEXT');
        CREATE TABLE tasks_goal_file (id TEXT PRIMARY KEY, body BLOB);
        INSERT INTO tasks_goal_file VALUES ('g1/ledger#0', CAST('PRIVATE-SAVED-TEXT' AS BLOB));
        CREATE TABLE tasks_goal_wait (wait_id TEXT PRIMARY KEY, descriptor BLOB);
        INSERT INTO tasks_goal_wait VALUES ('w1', CAST('PRIVATE-SAVED-TEXT' AS BLOB));
        CREATE TABLE tasks_goal_wait_outcome (event_id TEXT PRIMARY KEY, payload BLOB);
        INSERT INTO tasks_goal_wait_outcome VALUES ('e1', CAST('PRIVATE-SAVED-TEXT' AS BLOB));
        CREATE TABLE _sync_op (tbl TEXT, body TEXT);
        INSERT INTO _sync_op VALUES ('tasks_saved_records', 'PRIVATE-SAVED-TEXT'), ('tasks_tasks', 'kept');
        CREATE TABLE _sync_row_undo (tbl TEXT, kept_json TEXT);
        INSERT INTO _sync_row_undo VALUES ('tasks_saved_records', 'PRIVATE-SAVED-TEXT');
        CREATE TABLE _sync_inbox (txn_json TEXT);
        INSERT INTO _sync_inbox VALUES ('{"txn":"r:1","ops":[{"t":"tasks_saved_records","a":{"text":"PRIVATE-SAVED-TEXT"}},{"t":"tasks_tasks","a":{"n":1.50}}]}'),
          ('not json');`);
      db.close();
    }
    for (const folder of ['goals', 'goals-archive']) {
      fs.mkdirSync(path.join(cleo, folder, 'g1'), { recursive: true });
      fs.writeFileSync(path.join(cleo, folder, 'g1', 'ledger.jsonl'), 'PRIVATE-SAVED-TEXT');
    }
    const databases = async (sharesIdentity: boolean): Promise<string[]> => {
      const label = sharesIdentity ? 'shared' : 'safety';
      const outputPath = path.join(tmp, `${label}.tar.gz`);
      const cwd = path.join(tmp, label);
      fs.mkdirSync(cwd);
      await exportPortableBundle({
        ...{ scope: 'project', projectRoot, outputPath, label, cleoHome: home, configHome },
        sharesIdentity,
      });
      await tarExtract({ file: outputPath, cwd });
      return fs
        .readdirSync(cwd, { recursive: true, encoding: 'utf8' })
        .filter((f) => /(?:cleo|tasks)\.db$/.test(f))
        .map((f) => path.join(cwd, f));
    };
    const shared = await databases(true);
    expect((await archiveEntries(path.join(tmp, 'shared.tar.gz'))).join('\n')).not.toContain(
      'goals',
    );
    expect(shared.map((f) => path.basename(f)).sort()).toEqual(['cleo.db', 'tasks.db']);
    for (const file of shared) {
      expect(fs.readFileSync(file).includes('PRIVATE-SAVED-TEXT'), file).toBe(false);
      const db = new DatabaseSync(file, { readOnly: true });
      expect(db.prepare('SELECT * FROM _sync_op').all()).toEqual([
        { tbl: 'tasks_tasks', body: 'kept' },
      ]);
      expect(db.prepare('SELECT txn_json AS t FROM _sync_inbox').all()).toEqual([
        { t: '{"txn":"r:1","ops":[{"t":"tasks_tasks","a":{"n":1.50}}]}' },
        { t: 'not json' },
      ]);
      db.close();
    }
    const safety = await databases(false);
    const kept = (await archiveEntries(path.join(tmp, 'safety.tar.gz'))).join('\n');
    for (const folder of ['goals', 'goals-archive']) {
      expect(kept).toContain(`/cleo/${folder}/g1/ledger.jsonl`);
    }
    for (const file of safety) {
      expect(fs.readFileSync(file).includes('PRIVATE-SAVED-TEXT'), file).toBe(true);
    }
  });

  it('project scope captures the live cleo.db and round-trips losslessly into a new root', async () => {
    const bundle = path.join(tmp, 'out', 'p.cleobundle.tar.gz');
    const exported = await exportPortableBundle({
      scope: 'project',
      projectRoot,
      outputPath: bundle,
      label: 'p',
      cleoHome: home,
      configHome,
    });
    const section = exported.sections[0];
    expect(section?.keyCounts).toMatchObject({ tasks_tasks: 25, brain_observations: 1 });
    expect(section?.excluded.map((e) => e.relPath)).toContain('backups');
    expect(section?.excluded.find((e) => e.relPath === 'backups')?.bytes).toBe(4096);
    expect(section?.requiresReentry).toEqual([
      expect.objectContaining({
        relPath: 'cleo.db',
        table: 'tasks_sessions',
        columns: ['owner_auth_token'],
        rows: 1,
      }),
      expect.objectContaining({ relPath: 'keys/cleo-identity.json' }),
    ]);
    expect(exported.secretsIncluded).toBe(false);
    // ADR-093: memories always travel, and the result says they are unprotected.
    expect(exported.memory).toMatchObject({
      included: true,
      encrypted: false,
      counts: { brain_observations: 1 },
    });
    expect(exported.memory.notice).toContain('PLAIN TEXT');

    const entries = await archiveEntries(bundle);
    expect(entries[0]).toBe('manifest.json');
    expect(entries.some((e) => e.endsWith('/cleo/cleo.db'))).toBe(true);
    expect(entries.some((e) => e.includes('keys/'))).toBe(false);
    expect(entries.some((e) => e.includes('.env'))).toBe(false);
    expect(entries.some((e) => e.includes('backups/'))).toBe(false);

    const target = path.join(tmp, 'dest-root', 'moved');
    const imported = await importPortableBundle({
      bundlePath: bundle,
      cwd: '/',
      target,
      cleoHome: path.join(tmp, 'home-dest'),
      configHome: path.join(tmp, 'config-dest'),
    });
    expect(imported.lossless).toBe(true);
    const proj = imported.sections[0];
    expect(proj?.mismatches).toEqual([]);
    expect(proj?.hashMismatches).toEqual([]);
    // T12557: project-info.json is no longer rewritten on relocation (its
    // projectHash is a write-once identity key), so its bytes are verified too.
    expect(proj?.hashesCompared).toBe(3); // agent-outputs/note.md + tasks.db + project-info.json
    expect(proj?.hashSkipped.sort()).toEqual(['cleo.db', 'config.json']);
    expect(proj?.keyCounts.find((k) => k.table === 'tasks_tasks')).toEqual({
      table: 'tasks_tasks',
      expected: 25,
      actual: 25,
    });

    // structural path rewritten; historical narrative left and reported
    const db = new DatabaseSync(path.join(target, '.cleo', 'cleo.db'), { readOnly: true });
    const a1 = db.prepare("SELECT attachment_json AS j FROM attachments WHERE id='A1'").get() as {
      j: string;
    };
    const o1 = db.prepare("SELECT narrative AS n FROM brain_observations WHERE id='O1'").get() as {
      n: string;
    };
    db.close();
    expect(JSON.parse(a1.j).path).toBe(`${target}/docs/spec.md`);
    // credential cleared, row kept
    const sess = new DatabaseSync(path.join(target, '.cleo', 'cleo.db'), { readOnly: true });
    const tokens = sess
      .prepare('SELECT id, owner_auth_token AS t FROM tasks_sessions ORDER BY id')
      .all() as Array<{ id: string; t: string | null }>;
    sess.close();
    expect(tokens).toEqual([
      { id: 'S1', t: null },
      { id: 'S2', t: null },
    ]);
    expect(o1.n).toContain(projectRoot);
    const reloc = proj?.relocation;
    expect(reloc?.leftUnderOldRoot.map((f) => f.location)).toContain(
      'cleo.db:brain_observations.narrative',
    );
    expect(reloc?.leftOutsideRoot.map((f) => f.example)).toContain('/elsewhere/outside.md');
    // docs/spec.md was never restored at the new root, so the rewrite is flagged
    expect(reloc?.rewrittenTargetMissing.map((f) => f.example)).toEqual([`${target}/docs/spec.md`]);

    const info = JSON.parse(
      fs.readFileSync(path.join(target, '.cleo', 'project-info.json'), 'utf-8'),
    ) as { projectId: string; projectHash: string };
    expect(info.projectId).toBe(PROJECT_ID);
    // T12557: projectHash is a write-once identity key; relocation keeps it.
    expect(info.projectHash).toBe(generateProjectHash(projectRoot));
    const config = JSON.parse(
      fs.readFileSync(path.join(target, '.cleo', 'config.json'), 'utf-8'),
    ) as { worktreeRoot: string };
    expect(config.worktreeRoot).toBe(`${target}/wt`);
    expect(fs.readlinkSync(path.join(target, '.cleo', 'latest-note.md'))).toBe(
      'agent-outputs/note.md',
    );
    expect(fs.existsSync(path.join(target, '.cleo', 'tasks.db'))).toBe(true);
    expect(fs.existsSync(path.join(target, '.cleo', 'keys'))).toBe(false);
  });

  it('fails loudly when neither the primary store nor a legacy store exists', async () => {
    fs.rmSync(path.join(projectRoot, '.cleo', 'cleo.db'));
    fs.rmSync(path.join(projectRoot, '.cleo', 'tasks.db'));
    const err = await exportPortableBundle({
      scope: 'project',
      projectRoot,
      outputPath: path.join(tmp, 'out', 'x.cleobundle.tar.gz'),
      label: 'x',
      cleoHome: home,
      configHome,
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(PortableBundleError);
    expect((err as PortableBundleError).code).toBe('E_PRIMARY_STORE_MISSING');
    expect(fs.existsSync(path.join(tmp, 'out', 'x.cleobundle.tar.gz'))).toBe(false);
  });

  it('preserves and reports data that exists only in legacy stores', async () => {
    // Empty-shell cleo.db (the measured 2026-08-12 case) beside a populated legacy tasks.db.
    const cleo = path.join(projectRoot, '.cleo');
    const shell = new DatabaseSync(path.join(cleo, 'cleo.db'));
    shell.exec(
      'DELETE FROM tasks_tasks; CREATE TABLE tasks (id INTEGER); INSERT INTO tasks VALUES (1), (2);',
    );
    shell.close();
    const legacy = new DatabaseSync(path.join(cleo, 'tasks.db'));
    legacy.exec('INSERT INTO tasks VALUES (2), (3);');
    legacy.close();
    const brain = new DatabaseSync(path.join(cleo, 'brain.db'));
    brain.exec(
      'CREATE TABLE brain_observations (id TEXT); INSERT INTO brain_observations VALUES (1),(2),(3);',
    );
    brain.close();

    const bundle = path.join(tmp, 'out', 'legacy.cleobundle.tar.gz');
    const exported = await exportPortableBundle({
      scope: 'project',
      projectRoot,
      outputPath: bundle,
      label: 'legacy',
      cleoHome: home,
      configHome,
    });
    expect(exported.sections[0]?.unmigratedLegacyData).toEqual({
      detected: true,
      evidence: [
        {
          database: 'brain.db',
          table: 'brain_observations',
          legacyRows: 3,
          primaryTable: 'brain_observations',
          primaryRows: 1,
        },
        {
          database: 'tasks.db',
          table: 'tasks',
          legacyRows: 3,
          primaryTable: 'tasks_tasks',
          primaryRows: 0,
          primaryUnprefixedRows: 2,
        },
      ],
    });
    let registerCalls = 0;
    const imported = await importPortableBundle({
      bundlePath: bundle,
      cwd: '/',
      target: path.join(tmp, 'legacy-dest'),
      cleoHome: path.join(tmp, 'home-dest'),
      registerProject: async () => {
        registerCalls += 1;
        return { status: 'registered', detail: 'should not be called' };
      },
    });
    expect(registerCalls).toBe(0);
    expect(imported.sections[0]?.registry?.status).toBe('skipped');
    expect(imported.lossless).toBe(true);
    expect(imported.sections[0]?.unmigratedLegacyData?.detected).toBe(true);
    const restored = new DatabaseSync(path.join(tmp, 'legacy-dest', '.cleo', 'tasks.db'), {
      readOnly: true,
    });
    const n = restored.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number };
    restored.close();
    expect(n.c).toBe(3);

    // No cleo.db at all: the legacy stores alone are exported, not a failure.
    fs.rmSync(path.join(cleo, 'cleo.db'));
    const onlyLegacy = await exportPortableBundle({
      scope: 'project',
      projectRoot,
      outputPath: path.join(tmp, 'out', 'only-legacy.cleobundle.tar.gz'),
      label: 'only-legacy',
      cleoHome: home,
      configHome,
    });
    expect(onlyLegacy.sections[0]?.unmigratedLegacyData?.detected).toBe(true);
  });

  it('refuses to overwrite live data without force', async () => {
    const bundle = path.join(tmp, 'out', 'p.cleobundle.tar.gz');
    await exportPortableBundle({
      scope: 'project',
      projectRoot,
      outputPath: bundle,
      label: 'p',
      cleoHome: home,
      configHome,
    });
    const err = await importPortableBundle({
      bundlePath: bundle,
      cwd: '/',
      target: projectRoot,
      cleoHome: path.join(tmp, 'home-dest'),
    }).catch((e: Error) => e);
    expect((err as PortableBundleError).code).toBe('E_DATA_EXISTS');
  });

  it('machine scope re-registers moved projects via --map (even without a projectId in project-info)', async () => {
    // Many real projects predate project-info.projectId; the registry row must still move.
    const infoPath = path.join(projectRoot, '.cleo', 'project-info.json');
    fs.writeFileSync(infoPath, JSON.stringify({ name: 'demo' }));
    const bundle = path.join(tmp, 'out', 'm.cleobundle.tar.gz');
    const exported = await exportPortableBundle({
      scope: 'machine',
      outputPath: bundle,
      label: 'm',
      cleoHome: home,
      configHome,
      isTempPath: (p) => p.includes('fixture-temp'),
    });
    expect(exported.machine).toEqual({ registered: 1, included: 1, skippedByReason: {} });
    expect(exported.sections.find((s) => s.kind === 'global-home')?.excluded).toContainEqual(
      expect.objectContaining({ relPath: 'worktrees', bytes: 2048 }),
    );

    const newPrefix = path.join(tmp, 'new-machine');
    const destHome = path.join(tmp, 'home-dest');
    const imported = await importPortableBundle({
      bundlePath: bundle,
      cwd: '/',
      maps: [{ from: path.join(tmp, 'src-root'), to: newPrefix }],
      cleoHome: destHome,
      configHome: path.join(tmp, 'config-dest'),
    });
    expect(imported.lossless).toBe(true);
    const proj = imported.sections.find((s) => s.kind === 'project');
    expect(proj?.destinationRoot).toBe(path.join(newPrefix, 'demo'));
    expect(proj?.registry?.status).toBe('updated');
    expect(proj?.projectId).toBe(PROJECT_ID);

    const db = new DatabaseSync(path.join(destHome, 'cleo.db'), { readOnly: true });
    const row = db
      .prepare('SELECT project_path AS p, project_hash AS h FROM nexus_project_registry')
      .get() as { p: string; h: string };
    db.close();
    expect(row.p).toBe(path.join(newPrefix, 'demo'));
    expect(row.h).toBe(generateProjectHash(path.join(newPrefix, 'demo')));
    expect(
      imported.requiresReentry.map((s) => `${s.relPath}${s.table ? `#${s.table}` : ''}`).sort(),
    ).toEqual([
      'cleo.db#agent_registry_agents',
      'cleo.db#tasks_sessions',
      'global-salt',
      'keys/cleo-identity.json',
    ]);
    expect(fs.existsSync(path.join(destHome, 'global-salt'))).toBe(false);
    expect(fs.existsSync(path.join(destHome, 'worktrees'))).toBe(false);
  });

  it('an unencrypted bundle redacts secrets from the change journal: no deleted token survives in it (T12535)', async () => {
    // What capture leaves after an approval holding a resume token was changed
    // and deleted offline: the journal images hold the token.
    const TOKEN = 'RESUME-TOKEN-SECRET-5c1d';
    const img = `{"approval_id":"ap1","token":"${TOKEN}"}`;
    const live = new DatabaseSync(path.join(projectRoot, '.cleo', 'cleo.db'));
    live.exec(`
      CREATE TABLE _sync_capture (seq INTEGER PRIMARY KEY, tbl TEXT, op TEXT, img TEXT);
      CREATE TABLE _sync_undo (seq INTEGER PRIMARY KEY, tbl TEXT, op TEXT, before_full TEXT, after_full TEXT);
      CREATE TABLE _sync_row_undo (txn TEXT, idx INTEGER, tbl TEXT, values_json TEXT, PRIMARY KEY (txn, idx));
      CREATE TABLE _sync_quarantine (seq INTEGER PRIMARY KEY, tbl TEXT, img TEXT);
    `);
    live
      .prepare("INSERT INTO _sync_capture VALUES (1, 'tasks_playbook_approvals', 'U', ?)")
      .run(`{"token":["${TOKEN}","x"]}`);
    live
      .prepare("INSERT INTO _sync_undo VALUES (1, 'tasks_playbook_approvals', 'D', ?, NULL)")
      .run(img);
    live
      .prepare("INSERT INTO _sync_row_undo VALUES ('r:1', 0, 'tasks_playbook_approvals', ?)")
      .run(img);
    live.prepare("INSERT INTO _sync_quarantine VALUES (1, 'tasks_playbook_approvals', ?)").run(img);
    live.close();
    const exportAndUnpack = async (input: { sharesIdentity?: boolean }) => {
      const bundle = path.join(tmp, 'out', `j-${crypto.randomUUID()}.cleobundle.tar.gz`);
      await exportPortableBundle({
        scope: 'project',
        projectRoot,
        outputPath: bundle,
        label: 'j',
        cleoHome: home,
        configHome,
        ...input,
      });
      const unpacked = fs.mkdtempSync(path.join(tmp, 'unpacked-'));
      await tarExtract({ file: bundle, cwd: unpacked });
      return fs
        .readdirSync(unpacked, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => path.join(f.parentPath, f.name));
    };
    const hits = (files: string[]) =>
      files.filter((f) => fs.readFileSync(f).includes(TOKEN)).length;
    const shared = await exportAndUnpack({});
    expect(hits(shared)).toBe(0);
    // The journal rows travel, only the secret is gone: a moved store still
    // reconciles its unsent changes.
    const shipped = new DatabaseSync(shared.find((f) => f.endsWith('/cleo.db')) ?? '');
    expect(shipped.prepare('SELECT img FROM _sync_capture').get()).toEqual({ img: '{}' });
    expect(shipped.prepare('SELECT values_json FROM _sync_row_undo').get()).toEqual({
      values_json: '{"approval_id":"ap1"}',
    });
    shipped.close();
    // A local safety bundle keeps the journal whole: rolling a restore back
    // rewinds exactly as before.
    expect(hits(await exportAndUnpack({ sharesIdentity: false }))).toBeGreaterThan(0);
  });

  it('encrypted bundles carry secrets and reject a wrong passphrase', async () => {
    const bundle = path.join(tmp, 'out', 'g.enc.cleobundle.tar.gz');
    const exported = await exportPortableBundle({
      scope: 'global',
      outputPath: bundle,
      label: 'g',
      encrypt: true,
      passphrase: 'correct horse',
      cleoHome: home,
      configHome,
    });
    expect(exported.secretsIncluded).toBe(true);
    const wrong = await importPortableBundle({
      bundlePath: bundle,
      cwd: '/',
      passphrase: 'wrong',
      cleoHome: path.join(tmp, 'home-dest'),
    }).catch((e: Error) => e);
    expect((wrong as PortableBundleError).code).toBe('E_BUNDLE_DECRYPT');
    expect(fs.existsSync(path.join(tmp, 'home-dest', 'cleo.db'))).toBe(false);

    const ok = await importPortableBundle({
      bundlePath: bundle,
      cwd: '/',
      passphrase: 'correct horse',
      cleoHome: path.join(tmp, 'home-dest'),
      configHome: path.join(tmp, 'config-dest'),
    });
    expect(ok.lossless).toBe(true);
    expect(ok.requiresReentry).toEqual([]);
    // machine-key is device-bound: never exported, not even encrypted (T12326).
    expect(fs.existsSync(path.join(tmp, 'home-dest', 'machine-key'))).toBe(false);
    expect(
      exported.sections.find((s) => s.kind === 'global-home')?.excluded.map((e) => e.relPath),
    ).toContain('machine-key');
    const agents = new DatabaseSync(path.join(tmp, 'home-dest', 'cleo.db'), { readOnly: true });
    const key = agents
      .prepare('SELECT api_key_encrypted AS k FROM agent_registry_agents')
      .get() as {
      k: string;
    };
    agents.close();
    expect(key.k).toBe('AGENT-KEY-SECRET-77b1');
    expect(fs.readFileSync(path.join(tmp, 'home-dest', 'global-salt'))).toEqual(
      fs.readFileSync(path.join(home, 'global-salt')),
    );
  });

  it('a plain import of a bundle carrying the vault credential sidecar never leaves it in the placed store (T13545)', async () => {
    const bundle = path.join(tmp, 'out', 'sidecar.cleobundle.tar.gz');
    let sealed = 0;
    await exportPortableBundle({
      scope: 'global',
      outputPath: bundle,
      label: 'sidecar',
      cleoHome: home,
      configHome,
      sealCredentials: async () => {
        sealed++;
        return [{ tbl: 'accounts', uid: 'acct-uid', col: 'secret_enc', sealed: 'c2VhbGVk' }];
      },
    });
    expect(sealed).toBe(1);
    const destHome = path.join(tmp, 'home-dest');
    const imported = await importPortableBundle({
      bundlePath: bundle,
      cwd: '/',
      cleoHome: destHome,
      configHome: path.join(tmp, 'config-dest'),
    });
    expect(imported.lossless).toBe(true);
    const placed = new DatabaseSync(path.join(destHome, 'cleo.db'), { readOnly: true });
    const sidecar = placed
      .prepare("SELECT name FROM sqlite_master WHERE name = '_vault_sealed_credentials'")
      .all();
    placed.close();
    expect(sidecar).toEqual([]);
  });

  it('detects a row-count mismatch and a tampered manifest', async () => {
    const bundle = path.join(tmp, 'out', 'p.cleobundle.tar.gz');
    await exportPortableBundle({
      scope: 'project',
      projectRoot,
      outputPath: bundle,
      label: 'p',
      cleoHome: home,
      configHome,
    });
    const unpacked = path.join(tmp, 'unpacked');
    fs.mkdirSync(unpacked);
    await tarExtract({ file: bundle, cwd: unpacked });
    const manifestPath = path.join(unpacked, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as PortableBundleManifest;
    const primary = manifest.projects[0]?.databases.find((d) => d.role === 'primary');
    if (!primary) throw new Error('fixture has no primary store');
    primary.rowCounts['tasks_tasks'] = 26;
    const repack = async (name: string): Promise<string> => {
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      const out = path.join(tmp, 'out', name);
      const files = fs.readdirSync(unpacked, { recursive: true, withFileTypes: true });
      await tarCreate({ gzip: true, file: out, cwd: unpacked }, [
        'manifest.json',
        ...files
          .filter((f) => f.isFile() && f.name !== 'manifest.json')
          .map((f) => path.relative(unpacked, path.join(f.parentPath, f.name))),
      ]);
      return out;
    };

    // Tampered without re-hashing: rejected before anything is placed.
    const tampered = await repack('tampered.cleobundle.tar.gz');
    const err = await importPortableBundle({
      bundlePath: tampered,
      cwd: '/',
      target: path.join(tmp, 'dest-a'),
      cleoHome: path.join(tmp, 'home-dest'),
    }).catch((e: Error) => e);
    expect((err as PortableBundleError).code).toBe('E_BUNDLE_INTEGRITY');
    expect(fs.existsSync(path.join(tmp, 'dest-a'))).toBe(false);

    // Consistently re-hashed: placed, then the re-count exposes the mismatch.
    manifest.integrity.manifestHash = computeManifestHash(manifest);
    const rehashed = await repack('rehashed.cleobundle.tar.gz');
    const result = await importPortableBundle({
      bundlePath: rehashed,
      cwd: '/',
      target: path.join(tmp, 'dest-b'),
      cleoHome: path.join(tmp, 'home-dest'),
    });
    expect(result.lossless).toBe(false);
    expect(result.sections[0]?.mismatches).toEqual([
      { database: 'cleo.db', table: 'tasks_tasks', expected: 26, actual: 25 },
    ]);
  });

  it('an unencrypted bundle carries no credential bytes, only a requiresReentry list', async () => {
    const bundle = path.join(tmp, 'out', 'plain.cleobundle.tar.gz');
    const exported = await exportPortableBundle({
      scope: 'all',
      projectRoot,
      outputPath: bundle,
      label: 'plain',
      cleoHome: home,
      configHome,
    });
    const reentry = exported.sections.flatMap((s) => s.requiresReentry);
    expect(reentry).toContainEqual(
      expect.objectContaining({
        relPath: 'cleo.db',
        table: 'agent_registry_agents',
        columns: ['api_key_encrypted'],
        rows: 1,
      }),
    );
    const unpacked = path.join(tmp, 'plain-unpacked');
    fs.mkdirSync(unpacked);
    await tarExtract({ file: bundle, cwd: unpacked });
    const everything = fs
      .readdirSync(unpacked, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => fs.readFileSync(path.join(f.parentPath, f.name)).toString('latin1'))
      .join('');
    expect(everything).not.toContain('AGENT-KEY-SECRET-77b1');
    expect(everything).not.toContain('OWNER-TOKEN-SECRET-9f3a');
    expect(everything).toContain('edited'); // memory text is present in plain text (ADR-093)
  });

  describe('login files (T16873)', () => {
    const LOGIN = 'LOGIN-VALUE-4c1d9e77a0b2';
    const write = (root: string, rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text, { mode: 0o600 });
    };
    const exportAll = (name: string, extra: { encrypt?: boolean; sharesIdentity?: boolean } = {}) =>
      exportPortableBundle({
        scope: 'all',
        projectRoot,
        outputPath: path.join(tmp, 'out', `${name}.cleobundle.tar.gz`),
        label: name,
        cleoHome: home,
        configHome,
        ...(extra.encrypt ? { encrypt: true, passphrase: 'correct horse battery' } : {}),
        ...(extra.sharesIdentity === false ? { sharesIdentity: false } : {}),
      });

    it('a bundle holds no login file that CLEO or a copied checkout leaves in its folders', async () => {
      const cleo = path.join(projectRoot, '.cleo');
      const json = JSON.stringify({ tokens: { api: { accessToken: LOGIN, refreshToken: LOGIN } } });
      for (const rel of [
        'nexus-harness-tokens.json',
        'nexus-credentials.json',
        'llm-credentials.json',
        'decide-credentials.json',
        'google_oauth.json',
      ])
        write(home, rel, json);
      for (const rel of ['gateway.token', 'anthropic-key']) write(home, rel, LOGIN);
      write(home, 'config.json.bak.2026-12-29T03-15-23-585Z', json);
      write(home, 'worktree-quarantine/w1/.env.local', `API_TOKEN=${LOGIN}\n`);
      write(home, 'worktree-quarantine/w1/.cleo/audit/.audit-secret', LOGIN);
      write(home, 'old/warm.token', LOGIN);
      write(cleo, 'review-secrets/ses_1.secret', LOGIN);
      write(cleo, 'audit/.audit-secret', LOGIN);
      write(cleo, 'config.json.pre-migration-bak', json);
      write(cleo, 'scratch/.env', `API_TOKEN=${LOGIN}\n`);
      // What only looks like one stays in: an example, and a document that shows a key.
      write(cleo, 'scratch/.env.example', 'API_TOKEN=\n');
      write(
        cleo,
        'attachments/sha256/ab/cd.json',
        JSON.stringify({ apiKey: 'shown-in-a-document' }),
      );

      const { bundlePath } = await exportAll('logins');

      const unpacked = path.join(tmp, 'logins-unpacked');
      fs.mkdirSync(unpacked);
      await tarExtract({ file: bundlePath, cwd: unpacked });
      const files = fs
        .readdirSync(unpacked, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => path.join(f.parentPath, f.name));
      expect(files.filter((f) => fs.readFileSync(f).includes(LOGIN))).toEqual([]);
      expect(files.some((f) => f.endsWith('scratch/.env.example'))).toBe(true);
      expect(files.some((f) => f.endsWith('sha256/ab/cd.json'))).toBe(true);
    });

    it('a file whose content is a login stays out and is named, never what it holds; the bundle is made', async () => {
      write(home, 'partner-link.json', JSON.stringify({ a: [{ clientSecret: LOGIN }] }));
      write(home, 'deep/er/signer', `-----BEGIN PRIVATE KEY-----\n${LOGIN}\n`);
      write(home, 'deep/vars', `# x\nexport API_KEY="${LOGIN}"\n`);
      write(home, 'deep/.npmrc', `//registry.example/:_authToken=${LOGIN}\n`);
      write(
        home,
        'deep/plain.json',
        JSON.stringify({ tokenCount: 'x'.repeat(20), apiKey: '$KEY' }),
      );
      const named = ['deep/.npmrc', 'deep/er/signer', 'deep/vars', 'partner-link.json'];

      const plain = await exportAll('content');
      const reentry = plain.sections.flatMap((s) => s.requiresReentry);
      expect(reentry.map((r) => r.relPath)).toEqual(expect.arrayContaining(named));
      expect(JSON.stringify(reentry)).not.toContain(LOGIN);
      const inside = async (bundle: string) =>
        (await archiveEntries(bundle)).map((e) => e.replace('global/home/', ''));
      const entries = await inside(plain.bundlePath);
      expect(entries.filter((e) => named.includes(e))).toEqual([]);
      expect(entries).toContain('deep/plain.json');
      // The local copy before a restore keeps them: undoing the restore needs every file.
      const safety = await exportAll('safety', { sharesIdentity: false });
      expect(await inside(safety.bundlePath)).toEqual(expect.arrayContaining(named));
    });

    it('a file that became a login with the same size and time as before stays out too', async () => {
      const text = (value: string) => JSON.stringify({ apiKey: value.padEnd(30, 'x') });
      const file = path.join(home, 'swap.json');
      const when = new Date('2026-12-01T00:00:00Z');
      write(home, 'swap.json', text('$NAME'));
      fs.utimesSync(file, when, when);
      const before = await exportAll('before');
      expect((await archiveEntries(before.bundlePath)).some((e) => e.endsWith('swap.json'))).toBe(
        true,
      );
      write(home, 'swap.json', text(LOGIN));
      fs.utimesSync(file, when, when);
      const after = await exportAll('after');
      expect((await archiveEntries(after.bundlePath)).some((e) => e.endsWith('swap.json'))).toBe(
        false,
      );
    });

    it('a login in a file that a restore needs stops the bundle', async () => {
      write(
        path.join(projectRoot, '.cleo'),
        'config.json',
        JSON.stringify({ llm: { apiKey: LOGIN } }),
      );
      const refused = await exportAll('stop').catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(PortableBundleError);
      const error = refused as PortableBundleError;
      expect(error.code).toBe('E_LOGIN_IN_NEEDED_FILE');
      expect(error.message).toContain('config.json');
      expect(error.message).not.toContain(LOGIN);
      expect(fs.existsSync(path.join(tmp, 'out', 'stop.cleobundle.tar.gz'))).toBe(false);
    });
  });

  it('classifies temp and fixture paths', () => {
    expect(isTempProjectPath(path.join(os.tmpdir(), 'x'))).toBe(true);
    expect(isTempProjectPath(path.join(os.homedir(), '.temp', 'y'))).toBe(true);
    expect(isTempProjectPath('/srv/code/vitest-run-1/project')).toBe(true);
    expect(isTempProjectPath('/srv/code/real-project')).toBe(false);
  });
});

describe('portable bundle import keeps the bare-account record honest (T13378)', () => {
  let tmp: string;
  let projectRoot: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-t13378-'));
    projectRoot = path.join(tmp, 'src-root', 'demo');
    fs.mkdirSync(projectRoot, { recursive: true });
    seedProject(projectRoot);
    seedGlobalHome(path.join(tmp, 'home'), projectRoot);
    // A reconciled store: the twin holds what the bare table had when the
    // record was written; the bare table gained a row since, so the record
    // is stale and that row is a strand.
    const db = new DatabaseSync(path.join(projectRoot, '.cleo', 'cleo.db'));
    db.exec(`
      CREATE TABLE tasks_task_labels (task_id TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY (task_id, label));
      INSERT INTO tasks_task_labels VALUES ('T1', 'carried');
      CREATE TABLE task_labels (task_id TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY (task_id, label));
      INSERT INTO task_labels VALUES ('T1', 'carried'), ('T1', 'removed-later');
    `);
    recordBareAccounts(db, [bareTableDigest(db, 'main', 'task_labels')], 'run-1');
    db.exec(`INSERT INTO task_labels VALUES ('T2', 'never-carried')`);
    db.close();
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function roundTrip(): Promise<string> {
    const bundle = path.join(tmp, 'out', 'p.cleobundle.tar.gz');
    await exportPortableBundle({
      scope: 'project',
      projectRoot,
      outputPath: bundle,
      label: 'p',
      cleoHome: path.join(tmp, 'home'),
      configHome: path.join(tmp, 'config'),
    });
    const target = path.join(tmp, 'dest-root', 'moved');
    await importPortableBundle({
      bundlePath: bundle,
      cwd: '/',
      target,
      cleoHome: path.join(tmp, 'home-dest'),
      configHome: path.join(tmp, 'config-dest'),
    });
    return path.join(target, '.cleo', 'cleo.db');
  }

  it('an imported store whose record no longer matches its bare table is refused sync', async () => {
    const imported = await roundTrip();
    const db = new DatabaseSync(imported);
    try {
      expect(legacyStrands(db)).toEqual([
        expect.objectContaining({ bareTable: 'task_labels', missing: 2 }),
      ]);
      expect(() => setSyncFlag(db, SYNC_FLAGS[0], true, { allowUnreleased: true })).toThrow(
        LegacyOnlyStoreError,
      );
    } finally {
      db.close();
    }
  });
});
