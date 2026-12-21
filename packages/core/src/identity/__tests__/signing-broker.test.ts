/**
 * Process-tree-bound per-agent signing broker, OS peer credentials,
 * Linux stub `/proc` exact peer resolution, fail-closed agent signing,
 * and single-session audit attribution tests (T15383).
 *
 * Covers every round-2 review requirement:
 * - Two consecutive real OS subprocesses from one worker both sign as that worker
 * - A worker cannot sign as its lead or as a sibling (nearest-ancestor wins)
 * - A racing same-user process with no registered ancestor is refused
 * - A reused PID with a different start time (root OR intermediate parent hop) is refused
 * - Exact Linux peer resolution with stub `/proc` (no path-wide guessing)
 * - Private keys strictly in broker RAM (same-user keychain refused)
 * - Authenticated `listIdentities` / `getIdentity` / `lookupByPubkey`
 * - Non-socket path refusal before broker listen
 * - Fail-closed agent signing in `gate-audit.ts`, `severity-attestation.ts`, and `engine-ops.ts`
 * - Separate owner CLI severity path still works without a broker
 *
 * @task T15383
 */

import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ProcessNodeInfo } from '@cleocode/contracts';
import { SIGNING_BROKER_SOCKET_ENV } from '@cleocode/contracts/signing-identity.js';
import { identityFromSeed } from 'llmtxt/identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  appendSignedGateAuditLine,
  getGateAuditPath,
  verifyAuditHistory,
} from '../../tasks/gate-audit.js';
import { prepareSignedSeverityAttestation } from '../../tasks/severity-attestation.js';
import { validateGateVerify } from '../../validation/engine-ops.js';
import { getCleoIdentity } from '../cleo-identity.js';
import {
  KeychainPersistenceUnsupportedError,
  MemorySigningKeyStore,
  OsKeychainKeyStore,
} from '../keychain-store.js';
import {
  readLinuxProcessNodeFromProc,
  readProcessStartTimeForBroker,
  resolveLinuxPeerCredentialsFromProc,
} from '../peer-credentials.js';
import { signPayloadForBoundSession } from '../session-signing.js';
import {
  areDistinctSigningIdentities,
  attributeSignatureWithRegistry,
  createPublicIdentityLookup,
  createSigningBroker,
  resetResolvedBrokerClients,
  SigningBroker,
  SigningBrokerClient,
  type SigningBrokerServerHandle,
  startSigningBrokerServer,
} from '../signing-broker.js';

const execFileAsync = promisify(execFile);

/** Recursively list relative file paths under `root` for private-key-on-disk assertions. */
function listFilesRecursive(root: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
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
 * Send one raw JSON-RPC line to `socketPath` from a SEPARATE real OS child
 * process (`process.execPath`), so the broker observes a distinct OS child PID
 * whose parent is this worker process.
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

describe('process-tree-bound per-agent signing broker (T15383)', () => {
  let tmpDir: string;
  let server: SigningBrokerServerHandle | null = null;
  let dbEnv: TestDbEnv | null = null;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'cleo-broker-'));
    vi.stubEnv('CLEO_DIR', join(tmpDir, '.cleo'));
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    resetResolvedBrokerClients();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetResolvedBrokerClients();
    if (server) {
      await server.close();
      server = null;
    }
    if (dbEnv) {
      await dbEnv.cleanup();
      dbEnv = null;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('two consecutive real OS subprocesses from one worker both sign as that worker (no env bearer tokens)', async () => {
    if (process.platform === 'win32') return;
    const socketPath = join(tmpDir, 'private-broker', 'broker.sock');
    const rootStartTime = await readProcessStartTimeForBroker(process.pid);
    expect(rootStartTime).toBeTruthy();

    // Real OS peer-credential resolution + real OS process-tree walk!
    server = await startSigningBrokerServer({
      socketPath,
      removeDirOnClose: true,
    });

    // Register THIS process as a worker harness root (no bearer token in env!).
    const adminClient = new SigningBrokerClient({ socketPath, adminToken: server.adminToken });
    const worker = await adminClient.registerSession({
      sessionId: 'ses_20261221120001_wrk001',
      agentId: 'agent-worker-subprocs',
      role: 'worker',
      rootPid: process.pid,
      rootStartTime: rootStartTime!,
      projectRoot: tmpDir,
    });

    // Subprocess 1 (first short-lived `cleo` command spawned by the worker).
    const first = await sendFromChildProcess(socketPath, {
      op: 'sign',
      payload: 'first-cleo-command',
    });
    // Subprocess 2 (second short-lived `cleo` command spawned by the SAME worker).
    const second = await sendFromChildProcess(socketPath, {
      op: 'sign',
      payload: 'second-cleo-command',
    });

    expect(first.childPid).not.toBe(process.pid);
    expect(second.childPid).not.toBe(process.pid);
    expect(second.childPid).not.toBe(first.childPid);

    expect(first.response['ok']).toBe(true);
    expect(second.response['ok']).toBe(true);
    const sig1 = first.response['data'] as { sessionId: string; pub: string; role: string };
    const sig2 = second.response['data'] as { sessionId: string; pub: string; role: string };
    expect(sig1.sessionId).toBe('ses_20261221120001_wrk001');
    expect(sig2.sessionId).toBe('ses_20261221120001_wrk001');
    expect(sig1.pub).toBe(worker.identity.pubkeyHex);
    expect(sig2.pub).toBe(worker.identity.pubkeyHex);
    expect(sig1.role).toBe('worker');
    expect(sig2.role).toBe('worker');

    // Socket directory is 0o700 and socket is 0o600; private dir removed on close.
    expect(statSync(join(tmpDir, 'private-broker')).mode & 0o777).toBe(0o700);
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    await server.close();
    server = null;
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(join(tmpDir, 'private-broker'))).toBe(false);
  });

  it('a worker cannot sign as its lead or as a sibling, and cannot escalate registration/revocation', async () => {
    const uid = process.getuid?.() ?? 0;
    // Simulated process tree:
    //   100 (lead, t=1000)
    //     ├── 150 (lead's cleo subprocess, t=1100)
    //     ├── 200 (worker A root, t=1200) -> 201 (worker A's cleo, t=1300)
    //     ├── 300 (worker B sibling root, t=1250) -> 301 (worker B's cleo, t=1350)
    //     └── 400 (verifier root, t=1400) -> 401 (verifier's cleo, t=1450)
    //   999 (racing same-user process, ppid=1, t=1500)
    const tree = new Map<number, ProcessNodeInfo>([
      [1, { pid: 1, ppid: 0, startTime: '1', uid: 0 }],
      [100, { pid: 100, ppid: 1, startTime: '1000', uid }],
      [150, { pid: 150, ppid: 100, startTime: '1100', uid }],
      [200, { pid: 200, ppid: 100, startTime: '1200', uid }],
      [201, { pid: 201, ppid: 200, startTime: '1300', uid }],
      [300, { pid: 300, ppid: 100, startTime: '1250', uid }],
      [301, { pid: 301, ppid: 300, startTime: '1350', uid }],
      [400, { pid: 400, ppid: 100, startTime: '1400', uid }],
      [401, { pid: 401, ppid: 400, startTime: '1450', uid }],
      [999, { pid: 999, ppid: 1, startTime: '1500', uid }],
    ]);

    const { broker, adminToken } = createSigningBroker({
      expectedUid: uid,
      processTreeReader: (pid) => tree.get(pid) ?? null,
    });

    // Broker owner registers lead root.
    const lead = await broker.registerSession(
      {
        sessionId: 'ses_lead',
        agentId: 'cleocode-lead',
        role: 'lead',
        rootPid: 100,
        rootStartTime: '1000',
      },
      { adminToken, peer: { pid: 100, uid } },
    );

    // Lead subprocess (pid 150) registers workers A, B and verifier WITHOUT any adminToken!
    const workerA = await broker.registerSession(
      {
        sessionId: 'ses_worker_a',
        agentId: 'worker-a',
        role: 'worker',
        rootPid: 200,
        rootStartTime: '1200',
        parentSessionId: lead.identity.sessionId,
      },
      { peer: { pid: 150, uid } },
    );
    const workerB = await broker.registerSession(
      {
        sessionId: 'ses_worker_b',
        agentId: 'worker-b',
        role: 'worker',
        rootPid: 300,
        rootStartTime: '1250',
        parentSessionId: lead.identity.sessionId,
      },
      { peer: { pid: 150, uid } },
    );
    const verifier = await broker.registerSession(
      {
        sessionId: 'ses_verifier',
        agentId: 'verifier-1',
        role: 'verifier',
        rootPid: 400,
        rootStartTime: '1400',
        parentSessionId: lead.identity.sessionId,
      },
      { peer: { pid: 150, uid } },
    );

    // All four keys are distinct.
    const pubs = new Set([
      lead.identity.pubkeyHex,
      workerA.identity.pubkeyHex,
      workerB.identity.pubkeyHex,
      verifier.identity.pubkeyHex,
    ]);
    expect(pubs.size).toBe(4);

    // Worker A's subprocess (pid 201) ALWAYS signs as Worker A (nearest ancestor), never Lead or Worker B.
    const sigA = await broker.signForPeer({ pid: 201, uid }, 'patch-A');
    const sigB = await broker.signForPeer({ pid: 301, uid }, 'patch-B');
    const sigV = await broker.signForPeer({ pid: 401, uid }, 'verdict-A');
    const sigL = await broker.signForPeer({ pid: 150, uid }, 'lead-approval');

    expect(sigA.sessionId).toBe('ses_worker_a');
    expect(sigB.sessionId).toBe('ses_worker_b');
    expect(sigV.sessionId).toBe('ses_verifier');
    expect(sigL.sessionId).toBe('ses_lead');
    expect(areDistinctSigningIdentities(sigA, sigV)).toBe(true);
    expect(areDistinctSigningIdentities(sigA, sigB)).toBe(true);
    expect(areDistinctSigningIdentities(sigA, sigL)).toBe(true);

    // Worker A explicitly asking to sign as lead or sibling is refused.
    await expect(
      broker.signForPeer({ pid: 201, uid }, 'forged-lead', { expectedSessionId: 'ses_lead' }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_SESSION_MISMATCH' });
    await expect(
      broker.signForPeer({ pid: 201, uid }, 'forged-sibling', {
        expectedSessionId: 'ses_worker_b',
      }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_SESSION_MISMATCH' });

    // Worker A cannot register another root or revoke lead/sibling.
    await expect(
      broker.registerSession(
        {
          sessionId: 'ses_rogue',
          agentId: 'rogue',
          role: 'worker',
          rootPid: 999,
          rootStartTime: '1500',
        },
        { peer: { pid: 201, uid } },
      ),
    ).rejects.toMatchObject({ code: 'E_SIGNING_ADMIN_REQUIRED' });
    await expect(
      broker.revokeSession('ses_lead', { peer: { pid: 201, uid } }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_ADMIN_REQUIRED' });

    // Racing same-user process (pid 999, no registered ancestor) is REFUSED on sign, whoami, and listIdentities!
    await expect(broker.signForPeer({ pid: 999, uid }, 'race-attempt')).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });
    await expect(broker.whoamiForPeer({ pid: 999, uid })).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });
    await expect(broker.listIdentitiesForCaller({ peer: { pid: 999, uid } })).rejects.toMatchObject(
      { code: 'E_SIGNING_UNAUTHORIZED' },
    );

    // Foreign OS UID is always refused.
    await expect(broker.signForPeer({ pid: 201, uid: uid + 1 }, 'wrong-uid')).rejects.toMatchObject(
      {
        code: 'E_SIGNING_PEER_MISMATCH',
      },
    );
  });

  it('refuses a reused PID with a different start time (both recycled root PID and recycled intermediate parent)', async () => {
    const uid = process.getuid?.() ?? 0;
    const tree = new Map<number, ProcessNodeInfo>([
      [1, { pid: 1, ppid: 0, startTime: '1', uid: 0 }],
      [500, { pid: 500, ppid: 1, startTime: '2000', uid }],
      [501, { pid: 501, ppid: 500, startTime: '2100', uid }],
    ]);

    const { broker, adminToken } = createSigningBroker({
      expectedUid: uid,
      processTreeReader: (pid) => tree.get(pid) ?? null,
    });

    await broker.registerSession(
      {
        sessionId: 'ses_original_500',
        agentId: 'worker-500',
        role: 'worker',
        rootPid: 500,
        rootStartTime: '2000',
      },
      { adminToken, peer: { pid: 500, uid } },
    );

    // Original worker child signs cleanly.
    const okSig = await broker.signForPeer({ pid: 501, uid }, 'valid-act');
    expect(okSig.sessionId).toBe('ses_original_500');

    // Case 1: PID 500 exits and the OS recycles PID 500 with a NEW start time (9000).
    tree.set(500, { pid: 500, ppid: 1, startTime: '9000', uid });
    tree.set(600, { pid: 600, ppid: 500, startTime: '9100', uid });
    await expect(broker.signForPeer({ pid: 500, uid }, 'recycled-root')).rejects.toMatchObject({
      code: 'E_SIGNING_PEER_MISMATCH',
    });
    await expect(
      broker.signForPeer({ pid: 600, uid }, 'child-of-recycled-root'),
    ).rejects.toMatchObject({
      code: 'E_SIGNING_PEER_MISMATCH',
    });

    // Case 2: Recycled intermediate parent hop (parent pid 700 started AFTER child pid 701 forked).
    tree.set(500, { pid: 500, ppid: 1, startTime: '2000', uid });
    tree.set(700, { pid: 700, ppid: 500, startTime: '5000', uid });
    tree.set(701, { pid: 701, ppid: 700, startTime: '3000', uid }); // child older than parent!
    await expect(
      broker.signForPeer({ pid: 701, uid }, 'recycled-intermediate-ppid'),
    ).rejects.toMatchObject({
      code: 'E_SIGNING_PEER_MISMATCH',
    });

    // Case 3: Peer PID recycled between socket accept (`pidStartTime='2100'`) and tree walk (`startTime='8888'`).
    tree.set(501, { pid: 501, ppid: 500, startTime: '8888', uid });
    await expect(
      broker.signForPeer(
        { pid: 501, uid, pidStartTime: '2100' },
        'recycled-between-accept-and-walk',
      ),
    ).rejects.toMatchObject({
      code: 'E_SIGNING_PEER_MISMATCH',
    });
  });

  it('Linux peer resolution (stub /proc): resolves exact paired peer inode and refuses when ss pairing is unavailable', async () => {
    const procRoot = join(tmpDir, 'fake-proc');
    const socketPath = '/run/user/1000/cleo/signing-broker/broker.sock';

    // Build a realistic stub /proc tree with TWO concurrent same-UID processes
    // (lead pid=1001 holding socket:[20002] and worker pid=1002 holding socket:[30003])
    // both connected to `socketPath`, while server fd 12 holds socket:[10001] paired
    // exclusively with worker's socket:[30003].
    mkdirSync(join(procRoot, 'self', 'fd'), { recursive: true });
    mkdirSync(join(procRoot, 'net'), { recursive: true });
    mkdirSync(join(procRoot, '1001', 'fd'), { recursive: true });
    mkdirSync(join(procRoot, '1002', 'fd'), { recursive: true });

    symlinkSync('socket:[10001]', join(procRoot, 'self', 'fd', '12'));
    symlinkSync('socket:[20002]', join(procRoot, '1001', 'fd', '4'));
    symlinkSync('socket:[30003]', join(procRoot, '1002', 'fd', '5'));

    // /proc/net/unix with server accepted socket (St=03, inode=10001) + another client socket on same path.
    writeFileSync(
      join(procRoot, 'net', 'unix'),
      [
        'Num       RefCount Protocol Flags    Type St Inode Path',
        `ffff888000000001: 00000002 00000000 00010000 0001 01 9999 ${socketPath}`,
        `ffff888000000002: 00000003 00000000 00000000 0001 03 10001 ${socketPath}`,
        `ffff888000000003: 00000003 00000000 00000000 0001 03 20002 ${socketPath}`,
        `ffff888000000004: 00000003 00000000 00000000 0001 03 30003 ${socketPath}`,
      ].join('\n'),
    );

    // /proc/<pid>/status (Uid: real eff saved fs) and /proc/<pid>/stat (comm with parens + spaces, field 4=ppid, field 22=starttime).
    const makeStat = (pid: number, comm: string, ppid: number, startTime: number): string => {
      // Fields 3..21 = state(3), ppid(4), pgrp(5)..nice(19), num_threads(20), itrealvalue(21), starttime(22)
      const fillers = new Array(17).fill('0').join(' ');
      return `${pid} (${comm}) S ${ppid} ${fillers} ${startTime} 12345 100`;
    };
    writeFileSync(join(procRoot, '1001', 'status'), 'Name:\tlead\nUid:\t1000\t1000\t1000\t1000\n');
    writeFileSync(join(procRoot, '1001', 'stat'), makeStat(1001, 'claude (lead)', 1, 55000));
    writeFileSync(
      join(procRoot, '1002', 'status'),
      'Name:\tworker\nUid:\t1000\t1000\t1000\t1000\n',
    );
    writeFileSync(join(procRoot, '1002', 'stat'), makeStat(1002, 'node worker', 1001, 66000));

    // Verify `/proc/<pid>/stat` parser handles parentheses/spaces in `comm` and extracts field 4 + field 22.
    expect(readLinuxProcessNodeFromProc(1001, procRoot)).toEqual({
      pid: 1001,
      ppid: 1,
      startTime: '55000',
      uid: 1000,
    });
    expect(readLinuxProcessNodeFromProc(1002, procRoot)).toEqual({
      pid: 1002,
      ppid: 1001,
      startTime: '66000',
      uid: 1000,
    });

    // Exact bidirectional `ss` pairing: serverInode 10001 <-> peerInode 30003 (worker pid 1002, NOT lead pid 1001!).
    const ssOutput = [
      `u_str ESTAB 0 0 ${socketPath} 10001 * 30003 users:(("node",pid=999,fd=12))`,
      `u_str ESTAB 0 0 * 30003 ${socketPath} 10001 users:(("node",pid=1002,fd=5))`,
      `u_str ESTAB 0 0 * 20002 ${socketPath} 10099 users:(("claude",pid=1001,fd=4))`,
    ].join('\n');

    const resolved = await resolveLinuxPeerCredentialsFromProc(12, socketPath, {
      procRoot,
      execSs: async () => ssOutput,
    });
    expect(resolved).toEqual({ pid: 1002, uid: 1000, pidStartTime: '66000' });

    // Even if `ss` omits `users:(...)`, exact `peerInode` 30003 resolves ONLY pid 1002 via `/proc/<pid>/fd`.
    const ssNoUsers = [
      `u_str ESTAB 0 0 ${socketPath} 10001 * 30003`,
      `u_str ESTAB 0 0 * 30003 ${socketPath} 10001`,
    ].join('\n');
    expect(
      await resolveLinuxPeerCredentialsFromProc(12, socketPath, {
        procRoot,
        execSs: async () => ssNoUsers,
      }),
    ).toEqual({ pid: 1002, uid: 1000, pidStartTime: '66000' });

    // When `ss` is absent / returns null, NEVER guess "first same-UID process with any socket on the path" — refuse!
    expect(
      await resolveLinuxPeerCredentialsFromProc(12, socketPath, {
        procRoot,
        execSs: async () => null,
      }),
    ).toBeNull();

    // When `ss` has a one-sided/spoofed row without a reciprocal match, refuse!
    expect(
      await resolveLinuxPeerCredentialsFromProc(12, socketPath, {
        procRoot,
        execSs: async () => `u_str ESTAB 0 0 ${socketPath} 10001 * 30003`,
      }),
    ).toBeNull();
  });

  it('refuses raw same-user keychain persistence, non-socket paths, and keeps keys strictly in broker RAM', async () => {
    expect(() => new OsKeychainKeyStore({ platform: 'linux' })).toThrow(
      KeychainPersistenceUnsupportedError,
    );
    expect(
      () =>
        new OsKeychainKeyStore({
          platform: 'darwin',
          trustedBrokerBinaryPath: '/usr/local/bin/node',
        }),
    ).toThrow(KeychainPersistenceUnsupportedError);
    expect(() => new OsKeychainKeyStore({ platform: 'darwin' })).toThrow(
      KeychainPersistenceUnsupportedError,
    );

    // Non-socket file refusal before broker bind.
    const regularFile = join(tmpDir, 'do-not-delete.txt');
    writeFileSync(regularFile, 'important-data');
    await expect(startSigningBrokerServer({ socketPath: regularFile })).rejects.toMatchObject({
      code: 'E_SIGNING_BAD_REQUEST',
    });
    expect(existsSync(regularFile)).toBe(true);

    // Memory-only broker writes ZERO key files anywhere under tmpDir.
    const socketPath = join(tmpDir, 'ram-broker', 'broker.sock');
    const uid = process.getuid?.() ?? 0;
    const keyStore = new MemorySigningKeyStore();
    server = await startSigningBrokerServer({
      socketPath,
      keyStore,
      removeDirOnClose: true,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid, pidStartTime: '100' }),
      processTreeReader: () => ({ pid: process.pid, ppid: 1, startTime: '100', uid }),
    });
    const admin = new SigningBrokerClient({ socketPath, adminToken: server.adminToken });
    await admin.registerSession({
      sessionId: 'ses_ram_only',
      agentId: 'worker-ram',
      role: 'worker',
      rootPid: process.pid,
      rootStartTime: '100',
    });
    expect(listFilesRecursive(tmpDir)).toEqual(['do-not-delete.txt', 'ram-broker/broker.sock']);
    expect(existsSync(join(tmpDir, '.cleo', 'keys', 'cleo-identity.json'))).toBe(false);
  });

  it('agent signing fails closed without a broker (gate-audit, severity-attestation, engine-ops), while owner CLI severity keeps working', async () => {
    // 1. Even if .cleo/keys/cleo-identity.json exists on disk, agent signing NEVER falls back to it.
    await getCleoIdentity(tmpDir);
    expect(existsSync(join(tmpDir, '.cleo', 'keys', 'cleo-identity.json'))).toBe(true);
    delete process.env[SIGNING_BROKER_SOCKET_ENV];
    vi.stubEnv('CLEO_HOME', join(tmpDir, 'empty-home'));

    // Owner CLI (NO CLEO_AGENT_ROLE, NO broker) STILL works for severity attestation via owner-key path.
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    const ownerSev = await prepareSignedSeverityAttestation(
      {
        timestamp: '2026-12-21T12:00:00.000Z',
        taskId: 'T15383',
        title: 'Owner CLI severity works without broker',
        severity: 'P1',
      },
      { cwd: tmpDir },
    );
    expect(ownerSev._sig.sig).toMatch(/^[0-9a-f]{128}$/);

    // Agent caller (CLEO_AGENT_ROLE=worker) with NO broker FAILS CLOSED on severity-attestation, gate-audit, signPayload, and engine-ops!
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    await expect(
      prepareSignedSeverityAttestation(
        {
          timestamp: '2026-12-21T12:00:00.000Z',
          taskId: 'T15383',
          title: 'Agent must fail closed',
          severity: 'P1',
        },
        { cwd: tmpDir },
      ),
    ).rejects.toThrow(/E_SIGNING_BROKER_REQUIRED/);

    await expect(
      appendSignedGateAuditLine(tmpDir, {
        timestamp: '2026-12-21T12:00:00.000Z',
        taskId: 'T15383',
        gate: 'implemented',
        action: 'set',
        agent: 'worker',
        sessionId: 'ses_no_broker',
        passed: true,
        override: false,
      }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_BROKER_REQUIRED' });

    await expect(signPayloadForBoundSession('no-broker')).rejects.toMatchObject({
      code: 'E_SIGNING_BROKER_REQUIRED',
    });

    // engine-ops.ts `validateGateVerify` fails closed (NOT warn) for an agent write with no broker, leaving DB untouched.
    dbEnv = await createTestDb();
    vi.stubEnv('CLEO_DIR', dbEnv.cleoDir);
    await seedTasks(dbEnv.accessor, [
      {
        id: 'T901',
        title: 'Fail-closed agent verify test',
        status: 'active',
        priority: 'medium',
      },
    ]);
    const verifyRes = await validateGateVerify(dbEnv.tempDir, {
      taskId: 'T901',
      gate: 'implemented',
      value: false,
      agent: 'worker-t901',
      sessionId: 'ses_worker_t901',
    });
    expect(verifyRes.success).toBe(false);
    expect(verifyRes.error?.code).toBe('E_SIGNING_BROKER_REQUIRED');
  });

  it('attributes multi-agent audit lines to single sessions and detects forged cross-agent signatures', async () => {
    const socketPath = join(tmpDir, 'audit-broker', 'broker.sock');
    const uid = process.getuid?.() ?? 0;
    let activePeerPid = 200;
    const tree = new Map<number, ProcessNodeInfo>([
      [1, { pid: 1, ppid: 0, startTime: '1', uid: 0 }],
      [100, { pid: 100, ppid: 1, startTime: '100', uid }],
      [200, { pid: 200, ppid: 100, startTime: '200', uid }],
      [300, { pid: 300, ppid: 100, startTime: '300', uid }],
    ]);

    server = await startSigningBrokerServer({
      socketPath,
      removeDirOnClose: true,
      peerCredentialsResolver: async () => ({ pid: activePeerPid, uid }),
      processTreeReader: (pid) => tree.get(pid) ?? null,
    });
    const adminClient = new SigningBrokerClient({ socketPath, adminToken: server.adminToken });

    await adminClient.registerSession({
      sessionId: 'ses_lead_audit',
      agentId: 'lead-1',
      role: 'lead',
      rootPid: 100,
      rootStartTime: '100',
    });
    await adminClient.registerSession({
      sessionId: 'ses_worker_audit',
      agentId: 'worker-1',
      role: 'worker',
      rootPid: 200,
      rootStartTime: '200',
    });
    await adminClient.registerSession({
      sessionId: 'ses_verifier_audit',
      agentId: 'verifier-1',
      role: 'verifier',
      rootPid: 300,
      rootStartTime: '300',
    });

    const client = new SigningBrokerClient({ socketPath });

    activePeerPid = 200;
    const workerSig = await appendSignedGateAuditLine(
      tmpDir,
      {
        timestamp: '2026-12-21T12:00:01.000Z',
        taskId: 'T15383',
        gate: 'implemented',
        action: 'set',
        agent: 'worker-1',
        sessionId: 'ses_worker_audit',
        passed: false,
        override: false,
      },
      client,
    );

    activePeerPid = 300;
    const verifierSig = await appendSignedGateAuditLine(
      tmpDir,
      {
        timestamp: '2026-12-21T12:00:02.000Z',
        taskId: 'T15383',
        gate: 'qaPassed',
        action: 'set',
        agent: 'verifier-1',
        sessionId: 'ses_verifier_audit',
        passed: true,
        override: false,
      },
      client,
    );

    expect(workerSig.pub).not.toBe(verifierSig.pub);

    // verifyAuditHistory auto-resolves the live broker from CLEO_SIGNING_BROKER_SOCKET (zero bearer tokens!).
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, socketPath);
    activePeerPid = 100;
    const cleanReport = await verifyAuditHistory(tmpDir);
    expect(cleanReport.total).toBe(2);
    expect(cleanReport.verified).toBe(2);
    expect(cleanReport.attributed).toBe(2);
    expect(cleanReport.unattributed).toBe(0);

    // Append a forged line claiming `ses_lead_audit` signed with a rogue key.
    const rogue = await identityFromSeed(new Uint8Array(32).fill(0x99));
    const auditPath = getGateAuditPath(tmpDir);
    const lines = (await readFile(auditPath, 'utf8')).trim().split('\n');
    const forgedObj = JSON.parse(lines[0]!) as Record<string, unknown>;
    forgedObj['sessionId'] = 'ses_lead_audit';
    forgedObj['_sig'] = {
      sig: '0'.repeat(128),
      pub: rogue.pubkeyHex,
      sessionId: 'ses_lead_audit',
      agentId: 'lead-1',
      role: 'lead',
      mode: 'raw',
      signedAt: '2026-12-21T12:00:03.000Z',
    };
    await appendFile(auditPath, `${JSON.stringify(forgedObj)}\n`, 'utf8');

    const snapshot = createPublicIdentityLookup(await adminClient.listIdentities());
    const afterForge = await verifyAuditHistory(tmpDir, { registry: snapshot });
    expect(afterForge.total).toBe(3);
    expect(afterForge.attributed).toBe(2);
    expect(afterForge.unattributed).toBe(1);
    expect(afterForge.attributionFailures).toHaveLength(1);

    // Direct attribution rejects rogue signature.
    const attr = await attributeSignatureWithRegistry(
      'payload',
      {
        sig: '0'.repeat(128),
        pub: rogue.pubkeyHex,
        sessionId: 'ses_lead_audit',
        agentId: 'lead-1',
        role: 'lead',
        mode: 'session-bound',
        signedAt: '2026-12-21T12:00:03.000Z',
      },
      snapshot,
    );
    expect(attr.attributed).toBe(false);
  });

  it('rejects short admin tokens on broker construction', () => {
    expect(() => new SigningBroker({ adminToken: 'short' })).toThrow(/at least 16/);
  });
});
