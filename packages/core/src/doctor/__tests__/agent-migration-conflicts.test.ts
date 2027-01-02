/**
 * Doctor's report names open agent migration conflicts as a failing check with
 * their count and repair command, and drops them once they are mended (T16481).
 *
 * @task T16481
 */

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSystemHealth } from '../../system/health.js';
import {
  AGENT_MIGRATION_AUDIT_LOG,
  AGENT_MIGRATION_CONFLICT_ID,
} from '../agent-migration-conflicts.js';

describe('agent migration conflicts in the health report (T16481)', () => {
  let root: string;
  const agent = (name: string) => `.cleo/cant/agents/${name}.cant`;
  const record = (name: string, type: 'conflict' | 'skipped') =>
    appendFileSync(
      join(root, AGENT_MIGRATION_AUDIT_LOG),
      `${JSON.stringify({
        timestamp: '2026-12-29T00:00:00.000Z',
        type,
        agentName: name,
        filePath: agent(name),
        action: 'test',
        ...(type === 'conflict' ? { doctor_diagnostic_id: AGENT_MIGRATION_CONFLICT_ID } : {}),
      })}\n`,
    );
  const check = async () =>
    (await getSystemHealth(root)).checks.find((c) => c.name === 'agent_migration_conflicts');

  beforeEach(() => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    root = mkdtempSync(join(tmpdir(), 'cleo-agent-conflicts-'));
    mkdirSync(join(root, '.git'));
    mkdirSync(join(root, '.cleo', 'audit'), { recursive: true });
    mkdirSync(join(root, '.cleo', 'cant', 'agents'), { recursive: true });
    for (const name of ['one', 'two']) writeFileSync(join(root, agent(name)), 'agent');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('counts each file once, names the command, and passes when all are mended', async () => {
    expect(await check()).toMatchObject({ status: 'pass' });

    for (const name of ['one', 'two', 'one']) record(name, 'conflict');
    const failing = await check();
    expect(failing).toMatchObject({ status: 'fail', details: { count: 2 } });
    expect(failing?.message).toContain('2 agent file(s)');
    expect(failing?.message).toContain(`cleo agent install --force ${agent('one')}`);

    record('one', 'skipped');
    expect(await check()).toMatchObject({ status: 'fail', details: { count: 1 } });
    rmSync(join(root, agent('two')));
    expect(await check()).toMatchObject({ status: 'pass' });
  });
});
