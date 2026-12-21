/**
 * Security and integration tests for per-agent signing identities, the signing
 * broker (Unix socket + OS keychain backend), and single-session audit
 * attribution (T15383).
 *
 * Covers every acceptance criterion:
 * - AC1: Per-session signing identities bound at spawn; leads, workers, and
 *   verifiers never share a key.
 * - AC2: Private keys live inside the signing broker (memory or OS keychain),
 *   never as agent-readable files; broker signs only for the calling bound
 *   session; a worker cannot obtain a lead signature.
 * - AC4: Audits attribute each signed act to one session; forged cross-agent
 *   signatures are impossible by construction and rejected by verification.
 *
 * @task T15383
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SIGNING_ADMIN_TOKEN_ENV,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_TOKEN_ENV,
} from '@cleocode/contracts/signing-identity.js';
import { identityFromSeed } from 'llmtxt/identity';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendSignedGateAuditLine,
  getGateAuditPath,
  verifyAuditHistory,
} from '../../tasks/gate-audit.js';
import { signAuditLine } from '../cleo-identity.js';
import {
  type KeychainCommandRunner,
  MemorySigningKeyStore,
  OsKeychainKeyStore,
} from '../keychain-store.js';
import {
  provisionSpawnSigningIdentity,
  sanitizeChildSigningEnv,
  signPayloadForBoundSession,
} from '../session-signing.js';
import {
  areDistinctSigningIdentities,
  attributeSignatureWithRegistry,
  createPublicIdentityLookup,
  createSigningBroker,
  SigningBrokerClient,
  SigningBrokerError,
  type SigningBrokerServerHandle,
  startSigningBrokerServer,
} from '../signing-broker.js';

/** Recursively list all relative file paths under `root`. */
function listFilesRecursive(root: string, prefix = ''): string[] {
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

describe('per-agent signing identities and signing broker (T15383)', () => {
  let tmpDir: string;
  let server: SigningBrokerServerHandle | null = null;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'cleo-broker-'));
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('AC1: gives every lead, worker, and verifier its own unique Ed25519 key bound to its session', async () => {
    const socketPath = join(tmpDir, 'run', 'broker.sock');
    server = await startSigningBrokerServer({ socketPath });
    const adminClient = new SigningBrokerClient({ socketPath });

    const lead = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100001_aa0001',
      agentId: 'cleocode-lead',
      role: 'lead',
      projectRoot: tmpDir,
    });
    const workerA = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100002_bb0002',
      agentId: 'agent-t15383',
      role: 'worker',
      parentSessionId: lead.identity.sessionId,
      projectRoot: tmpDir,
    });
    const workerB = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100003_cc0003',
      agentId: 'agent-t15384',
      role: 'worker',
      parentSessionId: lead.identity.sessionId,
      projectRoot: tmpDir,
    });
    const verifier = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100004_dd0004',
      agentId: 'independent-verifier',
      role: 'verifier',
      projectRoot: tmpDir,
    });

    const pubkeys = new Set([
      lead.identity.pubkeyHex,
      workerA.identity.pubkeyHex,
      workerB.identity.pubkeyHex,
      verifier.identity.pubkeyHex,
    ]);
    const tokens = new Set([
      lead.sessionToken,
      workerA.sessionToken,
      workerB.sessionToken,
      verifier.sessionToken,
    ]);

    expect(pubkeys.size).toBe(4);
    expect(tokens.size).toBe(4);
    for (const pk of pubkeys) {
      expect(pk).toMatch(/^[0-9a-f]{64}$/);
    }

    // Re-registering an existing session (e.g. attempting to hijack a lead session) is refused.
    await expect(
      adminClient.registerSession(server.adminToken, {
        sessionId: lead.identity.sessionId,
        agentId: 'hijacker',
        role: 'worker',
      }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_SESSION_EXISTS' });

    // Separation-of-duties check holds cleanly across distinct roles/sessions.
    const workerClient = new SigningBrokerClient({
      socketPath,
      sessionToken: workerA.sessionToken,
    });
    const verifierClient = new SigningBrokerClient({
      socketPath,
      sessionToken: verifier.sessionToken,
    });
    const produced = await workerClient.sign('artifact:sha256:abc');
    const verified = await verifierClient.sign('verdict:pass:abc');
    const selfBless = await workerClient.sign('verdict:pass:abc');

    expect(areDistinctSigningIdentities(produced, verified)).toBe(true);
    expect(areDistinctSigningIdentities(produced, selfBless)).toBe(false);
  });

  it('AC1/AC2: spawn provisioning hands child only its own token and strips admin/parent tokens', async () => {
    const socketPath = join(tmpDir, 'run', 'broker.sock');
    server = await startSigningBrokerServer({ socketPath });

    const parentEnv: Record<string, string> = {
      PATH: '/usr/bin',
      [SIGNING_BROKER_SOCKET_ENV]: socketPath,
      [SIGNING_ADMIN_TOKEN_ENV]: server.adminToken,
      [SIGNING_TOKEN_ENV]: 'parent-session-token-must-not-leak',
    };

    const sanitized = sanitizeChildSigningEnv(parentEnv);
    expect(sanitized[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();
    expect(sanitized[SIGNING_TOKEN_ENV]).toBeUndefined();
    expect(sanitized[SIGNING_BROKER_SOCKET_ENV]).toBe(socketPath);

    const provisioned = await provisionSpawnSigningIdentity({
      sessionId: 'ses_20261221100010_112233',
      agentId: 'agent-t15383',
      role: 'worker',
      parentSessionId: 'ses_20261221100000_000001',
      projectRoot: tmpDir,
      env: parentEnv,
    });
    expect(provisioned).not.toBeNull();
    expect(provisioned!.env[SIGNING_BROKER_SOCKET_ENV]).toBe(socketPath);
    expect(provisioned!.env[SIGNING_TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
    expect(provisioned!.env[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();

    // Child can sign for itself using only its provisioned env.
    const sig = await signPayloadForBoundSession('worker-act', {
      env: { ...sanitized, ...provisioned!.env },
      expectedSessionId: 'ses_20261221100010_112233',
    });
    expect(sig.sessionId).toBe('ses_20261221100010_112233');
    expect(sig.role).toBe('worker');
    expect(sig.pub).toBe(provisioned!.identity.pubkeyHex);
  });

  it('AC2: stores zero private key files on disk and blocks every worker attempt to obtain a lead signature', async () => {
    const socketPath = join(tmpDir, 'run', 'broker.sock');
    server = await startSigningBrokerServer({ socketPath });
    const adminClient = new SigningBrokerClient({ socketPath });

    const lead = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100020_lead01',
      agentId: 'cleocode-lead',
      role: 'lead',
      projectRoot: tmpDir,
    });
    const worker = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100021_work01',
      agentId: 'agent-t15383',
      role: 'worker',
      parentSessionId: lead.identity.sessionId,
      projectRoot: tmpDir,
    });

    // Socket dir is 0700 and socket is 0600 on POSIX; NO private key files exist anywhere in tmpDir.
    if (process.platform !== 'win32') {
      expect(statSync(join(tmpDir, 'run')).mode & 0o777).toBe(0o700);
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    }
    const filesOnDisk = listFilesRecursive(tmpDir);
    expect(filesOnDisk).toEqual(['run/broker.sock']);
    expect(existsSync(join(tmpDir, '.cleo', 'keys', 'cleo-identity.json'))).toBe(false);

    const workerClient = new SigningBrokerClient({
      socketPath,
      sessionToken: worker.sessionToken,
    });

    // 1. Worker asks broker to sign claiming lead's sessionId -> refused.
    await expect(
      workerClient.sign('bless:protected-path', {
        expectedSessionId: lead.identity.sessionId,
      }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_SESSION_MISMATCH' });

    // 2. Worker tries to register a fake lead session using its own token as adminToken -> refused.
    await expect(
      workerClient.registerSession(worker.sessionToken, {
        sessionId: 'ses_20261221100022_fake01',
        agentId: 'fake-lead',
        role: 'lead',
      }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_ADMIN_REQUIRED' });

    // 3. Worker tries to revoke the lead's session -> refused.
    await expect(
      workerClient.revokeSession(worker.sessionToken, lead.identity.sessionId),
    ).rejects.toMatchObject({ code: 'E_SIGNING_ADMIN_REQUIRED' });

    // 4. Worker tries signing with a guessed/mutated token -> refused.
    const tamperedToken = `${worker.sessionToken.slice(0, -1)}${worker.sessionToken.endsWith('0') ? '1' : '0'}`;
    const rogueClient = new SigningBrokerClient({ socketPath, sessionToken: tamperedToken });
    await expect(rogueClient.sign('bless:protected-path')).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });

    // 5. Even when worker signs without expectedSessionId, the signature is bound strictly to worker.
    const workerSig = await workerClient.sign('bless:protected-path');
    expect(workerSig.sessionId).toBe(worker.identity.sessionId);
    expect(workerSig.role).toBe('worker');
    expect(workerSig.pub).toBe(worker.identity.pubkeyHex);
    expect(workerSig.pub).not.toBe(lead.identity.pubkeyHex);

    // 6. Public read endpoints never leak private key or token material.
    const publicList = await workerClient.listIdentities();
    expect(publicList).toHaveLength(2);
    const serialized = JSON.stringify(publicList);
    expect(serialized).not.toContain(lead.sessionToken);
    expect(serialized).not.toContain(worker.sessionToken);
    expect(serialized).not.toContain(server.adminToken);
    expect(serialized).not.toContain('"sk"');

    // 7. After revocation, worker cannot sign anymore, and seed is purged from the store.
    const revoked = await adminClient.revokeSession(server.adminToken, worker.identity.sessionId);
    expect(revoked.revokedAt).not.toBeNull();
    await expect(workerClient.sign('post-revoke')).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });
  });

  it('AC2: supports OS keychain key store backend (macOS security & Linux secret-tool) without key files', async () => {
    for (const targetPlatform of ['darwin', 'linux'] as const) {
      const vault = new Map<string, string>();
      const observedArgvs: Array<readonly string[]> = [];

      const runner: KeychainCommandRunner = async (command, args, stdin) => {
        observedArgvs.push([command, ...args]);
        if (targetPlatform === 'darwin') {
          if (args[0] === '-i' && stdin) {
            const match = /-s "([^"]+)" -a "([^"]+)" -w "([0-9a-f]{64})"/.exec(stdin);
            if (!match) return { exitCode: 1, stdout: '', stderr: 'bad script' };
            vault.set(`${match[1]}::${match[2]}`, match[3]!);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (args[0] === 'find-generic-password') {
            const key = `${args[2]}::${args[4]}`;
            const val = vault.get(key);
            return val
              ? { exitCode: 0, stdout: `${val}\n`, stderr: '' }
              : { exitCode: 44, stdout: '', stderr: 'not found' };
          }
          if (args[0] === 'delete-generic-password') {
            vault.delete(`${args[2]}::${args[4]}`);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
        } else {
          if (args[0] === 'store' && stdin) {
            const service = args[3];
            const account = args[5];
            vault.set(`${service}::${account}`, stdin.trim());
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (args[0] === 'lookup') {
            const key = `${args[2]}::${args[4]}`;
            const val = vault.get(key);
            return val
              ? { exitCode: 0, stdout: `${val}\n`, stderr: '' }
              : { exitCode: 1, stdout: '', stderr: '' };
          }
          if (args[0] === 'clear') {
            vault.delete(`${args[2]}::${args[4]}`);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
      };

      const keyStore = new OsKeychainKeyStore({
        service: 'cleocode.test-broker',
        platform: targetPlatform,
        runner,
      });
      const { broker, adminToken } = createSigningBroker({ keyStore });
      expect(broker.keyStoreKind).toBe('os-keychain');

      const reg = await broker.registerSession(adminToken, {
        sessionId: 'ses_20261221100030_kc0001',
        agentId: 'agent-keychain',
        role: 'lead',
      });
      expect(await keyStore.hasSeed(reg.identity.sessionId)).toBe(true);

      // Secret hex must NEVER appear in command-line argv (only passed over stdin).
      const storedHex = vault.get(`cleocode.test-broker::${reg.identity.sessionId}`);
      expect(storedHex).toMatch(/^[0-9a-f]{64}$/);
      for (const argv of observedArgvs) {
        expect(argv.join(' ')).not.toContain(storedHex!);
      }

      const envSig = await broker.signForToken(reg.sessionToken, 'keychain-signed-act');
      const attributed = await broker.attributeSignedAct('keychain-signed-act', envSig);
      expect(attributed.attributed).toBe(true);
      if (attributed.attributed) {
        expect(attributed.identity.sessionId).toBe(reg.identity.sessionId);
      }

      // Revoking removes the private key from the keychain while keeping public audit verification.
      await broker.revokeSession(adminToken, reg.identity.sessionId);
      expect(await keyStore.hasSeed(reg.identity.sessionId)).toBe(false);
      const historicalCheck = await broker.attributeSignedAct('keychain-signed-act', envSig);
      expect(historicalCheck.attributed).toBe(true);
    }
  });

  it('AC4: attributes every signed gate audit act to one session and rejects forged cross-agent signatures', async () => {
    const socketPath = join(tmpDir, 'run', 'broker.sock');
    const keyStore = new MemorySigningKeyStore();
    server = await startSigningBrokerServer({ socketPath, keyStore });
    const adminClient = new SigningBrokerClient({ socketPath });

    const lead = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100040_lead40',
      agentId: 'cleocode-lead',
      role: 'lead',
      projectRoot: tmpDir,
    });
    const worker = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100041_work41',
      agentId: 'agent-t15383',
      role: 'worker',
      parentSessionId: lead.identity.sessionId,
      projectRoot: tmpDir,
    });
    const verifier = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100042_verf42',
      agentId: 'independent-verifier',
      role: 'verifier',
      projectRoot: tmpDir,
    });

    const leadClient = new SigningBrokerClient({ socketPath, sessionToken: lead.sessionToken });
    const workerClient = new SigningBrokerClient({ socketPath, sessionToken: worker.sessionToken });
    const verifierClient = new SigningBrokerClient({
      socketPath,
      sessionToken: verifier.sessionToken,
    });

    // Worker cannot append a gate audit record claiming lead's sessionId.
    await expect(
      appendSignedGateAuditLine(
        tmpDir,
        {
          timestamp: '2026-12-21T10:00:41.000Z',
          taskId: 'T15383',
          gate: 'qaPassed',
          action: 'set',
          agent: 'cleocode-lead',
          sessionId: lead.identity.sessionId,
          passed: true,
          override: false,
        },
        workerClient,
      ),
    ).rejects.toMatchObject({ code: 'E_SIGNING_SESSION_MISMATCH' });

    // Legitimate per-session signed acts succeed and carry distinct keys & session attribution.
    const workerSig = await appendSignedGateAuditLine(
      tmpDir,
      {
        timestamp: '2026-12-21T10:00:41.000Z',
        taskId: 'T15383',
        gate: 'implemented',
        action: 'set',
        agent: 'agent-t15383',
        sessionId: worker.identity.sessionId,
        passed: true,
        override: false,
      },
      workerClient,
    );
    const verifierSig = await appendSignedGateAuditLine(
      tmpDir,
      {
        timestamp: '2026-12-21T10:00:42.000Z',
        taskId: 'T15383',
        gate: 'testsPassed',
        action: 'set',
        agent: 'independent-verifier',
        sessionId: verifier.identity.sessionId,
        passed: true,
        override: false,
      },
      verifierClient,
    );
    const leadSig = await appendSignedGateAuditLine(
      tmpDir,
      {
        timestamp: '2026-12-21T10:00:43.000Z',
        taskId: 'T15383',
        gate: 'qaPassed',
        action: 'set',
        agent: 'cleocode-lead',
        sessionId: lead.identity.sessionId,
        passed: true,
        override: false,
      },
      leadClient,
    );

    expect(new Set([workerSig.pub, verifierSig.pub, leadSig.pub]).size).toBe(3);

    // Audit verification against live broker attributes all 3 acts cleanly.
    const cleanReport = await verifyAuditHistory(tmpDir, { registry: adminClient });
    expect(cleanReport.total).toBe(3);
    expect(cleanReport.signed).toBe(3);
    expect(cleanReport.verified).toBe(3);
    expect(cleanReport.attributed).toBe(3);
    expect(cleanReport.unattributed).toBe(0);
    expect(cleanReport.attributionFailures).toEqual([]);

    // Offline public snapshot lookup also attributes all 3 acts with zero secrets.
    const snapshot = createPublicIdentityLookup(await adminClient.listIdentities());
    const offlineReport = await verifyAuditHistory(tmpDir, { registry: snapshot });
    expect(offlineReport.attributed).toBe(3);

    // Simulate a rogue worker minting its own Ed25519 key locally and forging a lead audit line.
    const rogueSeed = new Uint8Array(32).fill(0xab);
    const rogueKey = await identityFromSeed(rogueSeed);
    const forgedRecord = {
      action: 'set' as const,
      agent: 'cleocode-lead',
      gate: 'qaPassed',
      override: false,
      passed: true,
      sessionId: lead.identity.sessionId,
      taskId: 'T15383',
      timestamp: '2026-12-21T10:00:44.000Z',
    };
    const forgedRawSig = await signAuditLine(rogueKey, JSON.stringify(forgedRecord));
    await appendFile(
      getGateAuditPath(tmpDir),
      `${JSON.stringify({
        ...forgedRecord,
        _sig: {
          ...forgedRawSig,
          sessionId: lead.identity.sessionId,
          agentId: 'cleocode-lead',
          role: 'lead',
          mode: 'raw',
        },
      })}\n`,
      'utf8',
    );

    // Verification rejects the forged cross-agent signature even though its raw Ed25519 sig is self-valid.
    const afterForgery = await verifyAuditHistory(tmpDir, { registry: adminClient });
    expect(afterForgery.total).toBe(4);
    expect(afterForgery.signed).toBe(4);
    expect(afterForgery.verified).toBe(3);
    expect(afterForgery.attributed).toBe(3);
    expect(afterForgery.unattributed).toBe(1);
    expect(afterForgery.attributionFailures).toHaveLength(1);
    expect(afterForgery.attributionFailures[0]?.reason).toBe('pubkey_session_mismatch');

    // Also test session-bound cross-agent replay refusal directly.
    const boundWorkerSig = await workerClient.sign('approve:goal-1');
    const replayedAsLead = await attributeSignatureWithRegistry(
      'approve:goal-1',
      { ...boundWorkerSig, sessionId: lead.identity.sessionId, role: 'lead' },
      snapshot,
    );
    expect(replayedAsLead.attributed).toBe(false);
    if (!replayedAsLead.attributed) {
      expect(replayedAsLead.reason).toBe('invalid_signature');
    }

    // Revoking a session destroys its private key but preserves auditability of prior acts.
    await adminClient.revokeSession(server.adminToken, worker.identity.sessionId);
    expect(await keyStore.hasSeed(worker.identity.sessionId)).toBe(false);
    const postRevoke = await attributeSignatureWithRegistry(
      'approve:goal-1',
      boundWorkerSig,
      adminClient,
    );
    expect(postRevoke.attributed).toBe(true);
    if (postRevoke.attributed) {
      expect(postRevoke.identity.sessionId).toBe(worker.identity.sessionId);
      expect(postRevoke.identity.revokedAt).not.toBeNull();
    }
  });

  it('rejects empty/short admin tokens on broker construction', () => {
    expect(() => createSigningBroker({ adminToken: 'short' })).toThrow(SigningBrokerError);
  });
});
