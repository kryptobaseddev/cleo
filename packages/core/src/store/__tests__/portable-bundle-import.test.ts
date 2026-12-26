/** Real registry binding on a fresh machine, outside any project (T15899). */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { nexusList, resetNexusDbState } from '../../nexus/registry.js';
import { worktreeScope } from '../../project-scope.js';
import { awaitBackgroundOps } from '../background-ops.js';
import { exportPortableBundle } from '../portable-bundle.js';
import { importPortableBundle, registerRelocatedProject } from '../portable-bundle-import.js';
import { closeAllDatabases } from '../sqlite.js';
import { createTestDb } from './test-db-helper.js';

const original = process.cwd();
let cwd: string;
let bundlePath: string;

beforeAll(async () => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-restore-')));
  bundlePath = join(cwd, 'project.cleobundle.tar.gz');
  const home = join(cwd, 'home');
  const source = await createTestDb();
  try {
    await exportPortableBundle({
      scope: 'project',
      projectRoot: source.tempDir,
      outputPath: bundlePath,
      label: 'restore',
    });
  } finally {
    await source.cleanup();
  }
  process.chdir(cwd);
  for (const key of [
    'CLEO_ROOT',
    'CLEO_PROJECT_ROOT',
    'CLEO_DIR',
    'CLEO_WORKTREE_ROOT',
    'CLEO_PROJECT_HASH',
  ])
    vi.stubEnv(key, undefined);
  mkdirSync(home);
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('NEXUS_HOME', join(home, 'nexus'));
  vi.stubEnv('NEXUS_CACHE_DIR', join(home, 'nexus', 'cache'));
  resetNexusDbState();
});

afterAll(async () => {
  process.chdir(original);
  await awaitBackgroundOps();
  resetNexusDbState();
  await closeAllDatabases();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

it('registers the restored identity from an empty cwd without changing the caller scope', async () => {
  const target = join(cwd, 'new checkout');
  const prior = worktreeScope.getStore();
  const result = await importPortableBundle({
    bundlePath,
    cwd,
    target,
    registerProject: registerRelocatedProject,
    requireLossless: true,
  });
  const section = result.sections[0]!;
  expect(section.projectId).toBeTruthy();
  expect(section.registry).toMatchObject({ status: 'registered' });
  expect(result.lossless).toBe(true);
  await expect(
    registerRelocatedProject('7f6b09d3-0b65-487d-a35e-e251b6c5df50', target),
  ).rejects.toThrow('identity');
  expect(result).not.toHaveProperty('registrationFailed');
  expect(worktreeScope.getStore()).toBe(prior);
  expect(process.cwd()).toBe(cwd);
  await awaitBackgroundOps();
  resetNexusDbState();
  await closeAllDatabases();
  process.chdir(target);
  try {
    expect(await nexusList()).toMatchObject([{ projectId: section.projectId, path: target }]);
  } finally {
    process.chdir(cwd);
  }
  expect(await registerRelocatedProject(section.projectId!, target)).toMatchObject({
    status: 'unchanged',
  });
  const moved = join(cwd, 'moved');
  const next = await importPortableBundle({
    bundlePath,
    cwd,
    target: moved,
    registerProject: registerRelocatedProject,
  });
  expect(next.sections[0]?.registry).toMatchObject({ status: 'updated' });
  expect(await registerRelocatedProject(section.projectId!, moved)).toMatchObject({
    status: 'unchanged',
  });
});

it('reports a registry failure separately from integrity without asking for another import', async () => {
  const result = await importPortableBundle({
    bundlePath,
    cwd,
    target: join(cwd, 'unregistered'),
    requireLossless: true,
    registerProject: async () => {
      throw new Error('registry unavailable');
    },
  });
  expect(result).toMatchObject({ registrationFailed: true, lossless: true });
  expect(result.sections[0]?.registry).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('registry unavailable'),
  });
  expect(result.sections[0]?.registry?.detail).toContain('cleo briefing');
});
