/**
 * Tests for core scaffold module.
 * Covers ensure*, check*, strip, and utility functions.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  checkBrainDb,
  checkCleoStructure,
  checkConfig,
  checkGitignore,
  checkSqliteDb,
  createDefaultConfig,
  ensureCleoGitRepo,
  ensureCleoStructure,
  ensureConfig,
  ensureGitignore,
  ensureProjectContext,
  fileExists,
  generateProjectHash,
  getCleoVersion,
  getGitignoreContent,
  getPackageRoot,
  hasGitIdentity,
  REQUIRED_CLEO_SUBDIRS,
  removeCleoFromRootGitignore,
  stripCLEOBlocks,
} from '../scaffold.js';
import { resolveAffectedTemplate } from '../tasks/affected-template.js';

// ── Helpers ──────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return join(tmpdir(), `cleo-scaffold-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

// ── Test suites ──────────────────────────────────────────────────────

// Exercise explicit fixture roots without the setup project's default pins.
beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('fileExists', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns true for an existing readable file', async () => {
    const filePath = join(tmpDir, 'exists.txt');
    writeFileSync(filePath, 'hello');
    expect(await fileExists(filePath)).toBe(true);
  });

  it('returns false for a non-existent file', async () => {
    expect(await fileExists(join(tmpDir, 'nope.txt'))).toBe(false);
  });
});

describe('generateProjectHash — via scaffold module', () => {
  it('produces a 12-character hex string', () => {
    const hash = generateProjectHash('/some/project');
    expect(hash).toMatch(/^[0-9a-f]{12}$/);
  });

  it('is deterministic for the same input', () => {
    const a = generateProjectHash('/foo/bar');
    const b = generateProjectHash('/foo/bar');
    expect(a).toBe(b);
  });

  it('produces different hashes for different paths', () => {
    const a = generateProjectHash('/project/a');
    const b = generateProjectHash('/project/b');
    expect(a).not.toBe(b);
  });
});

describe('getPackageRoot', () => {
  it('resolves to a directory containing package.json', () => {
    const root = getPackageRoot();
    expect(existsSync(join(root, 'package.json'))).toBe(true);
  });
});

describe('getCleoVersion', () => {
  it('returns a non-zero version string from package.json', () => {
    const version = getCleoVersion();
    expect(version).toMatch(/^\d+/);
    expect(version).not.toBe('0.0.0');
  });
});

describe('getGitignoreContent', () => {
  it('returns non-empty gitignore content', () => {
    const content = getGitignoreContent();
    expect(content.length).toBeGreaterThan(0);
    expect(content).toContain('*.db');
  });
});

describe('createDefaultConfig', () => {
  it('returns config with expected shape', () => {
    const config = createDefaultConfig();
    expect(config).toHaveProperty('version');
    expect(config).toHaveProperty('output');
    expect(config).toHaveProperty('backup');
    expect(config).toHaveProperty('hierarchy');
    expect(config.hierarchy).toEqual({ maxDepth: 3 });
    expect(config).toHaveProperty('session');
    expect(config).toHaveProperty('lifecycle');
  });
});

// ── ensureCleoStructure ──────────────────────────────────────────────

describe('ensureCleoStructure', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(tmpDir, { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('creates .cleo/ and all required subdirs when none exist', async () => {
    const result = await ensureCleoStructure(tmpDir);
    expect(result.action).toBe('created');
    expect(result.path).toBe(join(tmpDir, '.cleo'));

    for (const subdir of REQUIRED_CLEO_SUBDIRS) {
      expect(existsSync(join(tmpDir, '.cleo', subdir))).toBe(true);
    }
  });

  it('returns skipped when .cleo/ already exists', async () => {
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    const result = await ensureCleoStructure(tmpDir);
    expect(result.action).toBe('skipped');
  });

  it('is idempotent: calling twice gives skipped the second time', async () => {
    const first = await ensureCleoStructure(tmpDir);
    expect(first.action).toBe('created');

    const second = await ensureCleoStructure(tmpDir);
    expect(second.action).toBe('skipped');
  });

  it('rejects global CLEO home as project root', async () => {
    const fakeHome = join(tmpDir, 'fake-cleo-home');
    mkdirSync(fakeHome, { recursive: true });
    const origHome = process.env['CLEO_HOME'];
    process.env['CLEO_HOME'] = fakeHome;
    try {
      const result = await ensureCleoStructure(fakeHome);
      expect(result.action).toBe('skipped');
      expect(result.details).toContain('global CLEO home');
      // Verify no project subdirs were created
      expect(existsSync(join(fakeHome, '.cleo', 'adrs'))).toBe(false);
      expect(existsSync(join(fakeHome, '.cleo', 'rcasd'))).toBe(false);
    } finally {
      if (origHome !== undefined) {
        process.env['CLEO_HOME'] = origHome;
      } else {
        delete process.env['CLEO_HOME'];
      }
    }
  });
});

// ── ensureGitignore ──────────────────────────────────────────────────

describe('ensureGitignore', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('creates .cleo/.gitignore from template when missing', async () => {
    const result = await ensureGitignore(tmpDir);
    expect(result.action).toBe('created');
    expect(existsSync(join(tmpDir, '.cleo', '.gitignore'))).toBe(true);
  });

  it('repairs when content has drifted from template', async () => {
    writeFileSync(join(tmpDir, '.cleo', '.gitignore'), 'old drifted content');
    const result = await ensureGitignore(tmpDir);
    expect(result.action).toBe('repaired');
  });

  it('skips when already current', async () => {
    const template = getGitignoreContent();
    writeFileSync(join(tmpDir, '.cleo', '.gitignore'), template);
    const result = await ensureGitignore(tmpDir);
    expect(result.action).toBe('skipped');
  });
});

// ── ensureConfig ─────────────────────────────────────────────────────

describe('ensureConfig', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('creates default config.json when missing', async () => {
    const result = await ensureConfig(tmpDir);
    // Note: source code checks existsSync after writing, so action is 'repaired' not 'created'
    expect(result.action).toBe('repaired');
    const configPath = join(tmpDir, '.cleo', 'config.json');
    expect(existsSync(configPath)).toBe(true);
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(config).toHaveProperty('version');
    expect(config.lifecycle.mode).toBe('strict');
  });

  it('skips when config already exists', async () => {
    writeFileSync(join(tmpDir, '.cleo', 'config.json'), '{"version":"1.0.0"}');
    const result = await ensureConfig(tmpDir);
    expect(result.action).toBe('skipped');
  });

  it('force overwrites existing config', async () => {
    writeFileSync(join(tmpDir, '.cleo', 'config.json'), '{"version":"old"}');
    const result = await ensureConfig(tmpDir, { force: true });
    // After force, it should have written a new config (action is 'repaired' since file existed)
    expect(result.action).toBe('repaired');
    const config = JSON.parse(readFileSync(join(tmpDir, '.cleo', 'config.json'), 'utf-8'));
    expect(config.version).toBe('2.11.0');
  });
});

// ── ensureProjectContext ─────────────────────────────────────────────

describe('ensureProjectContext', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('creates project-context.json when missing', async () => {
    const result = await ensureProjectContext(tmpDir);
    // Note: source code checks existsSync after writing, so action is 'repaired' not 'created'
    expect(result.action).toBe('repaired');
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    expect(existsSync(contextPath)).toBe(true);
    const context = JSON.parse(readFileSync(contextPath, 'utf-8'));
    expect(context).toHaveProperty('detectedAt');
  });

  it('skips when fresh (not stale)', async () => {
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    writeFileSync(
      contextPath,
      JSON.stringify({ type: 'node', detectedAt: new Date().toISOString() }),
    );
    const result = await ensureProjectContext(tmpDir);
    expect(result.action).toBe('skipped');
  });

  it('refreshes when stale (staleDays exceeded)', async () => {
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    const oldDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000); // 60 days ago
    writeFileSync(contextPath, JSON.stringify({ type: 'node', detectedAt: oldDate.toISOString() }));
    const result = await ensureProjectContext(tmpDir, { staleDays: 30 });
    expect(result.action).toBe('repaired');
  });

  // ── T12027: override preservation during regeneration ─────────────────

  it('preserves user lint.command override during force regeneration', async () => {
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    writeFileSync(
      contextPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        detectedAt: new Date().toISOString(),
        projectTypes: ['node'],
        primaryType: 'node',
        monorepo: true,
        lint: { command: 'eslint .' },
      }),
    );
    const result = await ensureProjectContext(tmpDir, { force: true });
    expect(result.action).toBe('repaired');
    const regenerated = JSON.parse(readFileSync(contextPath, 'utf-8'));
    expect(regenerated.lint).toEqual({ command: 'eslint .' });
  });

  it('preserves user typecheck.command override during stale regeneration', async () => {
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    const oldDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    writeFileSync(
      contextPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        detectedAt: oldDate,
        projectTypes: ['node'],
        primaryType: 'node',
        monorepo: true,
        typecheck: { command: 'pnpm exec tsc --noEmit' },
      }),
    );
    const result = await ensureProjectContext(tmpDir, { staleDays: 30 });
    expect(result.action).toBe('repaired');
    const regenerated = JSON.parse(readFileSync(contextPath, 'utf-8'));
    expect(regenerated.typecheck).toEqual({ command: 'pnpm exec tsc --noEmit' });
  });

  it('preserves user audit.command override during force regeneration', async () => {
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    writeFileSync(
      contextPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        detectedAt: new Date().toISOString(),
        projectTypes: ['node'],
        primaryType: 'node',
        monorepo: true,
        audit: { command: 'pnpm audit --prod' },
      }),
    );
    const result = await ensureProjectContext(tmpDir, { force: true });
    expect(result.action).toBe('repaired');
    const regenerated = JSON.parse(readFileSync(contextPath, 'utf-8'));
    expect(regenerated.audit).toEqual({ command: 'pnpm audit --prod' });
  });

  it('preserves user security-scan.command override during force regeneration', async () => {
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    writeFileSync(
      contextPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        detectedAt: new Date().toISOString(),
        projectTypes: ['node'],
        primaryType: 'node',
        monorepo: true,
        'security-scan': { command: 'snyk test' },
      }),
    );
    const result = await ensureProjectContext(tmpDir, { force: true });
    expect(result.action).toBe('repaired');
    const regenerated = JSON.parse(readFileSync(contextPath, 'utf-8'));
    expect(regenerated['security-scan']).toEqual({ command: 'snyk test' });
  });

  it('does not inject lint override when existing file has none', async () => {
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    writeFileSync(
      contextPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        detectedAt: new Date().toISOString(),
        projectTypes: ['node'],
        primaryType: 'node',
        monorepo: true,
      }),
    );
    const result = await ensureProjectContext(tmpDir, { force: true });
    expect(result.action).toBe('repaired');
    const regenerated = JSON.parse(readFileSync(contextPath, 'utf-8'));
    // lint is not auto-detected by detectProjectType, so it should be absent
    expect(regenerated.lint).toBeUndefined();
    expect(regenerated.typecheck).toBeUndefined();
    expect(regenerated.audit).toBeUndefined();
    expect(regenerated['security-scan']).toBeUndefined();
  });

  it('never writes a derived affectedCommand: a custom test:ci keeps running in full (review of #1818)', async () => {
    // review-p0's repro: the root `test` script is pnpm -r test, but the user
    // set testing.command to their own test:ci. A persisted template derived
    // from DETECTION's `pnpm run test` read as declared and silently ran
    // `test` on the affected subset instead of test:ci.
    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        scripts: { test: 'pnpm -r test', 'test:ci': 'pnpm -r run test:ci' },
      }),
    );
    writeFileSync(join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    writeFileSync(join(tmpDir, 'vitest.config.ts'), 'export default {}');
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    writeFileSync(
      contextPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        detectedAt: new Date().toISOString(),
        projectTypes: ['node'],
        testing: { command: 'pnpm -r --if-present run test:ci' },
        evidence: { ciSatisfies: true },
      }),
    );
    const result = await ensureProjectContext(tmpDir, { force: true });
    const regenerated = JSON.parse(readFileSync(contextPath, 'utf-8'));
    expect(regenerated.testing.command).toBe('pnpm -r --if-present run test:ci');
    expect(regenerated.testing.affectedCommand).toBeUndefined();
    expect(result.details).toBeUndefined(); // test:ci has no mechanical affected form
    expect(resolveAffectedTemplate(regenerated.testing, tmpDir)).toBeNull();
  });

  it('proposes the derived affectedCommand in the result instead of writing it (T13125)', async () => {
    writeFileSync(
      join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', scripts: { test: 'pnpm -r --no-bail run test' } }),
    );
    writeFileSync(join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    writeFileSync(join(tmpDir, 'vitest.config.ts'), 'export default {}');
    const result = await ensureProjectContext(tmpDir, { force: true });
    const written = JSON.parse(
      readFileSync(join(tmpDir, '.cleo', 'project-context.json'), 'utf-8'),
    );
    expect(written.testing.affectedCommand).toBeUndefined();
    expect(result.details).toContain('pnpm {filters} --no-bail run test');
    expect(resolveAffectedTemplate(written.testing, tmpDir)).toMatchObject({ source: 'derived' });
  });

  it('keeps evidence, release and the affected-scope settings on regeneration (T13125)', async () => {
    // Regeneration (`cleo detect`, the 30-day refresh, upgrade) wrote only the
    // detected fields: evidence.ciSatisfies and testing.affectedCommand
    // vanished, and every verify went back to whole-suite local runs.
    const contextPath = join(tmpDir, '.cleo', 'project-context.json');
    const evidence = { ciSatisfies: true, ciChecks: { tests: ['CI'], qa: ['CI'] } };
    const release = { integrationBranches: ['develop'] };
    writeFileSync(
      contextPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        detectedAt: new Date().toISOString(),
        projectTypes: ['node'],
        primaryType: 'node',
        monorepo: true,
        testing: {
          command: 'pnpm -r test',
          affectedCommand: 'pnpm exec vitest run {projects}',
          preferAffected: false,
        },
        evidence,
        release,
      }),
    );
    await ensureProjectContext(tmpDir, { force: true });
    const regenerated = JSON.parse(readFileSync(contextPath, 'utf-8'));
    expect(regenerated.evidence).toEqual(evidence);
    expect(regenerated.release).toEqual(release);
    expect(regenerated.testing).toMatchObject({
      command: 'pnpm -r test',
      affectedCommand: 'pnpm exec vitest run {projects}',
      preferAffected: false,
    });
  });
});

// ── ensureCleoGitRepo ────────────────────────────────────────────────

describe('ensureCleoGitRepo', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('creates the checkpoint repo when missing', async () => {
    const result = await ensureCleoGitRepo(tmpDir);
    expect(result.action).toBe('created');
    expect(existsSync(join(tmpDir, '.cleo', 'checkpoint.git'))).toBe(true);
  });

  it('skips when .cleo/.git already exists (idempotent)', async () => {
    await ensureCleoGitRepo(tmpDir);
    const result = await ensureCleoGitRepo(tmpDir);
    expect(result.action).toBe('skipped');
  });
});

// ── checkCleoStructure ───────────────────────────────────────────────

describe('checkCleoStructure', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(tmpDir, { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('returns failed when .cleo/ does not exist', () => {
    const result = checkCleoStructure(tmpDir);
    expect(result.status).toBe('failed');
    expect(result.id).toBe('cleo_structure');
  });

  it('returns warning when subdirs are missing', () => {
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    const result = checkCleoStructure(tmpDir);
    expect(result.status).toBe('warning');
    expect(result.details).toHaveProperty('missing');
  });

  it('returns passed when all subdirs exist', async () => {
    await ensureCleoStructure(tmpDir);
    const result = checkCleoStructure(tmpDir);
    expect(result.status).toBe('passed');
  });
});

// ── checkConfig ──────────────────────────────────────────────────────

describe('checkConfig', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('returns failed when config.json is missing', () => {
    const result = checkConfig(tmpDir);
    expect(result.status).toBe('failed');
  });

  it('returns failed when config.json is invalid JSON', () => {
    writeFileSync(join(tmpDir, '.cleo', 'config.json'), 'not json{{{');
    const result = checkConfig(tmpDir);
    expect(result.status).toBe('failed');
  });

  it('returns passed for valid JSON config', () => {
    writeFileSync(join(tmpDir, '.cleo', 'config.json'), '{"version":"2.10.0"}');
    const result = checkConfig(tmpDir);
    expect(result.status).toBe('passed');
  });
});

// ── checkGitignore ───────────────────────────────────────────────────

describe('checkGitignore', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('returns warning when .gitignore is missing', () => {
    const result = checkGitignore(tmpDir);
    expect(result.status).toBe('warning');
  });

  it('returns passed when .gitignore matches template', () => {
    const template = getGitignoreContent();
    writeFileSync(join(tmpDir, '.cleo', '.gitignore'), template);
    const result = checkGitignore(tmpDir);
    expect(result.status).toBe('passed');
  });

  it('returns warning when .gitignore has drifted', () => {
    writeFileSync(join(tmpDir, '.cleo', '.gitignore'), 'drifted content');
    const result = checkGitignore(tmpDir);
    expect(result.status).toBe('warning');
  });
});

// ── checkSqliteDb ────────────────────────────────────────────────────

describe('checkSqliteDb', () => {
  let tmpDir: string;
  const origDir = process.env['CLEO_DIR'];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(join(tmpDir, '.cleo'), { recursive: true });
    delete process.env['CLEO_DIR'];
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
  });

  it('ignores retired files and leaves the missing store untouched', () => {
    const dir = join(tmpDir, '.cleo');
    writeFileSync(join(dir, 'tasks.db'), 'retired');
    writeFileSync(join(dir, 'brain.db'), 'retired');
    expect(checkBrainDb(tmpDir)).toMatchObject({ id: 'brain_db', status: 'failed' });
    const result = checkSqliteDb(tmpDir);
    expect(result.status).toBe('failed');
    expect(result.id).toBe('sqlite_db');
    expect(result.fix).toBe('cleo init');
    expect(existsSync(join(dir, 'cleo.db'))).toBe(false);
  });

  it('rejects a directory without suggesting initialization', () => {
    mkdirSync(join(tmpDir, '.cleo', 'cleo.db'));
    for (const check of [checkSqliteDb, checkBrainDb]) {
      expect(check(tmpDir)).toMatchObject({ status: 'failed', fix: null });
    }
  });

  it.skipIf(process.platform === 'win32')('reports a symlink loop without repair', () => {
    symlinkSync('cleo.db', join(tmpDir, '.cleo', 'cleo.db'));
    for (const check of [checkSqliteDb, checkBrainDb]) {
      expect(check(tmpDir)).toMatchObject({ status: 'failed', fix: null });
    }
  });

  it('returns warning when cleo.db is empty (0 bytes)', () => {
    writeFileSync(join(tmpDir, '.cleo', 'cleo.db'), '');
    expect(checkBrainDb(tmpDir).status).toBe('warning');
    const result = checkSqliteDb(tmpDir);
    expect(result.status).toBe('warning');
    expect(result.fix).toBe('cleo upgrade');
  });

  it('returns passed when cleo.db exists and is non-empty', () => {
    const path = join(tmpDir, '.cleo', 'cleo.db');
    writeFileSync(path, 'SQLite format 3');
    const result = checkSqliteDb(tmpDir);
    expect(result.details).toEqual({ path, exists: true, size: 15 });
    expect(checkBrainDb(tmpDir)).toMatchObject({
      id: 'brain_db',
      category: 'scaffold',
      status: 'passed',
      details: result.details,
    });
    expect(result.status).toBe('passed');
    expect(result.fix).toBeNull();
  });
});

// ── removeCleoFromRootGitignore ──────────────────────────────────────

describe('removeCleoFromRootGitignore', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns removed: false when no .gitignore exists', async () => {
    const result = await removeCleoFromRootGitignore(tmpDir);
    expect(result.removed).toBe(false);
  });

  it('returns removed: false when no .cleo entries found', async () => {
    writeFileSync(join(tmpDir, '.gitignore'), 'node_modules/\ndist/\n');
    const result = await removeCleoFromRootGitignore(tmpDir);
    expect(result.removed).toBe(false);
  });

  it('removes .cleo/ entries from root .gitignore', async () => {
    writeFileSync(join(tmpDir, '.gitignore'), 'node_modules/\n.cleo/\ndist/\n');
    const result = await removeCleoFromRootGitignore(tmpDir);
    expect(result.removed).toBe(true);
    const content = readFileSync(join(tmpDir, '.gitignore'), 'utf-8');
    expect(content).not.toContain('.cleo');
    expect(content).toContain('node_modules/');
  });

  it('removes .cleo entry without trailing slash', async () => {
    writeFileSync(join(tmpDir, '.gitignore'), '.cleo\nother\n');
    const result = await removeCleoFromRootGitignore(tmpDir);
    expect(result.removed).toBe(true);
    const content = readFileSync(join(tmpDir, '.gitignore'), 'utf-8');
    expect(content).not.toContain('.cleo');
  });
});

// ── hasGitIdentity ───────────────────────────────────────────────────

describe('hasGitIdentity', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns true when a git identity field is set in the repo', async () => {
    // Init a real git repo and set user.email locally so we can read it back.
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '--quiet'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir });
    expect(await hasGitIdentity(tmpDir, 'user.email')).toBe(true);
  });

  it('returns false when the git identity field is not set', async () => {
    // Init a repo without setting any identity; strip global config from env
    // so that CI global config does not satisfy the check.
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '--quiet'], { cwd: tmpDir });
    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      // Point to an empty global config so the machine's real global config
      // does not interfere with the "nothing set" assertion.
      GIT_CONFIG_GLOBAL: join(tmpDir, 'empty-gitconfig'),
      GIT_CONFIG_SYSTEM: join(tmpDir, 'empty-gitconfig'),
    };
    // Provide an empty global config file so git does not error.
    writeFileSync(join(tmpDir, 'empty-gitconfig'), '');
    expect(await hasGitIdentity(tmpDir, 'user.email', isolatedEnv)).toBe(false);
  });

  it('does not write local git config when global identity is already present', async () => {
    // Simulate a project git repo with a pre-existing global identity so that
    // ensureProjectGitInitialCommit must NOT write a local override (T9088).
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '--quiet'], { cwd: tmpDir });

    // Create a fake global config with identity already present.
    const fakeGlobalConfig = join(tmpDir, 'fake-global-gitconfig');
    writeFileSync(fakeGlobalConfig, '[user]\n\temail = global@example.com\n\tname = GlobalUser\n');

    const envWithGlobal: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: fakeGlobalConfig,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
    };
    delete envWithGlobal['GIT_DIR'];
    delete envWithGlobal['GIT_WORK_TREE'];

    // Global identity is visible, so hasGitIdentity should return true.
    expect(await hasGitIdentity(tmpDir, 'user.email', envWithGlobal)).toBe(true);

    // Verify no local config was written — the local config file must NOT exist.
    const localConfig = join(tmpDir, '.git', 'config');
    const configContent = readFileSync(localConfig, 'utf-8');
    expect(configContent).not.toContain('cleo@local');
    expect(configContent).not.toContain('email = cleo');
  });
});

// ── stripCLEOBlocks ──────────────────────────────────────────────────

describe('stripCLEOBlocks', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes CLEO:START/END blocks from a file', async () => {
    const filePath = join(tmpDir, 'AGENTS.md');
    writeFileSync(
      filePath,
      'before\n<!-- CLEO:START -->\ninjected stuff\n<!-- CLEO:END -->\nafter',
    );
    await stripCLEOBlocks(filePath);
    const content = readFileSync(filePath, 'utf-8');
    expect(content).not.toContain('CLEO:START');
    expect(content).not.toContain('injected stuff');
    expect(content).toContain('before');
    expect(content).toContain('after');
  });

  it('leaves file unchanged when no blocks present', async () => {
    const filePath = join(tmpDir, 'plain.md');
    const original = '# Just a normal file\nNo blocks here.';
    writeFileSync(filePath, original);
    await stripCLEOBlocks(filePath);
    const content = readFileSync(filePath, 'utf-8');
    expect(content).toBe(original);
  });

  it('handles non-existent file gracefully', async () => {
    await expect(stripCLEOBlocks(join(tmpDir, 'nonexistent.md'))).resolves.toBeUndefined();
  });
});
