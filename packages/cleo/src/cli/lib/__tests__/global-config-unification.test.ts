/**
 * End-to-end verification (T15338 AC1-AC3 · T15309 AC4) that EVERY reader and
 * writer of the global `config.json` resolves the single canonical path from
 * `@cleocode/paths` (`getGlobalConfigPath()`), that the one-time migration
 * merges keys losslessly with mode 0600 and a same-path guard, and that tests
 * isolate `CLEO_HOME` and `CLEO_CONFIG_HOME` without touching the real home.
 *
 * Covers:
 * - `cleo config --global` (`setConfigValue` / `loadConfig` / `config/registry`)
 * - `cleo setup` (`WizardRunner`)
 * - first-run detection (`detectFirstRun()`)
 * - LLM credentials (`resolveCredentials()`)
 * - file logger (`resolveLoggerConfig()`)
 * - daemon service installer (`install-daemon-service.mjs :: readGlobalAutoStart`)
 * - sentient daemon (`getSentientDaemonStatus`) and daemon-api (`_writeSuperviseStudioConfig`)
 * - global scaffold (`ensureGlobalHome`)
 * - static source audit proving zero non-SSoT global config path joins remain
 * - real-home untouched assertion (AC3)
 *
 * @task T15338
 * @task T15309
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { loadConfig, setConfigValue } from '@cleocode/core/config';
import { getConfigValue as getRegistryConfigValue } from '@cleocode/core/config/registry';
import { _resetCredentialPoolSingletonForTests } from '@cleocode/core/llm/credential-pool.js';
import { clearAnthropicKeyCache, resolveCredentials } from '@cleocode/core/llm/credentials.js';
import {
  _resetGlobalConfigMigrationLatch,
  GLOBAL_CONFIG_MIGRATION_MARKER,
} from '@cleocode/core/llm/global-config-migration.js';
import { resolveLoggerConfig } from '@cleocode/core/logger';
import { ensureGlobalHome } from '@cleocode/core/scaffold/global-scaffold.js';
import { getSentientDaemonStatus } from '@cleocode/core/sentient/daemon.js';
import { _writeSuperviseStudioConfig } from '@cleocode/core/sentient/daemon-api.js';
import { createHarnessSection, StubWizardIO, WizardRunner } from '@cleocode/core/setup/index.js';
import { _resetCleoPlatformPathsCache, getGlobalConfigPath } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configMigrateCommand } from '../../commands/config/migrate.js';
import { curatorCommand } from '../../commands/curator.js';
import { detectFirstRun } from '../first-run-detection.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..', '..', '..', '..');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');
const INSTALLER_SCRIPT = join(
  REPO_ROOT,
  'packages',
  'cleo',
  'scripts',
  'install-daemon-service.mjs',
);

interface FileFingerprint {
  exists: boolean;
  sha256: string | null;
  mtimeMs: number | null;
}

function fingerprintFile(filePath: string): FileFingerprint {
  if (!existsSync(filePath)) return { exists: false, sha256: null, mtimeMs: null };
  const st = statSync(filePath);
  const sha256 = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  return { exists: true, sha256, mtimeMs: st.mtimeMs };
}

/**
 * Snapshot every protected real-home `config.json` path (captured by
 * `vitest.setup.ts` before sandboxing) so AC3 can prove no test touched them.
 */
function snapshotProtectedConfigFiles(): Map<string, FileFingerprint> {
  const out = new Map<string, FileFingerprint>();
  const raw = process.env['CLEO_TEST_PROTECTED_DATA_ROOTS'] ?? '';
  for (const root of raw.split(delimiter).filter(Boolean)) {
    const candidate = join(root, 'config.json');
    out.set(candidate, fingerprintFile(candidate));
  }
  return out;
}

function collectNonTestSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '__tests__' ||
      entry.name === 'tests' ||
      entry.name === 'generated'
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectNonTestSourceFiles(full));
    } else if (
      (entry.name.endsWith('.ts') ||
        entry.name.endsWith('.mts') ||
        entry.name.endsWith('.js') ||
        entry.name.endsWith('.mjs')) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.d.ts')
    ) {
      files.push(full);
    }
  }
  return files;
}

let scratch: string;
let cleoHome: string;
let cleoConfigHome: string;
let projectDir: string;
let protectedBefore: Map<string, FileFingerprint>;

beforeEach(() => {
  protectedBefore = snapshotProtectedConfigFiles();
  scratch = mkdtempSync(join(tmpdir(), 'cleo-global-cfg-unify-'));
  cleoHome = join(scratch, 'cleo-data');
  cleoConfigHome = join(scratch, 'cleo-config');
  projectDir = join(scratch, 'project');
  mkdirSync(cleoHome, { recursive: true });
  mkdirSync(join(projectDir, '.cleo'), { recursive: true });

  vi.stubEnv('HOME', join(scratch, 'home'));
  vi.stubEnv('USERPROFILE', join(scratch, 'home'));
  vi.stubEnv('CLEO_HOME', cleoHome);
  vi.stubEnv('CLEO_CONFIG_HOME', cleoConfigHome);
  vi.stubEnv('XDG_DATA_HOME', join(scratch, 'xdg-data'));
  vi.stubEnv('XDG_CONFIG_HOME', join(scratch, 'xdg-config'));
  vi.stubEnv('CLEO_ROOT', projectDir);
  vi.stubEnv('CLEO_DIR', join(projectDir, '.cleo'));
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', undefined);

  _resetCleoPlatformPathsCache();
  _resetGlobalConfigMigrationLatch();
  _resetCredentialPoolSingletonForTests();
  clearAnthropicKeyCache();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetCleoPlatformPathsCache();
  _resetGlobalConfigMigrationLatch();
  _resetCredentialPoolSingletonForTests();
  clearAnthropicKeyCache();
  rmSync(scratch, { recursive: true, force: true });

  // AC3: verify every protected real-home config.json remained untouched.
  const protectedAfter = snapshotProtectedConfigFiles();
  for (const [path, before] of protectedBefore) {
    expect(protectedAfter.get(path), `real home path modified: ${path}`).toEqual(before);
  }
});

describe('T15338 / T15309 AC4: unified global config path across every reader and writer', () => {
  it('config --global, setup, first-run, LLM credentials, logger, daemon, and installer share getGlobalConfigPath()', async () => {
    const canonical = getGlobalConfigPath();
    expect(canonical).toBe(join(cleoConfigHome, 'config.json'));

    // Before any global config exists, first-run detection returns true.
    expect(await detectFirstRun()).toBe(true);

    // 1. `cleo config set --global` writes canonical config (NOT <cleoHome>/config.json).
    await setConfigValue('llm.providers.openai.apiKey', 'sk-first-run-unified', projectDir, {
      global: true,
    });
    await setConfigValue('logging.level', 'debug', projectDir, { global: true });
    await setConfigValue('daemon.autoStart', 'false', projectDir, { global: true });
    expect(existsSync(canonical)).toBe(true);
    expect(existsSync(join(cleoHome, 'config.json'))).toBe(false);

    // 2. First-run detection immediately sees the same file and returns false.
    expect(await detectFirstRun()).toBe(false);

    // 3. `cleo setup` writes into the exact same canonical config file.
    const runner = new WizardRunner([createHarnessSection()]);
    const io = new StubWizardIO();
    const setupResult = await runner.runSection('harness', io, {
      nonInteractive: true,
      harness: 'claude-code',
      projectRoot: projectDir,
    });
    expect(setupResult.changed).toBe(true);
    expect(existsSync(join(cleoHome, 'config.json'))).toBe(false);

    // 4. `config/registry`, `loadConfig`, and LLM credentials all read the same file.
    expect(
      await getRegistryConfigValue('llm.providers.openai.apiKey', {
        scope: 'global',
        projectRoot: projectDir,
      }),
    ).toBe('sk-first-run-unified');
    expect(
      await getRegistryConfigValue('harness.active', {
        scope: 'global',
        projectRoot: projectDir,
      }),
    ).toBe('claude-code');
    const loaded = await loadConfig(projectDir);
    expect(loaded.logging.level).toBe('debug');
    expect(resolveCredentials('openai')).toMatchObject({
      apiKey: 'sk-first-run-unified',
      source: 'global-config',
    });

    // 5. `logger.ts` (`resolveLoggerConfig`) reads the same canonical config.
    expect(resolveLoggerConfig(join(projectDir, '.cleo')).level).toBe('debug');

    // 6. `install-daemon-service.mjs` (`readGlobalAutoStart`) reads the same canonical config.
    const installer = (await import(INSTALLER_SCRIPT)) as { readGlobalAutoStart: () => boolean };
    expect(installer.readGlobalAutoStart()).toBe(false);

    // 7. `daemon-api.ts` (`_writeSuperviseStudioConfig`) writes canonical config,
    //    and `sentient/daemon.ts` (`getSentientDaemonStatus`) reads it back.
    await _writeSuperviseStudioConfig(false);
    expect(existsSync(join(cleoHome, 'config.json'))).toBe(false);
    const daemonStatus = await getSentientDaemonStatus(projectDir);
    expect(daemonStatus.supervisesStudio).toBe(false);
    expect(daemonStatus.studioStatus).toBe('disabled');

    // 8. `curator.ts` (`cleo curator status`) reads `daemon.curator.*` from canonical config.
    await setConfigValue('daemon.curator.enabled', 'true', projectDir, { global: true });
    await setConfigValue('daemon.curator.runEveryHours', '12', projectDir, { global: true });
    const stdoutChunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    const statusSub = (
      curatorCommand.subCommands as Record<string, { run?: (ctx: unknown) => Promise<void> }>
    )?.status;
    await statusSub?.run?.({ args: {}, rawArgs: [], cmd: statusSub });
    stdoutSpy.mockRestore();
    const curatorEnvelope = JSON.parse(stdoutChunks.join('')) as {
      data?: { enabled?: boolean; runEveryHours?: number; configPath?: string };
    };
    expect(curatorEnvelope.data).toMatchObject({
      enabled: true,
      runEveryHours: 12,
      configPath: canonical,
    });

    // 9. `ensureGlobalHome()` respects canonical config and never writes <cleoHome>/config.json.
    await ensureGlobalHome();
    expect(existsSync(join(cleoHome, 'config.json'))).toBe(false);
    // Existing keys written above are still intact at mode 0600.
    const finalCfg = JSON.parse(readFileSync(canonical, 'utf-8')) as Record<string, unknown>;
    expect(finalCfg).toMatchObject({
      harness: { active: 'claude-code' },
      logging: { level: 'debug' },
      daemon: { autoStart: false, superviseStudio: false },
    });
    if (process.platform !== 'win32') {
      expect(statSync(canonical).mode & 0o777).toBe(0o600);
    }
  });

  it('AC2: bare reads fall back read-only, and explicit `cleo config migrate` merges losslessly with backups & conflict report (even after v1 marker)', async () => {
    const canonical = getGlobalConfigPath();
    mkdirSync(cleoConfigHome, { recursive: true });
    mkdirSync(join(cleoHome, '.migrations'), { recursive: true });
    // Pre-existing v1 marker must not suppress v2 merge.
    writeFileSync(join(cleoHome, '.migrations', 'config-dir-v1.done'), '2026-05-01T00:00:00Z\n');

    // Target has OpenAI key + harness; legacy source has Anthropic key + daemon.autoStart + conflicting OpenAI key.
    const originalTarget = JSON.stringify({
      harness: { active: 'pi' },
      llm: { providers: { openai: { apiKey: 'sk-target-wins' } } },
    });
    const originalLegacy = JSON.stringify({
      daemon: { autoStart: false },
      llm: {
        providers: {
          openai: { apiKey: 'sk-legacy-loses' },
          anthropic: { apiKey: 'sk-legacy-preserved' },
        },
      },
    });
    writeFileSync(canonical, originalTarget, { mode: 0o644 });
    writeFileSync(join(cleoHome, 'config.json'), originalLegacy, { mode: 0o644 });

    // Bare read resolves keys from both files without mutating disk.
    expect(
      await getRegistryConfigValue('daemon.autoStart', {
        scope: 'global',
        projectRoot: projectDir,
      }),
    ).toBe(false);
    expect(resolveCredentials('openai').apiKey).toBe('sk-target-wins');
    expect(resolveCredentials('anthropic').apiKey).toBe('sk-legacy-preserved');
    expect(existsSync(join(cleoHome, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(false);
    expect(existsSync(join(cleoHome, 'config.json'))).toBe(true);

    // Explicit `cleo config migrate` performs the merge, writes backups, and reports conflicts.
    const stdoutChunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    await configMigrateCommand.run?.({
      args: { force: false, json: true } as never,
      cmd: configMigrateCommand,
      rawArgs: [],
      data: undefined,
    });
    stdoutSpy.mockRestore();

    const envelope = JSON.parse(stdoutChunks.join('')) as {
      data?: {
        migrated?: boolean;
        merged?: boolean;
        conflicts?: string[];
        targetBackupPath?: string | null;
        sourceBackupPaths?: string[];
      };
    };
    expect(envelope.data?.migrated).toBe(true);
    expect(envelope.data?.merged).toBe(true);
    expect(envelope.data?.conflicts).toEqual(['llm.providers.openai.apiKey']);
    expect(envelope.data?.targetBackupPath).toBeTruthy();
    expect(readFileSync(envelope.data!.targetBackupPath!, 'utf-8')).toBe(originalTarget);
    expect(envelope.data?.sourceBackupPaths).toHaveLength(1);
    expect(readFileSync(envelope.data!.sourceBackupPaths![0]!, 'utf-8')).toBe(originalLegacy);

    expect(existsSync(join(cleoHome, '.migrations', GLOBAL_CONFIG_MIGRATION_MARKER))).toBe(true);
    expect(existsSync(join(cleoHome, 'config.json'))).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(canonical).mode & 0o777).toBe(0o600);
    }
  });

  it('AC1: zero non-SSoT global config path joins remain in packages/ source files', () => {
    const allowedFiles = new Set([
      resolve(PACKAGES_DIR, 'paths', 'src', 'cleo-paths.ts'),
      resolve(PACKAGES_DIR, 'core', 'src', 'llm', 'global-config-migration.ts'),
    ]);
    const bannedPatterns = [
      /join\(\s*getCleoHome\(\)\s*,\s*['"]config\.json['"]\s*\)/,
      /join\(\s*cleoHome\s*,\s*['"]config\.json['"]\s*\)/,
      /join\(\s*paths\.data\s*,\s*['"]config\.json['"]\s*\)/,
      /join\(\s*getCleoPlatformPaths\(\)\.config\s*,\s*['"]config\.json['"]\s*\)/,
      /join\(\s*getCleoConfigDir\(\)\s*,\s*['"]config\.json['"]\s*\)/,
    ];
    const violations: string[] = [];
    for (const file of collectNonTestSourceFiles(PACKAGES_DIR)) {
      if (allowedFiles.has(resolve(file))) continue;
      const src = readFileSync(file, 'utf-8');
      for (const re of bannedPatterns) {
        if (re.test(src)) {
          violations.push(`${file} matched ${re}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('Finding 1: bare reads across every reader leave filesystem byte-identical while falling back to legacy', async () => {
    const legacyPath = join(cleoHome, 'config.json');
    const legacyPayload = JSON.stringify({
      logging: { level: 'debug' },
      daemon: {
        autoStart: false,
        superviseStudio: false,
        curator: { enabled: true, runEveryHours: 6 },
      },
      harness: { active: 'pi' },
      llm: { providers: { openai: { apiKey: 'sk-legacy-read-only' } } },
    });
    writeFileSync(legacyPath, legacyPayload, 'utf-8');

    const snapshotTree = (dir: string): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!existsSync(dir)) return out;
      const walk = (cur: string): void => {
        for (const entry of readdirSync(cur, { withFileTypes: true })) {
          const full = join(cur, entry.name);
          const rel = full.slice(dir.length);
          if (entry.isDirectory()) {
            out[rel] = '<dir>';
            walk(full);
          } else {
            out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
          }
        }
      };
      walk(dir);
      return out;
    };

    const beforeData = snapshotTree(cleoHome);
    const beforeConfig = snapshotTree(cleoConfigHome);

    // Exercise every bare read path.
    const loaded = await loadConfig(projectDir);
    expect(loaded.logging.level).toBe('debug');
    expect(
      await getRegistryConfigValue('daemon.autoStart', {
        scope: 'global',
        projectRoot: projectDir,
      }),
    ).toBe(false);
    expect(resolveCredentials('openai').apiKey).toBe('sk-legacy-read-only');
    expect(resolveLoggerConfig(join(projectDir, '.cleo')).level).toBe('debug');
    const installer = (await import(INSTALLER_SCRIPT)) as { readGlobalAutoStart: () => boolean };
    expect(installer.readGlobalAutoStart()).toBe(false);
    const daemonStatus = await getSentientDaemonStatus(projectDir);
    expect(daemonStatus.supervisesStudio).toBe(false);

    const { getCleoStatus } = await import('@cleocode/core/status');
    const cleoStatus = await getCleoStatus();
    expect(cleoStatus.harness.active).toBe('pi');

    const stdoutChunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    const statusSub = (
      curatorCommand.subCommands as Record<string, { run?: (ctx: unknown) => Promise<void> }>
    )?.status;
    await statusSub?.run?.({ args: {}, rawArgs: [], cmd: statusSub });
    stdoutSpy.mockRestore();
    const curatorEnvelope = JSON.parse(stdoutChunks.join('')) as {
      data?: { enabled?: boolean; runEveryHours?: number };
    };
    expect(curatorEnvelope.data).toMatchObject({ enabled: true, runEveryHours: 6 });

    // Every directory under CLEO_HOME and CLEO_CONFIG_HOME must be byte-identical.
    expect(snapshotTree(cleoHome)).toEqual(beforeData);
    expect(snapshotTree(cleoConfigHome)).toEqual(beforeConfig);
    expect(existsSync(getGlobalConfigPath())).toBe(false);
    expect(existsSync(join(cleoHome, '.migrations'))).toBe(false);
  });

  it('Finding 4: fresh install via ensureGlobalHome() does not create global config.json so detectFirstRun() stays true', async () => {
    expect(existsSync(getGlobalConfigPath())).toBe(false);
    await ensureGlobalHome();
    expect(existsSync(getGlobalConfigPath())).toBe(false);
    expect(await detectFirstRun()).toBe(true);
  });
});
