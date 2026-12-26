/**
 * System-tier orchestrator registration and status (T15166).
 *
 * @task T15166
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BootstrapContext, registerOrchestratorStep } from '../../bootstrap.js';
import {
  getOrchestratorStatus,
  orchestratorRecordPath,
  readOrchestratorRecord,
  registerOrchestrator,
} from '../orchestrator.js';

let root: string;
let home: string;

beforeAll(() => {
  root = mkdtempSync(join(process.env['CLEO_HOME'] ?? tmpdir(), 'orchestrator-test-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  home = mkdtempSync(join(root, 'home-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('registerOrchestrator', () => {
  it("creates the record once with the owner's name cleo (D11286), then leaves it unchanged", async () => {
    const first = await registerOrchestrator({ trigger: 'install', cleoHome: home });
    expect(first.outcome).toBe('created');
    expect(first.record).toMatchObject({
      schemaVersion: 1,
      name: 'cleo',
      nameSource: 'owner',
      mode: 'local',
      registeredBy: 'install',
    });
    const path = orchestratorRecordPath(home);
    const bytes = readFileSync(path, 'utf8');

    const again = await registerOrchestrator({ trigger: 'upgrade', cleoHome: home });
    expect(again.outcome).toBe('unchanged');
    expect(readFileSync(path, 'utf8')).toBe(bytes);
    expect(readOrchestratorRecord(home)?.registeredBy).toBe('install');
  });

  it("records the owner's name, and install or upgrade never rename it back", async () => {
    await registerOrchestrator({ trigger: 'install', cleoHome: home });
    const renamed = await registerOrchestrator({
      trigger: 'manual',
      name: 'atlas',
      cleoHome: home,
    });
    expect(renamed.outcome).toBe('renamed');
    expect(renamed.record).toMatchObject({ name: 'atlas', nameSource: 'owner' });

    const upgrade = await registerOrchestrator({ trigger: 'upgrade', cleoHome: home });
    expect(upgrade.outcome).toBe('unchanged');
    expect(readOrchestratorRecord(home)?.name).toBe('atlas');
  });

  it('never overwrites an unreadable record', async () => {
    const path = orchestratorRecordPath(home);
    writeFileSync(path, '{not json');
    const result = await registerOrchestrator({ trigger: 'install', cleoHome: home });
    expect(result.outcome).toBe('invalid');
    expect(readFileSync(path, 'utf8')).toBe('{not json');
  });

  it('writes nothing on a dry run', async () => {
    const result = await registerOrchestrator({ trigger: 'install', dryRun: true, cleoHome: home });
    expect(result.outcome).toBe('would-create');
    expect(existsSync(orchestratorRecordPath(home))).toBe(false);
  });

  it('refuses a name that is not lowercase kebab-case', async () => {
    await expect(
      registerOrchestrator({ trigger: 'manual', name: 'Bad Name', cleoHome: home }),
    ).rejects.toThrow(/Invalid orchestrator name/);
    expect(existsSync(orchestratorRecordPath(home))).toBe(false);
  });

  it('two concurrent registrations leave exactly one record', async () => {
    const results = await Promise.all([
      registerOrchestrator({ trigger: 'install', cleoHome: home }),
      registerOrchestrator({ trigger: 'upgrade', cleoHome: home }),
    ]);
    const outcomes = results.map((r) => r.outcome).sort();
    expect(outcomes).toEqual(['created', 'unchanged']);
    expect(JSON.parse(readFileSync(orchestratorRecordPath(home), 'utf8')).name).toBe('cleo');
  });
});

describe('install bootstrap step', () => {
  it('registers under the CLEO home and is idempotent', async () => {
    const cleoHome = join(home, 'cleo');
    mkdirSync(cleoHome, { recursive: true });
    vi.stubEnv('CLEO_HOME', cleoHome);
    const ctx: BootstrapContext = {
      created: [],
      warnings: [],
      isDryRun: false,
      userRequested: false,
    };
    await registerOrchestratorStep(ctx);
    expect(ctx.warnings).toEqual([]);
    expect(ctx.created.some((line) => line.includes("orchestrator 'cleo' registered"))).toBe(true);
    expect(readOrchestratorRecord(cleoHome)?.name).toBe('cleo');

    const second: BootstrapContext = {
      created: [],
      warnings: [],
      isDryRun: false,
      userRequested: false,
    };
    await registerOrchestratorStep(second);
    expect(second.created).toEqual([]);
    expect(second.warnings).toEqual([]);
  });
});

describe('getOrchestratorStatus', () => {
  it('reports an unregistered device with the register command', async () => {
    const status = await getOrchestratorStatus(home);
    expect(status.registered).toBe(false);
    expect(status.fix).toBe('cleo orchestrator register');
    expect(status.device.deviceId.length).toBeGreaterThan(0);
    expect(Array.isArray(status.projects)).toBe(true);
    expect(Array.isArray(status.agents)).toBe(true);
  });

  it('reports the persona under the owner name cleo with nothing to fix', async () => {
    await registerOrchestrator({ trigger: 'install', cleoHome: home });
    const status = await getOrchestratorStatus(home);
    expect(status.registered).toBe(true);
    expect(status.orchestrator?.name).toBe('cleo');
    expect(status.nameConfirmed).toBe(true);
    expect(status.fix).toBeUndefined();
    expect(status.agentsNote).toMatch(/active session rows.*AgentMBX-only/);
  });

  it('asks to confirm the name on a record written before D11286', async () => {
    const legacy = {
      schemaVersion: 1,
      name: 'cleo',
      nameSource: 'default',
      mode: 'local',
      deviceId: 'dev-1',
      hostname: 'host',
      platform: 'darwin',
      registeredAt: '2026-12-01T00:00:00.000Z',
      registeredBy: 'install',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    writeFileSync(orchestratorRecordPath(home), JSON.stringify(legacy));
    const status = await getOrchestratorStatus(home);
    expect(status.nameConfirmed).toBe(false);
    expect(status.fix).toBe('cleo orchestrator register --name cleo');
    const confirmed = await registerOrchestrator({
      trigger: 'manual',
      name: 'cleo',
      cleoHome: home,
    });
    expect(confirmed.record).toMatchObject({ name: 'cleo', nameSource: 'owner' });
  });
});
