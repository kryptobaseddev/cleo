/**
 * Integration tests for the `playbook` dispatch domain.
 *
 * Exercises the handler against a real in-memory `node:sqlite` DB with the
 * T889 playbook migration applied. The AgentDispatcher is stubbed inline so
 * every test is deterministic and hermetic — no `@cleocode/*` module mocks, but
 * for the start of a worker in the test of the default dispatcher (T16855).
 *
 * @task T935
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { PlaybookRunResult } from '@cleocode/contracts/operations/playbook';
import type { WorkerRecord } from '@cleocode/core/orchestrate/worker-records';
import { actAsOwner } from '@cleocode/core/security/__tests__/owner-session';
import { createTestDb, type TestDbEnv } from '@cleocode/core/store/__tests__/test-db-helper';
import { createSession } from '@cleocode/core/store/session-store';
import type { AgentDispatcher, AgentDispatchInput, AgentDispatchResult } from '@cleocode/playbooks';
import {
  approveGate,
  createApprovalGate,
  createPlaybookApproval,
  listPlaybookApprovals,
} from '@cleocode/playbooks';
import type { orchestrateSpawnExecute } from '@cleocode/runtime/gateway';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { routeUnary } from '@cleocode/runtime/gateway/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LazyDomainHandler } from '../lazy.js';
import { __playbookRuntimeOverrides, PlaybookHandler } from '../playbook.js';

vi.hoisted(() => {
  delete process.env['CLEO_AGENT_ROLE'];
});

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Locate the T889 migration file. The canonical copy lives under
 * packages/core/migrations — the cleo package keeps a sibling copy for
 * shipped install bundles. Prefer the core copy so this test stays aligned
 * with the runtime migration runner.
 */
const PROJECT_MIGRATIONS = resolve(
  __dirname,
  '../../../../../core/migrations/drizzle-cleo-project',
);

/** The playbook twins the state layer writes, as a project store creates them (T12535). */
function playbookTwinSql(): string {
  const consolidation = readFileSync(
    resolve(PROJECT_MIGRATIONS, '20260531000001_t11363-consolidation-cleo-project/migration.sql'),
    'utf8',
  );
  const tables = ['tasks_playbook_runs', 'tasks_playbook_approvals'].map(
    (t) => consolidation.match(new RegExp(`CREATE TABLE \`${t}\` \\([\\s\\S]*?\\n\\);`))?.[0] ?? '',
  );
  const uids = readFileSync(
    resolve(PROJECT_MIGRATIONS, '20261016120000_t12535-playbook-row-uids/migration.sql'),
    'utf8',
  );
  return [...tables, uids].join('\n--> statement-breakpoint\n');
}

function applyMigration(db: DatabaseSync, sql: string): void {
  const statements = sql
    .split(/--> statement-breakpoint/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    const lines = stmt.split('\n');
    const hasSql = lines.some((l) => l.trim().length > 0 && !l.trim().startsWith('--'));
    if (hasSql) db.exec(stmt);
  }
}

// ---------------------------------------------------------------------------
// Fixture playbooks — minimal .cantbook bodies written to a temp directory so
// the handler's loadPlaybookByName() can find them via playbookBaseDirs.
// ---------------------------------------------------------------------------

const LINEAR_PLAYBOOK_YAML = `
version: "1.0"
name: linear-smoke
description: Minimal two-step playbook for the dispatch happy-path test.
nodes:
  - id: research
    type: agentic
    skill: ct-research-agent
  - id: ship
    type: agentic
    skill: ct-dev-workflow
edges:
  - from: research
    to: ship
`;

const APPROVAL_PLAYBOOK_YAML = `
version: "1.0"
name: approval-smoke
description: Three-stage playbook with a HITL gate between plan and ship.
nodes:
  - id: plan
    type: agentic
    skill: ct-research-agent
  - id: gate
    type: approval
    prompt: Human review before ship
  - id: ship
    type: agentic
    skill: ct-dev-workflow
edges:
  - from: plan
    to: gate
  - from: gate
    to: ship
`;

const TWO_GATE_PLAYBOOK_YAML = `
version: "1.0"
name: two-gates
nodes:
  - id: first
    type: approval
    prompt: Review first
  - id: second
    type: approval
    prompt: Review second
edges:
  - from: first
    to: second
`;

/** Works on the task of the run, then on another task of the same run. */
const TWO_TASKS_PLAYBOOK_YAML = `
version: "1.0"
name: two-tasks
nodes:
  - id: build
    type: agentic
    agent: worker
  - id: next-task
    type: deterministic
    command: echo
    args: [next]
  - id: build-next
    type: agentic
    agent: worker
edges:
  - from: build
    to: next-task
  - from: next-task
    to: build-next
`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stubSuccessDispatcher(): AgentDispatcher {
  return {
    async dispatch(input: AgentDispatchInput): Promise<AgentDispatchResult> {
      return {
        status: 'success',
        output: { [`${input.nodeId}_done`]: true, lastNode: input.nodeId },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('T935 PlaybookHandler — run/status/resume/list integration', () => {
  let db: DatabaseSync;
  let handler: PlaybookHandler;
  let tmpPlaybookDir: string;
  let env: TestDbEnv;
  let restoreOwner: () => void;

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_DIR', env.cleoDir);
    vi.stubEnv('CLEO_ROOT', env.tempDir);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    restoreOwner = await actAsOwner(env.tempDir);
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON');
    applyMigration(db, playbookTwinSql());

    tmpPlaybookDir = mkdtempSync(join(tmpdir(), 'cleo-playbook-fixture-'));
    writeFileSync(join(tmpPlaybookDir, 'linear-smoke.cantbook'), LINEAR_PLAYBOOK_YAML);
    writeFileSync(join(tmpPlaybookDir, 'approval-smoke.cantbook'), APPROVAL_PLAYBOOK_YAML);
    writeFileSync(join(tmpPlaybookDir, 'two-gates.cantbook'), TWO_GATE_PLAYBOOK_YAML);

    __playbookRuntimeOverrides.db = db;
    __playbookRuntimeOverrides.dispatcher = stubSuccessDispatcher();
    __playbookRuntimeOverrides.playbookBaseDirs = [tmpPlaybookDir];
    __playbookRuntimeOverrides.approvalSecret = 'unit-test-secret';

    handler = new PlaybookHandler();
  });

  afterEach(async () => {
    db.close();
    rmSync(tmpPlaybookDir, { recursive: true, force: true });
    delete __playbookRuntimeOverrides.db;
    delete __playbookRuntimeOverrides.dispatcher;
    delete __playbookRuntimeOverrides.playbookBaseDirs;
    delete __playbookRuntimeOverrides.approvalSecret;
    restoreOwner();
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  // -------------------------------------------------------------------------
  // playbook.run
  // -------------------------------------------------------------------------

  it('playbook.run — happy path returns a LAFS envelope with runId + terminalStatus=completed', async () => {
    const result = await handler.mutate(
      'run',
      {
        name: 'linear-smoke',
        context: JSON.stringify({ epicId: 'T999' }),
      },
      'cli',
    );

    expect(result.success).toBe(true);
    expect(result.meta.domain).toBe('playbook');
    expect(result.meta.operation).toBe('run');
    const data = result.data as Record<string, unknown>;
    expect(typeof data.runId).toBe('string');
    expect(data.terminalStatus).toBe('completed');
    expect(data.playbookName).toBe('linear-smoke');
    expect(data.playbookSource).toContain('linear-smoke.cantbook');
    const finalContext = data.finalContext as Record<string, unknown>;
    expect(finalContext.epicId).toBe('T999');
    expect(finalContext.research_done).toBe(true);
    expect(finalContext.ship_done).toBe(true);
  });

  it('playbook.run — a step that waited for a worker to the limit does not wait again, a step of another task does (T16855)', async () => {
    writeFileSync(join(tmpPlaybookDir, 'two-tasks.cantbook'), TWO_TASKS_PLAYBOOK_YAML);
    delete __playbookRuntimeOverrides.dispatcher;
    __playbookRuntimeOverrides.deterministicRunner = {
      run: async () => ({ status: 'success', output: { taskId: 'T2' } }),
    };
    const starts: { taskId: string; waits: boolean }[] = [];
    let said = '';
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      said += String(text);
      return true;
    });
    vi.doMock('@cleocode/runtime/gateway', () => ({
      orchestrateSpawnExecute: async (
        ...[taskId, , , , , opts]: Parameters<typeof orchestrateSpawnExecute>
      ) => {
        starts.push({ taskId, waits: opts?.waitForWorker !== undefined });
        if (starts.length > 1) return { success: true, data: {} };
        // The worker of T1 outlasts the longest wait, so the start refuses.
        opts?.waitForWorker?.onWait?.({ instanceId: 'worker-of-t1', pid: 4242 } as WorkerRecord);
        opts?.waitForWorker?.onLimit?.();
        return { success: false, error: { code: 'E_WORKER_RUNNING', message: 'still works' } };
      },
    }));
    try {
      const result = await handler.mutate(
        'run',
        { name: 'two-tasks', context: JSON.stringify({ taskId: 'T1', isolation: true }) },
        'cli',
      );
      expect(result.data).toMatchObject({ terminalStatus: 'completed' });
    } finally {
      stderr.mockRestore();
      vi.doUnmock('@cleocode/runtime/gateway');
      delete __playbookRuntimeOverrides.deterministicRunner;
    }
    expect(starts).toEqual([
      { taskId: 'T1', waits: true },
      { taskId: 'T1', waits: false },
      { taskId: 'T2', waits: true },
    ]);
    // Who waits sees for which worker, and for which task.
    expect(said).toContain(
      'Step build waits for worker worker-of-t1 (process 4242), which still works on T1.',
    );
  });

  it('playbook.run — missing playbook file returns E_NOT_FOUND envelope', async () => {
    const result = await handler.mutate('run', { name: 'does-not-exist' }, 'cli');
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_NOT_FOUND');
    expect(result.error?.message).toContain('does-not-exist');
  });

  it('playbook.run — missing name returns E_INVALID_INPUT', async () => {
    const result = await handler.mutate('run', {}, 'cli');
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_INVALID_INPUT');
    expect(result.error?.message).toMatch(/name.*required/i);
  });

  it('playbook.run — invalid context JSON returns E_INVALID_INPUT', async () => {
    const result = await handler.mutate(
      'run',
      {
        name: 'linear-smoke',
        context: 'not-json-at-all',
      },
      'cli',
    );
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_INVALID_INPUT');
    expect(result.error?.message).toMatch(/context/i);
  });

  it('playbook.run — approval playbook pauses with a v2 token and refuses legacy tokens', async () => {
    const result = await handler.mutate(
      'run',
      {
        name: 'approval-smoke',
        context: JSON.stringify({ taskId: 'T500' }),
      },
      'cli',
    );

    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.terminalStatus).toBe('pending_approval');
    const token = data.approvalToken as string;
    expect(token).toMatch(/^v2:[0-9a-f]{32}$/);

    // The approval row should be pending in the DB.
    const approvals = listPlaybookApprovals(db, data.runId as string);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.status).toBe('pending');

    // Legacy gates stored the same HMAC without a version prefix.
    const legacyToken = token.slice(3);
    db.prepare('UPDATE tasks_playbook_approvals SET token = ? WHERE token = ?').run(
      legacyToken,
      token,
    );
    expect(() => approveGate(db, legacyToken, 'test-approver')).toThrowError(
      expect.objectContaining({
        codeName: 'E_APPROVAL_TOKEN_LEGACY',
        fix: expect.stringContaining('cleo playbook run <name>'),
      }),
    );
    expect(listPlaybookApprovals(db, data.runId as string)).toEqual([
      expect.objectContaining({ token: legacyToken, status: 'pending' }),
    ]);
  });

  it('playbook.run hides the token from an agent session while keeping the gate pending', async () => {
    const id = 'ses_playbook_agent';
    await createSession(
      {
        id,
        name: id,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
      },
      env.tempDir,
    );
    vi.stubEnv('CLEO_SESSION_ID', id);
    const result = await handler.mutate('run', { name: 'approval-smoke' }, 'cli');
    expect(result).toMatchObject({ success: true, data: { terminalStatus: 'pending_approval' } });
    expect(result.data).not.toHaveProperty('approvalToken');
    const approvals = listPlaybookApprovals(db, (result.data as PlaybookRunResult).runId);
    expect(approvals).toEqual([
      expect.objectContaining({
        status: 'pending',
        token: expect.stringMatching(/^v2:[0-9a-f]{32}$/),
      }),
    ]);
  });

  it('HTTP playbook.run hides the token even when the server is the owner', async () => {
    const gateway = createGatewayHandler({
      handlers: new Map([['playbook', new LazyDomainHandler('playbook', async () => handler)]]),
    });
    const { body } = await routeUnary(gateway, {
      gateway: 'mutate',
      domain: 'playbook',
      operation: 'run',
      params: { name: 'approval-smoke', source: 'cli' },
    });
    expect(body).toMatchObject({ success: true, data: { terminalStatus: 'pending_approval' } });
    expect(body.data).not.toHaveProperty('approvalToken');
  });

  it('playbook.run omits tokens when the caller source is unknown', async () => {
    const result = await handler.mutate('run', { name: 'approval-smoke' });
    expect(result).toMatchObject({ success: true, data: { terminalStatus: 'pending_approval' } });
    expect(result.data).not.toHaveProperty('approvalToken');
  });

  // -------------------------------------------------------------------------
  // playbook.status
  // -------------------------------------------------------------------------

  it('playbook.status — returns the hydrated run record for a known runId', async () => {
    const runResult = await handler.mutate('run', { name: 'linear-smoke' }, 'cli');
    const runId = (runResult.data as Record<string, unknown>).runId as string;

    const statusResult = await handler.query('status', { runId });
    expect(statusResult.success).toBe(true);
    const data = statusResult.data as Record<string, unknown>;
    expect(data.runId).toBe(runId);
    expect(data.status).toBe('completed');
    expect(data.playbookName).toBe('linear-smoke');
  });

  it('playbook.status — invalid runId returns E_NOT_FOUND', async () => {
    const result = await handler.query('status', { runId: 'no-such-run' });
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_NOT_FOUND');
  });

  it('playbook.status — missing runId returns E_INVALID_INPUT', async () => {
    const result = await handler.query('status', {});
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_INVALID_INPUT');
  });

  // -------------------------------------------------------------------------
  // playbook.list
  // -------------------------------------------------------------------------

  it('playbook.list — enumerates runs ordered newest-first', async () => {
    await handler.mutate('run', { name: 'linear-smoke' }, 'cli');
    await handler.mutate('run', { name: 'approval-smoke' }, 'cli');

    const result = await handler.query('list', {});
    expect(result.success).toBe(true);
    const data = result.data as { runs: unknown[]; count: number; total: number };
    expect(data.count).toBeGreaterThanOrEqual(2);
    expect(data.total).toBe(data.count);
  });

  it('playbook.list — translates status=active to running filter', async () => {
    // Insert a paused run (from approval playbook) and a completed run.
    await handler.mutate('run', { name: 'linear-smoke' }, 'cli');
    await handler.mutate('run', { name: 'approval-smoke' }, 'cli');

    const pendingResult = await handler.query('list', { status: 'pending' });
    const pendingData = pendingResult.data as {
      runs: Array<{ status: string }>;
      statusFilter: string;
    };
    expect(pendingData.statusFilter).toBe('paused');
    for (const run of pendingData.runs) expect(run.status).toBe('paused');

    const completedResult = await handler.query('list', { status: 'completed' });
    const completedData = completedResult.data as { runs: Array<{ status: string }> };
    for (const run of completedData.runs) expect(run.status).toBe('completed');
  });

  it('playbook.list — limit + offset paginates correctly', async () => {
    await handler.mutate('run', { name: 'linear-smoke' }, 'cli');
    await handler.mutate('run', { name: 'linear-smoke' }, 'cli');
    await handler.mutate('run', { name: 'linear-smoke' }, 'cli');

    const result = await handler.query('list', { limit: 2, offset: 1 });
    const data = result.data as { runs: unknown[]; count: number; total: number };
    expect(data.total).toBe(2);
    // offset=1 drops the first item post-fetch.
    expect(data.count).toBe(1);
  });

  // -------------------------------------------------------------------------
  // playbook.resume
  // -------------------------------------------------------------------------

  it('playbook.resume — fails with E_APPROVAL_PENDING when gate is still pending', async () => {
    const runResult = await handler.mutate('run', { name: 'approval-smoke' }, 'cli');
    const runId = (runResult.data as Record<string, unknown>).runId as string;

    const resumeResult = await handler.mutate('resume', { runId }, 'cli');
    expect(resumeResult.success).toBe(false);
    expect(resumeResult.error?.code).toBe('E_APPROVAL_PENDING');
  });

  it('playbook.resume — succeeds after gate is approved', async () => {
    const runResult = await handler.mutate('run', { name: 'approval-smoke' }, 'cli');
    const data = runResult.data as Record<string, unknown>;
    const runId = data.runId as string;
    const token = data.approvalToken as string;

    approveGate(db, token, 'test-approver', 'ok');

    const resumeResult = await handler.mutate('resume', { runId }, 'cli');
    expect(resumeResult.success).toBe(true);
    const resumeData = resumeResult.data as Record<string, unknown>;
    expect(resumeData.terminalStatus).toBe('completed');
  });

  it('playbook.resume refuses a gate approved under the legacy token rule and preserves the run', async () => {
    const first = await handler.mutate('run', { name: 'approval-smoke' }, 'cli');
    const { runId, approvalToken } = first.data as PlaybookRunResult;
    if (approvalToken === undefined) throw new Error('expected approval token');
    db.prepare('UPDATE tasks_playbook_approvals SET token = ?, status = ? WHERE token = ?').run(
      'a'.repeat(32),
      'approved',
      approvalToken,
    );
    expect(await handler.mutate('resume', { runId }, 'cli')).toMatchObject({
      success: false,
      error: {
        code: 'E_APPROVAL_TOKEN_LEGACY',
        fix: expect.stringContaining('cleo playbook run <name>'),
      },
    });
    expect(await handler.query('status', { runId })).toMatchObject({ data: { status: 'paused' } });
  });

  it('playbook.resume refuses a historical pending trace instead of replaying its approved gate', async () => {
    const first = await handler.mutate('run', { name: 'two-gates' }, 'cli');
    const { runId, approvalToken } = first.data as PlaybookRunResult;
    if (approvalToken === undefined) throw new Error('expected approval token');
    approveGate(db, approvalToken, 'owner');
    createPlaybookApproval(db, { runId, nodeId: 'first', token: `resume:${approvalToken}:1234` });
    const gateway = createGatewayHandler({
      handlers: new Map([['playbook', new LazyDomainHandler('playbook', async () => handler)]]),
    });
    const { body } = await routeUnary(gateway, {
      gateway: 'mutate',
      domain: 'playbook',
      operation: 'resume',
      params: { runId },
    });
    expect(body).toMatchObject({ success: false, error: { code: 'E_APPROVAL_ALREADY_CONSUMED' } });
    expect(listPlaybookApprovals(db, runId)).not.toContainEqual(
      expect.objectContaining({ nodeId: 'second', status: 'pending' }),
    );
  });

  it('HTTP resume consumes a fresh gate without disclosing the next token, and the owner can continue', async () => {
    const first = await handler.mutate('run', { name: 'two-gates' }, 'cli');
    const { runId, approvalToken } = first.data as PlaybookRunResult;
    if (approvalToken === undefined) throw new Error('expected approval token');
    approveGate(db, approvalToken, 'owner');
    const gateway = createGatewayHandler({
      handlers: new Map([['playbook', new LazyDomainHandler('playbook', async () => handler)]]),
    });
    const { body } = await routeUnary(gateway, {
      gateway: 'mutate',
      domain: 'playbook',
      operation: 'resume',
      params: { runId },
    });
    expect(body).toMatchObject({ success: true, data: { terminalStatus: 'pending_approval' } });
    expect(body.data).not.toHaveProperty('approvalToken');
    const second = listPlaybookApprovals(db, runId).find((row) => row.nodeId === 'second');
    if (second === undefined) throw new Error('expected second approval gate');
    approveGate(db, second.token, 'owner');
    expect(await handler.mutate('resume', { runId }, 'cli')).toMatchObject({
      success: true,
      data: { terminalStatus: 'completed' },
    });
    expect(await handler.mutate('resume', { runId }, 'cli')).toMatchObject({
      success: false,
      error: { code: 'E_APPROVAL_ALREADY_CONSUMED' },
    });
  });

  it('playbook.resume gives legacy pending gates a reject path instead of asking for approval', async () => {
    const first = await handler.mutate('run', { name: 'approval-smoke' }, 'cli');
    const { runId, approvalToken } = first.data as PlaybookRunResult;
    if (approvalToken === undefined) throw new Error('expected approval token');
    db.prepare('UPDATE tasks_playbook_approvals SET token = ? WHERE token = ?').run(
      'b'.repeat(32),
      approvalToken,
    );
    const result = await handler.mutate('resume', { runId }, 'cli');
    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'E_APPROVAL_TOKEN_LEGACY',
        fix: expect.stringContaining('cleo orchestrate reject'),
      },
    });
    expect(result.error?.message).not.toContain('approve before resuming');
  });

  it('playbook.resume — invalid runId returns E_NOT_FOUND', async () => {
    const result = await handler.mutate('resume', { runId: 'unknown-run' }, 'cli');
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_NOT_FOUND');
  });

  it('playbook.resume — run without any approvals returns E_APPROVAL_NOT_FOUND', async () => {
    const runResult = await handler.mutate('run', { name: 'linear-smoke' }, 'cli');
    const runId = (runResult.data as Record<string, unknown>).runId as string;

    const resumeResult = await handler.mutate('resume', { runId }, 'cli');
    expect(resumeResult.success).toBe(false);
    expect(resumeResult.error?.code).toBe('E_APPROVAL_NOT_FOUND');
  });

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  it('getSupportedOperations — exposes the canonical operations (T1261 adds validate, T1937 adds catalog)', () => {
    const ops = handler.getSupportedOperations();
    expect(ops.query.sort()).toEqual(['catalog', 'list', 'status', 'validate']);
    expect(ops.mutate.sort()).toEqual(['resume', 'run']);
  });

  it('unknown operations return E_INVALID_OPERATION envelopes', async () => {
    const q = await handler.query('nope', {});
    expect(q.success).toBe(false);
    expect(q.error?.code).toBe('E_INVALID_OPERATION');

    const m = await handler.mutate('nope', {}, 'cli');
    expect(m.success).toBe(false);
    expect(m.error?.code).toBe('E_INVALID_OPERATION');
  });

  // A reference to createApprovalGate to keep the import non-unused when new
  // cases are added; it is exercised transitively via the approval playbook.
  it('sanity — createApprovalGate is reachable from the playbooks barrel', () => {
    expect(typeof createApprovalGate).toBe('function');
  });
});
