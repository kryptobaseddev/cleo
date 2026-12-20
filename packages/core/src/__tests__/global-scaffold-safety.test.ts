/**
 * Regression & invariant tests for T15309 (AC1–AC3):
 *
 * - AC1: `ensureGlobalHome` never deletes a path any CLEO subsystem writes:
 *        `backups`, `VERSION`, and `schemas` leave `STALE_GLOBAL_ENTRIES`, and
 *        every remaining entry is proven legacy by scanning current writers
 *        across `packages/` (with non-vacuous positive controls proving the
 *        scanner detects live single- and multi-segment global joins).
 * - AC2: Legacy entries are moved into a collision-proof archive directory
 *        (`<cleoHome>/.archive/legacy-<iso>-<random>/`, created via non-recursive
 *        `mkdir`) with a JSON receipt (`receipt.json`, `flag: 'wx'`) instead of
 *        being deleted, and nothing in `global-scaffold.ts` removes recursively.
 *        Two runs in the exact same millisecond create distinct archive folders
 *        and never overwrite each other's files or receipts.
 * - AC3: Running `bootstrapGlobalCleo({})` (postinstall) twice over a global
 *        home holding `backups/sqlite/*.db` snapshots preserves every snapshot
 *        byte-for-byte (plus `VERSION` and `schemas/`).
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
import { _resetCleoPlatformPathsCache } from '@cleocode/paths';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapGlobalCleo } from '../bootstrap.js';
import {
  ensureGlobalHome,
  LEGACY_ARCHIVE_SUBDIR,
  type LegacyArchiveReceipt,
  STALE_GLOBAL_ENTRIES,
} from '../scaffold/global-scaffold.js';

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

/**
 * Build regexes matching global-home path joins (`join(cleoHome, ...)`,
 * `path.join(getCleoHome(), ...)`, template literals) for an entry name.
 *
 * Note: closing quote characters are non-word characters, so we MUST anchor
 * the end of the segment list on `[,)]` (next argument or call close), NEVER
 * on `\b` after a quote.
 */
function buildGlobalWriterPatterns(entry: string): {
  directJoin: RegExp;
  wholePathJoin: RegExp;
  templateLiteral: RegExp;
} {
  const homeExpr = '(?:getCleoHome\\(\\)|cleoHome|globalHome|dataRoot|legacyCleoHome)';
  const segments = entry
    .split('/')
    .map((seg) => `['"\`]${escapeRegExp(seg)}['"\`]`)
    .join('\\s*,\\s*');
  return {
    directJoin: new RegExp(`\\bjoin\\s*\\(\\s*${homeExpr}\\s*,\\s*${segments}\\s*[,)]`),
    wholePathJoin: new RegExp(
      `\\bjoin\\s*\\(\\s*${homeExpr}\\s*,\\s*['"\`]${escapeRegExp(entry)}['"\`]\\s*[,)]`,
    ),
    templateLiteral: new RegExp(
      `\\$\\{\\s*${homeExpr}\\s*\\}/${escapeRegExp(entry)}(?=[/\`"'\`\\s})])`,
    ),
  };
}

function scanGlobalWriters(
  sourceFiles: readonly string[],
  entries: readonly string[],
): Array<{ entry: string; file: string; line: number; text: string }> {
  const compiled = entries.map((entry) => ({ entry, ...buildGlobalWriterPatterns(entry) }));
  const hits: Array<{ entry: string; file: string; line: number; text: string }> = [];

  for (const file of sourceFiles) {
    const lines = readFileSync(file, 'utf-8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      for (const { entry, directJoin, wholePathJoin, templateLiteral } of compiled) {
        if (directJoin.test(line) || wholePathJoin.test(line) || templateLiteral.test(line)) {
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
  return hits;
}

let suiteRoot: string;
let runDir: string;
let homeDir: string;
let cleoHome: string;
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
  projectDir = join(runDir, 'project');
  for (const d of [
    homeDir,
    cleoHome,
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
  vi.stubEnv('CLEO_CONFIG_HOME', join(runDir, 'cleo-config'));
  vi.stubEnv('XDG_DATA_HOME', join(runDir, 'data-home'));
  vi.stubEnv('XDG_CONFIG_HOME', join(runDir, 'config-home'));
  vi.stubEnv('XDG_CACHE_HOME', join(runDir, 'cache-home'));
  vi.stubEnv('CLEO_ROOT', projectDir);
  vi.stubEnv('CLEO_DIR', join(projectDir, '.cleo'));
  for (const name of ['AGENTS_HOME', 'CLAUDE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    vi.stubEnv(name, undefined);
  }
  _resetCleoPlatformPathsCache();
  const { _resetPlatformPathsCache } = await import('../system/platform-paths.js');
  _resetPlatformPathsCache();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetCleoPlatformPathsCache();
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

  it('writer-detection regex is non-vacuous (matches single- and multi-segment global joins)', () => {
    const backups = buildGlobalWriterPatterns('backups');
    expect(backups.directJoin.test("return join(cleoHome, 'backups', 'sqlite');")).toBe(true);
    expect(backups.directJoin.test("join(getCleoHome(), 'backups', 'user-profile')")).toBe(true);
    expect(backups.directJoin.test("path.join(cleoHome, 'backups')")).toBe(true);

    const nested = buildGlobalWriterPatterns('templates/templates');
    expect(nested.directJoin.test("join(getCleoHome(), 'templates', 'templates')")).toBe(true);
    expect(nested.wholePathJoin.test("join(cleoHome, 'templates/templates')")).toBe(true);

    const version = buildGlobalWriterPatterns('VERSION');
    expect(version.directJoin.test("writeFile(join(cleoHome, 'VERSION'), data)")).toBe(true);
    expect(version.directJoin.test("const versionPath = join(dataRoot, 'VERSION');")).toBe(true);

    const schemas = buildGlobalWriterPatterns('schemas');
    expect(schemas.directJoin.test("return join(getCleoHome(), 'schemas');")).toBe(true);
  });

  it('proves every remaining STALE_GLOBAL_ENTRIES item has zero live global-home writers in packages/', () => {
    const sourceFiles = collectNonTestSourceFiles(PACKAGES_DIR).filter(
      (file) => resolve(file) !== resolve(GLOBAL_SCAFFOLD_SRC),
    );
    expect(sourceFiles.length).toBeGreaterThan(100);

    // Positive control against the real codebase: the three removed entries DO
    // have live global-home writers caught by this exact scanner.
    const liveControls = scanGlobalWriters(sourceFiles, ['backups', 'VERSION', 'schemas']);
    const liveEntriesFound = new Set(liveControls.map((h) => h.entry));
    expect(liveEntriesFound).toEqual(new Set(['backups', 'VERSION', 'schemas']));

    // Every remaining entry in STALE_GLOBAL_ENTRIES MUST have zero hits.
    const hits = scanGlobalWriters(sourceFiles, STALE_GLOBAL_ENTRIES);
    expect(hits).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// AC2 — Legacy entries archived into collision-proof dirs with a receipt, never deleted
// ---------------------------------------------------------------------------

describe('AC2: ensureGlobalHome archives legacy entries with a receipt and never deletes', () => {
  it('global-scaffold.ts does not import rm or call recursive removal', () => {
    const src = readFileSync(GLOBAL_SCAFFOLD_SRC, 'utf-8');
    expect(src).not.toMatch(/\brm\s*\(/);
    expect(src).not.toMatch(/\brmSync\s*\(/);
    expect(src).not.toMatch(/recursive\s*:\s*true\s*,\s*force\s*:\s*true/);
  });

  it('moves legacy entries into <cleoHome>/.archive/legacy-<iso>-<random>/ with a valid receipt.json', async () => {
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

    expect(existsSync(join(cleoHome, 'brain-worker.pid'))).toBe(false);
    expect(existsSync(join(cleoHome, '.install-state'))).toBe(false);
    expect(existsSync(join(cleoHome, 'adrs'))).toBe(false);
    expect(existsSync(join(cleoHome, 'templates', 'templates'))).toBe(false);

    const archiveRoot = join(cleoHome, LEGACY_ARCHIVE_SUBDIR);
    expect(existsSync(archiveRoot)).toBe(true);
    const archiveDirs = readdirSync(archiveRoot).filter((d) =>
      /^legacy-\d{4}-\d{2}-\d{2}T.+-[0-9a-f]{8}$/.test(d),
    );
    expect(archiveDirs).toHaveLength(1);
    const archiveDir = join(archiveRoot, archiveDirs[0]!);

    expect(readFileSync(join(archiveDir, 'brain-worker.pid'), 'utf-8')).toBe('12345\n');
    expect(readFileSync(join(archiveDir, '.install-state'), 'utf-8')).toBe('legacy-state\n');
    expect(readFileSync(join(archiveDir, 'adrs', 'ADR-001.md'), 'utf-8')).toBe('# Legacy ADR\n');
    expect(readFileSync(join(archiveDir, 'templates', 'templates', 'nested.md'), 'utf-8')).toBe(
      'nested template content\n',
    );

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

  it('two runs in the exact same millisecond create distinct archive dirs without overwriting files or receipts', async () => {
    const fixedIso = '2026-12-20T19:00:00.000Z';
    vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(fixedIso);

    // Run 1: archive first legacy file.
    writeFileSync(join(cleoHome, 'brain-worker.pid'), 'run-1-pid\n', 'utf-8');
    await ensureGlobalHome();

    // Run 2 in the exact same millisecond: archive another legacy file with the same name.
    writeFileSync(join(cleoHome, 'brain-worker.pid'), 'run-2-pid\n', 'utf-8');
    await ensureGlobalHome();

    const archiveRoot = join(cleoHome, LEGACY_ARCHIVE_SUBDIR);
    const archiveDirs = readdirSync(archiveRoot)
      .filter((d) => d.startsWith('legacy-2026-12-20T19-00-00-000Z-'))
      .sort();
    expect(archiveDirs).toHaveLength(2);
    expect(archiveDirs[0]).not.toBe(archiveDirs[1]);

    const payloads = archiveDirs
      .map((d) => readFileSync(join(archiveRoot, d, 'brain-worker.pid'), 'utf-8'))
      .sort();
    expect(payloads).toEqual(['run-1-pid\n', 'run-2-pid\n']);

    // Both receipts survived intact and match their respective archive dirs.
    for (const d of archiveDirs) {
      const dirAbs = join(archiveRoot, d);
      const receipt = JSON.parse(
        readFileSync(join(dirAbs, 'receipt.json'), 'utf-8'),
      ) as LegacyArchiveReceipt;
      expect(receipt.schemaVersion).toBe(1);
      expect(receipt.archivedAt).toBe(fixedIso);
      expect(receipt.archiveDir).toBe(dirAbs);
      expect(receipt.entries).toHaveLength(1);
      expect(receipt.entries[0]?.entry).toBe('brain-worker.pid');
    }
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
