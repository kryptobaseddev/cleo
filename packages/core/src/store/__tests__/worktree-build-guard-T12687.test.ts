/**
 * T12687 — a worktree build never changes the schema of a store outside its
 * worktree, and an older build never deletes a newer build's journal rows.
 *
 * Incident 2026-09-29: cleo-nexus's slice-2 build (inside a linked worktree)
 * wrote `__drizzle_migrations` row 114 into the LIVE cleocode store; the
 * released CLI then deleted the unknown row as an orphan and the next slice-2
 * open re-ran `ADD COLUMN` and failed.
 *
 * Everything here runs on scratch repos and scratch stores. The test harness
 * itself is exempt (`VITEST`), so each case describes the build it simulates
 * through `setWorktreeBuildGuardForTests` with an explicit, VITEST-free `env`.
 *
 * @task T12687
 */

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { getCleoScratchRoot } from '@cleocode/paths';
import type { MigrationMeta } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackup } from '../../system/backup.js';
import { _resetDualScopeDbCache, openDualScopeDbAtPath } from '../dual-scope-db.js';
import { establishBrainSchema, getBrainDb } from '../memory-sqlite.js';
import { ensureColumns, migrateSanitized, reconcileJournal } from '../migration-manager.js';
import { runBracketedMigrations } from '../migration-runner.js';
import { snapshotBeforePendingMigrations } from '../pre-repair-snapshot.js';
import { resolveCorePackageMigrationsFolder } from '../resolve-migrations-folder.js';
import { resetDbState } from '../sqlite.js';
import { vacuumIntoBackupAll } from '../sqlite-backup.js';
import { ensureSyncSchema } from '../sync/schema.js';
import {
  ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV,
  devBuildWorktree,
  E_WORKTREE_BUILD_SCHEMA,
  installSchemaWriteGuard,
  migrationRunsPath,
  readBuildProvenance,
  refreshSchemaWriteGuard,
  schemaWriteRefusal,
  setWorktreeBuildGuardForTests,
  TEST_SANDBOX_MARKER,
} from '../worktree-build-guard.js';
import { createTestDb } from './test-db-helper.js';

// T9170: this file calls ensureColumns on purpose (the guard must deny the
// ALTER), and ensureColumns WARNs "Adding missing column ... via ALTER TABLE"
// before the denial. pino writes that line straight to stdout, so under
// parallel shards the schema-warning budget gate attributes it to whichever
// test file vitest printed last (e.g. temporal-supersession.test.ts) and the
// ALLOWED_FILES entry cannot match. Silence the logger here so the expected
// warning never reaches the shared log.
vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  const silent = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => silent,
  };
  return { ...actual, getLogger: () => silent };
});

const roots: string[] = [];

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** A main checkout with a store, plus a linked worktree holding a "build". */
function scratchRepos(): { main: string; worktree: string; store: string; build: string } {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t12687-')));
  roots.push(tmp);
  const main = join(tmp, 'main');
  mkdirSync(join(main, '.cleo'), { recursive: true });
  writeFileSync(join(main, 'README.md'), 'x\n');
  git(main, 'init', '-b', 'main');
  git(main, 'add', 'README.md');
  git(
    main,
    '-c',
    'user.email=t@example.test',
    '-c',
    'user.name=T',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--no-verify',
    '-m',
    'init',
  );
  const worktree = join(tmp, 'wt');
  git(main, 'worktree', 'add', '-b', 'slice-2', worktree, 'main');
  const build = join(worktree, 'packages', 'core', 'dist', 'store', 'migration-manager.js');
  mkdirSync(join(build, '..'), { recursive: true });
  writeFileSync(build, '');
  return { main, worktree, store: join(main, '.cleo', 'cleo.db'), build };
}

/** Simulate running as the worktree build, outside the test harness. */
function asWorktreeBuild(build: string, env: NodeJS.ProcessEnv = {}): void {
  setWorktreeBuildGuardForTests({
    codePath: build,
    provenance: null,
    env,
    honourTestSandbox: false,
  });
}

/** A migration lineage folder in drizzle's `<ts>_<name>/migration.sql` layout. */
function lineage(dir: string, migrations: Array<[string, string]>): string {
  for (const [name, sql] of migrations) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'migration.sql'), sql);
  }
  return dir;
}

const BASE: [string, string] = [
  '20260901000000_base',
  'CREATE TABLE `t` (`id` integer PRIMARY KEY);',
];
const SLICE2: [string, string] = [
  '20260929000000_slice-2-union-shape',
  'ALTER TABLE `t` ADD COLUMN `shape` text;',
];

function journal(store: string): Array<{ hash: string; created_at: number }> {
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    return db
      .prepare('SELECT hash, created_at FROM "__drizzle_migrations" ORDER BY id')
      .all() as Array<{ hash: string; created_at: number }>;
  } finally {
    db.close();
  }
}

function columns(store: string, table = 't'): string[] {
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
  } finally {
    db.close();
  }
}

/** Open, guard, reconcile and migrate one lineage the way every store open does. */
function openAndMigrate(store: string, folder: string): void {
  const native = new DatabaseSync(store);
  try {
    installSchemaWriteGuard(native);
    reconcileJournal(native, folder, 't', 'test');
    migrateSanitized(drizzle({ client: native }), { migrationsFolder: folder });
  } finally {
    native.close();
  }
}

afterEach(() => {
  setWorktreeBuildGuardForTests(null);
  _resetDualScopeDbCache();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('T12687 — who may change a store schema', () => {
  it('refuses a worktree build on a store outside its worktree, naming both paths and the opt-in', () => {
    const r = scratchRepos();
    const refusal = schemaWriteRefusal(r.store, {
      codePath: r.build,
      provenance: null,
      env: {},
      honourTestSandbox: false,
    });
    expect(refusal).toContain(`Refusing to change the schema of ${r.store}`);
    expect(refusal).toContain(`built inside the git worktree ${r.worktree}`);
    expect(refusal).toContain(ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV);
  });

  it('a project store under the temp dir is a real store: no temp exemption outside the harness', () => {
    const r = scratchRepos(); // the whole fixture lives under the temp dir
    expect(
      schemaWriteRefusal(r.store, {
        codePath: r.build,
        provenance: null,
        env: {},
        honourTestSandbox: false,
      }),
    ).not.toBeNull();
  });

  it('the build stamp travels: an npm-packed worktree build under node_modules is refused', () => {
    const r = scratchRepos();
    const installed = join(r.main, 'node_modules', '@cleocode', 'core', 'dist', 'store', 'x.js');
    expect(
      schemaWriteRefusal(r.store, {
        codePath: installed,
        provenance: { linkedWorktree: r.worktree },
        env: {},
        honourTestSandbox: false,
      }),
    ).toContain(`built inside the git worktree ${r.worktree}`);
    // A dist copied outside any checkout, stamped with its worktree, is refused too.
    expect(
      schemaWriteRefusal(r.store, {
        codePath: join(tmpdir(), 'copied', 'dist', 'x.js'),
        provenance: { linkedWorktree: r.worktree },
        env: {},
        honourTestSandbox: false,
      }),
    ).not.toBeNull();
  });

  it('allows released builds, own-worktree stores, the test harness and the explicit opt-in', () => {
    const r = scratchRepos();
    const base = { codePath: r.build, provenance: null, env: {}, honourTestSandbox: false };
    const installed = join(r.main, 'node_modules', '@cleocode', 'core', 'dist', 'x.js');
    // Released: the release stamp, or an unstamped install. A stamp that only
    // names no worktree is a candidate since T16107 (own tests below).
    expect(
      schemaWriteRefusal(r.store, {
        ...base,
        tempRoots: [],
        provenance: { linkedWorktree: null, release: true },
      }),
    ).toBeNull();
    expect(schemaWriteRefusal(r.store, { ...base, tempRoots: [], codePath: installed })).toBeNull();
    expect(schemaWriteRefusal(join(r.worktree, '.cleo', 'cleo.db'), base)).toBeNull();
    expect(schemaWriteRefusal(r.store, { ...base, env: { VITEST: 'true' } })).toBeNull();
    // A store below the fork sandbox marker (a CLI child a test spawned, no VITEST).
    expect(schemaWriteRefusal(r.store, { ...base, honourTestSandbox: true })).toBeNull();
    expect(
      schemaWriteRefusal(r.store, {
        ...base,
        env: { [ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV]: '1' },
      }),
    ).toBeNull();
  });
});

describe('T16107 — a candidate build is not a release', () => {
  const candidate = { linkedWorktree: null, release: false, gitHead: 'abc123' };

  /** The options of a candidate installed under node_modules; no folder counts as temp. */
  function installedCandidate(r: ReturnType<typeof scratchRepos>) {
    return {
      codePath: join(r.main, 'node_modules', '@cleocode', 'core', 'dist', 'store', 'x.js'),
      provenance: candidate,
      env: {},
      honourTestSandbox: false,
      tempRoots: [],
    };
  }

  it('refuses a real store, naming the build, the store and the way to allow it', () => {
    const r = scratchRepos();
    const base = installedCandidate(r);
    const refusal = schemaWriteRefusal(r.store, base);
    expect(refusal).toContain('is not a published release (commit abc123');
    expect(refusal).toContain(base.codePath);
    expect(refusal).toContain(`${ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV}=${r.store}`);
    // A stamp from before the release field, and an unstamped build outside node_modules.
    expect(
      schemaWriteRefusal(r.store, { ...base, provenance: { linkedWorktree: null } }),
    ).not.toBeNull();
    expect(
      schemaWriteRefusal(r.store, {
        ...base,
        provenance: null,
        codePath: join(r.main, 'dist', 'x.js'),
      }),
    ).not.toBeNull();
  });

  it('allows a store below a temp root, and any store on a GitHub runner', () => {
    const r = scratchRepos();
    const base = installedCandidate(r);
    expect(schemaWriteRefusal(r.store, { ...base, tempRoots: [dirname(r.main)] })).toBeNull();
    expect(schemaWriteRefusal(r.store, { ...base, env: { GITHUB_ACTIONS: 'true' } })).toBeNull();
  });

  it('the opt-in 1 never reaches a real store; naming the store or its folder does', () => {
    const r = scratchRepos();
    const allow = (value: string) => ({ env: { [ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV]: value } });
    const builds = [
      installedCandidate(r),
      { ...installedCandidate(r), codePath: r.build, provenance: null }, // a worktree build
    ];
    for (const base of builds) {
      expect(schemaWriteRefusal(r.store, { ...base, ...allow('1') })).not.toBeNull();
      expect(schemaWriteRefusal(r.store, { ...base, ...allow('/') })).not.toBeNull();
      expect(schemaWriteRefusal(r.store, { ...base, ...allow('.') })).not.toBeNull();
      expect(schemaWriteRefusal(r.store, { ...base, ...allow(r.store) })).toBeNull();
      expect(schemaWriteRefusal(r.store, { ...base, ...allow(dirname(r.store)) })).toBeNull();
    }
  });

  /** A build made in another worktree. */
  function foreignWorktreeBuild(r: ReturnType<typeof scratchRepos>) {
    return { ...installedCandidate(r), codePath: r.build, provenance: null };
  }

  it.each([
    ['candidate', installedCandidate],
    ['worktree build', foreignWorktreeBuild],
  ])('a named store is backed up before a %s runs a pending data migration on it', (_n, build) => {
    const r = scratchRepos();
    openAndMigrate(r.store, lineage(join(r.main, '..', 'released'), [BASE]));
    const folder = lineage(join(r.main, '..', 'next'), [
      BASE,
      [SLICE2[0], `${SLICE2[1]}\n--> statement-breakpoint\nINSERT INTO \`t\` (\`id\`) VALUES (1);`],
    ]);
    setWorktreeBuildGuardForTests({
      ...build(r),
      env: { [ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV]: r.store },
    });
    const native = new DatabaseSync(r.store);
    try {
      installSchemaWriteGuard(native);
      runBracketedMigrations(native, drizzle({ client: native }), [{ folder }], {
        beforePendingMigrations: (db: DatabaseSync, pending: readonly MigrationMeta[]) => {
          snapshotBeforePendingMigrations(db, r.store, pending);
        },
      });
    } finally {
      native.close();
    }
    expect(columns(r.store)).toEqual(['id', 'shape']);
    const backups = join(dirname(r.store), 'backups', 'sqlite');
    const copies = readdirSync(backups).filter((f) => f.startsWith('cleo.db.migration-'));
    expect(copies).toHaveLength(1);
    expect(columns(join(backups, copies[0] ?? ''))).toEqual(['id']); // taken before the change
  });

  it('naming a store covers its CLEO scratch copies, and only while a store is named', () => {
    const r = scratchRepos();
    const copy = join(getCleoScratchRoot(), 'run', 'cleo.db');
    const build = foreignWorktreeBuild(r);
    const allow = (value: string) => ({ env: { [ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV]: value } });
    expect(schemaWriteRefusal(copy, { ...build, ...allow(r.store) })).toBeNull();
    expect(schemaWriteRefusal(copy, build)).not.toBeNull();
    expect(schemaWriteRefusal(copy, { ...build, ...allow('.') })).not.toBeNull();
  });

  it('a named store stays allowed after a backup of it was attached and detached', () => {
    const r = scratchRepos();
    openAndMigrate(r.store, lineage(join(r.main, '..', 'released'), [BASE]));
    setWorktreeBuildGuardForTests({
      ...foreignWorktreeBuild(r),
      env: { [ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV]: r.store },
    });
    const copy = join(dirname(r.store), 'copy.db');
    const native = new DatabaseSync(r.store);
    try {
      installSchemaWriteGuard(native);
      native.exec(`VACUUM INTO '${copy}'`);
      native.exec(`ATTACH DATABASE '${copy}' AS backup`);
      native.exec('DETACH DATABASE backup');
      native.exec('ALTER TABLE t ADD COLUMN shape TEXT');
    } finally {
      native.close();
    }
    expect(columns(r.store)).toEqual(['id', 'shape']);
  });

  it.each([
    ['a candidate, store not named', false, false],
    ['a candidate, store named', false, true],
    ['a worktree build, store named', true, true],
  ])('the real backups of an existing store are written: %s', async (_n, inWorktree, named) => {
    const env = await createTestDb();
    try {
      await getBrainDb(env.tempDir); // every lineage of the store is current
      resetDbState();
      const store = realpathSync(join(env.cleoDir, 'cleo.db'));
      setWorktreeBuildGuardForTests({
        provenance: { linkedWorktree: inWorktree ? '/elsewhere/wt' : null, release: false },
        env: named ? { [ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV]: store } : {},
        honourTestSandbox: false,
        tempRoots: [],
      });
      const dir = join(env.cleoDir, 'backups', 'sqlite');
      const stored = () => readdirSync(dir).filter((f) => /^(tasks-.*\.db|cleo\.db\..*)$/.test(f));
      await vacuumIntoBackupAll({ cwd: env.tempDir, mode: 'required' });
      const sessionEnd = stored();
      expect(sessionEnd).toHaveLength(1);
      const backup = await createBackup(env.tempDir);
      expect(backup.files).toContain('cleo.db');
      expect(stored()).toHaveLength(2);
      for (const f of stored()) expect(columns(join(dir, f), 'tasks_tasks')).toContain('title');
    } finally {
      resetDbState();
      await env.cleanup();
    }
  });

  /**
   * Forget the newest migrations of a lineage, as in a store written by an older build.
   * Lineages may share a name; the one that ran last holds the newest row.
   */
  function forgetNewest(seed: DatabaseSync, lineageName: string, count = 1): string[] {
    const newest = readdirSync(resolveCorePackageMigrationsFolder(lineageName))
      .filter((f) => /^\d{14}_/.test(f))
      .sort()
      .slice(-count);
    const forget = seed.prepare(
      'DELETE FROM "__drizzle_migrations" WHERE id = (SELECT max(id) FROM "__drizzle_migrations" WHERE name = ?)',
    );
    for (const name of newest) expect(forget.run(name).changes).toBe(1);
    return newest;
  }
  /** Run `act` on an open handle of the store, then close it. */
  const onHandle = (act: (native: DatabaseSync) => void) => async (store: string) => {
    const native = new DatabaseSync(store);
    try {
      act(native);
    } finally {
      native.close();
    }
  };
  const openProject = (store: string) => openDualScopeDbAtPath('project', store);

  it.each<[string, (seed: DatabaseSync) => void, (store: string) => Promise<unknown>]>([
    [
      'an old store, before the open pass creates its first tables',
      (seed) => {
        seed.exec('DROP TABLE cleo_trigger_suspend');
        seed.exec('DROP TABLE _writer_leases');
        seed.exec('DROP TABLE _writer_queue');
        forgetNewest(seed, 'drizzle-cleo-project');
      },
      openProject,
    ],
    [
      'a current store whose owned trigger differs',
      (seed) => seed.exec('DROP TRIGGER tasks_tasks_lease_iso_insert'),
      openProject,
    ],
    [
      'a pending brain migration',
      (seed) => forgetNewest(seed, 'drizzle-brain'),
      (store) => onHandle((native) => establishBrainSchema(native, store))(store),
    ],
    ['pending sync migrations', () => {}, onHandle((native) => ensureSyncSchema(native))],
  ])('a candidate changes nothing in a store that is not named: %s', async (_n, prepare, act) => {
    const env = await createTestDb();
    try {
      await getBrainDb(env.tempDir); // every lineage of the store is current
      const store = join(realpathSync(env.cleoDir), 'older', 'cleo.db');
      mkdirSync(dirname(store));
      const current = new DatabaseSync(join(env.cleoDir, 'cleo.db'));
      current.exec(`VACUUM INTO '${store}'`);
      current.close();
      const seed = new DatabaseSync(store);
      try {
        prepare(seed);
        const shape = () =>
          JSON.stringify([
            seed.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
            seed.prepare('SELECT hash FROM "__drizzle_migrations" ORDER BY hash').all(),
          ]);
        const before = shape();
        setWorktreeBuildGuardForTests({
          provenance: { linkedWorktree: null, release: false },
          env: {},
          honourTestSandbox: false,
          tempRoots: [],
        });
        await expect(act(store)).rejects.toThrow(E_WORKTREE_BUILD_SCHEMA);
        expect(shape() === before).toBe(true);
      } finally {
        seed.close();
      }
    } finally {
      setWorktreeBuildGuardForTests(null);
      await env.cleanup();
    }
  });

  it('the brain and sync runners record exactly the migrations they journal', async () => {
    const env = await createTestDb();
    try {
      await getBrainDb(env.tempDir);
      const store = join(realpathSync(env.cleoDir), 'older', 'cleo.db');
      mkdirSync(dirname(store));
      const current = new DatabaseSync(join(env.cleoDir, 'cleo.db'));
      current.exec(`VACUUM INTO '${store}'`);
      current.close();
      await onHandle((native) => {
        const brain = forgetNewest(native, 'drizzle-brain', 2);
        const names = (sql: string) =>
          (native.prepare(sql).all() as Array<{ name: string }>).map((row) => row.name);
        const last = names('SELECT max(id) AS name FROM "__drizzle_migrations"')[0];
        const recorded = (): string[][] =>
          readFileSync(migrationRunsPath(store), 'utf8')
            .trim()
            .split('\n')
            .map((line) => (JSON.parse(line) as { migrations: string[] }).migrations);

        establishBrainSchema(native, store);
        const journaled = names(
          `SELECT name FROM "__drizzle_migrations" WHERE id > ${last} ORDER BY id`,
        );
        expect(journaled).toEqual(brain);
        expect(recorded()).toEqual([journaled]);

        ensureSyncSchema(native);
        const applied = names(
          "SELECT substr(key, 8) AS name FROM _sync_meta WHERE key LIKE 'schema:%' ORDER BY key",
        );
        expect(applied.length).toBeGreaterThan(0);
        expect(recorded()).toEqual([journaled, applied]);

        // Nothing pending, nothing recorded.
        establishBrainSchema(native, store);
        ensureSyncSchema(native);
        expect(recorded()).toHaveLength(2);
      })(store);
    } finally {
      await env.cleanup();
    }
  });

  it('a store still opens, migrated, when its migrations cannot be recorded', async () => {
    const { main } = scratchRepos();
    const store = join(main, '.cleo', 'unrecorded', 'cleo.db');
    mkdirSync(dirname(store), { recursive: true });
    writeFileSync(join(dirname(store), 'audit'), 'a file where the folder belongs');
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      const { db } = await openDualScopeDbAtPath('project', store);
      expect(db).toBeDefined();
      const said = warn.mock.calls.map(([text]) => String(text));
      expect(said).toContainEqual(
        expect.stringMatching(/^Could not record the migration of .*unrecorded.*cleo\.db: .*audit/),
      );
    } finally {
      warn.mockRestore();
      _resetDualScopeDbCache();
    }
    const native = new DatabaseSync(store, { readOnly: true });
    const { n } = native.prepare('SELECT count(*) AS n FROM "__drizzle_migrations"').get() as {
      n: number;
    };
    native.close();
    expect(n).toBeGreaterThan(0);
  });

  it('completing a partly applied migration is recorded too', () => {
    const r = scratchRepos();
    openAndMigrate(r.store, lineage(join(r.main, '..', 'released'), [BASE]));
    const native = new DatabaseSync(r.store);
    native.exec('ALTER TABLE `t` ADD COLUMN `shape` text');
    native.close();
    const partly: [string, string] = [
      SLICE2[0],
      `${SLICE2[1]}\n--> statement-breakpoint\nALTER TABLE \`t\` ADD COLUMN \`size\` text;`,
    ];
    openAndMigrate(r.store, lineage(join(dirname(r.main), 'next'), [BASE, partly]));
    expect(columns(r.store)).toEqual(['id', 'shape', 'size']);
    const runs = readFileSync(migrationRunsPath(r.store), 'utf8').trim().split('\n');
    expect(runs.map((line) => (JSON.parse(line) as { migrations: string[] }).migrations)).toEqual([
      [BASE[0]],
      [SLICE2[0]],
    ]);
  });

  it('a packed candidate leaves a real store unchanged; the release stamp migrates it', () => {
    const r = scratchRepos();
    openAndMigrate(r.store, lineage(join(r.main, '..', 'released'), [BASE]));
    // Pack and unpack a package that carries the stamp of the real stamp script.
    const pkg = join(dirname(r.main), 'pkg');
    mkdirSync(join(pkg, 'scripts'), { recursive: true });
    const script = join(pkg, 'scripts', 'write-build-provenance.mjs');
    copyFileSync(
      fileURLToPath(new URL('../../../scripts/write-build-provenance.mjs', import.meta.url)),
      script,
    );
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({ name: 'candidate', version: '9.9.9', files: ['dist'] }),
    );
    git(pkg, 'init', '-b', 'main');
    const install = (release: string): string => {
      execFileSync(process.execPath, [script], {
        env: { ...process.env, CLEO_RELEASE_BUILD: release },
      });
      execFileSync('npm', ['pack', '--offline', '--ignore-scripts'], { cwd: pkg, stdio: 'ignore' });
      const target = join(dirname(r.main), `installed-${release}`, 'node_modules', 'candidate');
      mkdirSync(target, { recursive: true });
      const tarball = join(pkg, 'candidate-9.9.9.tgz');
      execFileSync('tar', ['-xzf', tarball, '-C', target, '--strip-components=1']);
      return join(target, 'dist', 'x.js');
    };
    const next = lineage(join(dirname(r.main), 'next'), [BASE, SLICE2]);
    const run = (codePath: string): void => {
      setWorktreeBuildGuardForTests({ codePath, env: {}, honourTestSandbox: false, tempRoots: [] });
      openAndMigrate(r.store, next);
    };
    expect(() => run(install('0'))).toThrow(E_WORKTREE_BUILD_SCHEMA);
    expect(columns(r.store)).toEqual(['id']);

    const released = install('1');
    run(released);
    expect(columns(r.store)).toEqual(['id', 'shape']);
    const runs = readFileSync(migrationRunsPath(r.store), 'utf8').trim().split('\n');
    expect(JSON.parse(runs.at(-1) ?? '')).toMatchObject({
      store: r.store,
      migrations: [SLICE2[0]],
      version: '9.9.9',
      release: true,
      codePath: released,
      pid: process.pid,
    });
  });
});

describe('T12737 — VITEST exempts only fixture stores', () => {
  it('refuses a real checkout store under VITEST; allows one below a fixture root', () => {
    const r = scratchRepos();
    // Fixture roots that do NOT contain the scratch checkout stand in for a
    // real project outside the test sandbox's temp directory.
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t12737-fixtures-')));
    roots.push(elsewhere);
    const base = {
      codePath: r.build,
      provenance: null,
      env: { VITEST: 'true' },
      honourTestSandbox: false,
    };
    expect(schemaWriteRefusal(r.store, { ...base, fixtureRoots: [elsewhere] })).toMatch(
      /Refusing to change the schema/,
    );
    expect(schemaWriteRefusal(r.store, { ...base, fixtureRoots: [dirname(r.main)] })).toBeNull();
    // The default fixture root is os.tmpdir() (the vitest fork sandbox's temp dir).
    expect(schemaWriteRefusal(r.store, base)).toBeNull();
  });

  it('installs the handle guard under VITEST and denies DDL on a non-fixture store', () => {
    const r = scratchRepos();
    const seed = new DatabaseSync(r.store);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    seed.close();
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t12737-fixtures-')));
    roots.push(elsewhere);
    setWorktreeBuildGuardForTests({
      codePath: r.build,
      provenance: null,
      env: { VITEST: 'true' },
      honourTestSandbox: false,
      fixtureRoots: [elsewhere],
    });
    const native = new DatabaseSync(r.store);
    try {
      expect(installSchemaWriteGuard(native)).toBe(true);
      expect(() => native.exec('ALTER TABLE t ADD COLUMN shape TEXT')).toThrow(/not authorized/);
    } finally {
      native.close();
    }
    expect(columns(r.store)).toEqual(['id']);
  });
});

describe('T12687 — the guarded handle denies every schema change', () => {
  it('denies ALTER, DROP and new CREATEs; allows no-op CREATE IF NOT EXISTS and data writes', () => {
    const r = scratchRepos();
    const seed = new DatabaseSync(r.store);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); CREATE TABLE attachments (id TEXT)');
    seed.close();

    asWorktreeBuild(r.build);
    const native = new DatabaseSync(r.store);
    try {
      expect(installSchemaWriteGuard(native)).toBe(true);
      // The open paths' own DDL: ensureColumns, the raw attachments ALTERs, rebuilds.
      expect(() => ensureColumns(native, 't', [{ name: 'shape', ddl: 'text' }], 'test')).toThrow(
        /not authorized/,
      );
      try {
        native.exec('ALTER TABLE attachments ADD COLUMN owner_version TEXT');
      } catch {
        /* sqlite.ts swallows this one; the column must still not appear */
      }
      expect(() => native.exec('DROP TABLE t')).toThrow(/not authorized/);
      expect(() => native.exec('CREATE TABLE t_new (id INTEGER)')).toThrow(/not authorized/);
      expect(() => native.exec('CREATE INDEX t_idx ON t (id)')).toThrow(/not authorized/);
      native.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY)');
      native.exec('INSERT INTO t (id) VALUES (1)');
      native.exec('CREATE TEMP TABLE scratch (x)');
    } finally {
      native.close();
    }
    expect(columns(r.store)).toEqual(['id']);
    expect(columns(r.store, 'attachments')).toEqual(['id']);
  });
});

describe('T12687 — a worktree build fails fast on pending migrations', () => {
  it('leaves the main store journal unchanged and names the pending migrations', () => {
    const r = scratchRepos();
    const released = lineage(join(r.main, '..', 'released'), [BASE]);
    const worktreeBuild = lineage(join(r.worktree, 'migrations'), [BASE, SLICE2]);

    openAndMigrate(r.store, released); // the released CLI built the store
    const before = journal(r.store);
    expect(before).toHaveLength(1);

    asWorktreeBuild(r.build);
    expect(() => openAndMigrate(r.store, worktreeBuild)).toThrow(
      new RegExp(
        `${E_WORKTREE_BUILD_SCHEMA}.*Pending migrations: 20260929000000_slice-2-union-shape`,
      ),
    );
    expect(journal(r.store)).toEqual(before);
    expect(columns(r.store)).toEqual(['id']);

    // With the explicit opt-in the same build migrates.
    asWorktreeBuild(r.build, { [ALLOW_WORKTREE_BUILD_MIGRATIONS_ENV]: '1' });
    openAndMigrate(r.store, worktreeBuild);
    expect(journal(r.store)).toHaveLength(2);
    expect(columns(r.store)).toEqual(['id', 'shape']);
  });

  it('the real store chokepoint refuses with the named error, not a bare SQL error', async () => {
    const r = scratchRepos();
    asWorktreeBuild(r.build);
    await expect(openDualScopeDbAtPath('project', r.store)).rejects.toThrow(
      E_WORKTREE_BUILD_SCHEMA,
    );
    // Nothing was migrated into the fresh store.
    const db = new DatabaseSync(r.store, { readOnly: true });
    try {
      expect(
        db
          .prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = '__drizzle_migrations'")
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe('T12687 — an older build preserves a newer build journal row', () => {
  it('keeps rows stamped after every migration it knows; still prunes true (older) orphans', () => {
    const r = scratchRepos();
    const newer = lineage(join(r.main, '..', 'newer'), [BASE, SLICE2]);
    openAndMigrate(r.store, newer); // a newer build applied slice-2
    // A true orphan: an unknown row OLDER than everything the old build knows.
    const db = new DatabaseSync(r.store);
    db.prepare('INSERT INTO "__drizzle_migrations" (hash, created_at, name) VALUES (?, ?, ?)').run(
      'dead-hash',
      Date.UTC(2020, 0, 1),
      '20200101000000_removed',
    );
    db.close();

    // The older build knows BASE plus a migration of its own not yet applied,
    // which is what sends reconcileJournal into orphan deletion (Sub-case B).
    const older = lineage(join(r.main, '..', 'older'), [
      BASE,
      ['20260915000000_older-only', 'CREATE TABLE IF NOT EXISTS `u` (`id` integer PRIMARY KEY);'],
    ]);
    const slice2Row = journal(r.store).find(
      (row) => Number(row.created_at) === Date.UTC(2026, 8, 29),
    );
    expect(slice2Row).toBeDefined();

    openAndMigrate(r.store, older);
    const after = journal(r.store).map((row) => row.hash);
    expect(after).toContain(slice2Row!.hash);
    expect(after).not.toContain('dead-hash');
  });
});

describe('T12687 review — stamp fails closed, marker scoping, attached schemas', () => {
  it('a stamp without linkedWorktree (git could not tell) falls back to the build path', () => {
    const r = scratchRepos();
    const dist = join(r.worktree, 'packages', 'core', 'dist');
    writeFileSync(
      join(dist, 'build-provenance.json'),
      JSON.stringify({ schema: 1, gitHead: null }),
    );
    // The stamp is read (T16107 needs its other fields), but names no worktree.
    expect(readBuildProvenance(r.build)).toEqual({ release: false });
    expect(devBuildWorktree({ codePath: r.build })).toBe(r.worktree);
    // A non-null, non-string value is not trusted either.
    writeFileSync(join(dist, 'build-provenance.json'), JSON.stringify({ linkedWorktree: 0 }));
    expect(devBuildWorktree({ codePath: r.build })).toBe(r.worktree);
  });

  it('the stamp script omits linkedWorktree when git cannot answer', () => {
    const r = scratchRepos();
    // A package outside any git checkout: git rev-parse fails there.
    const pkg = join(dirname(r.main), 'loose-pkg');
    mkdirSync(join(pkg, 'scripts'), { recursive: true });
    const script = fileURLToPath(
      new URL('../../../scripts/write-build-provenance.mjs', import.meta.url),
    );
    copyFileSync(script, join(pkg, 'scripts', 'write-build-provenance.mjs'));
    execFileSync(process.execPath, [join(pkg, 'scripts', 'write-build-provenance.mjs')], {
      env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(r.main) },
    });
    const stamp = JSON.parse(readFileSync(join(pkg, 'dist', 'build-provenance.json'), 'utf8'));
    expect('linkedWorktree' in stamp).toBe(false);
  });

  it('a sandbox marker inside a git checkout is refused', () => {
    const r = scratchRepos();
    writeFileSync(join(r.main, TEST_SANDBOX_MARKER), 'planted');
    expect(
      schemaWriteRefusal(r.store, {
        codePath: r.build,
        provenance: null,
        env: {},
        honourTestSandbox: true,
      }),
    ).not.toBeNull();
  });

  it('an exempt (in-memory) handle that ATTACHes a foreign store is guarded on that schema', () => {
    const r = scratchRepos();
    const seed = new DatabaseSync(r.store);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    seed.close();

    asWorktreeBuild(r.build);
    const mem = new DatabaseSync(':memory:');
    try {
      expect(installSchemaWriteGuard(mem)).toBe(false); // main itself is allowed
      mem.exec('CREATE TABLE local_only (x)');
      mem.exec(`ATTACH DATABASE '${r.store}' AS foreign_store`);
      // Unmapped attached schema: denied until the map is refreshed.
      expect(() => mem.exec('CREATE TABLE foreign_store.added (x)')).toThrow(/not authorized/);
      refreshSchemaWriteGuard(mem);
      expect(() => mem.exec('ALTER TABLE foreign_store.t ADD COLUMN shape TEXT')).toThrow(
        /not authorized/,
      );
      mem.exec('CREATE TABLE IF NOT EXISTS foreign_store.t (id INTEGER PRIMARY KEY)');
      mem.exec('INSERT INTO foreign_store.t (id) VALUES (7)');
      mem.exec('CREATE TABLE local_two (x)');
    } finally {
      mem.close();
    }
    expect(columns(r.store)).toEqual(['id']);
  });

  it('DETACH then re-ATTACH of a foreign store under an allowed alias is guarded (review HIGH)', () => {
    const r = scratchRepos();
    const seed = new DatabaseSync(r.store);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    seed.close();

    asWorktreeBuild(r.build);
    const mem = new DatabaseSync(':memory:');
    try {
      installSchemaWriteGuard(mem);
      mem.exec(`ATTACH DATABASE ':memory:' AS a`);
      refreshSchemaWriteGuard(mem); // `a` is now mapped as allowed (in-memory)
      mem.exec('DETACH DATABASE a');
      mem.exec(`ATTACH DATABASE '${r.store}' AS a`);
      // No refresh: the stale allowed policy for `a` must not apply.
      expect(() => mem.exec('ALTER TABLE a.t ADD COLUMN probe TEXT')).toThrow(/not authorized/);
      refreshSchemaWriteGuard(mem);
      expect(() => mem.exec('ALTER TABLE a.t ADD COLUMN probe TEXT')).toThrow(/not authorized/);
    } finally {
      mem.close();
    }
    expect(columns(r.store)).toEqual(['id']);
  });

  /** In-memory guarded handle with `a` mapped as allowed, plus a seeded foreign store. */
  function allowedAlias(): { mem: DatabaseSync; store: string } {
    const r = scratchRepos();
    const seed = new DatabaseSync(r.store);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    seed.close();
    asWorktreeBuild(r.build);
    const mem = new DatabaseSync(':memory:');
    installSchemaWriteGuard(mem);
    mem.exec(`ATTACH DATABASE ':memory:' AS a`);
    refreshSchemaWriteGuard(mem); // `a` is now mapped as allowed (in-memory)
    return { mem, store: r.store };
  }

  it.each([
    ['a DETACH spelled in another case', (mem: DatabaseSync) => mem.exec('DETACH DATABASE A')],
    [
      'a DETACH with a bound alias',
      (mem: DatabaseSync) => mem.prepare('DETACH DATABASE ?').run('a'),
    ],
  ])('re-ATTACH after %s is still guarded (review HIGH)', (_name, detach) => {
    const { mem, store } = allowedAlias();
    try {
      detach(mem);
      mem.exec(`ATTACH DATABASE '${store}' AS a`);
      expect(() => mem.exec('ALTER TABLE a.t ADD COLUMN probe TEXT')).toThrow(/not authorized/);
      expect(() => mem.exec('ALTER TABLE A.t ADD COLUMN probe TEXT')).toThrow(/not authorized/);
    } finally {
      mem.close();
    }
    expect(columns(store)).toEqual(['id']);
  });

  it('an ATTACH whose filename is a bound parameter is guarded', () => {
    const { mem, store } = allowedAlias();
    try {
      mem.prepare('ATTACH DATABASE ? AS b').run(store);
      expect(() => mem.exec('ALTER TABLE b.t ADD COLUMN probe TEXT')).toThrow(/not authorized/);
      mem.exec('DETACH DATABASE a');
      mem.prepare('ATTACH DATABASE ? AS a').run(store);
      expect(() => mem.exec('ALTER TABLE a.t ADD COLUMN probe TEXT')).toThrow(/not authorized/);
    } finally {
      mem.close();
    }
    expect(columns(store)).toEqual(['id']);
  });

  it.each([
    ['a file: URI', (store: string) => `file:${store}`],
    ['a file: URI with a query', (store: string) => `file:${store}?mode=rw`],
    ['a file:// URI', (store: string) => `file://${store}`],
  ])('an ATTACH by %s is guarded with cwd inside the build worktree (review)', (_n, uri) => {
    const r = scratchRepos();
    const seed = new DatabaseSync(r.store);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    seed.close();
    asWorktreeBuild(r.build);
    const cwd = process.cwd();
    process.chdir(r.worktree); // the normal case: running from the build's own worktree
    const mem = new DatabaseSync(':memory:');
    try {
      installSchemaWriteGuard(mem);
      mem.exec(`ATTACH DATABASE '${uri(r.store)}' AS e`);
      expect(() => mem.exec('ALTER TABLE e.t ADD COLUMN p8 TEXT')).toThrow(/not authorized/);
      refreshSchemaWriteGuard(mem); // maps the real path from database_list
      expect(() => mem.exec('ALTER TABLE e.t ADD COLUMN p8 TEXT')).toThrow(/not authorized/);
    } finally {
      mem.close();
      process.chdir(cwd);
    }
    expect(columns(r.store)).toEqual(['id']);
  });
});
