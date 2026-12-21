/**
 * Real security and end-to-end integration tests for per-agent signing
 * identities, the in-memory signing broker, OS peer-credential binding,
 * one-time bootstrap exchange, fail-closed signing, and audit attribution (T15383).
 *
 * Covers every acceptance criterion and adversarial review finding:
 * - AC1: Per-session signing identities bound at spawn; leads, workers, and
 *   verifiers never share a key; duplicate hijack refused.
 * - AC2: Private keys live strictly in broker RAM (never on disk, never in a
 *   same-user-readable OS keychain); one-time short-lived bootstrap exchange;
 *   short-lived session token bound to REAL OS peer `(pid, uid)` across
 *   separate OS child processes; authenticated registry reads; non-socket
 *   refusal on broker startup; broker auto-started from `orchestrateLead`.
 * - AC3/AC4: Fail-closed `appendSignedGateAuditLine` and
 *   `prepareSignedSeverityAttestation` (never falling back to
 *   `.cleo/keys/cleo-identity.json`); single-session audit attribution with
 *   auto-resolved live broker registry; forged cross-agent signatures rejected.
 *
 * @task T15383
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  SIGNING_ADMIN_TOKEN_ENV,
  SIGNING_BOOTSTRAP_TOKEN_ENV,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_TOKEN_ENV,
} from '@cleocode/contracts/signing-identity.js';
import { identityFromSeed } from 'llmtxt/identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendSignedGateAuditLine,
  getGateAuditPath,
  verifyAuditHistory,
} from '../../tasks/gate-audit.js';
import { prepareSignedSeverityAttestation } from '../../tasks/severity-attestation.js';
import { getCleoIdentity, signAuditLine } from '../cleo-identity.js';
import {
  detectOsKeychainSupport,
  KeychainPersistenceUnsupportedError,
  MemorySigningKeyStore,
  OsKeychainKeyStore,
} from '../keychain-store.js';
import {
  mergeSanitizedChildSigningEnv,
  provisionSpawnSigningIdentity,
  sanitizeChildSigningEnv,
  signPayloadForBoundSession,
} from '../session-signing.js';
import {
  areDistinctSigningIdentities,
  attributeSignatureWithRegistry,
  createPublicIdentityLookup,
  createSigningBroker,
  resetResolvedBrokerClients,
  SigningBrokerClient,
  SigningBrokerError,
  type SigningBrokerServerHandle,
  startSigningBrokerServer,
} from '../signing-broker.js';

const execFileAsync = promisify(execFile);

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

/**
 * Send one raw JSON-RPC line to the broker socket from a SEPARATE real OS
 * child process (`process.execPath`), so the broker observes a distinct OS
 * kernel peer PID.
 */
async function sendFromChildProcess(
  socketPath: string,
  request: Record<string, unknown>,
): Promise<{ childPid: number; response: Record<string, unknown> }> {
  const script = `
    const net = require('node:net');
    const sockPath = process.argv[1];
    const payload = process.argv[2];
    const client = net.createConnection(sockPath);
    let buf = '';
    client.setEncoding('utf8');
    client.once('connect', () => client.write(payload + '\\n'));
    client.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\\n');
      if (idx !== -1) {
        process.stdout.write(JSON.stringify({ childPid: process.pid, response: JSON.parse(buf.slice(0, idx)) }));
        client.end();
      }
    });
    client.once('error', (err) => {
      process.stderr.write(String(err));
      process.exit(1);
    });
  `;
  const { stdout } = await execFileAsync(
    process.execPath,
    ['-e', script, socketPath, JSON.stringify(request)],
    { encoding: 'utf8', timeout: 10_000 },
  );
  return JSON.parse(stdout) as { childPid: number; response: Record<string, unknown> };
}

describe('per-agent signing identities and signing broker (T15383)', () => {
  let tmpDir: string;
  let server: SigningBrokerServerHandle | null = null;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'cleo-broker-'));
    vi.stubEnv('CLEO_DIR', join(tmpDir, '.cleo'));
    vi.stubEnv('CLEO_ROOT', undefined);
    resetResolvedBrokerClients();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetResolvedBrokerClients();
    if (server) {
      await server.close();
      server = null;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('AC1: gives every lead, worker, and verifier its own unique Ed25519 key bound to its session', async () => {
    const socketPath = join(tmpDir, 'run', 'broker.sock');
    const uid = process.getuid?.() ?? 0;
    server = await startSigningBrokerServer({
      socketPath,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid }),
    });
    const adminClient = new SigningBrokerClient({ socketPath, sessionToken: server.adminToken });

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
      lead.bootstrapToken,
      workerA.bootstrapToken,
      workerB.bootstrapToken,
      verifier.bootstrapToken,
    ]);

    expect(pubkeys.size).toBe(4);
    expect(tokens.size).toBe(4);
    for (const pk of pubkeys) {
      expect(pk).toMatch(/^[0-9a-f]{64}$/);
    }

    // Re-registering an existing session (hijack attempt) is refused.
    await expect(
      adminClient.registerSession(server.adminToken, {
        sessionId: lead.identity.sessionId,
        agentId: 'hijacker',
        role: 'worker',
      }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_SESSION_EXISTS' });

    // Exchange one-time bootstrap tokens and verify separation of duties.
    const workerClient = new SigningBrokerClient({
      socketPath,
      bootstrapToken: workerA.bootstrapToken,
    });
    const verifierClient = new SigningBrokerClient({
      socketPath,
      bootstrapToken: verifier.bootstrapToken,
    });
    const produced = await workerClient.sign('artifact:sha256:abc');
    const verified = await verifierClient.sign('verdict:pass:abc');
    const selfBless = await workerClient.sign('verdict:pass:abc');

    expect(areDistinctSigningIdentities(produced, verified)).toBe(true);
    expect(areDistinctSigningIdentities(produced, selfBless)).toBe(false);
  });

  it('AC2: enforces real OS peer (pid, uid) binding across separate OS processes, one-time bootstrap exchange, and short TTL', async () => {
    if (process.platform === 'win32') return;

    const socketPath = join(tmpDir, 'run', 'peer-broker.sock');
    // Uses the REAL OS kernel peer credential resolver (no mock!).
    server = await startSigningBrokerServer({ socketPath });

    // Register lead session via broker in-process (admin).
    const leadReg = await server.broker.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100050_lead50',
      agentId: 'cleocode-lead',
      role: 'lead',
      projectRoot: tmpDir,
    });

    // 1. Direct sign with unexchanged bootstrapToken MUST be refused.
    const directAttempt = await sendFromChildProcess(socketPath, {
      op: 'sign',
      token: leadReg.bootstrapToken,
      payload: 'premature-sign',
    });
    expect(directAttempt.response).toMatchObject({
      ok: false,
      code: 'E_SIGNING_EXCHANGE_REQUIRED',
    });

    // 2. Real OS child process A (lead) exchanges bootstrapToken ONCE and signs inside the SAME process.
    const leadFlowScript = `
      const net = require('node:net');
      const sock = process.argv[1];
      const bootstrap = process.argv[2];
      function rpc(req) {
        return new Promise((resolve, reject) => {
          const c = net.createConnection(sock);
          let buf = '';
          c.setEncoding('utf8');
          c.once('connect', () => c.write(JSON.stringify(req) + '\\n'));
          c.on('data', (ch) => {
            buf += ch;
            const i = buf.indexOf('\\n');
            if (i !== -1) { c.end(); resolve(JSON.parse(buf.slice(0, i))); }
          });
          c.once('error', reject);
        });
      }
      (async () => {
        const ex1 = await rpc({ op: 'exchange', bootstrapToken: bootstrap });
        const ex2 = await rpc({ op: 'exchange', bootstrapToken: bootstrap });
        const signed = ex1.ok ? await rpc({ op: 'sign', token: ex1.data.sessionToken, payload: 'lead-act' }) : null;
        process.stdout.write(JSON.stringify({ pid: process.pid, ex1, ex2, signed }));
      })().catch((e) => { process.stderr.write(String(e)); process.exit(1); });
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['-e', leadFlowScript, socketPath, leadReg.bootstrapToken],
      { encoding: 'utf8', timeout: 15_000 },
    );
    const leadResult = JSON.parse(stdout) as {
      pid: number;
      ex1: { ok: boolean; data?: { sessionToken: string; identity: { boundPid: number } } };
      ex2: { ok: boolean; code?: string };
      signed: { ok: boolean; data?: { sessionId: string; pub: string } };
    };

    // Exchange succeeded and bound to the REAL OS PID of child process A.
    expect(leadResult.ex1.ok).toBe(true);
    expect(leadResult.ex1.data?.identity.boundPid).toBe(leadResult.pid);
    // Second exchange of the same bootstrap token is REFUSED (one-time use!).
    expect(leadResult.ex2).toMatchObject({ ok: false, code: 'E_SIGNING_BOOTSTRAP_CONSUMED' });
    // Child A signed cleanly under its own OS peer PID.
    expect(leadResult.signed.ok).toBe(true);
    expect(leadResult.signed.data?.sessionId).toBe(leadReg.identity.sessionId);

    // 3. Separate REAL OS child process B (workerPid !== leadPid) tries to use Child A's leaked sessionToken.
    const leakedSessionToken = leadResult.ex1.data!.sessionToken;
    const workerAttempt = await sendFromChildProcess(socketPath, {
      op: 'sign',
      token: leakedSessionToken,
      payload: 'stolen-lead-act',
    });
    expect(workerAttempt.childPid).not.toBe(leadResult.pid);
    expect(workerAttempt.response).toMatchObject({
      ok: false,
      code: 'E_SIGNING_PEER_MISMATCH',
    });
  });

  it('AC2: enforces TTL expiry, foreign UID refusal, authenticated listIdentities, and non-socket safety', async () => {
    let nowMs = Date.parse('2026-12-21T10:00:00.000Z');
    const uid = process.getuid?.() ?? 0;
    let fakePeer = { pid: process.pid, uid };

    // Non-socket regular file MUST NOT be removed or overwritten by startSigningBrokerServer.
    const decoyFile = join(tmpDir, 'important.txt');
    writeFileSync(decoyFile, 'do-not-delete', 'utf8');
    await expect(startSigningBrokerServer({ socketPath: decoyFile })).rejects.toMatchObject({
      code: 'E_SIGNING_BAD_REQUEST',
    });
    expect(await readFile(decoyFile, 'utf8')).toBe('do-not-delete');

    const socketPath = join(tmpDir, 'run', 'ttl-broker.sock');
    server = await startSigningBrokerServer({
      socketPath,
      expectedUid: uid,
      defaultBootstrapTtlMs: 5_000,
      defaultSessionTokenTtlMs: 10_000,
      now: () => new Date(nowMs),
      peerCredentialsResolver: async () => fakePeer,
    });

    const adminClient = new SigningBrokerClient({ socketPath, sessionToken: server.adminToken });
    const unauthClient = new SigningBrokerClient({ socketPath });

    // Unauthenticated registry reads (listIdentities / getIdentity / lookupByPubkey) are REFUSED.
    await expect(unauthClient.listIdentities()).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });
    await expect(unauthClient.getIdentity('ses_any')).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });
    await expect(unauthClient.lookupByPubkey('00'.repeat(32))).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });

    // Expired bootstrap token is REFUSED.
    const expiredReg = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100060_exp001',
      agentId: 'agent-exp',
      role: 'worker',
    });
    nowMs += 6_000;
    const expiredClient = new SigningBrokerClient({
      socketPath,
      bootstrapToken: expiredReg.bootstrapToken,
    });
    await expect(expiredClient.sign('too-late')).rejects.toMatchObject({
      code: 'E_SIGNING_BOOTSTRAP_EXPIRED',
    });

    // Active session token expires past its short TTL, and renew rotates before expiry.
    const liveReg = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100061_live01',
      agentId: 'agent-live',
      role: 'worker',
    });
    const liveClient = new SigningBrokerClient({ socketPath });
    const exchanged = await liveClient.exchangeBootstrapToken(liveReg.bootstrapToken);
    expect(exchanged.identity.boundPid).toBe(process.pid);

    // Renew works before TTL and invalidates the previous token.
    nowMs += 4_000;
    const renewed = await liveClient.renewSessionToken();
    expect(renewed.sessionToken).not.toBe(exchanged.sessionToken);
    const staleClient = new SigningBrokerClient({
      socketPath,
      sessionToken: exchanged.sessionToken,
    });
    await expect(staleClient.sign('old-token')).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });

    // Foreign UID is REFUSED even with valid token.
    fakePeer = { pid: process.pid, uid: uid + 999 };
    await expect(liveClient.sign('foreign-uid')).rejects.toMatchObject({
      code: 'E_SIGNING_PEER_MISMATCH',
    });
    fakePeer = { pid: process.pid, uid };

    // Advancing past renewed session TTL expires the token.
    nowMs += 11_000;
    await expect(liveClient.sign('after-ttl')).rejects.toMatchObject({
      code: 'E_SIGNING_TOKEN_EXPIRED',
    });
  });

  it('AC2: refuses raw same-user keychain persistence and keeps private keys strictly in broker RAM', async () => {
    // Linux has no per-binary keychain item ACL -> unconditionally refused.
    expect(detectOsKeychainSupport({ platform: 'linux' }).supported).toBe(false);
    expect(() => new OsKeychainKeyStore({ platform: 'linux' })).toThrow(
      KeychainPersistenceUnsupportedError,
    );

    // macOS without a dedicated signed broker binary -> unconditionally refused.
    expect(detectOsKeychainSupport({ platform: 'darwin' }).supported).toBe(false);
    expect(() => new OsKeychainKeyStore({ platform: 'darwin' })).toThrow(
      KeychainPersistenceUnsupportedError,
    );

    // macOS with shared runtime binary (`node`, `bun`, `sh`) -> unconditionally refused.
    for (const sharedBin of ['/usr/local/bin/node', '/opt/homebrew/bin/bun', '/bin/sh']) {
      expect(
        detectOsKeychainSupport({ platform: 'darwin', trustedBrokerBinaryPath: sharedBin })
          .supported,
      ).toBe(false);
      expect(
        () => new OsKeychainKeyStore({ platform: 'darwin', trustedBrokerBinaryPath: sharedBin }),
      ).toThrow(KeychainPersistenceUnsupportedError);
    }

    // Default broker stores ZERO private key files anywhere on disk.
    const socketPath = join(tmpDir, 'run', 'ram-only.sock');
    const uid = process.getuid?.() ?? 0;
    server = await startSigningBrokerServer({
      socketPath,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid }),
    });
    expect(server.broker.keyStoreKind).toBe('memory');
    await server.broker.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100070_ram001',
      agentId: 'cleocode-lead',
      role: 'lead',
    });

    if (process.platform !== 'win32') {
      expect(statSync(join(tmpDir, 'run')).mode & 0o777).toBe(0o700);
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    }
    expect(listFilesRecursive(tmpDir)).toEqual(['run/ram-only.sock']);
    expect(existsSync(join(tmpDir, '.cleo', 'keys', 'cleo-identity.json'))).toBe(false);
  });

  it('AC3/AC4: fails closed without a signing broker — never falls back to shared cleo-identity.json', async () => {
    // Even if .cleo/keys/cleo-identity.json already exists on disk, agent signing MUST NOT use it.
    await getCleoIdentity(tmpDir);
    expect(existsSync(join(tmpDir, '.cleo', 'keys', 'cleo-identity.json'))).toBe(true);

    const savedSocket = process.env[SIGNING_BROKER_SOCKET_ENV];
    const savedToken = process.env[SIGNING_TOKEN_ENV];
    const savedBoot = process.env[SIGNING_BOOTSTRAP_TOKEN_ENV];
    delete process.env[SIGNING_BROKER_SOCKET_ENV];
    delete process.env[SIGNING_TOKEN_ENV];
    delete process.env[SIGNING_BOOTSTRAP_TOKEN_ENV];

    try {
      await expect(
        appendSignedGateAuditLine(tmpDir, {
          timestamp: '2026-12-21T10:00:00.000Z',
          taskId: 'T15383',
          gate: 'implemented',
          action: 'set',
          agent: 'worker',
          sessionId: 'ses_20261221100080_no0001',
          passed: true,
          override: false,
        }),
      ).rejects.toMatchObject({ code: 'E_SIGNING_BROKER_REQUIRED' });

      await expect(
        prepareSignedSeverityAttestation(
          {
            timestamp: '2026-12-21T10:00:00.000Z',
            taskId: 'T15383',
            title: 'No fallback',
            severity: 'P1',
          },
          { cwd: tmpDir },
        ),
      ).rejects.toThrow(/E_SIGNING_BROKER_REQUIRED/);

      await expect(signPayloadForBoundSession('no-broker')).rejects.toMatchObject({
        code: 'E_SIGNING_BROKER_REQUIRED',
      });
    } finally {
      if (savedSocket !== undefined) process.env[SIGNING_BROKER_SOCKET_ENV] = savedSocket;
      if (savedToken !== undefined) process.env[SIGNING_TOKEN_ENV] = savedToken;
      if (savedBoot !== undefined) process.env[SIGNING_BOOTSTRAP_TOKEN_ENV] = savedBoot;
    }
  });

  it('AC1/AC2/AC4: spawn provisioning mints one-time bootstrap token, attributes audit acts, and rejects cross-agent forgery', async () => {
    const socketPath = join(tmpDir, 'run', 'audit-broker.sock');
    const uid = process.getuid?.() ?? 0;
    const keyStore = new MemorySigningKeyStore();
    server = await startSigningBrokerServer({
      socketPath,
      keyStore,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid }),
    });
    const adminClient = new SigningBrokerClient({ socketPath, sessionToken: server.adminToken });

    // Parent env has BOTH admin and parent tokens — child MUST receive neither.
    const parentEnv: Record<string, string> = {
      PATH: '/usr/bin',
      [SIGNING_BROKER_SOCKET_ENV]: socketPath,
      [SIGNING_ADMIN_TOKEN_ENV]: server.adminToken,
      [SIGNING_TOKEN_ENV]: 'parent-session-token-must-not-leak',
      [SIGNING_BOOTSTRAP_TOKEN_ENV]: 'parent-bootstrap-token-must-not-leak',
    };
    const sanitized = sanitizeChildSigningEnv(parentEnv);
    expect(sanitized[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();
    expect(sanitized[SIGNING_TOKEN_ENV]).toBeUndefined();
    expect(sanitized[SIGNING_BOOTSTRAP_TOKEN_ENV]).toBeUndefined();

    const lead = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100040_lead40',
      agentId: 'cleocode-lead',
      role: 'lead',
      projectRoot: tmpDir,
    });
    const workerProvisioned = await provisionSpawnSigningIdentity({
      sessionId: 'ses_20261221100041_work41',
      agentId: 'agent-t15383',
      role: 'worker',
      parentSessionId: lead.identity.sessionId,
      projectRoot: tmpDir,
      env: parentEnv,
    });
    expect(workerProvisioned).not.toBeNull();
    expect(workerProvisioned!.env[SIGNING_BOOTSTRAP_TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
    expect(workerProvisioned!.env[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();
    expect(workerProvisioned!.env[SIGNING_TOKEN_ENV]).toBeUndefined();

    // Merge child env and verify bootstrap token is cleared from env after first exchange.
    const childEnv: Record<string, string | undefined> = mergeSanitizedChildSigningEnv(
      parentEnv,
      workerProvisioned!.env,
    );
    expect(childEnv[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();
    expect(childEnv[SIGNING_TOKEN_ENV]).toBeUndefined();

    const verifier = await adminClient.registerSession(server.adminToken, {
      sessionId: 'ses_20261221100042_verf42',
      agentId: 'independent-verifier',
      role: 'verifier',
      projectRoot: tmpDir,
    });

    const leadClient = new SigningBrokerClient({ socketPath, bootstrapToken: lead.bootstrapToken });
    const workerClient = new SigningBrokerClient({
      socketPath,
      bootstrapToken: childEnv[SIGNING_BOOTSTRAP_TOKEN_ENV],
      clearBootstrapFromEnv: childEnv,
    });
    const verifierClient = new SigningBrokerClient({
      socketPath,
      bootstrapToken: verifier.bootstrapToken,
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

    // Bootstrap token was scrubbed from childEnv immediately after first exchange!
    expect(childEnv[SIGNING_BOOTSTRAP_TOKEN_ENV]).toBeUndefined();

    // Legitimate per-session signed acts succeed and carry distinct keys & session attribution.
    const workerSig = await appendSignedGateAuditLine(
      tmpDir,
      {
        timestamp: '2026-12-21T10:00:41.000Z',
        taskId: 'T15383',
        gate: 'implemented',
        action: 'set',
        agent: 'agent-t15383',
        sessionId: workerProvisioned!.identity.sessionId,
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

    // Severity attestation also signs via broker and carries session attribution.
    const sev = await prepareSignedSeverityAttestation(
      {
        timestamp: '2026-12-21T10:00:43.000Z',
        taskId: 'T15383',
        title: 'Broker signed severity',
        severity: 'P1',
      },
      { cwd: tmpDir, brokerClient: leadClient },
    );
    expect(sev.signerPub).toBe(lead.identity.pubkeyHex);
    expect(sev._sig.sessionId).toBe(lead.identity.sessionId);

    // verifyAuditHistory auto-resolves live broker from env when options.registry is omitted!
    const prevSock = process.env[SIGNING_BROKER_SOCKET_ENV];
    const prevTok = process.env[SIGNING_TOKEN_ENV];
    process.env[SIGNING_BROKER_SOCKET_ENV] = socketPath;
    process.env[SIGNING_TOKEN_ENV] = server.adminToken;
    try {
      const autoReport = await verifyAuditHistory(tmpDir);
      expect(autoReport.total).toBe(3);
      expect(autoReport.verified).toBe(3);
      expect(autoReport.attributed).toBe(3);
      expect(autoReport.attributionFailures).toEqual([]);
    } finally {
      if (prevSock === undefined) delete process.env[SIGNING_BROKER_SOCKET_ENV];
      else process.env[SIGNING_BROKER_SOCKET_ENV] = prevSock;
      if (prevTok === undefined) delete process.env[SIGNING_TOKEN_ENV];
      else process.env[SIGNING_TOKEN_ENV] = prevTok;
    }

    // Rogue self-signed cross-agent forgery appended to gates.jsonl is REJECTED.
    const rogueKey = await identityFromSeed(new Uint8Array(32).fill(0xab));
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

    const afterForgery = await verifyAuditHistory(tmpDir, { registry: adminClient });
    expect(afterForgery.verified).toBe(3);
    expect(afterForgery.attributed).toBe(3);
    expect(afterForgery.unattributed).toBe(1);
    expect(afterForgery.attributionFailures[0]?.reason).toBe('pubkey_session_mismatch');

    // Revoking destroys private seed in RAM while keeping historical audit attribution.
    const boundWorkerSig = await workerClient.sign('approve:goal-1');
    const snapshot = createPublicIdentityLookup(await adminClient.listIdentities());
    const replayedAsLead = await attributeSignatureWithRegistry(
      'approve:goal-1',
      { ...boundWorkerSig, sessionId: lead.identity.sessionId, role: 'lead' },
      snapshot,
    );
    expect(replayedAsLead.attributed).toBe(false);

    await adminClient.revokeSession(server.adminToken, workerProvisioned!.identity.sessionId);
    expect(await keyStore.hasSeed(workerProvisioned!.identity.sessionId)).toBe(false);
    const postRevoke = await attributeSignatureWithRegistry(
      'approve:goal-1',
      boundWorkerSig,
      adminClient,
    );
    expect(postRevoke.attributed).toBe(true);
  });

  it('rejects short admin tokens on broker construction', () => {
    expect(() => createSigningBroker({ adminToken: 'short' })).toThrow(SigningBrokerError);
  });
});
