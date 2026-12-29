/**
 * W4-10 / T930 runtime state machine tests.
 *
 * Every test runs against a real in-memory `node:sqlite` DB with the T889
 * migration applied. `AgentDispatcher` and `DeterministicRunner` are stubbed
 * inline — no `@cleocode/*` modules are mocked.
 *
 * @task T930 — Playbook Runtime State Machine
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type {
  PlaybookAgenticNode,
  PlaybookApprovalNode,
  PlaybookDefinition,
  PlaybookDeterministicNode,
} from '@cleocode/contracts';
import { storedApprovalToken } from '@cleocode/core/store/schema/schema-utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approveGate, rejectGate } from '../approval.js';
import { parsePlaybook } from '../parser.js';
import {
  type AgentDispatcher,
  type AgentDispatchInput,
  type AgentDispatchResult,
  type DeterministicRunInput,
  type DeterministicRunner,
  type DeterministicRunResult,
  E_PLAYBOOK_RESUME_BLOCKED,
  executePlaybook,
  resumePlaybook,
} from '../runtime.js';
import { getPlaybookRun, listPlaybookApprovals } from '../state.js';
import { applyPlaybookTwinSchema } from './twin-schema.js';

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONDITIONAL_BRANCH_CANTBOOK = resolve(__dirname, 'fixtures/conditional-branch.cantbook');

// -- Dispatcher stub helpers -------------------------------------------------

interface RecordedCall {
  nodeId: string;
  agentId: string;
  iteration: number;
  contextSnapshot: Record<string, unknown>;
}

function makeRecordingDispatcher(
  handler: (input: AgentDispatchInput) => AgentDispatchResult | Promise<AgentDispatchResult>,
): AgentDispatcher & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const dispatcher: AgentDispatcher & { calls: RecordedCall[] } = {
    calls,
    async dispatch(input: AgentDispatchInput): Promise<AgentDispatchResult> {
      calls.push({
        nodeId: input.nodeId,
        agentId: input.agentId,
        iteration: input.iteration,
        contextSnapshot: { ...input.context },
      });
      return handler(input);
    },
  };
  return dispatcher;
}

function makeRecordingRunner(
  handler: (
    input: DeterministicRunInput,
  ) => DeterministicRunResult | Promise<DeterministicRunResult>,
): DeterministicRunner & { calls: DeterministicRunInput[] } {
  const calls: DeterministicRunInput[] = [];
  const runner: DeterministicRunner & { calls: DeterministicRunInput[] } = {
    calls,
    async run(input: DeterministicRunInput): Promise<DeterministicRunResult> {
      calls.push({ ...input, args: [...input.args] });
      return handler(input);
    },
  };
  return runner;
}

// -- Canonical playbook shapes ----------------------------------------------

function agenticNode(
  id: string,
  overrides: Partial<PlaybookAgenticNode> = {},
): PlaybookAgenticNode {
  return {
    id,
    type: 'agentic',
    skill: `skill-${id}`,
    ...overrides,
  };
}

function approvalNode(id: string, prompt = `approve ${id}`): PlaybookApprovalNode {
  return { id, type: 'approval', prompt };
}

function deterministicNode(
  id: string,
  command = 'pnpm',
  args: string[] = ['biome', 'ci', '.'],
  overrides: Partial<PlaybookDeterministicNode> = {},
): PlaybookDeterministicNode {
  return {
    id,
    type: 'deterministic',
    command,
    args,
    ...overrides,
  };
}

function linearPlaybook(name: string, ids: string[]): PlaybookDefinition {
  const nodes: PlaybookDefinition['nodes'] = ids.map((id) => agenticNode(id));
  const edges: PlaybookDefinition['edges'] = [];
  for (let i = 0; i < ids.length - 1; i += 1) {
    const from = ids[i];
    const to = ids[i + 1];
    if (from === undefined || to === undefined) continue;
    edges.push({ from, to });
  }
  return { version: '1.0', name, nodes, edges };
}

// ---------------------------------------------------------------------------

describe('W4-10 / T930: playbook runtime state machine', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    vi.stubEnv('CLEO_PLAYBOOK_SECRET', 'unit-test-secret');
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON');
    applyPlaybookTwinSchema(db);
  });
  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
  });

  // 1 ------------------------------------------------------------------------
  it('success path: linear agentic playbook completes with merged context', async () => {
    const playbook = linearPlaybook('linear', ['a', 'b', 'c']);
    const dispatcher = makeRecordingDispatcher((input) => ({
      status: 'success',
      output: { [`${input.nodeId}_done`]: true, lastNode: input.nodeId },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-1',
      initialContext: { taskId: 'T123' },
      dispatcher,
    });

    expect(result.terminalStatus).toBe('completed');
    expect(result.finalContext).toMatchObject({
      taskId: 'T123',
      a_done: true,
      b_done: true,
      c_done: true,
      lastNode: 'c',
    });
    expect(dispatcher.calls.map((c) => c.nodeId)).toEqual(['a', 'b', 'c']);
    expect(dispatcher.calls.map((c) => c.agentId)).toEqual(['skill-a', 'skill-b', 'skill-c']);
    // Every call saw the accumulated context up to that point
    expect(dispatcher.calls[0]?.contextSnapshot).toMatchObject({ taskId: 'T123' });
    expect(dispatcher.calls[1]?.contextSnapshot).toMatchObject({ taskId: 'T123', a_done: true });
    expect(dispatcher.calls[2]?.contextSnapshot).toMatchObject({
      taskId: 'T123',
      a_done: true,
      b_done: true,
    });

    const run = getPlaybookRun(db, result.runId);
    expect(run?.status).toBe('completed');
    expect(run?.currentNode).toBeNull();
    expect(run?.completedAt).toBeTruthy();
  });

  // 2 ------------------------------------------------------------------------
  it('iteration cap: retries up to cap then terminates with exceeded_iteration_cap', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'cap-test',
      nodes: [agenticNode('a', { on_failure: { max_iterations: 2 } }), agenticNode('b')],
      edges: [{ from: 'a', to: 'b' }],
    };
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'failure',
      output: {},
      error: 'always fails',
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-2',
      initialContext: {},
      dispatcher,
    });

    expect(result.terminalStatus).toBe('exceeded_iteration_cap');
    expect(result.exceededNodeId).toBe('a');
    expect(result.errorContext).toBe('always fails');
    // Node a attempted exactly 2 times (its configured cap), b never executed.
    expect(dispatcher.calls.filter((c) => c.nodeId === 'a')).toHaveLength(2);
    expect(dispatcher.calls.filter((c) => c.nodeId === 'b')).toHaveLength(0);

    const run = getPlaybookRun(db, result.runId);
    expect(run?.status).toBe('failed');
    expect(run?.iterationCounts['a']).toBe(2);
  });

  // 3 ------------------------------------------------------------------------
  it('approval-pending: paused at approval node with persisted resume token', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'approval-test',
      nodes: [agenticNode('research'), approvalNode('gate'), agenticNode('ship')],
      edges: [
        { from: 'research', to: 'gate' },
        { from: 'gate', to: 'ship' },
      ],
    };
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { step: 'done' },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-3',
      initialContext: { taskId: 'T500' },
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });

    expect(result.terminalStatus).toBe('pending_approval');
    expect(result.approvalToken).toBeDefined();
    expect(result.approvalToken).toMatch(/^v2:[0-9a-f]{32}$/);
    // Only the research node executed; ship is gated.
    expect(dispatcher.calls.map((c) => c.nodeId)).toEqual(['research']);

    const approvals = listPlaybookApprovals(db, result.runId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.status).toBe('pending');
    expect(approvals[0]?.token).toBe(storedApprovalToken(result.approvalToken ?? ''));
    expect(approvals[0]?.nodeId).toBe('gate');

    const run = getPlaybookRun(db, result.runId);
    expect(run?.status).toBe('paused');
  });

  // 4 ------------------------------------------------------------------------
  it('resume: after approval, execution continues past the gate to completion', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'resume-test',
      nodes: [agenticNode('plan'), approvalNode('gate'), agenticNode('ship')],
      edges: [
        { from: 'plan', to: 'gate' },
        { from: 'gate', to: 'ship' },
      ],
    };
    const dispatcher = makeRecordingDispatcher((input) => ({
      status: 'success',
      output: { [`${input.nodeId}_ok`]: true },
    }));

    const first = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-4',
      initialContext: { taskId: 'T777' },
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });
    expect(first.terminalStatus).toBe('pending_approval');
    if (first.approvalToken === undefined) throw new Error('expected approval token');

    // Human approves.
    approveGate(db, first.approvalToken, 'keaton@cleo', 'LGTM');

    const second = await resumePlaybook({
      db,
      playbook,
      approvalToken: first.approvalToken,
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });

    expect(second.terminalStatus).toBe('completed');
    expect(second.finalContext).toMatchObject({
      taskId: 'T777',
      plan_ok: true,
      ship_ok: true,
    });
    // 'ship' executed after resume; 'plan' should not have re-executed.
    const shipCalls = dispatcher.calls.filter((c) => c.nodeId === 'ship');
    const planCalls = dispatcher.calls.filter((c) => c.nodeId === 'plan');
    expect(shipCalls).toHaveLength(1);
    expect(planCalls).toHaveLength(1);

    const run = getPlaybookRun(db, first.runId);
    expect(run?.status).toBe('completed');
    const trace = listPlaybookApprovals(db, first.runId).find((gate) =>
      gate.token.startsWith('resume:'),
    );
    expect(trace).toMatchObject({ status: 'approved', autoPassed: true });
    await expect(
      resumePlaybook({ db, playbook, approvalId: trace?.approvalId, dispatcher }),
    ).rejects.toThrowError(expect.objectContaining({ codeName: 'E_APPROVAL_RESUME_TRACE' }));
  });

  it('refuses an already-approved legacy gate without executing its successor', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'legacy-resume',
      nodes: [approvalNode('gate'), agenticNode('ship')],
      edges: [{ from: 'gate', to: 'ship' }],
    };
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));
    const first = await executePlaybook({
      db,
      playbook,
      playbookHash: 'legacy',
      initialContext: {},
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });
    const legacyToken = 'a'.repeat(32);
    db.prepare('UPDATE tasks_playbook_approvals SET token = ?, status = ? WHERE token = ?').run(
      storedApprovalToken(legacyToken),
      'approved',
      storedApprovalToken(first.approvalToken ?? ''),
    );
    await expect(
      resumePlaybook({ db, playbook, approvalToken: legacyToken, dispatcher }),
    ).rejects.toThrowError(
      expect.objectContaining({
        codeName: 'E_APPROVAL_TOKEN_LEGACY',
        fix: expect.stringContaining('cleo playbook run <name>'),
      }),
    );
    expect(dispatcher.calls).toEqual([]);
    expect(getPlaybookRun(db, first.runId)?.status).toBe('paused');
  });

  it('one approved gate cannot resume concurrently or replay after a crash reset', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'single-use',
      nodes: [approvalNode('gate'), agenticNode('ship')],
      edges: [{ from: 'gate', to: 'ship' }],
    };
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dispatcher = makeRecordingDispatcher(async () => {
      await blocked;
      return { status: 'success', output: {} };
    });
    const first = await executePlaybook({
      db,
      playbook,
      playbookHash: 'single-use',
      initialContext: {},
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });
    const token = first.approvalToken;
    if (token === undefined) throw new Error('expected approval token');
    approveGate(db, token, 'owner');
    const active = resumePlaybook({ db, playbook, approvalToken: token, dispatcher });
    try {
      expect(getPlaybookRun(db, first.runId)?.status).toBe('running');
      await expect(
        resumePlaybook({ db, playbook, approvalToken: token, dispatcher }),
      ).rejects.toThrowError(expect.objectContaining({ codeName: 'E_APPROVAL_ALREADY_CONSUMED' }));
      expect(dispatcher.calls).toHaveLength(1);
    } finally {
      release();
      await active;
    }
    db.prepare('UPDATE tasks_playbook_runs SET status = ?, current_node = ? WHERE run_id = ?').run(
      'paused',
      'gate',
      first.runId,
    );
    await expect(
      resumePlaybook({ db, playbook, approvalToken: token, dispatcher }),
    ).rejects.toThrowError(expect.objectContaining({ codeName: 'E_APPROVAL_ALREADY_CONSUMED' }));
    expect(dispatcher.calls).toHaveLength(1);
  });

  it('each gate in a multi-gate run requires its own approval and consumes once', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'two-gates',
      nodes: [approvalNode('first'), approvalNode('second')],
      edges: [{ from: 'first', to: 'second' }],
    };
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));
    const first = await executePlaybook({
      db,
      playbook,
      playbookHash: 'two-gates',
      initialContext: {},
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });
    const firstToken = first.approvalToken;
    if (firstToken === undefined) throw new Error('expected first approval token');
    approveGate(db, firstToken, 'owner');
    const second = await resumePlaybook({
      db,
      playbook,
      approvalToken: firstToken,
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });
    const secondToken = second.approvalToken;
    if (secondToken === undefined) throw new Error('expected second approval token');
    await expect(
      resumePlaybook({ db, playbook, approvalToken: firstToken, dispatcher }),
    ).rejects.toThrowError(expect.objectContaining({ codeName: 'E_APPROVAL_ALREADY_CONSUMED' }));
    approveGate(db, secondToken, 'owner');
    expect(
      (await resumePlaybook({ db, playbook, approvalToken: secondToken, dispatcher }))
        .terminalStatus,
    ).toBe('completed');
    await expect(
      resumePlaybook({ db, playbook, approvalToken: secondToken, dispatcher }),
    ).rejects.toThrowError(expect.objectContaining({ codeName: 'E_APPROVAL_ALREADY_CONSUMED' }));
  });

  it('an approval that arrived by sync is shown but does not continue the run (T16404)', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'two-computers',
      nodes: [approvalNode('gate'), agenticNode('ship')],
      edges: [{ from: 'gate', to: 'ship' }],
    };
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));
    const other = new DatabaseSync(':memory:');
    try {
      applyPlaybookTwinSchema(other);
      const first = await executePlaybook({
        db,
        playbook,
        playbookHash: 'two-computers',
        initialContext: { taskId: 'T1' },
        dispatcher,
      });
      const token = first.approvalToken ?? '';
      /** What sync does with both tables: the rows of one store replace the other's. */
      const copy = (from: DatabaseSync, to: DatabaseSync): void => {
        for (const table of ['tasks_playbook_runs', 'tasks_playbook_approvals']) {
          to.exec(`DELETE FROM ${table}`);
          for (const row of from.prepare(`SELECT * FROM ${table}`).all()) {
            const cols = Object.keys(row);
            to.prepare(
              `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
            ).run(...Object.values(row));
          }
        }
      };
      copy(db, other);
      const seen = listPlaybookApprovals(other, first.runId)[0];
      expect(seen).toMatchObject({ status: 'pending', nodeId: 'gate' });
      expect(() =>
        approveGate(other, token, 'other', undefined, 'secret-of-the-other-computer'),
      ).toThrowError(expect.objectContaining({ codeName: 'E_APPROVAL_NOT_LOCAL' }));
      // A build without that check, or a changed row, still says approved there.
      other.exec("UPDATE tasks_playbook_approvals SET status = 'approved', approver = 'other'");
      copy(other, db);
      expect(listPlaybookApprovals(db, first.runId)[0]).toMatchObject({
        status: 'approved',
        approver: 'other',
      });
      for (const by of [{ approvalToken: token }, { approvalId: seen?.approvalId }]) {
        await expect(resumePlaybook({ db, playbook, dispatcher, ...by })).rejects.toThrowError(
          expect.objectContaining({ codeName: 'E_APPROVAL_NOT_LOCAL' }),
        );
      }
      expect(dispatcher.calls).toEqual([]);
      expect(getPlaybookRun(db, first.runId)?.status).toBe('paused');
      // The owner confirms it here, and the row survives the way there and back.
      approveGate(db, token, 'owner');
      copy(db, other);
      copy(other, db);
      const done = await resumePlaybook({ db, playbook, dispatcher, approvalToken: token });
      expect(done.terminalStatus).toBe('completed');
    } finally {
      other.close();
    }
  });

  it('a run that changed after the approval does not continue (T16404)', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'changed-run',
      nodes: [approvalNode('gate'), agenticNode('ship')],
      edges: [{ from: 'gate', to: 'ship' }],
    };
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));
    const first = await executePlaybook({
      db,
      playbook,
      playbookHash: 'changed-run',
      initialContext: { taskId: 'T1' },
      dispatcher,
    });
    const token = first.approvalToken ?? '';
    approveGate(db, token, 'owner');
    // What a sync does that brings another device's bindings.
    const set = (taskId: string) =>
      db
        .prepare('UPDATE tasks_playbook_runs SET bindings = ? WHERE run_id = ?')
        .run(JSON.stringify({ taskId }), first.runId);
    set('T2');
    await expect(
      resumePlaybook({ db, playbook, dispatcher, approvalToken: token }),
    ).rejects.toThrowError(/E_PLAYBOOK_RESUME_BLOCKED.*changed after/);
    expect(dispatcher.calls).toEqual([]);
    expect(getPlaybookRun(db, first.runId)?.status).toBe('paused');
    // The approval is not used up: what was approved still runs.
    set('T1');
    const done = await resumePlaybook({ db, playbook, dispatcher, approvalToken: token });
    expect(done.terminalStatus).toBe('completed');
  });

  it('ignores an invalid installation key until an approval node is reached, including on resume', async () => {
    const home = mkdtempSync(join(tmpdir(), 'playbook-lazy-key-'));
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('CLEO_PLAYBOOK_SECRET', '');
    writeFileSync(join(home, 'machine-key'), 'corrupt', { mode: 0o600 });
    try {
      const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));
      const linear = await executePlaybook({
        db,
        playbook: linearPlaybook('no-gate', ['a']),
        playbookHash: 'no-gate',
        initialContext: {},
        dispatcher,
      });
      expect(linear.terminalStatus).toBe('completed');
      const playbook: PlaybookDefinition = {
        version: '1.0',
        name: 'lazy-key',
        nodes: [approvalNode('gate'), agenticNode('ship')],
        edges: [{ from: 'gate', to: 'ship' }],
      };
      const first = await executePlaybook({
        db,
        playbook,
        playbookHash: 'lazy',
        initialContext: {},
        dispatcher,
        approvalSecret: 'unit-test-secret',
      });
      approveGate(db, first.approvalToken ?? '', 'owner', undefined, 'unit-test-secret');
      const resumed = await resumePlaybook({
        db,
        playbook,
        approvalToken: first.approvalToken ?? '',
        dispatcher,
        approvalSecret: 'unit-test-secret',
      });
      expect(resumed.terminalStatus).toBe('completed');
      await expect(
        executePlaybook({
          db,
          playbook,
          playbookHash: 'lazy',
          initialContext: {},
          dispatcher,
        }),
      ).rejects.toThrow(/invalid length/);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  // 5 ------------------------------------------------------------------------
  it('failure propagation: cap=0 terminates on first failure with failedNodeId', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'fail-prop',
      nodes: [agenticNode('a', { on_failure: { max_iterations: 0 } }), agenticNode('b')],
      edges: [{ from: 'a', to: 'b' }],
    };
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'failure',
      output: {},
      error: 'bad news',
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-5',
      initialContext: {},
      dispatcher,
    });

    expect(result.terminalStatus).toBe('exceeded_iteration_cap');
    expect(result.exceededNodeId).toBe('a');
    expect(result.errorContext).toBe('bad news');
    // With cap=0, dispatcher still runs once before the cap trips.
    expect(dispatcher.calls).toHaveLength(1);
  });

  // 6 ------------------------------------------------------------------------
  it('invalid node: unconditional multi-successor fan-out throws runtime invariant error', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'fanout',
      nodes: [agenticNode('a'), agenticNode('b'), agenticNode('c')],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'a', to: 'c' },
      ],
    };
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));

    await expect(
      executePlaybook({
        db,
        playbook,
        playbookHash: 'hash-6',
        initialContext: {},
        dispatcher,
      }),
    ).rejects.toThrow(/has 2 unconditional successors/);
  });

  // 7 ------------------------------------------------------------------------
  it('resume-blocked: pending token is rejected with E_PLAYBOOK_RESUME_BLOCKED', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'resume-pending',
      nodes: [agenticNode('a'), approvalNode('gate'), agenticNode('b')],
      edges: [
        { from: 'a', to: 'gate' },
        { from: 'gate', to: 'b' },
      ],
    };
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));

    const first = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-7',
      initialContext: {},
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });
    if (first.approvalToken === undefined) throw new Error('expected token');

    // Do NOT approve the gate — resume should fail.
    await expect(
      resumePlaybook({
        db,
        playbook,
        approvalToken: first.approvalToken,
        dispatcher,
        approvalSecret: 'unit-test-secret',
      }),
    ).rejects.toThrow(new RegExp(E_PLAYBOOK_RESUME_BLOCKED));
  });

  // 8 ------------------------------------------------------------------------
  it('resume-blocked: rejected gate raises and marks run failed', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'resume-rejected',
      nodes: [agenticNode('a'), approvalNode('gate'), agenticNode('b')],
      edges: [
        { from: 'a', to: 'gate' },
        { from: 'gate', to: 'b' },
      ],
    };
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));

    const first = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-8',
      initialContext: {},
      dispatcher,
      approvalSecret: 'unit-test-secret',
    });
    if (first.approvalToken === undefined) throw new Error('expected token');

    rejectGate(db, first.approvalToken, 'auditor', 'not yet');

    await expect(
      resumePlaybook({
        db,
        playbook,
        approvalToken: first.approvalToken,
        dispatcher,
        approvalSecret: 'unit-test-secret',
      }),
    ).rejects.toThrow(/was rejected/);

    const run = getPlaybookRun(db, first.runId);
    expect(run?.status).toBe('failed');
    expect(run?.errorContext).toBe('not yet');
  });

  // 9 ------------------------------------------------------------------------
  it('context propagation: each node sees prior outputs; dispatcher receives iteration=1 on success', async () => {
    const playbook = linearPlaybook('ctx', ['a', 'b', 'c']);
    const dispatcher = makeRecordingDispatcher((input) => {
      if (input.nodeId === 'a') return { status: 'success', output: { alpha: 1 } };
      if (input.nodeId === 'b') return { status: 'success', output: { beta: 2 } };
      return { status: 'success', output: { gamma: 3 } };
    });

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-9',
      initialContext: { taskId: 'T42', seed: 'keaton' },
      dispatcher,
    });

    expect(result.terminalStatus).toBe('completed');
    expect(result.finalContext).toMatchObject({
      taskId: 'T42',
      seed: 'keaton',
      alpha: 1,
      beta: 2,
      gamma: 3,
    });
    expect(dispatcher.calls.map((c) => c.iteration)).toEqual([1, 1, 1]);
    // Node 'c' observes alpha + beta from prior nodes.
    expect(dispatcher.calls[2]?.contextSnapshot).toMatchObject({ alpha: 1, beta: 2 });
    // Context passed to dispatcher is a defensive copy — mutating it cannot
    // leak back into the runtime's bookkeeping.
    expect(dispatcher.calls[0]?.contextSnapshot).toMatchObject({ taskId: 'T42' });
  });

  // 10 -----------------------------------------------------------------------
  it('parallel-safe: two runs on the same DB produce independent iterations', async () => {
    const playbook = linearPlaybook('parallel', ['a', 'b']);
    const dispatcher = makeRecordingDispatcher((input) => ({
      status: 'success',
      output: { who: input.runId, where: input.nodeId },
    }));

    const [r1, r2] = await Promise.all([
      executePlaybook({
        db,
        playbook,
        playbookHash: 'hash-10-a',
        initialContext: { taskId: 'T1' },
        dispatcher,
      }),
      executePlaybook({
        db,
        playbook,
        playbookHash: 'hash-10-b',
        initialContext: { taskId: 'T2' },
        dispatcher,
      }),
    ]);

    expect(r1.runId).not.toBe(r2.runId);
    expect(r1.terminalStatus).toBe('completed');
    expect(r2.terminalStatus).toBe('completed');
    expect(r1.finalContext['taskId']).toBe('T1');
    expect(r2.finalContext['taskId']).toBe('T2');

    // Both runs persisted independently.
    const run1 = getPlaybookRun(db, r1.runId);
    const run2 = getPlaybookRun(db, r2.runId);
    expect(run1?.status).toBe('completed');
    expect(run2?.status).toBe('completed');
    expect(run1?.bindings['taskId']).toBe('T1');
    expect(run2?.bindings['taskId']).toBe('T2');
  });

  // 11 -----------------------------------------------------------------------
  it('policy eval: deterministic node is executed via injected runner with full args', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'deterministic',
      nodes: [
        agenticNode('plan'),
        deterministicNode('lint', 'pnpm', ['biome', 'ci', '.'], {
          timeout_ms: 60000,
          cwd: '/mnt/projects/cleocode',
          env: { CI: 'true' },
        }),
      ],
      edges: [{ from: 'plan', to: 'lint' }],
    };
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));
    const runner = makeRecordingRunner(() => ({
      status: 'success',
      output: { lintExitCode: 0, lintPassed: true },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-11',
      initialContext: { taskId: 'T930' },
      dispatcher,
      deterministicRunner: runner,
    });

    expect(result.terminalStatus).toBe('completed');
    expect(result.finalContext).toMatchObject({ lintExitCode: 0, lintPassed: true });
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({
      nodeId: 'lint',
      command: 'pnpm',
      args: ['biome', 'ci', '.'],
      cwd: '/mnt/projects/cleocode',
      env: { CI: 'true' },
      timeout_ms: 60000,
      iteration: 1,
    });
  });

  // 12 -----------------------------------------------------------------------
  it('inject_into: node retries via another node when on_failure.inject_into is set', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'inject',
      nodes: [
        agenticNode('hint'),
        agenticNode('worker', {
          on_failure: { max_iterations: 2, inject_into: 'hint' },
        }),
        agenticNode('finalize'),
      ],
      edges: [
        { from: 'hint', to: 'worker' },
        { from: 'worker', to: 'finalize' },
      ],
    };

    // First worker call fails once; after reinjection, succeeds.
    let workerCalls = 0;
    const dispatcher = makeRecordingDispatcher((input) => {
      if (input.nodeId === 'worker') {
        workerCalls += 1;
        if (workerCalls === 1) return { status: 'failure', output: {}, error: 'worker bust' };
        return { status: 'success', output: { workerDone: true } };
      }
      return { status: 'success', output: { [input.nodeId]: 'ok' } };
    });

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-12',
      initialContext: {},
      dispatcher,
    });

    expect(result.terminalStatus).toBe('completed');
    expect(result.finalContext).toMatchObject({
      workerDone: true,
      __lastError: 'worker bust',
      __lastFailedNode: 'worker',
    });
    // hint executed twice (initial + re-inject), worker twice (fail + success),
    // finalize once.
    const byNode = dispatcher.calls.reduce<Record<string, number>>((acc, c) => {
      acc[c.nodeId] = (acc[c.nodeId] ?? 0) + 1;
      return acc;
    }, {});
    expect(byNode).toMatchObject({ hint: 2, worker: 2, finalize: 1 });
  });

  // 13 -----------------------------------------------------------------------
  it('unknown nextNode via inject_into target: terminates as failed (not exceeded)', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'bad-inject',
      nodes: [agenticNode('w', { on_failure: { max_iterations: 1, inject_into: 'ghost' } })],
      edges: [],
    };
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'failure',
      output: {},
      error: 'nope',
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-13',
      initialContext: {},
      dispatcher,
    });
    expect(result.terminalStatus).toBe('failed');
    expect(result.failedNodeId).toBe('w');
    const run = getPlaybookRun(db, result.runId);
    expect(run?.status).toBe('failed');
  });

  // 14 -----------------------------------------------------------------------
  it('injectable clock: completedAt uses supplied now()', async () => {
    const playbook = linearPlaybook('clock', ['a']);
    const dispatcher = makeRecordingDispatcher(() => ({ status: 'success', output: {} }));
    const fixed = new Date('2026-04-17T22:30:00.000Z');

    await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-14',
      initialContext: {},
      dispatcher,
      now: () => fixed,
    });

    // The SQLite migration stamps completedAt via JS, and updatePlaybookRun
    // writes our supplied timestamp.
    const runs = db
      .prepare("SELECT completed_at FROM tasks_playbook_runs WHERE playbook_name = 'clock'")
      .all() as Array<{ completed_at: string }>;
    expect(runs[0]?.completed_at).toBe('2026-04-17T22:30:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// T11806 — guarded conditional branching
// ---------------------------------------------------------------------------

describe('T11806: cantbook runtime guarded branching', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON');
    applyPlaybookTwinSchema(db);
  });
  afterEach(() => db.close());

  // B1 -----------------------------------------------------------------------
  it('2-branch .cantbook fixture: condition-true routes branch-A (deep-research)', async () => {
    const { definition, sourceHash } = parsePlaybook(
      readFileSync(CONDITIONAL_BRANCH_CANTBOOK, 'utf8'),
    );
    // classify emits needsResearch=true → deep-research branch taken.
    const dispatcher = makeRecordingDispatcher((input) => {
      if (input.nodeId === 'classify') {
        return { status: 'success', output: { needsResearch: true } };
      }
      return { status: 'success', output: { [`${input.nodeId}_done`]: true } };
    });

    const result = await executePlaybook({
      db,
      playbook: definition,
      playbookHash: sourceHash,
      initialContext: { taskId: 'T-A' },
      dispatcher,
    });

    expect(result.terminalStatus).toBe('completed');
    const visited = dispatcher.calls.map((c) => c.nodeId);
    expect(visited).toEqual(['classify', 'deep-research', 'ship']);
    // Branch-B (skip-research) was NOT executed.
    expect(visited).not.toContain('skip-research');
    expect(result.finalContext).toMatchObject({
      taskId: 'T-A',
      needsResearch: true,
      'deep-research_done': true,
      ship_done: true,
    });
  });

  // B2 -----------------------------------------------------------------------
  it('2-branch .cantbook fixture: condition-false routes branch-B (skip-research)', async () => {
    const { definition, sourceHash } = parsePlaybook(
      readFileSync(CONDITIONAL_BRANCH_CANTBOOK, 'utf8'),
    );
    // classify emits needsResearch=false → skip-research branch taken.
    const dispatcher = makeRecordingDispatcher((input) => {
      if (input.nodeId === 'classify') {
        return { status: 'success', output: { needsResearch: false } };
      }
      return { status: 'success', output: { [`${input.nodeId}_done`]: true } };
    });

    const result = await executePlaybook({
      db,
      playbook: definition,
      playbookHash: sourceHash,
      initialContext: { taskId: 'T-B' },
      dispatcher,
    });

    expect(result.terminalStatus).toBe('completed');
    const visited = dispatcher.calls.map((c) => c.nodeId);
    expect(visited).toEqual(['classify', 'skip-research', 'ship']);
    // Branch-A (deep-research) was NOT executed.
    expect(visited).not.toContain('deep-research');
    expect(result.finalContext).toMatchObject({
      taskId: 'T-B',
      needsResearch: false,
      'skip-research_done': true,
      ship_done: true,
    });
  });

  // B3 -----------------------------------------------------------------------
  it('fail-closed: all branch predicates unsatisfiable throws no-reachable-default', async () => {
    // Both edges are guarded; neither matches when needsResearch is undefined.
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'dead-branch',
      nodes: [agenticNode('classify'), agenticNode('a'), agenticNode('b')],
      edges: [
        { from: 'classify', to: 'a', when: { field: 'route', equals: 'x' } },
        { from: 'classify', to: 'b', when: { field: 'route', equals: 'y' } },
      ],
    };
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { route: 'z' }, // matches neither guard
    }));

    await expect(
      executePlaybook({
        db,
        playbook,
        playbookHash: 'hash-b3',
        initialContext: {},
        dispatcher,
      }),
    ).rejects.toThrow(/no .*when.* predicate is satisfied|no reachable default/);
  });

  // B4 -----------------------------------------------------------------------
  it('ambiguous: more than one satisfied guarded successor throws mutually-exclusive', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'ambiguous-branch',
      nodes: [agenticNode('classify'), agenticNode('a'), agenticNode('b')],
      edges: [
        { from: 'classify', to: 'a', when: { field: 'flag', truthy: true } },
        { from: 'classify', to: 'b', when: { field: 'flag', exists: true } },
      ],
    };
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { flag: 1 }, // satisfies BOTH guards (truthy AND exists)
    }));

    await expect(
      executePlaybook({
        db,
        playbook,
        playbookHash: 'hash-b4',
        initialContext: {},
        dispatcher,
      }),
    ).rejects.toThrow(/satisfied successors|mutually exclusive/);
  });

  // B5 -----------------------------------------------------------------------
  it('regression: linear playbook (all edges unconditional) unchanged by branching', async () => {
    const playbook = linearPlaybook('linear-regress', ['a', 'b', 'c']);
    const dispatcher = makeRecordingDispatcher((input) => ({
      status: 'success',
      output: { [`${input.nodeId}_ok`]: true },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-b5',
      initialContext: { taskId: 'T-LIN' },
      dispatcher,
    });

    expect(result.terminalStatus).toBe('completed');
    expect(dispatcher.calls.map((c) => c.nodeId)).toEqual(['a', 'b', 'c']);
  });

  // B6 -----------------------------------------------------------------------
  it('mixed: one unconditional default + one guarded edge routes guarded when satisfied', async () => {
    // classify has an unconditional fallback (to b) plus a guarded fast-path
    // (to a). When the guard holds, exactly two successors are "satisfied"
    // (the guarded one + the unconditional fallback) → ambiguous, so a sound
    // authoring requires the fallback ALSO be guarded. This test asserts the
    // fail-closed ambiguity guard fires for the unsound mixed shape.
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'mixed-default',
      nodes: [agenticNode('classify'), agenticNode('a'), agenticNode('b')],
      edges: [
        { from: 'classify', to: 'a', when: { field: 'fast', truthy: true } },
        { from: 'classify', to: 'b' }, // unconditional default
      ],
    };
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { fast: true },
    }));

    await expect(
      executePlaybook({
        db,
        playbook,
        playbookHash: 'hash-b6',
        initialContext: {},
        dispatcher,
      }),
    ).rejects.toThrow(/satisfied successors|mutually exclusive/);
  });

  // B7 -----------------------------------------------------------------------
  it('guarded single sole-successor: unsatisfied guard on the only edge fails closed', async () => {
    const playbook: PlaybookDefinition = {
      version: '1.0',
      name: 'sole-guarded',
      nodes: [agenticNode('a'), agenticNode('b')],
      edges: [{ from: 'a', to: 'b', when: { field: 'go', equals: 'never' } }],
    };
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { go: 'stop' },
    }));

    await expect(
      executePlaybook({
        db,
        playbook,
        playbookHash: 'hash-b7',
        initialContext: {},
        dispatcher,
      }),
    ).rejects.toThrow(/no reachable default/);
  });
});

// ---------------------------------------------------------------------------
// T11762 ST-2: registry-driven ensures.schema enforcement
// ---------------------------------------------------------------------------

/**
 * These tests cover the de-hardcoded `ensures.schema` runtime path (T11762):
 *
 *  - a KNOWN registered schema (`task_tree` / `evidence`) is ENFORCED via the
 *    ensures-schema Zod registry and a failing shape is routed through the
 *    EXISTING `contract_violation` handler — `abort` / `hitl_escalate` /
 *    `inject_hint` all produce their pre-existing terminal/continue behavior;
 *  - an UNKNOWN schema name now FAILS CLOSED (previously silently skipped) and
 *    is audited to `.cleo/audit/contract-violations.jsonl`;
 *  - a VALID shape passes through with no violation.
 *
 * The runtime re-applies the historical `ensures.schema[<name>] on <nodeId>: `
 * prefix to the first Zod issue message, so the end-to-end violation strings
 * stay parity-identical to the deleted bespoke validators.
 *
 * @task T11902 — ST-2
 * @epic T11762
 */
describe('T11762 ST-2: registry-driven ensures.schema enforcement', () => {
  let db: DatabaseSync;
  let tmpRoot: string;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON');
    applyPlaybookTwinSchema(db);
    tmpRoot = mkdtempSync(join(tmpdir(), 'cleo-ensures-schema-'));
  });
  afterEach(() => {
    db.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** Read the contract-violation audit log as parsed NDJSON rows (or `[]`). */
  function readAuditLog(root: string): Array<Record<string, unknown>> {
    const file = join(root, '.cleo', 'audit', 'contract-violations.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  /**
   * Single agentic node that emits `output` and declares `ensures.schema`.
   * The optional `errorHandlerAction` wires a `contract_violation` handler.
   */
  function ensuresSchemaPlaybook(
    schema: string,
    errorHandlerAction?: 'abort' | 'hitl_escalate' | 'inject_hint',
  ): PlaybookDefinition {
    return {
      version: '1.0',
      name: `ensures-${schema}`,
      nodes: [agenticNode('emit', { ensures: { schema } })],
      edges: [],
      ...(errorHandlerAction
        ? { error_handlers: [{ on: 'contract_violation', action: errorHandlerAction }] }
        : {}),
    };
  }

  // 1 ------------------------------------------------------------------------
  it('valid task_tree shape passes — no violation, run completes', async () => {
    const playbook = ensuresSchemaPlaybook('task_tree');
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { task_tree: [{ title: 'Build X', acceptance: ['does X'] }] },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-es-1',
      initialContext: {},
      dispatcher,
      projectRoot: tmpRoot,
    });

    expect(result.terminalStatus).toBe('completed');
    expect(result.finalContext['__ensuresSchemaViolation']).toBeUndefined();
    expect(readAuditLog(tmpRoot)).toHaveLength(0);
  });

  // 2 ------------------------------------------------------------------------
  it('invalid task_tree (empty array) + abort handler → failed, parity message, audited', async () => {
    const playbook = ensuresSchemaPlaybook('task_tree', 'abort');
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { task_tree: [] },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-es-2',
      initialContext: {},
      dispatcher,
      projectRoot: tmpRoot,
    });

    expect(result.terminalStatus).toBe('failed');
    expect(result.failedNodeId).toBe('emit');
    // Parity: prefix re-applied around the ported Zod issue message.
    expect(result.errorContext).toBe(
      'ensures.schema[task_tree] on emit: task_tree is an empty array — decomposition produced no tasks',
    );
    const audit = readAuditLog(tmpRoot);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ nodeId: 'emit', field: 'ensures', key: 'task_tree' });
  });

  // 3 ------------------------------------------------------------------------
  it('invalid task_tree (missing title) → parity message carries the path suffix', async () => {
    const playbook = ensuresSchemaPlaybook('task_tree', 'abort');
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { task_tree: [{ acceptance: ['ac1'] }] },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-es-3',
      initialContext: {},
      dispatcher,
      projectRoot: tmpRoot,
    });

    expect(result.terminalStatus).toBe('failed');
    // First Zod issue is at path [0, 'title']; the runtime appends ` at 0.title`.
    expect(result.errorContext).toBe(
      'ensures.schema[task_tree] on emit: title must be a non-empty string at 0.title',
    );
  });

  // 4 ------------------------------------------------------------------------
  it('invalid evidence ({}) + hitl_escalate handler → exceeded_iteration_cap, stashed, audited', async () => {
    const playbook = ensuresSchemaPlaybook('evidence', 'hitl_escalate');
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { evidence: {} },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-es-4',
      initialContext: {},
      dispatcher,
      projectRoot: tmpRoot,
    });

    // hitl_escalate sets exceededNodeId (NOT failedNodeId) — preserved behavior.
    // `errorContext` is only mirrored on the `abort` path (it sets `lastError`),
    // so for hitl_escalate the violation surfaces via the stashed context key.
    expect(result.terminalStatus).toBe('exceeded_iteration_cap');
    expect(result.exceededNodeId).toBe('emit');
    // hitl_escalate stashes the violation in context (does not abort).
    expect(result.finalContext['__ensuresSchemaViolation']).toBe(
      'ensures.schema[evidence] on emit: evidence object must have at least one key (got {})',
    );
    expect(readAuditLog(tmpRoot)).toHaveLength(1);
  });

  // 5 ------------------------------------------------------------------------
  it('invalid evidence (numeric) + inject_hint handler → run completes, hint stashed', async () => {
    const playbook = ensuresSchemaPlaybook('evidence', 'inject_hint');
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { evidence: 42 },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-es-5',
      initialContext: {},
      dispatcher,
      projectRoot: tmpRoot,
    });

    // inject_hint does not abort/escalate — the run continues to completion.
    expect(result.terminalStatus).toBe('completed');
    expect(result.finalContext['__ensuresSchemaViolation']).toBe(
      'ensures.schema[evidence] on emit: evidence must be a string, array, or object (got number)',
    );
    expect(readAuditLog(tmpRoot)).toHaveLength(1);
  });

  // 6 ------------------------------------------------------------------------
  it('UNKNOWN schema name now FAILS CLOSED (was silently skipped) + audited', async () => {
    const playbook = ensuresSchemaPlaybook('not_a_registered_schema', 'abort');
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: { whatever: true },
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-es-6',
      initialContext: {},
      dispatcher,
      projectRoot: tmpRoot,
    });

    expect(result.terminalStatus).toBe('failed');
    expect(result.failedNodeId).toBe('emit');
    expect(result.errorContext).toMatch(
      /^ensures\.schema\[not_a_registered_schema\] on emit: unknown schema name\. Registered: /,
    );
    // The valid registered set is listed for the author.
    expect(result.errorContext).toContain('task_tree');
    expect(result.errorContext).toContain('evidence');
    const audit = readAuditLog(tmpRoot);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ nodeId: 'emit', key: 'not_a_registered_schema' });
  });

  // 7 ------------------------------------------------------------------------
  it('UNKNOWN schema name with NO handler also fails closed (default null → continue, hint stashed)', async () => {
    // With no contract_violation handler, handleContractErrorHandler returns
    // null → the violation is stashed and the run continues to completion. This
    // confirms fail-closed surfaces the violation even without a handler wired.
    const playbook = ensuresSchemaPlaybook('ghost_schema');
    const dispatcher = makeRecordingDispatcher(() => ({
      status: 'success',
      output: {},
    }));

    const result = await executePlaybook({
      db,
      playbook,
      playbookHash: 'hash-es-7',
      initialContext: {},
      dispatcher,
      projectRoot: tmpRoot,
    });

    expect(result.terminalStatus).toBe('completed');
    expect(result.finalContext['__ensuresSchemaViolation']).toMatch(
      /^ensures\.schema\[ghost_schema\] on emit: unknown schema name\./,
    );
    expect(readAuditLog(tmpRoot)).toHaveLength(1);
  });

  // 8 ------------------------------------------------------------------------
  it('R1: legacy starter schema names (passthrough) still pass — no regression', async () => {
    // These names were SILENTLY SKIPPED pre-T11762; they are registered with the
    // passthrough schema so the fail-closed flip does not break the shipped
    // starter playbooks. Run a representative one with no context value present —
    // passthrough accepts `undefined`, so the run must complete cleanly.
    for (const schema of ['version_bump_report', 'specification_document', 'test_report']) {
      const playbook = ensuresSchemaPlaybook(schema, 'abort');
      const dispatcher = makeRecordingDispatcher(() => ({
        status: 'success',
        output: {},
      }));

      const result = await executePlaybook({
        db,
        playbook,
        playbookHash: `hash-es-8-${schema}`,
        initialContext: {},
        dispatcher,
        projectRoot: tmpRoot,
      });

      expect(result.terminalStatus).toBe('completed');
      expect(result.finalContext['__ensuresSchemaViolation']).toBeUndefined();
    }
    // No passthrough name produced a violation.
    expect(readAuditLog(tmpRoot)).toHaveLength(0);
  });
});
