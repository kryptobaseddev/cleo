/**
 * T14877 AC1: the release/deploy evidence surface (`cleo release plan`)
 * compares each recorded deployed SHA to origin/main and reports how many
 * commits behind it is, with the deploy command — the same `deploy_drift`
 * check `cleo doctor` reports.
 *
 * @task T14877
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDualScopeDbPath } from '../../store/dual-scope-db.js';
import { closeDb, resetDbState } from '../../store/sqlite.js';
import { createSqliteDataAccessor } from '../../store/sqlite-data-accessor.js';
import { checkDeployDrift } from '../deploy-drift.js';
import { releasePlan } from '../plan.js';

const _require = createRequire(import.meta.url);
const { DatabaseSync } = _require('node:sqlite') as typeof import('node:sqlite');

let testDir: string;
let deployed: string;
let main: string;

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: testDir, encoding: 'utf-8' }).trim();
}
function commit(file: string, message: string): string {
  writeFileSync(join(testDir, file), `export const v = '${message}';\n`);
  git(['add', '-A']);
  git(['commit', '-q', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    title: `Task ${overrides.id}`,
    description: `Description for ${overrides.id}`,
    status: 'done',
    priority: 'medium',
    createdAt: new Date().toISOString(),
    pipelineStage: 'contribution',
    verification: {
      passed: true,
      round: 1,
      gates: { implemented: true },
      evidence: {
        implemented: {
          atoms: [{ kind: 'commit', sha: 'abc1234567', shortSha: 'abc1234' }],
          capturedAt: new Date().toISOString(),
          capturedBy: 'test-agent',
        },
      },
      lastAgent: null,
      lastUpdated: new Date().toISOString(),
      failureLog: [],
    },
    ...overrides,
  } as Task;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  testDir = await mkdtemp(join(tmpdir(), 'cleo-plan-drift-'));
  await mkdir(join(testDir, '.cleo'), { recursive: true });
  writeFileSync(
    join(testDir, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  writeFileSync(
    join(testDir, '.cleo', 'project-info.json'),
    JSON.stringify({
      projectHash: 'testhash00000',
      projectId: 'test-project-id',
      projectRoot: testDir,
      projectName: 'test',
    }),
  );
  writeFileSync(
    join(testDir, '.cleo', 'project-context.json'),
    JSON.stringify({
      evidence: { deploySatisfies: ['documented'] },
      release: { deployCommands: { railway: 'railway up --service api' } },
    }),
  );
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  commit('a.ts', 'base');
  deployed = commit('b.ts', 'feat: live build (#10)');
  commit('c.ts', 'fix: first undeployed fix (#11)');
  main = commit('d.ts', 'fix: second undeployed fix (#12)');
  git(['update-ref', 'refs/remotes/origin/main', main]);
  resetDbState();

  const accessor = await createSqliteDataAccessor(testDir);
  try {
    await accessor.setMetaValue('schema_version', '2.10.0');
    await accessor.upsertSingleTask(makeTask({ id: 'T20000', type: 'epic', title: 'Epic' }));
    await accessor.upsertSingleTask(makeTask({ id: 'T20001', parentId: 'T20000' }));
  } finally {
    await accessor.close();
  }
  closeDb();
  resetDbState();

  // Record a probed deployment of the older commit, as `deploy:` evidence.
  const db = new DatabaseSync(resolveDualScopeDbPath('project', testDir));
  db.prepare('UPDATE tasks_tasks SET verification_json = ? WHERE id = ?').run(
    JSON.stringify({
      evidence: {
        documented: {
          atoms: [
            {
              kind: 'deploy',
              provider: 'railway',
              deploymentId: 'd1',
              headSha: deployed,
              probeUrl: 'https://api.example.com/health',
              probe: {
                status: 200,
                probedAt: '2026-12-02T00:00:00.000Z',
                bodySha256: 'x',
                shaSource: 'x-commit',
              },
              satisfiesGates: ['documented'],
            },
          ],
        },
      },
    }),
    'T20001',
  );
  db.close();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    closeDb();
  } catch {
    // best-effort
  }
  await rm(testDir, { recursive: true, force: true });
});

describe('cleo release plan reports deploy drift (T14877 AC1)', () => {
  it('carries the deploy_drift check with commits behind and the deploy command', async () => {
    const expected = checkDeployDrift(testDir);
    expect(expected.message).toContain('2 commit(s) behind origin/main');

    const planResult = await releasePlan({
      version: 'v2026.7.0',
      epicId: 'T20000',
      channel: 'latest',
      scheme: 'calver',
      projectRoot: testDir,
      createdBy: 'drift-test',
    });
    expect(planResult.success).toBe(true);
    if (!planResult.success) return;
    const drift = planResult.data.deployDrift;
    expect(drift.id).toBe('deploy_drift');
    expect(drift.status).toBe('warning');
    expect(drift.message).toBe(expected.message);
    expect(drift.fix).toBe('railway up --service api');
    expect(drift.details['environments']).toEqual([
      expect.objectContaining({ status: 'behind', commitsBehind: 2 }),
    ]);
  });
});
