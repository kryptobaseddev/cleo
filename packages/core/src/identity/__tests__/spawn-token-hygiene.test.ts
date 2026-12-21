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
import { dirname, join } from 'node:path';
import { SIGNING_BROKER_SOCKET_ENV } from '@cleocode/contracts/signing-identity.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orcaLeadEnv } from '../../../../adapters/src/providers/claude-code/lead-mcp.js';
import { spawnCli } from '../../../../adapters/src/providers/shared/cli-spawn.js';
import {
  mergeSanitizedChildEnv,
  stripSigningSecrets,
} from '../../../../adapters/src/providers/shared/signing-env.js';
import { readAuditLog, writeAuditEntry } from '../../docs/docs-audit.js';
import { orchestrateLead } from '../../orchestrate/lead.js';
import { readLeadRecord } from '../../orchestrate/lead-records.js';
import { drainWarnings } from '../../output.js';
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

    // Lead record persists brokerSocketPath + brokerPid for reaping.
    const record = readLeadRecord(dbEnv.tempDir, 'T501');
    expect(record?.brokerSocketPath).toBe(observedSocketPath);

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

    // Duplicate registration returns null cleanly.
    const dup = await registerSpawnSigningRoot({
      sessionId: 'ses_warm_worker',
      agentId: 'warm-worker',
      role: 'worker',
      rootPid: process.pid,
      rootStartTime: rootStartTime!,
    });
    expect(dup).toBeNull();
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
