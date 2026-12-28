/**
 * CLI workgraph command group — PM-Core V2 WorkGraph operations.
 *
 * Thin CLI wrappers over @cleocode/core workGraph exports. All business
 * logic lives in packages/core/src/workgraph/.
 *
 * @saga T10538 — SG-PM-CORE-V2
 * @see packages/core/src/workgraph/
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { defineCommand, showUsage } from '../lib/define-cli-command.js';

const validateCommand = defineCommand({
  meta: {
    name: 'validate',
    description: 'Validate a WorkGraph scaffold JSON payload (dry-run)',
  },
  args: {
    file: {
      type: 'positional',
      description: 'Path to scaffold JSON file',
      required: true,
    },
  },
  async run({ args }) {
    const { validateWorkGraphScaffold } = await import('@cleocode/core/workgraph');
    const { cliOutput } = await import('../renderers/index.js');
    const filePath = resolve(String(args.file));
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf-8');
    } catch {
      cliOutput(
        { error: `Cannot read file: ${filePath}` },
        { command: 'workgraph', operation: 'validate' },
      );
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      cliOutput(
        { error: `Invalid JSON in ${filePath}` },
        { command: 'workgraph', operation: 'validate' },
      );
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = validateWorkGraphScaffold(payload as any);
    cliOutput(result, { command: 'workgraph', operation: 'validate' });
  },
});

const applyCommand = defineCommand({
  meta: {
    name: 'apply',
    description: 'Atomically apply a WorkGraph scaffold to the task database',
  },
  args: {
    file: {
      type: 'positional',
      description: 'Path to scaffold JSON file',
      required: true,
    },
    'dry-run': {
      type: 'boolean',
      description: 'Validate only, do not write to the database',
      required: false,
    },
  },
  async run({ args }) {
    const { applyWorkGraphScaffold } = await import('@cleocode/core/workgraph');
    const { cliOutput } = await import('../renderers/index.js');
    const filePath = resolve(String(args.file));
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf-8');
    } catch {
      cliOutput(
        { error: `Cannot read file: ${filePath}` },
        { command: 'workgraph', operation: 'apply' },
      );
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw);
    } catch {
      cliOutput(
        { error: `Invalid JSON in ${filePath}` },
        { command: 'workgraph', operation: 'apply' },
      );
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await applyWorkGraphScaffold({ ...payload, apply: !args['dry-run'] } as any);
    cliOutput(result, { command: 'workgraph', operation: 'apply' });
  },
});

const planCommand = defineCommand({
  meta: {
    name: 'plan',
    description: 'Generate a planning doc from a Saga WorkGraph',
  },
  args: {
    sagaId: {
      type: 'positional',
      description: 'Saga task ID to generate the plan for',
      required: true,
    },
    audience: {
      type: 'string',
      description: 'Audience: agent (compact) or maintainer (prose)',
      required: false,
      default: 'maintainer',
    },
  },
  async run({ args }) {
    const { generatePlanningDoc } = await import('@cleocode/core/workgraph');
    const { getProjectRoot } = await import('@cleocode/core');
    const { cliOutput } = await import('../renderers/index.js');
    const projectRoot = getProjectRoot();
    const audience = String(args.audience) === 'agent' ? 'agent' : 'maintainer';
    const result = await generatePlanningDoc(projectRoot, {
      sagaId: String(args.sagaId),
      audience: audience as 'agent' | 'maintainer',
    });
    cliOutput(result, { command: 'workgraph', operation: 'plan' });
  },
});

const structureCommand = defineCommand({
  meta: {
    name: 'structure',
    description: 'Validate WorkGraph structure (cycles, depth violations, orphans)',
  },
  async run() {
    const { validateWorkGraphStructure } = await import('@cleocode/core/workgraph');
    const { taskList } = await import('@cleocode/core/internal');
    const { getProjectRoot } = await import('@cleocode/core');
    const { cliOutput } = await import('../renderers/index.js');
    const projectRoot = getProjectRoot();
    const listResult = await taskList(projectRoot, { limit: 5000 });
    const tasks = listResult.success ? (listResult.data?.tasks ?? []) : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nodes = (tasks as any[]).map((t: any) => ({
      id: String(t.id ?? ''),
      type: (t.type ?? 'task') as 'saga' | 'epic' | 'task' | 'subtask',
      parentId: (t.parentId as string | null) ?? null,
      phase: (t.phase as string | null) ?? null,
    }));
    const result = validateWorkGraphStructure(nodes, {});
    cliOutput(result, { command: 'workgraph', operation: 'structure' });
  },
});

/**
 * cleo workgraph status — one-shot saga-to-saga workgraph dashboard.
 *
 * Prints every non-terminal Saga in canonical rank order with its rollup
 * progress (done/total tasks, completion %). This is the tracking checklist —
 * a Saga is DONE when its rollup hits 100%.
 *
 * Business logic lives in {@link CANONICAL_SAGA_ORDER} (core/src/sagas/next.ts)
 * and {@link sagaRollup} (core/src/sagas/rollup.ts). The scripts/workgraph-status.mjs
 * script was deleted in T11493 in favour of this command.
 *
 * @task T11493 — E1-SAGA-RESOLVE
 * @saga T11492 — SG-AUTOPILOT
 */
const statusCommand = defineCommand({
  meta: {
    name: 'status',
    description: 'One-shot saga-to-saga workgraph dashboard (tracking checklist)',
  },
  async run() {
    const { sagas, getProjectRoot } = await import('@cleocode/core');
    const { cliOutput } = await import('../renderers/index.js');
    const projectRoot = getProjectRoot();

    // Fetch all saga rows.
    const listResult = await sagas.sagaList(projectRoot);
    if (!listResult.success) {
      cliOutput(listResult, { command: 'workgraph', operation: 'workgraph.status' });
      return;
    }

    const allSagas = listResult.data?.sagas ?? [];
    const sagaMap = new Map(
      allSagas.map((s) => [s.id, s as { id: string; title?: string; status?: string }]),
    );

    const TERMINAL = new Set(['done', 'cancelled', 'deleted', 'archived', 'completed']);

    // Build rows in canonical order.
    const rows: Array<{
      rank: number;
      sagaId: string;
      status: string;
      completionPct: number;
      done: number;
      total: number;
      label: string;
    }> = [];

    for (let i = 0; i < sagas.CANONICAL_SAGA_ORDER.length; i++) {
      const [id, label] = sagas.CANONICAL_SAGA_ORDER[i];
      const saga = sagaMap.get(id);
      if (!saga) continue;
      const status = saga.status ?? 'pending';
      const rollupResult = await sagas.sagaRollup(projectRoot, { sagaId: id });
      const rollup = rollupResult.success
        ? (rollupResult.data as { total?: number; done?: number; completionPct?: number })
        : { total: 0, done: 0, completionPct: 0 };
      rows.push({
        rank: i + 1,
        sagaId: id,
        status,
        completionPct: rollup.completionPct ?? 0,
        done: rollup.done ?? 0,
        total: rollup.total ?? 0,
        label: TERMINAL.has(status) ? `${label} ✓` : label,
      });
    }

    cliOutput(
      {
        rows,
        total: rows.length,
        activeSagaCount: rows.filter((r) => !TERMINAL.has(r.status)).length,
      },
      { command: 'workgraph', operation: 'workgraph.status' },
    );
  },
});

const rootId = { type: 'positional', description: 'Root task ID', required: true } as const;

const rollupCommand = defineCommand({
  meta: {
    name: 'rollup',
    description: 'Count direct children and all descendants by status and type',
  },
  args: {
    rootId,
    'expected-direct-rollup': {
      type: 'string',
      description: 'Expected direct counts as JSON to detect stale projections',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'tasks',
      'rollup',
      { rootId: args.rootId, expectedDirectRollup: args['expected-direct-rollup'] },
      { command: 'workgraph rollup', operation: 'tasks.rollup' },
    );
  },
});

const frontierCommand = defineCommand({
  meta: { name: 'frontier', description: 'List ready and blocked descendants' },
  args: {
    rootId,
    role: { type: 'string', description: 'Filter by task kind, e.g. work or bug' },
    limit: { type: 'string', description: 'Tasks per page (default 20, maximum 500)' },
    cursor: { type: 'string', description: 'Use pageInfo.nextCursor with the same root and role' },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'tasks',
      'frontier',
      {
        rootId: args.rootId,
        role: args.role,
        limit: args.limit === undefined ? undefined : Number(args.limit),
        cursor: args.cursor,
      },
      { command: 'workgraph frontier', operation: 'tasks.frontier' },
    );
  },
});

const completionCommand = defineCommand({
  meta: { name: 'completion', description: 'Evaluate task readiness without completing the task' },
  args: {
    taskId: { type: 'positional', description: 'Task ID', required: true },
    'include-context': { type: 'boolean', description: 'Include audit events' },
    limit: { type: 'string', description: 'Maximum events with --include-context' },
    since: { type: 'string', description: 'Earliest ISO timestamp with --include-context' },
    'relation-depth': {
      type: 'string',
      description: 'Related task depth with --include-context (0 for this task only)',
    },
  },
  async run({ args }) {
    const depth = args['relation-depth'];
    await dispatchFromCli(
      'query',
      'tasks',
      'completion.evaluate',
      {
        taskId: args.taskId,
        includeContext: args['include-context'],
        since: args.since,
        limit: args.limit === undefined ? undefined : Number(args.limit),
        relationDepth: depth === undefined ? undefined : Number(depth),
      },
      { command: 'workgraph completion', operation: 'tasks.completion.evaluate' },
    );
  },
});

/** Root workgraph command group. */
export const workgraphCommand = defineCommand({
  meta: {
    name: 'workgraph',
    description: 'PM-Core V2 WorkGraph operations — validate, apply, plan, structure, status',
  },
  subCommands: {
    validate: validateCommand,
    apply: applyCommand,
    plan: planCommand,
    structure: structureCommand,
    status: statusCommand,
    rollup: rollupCommand,
    frontier: frontierCommand,
    completion: completionCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});
