/**
 * Owner approval redeemed through the real `cleo verify` path (T14928): the
 * owner enrolls and signs an approval with the real owner check, then a fresh
 * module graph running as a lead (or a worker) calls validateGateVerify with
 * CLEO_OWNER_APPROVAL. Proves the gate is passed to the approval check, that a
 * redemption skips the per-session override cap, that the redemption is
 * audited after the gate write, and that a worker is refused.
 *
 * @task T14928
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The owner phase runs with no agent role, like the owner's own terminal.
vi.hoisted(() => {
  delete process.env['CLEO_AGENT_ROLE'];
  delete process.env['CLEO_OWNER_OVERRIDE'];
});

import {
  startTestSigningBroker,
  type TestSigningBrokerEnv,
} from '../../identity/__tests__/test-signing-broker.js';
import { enrollOwner } from '../../security/override-cap-setting.js';
import { grantOwnerApproval, OWNER_APPROVAL_AUDIT_FILE } from '../../security/owner-approval.js';
import { createOwnerAuthVerifier } from '../../security/owner-override-auth.js';
import { seedTasks } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import { createSqliteDataAccessor } from '../../store/sqlite-data-accessor.js';

const TASK = 'T900';
const LEAD_SESSION = 'ses_lead_t14928';
let root = '';
let home = '';
let sessions = 0;
let signingBroker: TestSigningBrokerEnv | null = null;
const saved = {
  stdin: process.stdin.isTTY,
  stderr: process.stderr.isTTY,
  cleoHome: process.env['CLEO_HOME'],
};

function setTty(on: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: on, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: on, configurable: true });
}

function owner() {
  const id = `ses_owner_${++sessions}`;
  return { password: 'pw', session: { id, name: id, token: createOwnerAuthVerifier('pw') } };
}

/** Owner phase: enroll, commit on the default branch (T15381), and sign an approval for TASK / qaPassed. */
async function ownerApproves(): Promise<string> {
  const enrolled = await enrollOwner(root, owner());
  if (!enrolled.ok) throw new Error(enrolled.message);
  execFileSync('git', ['add', '.cleo/owner-settings.json'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'commit owner enrollment'], {
    cwd: root,
    stdio: 'ignore',
  });
  const granted = await grantOwnerApproval(root, {
    ...owner(),
    tasks: [TASK],
    gates: ['qaPassed'],
    expires: '1d',
    reason: 'CI runner outage',
  });
  if (!granted.ok) throw new Error(granted.message);
  return granted.approval.id;
}

/** Redeem phase: a fresh module graph whose bootstrap role is `role`. */
async function verifyAs(role: string, approvalId: string) {
  resetDbState();
  vi.resetModules();
  process.env['CLEO_AGENT_ROLE'] = role;
  process.env['CLEO_OWNER_APPROVAL'] = approvalId;
  setTty(false);
  const { validateGateVerify } = await import('../engine-ops.js');
  return validateGateVerify(root, { taskId: TASK, gate: 'qaPassed', sessionId: LEAD_SESSION });
}

function approvalAudit(): Array<Record<string, unknown>> {
  return readFileSync(join(root, OWNER_APPROVAL_AUDIT_FILE), 'utf-8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'oa-verify-'));
  home = mkdtempSync(join(tmpdir(), 'oa-verify-home-'));
  process.env['CLEO_HOME'] = home;
  signingBroker = await startTestSigningBroker({
    sessionId: LEAD_SESSION,
    agentId: 'lead-t14928',
    role: 'lead',
  });
  // Count every override against the cap, even from a worktree path.
  process.env['CLEO_OVERRIDE_EXEMPT_WORKTREE'] = '0';
  setTty(true);
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.name', 't14928']);
  git(['config', 'user.email', 't14928@example.com']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(root, 'seed.ts'), 'seed\n');
  git(['add', 'seed.ts']);
  git(['commit', '-q', '-m', 'seed']);
  mkdirSync(join(root, '.cleo'), { recursive: true });
  writeFileSync(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
      verification: { enabled: true, requiredGates: ['implemented', 'qaPassed'] },
      lifecycle: { mode: 'off' },
    }),
  );
  const accessor = await createSqliteDataAccessor(root);
  await seedTasks(accessor, [
    {
      id: TASK,
      title: 'approval target',
      type: 'task',
      status: 'active',
      priority: 'medium',
      acceptance: ['AC1'],
      files: ['seed.ts'],
    },
  ]);
  await accessor.close();
  resetDbState();
  // The lead session is already at the override cap: only a capped path refuses.
  mkdirSync(join(root, '.cleo', 'audit'), { recursive: true });
  writeFileSync(
    join(root, '.cleo', 'audit', `session-override-count.${LEAD_SESSION}.json`),
    JSON.stringify({ sessionId: LEAD_SESSION, count: 10, updatedAt: new Date().toISOString() }),
  );
});

afterEach(async () => {
  if (signingBroker) {
    await signingBroker.cleanup();
    signingBroker = null;
  }
  resetDbState();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  delete process.env['CLEO_AGENT_ROLE'];
  delete process.env['CLEO_OWNER_APPROVAL'];
  delete process.env['CLEO_OVERRIDE_EXEMPT_WORKTREE'];
  if (saved.cleoHome === undefined) delete process.env['CLEO_HOME'];
  else process.env['CLEO_HOME'] = saved.cleoHome;
  Object.defineProperty(process.stdin, 'isTTY', { value: saved.stdin, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: saved.stderr, configurable: true });
});

describe('cleo verify redeems an owner approval (T14928)', () => {
  it('a lead redeems it for a listed task and gate, past the override cap, audited after the write', async () => {
    const id = await ownerApproves();
    const result = await verifyAs('lead', id);
    expect(result.success, JSON.stringify(result)).toBe(true);
    const evidence = JSON.stringify(result.data?.verification.evidence?.qaPassed);
    expect(evidence).toContain(`owner approval ${id}`);
    expect(result.data?.verification.gates.qaPassed).toBe(true);
    expect(approvalAudit().at(-1)).toMatchObject({
      action: 'redeem',
      id,
      taskId: TASK,
      gate: 'qaPassed',
      sessionId: LEAD_SESSION,
    });
    expect(existsSync(join(root, '.cleo', 'audit', 'force-bypass.jsonl'))).toBe(true);
  });

  it('a worker holding the approval id is refused and audited', async () => {
    const id = await ownerApproves();
    const result = await verifyAs('worker', id);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_APPROVAL_NOT_LEAD');
    expect(approvalAudit().at(-1)).toMatchObject({
      action: 'redeem-refused',
      code: 'E_APPROVAL_NOT_LEAD',
    });
    expect(approvalAudit().some((r) => r['action'] === 'redeem')).toBe(false);
  });
});
