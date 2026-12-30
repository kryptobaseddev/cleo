/**
 * MCP transport adapter tests (R3-T4 · T11448).
 *
 * Asserts:
 *  1. tools/list is generated from OPERATIONS behind the default-deny
 *     `mcpExposed` flag, and the exposed tool SET is identical to the legacy
 *     standalone `@cleocode/mcp-adapter` (the 3 sentient tools — no behavior
 *     change).
 *  2. tool-name <-> operation mapping is bijective over the exposed set and
 *     reproduces the historical `cleo_<domain>_<operation>` names exactly.
 *  3. tools/call maps `{ name, arguments }` → a `source: 'mcp'` DispatchRequest
 *     routed through the injected GatewayHandler, returning the LAFS envelope as
 *     the MCP tool result.
 *  4. unknown tool names render as MCP error results, never `process.exit`.
 *
 * The core logger factory is mocked so the adapter can be exercised without
 * initializing the real pino transport.
 *
 * @task T11448
 * @epic T11254
 * @saga T11243
 */

import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayHandler } from '../../index.js';

vi.mock('@cleocode/core/logger', () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const { buildToolsList, exposedOperations, stdioOperations } = await import('../tools-list.js');
const { toolNameToOperationKey, operationToToolName } = await import('../tool-naming.js');
const { callTool, startMcpServer } = await import('../server.js');

/** The frozen historical MCP tool surface from the standalone adapter. */
const LEGACY_TOOL_NAMES = [
  'cleo_sentient_status',
  'cleo_sentient_propose_list',
  'cleo_sentient_propose_enable',
] as const;

/**
 * Unified MCP Hub Phase 1.6 (§5.1): 6 reads, 3 writes. The 10th exposed op,
 * approval-gated `tasks.delete`, is cleo-rpc only and never served over stdio.
 */
const PHASE_1_6_TASK_TOOL_NAMES = [
  'cleo_tasks_find',
  'cleo_tasks_show',
  'cleo_tasks_list',
  'cleo_tasks_tree',
  'cleo_tasks_blockers',
  'cleo_tasks_next',
  'cleo_tasks_add',
  'cleo_tasks_complete',
  'cleo_tasks_cancel',
] as const;

/** T14879: PR review plus read-only session, docs and memory views (22 tools; the verdict is the one write). */
const T14879_TOOL_NAMES = [
  'cleo_check_review_packet',
  'cleo_check_review_check',
  'cleo_check_review_verdict',
  'cleo_session_status',
  'cleo_session_list',
  'cleo_session_show',
  'cleo_session_find',
  'cleo_session_handoff_show',
  'cleo_session_briefing_show',
  'cleo_docs_list',
  'cleo_docs_fetch',
  'cleo_docs_search',
  'cleo_docs_find',
  'cleo_docs_status',
  'cleo_memory_find',
  'cleo_memory_timeline',
  'cleo_memory_fetch',
  'cleo_memory_decision_find',
  'cleo_memory_pattern_find',
  'cleo_memory_learning_find',
  'cleo_memory_recent',
  'cleo_memory_lessons',
] as const;

/** Phase 1.6d (T14847): the full task + verification lifecycle (16 tools, none gated). */
const PHASE_1_6D_TOOL_NAMES = [
  'cleo_tasks_claim',
  'cleo_tasks_unclaim',
  'cleo_tasks_start',
  'cleo_tasks_stop',
  'cleo_tasks_update',
  'cleo_tasks_assignee',
  'cleo_tasks_plan',
  'cleo_tasks_current',
  'cleo_tasks_depends',
  'cleo_tasks_completion_evaluate',
  'cleo_check_gate_status',
  'cleo_check_gate_set',
  'cleo_check_verify_explain',
  'cleo_pipeline_stage_status',
  'cleo_pipeline_stage_gate_pass',
  'cleo_pipeline_stage_gate_fail',
] as const;

/**
 * Phase 1.6f (T14848): planning / structure parity (24 stdio tools). The 25th
 * op, approval-gated pipeline.stage.reset, is cleo-rpc only.
 */
const PHASE_1_6F_TOOL_NAMES = [
  'cleo_tasks_relates',
  'cleo_tasks_relates_add',
  'cleo_tasks_relates_add_batch',
  'cleo_tasks_relates_remove',
  'cleo_tasks_deps_validate',
  'cleo_tasks_deps_tree',
  'cleo_tasks_saga_create',
  'cleo_tasks_saga_add',
  'cleo_tasks_saga_detach',
  'cleo_tasks_saga_list',
  'cleo_tasks_saga_members',
  'cleo_tasks_saga_rollup',
  'cleo_tasks_req_list',
  'cleo_tasks_rollup',
  'cleo_tasks_frontier',
  'cleo_tasks_label_list',
  'cleo_tasks_add_batch',
  'cleo_tasks_reparent',
  'cleo_tasks_reorder',
  'cleo_pipeline_stage_validate',
  'cleo_pipeline_stage_history',
  'cleo_pipeline_stage_guidance',
  'cleo_pipeline_stage_record',
  'cleo_pipeline_stage_skip',
] as const;

describe('R3-T4 MCP tools/list — default-deny mcpExposed generation', () => {
  it('exposes ONLY operations that opt in via mcpExposed: true', () => {
    for (const op of exposedOperations()) {
      expect(op.mcpExposed).toBe(true);
    }
  });

  it('T15488 preserves every stdio array, including object batches and checkpoint holds', () => {
    const tools = new Map(buildToolsList().map((t) => [t.name, t.inputSchema.properties]));
    const objects = [
      'tasks.add-batch.tasks',
      'tasks.update.relates',
      'tasks.update.addRelates',
      'tasks.relates.add-batch.relations',
      'tasks.relates.add-batch.edges',
    ];
    const seen = new Set<string>();
    for (const op of stdioOperations()) {
      for (const p of op.params ?? []) {
        if (p.hidden || p.type !== 'array') continue;
        const key = op.domain + '.' + op.operation + '.' + p.name;
        seen.add(key);
        expect(tools.get(operationToToolName(op))?.[p.name], key).toMatchObject({
          type: 'array',
          items: { type: objects.includes(key) ? 'object' : 'string' },
        });
      }
    }
    for (const key of [...objects, 'memory.find.tables', 'tasks.update.checkpointBlockers'])
      expect(seen.has(key), key).toBe(true);
    expect(tools.get('cleo_tasks_update')?.checkpointBlockers?.items).toEqual({
      type: 'string',
      minLength: 1,
    });
    expect(tools.get('cleo_tasks_add_batch')?.tasks?.items).toMatchObject({ required: ['title'] });
  });

  it('advertises the local project board without requiring a prior identity (T15277)', async () => {
    const tool = buildToolsList().find((t) => t.name === 'cleo_session_board');
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.required ?? []).toEqual([]);
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      'compact',
      'crashCheckpoint',
      'cursor',
      'gitCursor',
      'gitPage',
      'jobs',
      'lead',
      'limit',
      'mbx',
      'prs',
      'resume',
      'state',
      'workers',
    ]);
    expect(tool?.inputSchema.properties.lead).toMatchObject({ type: 'boolean' });
    expect(tool?.inputSchema.properties.crashCheckpoint).toMatchObject({
      type: 'boolean',
      description: expect.stringMatching(/lead=true.*previous, tasks or workers.*No transfer/),
    });
    expect(tool?.inputSchema.properties.workers).toMatchObject({
      type: 'boolean',
      description: expect.stringContaining('local Orca dispatches for this project'),
    });
    const { CLEO_RPC_REMOTE_OPERATIONS } = await import('../cleo-rpc.js');
    expect(CLEO_RPC_REMOTE_OPERATIONS.includes('session.board')).toBe(false);
  });

  it('T15595 directs returning leads to the passive board before asking for an ID', () => {
    const board = buildToolsList().find((tool) => tool.name === 'cleo_session_board');
    expect(board?.description).toContain('First call with only lead=true');
    expect(board?.description).toContain('separate task list');
    expect(board?.description).toContain('No IDs required');
    expect(board?.inputSchema.properties.compact?.description).toContain('noteParts');
    expect(board?.inputSchema.properties.lead).toMatchObject({
      type: 'boolean',
      description: expect.stringContaining('No transfer'),
    });
  });

  it('T15363: advertises local job controls without registering remote mutations', async () => {
    const tools = new Map(buildToolsList().map((t) => [t.name, t]));
    const { CLEO_RPC_REMOTE_OPERATIONS } = await import('../cleo-rpc.js');
    for (const [suffix, required] of [
      ['list', []],
      ['hold', ['id', 'reason']],
      ['release', ['id', 'holdId']],
    ] as const) {
      const op = tools.get(`cleo_session_job_${suffix}`);
      expect(op).toBeDefined();
      expect(op?.inputSchema.required ?? []).toEqual(required);
      expect(CLEO_RPC_REMOTE_OPERATIONS).not.toContain(`session.job.${suffix}`);
    }
  });

  it('publishes the complete curated stdio tool set', () => {
    const names = buildToolsList()
      .map((t) => t.name)
      .sort();
    expect(names).toEqual(
      [
        ...LEGACY_TOOL_NAMES,
        ...PHASE_1_6_TASK_TOOL_NAMES,
        ...PHASE_1_6D_TOOL_NAMES,
        ...PHASE_1_6F_TOOL_NAMES,
        ...T14879_TOOL_NAMES,
        'cleo_tasks_claim_show',
        'cleo_admin_tool_tree',
        'cleo_memory_decision_get',
        'cleo_nexus_impact',
        'cleo_session_board',
        'cleo_tools_adapter_capabilities',
        'cleo_session_job_list',
        'cleo_session_job_hold',
        'cleo_session_job_release',
        // T15642: standing lead directives.
        'cleo_session_directive_list',
        'cleo_session_directive_add',
        'cleo_session_directive_replace',
        'cleo_session_directive_retire',
        // T16332: goal reads.
        'cleo_goal_list',
        'cleo_goal_status',
        'cleo_goal_progress',
        'cleo_goal_draft_show',
      ].sort(),
    );
    expect(names).toHaveLength(91);
  });

  it('Phase 1.6d gate tools publish their real input schemas (not empty objects)', () => {
    const tools = new Map(buildToolsList().map((t) => [t.name, t]));
    expect(tools.get('cleo_check_gate_set')?.inputSchema.required).toEqual(['taskId']);
    expect(Object.keys(tools.get('cleo_check_gate_set')?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['taskId', 'gate', 'value', 'evidence', 'all', 'reset', 'criterion']),
    );
    for (const name of ['cleo_pipeline_stage_gate_pass', 'cleo_pipeline_stage_gate_fail']) {
      expect(tools.get(name)?.inputSchema.required).toEqual(['taskId', 'gateName']);
    }
    expect(tools.get('cleo_pipeline_stage_gate_fail')?.inputSchema.properties.reason).toBeDefined();
    expect(tools.get('cleo_pipeline_stage_gate_pass')?.inputSchema.properties.notes).toBeDefined();
    expect(tools.get('cleo_pipeline_stage_status')?.inputSchema.required).toEqual(['epicId']);
    expect(tools.get('cleo_tasks_depends')?.inputSchema.properties.direction?.enum).toEqual([
      'upstream',
      'downstream',
      'both',
    ]);
  });

  it('tool names are unique and MCP-safe (zero drift between ops and names)', () => {
    const names = buildToolsList().map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  it('only tasks.delete and pipeline.stage.reset are approval-gated', () => {
    const gated = exposedOperations()
      .filter((op) => op.mcpApprovalRequired === true)
      .map((op) => operationToToolName(op));
    expect(gated.sort()).toEqual(['cleo_pipeline_stage_reset', 'cleo_tasks_delete']);
  });

  it('tools/list never lists an approval-gated op (stdio cannot carry a confirm ticket)', () => {
    const names = buildToolsList().map((t) => t.name);
    expect(names).not.toContain('cleo_tasks_delete');
    for (const op of stdioOperations()) expect(op.mcpApprovalRequired).not.toBe(true);
    // The registry still exposes it, so cleo-rpc can serve it behind a signed ticket.
    expect(exposedOperations().map((o) => operationToToolName(o))).toContain('cleo_tasks_delete');
  });

  it('never exposes secret-bearing entity domains', () => {
    for (const op of exposedOperations()) {
      expect(['account', 'provider', 'model', 'profile']).not.toContain(op.domain);
    }
  });

  it('each tool carries a description + an object inputSchema', () => {
    for (const tool of buildToolsList()) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe('object');
      expect(typeof tool.inputSchema.properties).toBe('object');
    }
  });

  it('propose.list surfaces its `limit` param in the inputSchema', () => {
    const tool = buildToolsList().find((t) => t.name === 'cleo_sentient_propose_list');
    expect(tool?.inputSchema.properties.limit).toBeDefined();
  });

  it('tasks.add surfaces its `idempotencyKey` param in the inputSchema (T14871)', () => {
    const tool = buildToolsList().find((t) => t.name === 'cleo_tasks_add');
    expect(tool?.inputSchema.properties.idempotencyKey?.type).toBe('string');
  });
});

describe('R3-T4 MCP tool-name mapping', () => {
  it('round-trips every exposed op name → key → op', () => {
    const exposed = exposedOperations();
    for (const op of exposed) {
      const name = operationToToolName(op);
      const key = toolNameToOperationKey(name, exposed);
      expect(key).toEqual({ domain: op.domain, operation: op.operation });
    }
  });

  it('reproduces the historical names exactly', () => {
    expect(operationToToolName({ domain: 'sentient', operation: 'status' })).toBe(
      'cleo_sentient_status',
    );
    expect(operationToToolName({ domain: 'sentient', operation: 'propose.list' })).toBe(
      'cleo_sentient_propose_list',
    );
    expect(operationToToolName({ domain: 'sentient', operation: 'propose.enable' })).toBe(
      'cleo_sentient_propose_enable',
    );
  });

  it('rejects an unknown tool name', () => {
    expect(toolNameToOperationKey('cleo_unknown_tool', exposedOperations())).toBeUndefined();
  });
});

describe('R3-T4 MCP tools/call — gateway routing', () => {
  /** A fake gateway handler that records the request and echoes a success envelope. */
  it('routes a project goal read without adding an identity (T16416)', async () => {
    const { handler, calls } = fakeHandler();
    expect((await callTool(handler, 'cleo_goal_list', { slug: 'ship-a' })).isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      gateway: 'query',
      domain: 'goal',
      operation: 'list',
      params: { slug: 'ship-a' },
    });
    expect(calls[0]).not.toHaveProperty('sessionId');
  });

  function fakeHandler(): { handler: GatewayHandler; calls: DispatchRequest[] } {
    const calls: DispatchRequest[] = [];
    const handler: GatewayHandler = {
      handle(req: DispatchRequest): Promise<DispatchResponse> {
        calls.push(req);
        return Promise.resolve({
          meta: {
            gateway: req.gateway,
            domain: req.domain,
            operation: req.operation,
            timestamp: '2026-05-31T00:00:00.000Z',
            duration_ms: 1,
            source: req.source,
            requestId: req.requestId,
          },
          success: true,
          data: { ok: true },
        });
      },
    };
    return { handler, calls };
  }

  it('T16528 keeps the first stdio tool response aligned after notifications', async () => {
    const { handler, calls } = fakeHandler();
    const input = new PassThrough();
    const output = new PassThrough();
    let wire = '';
    output.on('data', (chunk) => {
      wire += chunk;
    });
    startMcpServer(handler, { input, output, exitOnClose: false });
    const send = (frame: object) =>
      input.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    send({ method: 'initialize', id: 0 });
    send({ method: 'notifications/initialized' });
    send({ method: 'notifications/unknown' });
    send({ method: 'tools/call', params: { name: 'cleo_tasks_add' } });
    send({
      method: 'tools/call',
      id: 'board',
      params: { name: 'cleo_session_board', arguments: { resume: true } },
    });
    await setImmediate();
    send({ method: 'unknown', id: 2 });
    await setImmediate();
    input.write('null\n');
    input.end();
    await setImmediate();
    const frames = wire
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(frames).toMatchObject([
      { id: 0, result: { serverInfo: expect.any(Object) } },
      { id: 'board', result: { content: expect.any(Array) } },
      { id: 2, error: { code: -32601 } },
      { id: null, error: { code: -32600 } },
    ]);
    expect(calls).toHaveLength(1);
  });

  it('T15722 exposes decision lookup locally and preserves the requested store', async () => {
    const name = 'cleo_memory_decision_get';
    const schema = buildToolsList().find((tool) => tool.name === name)?.inputSchema;
    expect(schema?.required).toEqual(['id']);
    expect(schema?.properties).toMatchObject({ id: { type: 'string' }, scope: { type: 'string' } });
    const { CLEO_RPC_REMOTE_OPERATIONS } = await import('../cleo-rpc.js');
    expect(CLEO_RPC_REMOTE_OPERATIONS).not.toContain('memory.decision.get');

    const { handler, calls } = fakeHandler();
    const inputs = [
      { id: 'D042' },
      { id: 'D042', scope: 'project' },
      { id: 'D042', scope: 'global' },
    ];
    for (const input of inputs) {
      expect((await callTool(handler, name, input)).isError).toBeFalsy();
    }
    expect(calls).toEqual(
      inputs.map((params) =>
        expect.objectContaining({
          source: 'mcp',
          gateway: 'query',
          domain: 'memory',
          operation: 'decision.get',
          params,
        }),
      ),
    );
  });

  it('T15575 exposes only local Nexus impact and forwards CLI options to the query', async () => {
    const name = 'cleo_nexus_impact';
    const tools = buildToolsList().filter((tool) => tool.name.startsWith('cleo_nexus_'));
    expect(tools.map((tool) => tool.name)).toEqual([name]);
    expect(tools[0]?.inputSchema.required).toEqual(['symbol']);
    expect(tools[0]?.inputSchema.properties).toMatchObject({
      symbol: { type: 'string' },
      projectId: { type: 'string' },
      why: { type: 'boolean' },
      depth: { type: 'number' },
      coverageDetail: { type: 'boolean' },
      noRefresh: { type: 'boolean' },
      allowStale: { type: 'boolean' },
      requireFresh: { type: 'boolean' },
    });
    const { CLEO_RPC_REMOTE_OPERATIONS } = await import('../cleo-rpc.js');
    expect(CLEO_RPC_REMOTE_OPERATIONS).not.toContain('nexus.impact');
    const { handler, calls } = fakeHandler();
    const params = {
      symbol: 'src/work.ts::deliver',
      projectId: 'fixture',
      why: true,
      depth: 2,
      coverageDetail: true,
      noRefresh: true,
      allowStale: false,
      requireFresh: true,
    };
    expect((await callTool(handler, name, params)).isError).toBeFalsy();
    expect(calls).toEqual([
      expect.objectContaining({
        source: 'mcp',
        gateway: 'query',
        domain: 'nexus',
        operation: 'impact',
        params,
      }),
    ]);
  });

  it('T15480 exposes host capability reads only on local MCP and forwards compact mode', async () => {
    const name = 'cleo_tools_adapter_capabilities';
    const schema = buildToolsList().find((tool) => tool.name === name)?.inputSchema;
    expect(schema?.required).toEqual(['id']);
    expect(schema?.properties).toMatchObject({
      id: { type: 'string' },
      compact: { type: 'boolean' },
    });
    const { CLEO_RPC_REMOTE_OPERATIONS } = await import('../cleo-rpc.js');
    expect(CLEO_RPC_REMOTE_OPERATIONS).not.toContain('tools.adapter.capabilities');
    const { handler, calls } = fakeHandler();
    const params = { id: 'orca', compact: true };
    expect((await callTool(handler, name, params)).isError).toBeFalsy();
    expect(calls).toEqual([
      expect.objectContaining({
        source: 'mcp',
        gateway: 'query',
        domain: 'tools',
        operation: 'adapter.capabilities',
        params,
      }),
    ]);
  });

  it('advertises and forwards task note selection through the same query', async () => {
    const tool = buildToolsList().find((t) => t.name === 'cleo_tasks_show');
    expect(tool?.inputSchema.properties).toMatchObject({
      recentNotes: { type: 'number' },
      beforeNote: { type: 'number' },
    });
    const { handler, calls } = fakeHandler();
    const params = { taskId: 'T1', recentNotes: 3, beforeNote: 7 };
    const result = await callTool(handler, 'cleo_tasks_show', params);
    expect(result.isError).toBeFalsy();
    expect(calls[0]).toMatchObject({
      gateway: 'query',
      domain: 'tasks',
      operation: 'show',
      params,
    });
  });

  it('routes selector-free board reads and both cursors through a query (T15277)', async () => {
    const { handler, calls } = fakeHandler();
    const params = { cursor: 'task', gitCursor: 'git', limit: 4, prs: false, mbx: false };
    const queries = [
      {},
      params,
      { ...params, compact: true },
      { cursor: 'task', gitPage: false },
      { jobs: true, limit: 5, cursor: 'jobs-page' },
      { lead: true, mbx: false, cursor: 'lead.' + 'x'.repeat(43) },
    ];
    for (const args of queries) {
      const result = await callTool(handler, 'cleo_session_board', args);
      expect(result.isError).toBeFalsy();
    }
    expect(calls).toEqual(
      queries.map((params) =>
        expect.objectContaining({
          source: 'mcp',
          gateway: 'query',
          domain: 'session',
          operation: 'board',
          params,
        }),
      ),
    );
  });

  it('maps tools/call → source:mcp DispatchRequest through the handler', async () => {
    const { handler, calls } = fakeHandler();
    const result = await callTool(handler, 'cleo_sentient_propose_list', { limit: 5 });

    expect(calls).toHaveLength(1);
    expect(calls[0].source).toBe('mcp');
    expect(calls[0].gateway).toBe('query');
    expect(calls[0].domain).toBe('sentient');
    expect(calls[0].operation).toBe('propose.list');
    expect(calls[0].params).toEqual({ limit: 5 });
    expect(result.isError).toBeUndefined();
    // The LAFS envelope is serialized as the text content.
    const payload = JSON.parse(result.content[0].text) as DispatchResponse;
    expect(payload.success).toBe(true);
  });

  it('a failed tool result always shows error.retryable and error.fix (T14867)', async () => {
    const handler: GatewayHandler = {
      handle: (req: DispatchRequest): Promise<DispatchResponse> =>
        Promise.resolve({
          meta: {
            gateway: req.gateway,
            domain: req.domain,
            operation: req.operation,
            timestamp: '2026-12-13T00:00:00.000Z',
            duration_ms: 1,
            source: req.source,
            requestId: req.requestId,
          },
          success: false,
          error: { code: 'E_NOT_FOUND', exitCode: 4, message: 'Task T1 not found' },
        }),
    };
    const result = await callTool(handler, 'cleo_tasks_show', { taskId: 'T1' });
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text) as DispatchResponse;
    expect(payload.error).toMatchObject({ code: 'E_NOT_FOUND', retryable: false, fix: null });
  });

  it('routes a mutate tool with the correct gateway', async () => {
    const { handler, calls } = fakeHandler();
    await callTool(handler, 'cleo_sentient_propose_enable', {});
    expect(calls[0].gateway).toBe('mutate');
    expect(calls[0].operation).toBe('propose.enable');
  });

  it('refuses an approval-gated tool over stdio and never reaches the gateway', async () => {
    const { handler, calls } = fakeHandler();
    const result = await callTool(handler, 'cleo_tasks_delete', {
      taskId: 'T1',
      force: true,
      cascade: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('requires approval');
    expect(result.content[0].text).toContain('cleo_tasks_delete');
    expect(calls).toHaveLength(0);
  });

  it('every approval-gated exposed op is refused by callTool', async () => {
    const { handler, calls } = fakeHandler();
    const gated = exposedOperations().filter((op) => op.mcpApprovalRequired === true);
    expect(gated.length).toBeGreaterThan(0);
    for (const op of gated) {
      const result = await callTool(handler, operationToToolName(op), {});
      expect(result.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it('still routes a non-gated Phase 1.6 write over stdio', async () => {
    const { handler, calls } = fakeHandler();
    const result = await callTool(handler, 'cleo_tasks_cancel', { taskId: 'T1' });
    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].operation).toBe('cancel');
  });

  it('renders an unknown tool as an MCP error result (no process.exit)', async () => {
    const { handler, calls } = fakeHandler();
    const result = await callTool(handler, 'cleo_not_a_tool', {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Unknown tool');
    expect(calls).toHaveLength(0);
  });

  it('surfaces a thrown handler error as an MCP error result', async () => {
    const handler: GatewayHandler = {
      handle: () => Promise.reject(new Error('boom')),
    };
    const result = await callTool(handler, 'cleo_sentient_status', {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('boom');
  });
});
