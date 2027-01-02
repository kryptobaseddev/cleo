/**
 * Tests for config engine.
 * @epic T4454
 * @task T4458
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectResumeAnchors } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configSet } from '../config/engine-ops.js';
import { getConfigValue as getScopedConfigValue, unsetConfigValue } from '../config/registry.js';
import {
  getConfigValue,
  getRawConfigValue,
  loadConfig,
  readMemoryBackendSetting,
  setConfigValue,
} from '../config.js';
import { readProjectResumeAnchors } from '../project-info.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

// T16792: stands in for the file check of a published package; the file stays.
const build = vi.hoisted(() => ({ installed: false }));
vi.mock('../memory/pilot/akb-engine-place.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../memory/pilot/akb-engine-place.js')>();
  return { ...actual, hasAkbEngine: () => !build.installed && actual.hasAkbEngine() };
});

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

describe('loadConfig', () => {
  let tempDir: string;
  const origHome = process.env['CLEO_HOME'];
  const origConfigHome = process.env['CLEO_CONFIG_HOME'];
  const origDir = process.env['CLEO_DIR'];

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-config-test-'));
    // Point to a non-existent global config
    process.env['CLEO_HOME'] = join(tempDir, 'global');
    process.env['CLEO_CONFIG_HOME'] = join(tempDir, 'global-config');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    if (origHome !== undefined) process.env['CLEO_HOME'] = origHome;
    else delete process.env['CLEO_HOME'];
    if (origConfigHome !== undefined) process.env['CLEO_CONFIG_HOME'] = origConfigHome;
    else delete process.env['CLEO_CONFIG_HOME'];
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
    // Clean up any env vars we set
    delete process.env['CLEO_FORMAT'];
  });

  it('returns defaults when no config files exist', async () => {
    const projectDir = join(tempDir, 'project');
    process.env['CLEO_DIR'] = join(projectDir, '.cleo');
    const config = await loadConfig(projectDir);
    expect(config.output.defaultFormat).toBe('json');
    expect(config.hierarchy.maxDepth).toBe(3);
    expect(config.hierarchy.maxSiblings).toBe(0);
    expect(config.backup.maxSafetyBackups).toBe(5);
  });

  it('merges project config over defaults', async () => {
    const cleoDir = join(tempDir, 'project', '.cleo');
    await mkdir(cleoDir, { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        version: '2.10.0',
        _meta: { schemaVersion: '2.10.0' },
        output: { defaultFormat: 'text' },
      }),
    );
    process.env['CLEO_DIR'] = cleoDir;
    const config = await loadConfig(join(tempDir, 'project'));
    expect(config.output.defaultFormat).toBe('text');
    // Other defaults preserved
    expect(config.hierarchy.maxDepth).toBe(3);
  });

  it('environment variables override config files', async () => {
    const cleoDir = join(tempDir, 'project', '.cleo');
    await mkdir(cleoDir, { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        version: '2.10.0',
        _meta: { schemaVersion: '2.10.0' },
        output: { defaultFormat: 'text' },
      }),
    );
    process.env['CLEO_DIR'] = cleoDir;
    process.env['CLEO_FORMAT'] = 'markdown';
    const config = await loadConfig(join(tempDir, 'project'));
    expect(config.output.defaultFormat).toBe('markdown');
  });

  it('merges global config under project config', async () => {
    // Create global config
    const globalDir = join(tempDir, 'global');
    await mkdir(globalDir, { recursive: true });
    await writeFile(
      join(globalDir, 'config.json'),
      JSON.stringify({
        version: '2.10.0',
        _meta: { schemaVersion: '2.10.0' },
        hierarchy: { maxSiblings: 10 },
      }),
    );
    process.env['CLEO_HOME'] = globalDir;
    process.env['CLEO_CONFIG_HOME'] = globalDir;

    // Create project config that overrides one value
    const cleoDir = join(tempDir, 'project', '.cleo');
    await mkdir(cleoDir, { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        version: '2.10.0',
        _meta: { schemaVersion: '2.10.0' },
        hierarchy: { maxDepth: 5 },
      }),
    );
    process.env['CLEO_DIR'] = cleoDir;

    const config = await loadConfig(join(tempDir, 'project'));
    // Project config wins for maxDepth
    expect(config.hierarchy.maxDepth).toBe(5);
    // Global config provides maxSiblings
    expect(config.hierarchy.maxSiblings).toBe(10);
  });
});

describe('getConfigValue', () => {
  let tempDir: string;
  const origHome = process.env['CLEO_HOME'];
  const origConfigHome = process.env['CLEO_CONFIG_HOME'];
  const origDir = process.env['CLEO_DIR'];

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-config-test-'));
    process.env['CLEO_HOME'] = join(tempDir, 'global');
    process.env['CLEO_CONFIG_HOME'] = join(tempDir, 'global-config');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    if (origHome !== undefined) process.env['CLEO_HOME'] = origHome;
    else delete process.env['CLEO_HOME'];
    if (origConfigHome !== undefined) process.env['CLEO_CONFIG_HOME'] = origConfigHome;
    else delete process.env['CLEO_CONFIG_HOME'];
    if (origDir !== undefined) process.env['CLEO_DIR'] = origDir;
    else delete process.env['CLEO_DIR'];
    delete process.env['CLEO_FORMAT'];
  });

  it('returns default value with source tracking', async () => {
    const projectDir = join(tempDir, 'project');
    process.env['CLEO_DIR'] = join(projectDir, '.cleo');
    const result = await getConfigValue<number>('hierarchy.maxDepth', projectDir);
    expect(result.value).toBe(3);
    expect(result.source).toBe('default');
  });

  it('returns env value with source tracking', async () => {
    const projectDir = join(tempDir, 'project');
    process.env['CLEO_DIR'] = join(projectDir, '.cleo');
    process.env['CLEO_FORMAT'] = 'table';
    const result = await getConfigValue<string>('output.defaultFormat', projectDir);
    expect(result.value).toBe('table');
    expect(result.source).toBe('env');
  });

  it('returns project config value with source tracking', async () => {
    const cleoDir = join(tempDir, 'project', '.cleo');
    await mkdir(cleoDir, { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        version: '2.10.0',
        _meta: { schemaVersion: '2.10.0' },
        hierarchy: { maxDepth: 5 },
      }),
    );
    process.env['CLEO_DIR'] = cleoDir;
    const result = await getConfigValue<number>('hierarchy.maxDepth', join(tempDir, 'project'));
    expect(result.value).toBe(5);
    expect(result.source).toBe('project');
  });

  // T10513 — `leadRollup.mode` is registered in DEFAULTS with value `'passive'`
  // so the legacy callers of `rollupWaveStatus` / `rollupEpicStatus` keep
  // their pre-T10383 behaviour. Flipping the key to `'active'` enables the
  // Lead↔Worker Max-N loop scaffolded by E-VALIDATOR-ROLE. See
  // `orchestration/__tests__/lead-rollup-mode.test.ts` for the runtime
  // contract tests.
  it('leadRollup.mode defaults to "passive" (T10513)', async () => {
    const projectDir = join(tempDir, 'project');
    process.env['CLEO_DIR'] = join(projectDir, '.cleo');
    const config = await loadConfig(projectDir);
    expect(config.leadRollup?.mode).toBe('passive');
  });

  it('orchestrate.leadWorker.v1 defaults to false (T14356)', async () => {
    const projectDir = join(tempDir, 'project');
    process.env['CLEO_DIR'] = join(projectDir, '.cleo');
    const config = await loadConfig(projectDir);
    expect(config.orchestrate?.leadWorker?.v1).toBe(false);
  });

  it('project config can flip leadRollup.mode to "active" (T10513)', async () => {
    const cleoDir = join(tempDir, 'project', '.cleo');
    await mkdir(cleoDir, { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        version: '2.10.0',
        _meta: { schemaVersion: '2.10.0' },
        leadRollup: { mode: 'active' },
      }),
    );
    process.env['CLEO_DIR'] = cleoDir;
    const config = await loadConfig(join(tempDir, 'project'));
    expect(config.leadRollup?.mode).toBe('active');
  });
});

describe('readMemoryBackendSetting (T16115)', () => {
  let tempDir: string;
  let projectDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-config-backend-'));
    projectDir = join(tempDir, 'project');
    await mkdir(join(projectDir, '.cleo'), { recursive: true });
    await mkdir(join(tempDir, 'global'));
    vi.stubEnv('CLEO_HOME', join(tempDir, 'data'));
    vi.stubEnv('CLEO_CONFIG_HOME', join(tempDir, 'global'));
    vi.stubEnv('CLEO_DIR', join(projectDir, '.cleo'));
  });

  afterEach(async () => {
    build.installed = false;
    vi.unstubAllEnvs();
    await rm(tempDir, { recursive: true, force: true });
  });

  const writeProject = (text: string) => writeFile(join(projectDir, '.cleo', 'config.json'), text);
  const writeGlobal = (text: string) => writeFile(join(tempDir, 'global', 'config.json'), text);

  it('is sqlite without a problem when no file or no value is there', async () => {
    expect(await readMemoryBackendSetting(projectDir)).toEqual({ backend: 'sqlite' });
    await writeProject('{"brain":{"autoCapture":true}}');
    expect(await readMemoryBackendSetting(projectDir)).toEqual({ backend: 'sqlite' });
  });

  it('accepts both values, and the project wins over the global config', async () => {
    await writeGlobal('{"brain":{"backend":"akb"}}');
    expect(await readMemoryBackendSetting(projectDir)).toEqual({ backend: 'akb' });
    await writeProject('{"brain":{"backend":"sqlite"}}');
    expect(await readMemoryBackendSetting(projectDir)).toEqual({ backend: 'sqlite' });
  });

  it.each([
    '{"brain":{"backend":"postgres"}}',
    '{"brain":{"backend":"AKB"}}',
    '{"brain":{"backend":null}}',
    '{"brain":{"backend":true}}',
    '{"brain":"akb"}',
    '[]',
  ])('counts %s as sqlite and reports it, whatever the global config says', async (text) => {
    await writeGlobal('{"brain":{"backend":"akb"}}');
    await writeProject(text);
    const setting = await readMemoryBackendSetting(projectDir);
    expect(setting.backend).toBe('sqlite');
    expect(setting.problem).toContain('brain.backend in the project config');
  });

  it('counts an unreadable project config as sqlite and reports it', async () => {
    await writeGlobal('{"brain":{"backend":"akb"}}');
    await writeProject('{"brain":{"backend":"akb"');
    const setting = await readMemoryBackendSetting(projectDir);
    expect(setting.backend).toBe('sqlite');
    expect(setting.problem).toContain('cannot be read');
  });

  it('skips a missing project config without a problem', async () => {
    await writeGlobal('{"brain":{"backend":"akb"}}');
    expect(await readMemoryBackendSetting(projectDir)).toEqual({ backend: 'akb' });
  });

  it.each(['project', 'global'])('reports a %s config that holds only null', async (scope) => {
    const akb = '{"brain":{"backend":"akb"}}';
    await writeProject(scope === 'project' ? 'null' : akb);
    await writeGlobal(scope === 'global' ? 'null' : akb);
    const setting = await readMemoryBackendSetting(projectDir);
    expect(setting.backend).toBe('sqlite');
    expect(setting.problem).toContain('cannot be read');
  });

  it.each([
    ['project', 'project/.cleo'],
    ['global', 'global'],
    ['legacy global', 'data'],
  ])('reports a %s config that is a link to nowhere', async (_scope, dir) => {
    const akb = '{"brain":{"backend":"akb"}}';
    if (dir !== 'project/.cleo') await writeProject(akb);
    if (dir !== 'global') await writeGlobal(akb);
    await mkdir(join(tempDir, dir), { recursive: true });
    await symlink(join(tempDir, 'nowhere.json'), join(tempDir, dir, 'config.json'));
    const setting = await readMemoryBackendSetting(projectDir);
    expect(setting.backend).toBe('sqlite');
    expect(setting.problem).toContain('cannot be read');
  });

  it('reports an unreadable global config, without its content', async () => {
    await writeProject('{"brain":{"backend":"akb"}}');
    await writeGlobal('synthetic-secret');
    const setting = await readMemoryBackendSetting(projectDir);
    expect(setting.backend).toBe('sqlite');
    expect(setting.problem).toContain('cannot be read');
    expect(setting.problem).not.toContain('synthetic');
  });

  it.each([
    ['brain.backend', 'nonsense'],
    ['brain.backend', 'AKB'],
    ['brain.backend', 'null'],
    ['brain.backend.name', 'akb'],
    ['brain', { backend: 'nonsense' }],
  ])('refuses to set %s to %j and leaves the file alone (T16481)', async (key, value) => {
    const text = '{"brain":{"autoCapture":true}}';
    await writeProject(text);
    await expect(setConfigValue(key, value, projectDir)).rejects.toThrow(
      'brain.backend must be one of "sqlite", "akb"',
    );
    expect(await readFile(join(projectDir, '.cleo', 'config.json'), 'utf8')).toBe(text);
  });

  it('sets both values, and other keys beside a bad value (T16481)', async () => {
    for (const backend of ['akb', 'sqlite']) {
      await setConfigValue('brain.backend', backend, projectDir);
      expect(await readMemoryBackendSetting(projectDir)).toEqual({ backend });
    }
    await writeProject('{"brain":{"backend":"nonsense"}}');
    await expect(setConfigValue('brain.backend', 'nonsense', projectDir)).rejects.toThrow();
    await setConfigValue('brain.autoCapture', false, projectDir);
    expect(await getRawConfigValue('brain.autoCapture', projectDir)).toBe(false);
  });

  it('refuses akb in a build without the engine file, on every way in (T16792)', async () => {
    build.installed = true;
    const text = '{"brain":{"autoCapture":true}}';
    await writeProject(text);
    await writeGlobal(text);
    for (const [key, value] of [
      ['brain.backend', 'akb'],
      ['brain', { backend: 'akb' }],
    ] as const) {
      const refusal = {
        codeName: 'E_MEMORY_BACKEND_UNAVAILABLE',
        message: expect.stringMatching(/published package leaves it out.*SQLite answers/),
      };
      for (const global of [false, true])
        await expect(setConfigValue(key, value, projectDir, { global })).rejects.toMatchObject(
          refusal,
        );
      // The gateway and MCP operation.
      expect(await configSet(projectDir, key, value)).toMatchObject({
        success: false,
        error: { code: refusal.codeName, message: refusal.message },
      });
    }
    expect(await readFile(join(projectDir, '.cleo', 'config.json'), 'utf8')).toBe(text);
    expect(await readFile(join(tempDir, 'global', 'config.json'), 'utf8')).toBe(text);

    await expect(setConfigValue('brain.backend', 'nonsense', projectDir)).rejects.toThrow(
      'brain.backend must be one of "sqlite", "akb"',
    );
    await setConfigValue('brain.backend', 'sqlite', projectDir);
    expect(await readMemoryBackendSetting(projectDir)).toEqual({ backend: 'sqlite' });
  });

  it.each([
    'project',
    'global',
  ])('counts akb in the %s config as sqlite in such a build, and other keys still change (T16792)', async (scope) => {
    build.installed = true;
    await (scope === 'project' ? writeProject : writeGlobal)('{"brain":{"backend":"akb"}}');
    const setting = await readMemoryBackendSetting(projectDir);
    expect(setting.backend).toBe('sqlite');
    expect(setting.problem).toContain(`brain.backend in the ${scope} config is "akb"`);
    expect(setting.problem).toContain(`cleo config set brain.backend sqlite --scope ${scope}`);
    await loadConfig(projectDir);
    const global = scope === 'global';
    await setConfigValue('brain.autoCapture', false, projectDir, { global });
    await setConfigValue('brain.backend', 'sqlite', projectDir, { global });
    expect(await readMemoryBackendSetting(projectDir)).toEqual({ backend: 'sqlite' });
  });

  it('records who changes the check on side files, and refuses an unknown mode (T16578)', async () => {
    await writeProject('{}');
    await expect(setConfigValue('sideFiles.mode', 'false', projectDir)).rejects.toThrow(
      'sideFiles.mode must be one of enforce, observe, off',
    );
    for (const exclude of ['notes', [1], ['']])
      await expect(setConfigValue('sideFiles.exclude', exclude, projectDir)).rejects.toThrow(
        'must be a list of folders',
      );
    await setConfigValue('sideFiles.exclude', '["notes"]', projectDir);
    expect(await getRawConfigValue('sideFiles.exclude', projectDir)).toEqual(['notes']);
    await setConfigValue('sideFiles.mode', 'off', projectDir);
    await setConfigValue('sideFiles', { mode: 'observe' }, projectDir);
    const audit = await readFile(join(projectDir, '.cleo', 'audit', 'side-files.jsonl'), 'utf8');
    expect(
      audit
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toMatchObject([
      { scope: 'project', key: 'sideFiles.exclude', from: null, to: ['notes'] },
      { who: expect.any(String), scope: 'project', from: null, to: 'off' },
      { scope: 'project', from: 'off', to: 'observe' },
    ]);
  });

  it('adds nothing to the config the CLI shows while it is unset', async () => {
    expect((await loadConfig(projectDir)).brain).not.toHaveProperty('backend');
    expect(await getConfigValue('brain.backend', projectDir)).toEqual({
      value: undefined,
      source: 'default',
    });
  });
});

describe('project resume anchors', () => {
  const key = 'project.resumeAnchors';
  const projectId = 'c78d09c3a8ee';
  let scratch: string;
  let projectRoot: string;
  let manifestFile: string;
  let configFile: string;
  let globalConfigFile: string;
  const anchors = (id = projectId): ProjectResumeAnchors => ({
    schemaVersion: 1,
    projectId: id,
    rootTaskIds: ['T4009'],
    index: { kind: 'document', slug: 'project-index', sha256: 'b'.repeat(64) },
    continuation: { kind: 'task', id: 'T4010' },
    source: { kind: 'decision', id: 'D946' },
  });
  const bytes = () => actualFs.readFileSync(manifestFile, 'utf8');
  const request = (value: ProjectResumeAnchors | null = anchors()) => ({
    expectedProjectId: projectId,
    anchors: value,
  });
  const seed = (id = projectId) =>
    actualFs.writeFileSync(
      manifestFile,
      `${JSON.stringify({ schemaVersion: 1, id, name: 'Anchor Project', future: { keep: true } }, null, 2)}\n`,
      { mode: 0o600 },
    );

  beforeEach(() => {
    vi.mocked(fs.readFileSync).mockReset().mockImplementation(actualFs.readFileSync);
    vi.mocked(fs.writeFileSync).mockReset().mockImplementation(actualFs.writeFileSync);
    vi.mocked(fs.renameSync).mockReset().mockImplementation(actualFs.renameSync);
    scratch = actualFs.mkdtempSync(join(tmpdir(), 'cleo-config-anchors-'));
    projectRoot = join(scratch, 'project');
    actualFs.mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
    actualFs.mkdirSync(join(scratch, 'global'));
    actualFs.mkdirSync(join(scratch, 'global-config'));
    manifestFile = join(projectRoot, '.cleo', 'project.json');
    configFile = join(projectRoot, '.cleo', 'config.json');
    globalConfigFile = join(scratch, 'global-config', 'config.json');
    for (const name of ['CLEO_DIR', 'CLEO_ROOT', 'CLEO_PROJECT_ROOT', 'CLEO_CONFIG_HOME']) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv('CLEO_DIR', join(projectRoot, '.cleo'));
    vi.stubEnv('CLEO_HOME', join(scratch, 'global'));
    vi.stubEnv('CLEO_CONFIG_HOME', join(scratch, 'global-config'));
    vi.stubEnv('HOME', join(scratch, 'home'));
    vi.stubEnv('XDG_DATA_HOME', join(scratch, 'xdg-data'));
    vi.stubEnv('XDG_CONFIG_HOME', join(scratch, 'xdg-config'));
    vi.stubEnv('CLEO_DISABLE_PROJECT_AUTOREGISTER', '1');
    seed();
  });

  afterEach(() => {
    vi.mocked(fs.readFileSync).mockReset().mockImplementation(actualFs.readFileSync);
    vi.mocked(fs.writeFileSync).mockReset().mockImplementation(actualFs.writeFileSync);
    vi.mocked(fs.renameSync).mockReset().mockImplementation(actualFs.renameSync);
    vi.unstubAllEnvs();
    actualFs.rmSync(scratch, { recursive: true, force: true });
  });

  it('writes and replaces portable declarations with exact manifest readback provenance', async () => {
    for (const id of [projectId, '550e8400-e29b-41d4-a716-446655440000']) {
      seed(id);
      const first = await setConfigValue(
        key,
        JSON.stringify({ expectedProjectId: id, anchors: anchors(id) }),
        projectRoot,
      );
      expect(first).toEqual({
        key,
        scope: 'project',
        value: readProjectResumeAnchors(projectRoot, id),
      });
      expect(first.value).toMatchObject({
        projectRoot,
        expectedProjectId: id,
        projectId: id,
        file: manifestFile,
        sha256: createHash('sha256').update(bytes()).digest('hex'),
        declaration: { status: 'valid', anchors: anchors(id) },
      });
      const replacement = { ...anchors(id), rootTaskIds: ['T5000'] };
      const second = await setConfigValue(
        key,
        { expectedProjectId: id, anchors: replacement },
        projectRoot,
      );
      expect(await getScopedConfigValue(key, { scope: 'project', projectRoot })).toEqual(
        second.value,
      );
      expect(JSON.parse(bytes())).toEqual({
        schemaVersion: 1,
        id,
        name: 'Anchor Project',
        future: { keep: true },
        resumeAnchors: replacement,
      });
    }
    expect(actualFs.existsSync(configFile)).toBe(false);
    expect(actualFs.existsSync(globalConfigFile)).toBe(false);
  });

  it('clears only through explicit null and reads an absent declaration without fallback', async () => {
    await setConfigValue(key, request(), projectRoot);
    const cleared = await setConfigValue(key, request(null), projectRoot);
    expect(cleared.value).toMatchObject({
      projectId,
      file: manifestFile,
      sha256: createHash('sha256').update(bytes()).digest('hex'),
      declaration: { status: 'absent' },
    });
    expect(JSON.parse(bytes())).not.toHaveProperty('resumeAnchors');
    expect(await getScopedConfigValue(key, { scope: 'project', projectRoot })).toEqual(
      cleared.value,
    );
    expect(actualFs.existsSync(configFile)).toBe(false);
  });

  it('refuses wrong, stale, missing and malformed portable identities before changing bytes', async () => {
    const previous = bytes();
    for (const expectedProjectId of ['foreign-id', '../invalid-id', '']) {
      await expect(
        setConfigValue(key, { expectedProjectId, anchors: anchors() }, projectRoot),
      ).rejects.toMatchObject({ name: 'CleoError', code: 6 });
      expect(bytes()).toBe(previous);
    }
    seed('new-project-id');
    const renamedIdentity = bytes();
    await expect(setConfigValue(key, request(null), projectRoot)).rejects.toMatchObject({
      name: 'CleoError',
      code: 6,
    });
    expect(bytes()).toBe(renamedIdentity);
    actualFs.rmSync(manifestFile);
    await expect(setConfigValue(key, request(), projectRoot)).rejects.toThrow();
    expect(actualFs.existsSync(manifestFile)).toBe(false);
    actualFs.writeFileSync(manifestFile, '{bad manifest');
    await expect(setConfigValue(key, request(), projectRoot)).rejects.toThrow();
    expect(bytes()).toBe('{bad manifest');
    expect(actualFs.existsSync(configFile)).toBe(false);
  });

  it('rejects partial, unsupported, malformed and foreign JSON rather than implicitly clearing', async () => {
    await setConfigValue(key, request(), projectRoot);
    const previous = bytes();
    for (const value of [
      null,
      {},
      { expectedProjectId: projectId },
      { anchors: anchors() },
      { ...request(), verified: true },
      { ...request(), anchors: undefined },
      { ...request(), anchors: { ...anchors(), schemaVersion: 2 } },
      { ...request(), anchors: { ...anchors(), rootTaskIds: [] } },
      { ...request(), anchors: anchors('foreign-id') },
      { ...request(), anchors: { ...anchors(), source: { kind: 'task', id: 'not-a-task' } } },
      { ...request(), anchors: { ...anchors(), noise: 'x'.repeat(4096) } },
    ]) {
      await expect(setConfigValue(key, value, projectRoot)).rejects.toMatchObject({
        name: 'CleoError',
        code: 6,
      });
      expect(bytes()).toBe(previous);
    }
    expect(actualFs.existsSync(configFile)).toBe(false);
  });

  it('refuses global and merged access without reading or mutating unrelated config', async () => {
    actualFs.writeFileSync(configFile, '{bad project config');
    actualFs.writeFileSync(globalConfigFile, '{bad global config');
    const previous = bytes();
    await expect(
      setConfigValue(key, request(), projectRoot, { global: true }),
    ).rejects.toMatchObject({ name: 'CleoError', code: 6 });
    for (const scope of ['global', 'merged'] as const) {
      await expect(getScopedConfigValue(key, { scope, projectRoot })).rejects.toMatchObject({
        name: 'CleoError',
        code: 6,
      });
    }
    await expect(getScopedConfigValue(key, { projectRoot })).rejects.toMatchObject({
      name: 'CleoError',
      code: 6,
    });
    await expect(setConfigValue(key, request())).rejects.toMatchObject({
      name: 'CleoError',
      code: 6,
    });
    expect(bytes()).toBe(previous);
    expect(actualFs.readFileSync(configFile, 'utf8')).toBe('{bad project config');
    expect(actualFs.readFileSync(globalConfigFile, 'utf8')).toBe('{bad global config');
  });

  it('does not read, write or unset a runtime shadow through reserved or nested keys', async () => {
    const shadow = JSON.stringify({ project: { resumeAnchors: { untrusted: true } } });
    actualFs.writeFileSync(configFile, shadow);
    actualFs.writeFileSync(globalConfigFile, shadow);
    expect(await getScopedConfigValue(key, { scope: 'project', projectRoot })).toMatchObject({
      projectId,
      declaration: { status: 'absent' },
    });
    expect(await getRawConfigValue(key, projectRoot)).toEqual(
      readProjectResumeAnchors(projectRoot, projectId),
    );
    await expect(getConfigValue(key, projectRoot)).rejects.toMatchObject({
      name: 'CleoError',
      code: 6,
    });
    for (const nested of [key, `${key}.rootTaskIds`]) {
      if (nested !== key) {
        await expect(setConfigValue(nested, ['T9000'], projectRoot)).rejects.toMatchObject({
          name: 'CleoError',
          code: 6,
        });
        await expect(
          getScopedConfigValue(nested, { scope: 'project', projectRoot }),
        ).rejects.toMatchObject({ name: 'CleoError', code: 6 });
      }
      for (const global of [false, true]) {
        await expect(unsetConfigValue(nested, { projectRoot, global })).rejects.toMatchObject({
          name: 'CleoError',
          code: 6,
        });
      }
    }
    await expect(
      setConfigValue('project', { resumeAnchors: anchors() }, projectRoot),
    ).rejects.toMatchObject({
      name: 'CleoError',
      code: 6,
    });
    expect(actualFs.readFileSync(configFile, 'utf8')).toBe(shadow);
    expect(actualFs.readFileSync(globalConfigFile, 'utf8')).toBe(shadow);
    expect(JSON.parse(bytes())).not.toHaveProperty('resumeAnchors');
  });

  it('returns committed manifest provenance despite malformed unrelated runtime config', async () => {
    actualFs.writeFileSync(configFile, '{bad project config');
    actualFs.writeFileSync(globalConfigFile, '{bad global config');
    const written = await setConfigValue(key, request(), projectRoot);
    const readback = readProjectResumeAnchors(projectRoot, projectId);
    expect(written.value).toEqual(readback);
    expect(readback.declaration).toEqual({ status: 'valid', anchors: anchors() });
    expect(await getScopedConfigValue(key, { scope: 'project', projectRoot })).toEqual(readback);
    expect(actualFs.readFileSync(configFile, 'utf8')).toBe('{bad project config');
    expect(actualFs.readFileSync(globalConfigFile, 'utf8')).toBe('{bad global config');
  });

  it('propagates a real staging failure and restores prior bytes after a failed committed readback', async () => {
    const previous = bytes();
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('injected anchor staging failure');
    });
    await expect(setConfigValue(key, request(), projectRoot)).rejects.toThrow(
      'injected anchor staging failure',
    );
    expect(bytes()).toBe(previous);
    vi.mocked(fs.renameSync).mockImplementationOnce((from, to) => {
      actualFs.renameSync(from, to);
      vi.mocked(fs.readFileSync).mockImplementationOnce(() => {
        throw new Error('injected committed anchor readback failure');
      });
    });
    await expect(setConfigValue(key, request(), projectRoot)).rejects.toThrow(
      'injected committed anchor readback failure',
    );
    expect(bytes()).toBe(previous);
    expect(actualFs.readdirSync(join(projectRoot, '.cleo'))).toEqual(['project.json']);
    vi.mocked(fs.renameSync)
      .mockImplementationOnce((from, to) => {
        actualFs.renameSync(from, to);
        vi.mocked(fs.readFileSync).mockImplementationOnce(() => {
          throw new Error('injected unverified readback');
        });
      })
      .mockImplementationOnce(() => {
        throw new Error('injected rollback failure');
      });
    await expect(setConfigValue(key, request(), projectRoot)).rejects.toMatchObject({
      name: 'AggregateError',
      message: expect.stringContaining('outcome unknown'),
    });
    expect(JSON.parse(bytes())).toHaveProperty('resumeAnchors', anchors());
    expect(
      actualFs.readdirSync(join(projectRoot, '.cleo')).some((p) => p.endsWith('.rollback')),
    ).toBe(true);
  });

  it('preserves ordinary project/global cascade and coercion', async () => {
    const previous = bytes();
    await setConfigValue('hierarchy.maxDepth', '5', projectRoot);
    await setConfigValue('hierarchy.maxSiblings', '11', projectRoot, { global: true });
    await setConfigValue('session.autoStart', 'false', projectRoot);
    expect(await getScopedConfigValue('hierarchy.maxDepth', { projectRoot })).toBe(5);
    expect(await getScopedConfigValue('hierarchy.maxSiblings', { projectRoot })).toBe(11);
    expect(await getRawConfigValue('session.autoStart', projectRoot)).toBe(false);
    expect(await getConfigValue<number>('hierarchy.maxDepth', projectRoot)).toEqual({
      value: 5,
      source: 'project',
    });
    expect(await unsetConfigValue('session.autoStart', { projectRoot })).toEqual({
      key: 'session.autoStart',
      scope: 'project',
      removed: true,
    });
    expect(bytes()).toBe(previous);
  });
});
