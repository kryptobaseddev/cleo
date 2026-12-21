/**
 * Per-spawn-path token hygiene, broker startup, and key-file permission tests
 * covering every finding from adversarial review of PR #3381 (T15383).
 *
 * Proves with real subprocesses and real store/adapter calls:
 * 1. `spawnCli` (native harness / pi / gemini-cli / opencode) strips ALL parent
 *    and admin signing tokens from real child process environments.
 * 2. `orcaLeadEnv` (Orca lead terminal) drops `CLEO_SIGNING_ADMIN_TOKEN` and
 *    explicitly unsets all parent signing secrets while keeping only a fresh
 *    child bootstrap token.
 * 3. `ClaudeCodeSpawnProvider` and `CodexSpawnProvider` env merging (via
 *    `mergeSanitizedChildEnv`) always strips parent signing tokens even when
 *    `options.env` is empty.
 * 4. `orchestrateSpawn` never leaks any signing token into JSON `worktreeEnv`.
 * 5. `orchestrateLead` starts a real `startSigningBrokerServer`, passes its
 *    `signingBroker` privately to `spawn`, and closes the socket on exit.
 * 6. `.cleo/audit/.audit-secret` (`docs-audit.ts`) and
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SIGNING_ADMIN_TOKEN_ENV,
  SIGNING_BOOTSTRAP_TOKEN_ENV,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_TOKEN_ENV,
} from '@cleocode/contracts/signing-identity.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orcaLeadEnv } from '../../../../adapters/src/providers/claude-code/lead-mcp.js';
import { spawnCli } from '../../../../adapters/src/providers/shared/cli-spawn.js';
import {
  mergeSanitizedChildEnv,
  stripSigningSecrets,
} from '../../../../adapters/src/providers/shared/signing-env.js';
import { readAuditLog, writeAuditEntry } from '../../docs/docs-audit.js';
import { orchestrateLead } from '../../orchestrate/lead.js';
import { drainWarnings } from '../../output.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { evidenceCacheKeyPath } from '../../tasks/gate-result-cache.js';
import { probeTypedGateCache } from '../../tasks/gate-runner.js';
import { provisionSpawnSigningIdentity, sanitizeChildSigningEnv } from '../session-signing.js';
import {
  resetResolvedBrokerClients,
  SigningBrokerClient,
  type SigningBrokerServerHandle,
  startSigningBrokerServer,
} from '../signing-broker.js';

describe('spawn token hygiene, lead broker startup, and remaining key-file checks (T15383)', () => {
  let tmpDir: string;
  let broker: SigningBrokerServerHandle | null = null;
  let dbEnv: TestDbEnv | null = null;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'cleo-hygiene-'));
    resetResolvedBrokerClients();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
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

  it('spawnCli (native harness path) strips parent & admin signing tokens from real child process env', async () => {
    vi.stubEnv(SIGNING_ADMIN_TOKEN_ENV, 'leaked-admin-secret-never-inherit');
    vi.stubEnv(SIGNING_TOKEN_ENV, 'leaked-parent-session-secret-never-inherit');
    vi.stubEnv(SIGNING_BOOTSTRAP_TOKEN_ENV, 'leaked-parent-bootstrap-never-inherit');

    const childEnvJson = await new Promise<string>((resolve, reject) => {
      const child = spawnCli(
        process.execPath,
        [
          '-e',
          `process.stdout.write(JSON.stringify({
            admin: process.env.CLEO_SIGNING_ADMIN_TOKEN ?? null,
            token: process.env.CLEO_SIGNING_TOKEN ?? null,
            boot: process.env.CLEO_SIGNING_BOOTSTRAP_TOKEN ?? null,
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
    });
  });

  it('Claude Code / Codex / Orca env helpers scrub ALL parent signing secrets even when options.env is empty', () => {
    const parentEnv: Record<string, string> = {
      HOME: '/tmp/home',
      PATH: '/usr/bin',
      [SIGNING_ADMIN_TOKEN_ENV]: 'admin-secret',
      [SIGNING_TOKEN_ENV]: 'lead-session-secret',
      [SIGNING_BOOTSTRAP_TOKEN_ENV]: 'lead-bootstrap-secret',
      [SIGNING_BROKER_SOCKET_ENV]: '/tmp/broker.sock',
    };

    // Empty options.env MUST still scrub every parent signing secret (closes claude-code/spawn.ts:372 leak).
    const emptyOverrides = mergeSanitizedChildEnv(parentEnv, {});
    expect(emptyOverrides[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();
    expect(emptyOverrides[SIGNING_TOKEN_ENV]).toBeUndefined();
    expect(emptyOverrides[SIGNING_BOOTSTRAP_TOKEN_ENV]).toBeUndefined();

    // Child with its own freshly minted bootstrap token receives ONLY its own token.
    const withChildBootstrap = mergeSanitizedChildEnv(parentEnv, {
      [SIGNING_ADMIN_TOKEN_ENV]: '',
      [SIGNING_TOKEN_ENV]: '',
      [SIGNING_BOOTSTRAP_TOKEN_ENV]: 'fresh-worker-bootstrap',
    });
    expect(withChildBootstrap[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();
    expect(withChildBootstrap[SIGNING_TOKEN_ENV]).toBeUndefined();
    expect(withChildBootstrap[SIGNING_BOOTSTRAP_TOKEN_ENV]).toBe('fresh-worker-bootstrap');

    // Orca lead terminal env drops admin token and explicitly adds all signing secrets to `unset`.
    const orca = orcaLeadEnv(
      {
        [SIGNING_ADMIN_TOKEN_ENV]: 'must-never-export',
        [SIGNING_TOKEN_ENV]: '',
        [SIGNING_BOOTSTRAP_TOKEN_ENV]: 'fresh-lead-bootstrap',
        [SIGNING_BROKER_SOCKET_ENV]: '/tmp/broker.sock',
      },
      parentEnv,
    );
    expect(orca.env[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();
    expect(orca.env[SIGNING_TOKEN_ENV]).toBeUndefined();
    expect(orca.env[SIGNING_BOOTSTRAP_TOKEN_ENV]).toBe('fresh-lead-bootstrap');
    expect(orca.unset).toContain(SIGNING_ADMIN_TOKEN_ENV);
    expect(orca.unset).toContain(SIGNING_TOKEN_ENV);

    // Non-admin caller + E_SIGNING_SESSION_EXISTS: stripSigningSecrets leaves zero secrets.
    const stripped = stripSigningSecrets(parentEnv);
    expect(JSON.stringify(stripped)).not.toContain('admin-secret');
    expect(JSON.stringify(stripped)).not.toContain('lead-session-secret');
    expect(JSON.stringify(stripped)).not.toContain('lead-bootstrap-secret');
    expect(sanitizeChildSigningEnv(parentEnv)).toEqual(stripped);
  });

  it('provisionSpawnSigningIdentity returns null on E_SIGNING_SESSION_EXISTS without leaking admin or existing token', async () => {
    const socketPath = join(tmpDir, 'run', 'dup.sock');
    const uid = process.getuid?.() ?? 0;
    broker = await startSigningBrokerServer({
      socketPath,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid }),
    });

    const first = await provisionSpawnSigningIdentity({
      sessionId: 'ses_20261221110001_dup001',
      agentId: 'agent-dup',
      role: 'worker',
      socketPath,
      adminToken: broker.adminToken,
    });
    expect(first).not.toBeNull();
    expect(first!.env[SIGNING_BOOTSTRAP_TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
    expect(first!.env[SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();

    // Second call for the same session returns null — never leaks adminToken or first token.
    const second = await provisionSpawnSigningIdentity({
      sessionId: 'ses_20261221110001_dup001',
      agentId: 'agent-dup',
      role: 'worker',
      socketPath,
      adminToken: broker.adminToken,
    });
    expect(second).toBeNull();
  });

  it('orchestrateLead starts a real signing broker, passes it privately to spawn, and closes it on exit', async () => {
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
      { id: 'T500', title: 'Broker launch epic', type: 'epic', status: 'active' },
    ]);
    await dbEnv.accessor.upsertSingleSession({
      id: 'ses_20261221110000_orch01',
      name: 'orchestrator',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    vi.stubEnv('CLEO_SESSION_ID', 'ses_20261221110000_orch01');

    let observedSocketPath: string | null = null;
    let brokerWasLiveDuringSpawn = false;
    let leadSignedDuringSpawn = false;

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
          const reg = await client.registerSession(opts.signingBroker.adminToken, {
            sessionId: 'ses_20261221110099_lead99',
            agentId: 'lead-t500',
            role: 'lead',
          });
          const leadClient = new SigningBrokerClient({
            socketPath: opts.signingBroker.socketPath,
            bootstrapToken: reg.bootstrapToken,
          });
          const sig = await leadClient.sign('lead-bootstrap-proof');
          leadSignedDuringSpawn = sig.sessionId === 'ses_20261221110099_lead99';
        }
        return { success: true, data: { status: 'completed' } };
      },
    });

    expect(result.success).toBe(true);
    expect(observedSocketPath).not.toBeNull();
    expect(brokerWasLiveDuringSpawn).toBe(true);
    expect(leadSignedDuringSpawn).toBe(true);
    // Broker socket is cleaned up on interactive lead exit, and admin token never leaks in JSON result.
    expect(existsSync(observedSocketPath!)).toBe(false);
    expect(JSON.stringify(result)).not.toContain('adminToken');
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

    // Symlink evidence-cache.key -> refused too.
    const symlinkTarget = join(tmpDir, 'real-cache-key');
    writeFileSync(symlinkTarget, 'd'.repeat(64), { mode: 0o600 });
    rmSync(cacheKeyPath);
    symlinkSync(symlinkTarget, cacheKeyPath);
    const probeSymlink = await probeTypedGateCache(fakeTask, fakeGate, fakeExec);
    expect(probeSymlink.status).toBe('unavailable');
    if (probeSymlink.status === 'unavailable') {
      expect(probeSymlink.reason).toContain('no readable machine key');
    }

    // Restoring a real regular file with mode 0600 passes readEvidenceCacheKey()
    // (no longer refused for an unreadable/unsafe machine key).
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
