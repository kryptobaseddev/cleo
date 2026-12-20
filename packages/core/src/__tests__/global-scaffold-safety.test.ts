/**
 * Regression & invariant tests for T15309:
 *
 * - AC1: `ensureGlobalHome` never deletes a path any CLEO subsystem writes:
 *        `backups`, `VERSION`, and `schemas` leave `STALE_GLOBAL_ENTRIES`, and
 *        every remaining entry is proven legacy by scanning current writers
 *        across `packages/`.
 * - AC2: Legacy entries are moved into `<cleoHome>/.archive/legacy-<iso>/` with
 *        a JSON receipt (`receipt.json`) instead of being deleted, and nothing
 *        in `global-scaffold.ts` removes recursively.
 * - AC3: Running `bootstrapGlobalCleo({})` (postinstall) twice over a global
 *        home holding `backups/sqlite/*.db` snapshots preserves every snapshot
 *        byte-for-byte (plus `VERSION` and `schemas/`).
 * - AC4: Global config path is one canonical location (`<platformPaths.config>/config.json`):
 *        `cleo config --global` (`setConfigValue` / `resolveCleoConfig` /
 *        `getConfigValue`), `setup` (`WizardRunner`), `llm` (`resolveCredentials`),
 *        `logger`, and `ensureGlobalHome` all read and write the exact same file,
 *        with one-time forward migration from legacy `<cleoHome>/config.json`.
 *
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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _resetCleoPlatformPathsCache, getGlobalConfigPath } from '@cleocode/paths';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapGlobalCleo } from '../bootstrap.js';
import { getConfigValue as getRegistryConfigValue, resolveCleoConfig } from '../config/registry.js';
import { getConfigValue as getLegacyConfigValue, setConfigValue } from '../config.js';
import { clearAnthropicKeyCache, resolveCredentials } from '../llm/credentials.js';
import {
  _resetGlobalConfigMigrationLatch,
  configDirGlobalConfigPath,
  legacyGlobalConfigPath,
} from '../llm/global-config-migration.js';
import { resolveLoggerConfig } from '../logger.js';
import {
  ensureGlobalHome,
  LEGACY_ARCHIVE_SUBDIR,
  type LegacyArchiveReceipt,
  STALE_GLOBAL_ENTRIES,
} from '../scaffold/global-scaffold.js';
import { createIdentitySection, StubWizardIO, WizardRunner } from '../setup/index.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..', '..', '..', '..');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');
const GLOBAL_SCAFFOLD_SRC = join(PACKAGES_DIR, 'core', 'src', 'scaffold', 'global-scaffold.ts');

/** Walk non-test TypeScript/JavaScript source files under `packages/`. */
function collectNonTestSourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name === 'build' ||
        entry.name === '__tests__' ||
        entry.name === '__fixtures__' ||
        entry.name === '.svelte-kit'
      ) {
        continue;
      }
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (
        !/\.(ts|mts|cts|js|mjs|cjs)$/.test(entry.name) ||
        /\.(test|spec)\.(ts|mts|cts|js|mjs|cjs)$/.test(entry.name)
      ) {
        continue;
      }
      out.push(abs);
    }
  };
  walk(root);
  return out;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

let suiteRoot: string;
let runDir: string;
let homeDir: string;
let cleoHome: string;
let cleoConfigHome: string;
let projectDir: string;

beforeAll(() => {
  suiteRoot = mkdtempSync(join(process.env['CLEO_HOME'] ?? tmpdir(), 'global-scaffold-safety-'));
});

afterAll(() => {
  rmSync(suiteRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  runDir = mkdtempSync(join(suiteRoot, 'run-'));
  homeDir = join(runDir, 'home');
  cleoHome = join(runDir, 'cleo-data');
  cleoConfigHome = join(runDir, 'cleo-config');
  projectDir = join(runDir, 'project');
  for (const d of [
    homeDir,
    cleoHome,
    cleoConfigHome,
    join(projectDir, '.cleo'),
    join(runDir, 'data-home'),
    join(runDir, 'config-home'),
    join(runDir, 'cache-home'),
  ]) {
    mkdirSync(d, { recursive: true });
  }
  vi.stubEnv('HOME', homeDir);
  vi.stubEnv('USERPROFILE', homeDir);
  vi.stubEnv('CLEO_HOME', cleoHome);
  vi.stubEnv('CLEO_CONFIG_HOME', cleoConfigHome);
  vi.stubEnv('XDG_DATA_HOME', join(runDir, 'data-home'));
  vi.stubEnv('XDG_CONFIG_HOME', join(runDir, 'config-home'));
  vi.stubEnv('XDG_CACHE_HOME', join(runDir, 'cache-home'));
  vi.stubEnv('CLEO_ROOT', projectDir);
  vi.stubEnv('CLEO_DIR', join(projectDir, '.cleo'));
  for (const name of [
    'AGENTS_HOME',
    'CLAUDE_HOME',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
  ]) {
    vi.stubEnv(name, undefined);
  }
  _resetCleoPlatformPathsCache();
  _resetGlobalConfigMigrationLatch();
  clearAnthropicKeyCache();
  const { _resetPlatformPathsCache } = await import('../system/platform-paths.js');
  _resetPlatformPathsCache();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetCleoPlatformPathsCache();
  _resetGlobalConfigMigrationLatch();
  clearAnthropicKeyCache();
  const { _resetPlatformPathsCache } = await import('../system/platform-paths.js');
  _resetPlatformPathsCache();
});

// ---------------------------------------------------------------------------
// AC1 — STALE_GLOBAL_ENTRIES contains zero live global write targets
// ---------------------------------------------------------------------------

describe('AC1: STALE_GLOBAL_ENTRIES excludes live global writers', () => {
  it('removes backups, VERSION, and schemas from STALE_GLOBAL_ENTRIES', () => {
    const entries = STALE_GLOBAL_ENTRIES as readonly string[];
    expect(entries).not.toContain('backups');
    expect(entries).not.toContain('VERSION');
    expect(entries).not.toContain('schemas');
  });

  it('proves every remaining STALE_GLOBAL_ENTRIES item has zero live global-home writers in packages/', () => {
    const sourceFiles = collectNonTestSourceFiles(PACKAGES_DIR).filter(
      (file) => resolve(file) !== resolve(GLOBAL_SCAFFOLD_SRC),
    );
    expect(sourceFiles.length).toBeGreaterThan(100);

    // Match path joins that root directly in a global CLEO home expression
    // (`getCleoHome()`, `cleoHome`, `globalHome`, `dataRoot`) followed by one
    // of the stale entry segments.
    const hits: Array<{ entry: string; file: string; line: number; text: string }> = [];

    const entryPatterns = STALE_GLOBAL_ENTRIES.map((entry) => {
      const segments = entry
        .split('/')
        .map((seg) => `['"\`]${escapeRegExp(seg)}['"\`]`)
        .join('\\s*,\\s*');
      return {
        entry,
        directJoin: new RegExp(
          `\\bjoin\\s*\\(\\s*(?:getCleoHome\\(\\)|cleoHome|globalHome|dataRoot)\\s*,\\s*${segments}\\b`,
        ),
        wholePathJoin: new RegExp(
          `\\bjoin\\s*\\(\\s*(?:getCleoHome\\(\\)|cleoHome|globalHome|dataRoot)\\s*,\\s*['"\`]${escapeRegExp(entry)}['"\`]`,
        ),
      };
    });

    for (const file of sourceFiles) {
      const lines = readFileSync(file, 'utf-8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        // Skip pure comment lines.
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        for (const { entry, directJoin, wholePathJoin } of entryPatterns) {
          if (directJoin.test(line) || wholePathJoin.test(line)) {
            hits.push({
              entry,
              file: relative(REPO_ROOT, file),
              line: i + 1,
              text: line.trim(),
            });
          }
        }
      }
    }

    expect(hits).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// AC2 — Legacy entries archived with a JSON receipt, never deleted recursively
// ---------------------------------------------------------------------------

describe('AC2: ensureGlobalHome archives legacy entries with a receipt and never deletes', () => {
  it('global-scaffold.ts does not import rm or call recursive removal', () => {
    const src = readFileSync(GLOBAL_SCAFFOLD_SRC, 'utf-8');
    expect(src).not.toMatch(/\brm\s*\(/);
    expect(src).not.toMatch(/\brmSync\s*\(/);
    expect(src).not.toMatch(/recursive\s*:\s*true\s*,\s*force\s*:\s*true/);
  });

  it('moves legacy entries into <cleoHome>/.archive/legacy-<iso>/ with a valid receipt.json', async () => {
    // Seed several legacy entries (file, directory tree, nested path).
    writeFileSync(join(cleoHome, 'brain-worker.pid'), '12345\n', 'utf-8');
    writeFileSync(join(cleoHome, '.install-state'), 'legacy-state\n', 'utf-8');
    mkdirSync(join(cleoHome, 'adrs'), { recursive: true });
    writeFileSync(join(cleoHome, 'adrs', 'ADR-001.md'), '# Legacy ADR\n', 'utf-8');
    mkdirSync(join(cleoHome, 'templates', 'templates'), { recursive: true });
    writeFileSync(
      join(cleoHome, 'templates', 'templates', 'nested.md'),
      'nested template content\n',
      'utf-8',
    );

    await ensureGlobalHome();

    // Originals are no longer at the global home root.
    expect(existsSync(join(cleoHome, 'brain-worker.pid'))).toBe(false);
    expect(existsSync(join(cleoHome, '.install-state'))).toBe(false);
    expect(existsSync(join(cleoHome, 'adrs'))).toBe(false);
    expect(existsSync(join(cleoHome, 'templates', 'templates'))).toBe(false);

    // One archive folder under <cleoHome>/.archive/legacy-<iso>/ was created.
    const archiveRoot = join(cleoHome, LEGACY_ARCHIVE_SUBDIR);
    expect(existsSync(archiveRoot)).toBe(true);
    const archiveDirs = readdirSync(archiveRoot).filter((d) => d.startsWith('legacy-'));
    expect(archiveDirs).toHaveLength(1);
    const archiveDir = join(archiveRoot, archiveDirs[0]!);

    // Every moved entry survived with exact original contents.
    expect(readFileSync(join(archiveDir, 'brain-worker.pid'), 'utf-8')).toBe('12345\n');
    expect(readFileSync(join(archiveDir, '.install-state'), 'utf-8')).toBe('legacy-state\n');
    expect(readFileSync(join(archiveDir, 'adrs', 'ADR-001.md'), 'utf-8')).toBe('# Legacy ADR\n');
    expect(readFileSync(join(archiveDir, 'templates', 'templates', 'nested.md'), 'utf-8')).toBe(
      'nested template content\n',
    );

    // Receipt JSON lists every archived entry with from/to paths.
    const receiptPath = join(archiveDir, 'receipt.json');
    expect(existsSync(receiptPath)).toBe(true);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf-8')) as LegacyArchiveReceipt;
    expect(receipt.schemaVersion).toBe(1);
    expect(receipt.cleoHome).toBe(cleoHome);
    expect(receipt.archiveDir).toBe(archiveDir);
    expect(receipt.entries.map((e) => e.entry).sort()).toEqual([
      '.install-state',
      'adrs',
      'brain-worker.pid',
      'templates/templates',
    ]);
    for (const item of receipt.entries) {
      expect(existsSync(item.to)).toBe(true);
      expect(item.sourceHome).toBe(cleoHome);
    }

    // Idempotent: a second call with no legacy entries left creates no extra archive dir.
    await ensureGlobalHome();
    const archiveDirsAfterSecond = readdirSync(archiveRoot).filter((d) => d.startsWith('legacy-'));
    expect(archiveDirsAfterSecond).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// AC3 — Postinstall bootstrap twice preserves backups/sqlite snapshots byte-for-byte
// ---------------------------------------------------------------------------

describe('AC3: bootstrapGlobalCleo preserves backups/sqlite snapshots byte-for-byte across upgrades', () => {
  it('runs bootstrapGlobalCleo twice and every backups/sqlite snapshot, VERSION, and schema survives byte-for-byte', async () => {
    const sqliteBackupDir = join(cleoHome, 'backups', 'sqlite');
    const schemasDir = join(cleoHome, 'schemas');
    mkdirSync(sqliteBackupDir, { recursive: true });
    mkdirSync(schemasDir, { recursive: true });

    const snapA = Buffer.from([
      0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33,
      0x00, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04,
    ]);
    const snapB = Buffer.from('SQLite format 3\0snapshot-2026-12-20-payload-bytes-948MB-guard');
    const versionBytes = Buffer.from('2026.12.14\nmode=prod-npm\n');
    const schemaBytes = Buffer.from('{"schemaVersion":"1.0.0","title":"preserved"}\n');

    const files = new Map<string, { bytes: Buffer; digest: string }>([
      [join(sqliteBackupDir, 'cleo-20260521-120000.db'), { bytes: snapA, digest: sha256(snapA) }],
      [join(sqliteBackupDir, 'cleo-20261220-090000.db'), { bytes: snapB, digest: sha256(snapB) }],
      [join(cleoHome, 'VERSION'), { bytes: versionBytes, digest: sha256(versionBytes) }],
      [join(schemasDir, 'config.schema.json'), { bytes: schemaBytes, digest: sha256(schemaBytes) }],
    ]);

    for (const [filePath, { bytes }] of files) {
      writeFileSync(filePath, bytes);
    }

    // Run postinstall bootstrap TWICE (simulating two consecutive upgrades).
    await bootstrapGlobalCleo({});
    await bootstrapGlobalCleo({});

    for (const [filePath, expected] of files) {
      expect(existsSync(filePath)).toBe(true);
      const actual = readFileSync(filePath);
      expect(sha256(actual)).toBe(expected.digest);
      expect(actual.equals(expected.bytes)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// AC4 — Unified global config path across config --global, setup, LLM, logger, scaffold
// ---------------------------------------------------------------------------

describe('AC4: single canonical global config path across all readers and writers', () => {
  it('migrates legacy <cleoHome>/config.json forward once and unifies config --global, setup, LLM, logger, and scaffold', async () => {
    const canonicalPath = getGlobalConfigPath();
    const legacyPath = legacyGlobalConfigPath();

    expect(canonicalPath).toBe(join(cleoConfigHome, 'config.json'));
    expect(configDirGlobalConfigPath()).toBe(canonicalPath);
    expect(canonicalPath).not.toBe(legacyPath);

    // Seed a legacy data-dir global config (pre-unification install).
    writeFileSync(
      legacyPath,
      JSON.stringify({
        logging: { level: 'warn' },
        llm: { providers: { openai: { apiKey: 'sk-unified-key' } } },
      }),
      'utf-8',
    );

    // 1. Reading via `cleo config --global` (registry) migrates the legacy file forward once.
    const resolvedGlobal = await resolveCleoConfig({ scope: 'global', projectRoot: projectDir });
    expect((resolvedGlobal['logging'] as { level?: string } | undefined)?.level).toBe('warn');
    expect(existsSync(canonicalPath)).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(`${legacyPath}.pre-e1-bak`)).toBe(true);

    // 2. `cleo config set --global` writes to the exact same canonical file.
    await setConfigValue('logging.level', 'debug', projectDir, { global: true });
    expect(existsSync(legacyPath)).toBe(false);
    expect(
      await getRegistryConfigValue('logging.level', { scope: 'global', projectRoot: projectDir }),
    ).toBe('debug');
    expect((await getLegacyConfigValue<string>('logging.level', projectDir)).value).toBe('debug');

    // 3. `cleo setup` (identity section) writes to the exact same canonical file.
    const runner = new WizardRunner([createIdentitySection()]);
    const setupResult = await runner.runSection('identity', new StubWizardIO(), {
      nonInteractive: true,
      agentName: 'UnifiedCleo',
      projectRoot: projectDir,
    });
    expect(setupResult.changed).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);
    expect(
      await getRegistryConfigValue('agent.name', { scope: 'global', projectRoot: projectDir }),
    ).toBe('UnifiedCleo');

    // 4. LLM credentials resolver reads the provider key from the exact same canonical file.
    const creds = resolveCredentials('openai');
    expect(creds.source).toBe('global-config');
    expect(creds.apiKey).toBe('sk-unified-key');

    // 5. Logger reads logging.level from the exact same canonical file.
    const loggerCfg = resolveLoggerConfig(join(projectDir, '.cleo'));
    expect(loggerCfg.level).toBe('debug');

    // 6. `ensureGlobalHome()` preserves the canonical file and never recreates `<cleoHome>/config.json`.
    await ensureGlobalHome();
    expect(existsSync(legacyPath)).toBe(false);
    const finalJson = JSON.parse(readFileSync(canonicalPath, 'utf-8')) as Record<string, unknown>;
    expect((finalJson['agent'] as { name?: string } | undefined)?.name).toBe('UnifiedCleo');
    expect((finalJson['logging'] as { level?: string } | undefined)?.level).toBe('debug');
  });
});
