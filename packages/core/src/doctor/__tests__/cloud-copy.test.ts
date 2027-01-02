/** When the last full copy went to the cloud, as `cleo doctor` says it (T16874). */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CloudPushResult } from '@cleocode/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordCloudCopy } from '../../cloud/daily-copy.js';
import { coreDoctorReport } from '../../system/health.js';
import { checkCloudCopies } from '../cloud-copy.js';

// As in system/health.test.ts: a report in a test asks neither npm nor this host's agentmbx.
vi.mock('../../goal/runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../goal/runtime.js')>()),
  inspectGoalRuntime: () => ({
    bin: null,
    foreign: null,
    version: null,
    latest: null,
    updateAvailable: false,
  }),
}));
vi.mock('../../orchestrate/agentmbx-host.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestrate/agentmbx-host.js')>()),
  probeAgentMbxHost: async () => ({ state: 'absent' as const }),
}));

const api = 'https://api.nexus.test';
let dir: string;
let home: string;
let project: string;

/** A store whose `sync.push` is on. */
function store(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE _sync_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO _sync_meta VALUES ('sync.push', '1')",
  );
  db.close();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-doctor-copy-'));
  home = join(dir, 'home');
  project = join(dir, 'project');
  mkdirSync(home);
  mkdirSync(join(project, '.cleo'), { recursive: true });
  mkdirSync(join(project, '.git'));
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
  vi.stubEnv('CLEO_NEXUS_API_URL', api);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('has nothing to say where nothing syncs', () => {
  expect(checkCloudCopies(project, false)).toMatchObject({ status: 'passed', details: {} });
});

it('warns about a syncing store without a known copy, and shows the date of one', () => {
  store(join(project, '.cleo', 'cleo.db'));
  store(join(home, 'cleo.db'));
  const at = new Date().toISOString();
  writeFileSync(
    join(project, '.cleo', 'nexus-link.json'),
    JSON.stringify({
      version: 1,
      links: {
        [api]: {
          apiUrl: api,
          localProjectId: 'demo',
          remoteProjectId: 'demo',
          organizationId: 'org',
          label: 'demo',
          streamId: 'project:demo',
          linkedAt: at,
          replicaId: 'replica',
        },
      },
    }),
  );
  expect(checkCloudCopies(project, false)).toMatchObject({
    status: 'warning',
    details: { project: null, global: null },
    message: expect.stringContaining('no full copy of this project'),
  });
  // The advice waits for T16873, the fact does not.
  expect(checkCloudCopies(project)).toMatchObject({
    status: 'passed',
    message: expect.stringContaining('project: none known here'),
  });
  const copy = { apiUrl: api, snapshot: { createdAt: at } } as CloudPushResult;
  recordCloudCopy({ scope: 'project', root: project }, copy);
  recordCloudCopy({ scope: 'global', root: home }, copy);
  expect(checkCloudCopies(project, false)).toMatchObject({
    status: 'passed',
    details: { project: at, global: at },
  });
});

it('is part of `cleo doctor` on a computer that has used the cloud, and of no other', async () => {
  const shown = async () =>
    (await coreDoctorReport(project)).checks.filter((c) => c.check === 'cloud_full_copy');
  expect(await shown()).toEqual([]);
  writeFileSync(join(home, 'nexus-vault.json'), '{"version":1,"accounts":{}}');
  expect(await shown()).toMatchObject([
    { status: 'ok', message: 'Nothing here syncs to the cloud' },
  ]);
});
