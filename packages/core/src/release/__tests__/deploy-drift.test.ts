/**
 * Deployed-SHA drift (T14877): each recorded deployment is compared to
 * origin/main in a local repository (no network, no fetch); an unknown
 * deployed SHA is reported as unknown, never as fine.
 *
 * @task T14877
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { coreDoctorReport } from '../../system/health.js';
import {
  checkDeployDrift,
  type DeployDriftGit,
  type RecordedDeployment,
  readRecordedDeployments,
} from '../deploy-drift.js';

// A bare doctor report must never ask npm for updates (no network).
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

const _require = createRequire(import.meta.url);
const { DatabaseSync } = _require('node:sqlite') as typeof import('node:sqlite');

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
}

function commit(dir: string, file: string, message: string): string {
  writeFileSync(join(dir, file), `export const v = '${message}';\n`);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

let repo: string;
let deployed: string;
let main: string;

beforeAll(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-deploy-drift-')));
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  commit(repo, 'a.ts', 'base');
  deployed = commit(repo, 'b.ts', 'feat: live build (#10)');
  commit(repo, 'c.ts', 'fix: first undeployed fix (#11)');
  commit(repo, 'd.ts', 'chore: local note');
  main = commit(repo, 'e.ts', 'fix: second undeployed fix (#12)');
  // origin/main as a fetch would leave it, without a remote or network.
  git(repo, ['update-ref', 'refs/remotes/origin/main', main]);
  mkdirSync(join(repo, '.cleo'), { recursive: true });
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});

const record = (sha: string): RecordedDeployment => ({
  environment: 'railway:api.example.com',
  provider: 'railway',
  deploymentId: 'd1',
  deployedSha: sha,
  probeUrl: 'https://api.example.com/health',
  probedAt: '2026-12-01T00:00:00.000Z',
  taskId: 'T1',
});

describe('deploy drift (T14877)', () => {
  it('reports commits behind origin/main, the oldest undeployed PR and the deploy command', () => {
    const result = checkDeployDrift(repo, {
      deployments: [record(deployed)],
      projectContext: { release: { deployCommands: { railway: 'railway up --service api' } } },
    });
    expect(result.status).toBe('warning');
    expect(result.message).toContain('railway:api.example.com: 3 commit(s) behind origin/main');
    expect(result.message).toContain('oldest undeployed PR #11');
    expect(result.fix).toBe('railway up --service api');
    expect(result.details['environments']).toEqual([
      expect.objectContaining({
        status: 'behind',
        commitsBehind: 3,
        mainSha: main,
        oldestUndeployedPr: expect.objectContaining({ number: 11 }),
        deployCommand: 'railway up --service api',
      }),
    ]);
  });

  it('passes an environment that contains origin/main', () => {
    const result = checkDeployDrift(repo, {
      deployments: [record(main)],
      projectContext: null,
    });
    expect(result.status).toBe('passed');
    expect(result.details['environments']).toEqual([
      expect.objectContaining({ status: 'current', commitsBehind: 0 }),
    ]);
  });

  it('reports unknown, not fine, when origin/main is unavailable (offline / never fetched)', () => {
    const offline: DeployDriftGit = () => null;
    const result = checkDeployDrift(repo, {
      deployments: [record(deployed)],
      projectContext: null,
      git: offline,
    });
    expect(result.status).toBe('warning');
    expect(result.message).toMatch(/unknown \(origin\/main is not available/);
    expect(result.fix).toBe('git fetch origin');
  });

  it('reports unknown when the deployed commit is not in the clone', () => {
    const result = checkDeployDrift(repo, {
      deployments: [record('0123456789abcdef0123456789abcdef01234567')],
      projectContext: null,
    });
    expect(result.status).toBe('warning');
    expect(result.details['environments']).toEqual([
      expect.objectContaining({ status: 'unknown', commitsBehind: null }),
    ]);
  });

  it('reports a declared environment with no recorded deployment as unknown', () => {
    const result = checkDeployDrift(repo, {
      deployments: [],
      projectContext: { release: { deployCommands: { 'fly:app.example.com': 'fly deploy' } } },
    });
    expect(result.status).toBe('warning');
    expect(result.message).toContain('fly:app.example.com: unknown (no deployed SHA recorded');
  });

  it('reports unknown when deploySatisfies declares deploys but none is recorded', () => {
    const result = checkDeployDrift(repo, {
      deployments: [],
      projectContext: { evidence: { deploySatisfies: ['documented'] } },
    });
    expect(result.status).toBe('warning');
    expect(result.message).toMatch(/deployed SHA unknown/);
  });

  it('passes a project that records and declares no deployment', () => {
    expect(checkDeployDrift(repo, { deployments: [], projectContext: null }).status).toBe('passed');
  });
});

describe('recorded deployments from the store (T14877)', () => {
  it('reads the newest deploy: atom per environment from task verification', () => {
    const db = new DatabaseSync(join(repo, '.cleo', 'cleo.db'));
    const atom = (sha: string, probedAt: string, deploymentId: string) => ({
      kind: 'deploy',
      provider: 'railway',
      deploymentId,
      headSha: sha,
      probeUrl: 'https://api.example.com/health',
      probe: { status: 200, probedAt, bodySha256: 'x', shaSource: 'x-commit' },
      satisfiesGates: ['documented'],
    });
    const verification = (a: object) =>
      JSON.stringify({ evidence: { documented: { atoms: [a] } } });
    db.exec('CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, verification_json TEXT)');
    const insert = db.prepare('INSERT INTO tasks_tasks VALUES (?, ?)');
    insert.run('T1', verification(atom(main, '2026-12-01T00:00:00.000Z', 'old')));
    insert.run('T2', verification(atom(deployed, '2026-12-02T00:00:00.000Z', 'new')));
    insert.run('T3', JSON.stringify({ evidence: {} }));
    db.close();
    expect(readRecordedDeployments(repo)).toEqual([
      expect.objectContaining({
        environment: 'railway:api.example.com',
        deploymentId: 'new',
        deployedSha: deployed,
        taskId: 'T2',
      }),
    ]);
  });

  it('cleo doctor passes deploy_drift in a project declaring no deploys', async () => {
    rmSync(join(repo, '.cleo', 'project-context.json'), { force: true });
    const report = await coreDoctorReport(repo);
    const check = report.checks.find((c) => c.check === 'deploy_drift');
    expect(check).toMatchObject({ status: 'ok' });
    expect(check?.message).toMatch(/declares no deploy/);
  });

  it('cleo doctor reports the deploy_drift check', async () => {
    // deploy: evidence is accepted only for gates evidence.deploySatisfies lists.
    writeFileSync(
      join(repo, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { deploySatisfies: ['documented'] } }),
    );
    const report = await coreDoctorReport(repo);
    const check = report.checks.find((c) => c.check === 'deploy_drift');
    expect(check).toMatchObject({ status: 'warning' });
    expect(check?.message).toContain('3 commit(s) behind origin/main');
  });
});
