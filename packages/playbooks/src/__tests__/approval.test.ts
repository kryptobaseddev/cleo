/**
 * W4-16 approval / resume-token real-sqlite tests (no mocks).
 *
 * All tests run against an in-memory sqlite DB with the T889 migration
 * applied — zero fakes, zero stubs, zero mocks of `createHmac`.
 *
 * @task T889 / T908 / W4-16
 */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import { storedApprovalToken } from '@cleocode/core/store/schema/schema-utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approveGate,
  createApprovalGate,
  E_APPROVAL_ALREADY_DECIDED,
  E_APPROVAL_NOT_FOUND,
  generateResumeToken,
  getPendingApprovals,
  getPlaybookSecret,
  isApprovedHere,
  rejectGate,
  revealApprovalToken,
} from '../approval.js';
import {
  createPlaybookApproval,
  getPlaybookApproval,
  getPlaybookApprovalByToken,
} from '../state.js';
import { applyPlaybookTwinSchema } from './twin-schema.js';

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

function seedRun(db: DatabaseSync, runId: string): void {
  db.prepare(
    `INSERT INTO tasks_playbook_runs (run_id, playbook_name, playbook_hash)
     VALUES (?, 'rcasd', 'hash')`,
  ).run(runId);
}

describe('W4-16: Resume-token generation', () => {
  it('is deterministic for identical inputs', () => {
    const t1 = generateResumeToken('r1', 'n1', { a: 1, b: 2 }, 'secret');
    const t2 = generateResumeToken('r1', 'n1', { a: 1, b: 2 }, 'secret');
    expect(t1).toBe(t2);
    expect(t1).toHaveLength(35);
    expect(t1).toMatch(/^v2:[0-9a-f]{32}$/);
  });

  it('differs for different runIds', () => {
    const a = generateResumeToken('r1', 'n1', {}, 'secret');
    const b = generateResumeToken('r2', 'n1', {}, 'secret');
    expect(a).not.toBe(b);
  });

  it('differs for different bindings', () => {
    const a = generateResumeToken('r1', 'n1', { x: 1 }, 'secret');
    const b = generateResumeToken('r1', 'n1', { x: 2 }, 'secret');
    expect(a).not.toBe(b);
  });

  it('is binding-key-order invariant via canonical JSON', () => {
    const a = generateResumeToken('r1', 'n1', { alpha: 1, beta: 2 }, 'secret');
    const b = generateResumeToken('r1', 'n1', { beta: 2, alpha: 1 }, 'secret');
    expect(a).toBe(b);
  });

  it('differs when secret rotates', () => {
    const a = generateResumeToken('r1', 'n1', {}, 'secretA');
    const b = generateResumeToken('r1', 'n1', {}, 'secretB');
    expect(a).not.toBe(b);
  });

  it('getPlaybookSecret reads CLEO_PLAYBOOK_SECRET from env override', () => {
    const s = getPlaybookSecret({ CLEO_PLAYBOOK_SECRET: 'prod-secret' });
    expect(s).toBe('prod-secret');
  });

  it('persists a private secret per installation and produces different tokens across installations', () => {
    const homeA = mkdtempSync(join(tmpdir(), 'playbook-key-a-'));
    const homeB = mkdtempSync(join(tmpdir(), 'playbook-key-b-'));
    try {
      const a = getPlaybookSecret({ CLEO_HOME: homeA });
      const key = readFileSync(join(homeA, 'machine-key'));
      expect(key).toHaveLength(32);
      if (process.platform !== 'win32')
        expect(statSync(join(homeA, 'machine-key')).mode & 0o777).toBe(0o600);
      expect(getPlaybookSecret({ CLEO_HOME: homeA })).toBe(a);
      expect(readFileSync(join(homeA, 'machine-key'))).toEqual(key);
      expect(getPlaybookSecret({ CLEO_HOME: homeA, CLEO_PLAYBOOK_SECRET: '' })).toBe(a);
      const b = getPlaybookSecret({ CLEO_HOME: homeB });
      expect(generateResumeToken('r', 'n', {}, a)).not.toBe(generateResumeToken('r', 'n', {}, b));
      writeFileSync(join(homeA, 'machine-key'), 'corrupt');
      expect(() => getPlaybookSecret({ CLEO_HOME: homeA })).toThrow(/invalid length/);
    } finally {
      rmSync(homeA, { recursive: true, force: true });
      rmSync(homeB, { recursive: true, force: true });
    }
  });
});

describe('W4-16: Approval DB operations', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    vi.stubEnv('CLEO_PLAYBOOK_SECRET', 'test-secret');
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON');
    applyPlaybookTwinSchema(db);
    seedRun(db, 'run-1');
  });

  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
  });

  it('createApprovalGate writes row with generated token and status=pending', () => {
    const approval = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-a',
      bindings: { x: 1 },
      secret: 'test-secret',
    });
    const expectedToken = generateResumeToken('run-1', 'node-a', { x: 1 }, 'test-secret');
    expect(approval.token).toBe(expectedToken);
    expect(approval.status).toBe('pending');
    expect(approval.autoPassed).toBe(false);
    expect(approval.approvalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(approval.requestedAt).toBeTruthy();
    expect(approval.approvedAt).toBeUndefined();
    expect(approval.approver).toBeUndefined();
    expect(approval.reason).toBeUndefined();
  });

  it('createApprovalGate with autoPassed=true records status=approved + auto_passed=1', () => {
    const approval = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-auto',
      bindings: {},
      autoPassed: true,
      approver: 'policy:conservative',
      reason: 'auto-approve low-risk deterministic step',
      secret: 'test-secret',
    });
    expect(approval.status).toBe('approved');
    expect(approval.autoPassed).toBe(true);
    expect(approval.approver).toBe('policy:conservative');
    expect(approval.reason).toBe('auto-approve low-risk deterministic step');

    const row = db
      .prepare('SELECT auto_passed FROM tasks_playbook_approvals WHERE approval_id = ?')
      .get(approval.approvalId) as { auto_passed: number };
    expect(row.auto_passed).toBe(1);
  });

  it('approveGate sets status=approved, approvedAt, approver, reason', () => {
    const gate = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-b',
      bindings: {},
      secret: 'test-secret',
    });
    const updated = approveGate(db, gate.token, 'keaton@cleo', 'reviewed RCASD plan');
    expect(updated.status).toBe('approved');
    expect(updated.approver).toBe('keaton@cleo');
    expect(updated.reason).toBe('reviewed RCASD plan');
    expect(updated.approvedAt).toBeTruthy();
    expect(updated.autoPassed).toBe(false);
    expect(updated.approvalId).toBe(gate.approvalId);
  });

  it('approveGate throws E_APPROVAL_NOT_FOUND for unknown token', () => {
    expect(() => approveGate(db, 'deadbeef'.repeat(4), 'who', 'why')).toThrowError(
      new RegExp(E_APPROVAL_NOT_FOUND),
    );
  });

  it('approveGate throws E_APPROVAL_ALREADY_DECIDED for already-approved gate', () => {
    const gate = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-c',
      bindings: {},
      secret: 'test-secret',
    });
    approveGate(db, gate.token, 'user1');
    expect(() => approveGate(db, gate.token, 'user2')).toThrowError(
      new RegExp(E_APPROVAL_ALREADY_DECIDED),
    );
  });

  it('rejectGate sets status=rejected with approver + reason', () => {
    const gate = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-d',
      bindings: {},
      secret: 'test-secret',
    });
    const updated = rejectGate(db, gate.token, 'auditor', 'contract violation');
    expect(updated.status).toBe('rejected');
    expect(updated.approver).toBe('auditor');
    expect(updated.reason).toBe('contract violation');
    expect(updated.approvedAt).toBeTruthy();
  });

  it('refuses legacy approval but lets the owner clear a pending legacy gate by rejection', () => {
    const gate = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'legacy',
      bindings: {},
      secret: 'test-secret',
    });
    const legacyToken = 'a'.repeat(32);
    db.prepare('UPDATE tasks_playbook_approvals SET token = ? WHERE approval_id = ?').run(
      storedApprovalToken(legacyToken),
      gate.approvalId,
    );
    expect(() => approveGate(db, legacyToken, 'owner', 'reviewed')).toThrowError(
      expect.objectContaining({
        codeName: 'E_APPROVAL_TOKEN_LEGACY',
        fix: expect.stringContaining('cleo orchestrate reject'),
      }),
    );
    expect(getPendingApprovals(db)).toEqual([
      expect.objectContaining({
        approvalId: gate.approvalId,
        token: storedApprovalToken(legacyToken),
        status: 'pending',
      }),
    ]);
    // Its token is shown nowhere any more: the approval id names it (T16404).
    expect(rejectGate(db, gate.approvalId, 'owner', 'clear legacy gate')).toMatchObject({
      status: 'rejected',
    });
    expect(getPendingApprovals(db)).toEqual([]);
  });

  it('a resume trace can only be rejected to clear it from pending', () => {
    const trace = createPlaybookApproval(db, {
      runId: 'run-1',
      nodeId: 'gate',
      token: 'resume:legacy-token:1234',
    });
    expect(() => approveGate(db, 'resume:legacy-token:1234', 'owner')).toThrowError(
      expect.objectContaining({
        codeName: 'E_APPROVAL_RESUME_TRACE',
        fix: expect.stringContaining('cleo orchestrate reject <approvalId>'),
      }),
    );
    expect(getPendingApprovals(db)).toHaveLength(1);
    expect(rejectGate(db, trace.approvalId, 'owner', 'clear resume trace')).toMatchObject({
      status: 'rejected',
      reason: 'clear resume trace',
    });
    expect(getPendingApprovals(db)).toEqual([]);
  });

  it('rejectGate throws E_APPROVAL_ALREADY_DECIDED for already-rejected gate', () => {
    const gate = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-e',
      bindings: {},
      secret: 'test-secret',
    });
    rejectGate(db, gate.token, 'user1');
    expect(() => rejectGate(db, gate.token, 'user2')).toThrowError(
      new RegExp(E_APPROVAL_ALREADY_DECIDED),
    );
    expect(() => approveGate(db, gate.token, 'user3')).toThrowError(
      new RegExp(E_APPROVAL_ALREADY_DECIDED),
    );
  });

  it('getPendingApprovals returns only pending, ordered by requestedAt', () => {
    const g1 = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-p1',
      bindings: { k: 1 },
      secret: 'test-secret',
    });
    const g2 = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-p2',
      bindings: { k: 2 },
      secret: 'test-secret',
    });
    const g3 = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-p3',
      bindings: { k: 3 },
      autoPassed: true,
      secret: 'test-secret',
    });

    const pending = getPendingApprovals(db);
    expect(pending).toHaveLength(2);
    const ids = pending.map((p) => p.approvalId);
    expect(ids).toContain(g1.approvalId);
    expect(ids).toContain(g2.approvalId);
    expect(ids).not.toContain(g3.approvalId);
    // Ordering: requested_at ASC, then approval_id ASC as tiebreaker
    // since both inserts happened in the same second under datetime('now').
    const sorted = [...pending].sort((a, b) => {
      const t = a.requestedAt.localeCompare(b.requestedAt);
      return t !== 0 ? t : a.approvalId.localeCompare(b.approvalId);
    });
    expect(pending.map((p) => p.approvalId)).toEqual(sorted.map((p) => p.approvalId));
  });

  it('full flow: create -> approve -> pending list shrinks', () => {
    const a = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-x',
      bindings: {},
      secret: 'test-secret',
    });
    const b = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-y',
      bindings: { b: 2 },
      secret: 'test-secret',
    });
    expect(getPendingApprovals(db)).toHaveLength(2);

    // Query by token round-trips the same approvalId
    const lookup = db
      .prepare('SELECT approval_id FROM tasks_playbook_approvals WHERE token = ?')
      .get(storedApprovalToken(a.token)) as { approval_id: string };
    expect(lookup.approval_id).toBe(a.approvalId);

    approveGate(db, a.token, 'reviewer');

    const remaining = getPendingApprovals(db);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.approvalId).toBe(b.approvalId);
  });

  it('rowToApproval handles null approver/reason correctly (fields omitted)', () => {
    const gate = createApprovalGate(db, {
      runId: 'run-1',
      nodeId: 'node-null',
      bindings: {},
      secret: 'test-secret',
    });
    // Never approved — approver/reason/approvedAt should all be absent
    expect(gate.approver).toBeUndefined();
    expect(gate.reason).toBeUndefined();
    expect(gate.approvedAt).toBeUndefined();
    expect('approver' in gate).toBe(false);
    expect('reason' in gate).toBe(false);
    expect('approvedAt' in gate).toBe(false);
  });

  it('the store holds the hash only, and the hash is no token (T16404)', () => {
    const gate = createApprovalGate(db, { runId: 'run-1', nodeId: 'gate', bindings: {} });
    const row = getPlaybookApproval(db, gate.approvalId);
    expect(row?.token).toBe(storedApprovalToken(gate.token));
    expect(row?.token).toMatch(/^v2-sha256:[0-9a-f]{64}$/);
    for (const stored of [row?.token ?? '', gate.approvalId]) {
      expect(getPlaybookApprovalByToken(db, stored)).toBeNull();
      expect(() => approveGate(db, stored, 'x')).toThrowError(new RegExp(E_APPROVAL_NOT_FOUND));
      expect(() => rejectGate(db, stored, 'x')).toThrowError(new RegExp(E_APPROVAL_NOT_FOUND));
    }
    approveGate(db, gate.token, 'owner');
    const all = JSON.stringify(db.prepare('SELECT * FROM tasks_playbook_approvals').all());
    expect(all).not.toContain(gate.token);
    expect(all).not.toContain(gate.token.slice(3));
  });

  it('only the computer that asked can show the token or approve with it (T16404)', () => {
    const gate = createApprovalGate(db, { runId: 'run-1', nodeId: 'gate', bindings: {} });
    const stored = getPlaybookApproval(db, gate.approvalId);
    if (stored === null) throw new Error('expected the gate');
    expect(revealApprovalToken(db, stored)).toBe(gate.token);
    expect(revealApprovalToken(db, stored, 'other-computer')).toBeNull();
    expect(() => approveGate(db, gate.token, 'owner', undefined, 'other-computer')).toThrowError(
      expect.objectContaining({ codeName: 'E_APPROVAL_NOT_LOCAL' }),
    );
    expect(getPendingApprovals(db)).toHaveLength(1);
    const approved = approveGate(db, gate.token, 'owner');
    expect(isApprovedHere(approved)).toBe(true);
    expect(isApprovedHere(approved, 'other-computer')).toBe(false);
  });
});
