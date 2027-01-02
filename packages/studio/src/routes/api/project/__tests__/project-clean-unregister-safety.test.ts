/**
 * End-to-end data-safety tests for Studio project clean and unregister routes
 * against a real temporary global NEXUS registry (T15340):
 *
 *   AC1 — POST /api/project/clean is dry-run only by default, requires explicit
 *         exact-row confirmation for live purges, and refuses any project whose
 *         path may have moved (relocated, missing on disk, id-mismatch, or
 *         non-live location history).
 *   AC2 — DELETE /api/project/[id] acts only on the selected project, requires
 *         explicit confirmation naming it, and writes a reversible receipt that
 *         restores every deleted row.
 *   AC3 — Both routes enforce the full-origin CSRF guard via hooks.server.ts
 *         and guarantee no row outside the selected project is removed without
 *         explicit confirmation.
 *
 * @task T15340
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentDeviceId } from '@cleocode/core/nexus/path-map.js';
import {
  restoreUnregisteredProject,
  type UnregisterProjectReceipt,
} from '@cleocode/core/nexus/unregister-receipt.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '@cleocode/core/store/dual-scope-db';
import { releaseDomainBindings } from '@cleocode/core/store/ports/domain-binding';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectContext } from '$lib/server/project-context.js';
import { handle } from '../../../../hooks.server.js';
import { DELETE as deleteProject } from '../[id]/+server.js';
import { POST as postProjectClean } from '../clean/+server.js';

// Sign-in and Host check have their own tests (T16144, access.test.ts).
vi.mock('$app/environment', () => ({ dev: false }));
vi.mock('$lib/server/access.js', () => ({ guardAccess: () => undefined }));

interface RegistryFixture {
  root: string;
  globalHome: string;
  globalDbPath: string;
  selectedCtx: ProjectContext;
  paths: {
    selected: string;
    other: string;
    safeScratch: string;
    relocatedOld: string;
    relocatedNew: string;
    missingUnscanned: string;
    mismatchPath: string;
    staleLocPath: string;
  };
}

/** Write `.cleo/project-info.json` declaring `projectId` at `dir`. */
function initProjectDir(dir: string, projectId: string): void {
  mkdirSync(join(dir, '.cleo'), { recursive: true });
  writeFileSync(
    join(dir, '.cleo', 'project-info.json'),
    JSON.stringify({ projectId, projectHash: projectId }),
  );
}

/** Read current project IDs, location IDs, path IDs, and alias canonical IDs from global DB. */
async function readRegistrySnapshot(globalDbPath: string): Promise<{
  registryIds: string[];
  locationIds: string[];
  pathIds: string[];
  aliasCanonicalIds: string[];
  gitStateIds: string[];
}> {
  const handleDb = await openDualScopeDbAtPath('global', globalDbPath);
  const native = getDualScopeNativeDb(handleDb);
  const registryIds = (
    native.prepare('SELECT project_id FROM nexus_project_registry ORDER BY project_id').all() as {
      project_id: string;
    }[]
  ).map((r) => r.project_id);
  const locationIds = (
    native
      .prepare('SELECT DISTINCT project_id FROM nexus_project_locations ORDER BY project_id')
      .all() as { project_id: string }[]
  ).map((r) => r.project_id);
  const pathIds = (
    native
      .prepare('SELECT DISTINCT project_id FROM nexus_project_paths ORDER BY project_id')
      .all() as { project_id: string }[]
  ).map((r) => r.project_id);
  const aliasCanonicalIds = (
    native
      .prepare('SELECT DISTINCT canonical_id FROM nexus_project_id_aliases ORDER BY canonical_id')
      .all() as { canonical_id: string }[]
  ).map((r) => r.canonical_id);
  const gitStateIds = (
    native
      .prepare('SELECT DISTINCT project_id FROM nexus_project_git_state ORDER BY project_id')
      .all() as { project_id: string }[]
  ).map((r) => r.project_id);

  return { registryIds, locationIds, pathIds, aliasCanonicalIds, gitStateIds };
}

/** Provision an isolated temporary global registry with selected, other, scratch, and moved projects. */
async function createRegistryFixture(): Promise<RegistryFixture> {
  const root = mkdtempSync(join(tmpdir(), 'studio-t15340-'));
  const globalHome = join(root, 'global-home');
  mkdirSync(globalHome, { recursive: true });

  const selected = join(root, 'selected-app');
  const other = join(root, 'other-app');
  const safeScratch = join(root, '.temp', 'scratch-purgeable');
  const relocatedOld = join(root, 'relocated-old'); // intentionally absent on disk
  const relocatedNew = join(root, 'relocated-new'); // holds proj-relocated's identity
  const missingUnscanned = join(root, 'unmounted-or-moved', 'missing-app'); // absent on disk
  const mismatchPath = join(root, 'mismatch-app'); // exists but declares another id
  const staleLocPath = join(root, 'stale-loc-app'); // exists on disk but has a 'missing' location row

  initProjectDir(selected, 'proj-selected');
  initProjectDir(other, 'proj-other');
  initProjectDir(safeScratch, 'proj-scratch');
  initProjectDir(relocatedNew, 'proj-relocated');
  initProjectDir(mismatchPath, 'proj-different-owner');
  initProjectDir(staleLocPath, 'proj-stale-loc');

  vi.stubEnv('CLEO_HOME', globalHome);
  vi.stubEnv('CLEO_ROOT', selected);
  vi.stubEnv('CLEO_DIR', join(selected, '.cleo'));

  const deviceId = currentDeviceId();
  const globalDbPath = join(globalHome, 'cleo.db');
  const globalHandle = await openDualScopeDbAtPath('global', globalDbPath);
  const native = getDualScopeNativeDb(globalHandle);

  const insertReg = native.prepare(
    `INSERT INTO nexus_project_registry (project_id, project_hash, project_path, name, health_status)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertLoc = native.prepare(
    `INSERT INTO nexus_project_locations (project_id, device_id, path, state)
     VALUES (?, ?, ?, ?)`,
  );
  const insertPath = native.prepare(
    `INSERT INTO nexus_project_paths (project_path, project_id, project_hash)
     VALUES (?, ?, ?)`,
  );
  const insertAlias = native.prepare(
    `INSERT INTO nexus_project_id_aliases (legacy_id, canonical_id)
     VALUES (?, ?)`,
  );
  const insertGit = native.prepare(
    `INSERT INTO nexus_project_git_state (project_id, device_id, path, branch, probed_at)
     VALUES (?, ?, ?, ?, ?)`,
  );

  const entries: Array<[string, string, string, string]> = [
    ['proj-selected', 'Selected App', selected, 'healthy'],
    ['proj-other', 'Other App', other, 'healthy'],
    ['proj-scratch', 'Scratch Purgeable', safeScratch, 'healthy'],
    ['proj-relocated', 'Relocated App', relocatedOld, 'unreachable'],
    ['proj-missing', 'Missing App', missingUnscanned, 'unreachable'],
    ['proj-mismatch', 'Mismatch App', mismatchPath, 'healthy'],
    ['proj-stale-loc', 'Stale Location App', staleLocPath, 'healthy'],
  ];

  for (const [id, name, projPath, health] of entries) {
    insertReg.run(id, id, projPath, name, health);
    insertPath.run(projPath, id, id);
    insertAlias.run(`legacy-${id}`, id);
    insertLoc.run(id, deviceId, projPath, 'live');
  }

  // Record git state for selected + other so receipt restoration is verified across all 5 tables
  const probedAt = '2026-12-20T00:00:00.000Z';
  insertGit.run('proj-selected', deviceId, selected, 'main', probedAt);
  insertGit.run('proj-other', deviceId, other, 'main', probedAt);

  // Add a historical `missing` location row on proj-stale-loc to simulate prior move history
  insertLoc.run('proj-stale-loc', deviceId, join(root, 'old-stale-loc-path'), 'missing');

  await closeAllDatabases();
  releaseDomainBindings();
  _resetDualScopeDbCache();

  const selectedCtx: ProjectContext = {
    projectId: 'proj-selected',
    name: 'Selected App',
    projectPath: selected,
    tasksDbPath: join(selected, '.cleo', 'cleo.db'),
    brainDbPath: join(selected, '.cleo', 'cleo.db'),
    tasksDbExists: false,
    brainDbExists: false,
  };

  return {
    root,
    globalHome,
    globalDbPath,
    selectedCtx,
    paths: {
      selected,
      other,
      safeScratch,
      relocatedOld,
      relocatedNew,
      missingUnscanned,
      mismatchPath,
      staleLocPath,
    },
  };
}

describe('T15340 — Studio project clean & unregister data safety', () => {
  let fixture: RegistryFixture | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeAllDatabases();
    releaseDomainBindings();
    _resetDualScopeDbCache();
    vi.unstubAllEnvs();
    if (fixture) {
      rmSync(fixture.root, { recursive: true, force: true });
      fixture = null;
    }
  });

  // -------------------------------------------------------------------------
  // AC1: POST /api/project/clean dry-run default, exact confirmation, moved refusal
  // -------------------------------------------------------------------------

  describe('AC1: POST /api/project/clean safety against temp global registry', () => {
    it('is dry-run only by default and removes zero rows even with wildcard pattern', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);

      const res = await postProjectClean({
        request: new Request('http://localhost:3456/api/project/clean', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pattern: '.*' }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
      } as Parameters<typeof postProjectClean>[0]);

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: {
          dryRun: boolean;
          purged: number;
          candidates: Array<{ projectId: string; projectPath: string }>;
          refused: Array<{ projectId: string; reason: string }>;
        };
      };
      expect(body.success).toBe(true);
      expect(body.data.dryRun).toBe(true);
      expect(body.data.purged).toBe(0);

      // Moved/missing/mismatched/stale-location rows must appear in refused, NEVER candidates
      const candidateIds = body.data.candidates.map((c) => c.projectId);
      const refusedIds = body.data.refused.map((r) => r.projectId);
      expect(candidateIds).toEqual(
        expect.arrayContaining(['proj-selected', 'proj-other', 'proj-scratch']),
      );
      expect(candidateIds).not.toContain('proj-relocated');
      expect(candidateIds).not.toContain('proj-missing');
      expect(candidateIds).not.toContain('proj-mismatch');
      expect(candidateIds).not.toContain('proj-stale-loc');
      expect(refusedIds).toEqual(
        expect.arrayContaining([
          'proj-relocated',
          'proj-missing',
          'proj-mismatch',
          'proj-stale-loc',
        ]),
      );

      const after = await readRegistrySnapshot(fixture.globalDbPath);
      expect(after).toEqual(before);
    });

    it('rejects live purge without exact-row confirmation and preserves every row', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);

      const res = await postProjectClean({
        request: new Request('http://localhost:3456/api/project/clean', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dryRun: false, pattern: '.*' }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
      } as Parameters<typeof postProjectClean>[0]);

      expect(res.status).toBe(400);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('E_CONFIRMATION_REQUIRED');

      const after = await readRegistrySnapshot(fixture.globalDbPath);
      expect(after).toEqual(before);
    });

    it('refuses live purge for any project whose path may have moved (relocated, missing, mismatch, stale location)', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);

      const movedCases: Array<{ id: string; path: string; expectedReason: string }> = [
        { id: 'proj-relocated', path: fixture.paths.relocatedOld, expectedReason: 'relocated' },
        {
          id: 'proj-missing',
          path: fixture.paths.missingUnscanned,
          expectedReason: 'missing-path-may-have-moved',
        },
        { id: 'proj-mismatch', path: fixture.paths.mismatchPath, expectedReason: 'id-mismatch' },
        {
          id: 'proj-stale-loc',
          path: fixture.paths.staleLocPath,
          expectedReason: 'missing-path-may-have-moved',
        },
      ];

      for (const tc of movedCases) {
        const res = await postProjectClean({
          request: new Request('http://localhost:3456/api/project/clean', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              dryRun: false,
              pattern: '.*',
              confirm: {
                rows: [{ projectId: tc.id, projectPath: tc.path }],
              },
            }),
          }),
          locals: { projectCtx: fixture.selectedCtx },
        } as Parameters<typeof postProjectClean>[0]);

        expect(res.status, `case ${tc.id}`).toBe(409);
        const body = (await res.json()) as {
          success: boolean;
          error: {
            code: string;
            details?: { refused?: Array<{ projectId: string; reason: string }> };
          };
        };
        expect(body.success).toBe(false);
        expect(body.error.code).toBe('E_PROJECT_MAY_HAVE_MOVED');
        expect(body.error.details?.refused?.[0]).toMatchObject({
          projectId: tc.id,
          reason: tc.expectedReason,
        });
      }

      const after = await readRegistrySnapshot(fixture.globalDbPath);
      expect(after).toEqual(before);
    });

    it('rejects live purge when confirm.rows omits a matching row or supplies a wrong path', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);

      // Pattern '.*' matches selected, other, and scratch — confirming only scratch must fail
      const partialRes = await postProjectClean({
        request: new Request('http://localhost:3456/api/project/clean', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dryRun: false,
            pattern: '.*',
            confirm: {
              rows: [{ projectId: 'proj-scratch', projectPath: fixture.paths.safeScratch }],
            },
          }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
      } as Parameters<typeof postProjectClean>[0]);

      expect(partialRes.status).toBe(409);
      expect(((await partialRes.json()) as { error: { code: string } }).error.code).toBe(
        'E_CONFIRMATION_MISMATCH',
      );

      // Exact filter matches scratch only, but path does not match
      const wrongPathRes = await postProjectClean({
        request: new Request('http://localhost:3456/api/project/clean', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dryRun: false,
            pattern: 'scratch-purgeable',
            confirm: {
              rows: [{ projectId: 'proj-scratch', projectPath: '/wrong/path' }],
            },
          }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
      } as Parameters<typeof postProjectClean>[0]);

      expect(wrongPathRes.status).toBe(409);
      expect(((await wrongPathRes.json()) as { error: { code: string } }).error.code).toBe(
        'E_CONFIRMATION_MISMATCH',
      );

      const after = await readRegistrySnapshot(fixture.globalDbPath);
      expect(after).toEqual(before);
    });

    it('purges ONLY the exact confirmed safe rows and leaves selected, other, and moved rows intact', async () => {
      fixture = await createRegistryFixture();

      // 1. Dry-run preview with targeted pattern
      const previewRes = await postProjectClean({
        request: new Request('http://localhost:3456/api/project/clean', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pattern: 'scratch-purgeable' }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
      } as Parameters<typeof postProjectClean>[0]);
      expect(previewRes.status).toBe(200);
      const previewBody = (await previewRes.json()) as {
        data: { candidates: Array<{ projectId: string; projectPath: string }> };
      };
      expect(previewBody.data.candidates).toHaveLength(1);
      expect(previewBody.data.candidates[0]?.projectId).toBe('proj-scratch');

      // 2. Live purge confirming the exact row returned by preview
      const liveRes = await postProjectClean({
        request: new Request('http://localhost:3456/api/project/clean', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dryRun: false,
            pattern: 'scratch-purgeable',
            confirm: {
              rows: previewBody.data.candidates.map((c) => ({
                projectId: c.projectId,
                projectPath: c.projectPath,
              })),
            },
          }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
      } as Parameters<typeof postProjectClean>[0]);

      expect(liveRes.status).toBe(200);
      const liveBody = (await liveRes.json()) as {
        success: boolean;
        data: { dryRun: boolean; purged: number; receipt?: { auditId: string } };
      };
      expect(liveBody.success).toBe(true);
      expect(liveBody.data.dryRun).toBe(false);
      expect(liveBody.data.purged).toBe(1);
      expect(liveBody.data.receipt?.auditId).toBeTruthy();

      // Only proj-scratch is removed; every other row (and its locations/paths/aliases) remains
      const after = await readRegistrySnapshot(fixture.globalDbPath);
      expect(after.registryIds).not.toContain('proj-scratch');
      expect(after.locationIds).not.toContain('proj-scratch');
      expect(after.pathIds).not.toContain('proj-scratch');
      expect(after.aliasCanonicalIds).not.toContain('proj-scratch');

      const preserved = [
        'proj-selected',
        'proj-other',
        'proj-relocated',
        'proj-missing',
        'proj-mismatch',
        'proj-stale-loc',
      ];
      for (const id of preserved) {
        expect(after.registryIds).toContain(id);
        expect(after.locationIds).toContain(id);
        expect(after.pathIds).toContain(id);
        expect(after.aliasCanonicalIds).toContain(id);
      }
    });
  });

  // -------------------------------------------------------------------------
  // AC2: DELETE /api/project/[id] selected-project-only, named confirm, reversible receipt
  // -------------------------------------------------------------------------

  describe('AC2: DELETE /api/project/[id] selected-project-only & reversible receipt', () => {
    function makeCookiesMock() {
      return {
        get: vi.fn(),
        set: vi.fn(),
        delete: vi.fn(),
      };
    }

    it('refuses to unregister any project other than the selected project', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);
      const cookies = makeCookiesMock();

      const res = await deleteProject({
        params: { id: 'proj-other' },
        request: new Request('http://localhost:3456/api/project/proj-other', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: 'Other App' }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
        cookies,
      } as unknown as Parameters<typeof deleteProject>[0]);

      expect(res.status).toBe(403);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('E_PROJECT_SCOPE_MISMATCH');
      expect(cookies.delete).not.toHaveBeenCalled();

      const after = await readRegistrySnapshot(fixture.globalDbPath);
      expect(after).toEqual(before);
    });

    it('requires confirmation naming the selected project before unregistering it', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);
      const cookies = makeCookiesMock();

      const noBodyRes = await deleteProject({
        params: { id: 'proj-selected' },
        request: new Request('http://localhost:3456/api/project/proj-selected', {
          method: 'DELETE',
        }),
        locals: { projectCtx: fixture.selectedCtx },
        cookies,
      } as unknown as Parameters<typeof deleteProject>[0]);
      expect(noBodyRes.status).toBe(400);
      expect(((await noBodyRes.json()) as { error: { code: string } }).error.code).toBe(
        'E_CONFIRMATION_REQUIRED',
      );

      const wrongNameRes = await deleteProject({
        params: { id: 'proj-selected' },
        request: new Request('http://localhost:3456/api/project/proj-selected', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: 'Other App' }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
        cookies,
      } as unknown as Parameters<typeof deleteProject>[0]);
      expect(wrongNameRes.status).toBe(400);
      expect(((await wrongNameRes.json()) as { error: { code: string } }).error.code).toBe(
        'E_CONFIRMATION_REQUIRED',
      );

      const after = await readRegistrySnapshot(fixture.globalDbPath);
      expect(after).toEqual(before);
    });

    it('unregisters only the selected project, writes a reversible receipt, and restores cleanly from the receipt', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);
      const cookies = makeCookiesMock();

      const res = await deleteProject({
        params: { id: 'proj-selected' },
        request: new Request('http://localhost:3456/api/project/proj-selected', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: 'Selected App' }),
        }),
        locals: { projectCtx: fixture.selectedCtx },
        cookies,
      } as unknown as Parameters<typeof deleteProject>[0]);

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: {
          removed: boolean;
          projectId: string;
          receipt: UnregisterProjectReceipt;
        };
      };
      expect(body.success).toBe(true);
      expect(body.data.removed).toBe(true);
      expect(body.data.projectId).toBe('proj-selected');
      expect(cookies.delete).toHaveBeenCalled();

      const receipt = body.data.receipt;
      expect(receipt.receiptId).toBeTruthy();
      expect(receipt.projectId).toBe('proj-selected');
      expect(receipt.name).toBe('Selected App');
      expect(receipt.restoreCommand).toContain(fixture.paths.selected);
      expect(existsSync(receipt.receiptPath)).toBe(true);

      // Receipt JSON on disk holds the full before-image snapshot
      const diskReceipt = JSON.parse(
        readFileSync(receipt.receiptPath, 'utf8'),
      ) as UnregisterProjectReceipt;
      expect(diskReceipt.receiptId).toBe(receipt.receiptId);
      expect(diskReceipt.snapshot.registry.projectId).toBe('proj-selected');
      expect(diskReceipt.snapshot.locations).toHaveLength(1);
      expect(diskReceipt.snapshot.gitState).toHaveLength(1);
      expect(diskReceipt.snapshot.paths).toHaveLength(1);
      expect(diskReceipt.snapshot.aliases).toHaveLength(1);

      // Verify ONLY proj-selected was deleted; every other project's rows remain intact
      const afterDelete = await readRegistrySnapshot(fixture.globalDbPath);
      expect(afterDelete.registryIds).not.toContain('proj-selected');
      expect(afterDelete.locationIds).not.toContain('proj-selected');
      expect(afterDelete.pathIds).not.toContain('proj-selected');
      expect(afterDelete.aliasCanonicalIds).not.toContain('proj-selected');
      expect(afterDelete.gitStateIds).not.toContain('proj-selected');
      expect(afterDelete.registryIds).toContain('proj-other');
      expect(afterDelete.locationIds).toContain('proj-other');
      expect(afterDelete.gitStateIds).toContain('proj-other');
      expect(afterDelete.registryIds).toContain('proj-relocated');
      expect(afterDelete.registryIds).toContain('proj-missing');

      // Reverse the unregister using the persisted receipt file
      const restored = await restoreUnregisteredProject(receipt.receiptPath);
      expect(restored.receiptId).toBe(receipt.receiptId);
      expect(restored.projectId).toBe('proj-selected');
      expect(restored.restored).toEqual({
        registry: 1,
        locations: 1,
        gitState: 1,
        paths: 1,
        aliases: 1,
      });

      const afterRestore = await readRegistrySnapshot(fixture.globalDbPath);
      expect(afterRestore).toEqual(before);
    });
  });

  // -------------------------------------------------------------------------
  // AC3: Full-origin CSRF guard on both routes + selected-project-only test
  // -------------------------------------------------------------------------

  describe('AC3: full-origin CSRF guard & selected-project-only deletion invariant', () => {
    function makeHookEvent(
      path: string,
      method: string,
      headers: Record<string, string> = {},
      body?: unknown,
    ): Parameters<typeof handle>[0]['event'] {
      const url = new URL(`http://localhost:3456${path}`);
      return {
        cookies: {
          get: (name: string) => (name === 'cleo_project_id' ? 'proj-selected' : undefined),
          set: () => undefined,
          delete: () => undefined,
        },
        locals: {},
        url,
        request: new Request(url.toString(), {
          method,
          headers: {
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...headers,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      } as unknown as Parameters<typeof handle>[0]['event'];
    }

    it('rejects cross-origin, scheme-cross, port-cross, and headerless requests to both routes with 403 E_CROSS_ORIGIN', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);
      const resolveSpy = vi.fn(async () => new Response('ok', { status: 200 }));

      const routes: Array<{ method: string; path: string }> = [
        { method: 'POST', path: '/api/project/clean' },
        { method: 'DELETE', path: '/api/project/proj-selected' },
        { method: 'DELETE', path: '/api/project/proj-other' },
      ];

      const badHeaderSets: Array<{ label: string; headers: Record<string, string> }> = [
        { label: 'evil origin', headers: { origin: 'https://evil.example.com' } },
        { label: 'scheme cross', headers: { origin: 'https://localhost:3456' } },
        { label: 'port cross', headers: { origin: 'http://localhost:9999' } },
        { label: 'evil referer', headers: { referer: 'https://evil.example.com/pwn' } },
        { label: 'no origin/referer', headers: {} },
      ];

      for (const route of routes) {
        for (const { label, headers } of badHeaderSets) {
          const res = await handle({
            event: makeHookEvent(route.path, route.method, headers),
            resolve: resolveSpy,
          });
          expect(res.status, `${route.method} ${route.path} (${label})`).toBe(403);
          const body = (await res.json()) as { success: boolean; error: { code: string } };
          expect(body.success).toBe(false);
          expect(body.error.code).toBe('E_CROSS_ORIGIN');
        }
      }

      expect(resolveSpy).not.toHaveBeenCalled();
      const after = await readRegistrySnapshot(fixture.globalDbPath);
      expect(after).toEqual(before);
    });

    it('allows exact same-origin requests through hooks.server.ts and never deletes any row outside the selected project without explicit confirmation', async () => {
      fixture = await createRegistryFixture();
      const before = await readRegistrySnapshot(fixture.globalDbPath);

      // 1. Same-origin POST /api/project/clean (live without confirmation) passes CSRF, fails confirmation -> zero rows deleted
      const cleanRes = await handle({
        event: makeHookEvent(
          '/api/project/clean',
          'POST',
          { origin: 'http://localhost:3456' },
          { dryRun: false, pattern: '.*' },
        ),
        resolve: async (event) =>
          postProjectClean({
            request: event.request,
            locals: event.locals,
          } as Parameters<typeof postProjectClean>[0]),
      });
      expect(cleanRes.status).toBe(400);
      expect(((await cleanRes.json()) as { error: { code: string } }).error.code).toBe(
        'E_CONFIRMATION_REQUIRED',
      );

      // 2. Same-origin DELETE /api/project/proj-other passes CSRF, blocked by selected-project guard -> zero rows deleted
      const unregisterOtherRes = await handle({
        event: makeHookEvent(
          '/api/project/proj-other',
          'DELETE',
          { origin: 'http://localhost:3456' },
          { confirm: 'Other App' },
        ),
        resolve: async (event) =>
          deleteProject({
            params: { id: 'proj-other' },
            request: event.request,
            locals: event.locals,
            cookies: event.cookies,
          } as unknown as Parameters<typeof deleteProject>[0]),
      });
      expect(unregisterOtherRes.status).toBe(403);
      expect(((await unregisterOtherRes.json()) as { error: { code: string } }).error.code).toBe(
        'E_PROJECT_SCOPE_MISMATCH',
      );

      // Registry is 100% identical to before
      const afterBlocked = await readRegistrySnapshot(fixture.globalDbPath);
      expect(afterBlocked).toEqual(before);

      // 3. Same-origin DELETE /api/project/proj-selected with explicit name removes ONLY proj-selected
      const unregisterSelectedRes = await handle({
        event: makeHookEvent(
          '/api/project/proj-selected',
          'DELETE',
          { origin: 'http://localhost:3456' },
          { confirm: 'Selected App' },
        ),
        resolve: async (event) =>
          deleteProject({
            params: { id: 'proj-selected' },
            request: event.request,
            locals: event.locals,
            cookies: event.cookies,
          } as unknown as Parameters<typeof deleteProject>[0]),
      });
      expect(unregisterSelectedRes.status).toBe(200);

      const afterSelected = await readRegistrySnapshot(fixture.globalDbPath);
      expect(afterSelected.registryIds).not.toContain('proj-selected');
      // Every single row outside the selected project is preserved
      expect(afterSelected.registryIds).toEqual(
        before.registryIds.filter((id) => id !== 'proj-selected'),
      );
      expect(afterSelected.locationIds).toEqual(
        before.locationIds.filter((id) => id !== 'proj-selected'),
      );
      expect(afterSelected.pathIds).toEqual(before.pathIds.filter((id) => id !== 'proj-selected'));
    });
  });
});
