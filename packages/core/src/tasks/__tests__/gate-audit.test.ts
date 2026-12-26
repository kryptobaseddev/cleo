/**
 * Unit tests for T832 / ADR-051 gate audit trail.
 *
 * Verifies append-only semantics, directory creation, and JSON-line format.
 *
 * @task T832
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  resetResolvedBrokerClients,
  SigningBrokerClient,
  type SigningBrokerServerHandle,
  startSigningBrokerServer,
} from '../../identity/signing-broker.js';
import {
  appendForceBypassLine,
  appendGateAuditLine,
  appendSignedGateAuditLine,
  getForceBypassPath,
  getGateAuditPath,
  verifyAuditHistory,
} from '../gate-audit.js';

describe('gate-audit (T832)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gate-audit-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('getGateAuditPath returns project-relative .cleo/audit/gates.jsonl', () => {
    const p = getGateAuditPath(tmpDir);
    expect(p).toBe(join(tmpDir, '.cleo', 'audit', 'gates.jsonl'));
  });

  it('getForceBypassPath returns project-relative .cleo/audit/force-bypass.jsonl', () => {
    const p = getForceBypassPath(tmpDir);
    expect(p).toBe(join(tmpDir, '.cleo', 'audit', 'force-bypass.jsonl'));
  });

  it('creates the audit directory on first write', async () => {
    await appendGateAuditLine(tmpDir, {
      timestamp: new Date().toISOString(),
      taskId: 'T001',
      gate: 'implemented',
      action: 'set',
      agent: 'test',
      sessionId: null,
      passed: true,
      override: false,
    });
    const content = await readFile(getGateAuditPath(tmpDir), 'utf-8');
    expect(content).toMatch(/"taskId":"T001"/);
  });

  it('appends one line per write (not overwrite)', async () => {
    const ts = new Date().toISOString();
    for (const id of ['T001', 'T002', 'T003']) {
      await appendGateAuditLine(tmpDir, {
        timestamp: ts,
        taskId: id,
        gate: 'implemented',
        action: 'set',
        agent: 'test',
        sessionId: null,
        passed: true,
        override: false,
      });
    }
    const content = await readFile(getGateAuditPath(tmpDir), 'utf-8');
    const lines = content.trim().split('\n');
    expect(lines).toHaveLength(3);
    lines.forEach((line) => {
      // Each line MUST parse as JSON.
      expect(() => JSON.parse(line)).not.toThrow();
    });
  });

  it('records single-line JSON (no pretty-printing)', async () => {
    await appendGateAuditLine(tmpDir, {
      timestamp: new Date().toISOString(),
      taskId: 'T001',
      gate: 'testsPassed',
      action: 'set',
      evidence: {
        atoms: [{ kind: 'note', note: 'tested manually' }],
        capturedAt: new Date().toISOString(),
        capturedBy: 'test',
      },
      agent: 'test',
      sessionId: 'ses_123',
      passed: true,
      override: false,
    });
    const content = await readFile(getGateAuditPath(tmpDir), 'utf-8');
    // There MUST be exactly one newline at the end.
    const lines = content.split('\n');
    expect(lines.filter((l) => l.length > 0)).toHaveLength(1);
  });

  it('appendSignedGateAuditLine fails closed without a broker and attaches session-attributed _sig with one (T947/T15383)', async () => {
    const record = {
      timestamp: '2026-04-17T00:00:00.000Z',
      taskId: 'T947',
      gate: 'implemented' as const,
      action: 'set' as const,
      agent: 'test',
      sessionId: 'ses_20261221120001_ga0001',
      passed: true,
      override: false,
    };

    // Without an active signing broker, signing MUST fail closed.
    await expect(appendSignedGateAuditLine(tmpDir, record)).rejects.toMatchObject({
      code: 'E_SIGNING_BROKER_REQUIRED',
    });

    const uid = process.getuid?.() ?? 0;
    const server: SigningBrokerServerHandle = await startSigningBrokerServer({
      socketPath: join(tmpDir, 'run', 'ga.sock'),
      removeDirOnClose: true,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid, pidStartTime: '100' }),
      processTreeReader: () => ({ pid: process.pid, ppid: 1, startTime: '100', uid }),
    });
    try {
      const reg = await server.broker!.registerSession(
        {
          sessionId: record.sessionId,
          agentId: 'test',
          role: 'worker',
          rootPid: process.pid,
          rootStartTime: '100',
        },
        { adminToken: server.adminToken },
      );
      const client = new SigningBrokerClient({ socketPath: server.socketPath });
      const sig = await appendSignedGateAuditLine(tmpDir, record, client);
      expect(sig.sig).toMatch(/^[0-9a-f]{128}$/);
      expect(sig.pub).toBe(reg.identity.pubkeyHex);
      expect(sig.sessionId).toBe(record.sessionId);

      const content = await readFile(getGateAuditPath(tmpDir), 'utf-8');
      const parsed = JSON.parse(content.trim());
      expect(parsed._sig).toBeDefined();
      expect(parsed._sig.sig).toBe(sig.sig);
      expect(parsed._sig.pub).toBe(sig.pub);
      expect(parsed._sig.sessionId).toBe(record.sessionId);
    } finally {
      resetResolvedBrokerClients();
      await server.close();
    }
  });

  it('verifyAuditHistory counts signed, attributed, and unsigned entries (T947/T15383)', async () => {
    const uid = process.getuid?.() ?? 0;
    const server: SigningBrokerServerHandle = await startSigningBrokerServer({
      socketPath: join(tmpDir, 'run', 'ga-verify.sock'),
      removeDirOnClose: true,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid, pidStartTime: '200' }),
      processTreeReader: () => ({ pid: process.pid, ppid: 1, startTime: '200', uid }),
    });
    try {
      await server.broker!.registerSession(
        {
          sessionId: 'ses_20261221120002_ga0002',
          agentId: 'test',
          role: 'verifier',
          rootPid: process.pid,
          rootStartTime: '200',
        },
        { adminToken: server.adminToken },
      );
      const client = new SigningBrokerClient({ socketPath: server.socketPath });
      const adminClient = new SigningBrokerClient({
        socketPath: server.socketPath,
        adminToken: server.adminToken,
      });

      // Unsigned legacy entry
      await appendGateAuditLine(tmpDir, {
        timestamp: new Date().toISOString(),
        taskId: 'T100',
        gate: 'implemented',
        action: 'set',
        agent: 'legacy',
        sessionId: null,
        passed: true,
        override: false,
      });
      // Broker-signed entry
      await appendSignedGateAuditLine(
        tmpDir,
        {
          timestamp: new Date().toISOString(),
          taskId: 'T947',
          gate: 'testsPassed',
          action: 'set',
          agent: 'test',
          sessionId: 'ses_20261221120002_ga0002',
          passed: true,
          override: false,
        },
        client,
      );
      const report = await verifyAuditHistory(tmpDir, { registry: adminClient });
      expect(report.total).toBe(2);
      expect(report.signed).toBe(1);
      expect(report.verified).toBe(1);
      expect(report.attributed).toBe(1);
      expect(report.unsigned).toBe(1);
    } finally {
      resetResolvedBrokerClients();
      await server.close();
    }
  });

  it('appends force-bypass records with pid + command', async () => {
    await appendForceBypassLine(tmpDir, {
      timestamp: new Date().toISOString(),
      taskId: 'T001',
      gate: 'implemented',
      action: 'set',
      agent: 'owner',
      sessionId: 'ses_abc',
      passed: true,
      override: true,
      overrideReason: 'emergency deploy',
      pid: 12345,
      command: 'cleo verify T001 --gate implemented',
    });
    const content = await readFile(getForceBypassPath(tmpDir), 'utf-8');
    const record = JSON.parse(content.trim());
    expect(record.override).toBe(true);
    expect(record.overrideReason).toBe('emergency deploy');
    expect(record.pid).toBe(12345);
  });
});
