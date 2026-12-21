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
  chmodSync,
  existsSync,
  lstatSync,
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
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { ProcessNodeInfo } from '@cleocode/contracts';
import { SIGNING_BROKER_SOCKET_ENV } from '@cleocode/contracts/signing-identity.js';
import { identityFromSeed } from 'llmtxt/identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  delete process.env['CLEO_AGENT_ROLE'];
});

import { enrollOwner } from '../../security/override-cap-setting.js';
import { withOwnerCaller } from '../../security/owner-caller-context.js';
import { createOwnerAuthVerifier } from '../../security/owner-override-auth.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { tasksAuditLog } from '../../store/schema/cleo-project/audit.js';
import { getDb } from '../../store/sqlite.js';
import { addTask } from '../../tasks/add.js';
import {
  appendSignedGateAuditLine,
  getGateAuditPath,
  verifyAuditHistory,
} from '../../tasks/gate-audit.js';
import { prepareSignedSeverityAttestation } from '../../tasks/severity-attestation.js';
import { updateTask } from '../../tasks/update.js';
import { validateGateVerify } from '../../validation/engine-ops.js';
import { getCleoIdentity } from '../cleo-identity.js';
import {
  KeychainPersistenceUnsupportedError,
  MemorySigningKeyStore,
  OsKeychainKeyStore,
} from '../keychain-store.js';
import {
  formatMicrosecondStartTime,
  isParentNewerThanChild,
  readLinuxProcessNodeFromProc,
  readProcessStartTimeForBroker,
  resolveLinuxPeerCredentialsFromProc,
} from '../peer-credentials.js';
import { signPayloadForBoundSession } from '../session-signing.js';
import {
  allocatePrivateBrokerSocketDir,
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

  it('nearest registered ancestor wins: lead CLI subprocesses sign as lead, worker subprocesses sign as worker (never lead even after revoke), and Orca-style unregistered roots are refused until registered', async () => {
    const uid = process.getuid?.() ?? 0;
    // Simulated process tree:
    //   100 (lead A harness root, t=1000)
    //     ├── 150 (lead A's cleo verify / add --severity / spawn-execute subprocess, t=1100)
    //     ├── 200 (worker A root, t=1200) -> 201 (worker A's cleo subprocess, t=1300)
    //     ├── 300 (worker B sibling root, t=1250) -> 301 (worker B's cleo subprocess, t=1350)
    //     └── 400 (verifier root, t=1400) -> 401 (verifier's cleo subprocess, t=1450)
    //   110 (lead B harness root, t=1050)
    //     └── 500 (lead B's worker root, t=1420)
    //   800 (Orca app process — NOT a child of lead, t=500)
    //     └── 850 (Orca-launched worker terminal root, t=1600) -> 851 (Orca worker's cleo subprocess, t=1650)
    //   999 (racing same-user process, ppid=1, t=1500)
    const tree = new Map<number, ProcessNodeInfo>([
      [1, { pid: 1, ppid: 0, startTime: '1', uid: 0 }],
      [100, { pid: 100, ppid: 1, startTime: '1000', uid }],
      [110, { pid: 110, ppid: 1, startTime: '1050', uid }],
      [150, { pid: 150, ppid: 100, startTime: '1100', uid }],
      [200, { pid: 200, ppid: 100, startTime: '1200', uid }],
      [201, { pid: 201, ppid: 200, startTime: '1300', uid }],
      [300, { pid: 300, ppid: 100, startTime: '1250', uid }],
      [301, { pid: 301, ppid: 300, startTime: '1350', uid }],
      [400, { pid: 400, ppid: 100, startTime: '1400', uid }],
      [401, { pid: 401, ppid: 400, startTime: '1450', uid }],
      [500, { pid: 500, ppid: 110, startTime: '1420', uid }],
      [800, { pid: 800, ppid: 1, startTime: '500', uid }],
      [850, { pid: 850, ppid: 800, startTime: '1600', uid }],
      [851, { pid: 851, ppid: 850, startTime: '1650', uid }],
      [999, { pid: 999, ppid: 1, startTime: '1500', uid }],
    ]);

    const { broker, adminToken } = createSigningBroker({
      expectedUid: uid,
      processTreeReader: (pid) => tree.get(pid) ?? null,
    });

    // Broker owner registers lead A and lead B roots.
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
    const leadB = await broker.registerSession(
      {
        sessionId: 'ses_lead_b',
        agentId: 'cleocode-lead-b',
        role: 'lead',
        rootPid: 110,
        rootStartTime: '1050',
      },
      { adminToken, peer: { pid: 110, uid } },
    );

    // Lead A's `cleo` subprocess (pid 150, child of lead root 100) signs as Lead A AND registers child workers!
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
    // Lead B registers its own worker.
    await broker.registerSession(
      {
        sessionId: 'ses_worker_lead_b',
        agentId: 'worker-lead-b',
        role: 'worker',
        rootPid: 500,
        rootStartTime: '1420',
        parentSessionId: leadB.identity.sessionId,
      },
      { peer: { pid: 110, uid } },
    );

    // All four keys are distinct.
    const pubs = new Set([
      lead.identity.pubkeyHex,
      workerA.identity.pubkeyHex,
      workerB.identity.pubkeyHex,
      verifier.identity.pubkeyHex,
    ]);
    expect(pubs.size).toBe(4);

    // Lead's cleo subprocess (pid 150) signs as Lead; Worker A/B/Verifier subprocesses ALWAYS hit their own nearer root.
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

    // Lead A CANNOT revoke Lead B or Lead B's child (scoped strictly to Lead A's own children!).
    await expect(
      broker.revokeSession('ses_lead_b', { peer: { pid: 150, uid } }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_ADMIN_REQUIRED' });
    await expect(
      broker.revokeSession('ses_worker_lead_b', { peer: { pid: 150, uid } }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_ADMIN_REQUIRED' });
    // Lead A CAN revoke its own child worker B.
    const revokedB = await broker.revokeSession('ses_worker_b', { peer: { pid: 150, uid } });
    expect(revokedB.sessionId).toBe('ses_worker_b');
    expect(revokedB.revokedAt).toBeTruthy();
    // After revoke, Worker B's root remains tombstoned: its child (pid 301) gets E_SIGNING_SESSION_REVOKED and NEVER falls back to Lead A!
    await expect(broker.signForPeer({ pid: 301, uid }, 'after-revoke')).rejects.toMatchObject({
      code: 'E_SIGNING_SESSION_REVOKED',
    });

    // Finding 2 (Orca-style worker): process 850 descends from Orca app (800), NOT lead (100).
    // Before post-launch registration, both 850 and its child 851 are REFUSED (`E_SIGNING_UNAUTHORIZED`) and never fall back to lead.
    await expect(broker.signForPeer({ pid: 850, uid }, 'orca-pre-reg')).rejects.toMatchObject({
      code: 'E_SIGNING_UNAUTHORIZED',
    });
    await expect(broker.signForPeer({ pid: 851, uid }, 'orca-child-pre-reg')).rejects.toMatchObject(
      {
        code: 'E_SIGNING_UNAUTHORIZED',
      },
    );
    // Lead registers the Orca worker post-launch; now 850 and 851 sign strictly as that Orca worker (distinct from lead).
    const orcaWorker = await broker.registerSession(
      {
        sessionId: 'ses_orca_w',
        agentId: 'worker-orca',
        role: 'worker',
        rootPid: 850,
        rootStartTime: '1600',
        parentSessionId: lead.identity.sessionId,
      },
      { peer: { pid: 150, uid } },
    );
    const orcaSig = await broker.signForPeer({ pid: 851, uid }, 'orca-post-reg');
    expect(orcaSig.sessionId).toBe('ses_orca_w');
    expect(orcaSig.pub).toBe(orcaWorker.identity.pubkeyHex);
    expect(orcaSig.pub).not.toBe(lead.identity.pubkeyHex);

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

  it('end-to-end: lead cleo verify + add --severity + spawn-execute subprocesses sign as lead while worker subprocesses sign as worker (T15383)', async () => {
    const socketPath = join(tmpDir, 'e2e-lead-worker', 'broker.sock');
    const uid = process.getuid?.() ?? 0;
    let activePeerPid = 150;
    const tree = new Map<number, ProcessNodeInfo>([
      [1, { pid: 1, ppid: 0, startTime: '1', uid: 0 }],
      [100, { pid: 100, ppid: 1, startTime: '100', uid }], // lead root
      [150, { pid: 150, ppid: 100, startTime: '110', uid }], // lead's cleo verify / add --severity / spawn-execute
      [200, { pid: 200, ppid: 100, startTime: '200', uid }], // worker root
      [201, { pid: 201, ppid: 200, startTime: '210', uid }], // worker's cleo verify / add --severity
    ]);

    server = await startSigningBrokerServer({
      socketPath,
      removeDirOnClose: true,
      peerCredentialsResolver: async () => ({ pid: activePeerPid, uid }),
      processTreeReader: (pid) => tree.get(pid) ?? null,
    });
    const admin = new SigningBrokerClient({ socketPath, adminToken: server.adminToken });
    const leadReg = await admin.registerSession({
      sessionId: 'ses_e2e_lead',
      agentId: 'lead-e2e',
      role: 'lead',
      rootPid: 100,
      rootStartTime: '100',
    });

    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, socketPath);
    // 1. Lead's `cleo orchestrate spawn-execute` subprocess (pid 150) registers worker root (pid 200) without adminToken!
    activePeerPid = 150;
    const leadClient = new SigningBrokerClient({ socketPath });
    const workerReg = await leadClient.registerSession({
      sessionId: 'ses_e2e_worker',
      agentId: 'worker-e2e',
      role: 'worker',
      rootPid: 200,
      rootStartTime: '200',
      parentSessionId: leadReg.identity.sessionId,
    });
    expect(workerReg.identity.pubkeyHex).not.toBe(leadReg.identity.pubkeyHex);

    // 2. Lead's `cleo verify` + `cleo add --severity` subprocesses (pid 150) sign as LEAD!
    dbEnv = await createTestDb();
    vi.stubEnv('CLEO_DIR', dbEnv.cleoDir);
    await seedTasks(dbEnv.accessor, [
      { id: 'T800', title: 'Lead & worker verify target', status: 'active', priority: 'medium' },
    ]);
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    const leadVerify = await validateGateVerify(dbEnv.tempDir, {
      taskId: 'T800',
      gate: 'qaPassed',
      value: false,
      agent: 'lead-e2e',
      sessionId: 'ses_e2e_lead',
    });
    expect(leadVerify.success).toBe(true);
    expect(leadVerify.data?.attestation).toBe('broker-attested');
    const leadSev = await prepareSignedSeverityAttestation(
      {
        timestamp: '2026-12-21T12:00:00.000Z',
        taskId: 'T800',
        title: 'Lead severity',
        severity: 'P1',
      },
      { cwd: dbEnv.tempDir },
    );
    expect(leadSev._sig.sessionId).toBe('ses_e2e_lead');
    expect(leadSev._sig.pub).toBe(leadReg.identity.pubkeyHex);

    // 3. Worker's `cleo verify` + `cleo add --severity` subprocesses (pid 201) sign as WORKER, NEVER as lead!
    activePeerPid = 201;
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    const workerVerify = await validateGateVerify(dbEnv.tempDir, {
      taskId: 'T800',
      gate: 'implemented',
      value: false,
      agent: 'worker-e2e',
      sessionId: 'ses_e2e_worker',
    });
    expect(workerVerify.success).toBe(true);
    expect(workerVerify.data?.attestation).toBe('broker-attested');
    const workerSev = await prepareSignedSeverityAttestation(
      {
        timestamp: '2026-12-21T12:00:01.000Z',
        taskId: 'T800',
        title: 'Worker severity',
        severity: 'P2',
      },
      { cwd: dbEnv.tempDir },
    );
    expect(workerSev._sig.sessionId).toBe('ses_e2e_worker');
    expect(workerSev._sig.pub).toBe(workerReg.identity.pubkeyHex);
    expect(workerSev._sig.pub).not.toBe(leadReg.identity.pubkeyHex);

    // Both audit lines attribute to their exact distinct sessions and verification.attestation shows broker-attested.
    activePeerPid = 150;
    const report = await verifyAuditHistory(dbEnv.tempDir);
    expect(report.total).toBe(2);
    expect(report.attributed).toBe(2);
    expect(report.unattested).toBe(0);
    const savedTask = await dbEnv.accessor.loadSingleTask('T800');
    expect(savedTask?.verification?.attestation).toEqual({
      qaPassed: 'broker-attested',
      implemented: 'broker-attested',
    });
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

    // Socket paths containing spaces must parse cleanly (never split(/\s+/)).
    const spacedSocket = '/tmp/Application Support/cleo broker/broker.sock';
    writeFileSync(
      join(procRoot, 'net', 'unix'),
      [
        'Num       RefCount Protocol Flags    Type St Inode Path',
        `ffff888000000002: 00000003 00000000 00000000 0001 03 10001 ${spacedSocket}`,
      ].join('\n'),
    );
    const spacedSs = [
      `u_str ESTAB 0 0 ${spacedSocket} 10001 * 30003 users:(("node",pid=999,fd=12))`,
      `u_str ESTAB 0 0 * 30003 ${spacedSocket} 10001 users:(("node",pid=1002,fd=5))`,
    ].join('\n');
    expect(
      await resolveLinuxPeerCredentialsFromProc(12, spacedSocket, {
        procRoot,
        execSs: async () => spacedSs,
      }),
    ).toEqual({ pid: 1002, uid: 1000, pidStartTime: '66000' });
  });

  it('enforces exact zero-tolerance microsecond/monotonic start times (rejects 1s ps lstart strings)', async () => {
    // 1 microsecond newer parent is strictly newer (zero +1s tolerance!).
    expect(
      isParentNewerThanChild(
        formatMicrosecondStartTime(1797858505, 2),
        formatMicrosecondStartTime(1797858505, 1),
      ),
    ).toBe(true);
    expect(
      isParentNewerThanChild(
        formatMicrosecondStartTime(1797858505, 1),
        formatMicrosecondStartTime(1797858505, 1),
      ),
    ).toBe(false);
    // Low-resolution 1s `ps lstart` wall-clock strings always fail closed (refused).
    expect(isParentNewerThanChild('Mon Dec 21 12:00:00 2026', 'Mon Dec 21 12:00:00 2026')).toBe(
      true,
    );
    // Mixed Linux ticks vs macOS microseconds fail closed.
    expect(isParentNewerThanChild('1000', '1797858505.000001')).toBe(true);

    // Live platform check: macOS reads real kernel PROC_PIDTBSDINFO microseconds (`<sec>.<6 digits>`).
    if (process.platform === 'darwin') {
      const liveStart = await readProcessStartTimeForBroker(process.pid);
      expect(liveStart).toMatch(/^\d+\.\d{6}$/);
    } else if (process.platform === 'linux') {
      const liveStart = await readProcessStartTimeForBroker(process.pid);
      expect(liveStart).toMatch(/^\d+$/);
    }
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

  it('env-unset bypass is closed: missing agent env is unattested (never owner), severity removes shared-key fallback, and T15381 owner-approval path still works', async () => {
    // 1. Even if .cleo/keys/cleo-identity.json exists on disk, NEITHER an agent NOR an env-stripped caller falls back to it.
    await getCleoIdentity(tmpDir);
    expect(existsSync(join(tmpDir, '.cleo', 'keys', 'cleo-identity.json'))).toBe(true);
    delete process.env[SIGNING_BROKER_SOCKET_ENV];
    delete process.env['CLEO_AGENT_ROLE'];
    vi.stubEnv('CLEO_HOME', join(tmpDir, 'empty-home'));

    // Env-stripped worker (`env -u CLEO_AGENT_ROLE -u CLEO_SIGNING_BROKER_SOCKET`) is REFUSED on severity attestation!
    await expect(
      prepareSignedSeverityAttestation(
        {
          timestamp: '2026-12-21T12:00:00.000Z',
          taskId: 'T15383',
          title: 'Env-stripped caller must NOT fall back to cleo-identity.json',
          severity: 'P1',
        },
        { cwd: tmpDir },
      ),
    ).rejects.toThrow(/E_SIGNING_BROKER_REQUIRED/);

    // Genuine T15381 owner-approval / enrolled owner-key path STILL works without a broker!
    const savedStdinTty = process.stdin.isTTY;
    const savedStderrTty = process.stderr.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
    try {
      let ownerSeq = 0;
      const makeOwnerCaller = () => {
        const id = `ses_owner_t15383_${++ownerSeq}`;
        return {
          password: 'owner-secret-pw',
          session: { id, name: id, token: createOwnerAuthVerifier('owner-secret-pw') },
        };
      };
      const enrolled = await enrollOwner(tmpDir, makeOwnerCaller());
      expect(enrolled.ok).toBe(true);

      const ownerSev = await prepareSignedSeverityAttestation(
        {
          timestamp: '2026-12-21T12:00:00.000Z',
          taskId: 'T15383',
          title: 'Verified T15381 owner severity works without broker',
          severity: 'P1',
        },
        {
          cwd: tmpDir,
          ownerCaller: makeOwnerCaller(),
        },
      );
      expect(ownerSev._sig.sig).toMatch(/^[0-9a-f]{128}$/);
      expect(ownerSev._sig.role).toBe('owner');

      // Finding 4 + Round-5: owner can run `addTask --severity` AND `updateTask --severity`
      // via out-of-band `withOwnerCaller` EVEN WHEN a live signing broker socket exists on disk,
      // and ZERO password or owner-auth token bytes ever appear in `tasks_audit_log` (on success OR failure)!
      dbEnv = await createTestDb();
      vi.stubEnv('CLEO_DIR', dbEnv.cleoDir);
      const enrolledDb = await enrollOwner(dbEnv.tempDir, makeOwnerCaller());
      expect(enrolledDb.ok).toBe(true);

      const liveBrokerSock = join(tmpDir, 'live-owner-test-broker', 'broker.sock');
      const liveUid = process.getuid?.() ?? 0;
      const liveBroker = await startSigningBrokerServer({
        socketPath: liveBrokerSock,
        removeDirOnClose: true,
        peerCredentialsResolver: async () => ({ pid: 99999, uid: liveUid, pidStartTime: '1' }),
        processTreeReader: () => ({ pid: 99999, ppid: 1, startTime: '1', uid: liveUid }),
      });
      try {
        vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, liveBrokerSock);

        const addCaller = makeOwnerCaller();
        const ownerAdd = await withOwnerCaller(addCaller, () =>
          addTask(
            {
              title: 'Owner severity add with live broker present',
              description: 'Signed with out-of-band T15381 ownerCaller',
              type: 'saga',
              severity: 'P1',
            },
            dbEnv!.tempDir,
            dbEnv!.accessor,
          ),
        );
        expect(ownerAdd.task.severity).toBe('P1');

        const updCaller = makeOwnerCaller();
        const ownerUpd = await withOwnerCaller(updCaller, () =>
          updateTask(
            {
              taskId: ownerAdd.task.id,
              severity: 'P2',
            },
            dbEnv!.tempDir,
            dbEnv!.accessor,
          ),
        );
        expect(ownerUpd.task.severity).toBe('P2');

        // Failed owner attempt (wrong password) fails cleanly and writes zero password/token bytes.
        const badCaller = {
          password: 'wrong-owner-password-secret',
          session: updCaller.session,
        };
        await expect(
          withOwnerCaller(badCaller, () =>
            updateTask(
              { taskId: ownerAdd.task.id, severity: 'P3' },
              dbEnv!.tempDir,
              dbEnv!.accessor,
            ),
          ),
        ).rejects.toThrow(/E_OVERRIDE_TOKEN_INVALID/);

        // Inspect EVERY row of synced `tasks_audit_log`: zero plaintext passwords or tokens!
        const db = await getDb(dbEnv!.tempDir);
        const auditRows = await db.select().from(tasksAuditLog).all();
        const dump = JSON.stringify(auditRows);
        expect(dump).not.toContain('owner-secret-pw');
        expect(dump).not.toContain('wrong-owner-password-secret');
        expect(dump).not.toContain(addCaller.session.token);
        expect(dump).not.toContain(updCaller.session.token);

        // Owner TTY call WITHOUT `ownerCaller` and WITHOUT explicit `CLEO_SIGNING_BROKER_SOCKET`
        // does NOT default-dial an unrelated broker socket (fails with E_SIGNING_BROKER_REQUIRED).
        delete process.env[SIGNING_BROKER_SOCKET_ENV];
        await expect(
          updateTask({ taskId: ownerAdd.task.id, severity: 'P3' }, dbEnv!.tempDir, dbEnv!.accessor),
        ).rejects.toThrow(/E_SIGNING_BROKER_REQUIRED/);
      } finally {
        delete process.env[SIGNING_BROKER_SOCKET_ENV];
        await liveBroker.close();
      }
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: savedStdinTty, configurable: true });
      Object.defineProperty(process.stderr, 'isTTY', { value: savedStderrTty, configurable: true });
    }

    // Env-stripped caller on `validateGateVerify` is labelled `unattested` in BOTH audit AND `cleo show --full` verification
    // (never owner, never signed with shared key) and REFUSED when attestation is required!
    await seedTasks(dbEnv!.accessor, [
      {
        id: 'T901',
        title: 'Env-unset gate verify test',
        status: 'active',
        priority: 'medium',
      },
    ]);
    const refusedStrict = await validateGateVerify(dbEnv!.tempDir, {
      taskId: 'T901',
      gate: 'implemented',
      value: false,
      agent: 'env-stripped-worker',
      sessionId: 'ses_env_stripped',
      requireAttestation: true,
    });
    expect(refusedStrict.success).toBe(false);
    expect(refusedStrict.error?.code).toBe('E_SIGNING_BROKER_REQUIRED');

    const unattestedRes = await validateGateVerify(dbEnv!.tempDir, {
      taskId: 'T901',
      gate: 'implemented',
      value: false,
      agent: 'env-stripped-worker',
      sessionId: 'ses_env_stripped',
    });
    expect(unattestedRes.success).toBe(true);
    expect(unattestedRes.data?.attestation).toBe('unattested');
    // Finding 3: visible `unattested` flag persisted directly in task.verification (surfaced by `cleo show --full`).
    const persistedT901 = await dbEnv!.accessor.loadSingleTask('T901');
    expect(persistedT901?.verification?.attestation).toEqual({ implemented: 'unattested' });
    const auditRaw = await readFile(getGateAuditPath(dbEnv!.tempDir), 'utf8');
    const parsedAudit = JSON.parse(auditRaw.trim()) as Record<string, unknown>;
    expect(parsedAudit['attestation']).toBe('unattested');
    expect(parsedAudit['_sig']).toBeUndefined();
    const auditReport = await verifyAuditHistory(dbEnv!.tempDir);
    expect(auditReport.unattested).toBe(1);
    expect(auditReport.verified).toBe(0);
    expect(auditReport.attributed).toBe(0);
    await expect(
      verifyAuditHistory(dbEnv!.tempDir, { requireAttestation: true }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_BROKER_REQUIRED' });

    // Agent caller (`CLEO_AGENT_ROLE=worker`) with NO broker FAILS CLOSED on severity-attestation, gate-audit, signPayload, and engine-ops!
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

  it('refuses symlink, wrong-mode, and wrong-owner socket directories before binding without mutating targets (T15383)', async () => {
    if (process.platform === 'win32') return;

    // 1. Symlink planted at the socket directory -> refused AND target mode untouched (never chmod through symlink!).
    const victimDir = join(tmpDir, 'victim-target');
    mkdirSync(victimDir, { mode: 0o755 });
    chmodSync(victimDir, 0o755);
    const symlinkDir = join(tmpDir, 'planted-symlink-dir');
    symlinkSync(victimDir, symlinkDir);

    await expect(
      startSigningBrokerServer({ socketPath: join(symlinkDir, 's.sock') }),
    ).rejects.toMatchObject({ code: 'E_KEY_SYMLINK_REFUSED' });
    expect(statSync(victimDir).mode & 0o777).toBe(0o755);
    expect(existsSync(join(victimDir, 's.sock'))).toBe(false);

    // 2. Pre-existing directory with wrong mode (0755) -> refused AND mode NOT silently repaired.
    const looseDir = join(tmpDir, 'loose-dir');
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    await expect(
      startSigningBrokerServer({ socketPath: join(looseDir, 's.sock') }),
    ).rejects.toMatchObject({ code: 'E_KEY_PERMISSIONS_UNSAFE' });
    expect(statSync(looseDir).mode & 0o777).toBe(0o755);
    expect(existsSync(join(looseDir, 's.sock'))).toBe(false);

    // 3. Directory owned by another OS user (simulated via lstatFn since tests run unprivileged) -> refused.
    const foreignDir = join(tmpDir, 'foreign-dir');
    mkdirSync(foreignDir, { mode: 0o700 });
    chmodSync(foreignDir, 0o700);
    const currentUid = process.getuid?.() ?? 0;
    const simulatedForeignLstat = ((p: Parameters<typeof lstatSync>[0]) => {
      const real = lstatSync(p);
      if (String(p) === foreignDir) {
        return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
          uid: currentUid + 1,
        });
      }
      return real;
    }) as typeof lstatSync;

    await expect(
      startSigningBrokerServer({
        socketPath: join(foreignDir, 's.sock'),
        lstatFn: simulatedForeignLstat,
      }),
    ).rejects.toMatchObject({ code: 'E_KEY_PERMISSIONS_UNSAFE' });
    expect(existsSync(join(foreignDir, 's.sock'))).toBe(false);
  });

  it('allocatePrivateBrokerSocketDir prefers XDG_RUNTIME_DIR -> per-user tmpdir -> scratch -> /tmp with unpredictable 0700 dirs (T15383)', () => {
    if (process.platform === 'win32') return;

    const xdgDir = join(tmpDir, 'xdg');
    const userTmp = join(tmpDir, 'utmp');
    const scratchDir = join(tmpDir, 'scr');
    const sharedDir = join(tmpDir, 'sh');
    mkdirSync(xdgDir, { mode: 0o700 });
    mkdirSync(userTmp, { mode: 0o700 });
    mkdirSync(scratchDir, { mode: 0o700 });
    mkdirSync(sharedDir, { mode: 0o700 });

    // 1. $XDG_RUNTIME_DIR preferred when set and short enough; unpredictable names on repeated calls.
    const a = allocatePrivateBrokerSocketDir({
      env: { XDG_RUNTIME_DIR: xdgDir },
      tmpdirPath: userTmp,
      scratchRoot: scratchDir,
      sharedTmpDir: sharedDir,
      maxSocketPathBytes: 120,
    });
    const b = allocatePrivateBrokerSocketDir({
      env: { XDG_RUNTIME_DIR: xdgDir },
      tmpdirPath: userTmp,
      scratchRoot: scratchDir,
      sharedTmpDir: sharedDir,
      maxSocketPathBytes: 120,
    });
    expect(dirname(a.dir)).toBe(xdgDir);
    expect(dirname(b.dir)).toBe(xdgDir);
    expect(a.dir).not.toBe(b.dir);
    expect(basename(a.dir)).toMatch(/^cleo-sb-/);
    expect(statSync(a.dir).mode & 0o777).toBe(0o700);
    rmSync(a.dir, { recursive: true, force: true });
    rmSync(b.dir, { recursive: true, force: true });

    // 2. When $XDG_RUNTIME_DIR is unset (or too long), per-user tmpdir is chosen next.
    const tooLongXdg = join(tmpDir, 'x'.repeat(90));
    const fromUserTmp = allocatePrivateBrokerSocketDir({
      env: { XDG_RUNTIME_DIR: tooLongXdg },
      tmpdirPath: userTmp,
      scratchRoot: scratchDir,
      sharedTmpDir: sharedDir,
      maxSocketPathBytes: 100,
    });
    expect(dirname(fromUserTmp.dir)).toBe(userTmp);
    expect(statSync(fromUserTmp.dir).mode & 0o777).toBe(0o700);
    rmSync(fromUserTmp.dir, { recursive: true, force: true });

    // 3. When $XDG_RUNTIME_DIR, tmpdir, and scratch all exceed sun_path, sharedTmpDir is last resort.
    const fromShared = allocatePrivateBrokerSocketDir({
      env: { XDG_RUNTIME_DIR: tooLongXdg },
      tmpdirPath: join(tmpDir, 'u'.repeat(90)),
      scratchRoot: join(tmpDir, 's'.repeat(90)),
      sharedTmpDir: sharedDir,
      maxSocketPathBytes: 100,
    });
    expect(dirname(fromShared.dir)).toBe(sharedDir);
    expect(statSync(fromShared.dir).mode & 0o777).toBe(0o700);
    rmSync(fromShared.dir, { recursive: true, force: true });
  });
});
