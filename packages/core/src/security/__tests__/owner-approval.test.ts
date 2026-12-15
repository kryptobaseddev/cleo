/**
 * Owner-signed approval (T14928): the owner signs one approval for a list of
 * tasks and gates; a lead session redeems it per task, audited, and never for
 * a task or gate outside the list.
 *
 * @task T14928
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The redeeming process is a lead (the role fence reads the bootstrap role).
vi.hoisted(() => {
  process.env['CLEO_AGENT_ROLE'] = 'lead';
});

const PASSWORD = 'owner-password';
let home = '';
let enrolled: { ownerPubkey: string; salt: string } | null = null;
let ownerOk = true;

vi.mock('../../paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../paths.js')>()),
  getCleoHome: () => home,
}));
vi.mock('../override-cap-setting.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../override-cap-setting.js')>()),
  judgeOwnerState: async () =>
    enrolled
      ? { kind: 'ok', file: { ...enrolled, settings: {} }, global: {}, cap: null }
      : { kind: 'none' },
  ownerCheck: () =>
    ownerOk ? { ok: true } : { ok: false, code: 'E_OVERRIDE_REFUSED', message: 'not the owner' },
}));

import { ownerKey } from '../override-cap-setting.js';
import {
  grantOwnerApproval,
  listOwnerApprovals,
  OWNER_APPROVAL_AUDIT_FILE,
  recordOwnerApprovalRedemption,
  redeemOwnerApproval,
} from '../owner-approval.js';
import { resolveOwnerOverride } from '../owner-override-authority.js';

let root = '';
const caller = { password: PASSWORD, session: { id: 'ses-owner', name: 'owner', token: 'x' } };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'oa-project-'));
  home = mkdtempSync(join(tmpdir(), 'oa-home-'));
  mkdirSync(join(root, '.cleo'), { recursive: true });
  const salt = '00112233445566778899aabbccddeeff';
  enrolled = { ownerPubkey: (await ownerKey(PASSWORD, salt)).pubkeyHex, salt };
  ownerOk = true;
});

afterEach(() => {
  delete process.env['CLEO_OWNER_APPROVAL'];
  process.env['CLEO_AGENT_ROLE'] = 'lead';
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

async function grant() {
  const result = await grantOwnerApproval(root, {
    ...caller,
    tasks: ['T1', 'T2'],
    gates: ['qaPassed', 'documented'],
    expires: '7d',
    reason: 'CI runner outage',
  });
  if (!result.ok) throw new Error(result.message);
  return result.approval;
}

function auditRows(): Array<Record<string, unknown>> {
  return readFileSync(join(root, OWNER_APPROVAL_AUDIT_FILE), 'utf-8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('owner approval (T14928)', () => {
  it('AC1: the owner signs one approval covering a list of task ids and gates', async () => {
    const a = await grant();
    expect(a.tasks).toEqual(['T1', 'T2']);
    expect(a.gates).toEqual(['qaPassed', 'documented']);
    expect((await listOwnerApprovals(root)).map((x) => [x.id, x.state])).toEqual([
      [a.id, 'active'],
    ]);
    expect(auditRows().at(-1)).toMatchObject({ action: 'grant', id: a.id });
  });

  it('refuses a non-owner, a wrong password, an unknown gate and a bad task id', async () => {
    ownerOk = false;
    expect((await grant().catch((e: Error) => e.message)) as string).toContain('not the owner');
    ownerOk = true;
    const wrong = await grantOwnerApproval(root, {
      ...caller,
      password: 'nope',
      tasks: ['T1'],
      gates: ['qaPassed'],
      expires: '1d',
      reason: 'x',
    });
    expect(!wrong.ok && wrong.message).toContain('does not match');
    const badGate = await grantOwnerApproval(root, {
      ...caller,
      tasks: ['T1'],
      gates: ['everything'],
      expires: '1d',
      reason: 'x',
    });
    expect(badGate.ok).toBe(false);
    const badTask = await grantOwnerApproval(root, {
      ...caller,
      tasks: ['all'],
      gates: ['qaPassed'],
      expires: '1d',
      reason: 'x',
    });
    expect(badTask.ok).toBe(false);
    expect(await listOwnerApprovals(root)).toEqual([]);
  });

  it('AC2: a lead session redeems it per task, and each redemption is audited', async () => {
    const a = await grant();
    for (const taskId of ['T1', 'T2']) {
      const r = await redeemOwnerApproval(root, {
        id: a.id,
        taskId,
        gate: 'qaPassed',
        sessionId: 'ses-lead',
      });
      expect(r.ok).toBe(true);
      // The check alone writes no redeem row; the gate write records it.
      expect(
        auditRows().some((row) => row['action'] === 'redeem' && row['taskId'] === taskId),
      ).toBe(false);
      recordOwnerApprovalRedemption(root, {
        id: a.id,
        taskId,
        gate: 'qaPassed',
        sessionId: 'ses-lead',
      });
    }
    const redeemed = auditRows().filter((r) => r['action'] === 'redeem');
    expect(redeemed.map((r) => [r['taskId'], r['sessionId']])).toEqual([
      ['T1', 'ses-lead'],
      ['T2', 'ses-lead'],
    ]);
  });

  it('a worker or role-less process cannot redeem it (T13790 role fence)', async () => {
    const a = await grant();
    for (const role of ['worker', '']) {
      if (role) process.env['CLEO_AGENT_ROLE'] = role;
      else delete process.env['CLEO_AGENT_ROLE'];
      const r = await redeemOwnerApproval(root, {
        id: a.id,
        taskId: 'T1',
        gate: 'qaPassed',
        sessionId: 'ses-worker',
      });
      expect(!r.ok && r.code).toBe('E_APPROVAL_NOT_LEAD');
      expect(auditRows().at(-1)).toMatchObject({
        action: 'redeem-refused',
        code: 'E_APPROVAL_NOT_LEAD',
      });
    }
  });

  it('AC3: it cannot be redeemed for a task or gate outside the list', async () => {
    const a = await grant();
    const task = await redeemOwnerApproval(root, {
      id: a.id,
      taskId: 'T3',
      gate: 'qaPassed',
      sessionId: 'ses-lead',
    });
    expect(!task.ok && task.code).toBe('E_APPROVAL_TASK_NOT_COVERED');
    const gate = await redeemOwnerApproval(root, {
      id: a.id,
      taskId: 'T1',
      gate: 'implemented',
      sessionId: 'ses-lead',
    });
    expect(!gate.ok && gate.code).toBe('E_APPROVAL_GATE_NOT_COVERED');
    expect(auditRows().at(-1)).toMatchObject({ action: 'redeem-refused', taskId: 'T1' });
  });

  it('refuses a widened (edited) approval, an expired one and an unbound session', async () => {
    const a = await grant();
    const unbound = await redeemOwnerApproval(root, {
      id: a.id,
      taskId: 'T1',
      gate: 'qaPassed',
      sessionId: null,
    });
    expect(!unbound.ok && unbound.code).toBe('E_APPROVAL_NO_SESSION');
    const later = new Date(Date.now() + 8 * 86_400_000);
    const expired = await redeemOwnerApproval(
      root,
      { id: a.id, taskId: 'T1', gate: 'qaPassed', sessionId: 'ses-lead' },
      later,
    );
    expect(!expired.ok && expired.message).toContain('expired');
    // Widen both copies by hand: the signature no longer verifies.
    const widened = { ...a, tasks: [...a.tasks, 'T3'] };
    writeFileSync(
      join(root, '.cleo', 'owner-approvals.json'),
      JSON.stringify({ schemaVersion: 1, approvals: [widened] }),
    );
    const globalFile = join(home, 'owner-approvals.json');
    const g = JSON.parse(readFileSync(globalFile, 'utf-8')) as {
      projects: Record<string, unknown[]>;
    };
    for (const k of Object.keys(g.projects)) g.projects[k] = [widened];
    writeFileSync(globalFile, JSON.stringify(g));
    const forged = await redeemOwnerApproval(root, {
      id: a.id,
      taskId: 'T3',
      gate: 'qaPassed',
      sessionId: 'ses-lead',
    });
    expect(!forged.ok && forged.message).toContain('tampered');
  });

  it('resolveOwnerOverride redeems CLEO_OWNER_APPROVAL only for a named task and gate', async () => {
    const a = await grant();
    process.env['CLEO_OWNER_APPROVAL'] = a.id;
    const ok = await resolveOwnerOverride(root, {
      surface: 'cleo verify',
      taskId: 'T2',
      gate: 'documented',
      sessionId: 'ses-lead',
    });
    expect(ok).toMatchObject({ requested: true, allowed: true, approvalId: a.id });
    const outside = await resolveOwnerOverride(root, {
      surface: 'cleo verify',
      taskId: 'T9',
      gate: 'documented',
      sessionId: 'ses-lead',
    });
    expect(outside).toMatchObject({
      requested: true,
      allowed: false,
      code: 'E_APPROVAL_TASK_NOT_COVERED',
    });
    // A surface with no gate (cleo complete) does not redeem an approval.
    const noGate = await resolveOwnerOverride(root, {
      surface: 'cleo complete',
      taskId: 'T2',
      sessionId: 'ses-lead',
    });
    expect(noGate).toEqual({ requested: false });
  });
});
