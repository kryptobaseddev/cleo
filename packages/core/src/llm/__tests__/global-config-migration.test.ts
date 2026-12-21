/**
 * Tests for the XDG drift migration (T9405).
 *
 * Covers:
 * - Migration runs when a data-dir `config.json` exists with no marker
 * - Migration is idempotent (marker prevents re-run; second call is a no-op)
 * - Resolver prefers the config-dir copy when both exist
 * - Backup file is created with the canonical `.pre-e1-bak` name
 * - Atomic temp-then-rename leaves no partial state on success
 * - Invalid JSON in the data-dir copy aborts migration without touching the
 *   config dir
 *
 * Filesystem isolation: each test stages a fresh temp dir tree and points the
 * `CLEO_HOME` + `XDG_CONFIG_HOME` env vars at it. `_resetCleoPlatformPathsCache`
 * + `_resetGlobalConfigMigrationLatch` re-arm the path resolver and the
 * once-per-process migration latch.
 *
 * @task T9405
 * @epic T9398
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetCleoPlatformPathsCache } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCredentials } from '../credentials.js';
import {
  _resetGlobalConfigMigrationLatch,
  auditGlobalConfigModes,
  configDirGlobalConfigPath,
  GLOBAL_CONFIG_MIGRATION_MARKER,
  legacyGlobalConfigPath,
  mergeGlobalConfigObjects,
  migrateGlobalConfig,
  migrateGlobalConfigToConfigDir,
} from '../global-config-migration.js';

// ---------------------------------------------------------------------------
// Env isolation
// ---------------------------------------------------------------------------

const SAVED_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'MOONSHOT_API_KEY',
  'CLEO_HOME',
  'CLEO_CONFIG_HOME',
  'CLEO_DIR',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
];

function saveEnv(): void {
  for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k];
}

function restoreEnv(): void {
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
}

function clearEnv(): void {
  for (const k of ENV_KEYS) delete process.env[k];
}

/**
 * Stage a fresh temp dir layout and point CLEO at it.
 *
 * Layout:
 *   <root>/data/    ← CLEO_HOME (data dir)
 *   <root>/config/  ← XDG_CONFIG_HOME (parent of the cleo config dir)
 */
const createdRoots: string[] = [];

function stageTempHome(): {
  root: string;
  homeDir: string;
  dataDir: string;
  configRoot: string;
  configDir: string;
} {
  const root = join(tmpdir(), `cleo-mig-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  createdRoots.push(root);
  const homeDir = join(root, 'home');
  const dataDir = join(root, 'data');
  const configRoot = join(root, 'config');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(configRoot, { recursive: true });
  // Pin the config dir via CLEO_CONFIG_HOME (cross-platform — env-paths
  // ignores XDG_CONFIG_HOME on macOS/Windows); keep XDG_CONFIG_HOME for
  // Linux env-paths parity in case other code paths read it.
  const configDir = join(configRoot, 'cleo');
  process.env['HOME'] = homeDir;
  process.env['USERPROFILE'] = homeDir;
  process.env['CLEO_HOME'] = dataDir;
  process.env['CLEO_CONFIG_HOME'] = configDir;
  process.env['XDG_CONFIG_HOME'] = configRoot;
  _resetCleoPlatformPathsCache();
  _resetGlobalConfigMigrationLatch();
  return { root, homeDir, dataDir, configRoot, configDir };
}

beforeEach(() => {
  saveEnv();
  clearEnv();
  _resetGlobalConfigMigrationLatch();
  // Silence the human-readable stderr lines the migration emits — they're
  // intentional in production but pollute the test output.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreEnv();
  _resetCleoPlatformPathsCache();
  _resetGlobalConfigMigrationLatch();
  while (createdRoots.length > 0) {
    const dir = createdRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// migrateGlobalConfigToConfigDir()
// ---------------------------------------------------------------------------

describe('migrateGlobalConfigToConfigDir()', () => {
  it('copies data-dir config.json to config dir when no marker exists', () => {
    const { dataDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    const target = configDirGlobalConfigPath();
    const body = JSON.stringify({ llm: { providers: { openai: { apiKey: 'sk-migrated' } } } });
    writeFileSync(source, body, 'utf-8');

    const ran = migrateGlobalConfigToConfigDir();

    expect(ran).toBe(true);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe(body);
    // Marker stamped under data dir.
    expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(true);
  });

  it('creates a timestamped source backup before removing the data-dir original', () => {
    stageTempHome();
    const source = legacyGlobalConfigPath();
    writeFileSync(source, '{"llm":{"providers":{}}}', 'utf-8');

    const result = migrateGlobalConfig();

    expect(result.migrated).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(result.sourceBackupPaths).toHaveLength(1);
    const backup = result.sourceBackupPaths[0]!;
    expect(backup).toMatch(/config\.json\.bak\.\d{4}-\d{2}-\d{2}T/);
    expect(existsSync(backup)).toBe(true);
    expect(readFileSync(backup, 'utf-8')).toBe('{"llm":{"providers":{}}}');
  });

  it('is idempotent — second invocation is a no-op once the marker exists', () => {
    stageTempHome();
    const source = legacyGlobalConfigPath();
    const target = configDirGlobalConfigPath();
    writeFileSync(source, '{"llm":{"providers":{"openai":{"apiKey":"sk-one"}}}}', 'utf-8');

    const firstRan = migrateGlobalConfigToConfigDir();
    expect(firstRan).toBe(true);

    // Drop a fresh file at the legacy location; the marker should prevent
    // re-migration so the new file is left alone.
    writeFileSync(source, '{"llm":{"providers":{"openai":{"apiKey":"sk-fresh"}}}}', 'utf-8');
    const secondRan = migrateGlobalConfigToConfigDir();

    expect(secondRan).toBe(false);
    // Config dir copy is the original migrated payload — unchanged.
    expect(readFileSync(target, 'utf-8')).toBe(
      '{"llm":{"providers":{"openai":{"apiKey":"sk-one"}}}}',
    );
    // Legacy file is left as-is (no marker re-write, no rename).
    expect(readFileSync(source, 'utf-8')).toBe(
      '{"llm":{"providers":{"openai":{"apiKey":"sk-fresh"}}}}',
    );
  });

  it('skips without stamping a marker when the data-dir source is absent (fresh install)', () => {
    const { dataDir } = stageTempHome();

    const ran = migrateGlobalConfigToConfigDir();

    expect(ran).toBe(false);
    expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(false);
    expect(existsSync(configDirGlobalConfigPath())).toBe(false);
  });

  it('merges keys from both locations when target already exists (target wins, source-only added, nothing dropped)', () => {
    const { configDir, dataDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    const target = configDirGlobalConfigPath();
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      target,
      JSON.stringify({
        existing: 'target',
        harness: { active: 'claude-code' },
        llm: {
          providers: {
            openai: { apiKey: 'sk-target-wins' },
            gemini: { apiKey: 'sk-target-only' },
          },
        },
      }),
      { mode: 0o644 },
    );
    writeFileSync(
      source,
      JSON.stringify({
        existing: 'source',
        daemon: { autoStart: false, curator: { enabled: true } },
        llm: {
          providers: {
            openai: { apiKey: 'sk-source-loses' },
            anthropic: { apiKey: 'sk-source-only' },
          },
        },
      }),
      { mode: 0o644 },
    );

    const result = migrateGlobalConfig();

    expect(result.migrated).toBe(true);
    const merged = JSON.parse(readFileSync(target, 'utf-8')) as Record<string, unknown>;
    expect(merged).toEqual({
      existing: 'target',
      daemon: { autoStart: false, curator: { enabled: true } },
      harness: { active: 'claude-code' },
      llm: {
        providers: {
          openai: { apiKey: 'sk-target-wins' },
          anthropic: { apiKey: 'sk-source-only' },
          gemini: { apiKey: 'sk-target-only' },
        },
      },
    });
    expect(result.conflicts).toEqual(['existing', 'llm.providers.openai.apiKey']);
    expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(true);
    // Source removed after timestamped backups of BOTH target and source were created.
    expect(existsSync(source)).toBe(false);
    expect(result.targetBackupPath).toBeTruthy();
    expect(existsSync(result.targetBackupPath!)).toBe(true);
    expect(result.sourceBackupPaths).toHaveLength(1);
    expect(existsSync(result.sourceBackupPaths[0]!)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(statSync(result.targetBackupPath!).mode & 0o777).toBe(0o600);
      expect(statSync(result.sourceBackupPaths[0]!).mode & 0o777).toBe(0o600);
    }
  });

  it('runs and merges even when legacy config-dir-v1.done already existed (T15338)', () => {
    const { configDir, dataDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    const target = configDirGlobalConfigPath();
    mkdirSync(join(dataDir, '.migrations'), { recursive: true });
    writeFileSync(join(dataDir, '.migrations', 'config-dir-v1.done'), '2026-05-01T00:00:00Z\n');
    // Also simulate a pre-existing v1 backup so v2 must not clobber it.
    writeFileSync(`${source}.pre-e1-bak`, '{"v1Backup":true}', 'utf-8');

    mkdirSync(configDir, { recursive: true });
    writeFileSync(target, JSON.stringify({ harness: { active: 'pi' }, shared: 'target' }), 'utf-8');
    writeFileSync(
      source,
      JSON.stringify({ daemon: { autoStart: false }, shared: 'source' }),
      'utf-8',
    );

    const result = migrateGlobalConfig();
    expect(result.migrated).toBe(true);

    const merged = JSON.parse(readFileSync(target, 'utf-8')) as Record<string, unknown>;
    expect(merged).toEqual({
      daemon: { autoStart: false },
      harness: { active: 'pi' },
      shared: 'target',
    });
    // v1 backup preserved; v2 wrote non-colliding timestamped backups for target and source.
    expect(readFileSync(`${source}.pre-e1-bak`, 'utf-8')).toBe('{"v1Backup":true}');
    expect(result.targetBackupPath).toBeTruthy();
    expect(existsSync(result.targetBackupPath!)).toBe(true);
    expect(result.sourceBackupPaths).toHaveLength(1);
    expect(existsSync(result.sourceBackupPaths[0]!)).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(true);

    // Second call is an idempotent no-op.
    expect(migrateGlobalConfigToConfigDir()).toBe(false);
  });

  it('never renames, removes, or alters the file when CLEO_HOME === CLEO_CONFIG_HOME (same-path guard)', () => {
    const { dataDir } = stageTempHome();
    process.env['CLEO_HOME'] = dataDir;
    process.env['CLEO_CONFIG_HOME'] = dataDir;
    _resetCleoPlatformPathsCache();

    const livePath = join(dataDir, 'config.json');
    const original = JSON.stringify({ daemon: { autoStart: false } });
    writeFileSync(livePath, original, 'utf-8');

    expect(migrateGlobalConfigToConfigDir()).toBe(false);
    expect(existsSync(livePath)).toBe(true);
    expect(readFileSync(livePath, 'utf-8')).toBe(original);
    expect(existsSync(`${livePath}.pre-e1-bak`)).toBe(false);
    expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'never renames or removes the file when CLEO_CONFIG_HOME is a symlink to CLEO_HOME',
    () => {
      const { root, dataDir } = stageTempHome();
      const linkDir = join(root, 'symlink-config');
      symlinkSync(dataDir, linkDir);
      process.env['CLEO_HOME'] = dataDir;
      process.env['CLEO_CONFIG_HOME'] = linkDir;
      _resetCleoPlatformPathsCache();

      const livePath = join(dataDir, 'config.json');
      const original = JSON.stringify({ llm: { providers: { openai: { apiKey: 'sk-keep' } } } });
      writeFileSync(livePath, original, { mode: 0o600 });

      expect(migrateGlobalConfigToConfigDir()).toBe(false);
      expect(existsSync(livePath)).toBe(true);
      expect(readFileSync(livePath, 'utf-8')).toBe(original);
      expect(existsSync(`${livePath}.pre-e1-bak`)).toBe(false);
    },
  );

  it('aborts cleanly without touching either file when target contains invalid JSON', () => {
    const { configDir, dataDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    const target = configDirGlobalConfigPath();
    mkdirSync(configDir, { recursive: true });
    writeFileSync(target, '{broken-target', 'utf-8');
    writeFileSync(source, '{"keep":true}', 'utf-8');

    expect(migrateGlobalConfigToConfigDir()).toBe(false);
    expect(readFileSync(target, 'utf-8')).toBe('{broken-target');
    expect(readFileSync(source, 'utf-8')).toBe('{"keep":true}');
    expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(false);
  });

  it('mergeGlobalConfigObjects merges nested objects without mutating inputs', () => {
    const source = { a: 1, nested: { s: true, both: 'source' }, arr: [1] };
    const target = { b: 2, nested: { t: true, both: 'target' }, arr: [2, 3] };
    const result = mergeGlobalConfigObjects(source, target);
    expect(result).toEqual({
      a: 1,
      b: 2,
      nested: { s: true, t: true, both: 'target' },
      arr: [2, 3],
    });
    expect(source.nested.both).toBe('source');
    expect(target.nested.both).toBe('target');
  });

  it('aborts cleanly when the data-dir source contains invalid JSON', () => {
    const { dataDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    const target = configDirGlobalConfigPath();
    writeFileSync(source, 'not-json', 'utf-8');

    const ran = migrateGlobalConfigToConfigDir();

    expect(ran).toBe(false);
    expect(existsSync(target)).toBe(false);
    // Source untouched — no rename to backup.
    expect(readFileSync(source, 'utf-8')).toBe('not-json');
    // No marker either — admin can re-run after fixing the file.
    expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(false);
  });

  it('leaves no partial temp file on the happy path', () => {
    const { configDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    writeFileSync(source, '{"llm":{"providers":{}}}', 'utf-8');

    migrateGlobalConfigToConfigDir();

    // The temp file used by the atomic temp-then-rename must not linger.
    expect(existsSync(join(configDir, 'config.json.tmp'))).toBe(false);
    expect(existsSync(join(configDir, `config.json.${process.pid}.tmp`))).toBe(false);
    expect(existsSync(configDirGlobalConfigPath())).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// resolveCredentials() integration — config-dir wins over legacy
// ---------------------------------------------------------------------------

describe('resolveCredentials() + migration', () => {
  it('finds the config-dir copy when both locations exist (config-dir wins)', () => {
    const { configDir, dataDir } = stageTempHome();
    // Pre-stamp the marker so the resolver short-circuits the migration and
    // exercises the BOTH-locations transition-window read path.
    mkdirSync(join(dataDir, '.migrations'), { recursive: true });
    writeFileSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER), '\n', 'utf-8');

    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      configDirGlobalConfigPath(),
      JSON.stringify({ llm: { providers: { openai: { apiKey: 'sk-config-dir-wins' } } } }),
      'utf-8',
    );
    writeFileSync(
      legacyGlobalConfigPath(),
      JSON.stringify({ llm: { providers: { openai: { apiKey: 'sk-data-dir-loses' } } } }),
      'utf-8',
    );

    const result = resolveCredentials('openai');

    expect(result.apiKey).toBe('sk-config-dir-wins');
    expect(result.source).toBe('global-config');
  });

  it('reads a legacy-only install read-only, and explicit migrateGlobalConfig() moves it to config dir', () => {
    stageTempHome();
    writeFileSync(
      legacyGlobalConfigPath(),
      JSON.stringify({ llm: { providers: { openai: { apiKey: 'sk-from-migrated-file' } } } }),
      'utf-8',
    );

    // Bare read resolves the key without mutating disk.
    const beforeMigrate = resolveCredentials('openai');
    expect(beforeMigrate.apiKey).toBe('sk-from-migrated-file');
    expect(beforeMigrate.source).toBe('global-config');
    expect(existsSync(configDirGlobalConfigPath())).toBe(false);
    expect(existsSync(legacyGlobalConfigPath())).toBe(true);

    // Explicit migration moves the file with a timestamped backup.
    const mig = migrateGlobalConfig();
    expect(mig.migrated).toBe(true);
    expect(existsSync(configDirGlobalConfigPath())).toBe(true);
    expect(existsSync(legacyGlobalConfigPath())).toBe(false);
    expect(mig.sourceBackupPaths).toHaveLength(1);
    expect(existsSync(mig.sourceBackupPaths[0]!)).toBe(true);

    const afterMigrate = resolveCredentials('openai');
    expect(afterMigrate.apiKey).toBe('sk-from-migrated-file');
    expect(afterMigrate.source).toBe('global-config');
  });

  it('falls back to the legacy data-dir copy when only it exists and migration was already marked', () => {
    // Edge case: a file lands in the data dir AFTER the marker was stamped
    // (e.g. scaffold.ts still writes there). The resolver must still find it
    // via the transition-window fallback.
    const { dataDir } = stageTempHome();
    mkdirSync(join(dataDir, '.migrations'), { recursive: true });
    writeFileSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER), '\n', 'utf-8');

    writeFileSync(
      legacyGlobalConfigPath(),
      JSON.stringify({ llm: { providers: { openai: { apiKey: 'sk-legacy-fallback' } } } }),
      'utf-8',
    );

    const result = resolveCredentials('openai');

    expect(result.apiKey).toBe('sk-legacy-fallback');
    expect(result.source).toBe('global-config');
  });
});

// ---------------------------------------------------------------------------
// T14221 — the global config is owner-only (0600)
// ---------------------------------------------------------------------------

const modeOf = (path: string): number => statSync(path).mode & 0o777;

describe.skipIf(process.platform === 'win32')('global config file mode (T14221)', () => {
  it('migration writes the config-dir copy 0600, even from a 0644 source and a stale 0644 temp', () => {
    const { configDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    writeFileSync(source, JSON.stringify({ llm: { providers: { openai: { apiKey: 'sk-x' } } } }), {
      mode: 0o644,
    });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(`${configDirGlobalConfigPath()}.tmp`, 'stale', { mode: 0o644 });

    expect(migrateGlobalConfigToConfigDir()).toBe(true);
    expect(modeOf(configDirGlobalConfigPath())).toBe(0o600);
  });

  it('a pre-existing 0644 global config becomes 0600 on the next write', async () => {
    const { configDir } = stageTempHome();
    mkdirSync(configDir, { recursive: true });
    const path = configDirGlobalConfigPath();
    writeFileSync(path, '{}\n', { mode: 0o644 });
    chmodSync(path, 0o644);

    const { setConfigValue } = await import('../../config.js');
    await setConfigValue('daemon.curator.enabled', 'true', undefined, { global: true });
    expect(modeOf(path)).toBe(0o600);

    chmodSync(path, 0o644);
    const { unsetConfigValue } = await import('../../config/registry.js');
    await unsetConfigValue('daemon.curator.enabled', { projectRoot: tmpdir(), global: true });
    expect(modeOf(path)).toBe(0o600);
  });

  it('auditGlobalConfigModes reports a group/other-readable file and fixes it only with fix', () => {
    stageTempHome();
    const path = legacyGlobalConfigPath();
    writeFileSync(path, '{}\n', { mode: 0o644 });
    chmodSync(path, 0o644);

    expect(auditGlobalConfigModes({ fix: false })).toEqual([
      { path, mode: 0o644, exposed: true, fixed: false },
    ]);
    expect(modeOf(path)).toBe(0o644);

    expect(auditGlobalConfigModes({ fix: true })).toEqual([
      { path, mode: 0o644, exposed: true, fixed: true },
    ]);
    expect(modeOf(path)).toBe(0o600);
    expect(auditGlobalConfigModes({ fix: false })).toEqual([
      { path, mode: 0o600, exposed: false, fixed: false },
    ]);
  });
});

// ---------------------------------------------------------------------------
// PR #3372 review findings 1-3 & 5 (failing-first regression tests)
// ---------------------------------------------------------------------------

describe('PR #3372 review regressions (findings 1, 2, 3, 5)', () => {
  it('Finding 1: fresh install with no legacy source writes NO migration marker', () => {
    const { dataDir } = stageTempHome();

    const ran = migrateGlobalConfigToConfigDir();

    expect(ran).toBe(false);
    expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(false);
    expect(existsSync(join(dataDir, '.migrations'))).toBe(false);
    expect(existsSync(configDirGlobalConfigPath())).toBe(false);
  });

  it('Finding 1: bare resolveCredentials() read leaves filesystem byte-identical while falling back to legacy', () => {
    const { dataDir, configDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    const raw = JSON.stringify({
      llm: { providers: { openai: { apiKey: 'sk-read-only-legacy' } } },
    });
    writeFileSync(source, raw, 'utf-8');

    const result = resolveCredentials('openai');

    expect(result.apiKey).toBe('sk-read-only-legacy');
    expect(result.source).toBe('global-config');
    // Filesystem must be completely unchanged — no migration, no marker, no target created.
    expect(existsSync(source)).toBe(true);
    expect(readFileSync(source, 'utf-8')).toBe(raw);
    expect(existsSync(configDirGlobalConfigPath())).toBe(false);
    expect(existsSync(configDir)).toBe(false);
    expect(existsSync(join(dataDir, '.migrations'))).toBe(false);
  });

  it('Finding 2: backs up BOTH existing target and source with timestamps before writing', async () => {
    const { configDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    const target = configDirGlobalConfigPath();
    mkdirSync(configDir, { recursive: true });

    const originalTarget = JSON.stringify({ harness: { active: 'pi' }, shared: 'target' });
    const originalSource = JSON.stringify({ daemon: { autoStart: false }, shared: 'source' });
    writeFileSync(target, originalTarget, { mode: 0o644 });
    writeFileSync(source, originalSource, { mode: 0o644 });

    const mod = (await import('../global-config-migration.js')) as Record<string, unknown>;
    expect(typeof mod['migrateGlobalConfig']).toBe('function');
    const migrateGlobalConfig = mod['migrateGlobalConfig'] as () => {
      migrated: boolean;
      targetBackupPath: string | null;
      sourceBackupPaths: string[];
      conflicts: string[];
    };

    const result = migrateGlobalConfig();

    expect(result.migrated).toBe(true);
    expect(result.targetBackupPath).toBeTruthy();
    expect(existsSync(result.targetBackupPath!)).toBe(true);
    expect(readFileSync(result.targetBackupPath!, 'utf-8')).toBe(originalTarget);
    expect(result.sourceBackupPaths.length).toBe(1);
    expect(existsSync(result.sourceBackupPaths[0]!)).toBe(true);
    expect(readFileSync(result.sourceBackupPaths[0]!, 'utf-8')).toBe(originalSource);
    if (process.platform !== 'win32') {
      expect(modeOf(result.targetBackupPath!)).toBe(0o600);
      expect(modeOf(result.sourceBackupPaths[0]!)).toBe(0o600);
      expect(modeOf(target)).toBe(0o600);
    }
  });

  it('Finding 3: reports every conflicting key path in result and stderr without leaking secret values', async () => {
    const { configDir } = stageTempHome();
    const source = legacyGlobalConfigPath();
    const target = configDirGlobalConfigPath();
    mkdirSync(configDir, { recursive: true });

    const targetSecret = 'sk-target-super-secret-value';
    const sourceSecret = 'sk-source-super-secret-value';
    writeFileSync(
      target,
      JSON.stringify({
        logging: { level: 'warn' },
        same: 'identical',
        llm: { providers: { openai: { apiKey: targetSecret } } },
      }),
      'utf-8',
    );
    writeFileSync(
      source,
      JSON.stringify({
        logging: { level: 'debug' },
        same: 'identical',
        daemon: { autoStart: false },
        llm: { providers: { openai: { apiKey: sourceSecret } } },
      }),
      'utf-8',
    );

    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mod = (await import('../global-config-migration.js')) as Record<string, unknown>;
    expect(typeof mod['migrateGlobalConfig']).toBe('function');
    const migrateGlobalConfig = mod['migrateGlobalConfig'] as () => {
      migrated: boolean;
      conflicts: string[];
      sourceBackupPaths: string[];
    };

    const result = migrateGlobalConfig();

    expect(result.migrated).toBe(true);
    expect(result.conflicts).toEqual(['llm.providers.openai.apiKey', 'logging.level']);
    // Target values kept; source-only key added.
    const merged = JSON.parse(readFileSync(target, 'utf-8')) as Record<string, unknown>;
    expect(merged).toEqual({
      logging: { level: 'warn' },
      same: 'identical',
      daemon: { autoStart: false },
      llm: { providers: { openai: { apiKey: targetSecret } } },
    });
    // Stderr mentions conflicting key paths, NEVER secret values.
    const stderrText = stderrSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(stderrText).toContain('llm.providers.openai.apiKey');
    expect(stderrText).toContain('logging.level');
    expect(stderrText).not.toContain(targetSecret);
    expect(stderrText).not.toContain(sourceSecret);
    // Source backup retained with original source secret recoverable.
    expect(result.sourceBackupPaths.length).toBe(1);
    expect(readFileSync(result.sourceBackupPaths[0]!, 'utf-8')).toContain(sourceSecret);
  });

  it('Finding 5: migrates ~/.cleo/config.json when it differs from getCleoHome()', async () => {
    const { homeDir } = stageTempHome();
    const dotCleoDir = join(homeDir, '.cleo');
    mkdirSync(dotCleoDir, { recursive: true });
    const dotCleoConfig = join(dotCleoDir, 'config.json');
    const raw = JSON.stringify({
      daemon: { autoStart: false },
      llm: { providers: { anthropic: { apiKey: 'sk-from-dot-cleo' } } },
    });
    writeFileSync(dotCleoConfig, raw, 'utf-8');

    // Bare read falls back to ~/.cleo/config.json without writing.
    expect(resolveCredentials('anthropic').apiKey).toBe('sk-from-dot-cleo');
    expect(existsSync(configDirGlobalConfigPath())).toBe(false);

    // Explicit migration migrates ~/.cleo/config.json to canonical target with backup.
    const mod = (await import('../global-config-migration.js')) as Record<string, unknown>;
    expect(typeof mod['migrateGlobalConfig']).toBe('function');
    const migrateGlobalConfig = mod['migrateGlobalConfig'] as () => {
      migrated: boolean;
      migratedSources: string[];
      sourceBackupPaths: string[];
    };

    const result = migrateGlobalConfig();

    expect(result.migrated).toBe(true);
    expect(result.migratedSources).toContain(dotCleoConfig);
    expect(existsSync(configDirGlobalConfigPath())).toBe(true);
    expect(JSON.parse(readFileSync(configDirGlobalConfigPath(), 'utf-8'))).toEqual({
      daemon: { autoStart: false },
      llm: { providers: { anthropic: { apiKey: 'sk-from-dot-cleo' } } },
    });
    expect(existsSync(dotCleoConfig)).toBe(false);
    expect(
      result.sourceBackupPaths.some((p) => existsSync(p) && readFileSync(p, 'utf-8') === raw),
    ).toBe(true);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'Finding 2: on write failure, rolls back backups and leaves source, target, and marker untouched',
    () => {
      const { configDir, dataDir } = stageTempHome();
      const source = legacyGlobalConfigPath();
      const target = configDirGlobalConfigPath();
      mkdirSync(configDir, { recursive: true });
      const rawSource = JSON.stringify({ daemon: { autoStart: false } });
      writeFileSync(source, rawSource, 'utf-8');

      // Make configDir read-only so atomic write to target fails.
      chmodSync(configDir, 0o500);
      try {
        const result = migrateGlobalConfig();
        expect(result.migrated).toBe(false);
        expect(result.skippedReason).toBe('error');
        expect(existsSync(source)).toBe(true);
        expect(readFileSync(source, 'utf-8')).toBe(rawSource);
        expect(existsSync(target)).toBe(false);
        expect(existsSync(join(dataDir, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(
          false,
        );
        // No leftover backup file in dataDir after rolled-back failure.
        expect(result.sourceBackupPaths).toEqual([]);
      } finally {
        chmodSync(configDir, 0o700);
      }
    },
  );
});
