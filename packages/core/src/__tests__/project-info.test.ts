/** Isolated file persistence for project resume anchors (T15142). */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatProjectManifest,
  type ProjectResumeAnchors,
  readPortableProjectId,
} from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateProjectHash } from '../nexus/hash.js';
import { worktreeScope } from '../paths.js';
import {
  getProjectInfo,
  getProjectInfoSync,
  readProjectResumeAnchors,
  updateProjectName,
  writeProjectManifestName,
  writeProjectResumeAnchors,
} from '../project-info.js';
import { withLockSync } from '../store/lock.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

// Explicit cwd identifies each fixture; retain only the global sandbox bindings.
// A fixture with a projectId resolves as a project, and getCleoDirAbsolute then
// schedules a detached encounter registration that writes a checkout nonce into
// .cleo/project-info.json (tmp file + rename). That writer raced afterEach's rm
// (ENOTEMPTY, gh#1961); these tests read metadata and never need registration.
beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_DISABLE_PROJECT_AUTOREGISTER', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getProjectInfo', () => {
  let tempDir: string;
  let cleoDir: string;
  let infoPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-project-info-'));
    cleoDir = join(tempDir, '.cleo');
    infoPath = join(cleoDir, 'project-info.json');
    await mkdir(cleoDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('reads project-info.json with all fields', async () => {
    const data = {
      projectHash: 'abc123def456',
      projectId: '550e8400-e29b-41d4-a716-446655440000',
      cleoVersion: '2026.3.11',
      lastUpdated: '2026-03-04T00:00:00.000Z',
    };
    await writeFile(infoPath, JSON.stringify(data));

    const info = await getProjectInfo(tempDir);

    expect(info.projectHash).toBe('abc123def456');
    expect(info.projectId).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(info.projectRoot).toBe(tempDir);
    expect(info.projectName).toBeTruthy();
  });

  it('returns empty projectId when field is missing (pre-T5333 install)', async () => {
    const data = {
      projectHash: 'abc123def456',
      cleoVersion: '2026.3.11',
    };
    await writeFile(infoPath, JSON.stringify(data));

    const info = await getProjectInfo(tempDir);

    expect(info.projectHash).toBe('abc123def456');
    expect(info.projectId).toBe('');
  });

  it('throws when file does not exist', async () => {
    await expect(getProjectInfo(join(tempDir, 'nonexistent'))).rejects.toThrow();
  });

  it('backfills a missing projectHash once from the real root (T12557)', async () => {
    const data = { cleoVersion: '2026.3.11' };
    await writeFile(infoPath, JSON.stringify(data));

    const info = await getProjectInfo(tempDir);
    expect(info.projectHash).toBe(generateProjectHash(realpathSync(tempDir)));
    expect(info.projectRoot).toBe(tempDir);
    const stored = JSON.parse(await readFile(infoPath, 'utf-8')) as Record<string, unknown>;
    expect(stored).toEqual({ cleoVersion: '2026.3.11', projectHash: info.projectHash });
  });

  it('throws on invalid JSON', async () => {
    await writeFile(infoPath, 'not json');

    await expect(getProjectInfo(tempDir)).rejects.toThrow();
  });

  it('derives projectName from the last path segment', async () => {
    const data = {
      projectHash: 'abc123def456',
      projectId: 'some-uuid',
    };
    await writeFile(infoPath, JSON.stringify(data));

    const info = await getProjectInfo(tempDir);
    const { basename } = await import('node:path');
    const expectedName = basename(tempDir);

    expect(info.projectName).toBe(expectedName);
  });
});

describe('getProjectInfoSync', () => {
  let tempDir: string;
  let cleoDir: string;
  let infoPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-project-info-sync-'));
    cleoDir = join(tempDir, '.cleo');
    infoPath = join(cleoDir, 'project-info.json');
    await mkdir(cleoDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('reads project-info.json synchronously', async () => {
    const data = {
      projectHash: 'abc123def456',
      projectId: 'sync-uuid',
    };
    await writeFile(infoPath, JSON.stringify(data));

    const info = getProjectInfoSync(tempDir);

    expect(info).not.toBeNull();
    expect(info!.projectHash).toBe('abc123def456');
    expect(info!.projectId).toBe('sync-uuid');
  });

  it('returns null when file does not exist', () => {
    const info = getProjectInfoSync(join(tempDir, 'nonexistent'));
    expect(info).toBeNull();
  });

  it('backfills a missing projectHash from the real root (T12557)', async () => {
    await writeFile(infoPath, JSON.stringify({ cleoVersion: '1.0.0' }));
    const info = getProjectInfoSync(tempDir);
    expect(info?.projectHash).toBe(generateProjectHash(realpathSync(tempDir)));
  });

  it('returns null on invalid JSON', async () => {
    await writeFile(infoPath, '{broken');
    const info = getProjectInfoSync(tempDir);
    expect(info).toBeNull();
  });
});

describe('scaffold.ts ensureProjectInfo projectId backfill', () => {
  let tempDir: string;
  let cleoDir: string;
  let infoPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-scaffold-pid-'));
    cleoDir = join(tempDir, '.cleo');
    infoPath = join(cleoDir, 'project-info.json');
    await mkdir(cleoDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('backfills projectId on existing project-info.json that lacks it', async () => {
    const existing = {
      $schema: './schemas/project-info.schema.json',
      schemaVersion: '1.0.0',
      projectHash: 'abc123def456',
      cleoVersion: '2026.3.11',
      lastUpdated: '2026-03-04T00:00:00.000Z',
    };
    await writeFile(infoPath, JSON.stringify(existing, null, 2));

    const { ensureProjectInfo } = await import('../scaffold.js');
    const result = await ensureProjectInfo(tempDir);

    expect(result.action).toBe('repaired');
    // PM-Core V2 (c636c662b): ensureProjectInfo backfills projectId AND name,
    // so the repair message is the generic 'Backfilled missing fields'.
    expect(result.details).toMatch(/^Backfilled missing fields; /);
    // T12325: the backfilled id's provenance is reported, never silent.
    expect(result.details).toContain('(minted)');

    const updated = JSON.parse(await readFile(infoPath, 'utf-8'));
    expect(typeof updated.projectId).toBe('string');
    expect(updated.projectId.length).toBeGreaterThan(0);
    // UUID format: 8-4-4-4-12
    expect(updated.projectId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    // Existing fields preserved
    expect(updated.projectHash).toBe('abc123def456');
    expect(updated.cleoVersion).toBe('2026.3.11');
  });

  it('skips when projectId and name already exist', async () => {
    const existing = {
      projectHash: 'abc123def456',
      projectId: 'existing-uuid-value',
      // PM-Core V2 also backfills name — include it so nothing needs repair.
      name: 'existing-project',
      cleoVersion: '2026.3.11',
      lastUpdated: '2026-03-04T00:00:00.000Z',
    };
    await writeFile(infoPath, JSON.stringify(existing, null, 2));

    const { ensureProjectInfo } = await import('../scaffold.js');
    const result = await ensureProjectInfo(tempDir);

    expect(result.action).toBe('skipped');

    const afterCall = JSON.parse(await readFile(infoPath, 'utf-8'));
    expect(afterCall.projectId).toBe('existing-uuid-value');
  });
});

describe('captured metadata ownership', () => {
  let root: string;
  let first: string;
  let second: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'captured-project-info-'));
    first = join(root, 'first');
    second = join(root, 'second');
    for (const [path, id] of [
      [first, 'first-id'],
      [second, 'second-id'],
    ]) {
      await mkdir(join(path!, '.cleo'), { recursive: true });
      await writeFile(
        join(path!, '.cleo/project-info.json'),
        JSON.stringify({ projectHash: id + '-hash', projectId: id }),
      );
    }
    vi.stubEnv('CLEO_DIR', join(first, '.cleo'));
    vi.stubEnv('CLEO_ROOT', first);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('uses captured ownership for asynchronous and synchronous metadata under another ambient project', async () => {
    const result = await worktreeScope.run(
      { worktreeRoot: second, projectHash: 'second-id-hash' },
      async () => ({
        async: await getProjectInfo(second),
        sync: getProjectInfoSync(second),
      }),
    );
    expect(result.async).toMatchObject({
      projectId: 'second-id',
      projectHash: 'second-id-hash',
      projectRoot: second,
    });
    expect(result.sync).toMatchObject({
      projectId: 'second-id',
      projectHash: 'second-id-hash',
      projectRoot: second,
    });
    expect(getProjectInfoSync(first)?.projectId).toBe('first-id');
    expect(worktreeScope.getStore()).toBeUndefined();
  });

  it('keeps interleaved metadata reads scoped when ambient pins change between awaits', async () => {
    const firstReady = Promise.withResolvers<void>();
    const secondReady = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pendingFirst = worktreeScope.run(
      { worktreeRoot: first, projectHash: 'first-id-hash' },
      async () => {
        firstReady.resolve();
        await release.promise;
        return { async: await getProjectInfo(first), sync: getProjectInfoSync(first) };
      },
    );
    const pendingSecond = worktreeScope.run(
      { worktreeRoot: second, projectHash: 'second-id-hash' },
      async () => {
        secondReady.resolve();
        await release.promise;
        return { async: await getProjectInfo(second), sync: getProjectInfoSync(second) };
      },
    );
    await Promise.all([firstReady.promise, secondReady.promise]);
    vi.stubEnv('CLEO_DIR', join(root, 'unrelated/.cleo'));
    vi.stubEnv('CLEO_ROOT', join(root, 'unrelated'));
    release.resolve();
    const [a, b] = await Promise.all([pendingFirst, pendingSecond]);
    expect(a.async.projectId).toBe('first-id');
    expect(a.sync?.projectId).toBe('first-id');
    expect(b.async.projectId).toBe('second-id');
    expect(b.sync?.projectId).toBe('second-id');
    expect(worktreeScope.getStore()).toBeUndefined();
  });
});

describe('updateProjectName (cleo upgrade --name)', () => {
  let tempDir: string;
  let infoPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-project-name-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    infoPath = join(tempDir, '.cleo', 'project-info.json');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('writes the `displayName` field readers use and drops the stray `projectName`', async () => {
    await writeFile(
      infoPath,
      JSON.stringify({ projectId: 'c78d09c3a8ee', name: 'old', projectName: 'stale' }),
    );
    updateProjectName(tempDir, 'renamed');
    const data = JSON.parse(await readFile(infoPath, 'utf-8')) as Record<string, unknown>;
    // T12716: `name` is the frozen path-fingerprint alias-key input.
    expect(data['displayName']).toBe('renamed');
    expect(data['name']).toBe('old');
    expect(data).not.toHaveProperty('projectName');
    expect(data['projectId']).toBe('c78d09c3a8ee');
  });
});

describe('project resume anchors', () => {
  const projectId = 'c78d09c3a8ee';
  let root: string;
  let file: string;
  const declaration = (id: string = projectId): ProjectResumeAnchors => ({
    schemaVersion: 1,
    projectId: id,
    rootTaskIds: ['T4009'],
    index: { kind: 'document', slug: 'project-index', sha256: 'b'.repeat(64) },
    continuation: { kind: 'task', id: 'T4010' },
    source: { kind: 'decision', id: 'D946' },
  });
  const bytes = () => actualFs.readFileSync(file, 'utf8');
  const seed = (id: string = projectId) => {
    actualFs.writeFileSync(
      file,
      formatProjectManifest({ schemaVersion: 1, id, name: 'Current Name', future: { keep: true } }),
      { mode: 0o600 },
    );
  };
  const temporaryFiles = () =>
    actualFs.readdirSync(join(root, '.cleo')).filter((p) => p.includes('.tmp-'));

  beforeEach(() => {
    vi.mocked(fs.readFileSync).mockReset().mockImplementation(actualFs.readFileSync);
    vi.mocked(fs.writeFileSync).mockReset().mockImplementation(actualFs.writeFileSync);
    vi.mocked(fs.renameSync).mockReset().mockImplementation(actualFs.renameSync);
    root = actualFs.mkdtempSync(join(tmpdir(), 'cleo-project-anchors-'));
    actualFs.mkdirSync(join(root, '.cleo'));
    file = join(root, '.cleo', 'project.json');
    seed();
  });
  afterEach(() => {
    actualFs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    projectId,
    '550e8400-e29b-41d4-a716-446655440000',
  ])('returns committed source provenance for portable project %s', (id) => {
    seed(id);
    const receipt = writeProjectResumeAnchors(root, id, declaration(id));
    expect(receipt).toEqual({
      projectRoot: root,
      expectedProjectId: id,
      projectId: id,
      file,
      sha256: createHash('sha256').update(bytes()).digest('hex'),
      declaration: { status: 'valid', anchors: declaration(id) },
    });
    expect(JSON.parse(bytes())).toMatchObject({
      id,
      name: 'Current Name',
      future: { keep: true },
      resumeAnchors: declaration(id),
    });
    expect(readProjectResumeAnchors(root, id)).toEqual(receipt);
    expect(actualFs.statSync(file).mode & 0o777).toBe(0o600);
    expect(temporaryFiles()).toEqual([]);
  });

  it('reads absent and malformed optional metadata without inventing authority or directories', () => {
    expect(readProjectResumeAnchors(root, projectId).declaration).toEqual({ status: 'absent' });
    actualFs.writeFileSync(
      file,
      formatProjectManifest({
        schemaVersion: 1,
        id: projectId,
        name: 'Current Name',
        resumeAnchors: null,
      }),
    );
    expect(readProjectResumeAnchors(root, projectId).declaration).toMatchObject({
      status: 'malformed',
    });
    expect(readPortableProjectId(root)).toMatchObject({ status: 'valid', projectId });
    const missing = join(root, 'missing');
    expect(readProjectResumeAnchors(missing, projectId)).toMatchObject({
      projectId: null,
      sha256: null,
      declaration: { status: 'absent' },
    });
    expect(() => writeProjectResumeAnchors(missing, projectId, declaration())).toThrow(
      'does not exist',
    );
    expect(actualFs.existsSync(missing)).toBe(false);
  });

  it('supports explicit replacement and clear while retaining current name and unknown extensions', () => {
    writeProjectResumeAnchors(root, projectId, declaration());
    writeProjectManifestName(root, 'Renamed Project');
    const replacement: ProjectResumeAnchors = { ...declaration(), rootTaskIds: ['T5000'] };
    expect(writeProjectResumeAnchors(root, projectId, replacement).declaration).toEqual({
      status: 'valid',
      anchors: replacement,
    });
    const receipt = writeProjectResumeAnchors(root, projectId, null);
    expect(receipt.declaration).toEqual({ status: 'absent' });
    expect(JSON.parse(bytes())).toEqual({
      schemaVersion: 1,
      id: projectId,
      name: 'Renamed Project',
      future: { keep: true },
    });
    expect(receipt.sha256).toBe(createHash('sha256').update(bytes()).digest('hex'));
  });

  it('refuses foreign, stale or invalid explicit context without changing prior bytes', () => {
    const previous = bytes();
    expect(() => writeProjectResumeAnchors(root, 'foreign-id', declaration())).toThrow();
    expect(() => writeProjectResumeAnchors(root, '../bad-id', declaration())).toThrow();
    expect(() => writeProjectResumeAnchors('relative-root', projectId, declaration())).toThrow();
    expect(bytes()).toBe(previous);
    seed('changed-project-id');
    const current = bytes();
    expect(readProjectResumeAnchors(root, projectId).declaration).toMatchObject({
      status: 'foreign',
    });
    expect(() => writeProjectResumeAnchors(root, projectId, null)).toThrow('foreign or stale');
    expect(bytes()).toBe(current);
    expect(temporaryFiles()).toEqual([]);
  });

  it('rejects malformed, foreign and omitted input instead of implicitly clearing or writing it', () => {
    writeProjectResumeAnchors(root, projectId, declaration());
    const previous = bytes();
    expect(() => writeProjectResumeAnchors(root, projectId, declaration('foreign-id'))).toThrow();
    expect(() =>
      writeProjectResumeAnchors(root, projectId, { ...declaration(), rootTaskIds: [] }),
    ).toThrow();
    expect(() =>
      writeProjectResumeAnchors(root, projectId, { ...declaration(), rootTaskIds: ['not-a-task'] }),
    ).toThrow();
    // @ts-expect-error - untyped callers must explicitly use null to clear.
    expect(() => writeProjectResumeAnchors(root, projectId, undefined)).toThrow();
    const omittedBySerializer = { ...declaration(), toJSON: () => undefined };
    expect(() => writeProjectResumeAnchors(root, projectId, omittedBySerializer)).toThrow(
      'only explicit null clears',
    );
    expect(bytes()).toBe(previous);
    expect(temporaryFiles()).toEqual([]);
  });

  it('reports the public numeric validation class independently of the implementation enum', () => {
    const previous = bytes();
    let failure: Error | undefined;
    try {
      writeProjectResumeAnchors(root, '../invalid-id', declaration());
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      failure = error;
    }
    expect(failure).toMatchObject({ name: 'CleoError', code: 6 });
    expect(bytes()).toBe(previous);
  });

  it('serializes declaration changes and existing rename through the same real file lock', () => {
    const previous = bytes();
    withLockSync(file, () => {
      expect(() => writeProjectResumeAnchors(root, projectId, declaration())).toThrow(
        'cannot lock',
      );
      expect(() => writeProjectManifestName(root, 'Concurrent Rename')).toThrow('cannot lock');
      expect(() => readProjectResumeAnchors(root, projectId)).toThrow('cannot lock');
    });
    expect(bytes()).toBe(previous);
    writeProjectResumeAnchors(root, projectId, declaration());
    writeProjectManifestName(root, 'After Lock');
    expect(readProjectResumeAnchors(root, projectId).declaration).toEqual({
      status: 'valid',
      anchors: declaration(),
    });
    expect(JSON.parse(bytes()).name).toBe('After Lock');
  });

  it('retains unsupported and malformed blocks through rename, without activating them', () => {
    for (const resumeAnchors of [null, { schemaVersion: 2, future: 'retain' }]) {
      actualFs.writeFileSync(
        file,
        formatProjectManifest({
          schemaVersion: 1,
          id: projectId,
          name: 'Before',
          resumeAnchors,
          future: { keep: true },
        }),
      );
      const before = readProjectResumeAnchors(root, projectId).declaration;
      writeProjectManifestName(root, 'After');
      expect(JSON.parse(bytes())).toMatchObject({ resumeAnchors, future: { keep: true } });
      expect(readProjectResumeAnchors(root, projectId).declaration).toEqual(before);
      expect(readPortableProjectId(root)).toMatchObject({
        status: 'valid',
        projectId,
        name: 'After',
      });
    }
  });

  it('keeps prior bytes and cleans temporary files after an injected write failure', () => {
    const previous = bytes();
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('injected write failure');
    });
    expect(() => writeProjectResumeAnchors(root, projectId, declaration())).toThrow(
      'injected write failure',
    );
    expect(bytes()).toBe(previous);
    expect(temporaryFiles()).toEqual([]);
  });

  it('keeps prior bytes and returns no receipt after an injected rename failure', () => {
    const previous = bytes();
    vi.mocked(fs.renameSync).mockImplementationOnce(() => {
      throw new Error('injected rename failure');
    });
    expect(() => writeProjectResumeAnchors(root, projectId, declaration())).toThrow(
      'injected rename failure',
    );
    expect(bytes()).toBe(previous);
    expect(temporaryFiles()).toEqual([]);
  });

  it('restores prior bytes if committed readback fails, instead of fabricating a receipt', () => {
    const previous = bytes();
    vi.mocked(fs.renameSync).mockImplementationOnce((from, to) => {
      actualFs.renameSync(from, to);
      vi.mocked(fs.readFileSync).mockImplementationOnce(() => {
        throw new Error('injected readback failure');
      });
    });
    expect(() => writeProjectResumeAnchors(root, projectId, declaration())).toThrow(
      'injected readback failure',
    );
    expect(bytes()).toBe(previous);
    expect(temporaryFiles()).toEqual([]);
  });
});
