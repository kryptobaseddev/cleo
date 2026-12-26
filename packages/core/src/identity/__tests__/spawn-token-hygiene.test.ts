/**
 * Broker lifecycle (detached lead, interactive lead, warm daemon admin
 * retention), defensive env scrubbing, and remaining key-file `0600` +
 * `O_NOFOLLOW` verification tests (T15383).
 *
 * Covers:
 * 1. `spawnCli` (native harness), Claude Code, Codex, and Orca env helpers
 *    never export or inherit any bearer signing token — only
 *    `CLEO_SIGNING_BROKER_SOCKET` (an address) is allowed.
 * 2. Detached lead (`orchestrateLead(..., { mode: 'detached' })`) starts ONE
 *    broker in a private `0o700` dir (`broker.sock` at `0o600`), KEEPS IT ALIVE
 *    after `orchestrateLead` returns, binds the lead's root PID, and cleans up
 *    on close.
 * 3. Interactive lead closes its broker and removes its private `0o700` dir
 *    when the session ends.
 * 4. Warm daemon / in-process broker retains its full admin capability via
 *    `setInProcessSigningBroker` / `getInProcessSigningBroker` without putting
 *    any admin token in env.
 * 5. `.cleo/audit/.audit-secret` (`docs-audit.ts`) and
 *    `<cleoHome>/keys/evidence-cache.key` (`gate-runner.ts`) refuse loose
 *    permissions (`0644`) and symlinks on load.
 *
 * @task T15383
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SIGNING_BROKER_SOCKET_ENV } from '@cleocode/contracts/signing-identity.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orcaLeadEnv } from '../../../../adapters/src/providers/claude-code/lead-mcp.js';
import { runInteractiveLead } from '../../../../adapters/src/providers/claude-code/lead-session.js';
import { spawnCli } from '../../../../adapters/src/providers/shared/cli-spawn.js';
import {
  createSpawnExecGate,
  mergeSanitizedChildEnv,
  stripSigningSecrets,
} from '../../../../adapters/src/providers/shared/signing-env.js';
import { readAuditLog, writeAuditEntry } from '../../docs/docs-audit.js';
import { orchestrateLead } from '../../orchestrate/lead.js';
import { readLeadRecord, reapDeadLeads, writeLeadRecord } from '../../orchestrate/lead-records.js';
import { drainWarnings } from '../../output.js';
import { allocateScratch, releaseScratch } from '../../paths.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { evidenceCacheKeyPath } from '../../tasks/gate-result-cache.js';
import { probeTypedGateCache } from '../../tasks/gate-runner.js';
import { readProcessStartTimeForBroker } from '../peer-credentials.js';
import { registerSpawnSigningRoot, sanitizeChildSigningEnv } from '../session-signing.js';
import {
  getInProcessSigningBroker,
  resetResolvedBrokerClients,
  SigningBrokerClient,
  type SigningBrokerServerHandle,
  setInProcessSigningBroker,
  startSigningBrokerServer,
} from '../signing-broker.js';

describe('detached lead broker lifecycle, env hygiene, and remaining key-file checks (T15383)', () => {
  let tmpDir: string;
  let broker: SigningBrokerServerHandle | null = null;
  let dbEnv: TestDbEnv | null = null;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'cleo-hygiene-'));
    setInProcessSigningBroker(null);
    resetResolvedBrokerClients();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    setInProcessSigningBroker(null);
    resetResolvedBrokerClients();
    if (broker) {
      await broker.close();
      broker = null;
    }
    if (dbEnv) {
      await dbEnv.cleanup();
      dbEnv = null;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('spawnCli and Claude/Codex/Orca env helpers never pass bearer signing tokens (only CLEO_SIGNING_BROKER_SOCKET address)', async () => {
    vi.stubEnv('CLEO_SIGNING_ADMIN_TOKEN', 'legacy-admin-secret');
    vi.stubEnv('CLEO_SIGNING_TOKEN', 'legacy-session-secret');
    vi.stubEnv('CLEO_SIGNING_BOOTSTRAP_TOKEN', 'legacy-bootstrap-secret');
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, '/tmp/broker/broker.sock');

    const childEnvJson = await new Promise<string>((resolve, reject) => {
      const child = spawnCli(
        process.execPath,
        [
          '-e',
          `process.stdout.write(JSON.stringify({
            admin: process.env.CLEO_SIGNING_ADMIN_TOKEN ?? null,
            token: process.env.CLEO_SIGNING_TOKEN ?? null,
            boot: process.env.CLEO_SIGNING_BOOTSTRAP_TOKEN ?? null,
            sock: process.env.CLEO_SIGNING_BROKER_SOCKET ?? null,
          }))`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let out = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      child.once('error', reject);
      child.once('close', () => resolve(out));
    });

    expect(JSON.parse(childEnvJson)).toEqual({
      admin: null,
      token: null,
      boot: null,
      sock: '/tmp/broker/broker.sock',
    });

    const parentEnv: Record<string, string> = {
      HOME: '/tmp/home',
      PATH: '/usr/bin',
      CLEO_SIGNING_ADMIN_TOKEN: 'admin-secret',
      CLEO_SIGNING_TOKEN: 'session-secret',
      CLEO_SIGNING_BOOTSTRAP_TOKEN: 'bootstrap-secret',
      [SIGNING_BROKER_SOCKET_ENV]: '/tmp/broker/broker.sock',
    };

    // Even if overrides attempt to set a bearer token, mergeSanitizedChildEnv drops all 3 legacy keys.
    const merged = mergeSanitizedChildEnv(parentEnv, {
      CLEO_SIGNING_ADMIN_TOKEN: 'injected-admin',
      CLEO_SIGNING_TOKEN: 'injected-token',
      CLEO_SIGNING_BOOTSTRAP_TOKEN: 'injected-bootstrap',
      [SIGNING_BROKER_SOCKET_ENV]: '/tmp/broker/broker.sock',
    });
    expect(merged['CLEO_SIGNING_ADMIN_TOKEN']).toBeUndefined();
    expect(merged['CLEO_SIGNING_TOKEN']).toBeUndefined();
    expect(merged['CLEO_SIGNING_BOOTSTRAP_TOKEN']).toBeUndefined();
    expect(merged[SIGNING_BROKER_SOCKET_ENV]).toBe('/tmp/broker/broker.sock');

    // Orca lead terminal env drops ALL 3 legacy bearer keys and lists them in `unset`.
    const orca = orcaLeadEnv(
      {
        CLEO_SIGNING_ADMIN_TOKEN: 'must-never-export',
        CLEO_SIGNING_TOKEN: 'must-never-export',
        CLEO_SIGNING_BOOTSTRAP_TOKEN: 'must-never-export',
        [SIGNING_BROKER_SOCKET_ENV]: '/tmp/broker/broker.sock',
      },
      parentEnv,
    );
    expect(orca.env['CLEO_SIGNING_ADMIN_TOKEN']).toBeUndefined();
    expect(orca.env['CLEO_SIGNING_TOKEN']).toBeUndefined();
    expect(orca.env['CLEO_SIGNING_BOOTSTRAP_TOKEN']).toBeUndefined();
    expect(orca.env[SIGNING_BROKER_SOCKET_ENV]).toBe('/tmp/broker/broker.sock');
    expect(orca.unset).toContain('CLEO_SIGNING_ADMIN_TOKEN');
    expect(orca.unset).toContain('CLEO_SIGNING_TOKEN');
    expect(orca.unset).toContain('CLEO_SIGNING_BOOTSTRAP_TOKEN');

    expect(sanitizeChildSigningEnv(parentEnv)).toEqual(stripSigningSecrets(parentEnv));
  });

  it('detached lead keeps its signing broker alive after orchestrateLead returns, with 0700 dir + 0600 socket', async () => {
    if (process.platform === 'win32') return;
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    dbEnv = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(tmpDir, 'cleo-home'));
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, '');
    delete process.env[SIGNING_BROKER_SOCKET_ENV];

    const cfgPath = join(dbEnv.cleoDir, 'config.json');
    const existingCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    existingCfg['orchestrate'] = {
      leadWorker: { v1: true },
      leadMailbox: { name: 'testlead', projectId: 'p1', cli: 'claude' },
    };
    writeFileSync(cfgPath, JSON.stringify(existingCfg));
    await seedTasks(dbEnv.accessor, [
      { id: 'T501', title: 'Detached lead broker epic', type: 'epic', status: 'active' },
    ]);
    await dbEnv.accessor.upsertSingleSession({
      id: 'ses_20261221120000_orch02',
      name: 'orchestrator',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    vi.stubEnv('CLEO_SESSION_ID', 'ses_20261221120000_orch02');

    let observedSocketPath: string | null = null;
    let observedAdminToken: string | null = null;

    const refused = { ok: false as const, warning: 'offline-test' };
    const result = await orchestrateLead('T501', {
      mode: 'detached',
      projectRoot: dbEnv.tempDir,
      mbxClient: {
        available: async () => true,
        send: async () => refused,
        inbox: async () => refused,
        status: async () => refused,
        holder: async () => ({ ok: true as const, value: null }),
        claim: async (name) => ({
          ok: true as const,
          value: { name, state: 'bound' as const, unread: 0 },
        }),
        release: async () => ({
          ok: true as const,
          value: { name: null, state: 'unbound' as const, unread: 0 },
        }),
      },
      spawn: async (_taskId, _adapter, _proto, _root, _tier, opts) => {
        if (opts?.signingBroker) {
          observedSocketPath = opts.signingBroker.socketPath;
          observedAdminToken = opts.signingBroker.adminToken;
        }
        await opts?.lead?.onAdmitted?.({ cleoSessionId: 'ses_detached_lead_501' });
        // Report this process PID as the detached lead root so the broker stays alive while we run.
        opts?.lead?.onStarted?.(process.pid);
        return {
          success: true,
          data: {
            status: 'running',
            ownership: { mode: 'pgid', pid: process.pid, pgid: process.pid },
            leadMcp: { servers: ['cleo-lead', 'mbx'], mailbox: 'loaded' },
          },
        };
      },
    });

    expect(result.success).toBe(true);
    expect(observedSocketPath).not.toBeNull();
    expect(observedAdminToken).not.toBeNull();

    // Broker MUST STILL BE ALIVE after orchestrateLead returns in detached mode!
    expect(existsSync(observedSocketPath!)).toBe(true);
    expect(statSync(dirname(observedSocketPath!)).mode & 0o777).toBe(0o700);
    expect(statSync(observedSocketPath!).mode & 0o777).toBe(0o600);

    // Lead record persists brokerSocketPath + brokerPid + brokerStartTime for safe reaping.
    const record = readLeadRecord(dbEnv.tempDir, 'T501');
    expect(record?.brokerSocketPath).toBe(observedSocketPath);
    expect(record?.brokerStartTime).toBeTruthy();

    // The running detached lead can ping and sign AFTER orchestrateLead returned (zero bearer tokens!).
    const leadClient = new SigningBrokerClient({ socketPath: observedSocketPath! });
    expect(await leadClient.ping()).toBe(true);
    const sig = await leadClient.sign('detached-lead-post-return-act');
    expect(sig.sessionId).toBe('ses_detached_lead_501');
    expect(sig.role).toBe('lead');

    // JSON return value never exposes adminToken.
    expect(JSON.stringify(result)).not.toContain(observedAdminToken!);

    // Shutting down the detached broker cleanly removes socket and private 0700 dir.
    const ownerClient = new SigningBrokerClient({
      socketPath: observedSocketPath!,
      adminToken: observedAdminToken!,
    });
    await ownerClient.shutdown();
    // Allow close callback to finish unlinking.
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(observedSocketPath!)).toBe(false);
    expect(existsSync(dirname(observedSocketPath!))).toBe(false);
  });

  it('interactive lead closes its signing broker and removes its private 0700 dir on exit', async () => {
    if (process.platform === 'win32') return;
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    dbEnv = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(tmpDir, 'cleo-home-int'));
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, '');
    delete process.env[SIGNING_BROKER_SOCKET_ENV];

    const cfgPath = join(dbEnv.cleoDir, 'config.json');
    const existingCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    existingCfg['orchestrate'] = {
      leadWorker: { v1: true },
      leadMailbox: { name: 'testlead', projectId: 'p1', cli: 'claude' },
    };
    writeFileSync(cfgPath, JSON.stringify(existingCfg));
    await seedTasks(dbEnv.accessor, [
      { id: 'T500', title: 'Interactive lead broker epic', type: 'epic', status: 'active' },
    ]);
    await dbEnv.accessor.upsertSingleSession({
      id: 'ses_20261221120000_orch01',
      name: 'orchestrator',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    vi.stubEnv('CLEO_SESSION_ID', 'ses_20261221120000_orch01');

    let observedSocketPath: string | null = null;
    let brokerWasLiveDuringSpawn = false;

    const refused = { ok: false as const, warning: 'offline-test' };
    const result = await orchestrateLead('T500', {
      projectRoot: dbEnv.tempDir,
      mbxClient: {
        available: async () => true,
        send: async () => refused,
        inbox: async () => refused,
        status: async () => refused,
        holder: async () => ({ ok: true as const, value: null }),
        claim: async (name) => ({
          ok: true as const,
          value: { name, state: 'bound' as const, unread: 0 },
        }),
        release: async () => ({
          ok: true as const,
          value: { name: null, state: 'unbound' as const, unread: 0 },
        }),
      },
      spawn: async (_taskId, _adapter, _proto, _root, _tier, opts) => {
        if (opts?.signingBroker) {
          observedSocketPath = opts.signingBroker.socketPath;
          const client = new SigningBrokerClient({ socketPath: opts.signingBroker.socketPath });
          brokerWasLiveDuringSpawn = await client.ping();
        }
        return { success: true, data: { status: 'completed' } };
      },
    });

    expect(result.success).toBe(true);
    expect(observedSocketPath).not.toBeNull();
    expect(brokerWasLiveDuringSpawn).toBe(true);
    expect(existsSync(observedSocketPath!)).toBe(false);
    expect(existsSync(dirname(observedSocketPath!))).toBe(false);
  });

  it('warm daemon in-process broker retains admin capability in memory without env tokens', async () => {
    if (process.platform === 'win32') return;
    const socketPath = join(tmpDir, 'warm-broker', 'broker.sock');
    const rootStartTime = await readProcessStartTimeForBroker(process.pid);
    expect(rootStartTime).toBeTruthy();

    broker = await startSigningBrokerServer({ socketPath, removeDirOnClose: true });
    setInProcessSigningBroker(broker);
    expect(getInProcessSigningBroker()?.adminToken).toBe(broker.adminToken);

    // Without ANY env var set, registerSpawnSigningRoot uses the in-process daemon's admin capability.
    delete process.env[SIGNING_BROKER_SOCKET_ENV];
    const registered = await registerSpawnSigningRoot({
      sessionId: 'ses_warm_worker',
      agentId: 'warm-worker',
      role: 'worker',
      rootPid: process.pid,
      rootStartTime: rootStartTime!,
    });
    expect(registered).not.toBeNull();
    expect(registered!.env).toEqual({ [SIGNING_BROKER_SOCKET_ENV]: socketPath });

    // Duplicate registration FAILS CLOSED (never swallowed as null).
    await expect(
      registerSpawnSigningRoot({
        sessionId: 'ses_warm_worker',
        agentId: 'warm-worker',
        role: 'worker',
        rootPid: process.pid,
        rootStartTime: rootStartTime!,
      }),
    ).rejects.toMatchObject({ code: 'E_SIGNING_SESSION_EXISTS' });
  });

  it('pre-exec spawn gate allocates through core scratch API, holds child before exec, kills on failure, and releases scratch dir on child release (T15383)', async () => {
    if (process.platform === 'win32') return;
    const markerFile = join(tmpDir, 'target-executed.txt');
    const scratchRoot = join(tmpDir, 'scratch-root');
    mkdirSync(scratchRoot, { recursive: true });
    const allocated: string[] = [];
    const released: string[] = [];
    const scratch = {
      allocate: (owner: string, purpose: string) => {
        const dir = allocateScratch({ owner, purpose, root: scratchRoot });
        allocated.push(dir);
        return dir;
      },
      release: (dir: string) => {
        released.push(dir);
        releaseScratch(dir);
      },
    };

    // Case 1: registration fails -> kill paused child BEFORE target binary runs; markerFile is never created and scratch dir released.
    const gateFail = createSpawnExecGate(
      process.execPath,
      ['-e', `require('node:fs').writeFileSync(process.argv[1], String(process.pid))`, markerFile],
      scratch,
    );
    expect(existsSync(gateFail.gateDir)).toBe(true);
    const failingChild = spawnCli(gateFail.command, gateFail.args, { stdio: 'ignore' });
    expect(typeof failingChild.pid).toBe('number');
    // Simulate broker registration failure before releasing the gate.
    failingChild.kill('SIGKILL');
    await new Promise<void>((resolve) => failingChild.once('exit', () => resolve()));
    gateFail.cleanup();
    expect(existsSync(markerFile)).toBe(false);
    expect(existsSync(gateFail.gateDir)).toBe(false);

    // Case 2: registration succeeds -> release gate -> target execs in-place with the EXACT SAME PID AND scratch dir is released immediately!
    const gateOk = createSpawnExecGate(
      process.execPath,
      ['-e', `require('node:fs').writeFileSync(process.argv[1], String(process.pid))`, markerFile],
      scratch,
    );
    expect(existsSync(gateOk.gateDir)).toBe(true);
    const okChild = spawnCli(gateOk.command, gateOk.args, { stdio: 'ignore' });
    const spawnedPid = okChild.pid!;
    // While held behind the gate, target has not executed yet.
    expect(existsSync(markerFile)).toBe(false);
    await gateOk.release();
    // Gate scratch directory is released as soon as the child is released!
    expect(existsSync(gateOk.gateDir)).toBe(false);
    await new Promise<void>((resolve) => okChild.once('exit', () => resolve()));
    expect(existsSync(markerFile)).toBe(true);
    expect(readFileSync(markerFile, 'utf8')).toBe(String(spawnedPid));
    expect(allocated).toHaveLength(2);
    expect(released).toEqual(allocated);

    // Case 3 (Round-5): synchronous spawn throw in runInteractiveLead releases scratch dir cleanly (no leak!).
    const savedInTty = process.stdin.isTTY;
    const savedOutTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      await expect(
        runInteractiveLead(process.execPath, ['-e', ''], {
          // Null byte in cwd triggers a synchronous ERR_INVALID_ARG_VALUE throw from child_process.spawn.
          cwd: '/tmp/\0invalid-sync-throw',
          onBeforeExec: async () => undefined,
          scratch,
        }),
      ).rejects.toThrow();
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: savedInTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: savedOutTty, configurable: true });
    }
    expect(allocated).toHaveLength(3);
    expect(released).toEqual(allocated);
    expect(existsSync(allocated[2]!)).toBe(false);
  });

  it('reapDeadLeads verifies brokerStartTime before sending SIGTERM (refuses missing or recycled PIDs)', async () => {
    const fakeProj = join(tmpDir, 'reap-proj');
    mkdirSync(join(fakeProj, '.cleo'), { recursive: true });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const noopMbx = {
      available: async () => true,
      send: async () => ({ ok: false as const, warning: 'noop' }),
      inbox: async () => ({ ok: false as const, warning: 'noop' }),
      status: async () => ({ ok: false as const, warning: 'noop' }),
      holder: async () => ({ ok: true as const, value: null }),
      claim: async (name: string) => ({
        ok: true as const,
        value: { name, state: 'bound' as const, unread: 0 },
      }),
      release: async () => ({
        ok: true as const,
        value: { name: null, state: 'unbound' as const, unread: 0 },
      }),
    };
    const commonBase = {
      processes: [{ role: 'lead' as const, pid: 90001, startedAt: '100' }],
      mode: 'detached' as const,
      cleoSessionId: 'ses_dead_lead',
      providerSessionId: 'prov_dead',
      providerCli: 'claude',
      mailbox: null,
      tempDir: null,
      startedAt: new Date().toISOString(),
    };

    // 1. Missing brokerStartTime -> MUST NOT kill brokerPid!
    writeLeadRecord(fakeProj, {
      ...commonBase,
      epicId: 'T701',
      brokerPid: 91001,
    });
    // 2. Recycled brokerPid (probe returns different startTime) -> MUST NOT kill brokerPid!
    writeLeadRecord(fakeProj, {
      ...commonBase,
      epicId: 'T702',
      brokerPid: 91002,
      brokerStartTime: '1797858505.000100',
    });
    // 3. Matching brokerStartTime -> sends SIGTERM to brokerPid!
    writeLeadRecord(fakeProj, {
      ...commonBase,
      epicId: 'T703',
      brokerPid: 91003,
      brokerStartTime: '1797858505.000200',
    });

    await reapDeadLeads(fakeProj, {
      mbxClient: noopMbx,
      readSession: async (id) =>
        ({ id, status: 'ended' }) as Awaited<
          ReturnType<NonNullable<Parameters<typeof reapDeadLeads>[1]>['readSession']>
        >,
      probe: (pid) => {
        if (pid === 91001) return { alive: true, startedAt: '1797858505.000050' };
        if (pid === 91002) return { alive: true, startedAt: '1797858505.999999' }; // recycled!
        if (pid === 91003) return { alive: true, startedAt: '1797858505.000200' }; // exact match!
        return { alive: false, startedAt: null };
      },
    });

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith(91003, 'SIGTERM');
  });

  it('interactive lead cleans up its signing broker on SIGINT/SIGTERM (T15383)', async () => {
    if (process.platform === 'win32') return;
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    dbEnv = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(tmpDir, 'cleo-home-sig'));
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, '');
    delete process.env[SIGNING_BROKER_SOCKET_ENV];

    const cfgPath = join(dbEnv.cleoDir, 'config.json');
    const existingCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    existingCfg['orchestrate'] = {
      leadWorker: { v1: true },
      leadMailbox: { name: 'testlead-sig', projectId: 'p1', cli: 'claude' },
    };
    writeFileSync(cfgPath, JSON.stringify(existingCfg));
    await seedTasks(dbEnv.accessor, [
      { id: 'T502', title: 'Interactive SIGINT cleanup epic', type: 'epic', status: 'active' },
    ]);
    await dbEnv.accessor.upsertSingleSession({
      id: 'ses_20261221120000_orch03',
      name: 'orchestrator',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    vi.stubEnv('CLEO_SESSION_ID', 'ses_20261221120000_orch03');

    let observedSocketPath: string | null = null;
    let sigintListenerAdded = false;
    let sigtermListenerAdded = false;
    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');
    const refused = { ok: false as const, warning: 'offline-test' };

    const result = await orchestrateLead('T502', {
      projectRoot: dbEnv.tempDir,
      mbxClient: {
        available: async () => true,
        send: async () => refused,
        inbox: async () => refused,
        status: async () => refused,
        holder: async () => ({ ok: true as const, value: null }),
        claim: async (name) => ({
          ok: true as const,
          value: { name, state: 'bound' as const, unread: 0 },
        }),
        release: async () => ({
          ok: true as const,
          value: { name: null, state: 'unbound' as const, unread: 0 },
        }),
      },
      spawn: async (_taskId, _adapter, _proto, _root, _tier, opts) => {
        observedSocketPath = opts?.signingBroker?.socketPath ?? null;
        sigintListenerAdded = process.listenerCount('SIGINT') === beforeSigint + 1;
        sigtermListenerAdded = process.listenerCount('SIGTERM') === beforeSigterm + 1;
        // Invoke the newly installed SIGTERM handler directly and verify broker closes immediately.
        const listeners = process.listeners('SIGTERM');
        const handler = listeners[listeners.length - 1] as (() => void) | undefined;
        handler?.();
        await new Promise((r) => setTimeout(r, 80));
        return { success: true, data: { status: 'completed' } };
      },
    });

    expect(result.success).toBe(true);
    expect(sigintListenerAdded).toBe(true);
    expect(sigtermListenerAdded).toBe(true);
    // Listeners removed cleanly in finally.
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
    expect(observedSocketPath).not.toBeNull();
    expect(existsSync(observedSocketPath!)).toBe(false);
    expect(existsSync(dirname(observedSocketPath!))).toBe(false);
  });

  it('interactive lead starts and cleans up its signing broker when CLEO_HOME exceeds POSIX sun_path limit (T15383)', async () => {
    if (process.platform === 'win32') return;
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    dbEnv = await createTestDb();
    // Construct a CLEO_HOME whose naive `<home>/run/sb-.../s.sock` exceeds the 104/108-byte POSIX AF_UNIX limit.
    const deepHome = join(
      tmpDir,
      'deeply-nested-ci-sandbox-segment-one',
      'deeply-nested-ci-sandbox-segment-two',
      'cleo-home-long',
    );
    mkdirSync(deepHome, { recursive: true, mode: 0o700 });
    vi.stubEnv('CLEO_HOME', deepHome);
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, '');
    delete process.env[SIGNING_BROKER_SOCKET_ENV];

    const cfgPath = join(dbEnv.cleoDir, 'config.json');
    const existingCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    existingCfg['orchestrate'] = {
      leadWorker: { v1: true },
      leadMailbox: { name: 'testlead-deep', projectId: 'p1', cli: 'claude' },
    };
    writeFileSync(cfgPath, JSON.stringify(existingCfg));
    await seedTasks(dbEnv.accessor, [
      { id: 'T503', title: 'Deep CLEO_HOME broker epic', type: 'epic', status: 'active' },
    ]);
    await dbEnv.accessor.upsertSingleSession({
      id: 'ses_20261221120000_orch04',
      name: 'orchestrator',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    vi.stubEnv('CLEO_SESSION_ID', 'ses_20261221120000_orch04');

    let observedSocketPath: string | null = null;
    let pingOk = false;
    const refused = { ok: false as const, warning: 'offline-test' };

    const result = await orchestrateLead('T503', {
      projectRoot: dbEnv.tempDir,
      mbxClient: {
        available: async () => true,
        send: async () => refused,
        inbox: async () => refused,
        status: async () => refused,
        holder: async () => ({ ok: true as const, value: null }),
        claim: async (name) => ({
          ok: true as const,
          value: { name, state: 'bound' as const, unread: 0 },
        }),
        release: async () => ({
          ok: true as const,
          value: { name: null, state: 'unbound' as const, unread: 0 },
        }),
      },
      spawn: async (_taskId, _adapter, _proto, _root, _tier, opts) => {
        if (opts?.signingBroker) {
          observedSocketPath = opts.signingBroker.socketPath;
          const client = new SigningBrokerClient({ socketPath: opts.signingBroker.socketPath });
          pingOk = await client.ping();
        }
        return { success: true, data: { status: 'completed' } };
      },
    });

    expect(result.success).toBe(true);
    expect(observedSocketPath).not.toBeNull();
    expect(Buffer.byteLength(observedSocketPath!, 'utf8')).toBeLessThan(104);
    expect(basename(dirname(observedSocketPath!))).toMatch(/^cleo-sb-/);
    expect(pingOk).toBe(true);
    expect(existsSync(observedSocketPath!)).toBe(false);
    expect(existsSync(dirname(observedSocketPath!))).toBe(false);
  });

  it('surfaces signing broker startup failure loudly and refuses to downgrade lead into unattested mode (T15383)', async () => {
    if (process.platform === 'win32') return;
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    dbEnv = await createTestDb();
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, '');
    delete process.env[SIGNING_BROKER_SOCKET_ENV];

    const cfgPath = join(dbEnv.cleoDir, 'config.json');
    const existingCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    existingCfg['orchestrate'] = {
      leadWorker: { v1: true },
      leadMailbox: { name: 'testlead-fail', projectId: 'p1', cli: 'claude' },
    };
    writeFileSync(cfgPath, JSON.stringify(existingCfg));
    await seedTasks(dbEnv.accessor, [
      { id: 'T504', title: 'Broker failure fail-closed epic', type: 'epic', status: 'active' },
    ]);
    await dbEnv.accessor.upsertSingleSession({
      id: 'ses_20261221120000_orch05',
      name: 'orchestrator',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    vi.stubEnv('CLEO_SESSION_ID', 'ses_20261221120000_orch05');

    // Plant an attacker symlink at the broker socket directory: lead startup MUST fail loudly
    // with E_SIGNING_BROKER_REQUIRED, MUST NOT invoke spawn, and MUST NOT chmod the target!
    const victimDir = join(tmpDir, 'lead-victim-dir');
    mkdirSync(victimDir, { mode: 0o755 });
    chmodSync(victimDir, 0o755);
    const plantedLink = join(tmpDir, 'lead-planted-link');
    symlinkSync(victimDir, plantedLink);

    let spawnCalled = false;
    const refused = { ok: false as const, warning: 'offline-test' };
    const mbxClient = {
      available: async () => true,
      send: async () => refused,
      inbox: async () => refused,
      status: async () => refused,
      holder: async () => ({ ok: true as const, value: null }),
      claim: async (name: string) => ({
        ok: true as const,
        value: { name, state: 'bound' as const, unread: 0 },
      }),
      release: async () => ({
        ok: true as const,
        value: { name: null, state: 'unbound' as const, unread: 0 },
      }),
    };

    const symResult = await orchestrateLead('T504', {
      projectRoot: dbEnv.tempDir,
      brokerSocketPath: join(plantedLink, 's.sock'),
      mbxClient,
      spawn: async () => {
        spawnCalled = true;
        return { success: true, data: { status: 'completed' } };
      },
    });

    expect(symResult.success).toBe(false);
    expect(symResult.error?.code).toBe('E_SIGNING_BROKER_REQUIRED');
    expect(symResult.error?.message).toContain('E_KEY_SYMLINK_REFUSED');
    expect(spawnCalled).toBe(false);
    expect(statSync(victimDir).mode & 0o777).toBe(0o755);

    // Loose 0755 pre-existing dir also fails loudly and never spawns the lead unattested.
    const looseDir = join(tmpDir, 'lead-loose-dir');
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    const looseResult = await orchestrateLead('T504', {
      projectRoot: dbEnv.tempDir,
      brokerSocketPath: join(looseDir, 's.sock'),
      mbxClient,
      spawn: async () => {
        spawnCalled = true;
        return { success: true, data: { status: 'completed' } };
      },
    });
    expect(looseResult.success).toBe(false);
    expect(looseResult.error?.code).toBe('E_SIGNING_BROKER_REQUIRED');
    expect(looseResult.error?.message).toContain('E_KEY_PERMISSIONS_UNSAFE');
    expect(spawnCalled).toBe(false);
    expect(statSync(looseDir).mode & 0o777).toBe(0o755);
  });

  it('AC3: docs-audit .audit-secret and gate-runner evidence-cache.key refuse loose 0644 permissions and symlinks', async () => {
    if (process.platform === 'win32') return;

    // 1. docs-audit.ts `.audit-secret` mode 0644 -> refused.
    const docsProj = join(tmpDir, 'docs-proj');
    const auditDir = join(docsProj, '.cleo', 'audit');
    mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(auditDir, 'docs-audit.jsonl'), '{"op":"add"}\n', { mode: 0o600 });
    const secretPath = join(auditDir, '.audit-secret');
    writeFileSync(secretPath, 'a'.repeat(64), { mode: 0o644 });
    chmodSync(secretPath, 0o644);

    expect(() => readAuditLog(docsProj)).toThrow(/E_KEY_PERMISSIONS_UNSAFE/);
    drainWarnings();
    writeAuditEntry(docsProj, {
      op: 'add',
      slug: 'test-doc',
      actor: 'agent',
      sessionId: 'ses_1',
    });
    expect(
      drainWarnings()?.some(
        (w) =>
          w.code === 'W_DOC_AUDIT_APPEND_FAILED' && w.message.includes('E_KEY_PERMISSIONS_UNSAFE'),
      ),
    ).toBe(true);

    // Symlink `.audit-secret` -> refused.
    const realTarget = join(tmpDir, 'real-audit-secret');
    writeFileSync(realTarget, 'b'.repeat(64), { mode: 0o600 });
    rmSync(secretPath);
    symlinkSync(realTarget, secretPath);
    expect(() => readAuditLog(docsProj)).toThrow(/E_KEY_SYMLINK_REFUSED/);

    // 2. gate-runner.ts `evidence-cache.key` mode 0644 & symlink -> refused (`no readable machine key`).
    const gitProj = join(tmpDir, 'git-proj');
    mkdirSync(gitProj, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: gitProj });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitProj });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitProj });
    writeFileSync(join(gitProj, 'README.md'), 'hi\n');
    execFileSync('git', ['add', 'README.md'], { cwd: gitProj });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: gitProj });

    const fakeHome = join(tmpDir, 'cache-home');
    vi.stubEnv('CLEO_HOME', fakeHome);
    const cacheKeyPath = evidenceCacheKeyPath();
    mkdirSync(join(fakeHome, 'keys'), { recursive: true, mode: 0o700 });
    writeFileSync(cacheKeyPath, 'c'.repeat(64), { mode: 0o644 });
    chmodSync(cacheKeyPath, 0o644);

    const fakeTask = {
      id: 'T1',
      title: 'Cache key test',
      description: 'desc',
      status: 'pending' as const,
      priority: 'medium' as const,
      createdAt: new Date().toISOString(),
    };
    const fakeGate = {
      kind: 'command' as const,
      command: process.execPath,
      args: ['-e', ''],
      expect: 'exit0' as const,
      description: 'noop',
      req: 'R1',
    };
    const fakeExec = {
      identity: { projectRoot: gitProj },
    } as unknown as Parameters<typeof probeTypedGateCache>[2];

    const probe0644 = await probeTypedGateCache(fakeTask, fakeGate, fakeExec);
    expect(probe0644.status).toBe('unavailable');
    if (probe0644.status === 'unavailable') {
      expect(probe0644.reason).toContain('no readable machine key');
    }

    const symlinkTarget = join(tmpDir, 'real-cache-key');
    writeFileSync(symlinkTarget, 'd'.repeat(64), { mode: 0o600 });
    rmSync(cacheKeyPath);
    symlinkSync(symlinkTarget, cacheKeyPath);
    const probeSymlink = await probeTypedGateCache(fakeTask, fakeGate, fakeExec);
    expect(probeSymlink.status).toBe('unavailable');
    if (probeSymlink.status === 'unavailable') {
      expect(probeSymlink.reason).toContain('no readable machine key');
    }

    rmSync(cacheKeyPath);
    writeFileSync(cacheKeyPath, 'e'.repeat(64), { mode: 0o600 });
    chmodSync(cacheKeyPath, 0o600);
    const probe0600 = await probeTypedGateCache(fakeTask, fakeGate, fakeExec);
    if (probe0600.status === 'unavailable') {
      expect(probe0600.reason).not.toContain('no readable machine key');
    } else {
      expect(probe0600.status).toBe('miss');
    }
  });
});
