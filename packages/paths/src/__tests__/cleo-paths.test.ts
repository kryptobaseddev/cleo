import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import envPaths from 'env-paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetCleoPlatformPathsCache,
  canonicalizePath,
  computeCanonicalProjectId,
  computePathFingerprintId,
  getCanonicalTemplatesTildePath,
  getCleoHome,
  getCleoPlatformPaths,
  getCleoSystemInfo,
  getCleoTemplatesTildePath,
  getGlobalConfigPath,
  legacyProjectId,
  readDeclaredProjectIdentity,
  releaseCanonicalCleoDirLookup,
  resolveCanonicalCleoDir,
  resolveLegacyCleoDir,
  resolveProjectByCwd,
} from '../cleo-paths.js';

describe('cleo-paths', () => {
  let originalCleoHome: string | undefined;

  beforeEach(() => {
    vi.stubEnv('CLEO_CONFIG_HOME', undefined);
    originalCleoHome = process.env['CLEO_HOME'];
    delete process.env['CLEO_HOME'];
    _resetCleoPlatformPathsCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalCleoHome === undefined) {
      delete process.env['CLEO_HOME'];
    } else {
      process.env['CLEO_HOME'] = originalCleoHome;
    }
    _resetCleoPlatformPathsCache();
  });

  it('getCleoHome defaults to env-paths data dir for "cleo"', () => {
    expect(getCleoHome()).toBe(envPaths('cleo', { suffix: '' }).data);
  });

  it('getCleoHome honours CLEO_HOME override', () => {
    process.env['CLEO_HOME'] = '/opt/cleo-data';
    expect(getCleoHome()).toBe('/opt/cleo-data');
  });

  it('getGlobalConfigPath resolves under platform config dir and honours CLEO_CONFIG_HOME', () => {
    expect(getGlobalConfigPath()).toBe(
      join(envPaths('cleo', { suffix: '' }).config, 'config.json'),
    );
    vi.stubEnv('CLEO_CONFIG_HOME', '/opt/cleo-config');
    expect(getGlobalConfigPath()).toBe(join('/opt/cleo-config', 'config.json'));
  });

  it('getCleoPlatformPaths returns the full PlatformPaths struct', () => {
    const paths = getCleoPlatformPaths();
    const expected = envPaths('cleo', { suffix: '' });
    expect(paths.data).toBe(expected.data);
    expect(paths.config).toBe(expected.config);
    expect(paths.cache).toBe(expected.cache);
    expect(paths.log).toBe(expected.log);
    expect(paths.temp).toBe(expected.temp);
  });

  it('getCleoSystemInfo returns a SystemInfo snapshot with cleo paths', () => {
    const info = getCleoSystemInfo();
    expect(typeof info.platform).toBe('string');
    expect(typeof info.arch).toBe('string');
    expect(info.paths.data).toBe(envPaths('cleo', { suffix: '' }).data);
  });

  it('getCleoTemplatesTildePath returns ~-prefixed path under home', () => {
    delete process.env['CLEO_HOME'];
    vi.stubEnv('XDG_DATA_HOME', join(homedir(), '.local', 'share'));
    const tilde = getCleoTemplatesTildePath();
    expect(tilde.startsWith('~/')).toBe(true);
    expect(tilde.endsWith('/templates')).toBe(true);
  });

  it('getCleoTemplatesTildePath returns absolute path when CLEO_HOME is outside home', () => {
    process.env['CLEO_HOME'] = '/opt/cleo';
    expect(getCleoTemplatesTildePath()).toBe('/opt/cleo/templates');
  });

  it('getCleoTemplatesTildePath converts paths under homedir to tilde form', () => {
    process.env['CLEO_HOME'] = join(homedir(), 'custom-cleo');
    expect(getCleoTemplatesTildePath()).toBe('~/custom-cleo/templates');
  });

  describe('getCanonicalTemplatesTildePath()', () => {
    it('always returns the stable ~/.cleo/templates path', () => {
      expect(getCanonicalTemplatesTildePath()).toBe('~/.cleo/templates');
    });

    it('is immune to CLEO_HOME override', () => {
      process.env['CLEO_HOME'] = join(
        homedir(),
        '.temp',
        'cleo-injection-chain-XXXXXX',
        '.cleo-home',
      );
      _resetCleoPlatformPathsCache();
      expect(getCleoTemplatesTildePath()).toContain('cleo-injection-chain-XXXXXX');
      expect(getCanonicalTemplatesTildePath()).toBe('~/.cleo/templates');
    });

    it('is immune to CLEO_HOME outside home', () => {
      process.env['CLEO_HOME'] = '/opt/custom-cleo-data';
      _resetCleoPlatformPathsCache();
      expect(getCleoTemplatesTildePath()).toBe('/opt/custom-cleo-data/templates');
      expect(getCanonicalTemplatesTildePath()).toBe('~/.cleo/templates');
    });

    it('produces the correct @-reference for CLEO-INJECTION.md', () => {
      const ref = `@${getCanonicalTemplatesTildePath()}/CLEO-INJECTION.md`;
      expect(ref).toBe('@~/.cleo/templates/CLEO-INJECTION.md');
    });
  });

  describe('resolveLegacyCleoDir()', () => {
    it('returns the override when provided', () => {
      expect(resolveLegacyCleoDir('/custom/cleo-dir')).toBe('/custom/cleo-dir');
    });

    it('returns ~/.cleo when no override is provided', () => {
      expect(resolveLegacyCleoDir()).toBe(join(homedir(), '.cleo'));
    });

    it('returns ~/.cleo when override is undefined', () => {
      expect(resolveLegacyCleoDir(undefined)).toBe(join(homedir(), '.cleo'));
    });

    it('treats empty string override as falsy', () => {
      expect(resolveLegacyCleoDir('')).toBe(join(homedir(), '.cleo'));
    });

    it('is immune to CLEO_HOME', () => {
      process.env['CLEO_HOME'] = '/opt/custom-cleo';
      _resetCleoPlatformPathsCache();
      expect(resolveLegacyCleoDir()).toBe(join(homedir(), '.cleo'));
    });
  });

  // ── computeCanonicalProjectId (T11023) ───────────────────────────────

  describe('computeCanonicalProjectId()', () => {
    it('returns a 12-char hex string', () => {
      const id = computeCanonicalProjectId('/mnt/projects/cleocode');
      expect(id).toMatch(/^[0-9a-f]{12}$/);
    });

    it('produces the same ID for the same path', () => {
      const id1 = computeCanonicalProjectId('/mnt/projects/cleocode');
      const id2 = computeCanonicalProjectId('/mnt/projects/cleocode');
      expect(id1).toBe(id2);
    });
  });

  // ── legacyProjectId (T11023) ─────────────────────────────────────────

  describe('legacyProjectId()', () => {
    it('computes base64url(path).slice(0, 32)', () => {
      const p = '/mnt/projects/cleocode';
      const id = legacyProjectId(p);
      expect(id).toBe(Buffer.from(p).toString('base64url').slice(0, 32));
      expect(id.length).toBeLessThanOrEqual(32);
    });

    it('produces different IDs for different paths', () => {
      const id1 = legacyProjectId('/mnt/projects/cleocode');
      const id2 = legacyProjectId('/workspace/cleocode');
      expect(id1).not.toBe(id2);
    });
  });

  // ── resolveProjectByCwd (T11008 / T11023) ───────────────────────────

  describe('resolveProjectByCwd()', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = join(
        tmpdir(),
        'cleo-paths-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      );
      mkdirSync(tempDir, { recursive: true });
      // Canonicalize the fixture root the SAME way resolveProjectByCwd does
      // (realpath) so assertions match cross-OS — notably macOS, where tmpdir()
      // is /var/folders/… but realpath resolves to /private/var/folders/…
      tempDir = canonicalizePath(tempDir);
    });

    afterEach(() => {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });

    it('resolves projectId and projectRoot from .cleo/project-info.json in cwd', () => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(
        join(cleoDir, 'project-info.json'),
        JSON.stringify({ projectId: 'test-uuid-1234', projectHash: 'abc123' }),
      );

      const result = resolveProjectByCwd(tempDir);
      expect(result).not.toBeNull();
      // T12470: projectId is the DECLARED id, never a path hash
      expect(result!.projectId).toBe('test-uuid-1234');
      expect(result!.source).toBe('project-info');
      expect(result!.projectRoot).toBe(tempDir);
      expect(result!.legacyUUID).toBe('test-uuid-1234');
    });

    it('walks up ancestors to find .cleo/project-info.json', () => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(
        join(cleoDir, 'project-info.json'),
        JSON.stringify({ projectId: 'walk-up-uuid' }),
      );

      const subDir = join(tempDir, 'packages', 'core', 'src');
      mkdirSync(subDir, { recursive: true });

      const result = resolveProjectByCwd(subDir);
      expect(result).not.toBeNull();
      expect(result!.projectId).toBe('walk-up-uuid');
      expect(result!.projectRoot).toBe(tempDir);
      expect(result!.legacyUUID).toBe('walk-up-uuid');
    });

    // ── T12470: ID-first identity — the path is never the identity ─────

    it('prefers the tracked .cleo/project-id over project-info.json (T12470)', () => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(join(cleoDir, 'project-id'), '# header\ntracked-id-0001\n');
      writeFileSync(join(cleoDir, 'project-info.json'), JSON.stringify({ projectId: 'info-id' }));
      const result = resolveProjectByCwd(tempDir);
      expect(result).toEqual({
        projectId: 'tracked-id-0001',
        projectRoot: tempDir,
        legacyUUID: 'info-id',
        source: 'tracked',
      });
    });

    it('resolves a fresh clone that carries only the tracked id (T12470)', () => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      mkdirSync(join(tempDir, '.git'), { recursive: true }); // a clone is a git toplevel
      writeFileSync(join(cleoDir, 'project-id'), 'c78d09c3a8ee\n');
      const result = resolveProjectByCwd(join(tempDir));
      expect(result?.projectId).toBe('c78d09c3a8ee');
      expect(result?.source).toBe('tracked');
      expect(result?.legacyUUID).toBeUndefined();
    });

    it('falls back to project-info.json when the tracked file is malformed (T12470)', () => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(join(cleoDir, 'project-id'), '../escape\n');
      writeFileSync(join(cleoDir, 'project-info.json'), JSON.stringify({ projectId: 'info-id' }));
      expect(resolveProjectByCwd(tempDir)?.projectId).toBe('info-id');
    });

    it.each([
      ['UUID', '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b'],
      ['12-hex', 'a1b2c3d4e5f6'],
      ['legacy base64url', 'L1VzZXJzL2tlYXRvbmhvc2tpbnMvcHJv'],
    ])('treats a %s id as opaque (T12470)', (_shape, id) => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      mkdirSync(join(tempDir, '.git'), { recursive: true });
      writeFileSync(join(cleoDir, 'project-id'), `${id}\n`);
      expect(resolveProjectByCwd(tempDir)?.projectId).toBe(id);
      expect(readDeclaredProjectIdentity(tempDir)?.projectId).toBe(id);
    });

    it('returns the same id after the project moves between two roots (T12470 AC1)', () => {
      const rootA = join(tempDir, 'root-a');
      const rootB = join(tempDir, 'elsewhere', 'root-b');
      mkdirSync(join(rootA, 'proj', '.cleo'), { recursive: true });
      mkdirSync(join(rootB), { recursive: true });
      writeFileSync(join(rootA, 'proj', '.cleo', 'project-id'), 'moved-project-id\n');
      writeFileSync(
        join(rootA, 'proj', '.cleo', 'project-info.json'),
        JSON.stringify({ projectId: 'moved-project-id', name: 'proj' }),
      );
      const before = resolveProjectByCwd(join(rootA, 'proj'));
      renameSync(join(rootA, 'proj'), join(rootB, 'proj'));
      const after = resolveProjectByCwd(join(rootB, 'proj'));
      expect(before?.projectId).toBe('moved-project-id');
      expect(after?.projectId).toBe(before?.projectId);
      expect(after?.projectRoot).toBe(join(rootB, 'proj'));
      // The path fingerprint DOES change — which is why it is only an alias key.
      expect(computePathFingerprintId(join(rootB, 'proj'))).not.toBe(
        computePathFingerprintId(join(rootA, 'proj')),
      );
    });

    it('a tracked-id-only .cleo below a git toplevel does not shadow the parent (T12470)', () => {
      mkdirSync(join(tempDir, '.git'), { recursive: true });
      mkdirSync(join(tempDir, '.cleo'), { recursive: true });
      writeFileSync(join(tempDir, '.cleo', 'project-id'), 'monorepo-root-id\n');
      const sub = join(tempDir, 'packages', 'sub');
      mkdirSync(join(sub, '.cleo'), { recursive: true });
      writeFileSync(join(sub, '.cleo', 'project-id'), 'committed-sub-id\n');
      expect(resolveProjectByCwd(sub)?.projectId).toBe('monorepo-root-id');
      expect(resolveProjectByCwd(sub)?.projectRoot).toBe(tempDir);
      // The same subdirectory IS a root once it is a git toplevel…
      mkdirSync(join(sub, '.git'), { recursive: true });
      expect(resolveProjectByCwd(sub)?.projectId).toBe('committed-sub-id');
    });

    it('a subdirectory with project-info.json is a root even below a git toplevel (T12470)', () => {
      mkdirSync(join(tempDir, '.git'), { recursive: true });
      mkdirSync(join(tempDir, '.cleo'), { recursive: true });
      writeFileSync(join(tempDir, '.cleo', 'project-id'), 'monorepo-root-id\n');
      const sub = join(tempDir, 'nested');
      mkdirSync(join(sub, '.cleo'), { recursive: true });
      writeFileSync(
        join(sub, '.cleo', 'project-info.json'),
        JSON.stringify({ projectId: 'nested-id' }),
      );
      expect(resolveProjectByCwd(sub)?.projectId).toBe('nested-id');
    });

    it('returns null when no .cleo/project-info.json is found', () => {
      expect(resolveProjectByCwd(tempDir)).toBeNull();
    });

    it('returns null when project-info.json has no projectId', () => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(join(cleoDir, 'project-info.json'), JSON.stringify({ projectHash: 'abc' }));
      expect(resolveProjectByCwd(tempDir)).toBeNull();
    });

    it('returns null when project-info.json has empty projectId', () => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(
        join(cleoDir, 'project-info.json'),
        JSON.stringify({ projectId: '', projectHash: 'abc' }),
      );
      expect(resolveProjectByCwd(tempDir)).toBeNull();
    });

    it('skips corrupt project-info.json and continues walking', () => {
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(join(cleoDir, 'project-info.json'), 'not valid json {{{');
      // No valid ancestor above tempDir, so null
      expect(resolveProjectByCwd(tempDir)).toBeNull();
    });

    it('finds valid ancestor when immediate .cleo has no projectId', () => {
      // .cleo at tempDir with valid ID, test from subdir
      const cleoDir = join(tempDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(
        join(cleoDir, 'project-info.json'),
        JSON.stringify({ projectId: 'valid-parent-uuid' }),
      );

      const subDir = join(tempDir, 'deep', 'nested');
      mkdirSync(subDir, { recursive: true });

      const result = resolveProjectByCwd(subDir);
      expect(result).not.toBeNull();
      expect(result!.projectId).toBe('valid-parent-uuid');
      expect(result!.projectRoot).toBe(tempDir);
      expect(result!.legacyUUID).toBe('valid-parent-uuid');
    });

    it('uses process.cwd() when no cwd argument', () => {
      // T11281: drive the no-argument (process.cwd()) path from a deterministic
      // fixture project rather than depending on the ambient repo carrying a
      // .cleo/project-info.json — that file is gitignored and ABSENT in CI, so
      // the previous assertion (`not.toBeNull()`) failed there. chdir into the
      // fixture, assert, then restore cwd.
      const fixtureDir = join(tmpdir(), `cleo-cwd-default-${Date.now()}`);
      const cleoDir = join(fixtureDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });
      writeFileSync(
        join(cleoDir, 'project-info.json'),
        JSON.stringify({ projectId: 'cwd-default-uuid' }),
      );
      try {
        execFileSync('git', ['init'], { cwd: fixtureDir, stdio: 'ignore' });
      } catch {
        /* git optional — identity never depends on it */
      }
      const origCwd = process.cwd();
      try {
        process.chdir(fixtureDir);
        const result = resolveProjectByCwd();
        expect(result).not.toBeNull();
        // T12470: the declared id, independent of the path
        expect(result!.projectId).toBe('cwd-default-uuid');
        expect(result!.projectRoot.length).toBeGreaterThan(0);
      } finally {
        process.chdir(origCwd);
        rmSync(fixtureDir, { recursive: true, force: true });
      }
    });

    // T11023: Cross-mount divergence tests (AC5)
    it('returns same projectId for different mount paths to same repo (AC5)', () => {
      // Create a project fixture
      const fixtureDir = join(tmpdir(), 'cleo-cross-mount-' + Date.now());
      mkdirSync(fixtureDir, { recursive: true });
      const cleoDir = join(fixtureDir, '.cleo');
      mkdirSync(cleoDir, { recursive: true });

      // Git layout is irrelevant to identity (T12470); kept to mirror a real repo
      try {
        execFileSync('git', ['init'], { cwd: fixtureDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@test.com'], {
          cwd: fixtureDir,
          stdio: 'ignore',
        });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fixtureDir, stdio: 'ignore' });
        execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/test/repo.git'], {
          cwd: fixtureDir,
          stdio: 'ignore',
        });
      } catch {
        /* git may not be available */
      }

      writeFileSync(
        join(cleoDir, 'project-info.json'),
        JSON.stringify({ projectId: 'cross-mount-uuid', projectHash: 'abc' }),
      );

      // Create a symlink to simulate bind-mount
      const symlinkPath = join(tmpdir(), 'cleo-cross-mount-link-' + Date.now());
      try {
        symlinkSync(fixtureDir, symlinkPath, 'dir');
      } catch {
        // Symlinks may not be supported — skip this test
        try {
          rmSync(fixtureDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        return;
      }

      try {
        const result1 = resolveProjectByCwd(fixtureDir);
        const result2 = resolveProjectByCwd(symlinkPath);

        expect(result1).not.toBeNull();
        expect(result2).not.toBeNull();
        // Same canonical projectId (AC1, AC2)
        expect(result1!.projectId).toBe(result2!.projectId);
        // Same realpath projectRoot (AC3)
        expect(result1!.projectRoot).toBe(result2!.projectRoot);
        // Same legacy UUID
        expect(result1!.legacyUUID).toBe(result2!.legacyUUID);
      } finally {
        try {
          rmSync(fixtureDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        try {
          rmSync(symlinkPath, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    });
  });

  // ── resolveCanonicalCleoDir (T11008 / T11023) ──────────────────────

  describe('resolveCanonicalCleoDir()', () => {
    let tempCleoHome: string;
    let originalCleoHomeForNexus: string | undefined;

    beforeEach(() => {
      tempCleoHome = join(
        tmpdir(),
        'cleo-nexus-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      );
      mkdirSync(tempCleoHome, { recursive: true });

      // T11569: the cross-project registry lives in the consolidated GLOBAL
      // `cleo.db` (E6-L4/T11524), no longer the standalone `nexus.db`. T11578 ·
      // AC3: the registry tables are the PREFIXED nexus_project_registry /
      // nexus_project_id_aliases.
      const globalDbPath = join(tempCleoHome, 'cleo.db');
      const db = new DatabaseSync(globalDbPath);
      db.exec(
        'CREATE TABLE IF NOT EXISTS nexus_project_registry (project_id TEXT PRIMARY KEY, project_path TEXT NOT NULL UNIQUE)',
      );
      const insert = db.prepare(
        'INSERT INTO nexus_project_registry (project_id, project_path) VALUES (?, ?)',
      );
      insert.run('known-project-uuid', '/mnt/projects/my-project');
      insert.run('secondary-uuid', '/home/user/another-project');

      // T11023 AC4: Set up nexus_project_id_aliases table (T11578 · AC3 prefixed)
      db.exec(
        'CREATE TABLE IF NOT EXISTS nexus_project_id_aliases (legacy_id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL)',
      );
      const aliasInsert = db.prepare(
        'INSERT INTO nexus_project_id_aliases (legacy_id, canonical_id) VALUES (?, ?)',
      );
      aliasInsert.run('legacy-base64-id', 'known-project-uuid');
      aliasInsert.run('old-uuid-format', 'secondary-uuid');
      db.close();

      originalCleoHomeForNexus = process.env['CLEO_HOME'];
      process.env['CLEO_HOME'] = tempCleoHome;
      _resetCleoPlatformPathsCache();
    });

    afterEach(() => {
      releaseCanonicalCleoDirLookup();
      if (originalCleoHomeForNexus === undefined) {
        delete process.env['CLEO_HOME'];
      } else {
        process.env['CLEO_HOME'] = originalCleoHomeForNexus;
      }
      _resetCleoPlatformPathsCache();
      try {
        rmSync(tempCleoHome, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });

    it('resolves .cleo dir from a known projectId', () => {
      expect(resolveCanonicalCleoDir('known-project-uuid')).toBe('/mnt/projects/my-project/.cleo');
    });

    it('resolves another registered project', () => {
      expect(resolveCanonicalCleoDir('secondary-uuid')).toBe('/home/user/another-project/.cleo');
    });

    it('returns null for unknown projectId', () => {
      expect(resolveCanonicalCleoDir('nonexistent-uuid')).toBeNull();
    });

    it('returns null when the consolidated cleo.db does not exist', () => {
      const emptyHome = join(tmpdir(), 'cleo-empty-' + Date.now());
      mkdirSync(emptyHome, { recursive: true });
      process.env['CLEO_HOME'] = emptyHome;
      _resetCleoPlatformPathsCache();

      try {
        expect(resolveCanonicalCleoDir('any-uuid')).toBeNull();
      } finally {
        try {
          rmSync(emptyHome, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    });

    // T11023 AC4: Legacy alias resolution
    it('resolves .cleo dir via legacy ID alias (AC4)', () => {
      expect(resolveCanonicalCleoDir('legacy-base64-id')).toBe('/mnt/projects/my-project/.cleo');
    });

    it('resolves .cleo dir via old UUID alias (AC4)', () => {
      expect(resolveCanonicalCleoDir('old-uuid-format')).toBe('/home/user/another-project/.cleo');
    });
  });

  // ── resolveCanonicalCleoDir keeps its handle (T15093) ───────────────
  describe('resolveCanonicalCleoDir() kept handle (T15093)', () => {
    let home: string;
    let dbPath: string;

    /** Create the registry in a fresh global cleo.db at `dbPath`. */
    function seed(rows: ReadonlyArray<readonly [string, string]>): void {
      const db = new DatabaseSync(dbPath);
      db.exec(
        'CREATE TABLE nexus_project_registry (project_id TEXT PRIMARY KEY, project_path TEXT NOT NULL)',
      );
      const insert = db.prepare(
        'INSERT INTO nexus_project_registry (project_id, project_path) VALUES (?, ?)',
      );
      for (const [id, path] of rows) insert.run(id, path);
      db.close();
    }

    /** Run one SQL write against the registry from ANOTHER process. */
    function writeFromAnotherProcess(sql: string, ...params: string[]): void {
      execFileSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '-e',
          "const { DatabaseSync } = require('node:sqlite');" +
            'const [path, sql, ...params] = process.argv.slice(1);' +
            'const db = new DatabaseSync(path); db.prepare(sql).run(...params); db.close();',
          dbPath,
          sql,
          ...params,
        ],
        { stdio: 'pipe' },
      );
    }

    beforeEach(() => {
      releaseCanonicalCleoDirLookup();
      home = mkdtempSync(join(tmpdir(), 'cleo-registry-'));
      dbPath = join(home, 'cleo.db');
      seed([['p1', '/projects/one']]);
      process.env['CLEO_HOME'] = home;
      _resetCleoPlatformPathsCache();
    });

    afterEach(() => {
      releaseCanonicalCleoDirLookup();
      rmSync(home, { recursive: true, force: true });
    });

    it('opens the global store once across repeated lookups (AC2)', () => {
      const sqlite = createRequire(import.meta.url)('node:sqlite') as {
        DatabaseSync: typeof DatabaseSync;
      };
      const Real = sqlite.DatabaseSync;
      let opened = 0;
      sqlite.DatabaseSync = class extends Real {
        constructor(...args: ConstructorParameters<typeof DatabaseSync>) {
          super(...args);
          opened++;
        }
      };
      try {
        for (let i = 0; i < 20; i++) {
          expect(resolveCanonicalCleoDir('p1')).toBe('/projects/one/.cleo');
          expect(resolveCanonicalCleoDir('unknown')).toBeNull();
        }
      } finally {
        sqlite.DatabaseSync = Real;
      }
      expect(opened).toBe(1);
    });

    it('sees a registry change written by another process on the next lookup (AC4)', () => {
      expect(resolveCanonicalCleoDir('p1')).toBe('/projects/one/.cleo');
      expect(resolveCanonicalCleoDir('p2')).toBeNull();

      writeFromAnotherProcess(
        'UPDATE nexus_project_registry SET project_path = ? WHERE project_id = ?',
        '/projects/moved',
        'p1',
      );
      writeFromAnotherProcess(
        'INSERT INTO nexus_project_registry (project_id, project_path) VALUES (?, ?)',
        'p2',
        '/projects/two',
      );

      expect(resolveCanonicalCleoDir('p1')).toBe('/projects/moved/.cleo');
      expect(resolveCanonicalCleoDir('p2')).toBe('/projects/two/.cleo');
    });

    it('reopens when the store file is replaced or removed', () => {
      expect(resolveCanonicalCleoDir('p1')).toBe('/projects/one/.cleo');
      rmSync(dbPath);
      expect(resolveCanonicalCleoDir('p1')).toBeNull();
      seed([['p1', '/projects/restored']]);
      expect(resolveCanonicalCleoDir('p1')).toBe('/projects/restored/.cleo');
    });
  });
});
