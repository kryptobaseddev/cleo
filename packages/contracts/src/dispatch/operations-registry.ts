/**
 * Operations Registry — canonical OPERATIONS data for the CLEO dispatch layer.
 *
 * Relocated from `packages/cleo/src/dispatch/registry.ts` in T10061 /
 * T9833b (E-CLI-BOUNDARY · Saga T9831 SG-ARCH-SOLID). The data array and
 * builder helpers live here so that contracts owns the registry shape while
 * `packages/cleo/src/dispatch/registry.ts` becomes a thin re-export shim.
 *
 * @since SG-ARCH-SOLID Saga T9831 · E-CLI-BOUNDARY T9833 · T10061
 */

import { DOCS_LIFECYCLE_STATUSES } from '../operations/docs-lifecycle.js';
import { OUTPUT_CONTRACTS } from '../operations/output-contracts-data.js';
import { tasksUpdateInputContract } from '../operations/tasks.js';
import type { CanonicalDomain, Gateway, OperationDef, ParamDef, Tier } from './operation-def.js';

export type { CanonicalDomain, Gateway, OperationDef, ParamDef, Tier };

// ---------------------------------------------------------------------------
// Builder helpers
// ---------------------------------------------------------------------------

/**
 * Type-constraining builder for a single {@link OperationDef}.
 *
 * Acts as an identity function: accepts an OperationDef literal and returns
 * it unchanged. The purpose is to enforce the type at the call site so that
 * editors provide auto-complete and TypeScript catches structural errors at
 * authoring time rather than at array-level `satisfies` checks.
 */
export function defineOp(def: OperationDef): OperationDef {
  return def;
}

/**
 * Groups N {@link OperationDef} entries that share a {@link CanonicalDomain}.
 *
 * Returns the flat array of definitions — the grouping is purely a
 * documentation/authoring convenience so large domains can be broken up
 * into domain-scoped sections without changing the flat {@link OPERATIONS}
 * shape that the dispatcher consumes.
 */
export function defineDomain(_domain: CanonicalDomain, ops: OperationDef[]): OperationDef[] {
  return ops;
}

// ---------------------------------------------------------------------------
// OPERATIONS — the authoritative registry data
// ---------------------------------------------------------------------------

// Requirement commands carry JSON on the wire; the SDK validates the typed gate.
const requirementTaskParam: ParamDef = {
  name: 'taskId',
  type: 'string',
  required: true,
  description: 'Task that owns the requirement gates',
  cli: { positional: true },
};

/** The single source of truth for all operations in CLEO. */
export const OPERATIONS: OperationDef[] = [
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'req.add',
    description: 'Add a validated typed requirement gate without executing it',
    tier: 1,
    idempotent: false,
    sessionRequired: true,
    requiredParams: ['taskId', 'gate'],
    params: [
      requirementTaskParam,
      {
        name: 'gate',
        type: 'string',
        required: true,
        description: 'AcceptanceGate JSON; must include kind, description and kind-specific fields',
        cli: { flag: 'gate' },
      },
    ],
    inputSchema: {
      operation: 'tasks.req.add',
      schema: {
        type: 'object',
        required: ['taskId', 'gate'],
        additionalProperties: false,
        properties: {
          taskId: { type: 'string', minLength: 1 },
          gate: { type: 'string', minLength: 1 },
        },
      },
      examples: [
        {
          name: 'test',
          value: {
            taskId: 'T121',
            gate: '{"kind":"test","command":"node","args":["verify.mjs"],"expect":"exit0","description":"Task harness passes","req":"PARTNER-121"}',
          },
        },
      ],
    },
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'req.replace',
    description:
      'Replace a typed gate by REQ-ID or name an unnamed gate by its stored AC number. The criterion keeps its UID, ordinal and history.',
    tier: 1,
    idempotent: true,
    sessionRequired: true,
    requiredParams: ['taskId', 'req', 'gate'],
    params: [
      requirementTaskParam,
      {
        name: 'req',
        type: 'string',
        required: true,
        description: 'Existing REQ-ID or the AC number of an unnamed gate, for example AC4',
        cli: { positional: true },
      },
      {
        name: 'gate',
        type: 'string',
        required: true,
        description:
          'Replacement gate JSON. Supply a unique non-AC "req" for an unnamed gate. For a named gate, omit "req" or repeat its ID.',
        cli: { flag: 'gate' },
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description: 'Why the gate changes; required once the task is in a locked pipeline stage',
        cli: { flag: 'reason' },
      },
    ],
    inputSchema: {
      operation: 'tasks.req.replace',
      schema: {
        type: 'object',
        required: ['taskId', 'req', 'gate'],
        additionalProperties: false,
        properties: {
          taskId: { type: 'string', minLength: 1 },
          req: { type: 'string', minLength: 1 },
          gate: { type: 'string', minLength: 1 },
          reason: { type: 'string', minLength: 1 },
        },
      },
      examples: [
        {
          name: 'repo-relative test gate',
          value: {
            taskId: 'T121',
            req: 'PARTNER-121',
            gate: '{"kind":"test","command":"pnpm","args":["--filter","app","exec","vitest","run","src/a.test.ts"],"expect":"pass","description":"Task tests pass","req":"PARTNER-121"}',
            reason: 'gate pointed at a removed worktree',
          },
        },
      ],
    },
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'req.move',
    description:
      'Move one acceptance criterion to another open task as its next AC<n>, keeping its uid and history; audited on both tasks (T14200)',
    tier: 1,
    idempotent: false,
    sessionRequired: true,
    requiredParams: ['taskId', 'criterion', 'to'],
    params: [
      { ...requirementTaskParam, description: 'Task the criterion leaves' },
      {
        name: 'criterion',
        type: 'string',
        required: true,
        description: 'The criterion to move, as AC<n>',
        cli: { positional: true },
      },
      {
        name: 'to',
        type: 'string',
        required: true,
        description: 'Task that gains the criterion',
        cli: { flag: 'to' },
      },
    ],
    inputSchema: {
      operation: 'tasks.req.move',
      schema: {
        type: 'object',
        required: ['taskId', 'criterion', 'to'],
        additionalProperties: false,
        properties: {
          taskId: { type: 'string', minLength: 1 },
          criterion: { type: 'string', minLength: 1 },
          to: { type: 'string', minLength: 1 },
        },
      },
      examples: [{ name: 'move', value: { taskId: 'T121', criterion: 'AC2', to: 'T122' } }],
    },
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'req.list',
    description: 'List named typed requirement gates without executing them',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [requirementTaskParam],
    inputSchema: {
      operation: 'tasks.req.list',
      schema: {
        type: 'object',
        required: ['taskId'],
        additionalProperties: false,
        properties: { taskId: { type: 'string', minLength: 1 } },
      },
      examples: [{ name: 'task', value: { taskId: 'T121' } }],
    },
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'req.migrate.preview',
    description: 'Preview typed-gate migration proposals without writing',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      requirementTaskParam,
      {
        name: 'apply',
        type: 'boolean',
        required: false,
        description: 'Must be absent or false for preview',
      },
    ],
    inputSchema: {
      operation: 'tasks.req.migrate.preview',
      schema: {
        type: 'object',
        required: ['taskId'],
        additionalProperties: false,
        properties: { taskId: { type: 'string', minLength: 1 }, apply: { const: false } },
      },
      examples: [{ name: 'preview', value: { taskId: 'T121', apply: false } }],
    },
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'req.migrate',
    description: 'Explicitly apply validated typed-gate migration proposals',
    tier: 1,
    idempotent: false,
    sessionRequired: true,
    requiredParams: ['taskId', 'apply'],
    params: [
      requirementTaskParam,
      {
        name: 'apply',
        type: 'boolean',
        required: true,
        description: 'Must be true to apply proposals',
        cli: { flag: 'apply' },
      },
    ],
    inputSchema: {
      operation: 'tasks.req.migrate',
      schema: {
        type: 'object',
        required: ['taskId', 'apply'],
        additionalProperties: false,
        properties: { taskId: { type: 'string', minLength: 1 }, apply: { const: true } },
      },
      examples: [{ name: 'apply', value: { taskId: 'T121', apply: true } }],
    },
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'show',
    description: 'tasks.show (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'ID of the task to retrieve',
        cli: { positional: true },
      },
      {
        name: 'history',
        type: 'boolean',
        required: false,
        description: 'Include lifecycle stage history in the response',
      },
      {
        name: 'relations',
        type: 'boolean',
        required: false,
        description: 'Expand relation/doc lists while preserving compact MVI counts',
      },
      {
        name: 'recentNotes',
        type: 'number',
        required: false,
        description:
          'Return 1 to 20 recent notes in task.notePage, oldest first. Notes can be superseded.',
        cli: { flag: 'recent-notes' },
      },
      {
        name: 'beforeNote',
        type: 'number',
        required: false,
        description:
          'With recentNotes, use notePage.nextBeforeNote for older notes. For later updates, follow notePage.newer.params until absent.',
        cli: { flag: 'before-note' },
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'traverse',
    description: 'tasks.traverse (query) — WorkGraph traversal from a task root',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['rootId', 'direction'],
    params: [
      {
        name: 'rootId',
        type: 'string',
        required: true,
        description: 'Root task ID for the traversal',
        cli: { positional: true },
      },
      {
        name: 'direction',
        type: 'string',
        required: true,
        description: 'Traversal direction to project from the root task',
        enum: ['ancestors', 'descendants', 'upstream', 'downstream'],
      },
      {
        name: 'maxDepth',
        type: 'number',
        required: false,
        description: 'Maximum traversal depth to include',
      },
      {
        name: 'includeRelations',
        type: 'boolean',
        required: false,
        description: 'Include non-containment relation edges',
      },
      { name: 'cursor', type: 'string', required: false, description: 'Opaque pagination cursor' },
      { name: 'limit', type: 'number', required: false, description: 'Maximum nodes to return' },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'tree',
    description: 'tasks.tree (query) — WorkGraph containment tree projection',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['rootId'],
    params: [
      {
        name: 'rootId',
        type: 'string',
        required: true,
        description: 'Root task ID for the tree projection',
        cli: { positional: true },
      },
      {
        name: 'maxDepth',
        type: 'number',
        required: false,
        description: 'Maximum containment depth to include',
      },
      { name: 'cursor', type: 'string', required: false, description: 'Opaque pagination cursor' },
      { name: 'limit', type: 'number', required: false, description: 'Maximum nodes to return' },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'rollup',
    description: 'tasks.rollup (query) — WorkGraph direct and subtree status/type summary',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['rootId'],
    params: [
      {
        name: 'rootId',
        type: 'string',
        required: true,
        description: 'Root task ID for the rollup',
        cli: { positional: true },
      },
      {
        name: 'expectedDirectRollup',
        type: 'string',
        required: false,
        description: 'Optional serialized expected direct rollup for stale-projection diagnostics',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'frontier',
    description: 'tasks.frontier (query) — WorkGraph ready and blocked frontier under a root',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['rootId'],
    params: [
      {
        name: 'rootId',
        type: 'string',
        required: true,
        description: 'Root task ID for the frontier',
        cli: { positional: true },
      },
      {
        name: 'role',
        type: 'string',
        required: false,
        description: 'Optional task kind filter (stored role, e.g. work or bug)',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Tasks per page (default 20, maximum 500)',
      },
      {
        name: 'cursor',
        type: 'string',
        required: false,
        description: 'Use pageInfo.nextCursor with the same root and role',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'workgraph.audit',
    description:
      'tasks.workgraph.audit (query) — aggregate WorkGraph hierarchy/traversal/frontier/rollup diagnostics',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['rootId'],
    params: [
      {
        name: 'rootId',
        type: 'string',
        required: true,
        description: 'Root task ID for the WorkGraph audit',
        cli: { positional: true },
      },
      {
        name: 'maxDepth',
        type: 'number',
        required: false,
        description: 'Maximum descendant depth to include in audit projections',
      },
      {
        name: 'includeRelations',
        type: 'boolean',
        required: false,
        description: 'Include relation-edge diagnostics in the audit result',
      },
      { name: 'cursor', type: 'string', required: false, description: 'Opaque pagination cursor' },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum nodes to return in paginated audit projections',
      },
    ] satisfies ParamDef[],
  },
  // T11785 (epic T11556 · E1-GATEWAY-CRUD) — the FIRST streaming task op. Served
  // as `GET /v1/tasks/subscribe` → a `text/event-stream` body of
  // `GatewayStreamEvent` frames (task/board created/updated/deleted lifecycle
  // events), scoped to an optional saga/parent root. Studio's interactive Kanban
  // (T11929) and the Pi-TUI board consume it for live updates. The default
  // source ships a bounded heartbeat producer (stream-sources.ts); the daemon
  // injects its real origin-tailing source via `registerStreamSource`.
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'subscribe',
    description:
      'tasks.subscribe (query, streaming) — SSE stream of task/board lifecycle events (created/updated/deleted), optionally scoped to a saga/parent root',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    streaming: true,
    requiredParams: [],
    params: [
      {
        name: 'root',
        type: 'string',
        required: false,
        description:
          'Optional saga/parent task ID to scope the event stream to (omit for the whole board)',
      },
      {
        name: 'ticks',
        type: 'number',
        required: false,
        description:
          'Maximum number of event frames to emit before the terminal `done` frame (default: open-ended until client disconnect)',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'list',
    description: 'tasks.list (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'includeArchive',
        type: 'boolean',
        required: false,
        description: 'Include archived rows under the same filters',
        cli: { flag: 'include-archive' },
      },
      { name: 'parent', type: 'string', required: false, description: 'Filter by parent task ID' },
      { name: 'status', type: 'string', required: false, description: 'Filter by task status' },
      { name: 'priority', type: 'string', required: false, description: 'Filter by task priority' },
      { name: 'type', type: 'string', required: false, description: 'Filter by task type' },
      {
        name: 'severity',
        type: 'string',
        required: false,
        description: 'Filter by severity axis (P0|P1|P2|P3); invalid values are rejected',
      },
      {
        name: 'kind',
        type: 'string',
        required: false,
        description:
          'Filter by kind axis (work|research|experiment|bug|spike|release); invalid values are rejected',
      },
      { name: 'phase', type: 'string', required: false, description: 'Filter by task phase' },
      { name: 'label', type: 'string', required: false, description: 'Filter by task label' },
      {
        name: 'children',
        type: 'boolean',
        required: false,
        description:
          'DEPRECATED (no effect; slated for removal in a future major): --parent already returns DIRECT children only, for every parent type including sagas. Do not use.',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description:
          'Maximum number of tasks to return (default 10). --all or --limit 0 returns every match.',
      },
      {
        name: 'offset',
        type: 'number',
        required: false,
        description: 'Number of filtered tasks to skip',
      },
      {
        name: 'compact',
        type: 'boolean',
        required: false,
        description: 'Deprecated: request compact task rows for compatibility',
      },
    ],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'find',
    description:
      'Search tasks. Supply query, id, or a filter (status, kind, label, parent or urgent=true).',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'query',
        type: 'string',
        required: false,
        description: 'Search text or a full task ID',
        cli: { positional: true },
      },
      {
        name: 'id',
        type: 'string',
        required: false,
        description: 'Case-insensitive ID fragment',
      },
      {
        name: 'exact',
        type: 'boolean',
        required: false,
        description: 'Exact, case-sensitive title. Excludes fuzzy and non-title fields.',
      },
      {
        name: 'fuzzy',
        type: 'boolean',
        required: false,
        description: 'Also match character subsequences',
      },
      {
        name: 'field',
        type: 'string',
        required: false,
        description: 'Search one field (default title and description)',
        enum: ['title', 'description', 'notes', 'id'],
        cli: { flag: 'in' },
      },
      { name: 'status', type: 'string', required: false, description: 'Filter by task status' },
      { name: 'kind', type: 'string', required: false, description: 'Filter by task kind' },
      { name: 'label', type: 'string', required: false, description: 'Require this label' },
      {
        name: 'parent',
        type: 'string',
        required: false,
        description: 'Direct children of a task or saga ID',
      },
      {
        name: 'urgent',
        type: 'boolean',
        required: false,
        description: 'Critical/high priority or P0/P1 severity',
      },
      {
        name: 'openOnly',
        type: 'boolean',
        required: false,
        description:
          'Hide terminal tasks unless matching ID, exact title or status. CLI default unless --all.',
      },
      {
        name: 'includeArchive',
        type: 'boolean',
        required: false,
        description: 'Include archived tasks even with openOnly',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum matches (default 20, 0 for all)',
      },
      { name: 'offset', type: 'number', required: false, description: 'Skip this many matches' },
      {
        name: 'fields',
        type: 'string',
        required: false,
        description: 'Return only these comma-separated row fields',
      },
      {
        name: 'verbose',
        type: 'boolean',
        required: false,
        description: 'Request full task records',
      },
    ],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'blockers',
    description: 'tasks.blockers (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'depends',
    description: 'tasks.depends (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description: 'Task to analyze (omit with action overview|cycles)',
      },
      {
        name: 'direction',
        type: 'string',
        required: false,
        description: 'Dependency direction (default both)',
        enum: ['upstream', 'downstream', 'both'],
      },
      {
        name: 'tree',
        type: 'boolean',
        required: false,
        description: 'Return the transitive dependency tree',
      },
      {
        name: 'action',
        type: 'string',
        required: false,
        description: 'Project-wide analysis instead of one task',
        enum: ['overview', 'cycles'],
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'deps.validate',
    description:
      'tasks.deps.validate (query) — validate dependency graph integrity for an epic or all tasks',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'epicId',
        type: 'string',
        required: false,
        description: 'Scope validation to direct children of this epic (optional)',
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: "Which tasks to include: 'all', 'open', or 'critical' (default: 'all')",
      },
    ],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'deps.tree',
    description:
      'tasks.deps.tree (query) — render dependency tree for an epic in text, mermaid, or json format',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['epicId'],
    params: [
      {
        name: 'epicId',
        type: 'string',
        required: true,
        description: 'Epic ID to visualize (required)',
      },
      {
        name: 'format',
        type: 'string',
        required: false,
        description: "Output format: 'text', 'mermaid', or 'json' (default: 'text')",
      },
    ],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'analyze',
    description: 'tasks.analyze (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'impact',
    description:
      'tasks.impact (query) — predict downstream effects of a free-text change description using keyword matching and reverse dependency graph traversal',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['change'],
    params: [
      {
        name: 'change',
        type: 'string',
        required: true,
        description:
          'Free-text description of the proposed change (e.g. "Modify authentication flow")',
      },
      {
        name: 'matchLimit',
        type: 'number',
        required: false,
        description: 'Maximum number of seed tasks to match by keyword (default: 5)',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'next',
    description: 'tasks.next (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'plan',
    description:
      'Composite planning view with in-progress epics, ready tasks, blocked tasks, and open bugs (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'plans',
    description:
      'tasks.plans (query) — open plans with state, progress, people, next step and goal, or the plans a task id, slug or words name',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'query',
        type: 'string',
        required: false,
        description: 'Task id, slug or plain words; every open plan without it',
        cli: { positional: true },
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'completion.list',
    description: 'tasks.completion.list (query) — list typed completion criteria results',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID to list completion criteria for',
        cli: { positional: true },
      },
      {
        name: 'status',
        type: 'string',
        required: false,
        description: 'Optional criterion status filter',
        enum: ['satisfied', 'unsatisfied', 'waived', 'replaced'],
      },
      {
        name: 'kind',
        type: 'string',
        required: false,
        description: 'Optional criterion kind filter',
        enum: ['text', 'evidence_bound', 'child_task'],
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'completion.evaluate',
    description:
      'tasks.completion.evaluate (query) — evaluate completion readiness with typed AC results',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID to evaluate completion readiness for',
        cli: { positional: true },
      },
      {
        name: 'includeContext',
        type: 'boolean',
        required: false,
        description: 'Include bounded audit context pack',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum audit context events when context is included',
      },
      {
        name: 'since',
        type: 'string',
        required: false,
        description: 'Lower ISO timestamp bound for audit context',
      },
      {
        name: 'relationDepth',
        type: 'number',
        required: false,
        description: 'Related-task audit context depth',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'completion.explain',
    description: 'tasks.completion.explain (query) — explain completion blockers and stale state',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID to explain completion readiness for',
        cli: { positional: true },
      },
      {
        name: 'includeContext',
        type: 'boolean',
        required: false,
        description: 'Include bounded audit context pack',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum audit context events when context is included',
      },
      {
        name: 'since',
        type: 'string',
        required: false,
        description: 'Lower ISO timestamp bound for audit context',
      },
      {
        name: 'relationDepth',
        type: 'number',
        required: false,
        description: 'Related-task audit context depth',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'projection.repair',
    description:
      'tasks.projection.repair (mutate) — repair stale completion projection state with typed errors',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID whose completion projection should be repaired',
        cli: { positional: true },
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Preview repair actions without writing projection state',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'relates',
    description: 'tasks.relates (query) — absorbs relates.find via mode param',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        name: 'direction',
        type: 'string',
        required: false,
        description: 'Relation direction: out (from taskId), in (to taskId) or both (default)',
        enum: ['out', 'in', 'both'],
      },
      {
        name: 'type',
        type: 'string',
        required: false,
        description: 'Only return relations of this type',
      },
      {
        name: 'includeDependencies',
        type: 'boolean',
        required: false,
        description: 'Also include depends edges',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'complexity.estimate',
    description: 'tasks.complexity.estimate (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query' as const,
    domain: 'tasks' as const,
    operation: 'history',
    description:
      'Show task work history; with taskId, the task audit trail; with ranking, who changed its priority/severity/kind/depends and why (T12693)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'taskId', type: 'string', required: false, description: 'Task to show history for' },
      { name: 'limit', type: 'number', required: false, description: 'Maximum entries' },
      {
        name: 'ranking',
        type: 'boolean',
        required: false,
        description: 'Only ranking-input changes (actor, session, reason, before/after)',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'current',
    description: 'tasks.current (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
    mcpExposed: true,
  },
  // Label operations (dispatch migration)
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'label.list',
    description: 'List all labels with task counts',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'status',
    description: 'Show current or selected session status without rebinding',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'sessionId',
        type: 'string',
        required: false,
        description: 'Session ID to inspect',
        cli: { flag: 'session' },
      },
    ],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'list',
    description: 'session.list (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'status', type: 'string', required: false, description: 'Filter by session status' },
      {
        name: 'active',
        type: 'boolean',
        required: false,
        description: 'Legacy active-session filter',
      },
      { name: 'limit', type: 'number', required: false, description: 'Maximum sessions to return' },
      {
        name: 'offset',
        type: 'number',
        required: false,
        description: 'Skip this many sessions before returning results',
      },
    ],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'show',
    description: 'session.show (query) — absorbs debrief.show via include param',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['sessionId'],
    params: [
      { name: 'sessionId', type: 'string', required: true, description: 'Session id to show' },
      {
        name: 'include',
        type: 'string',
        required: false,
        description: "Set to 'debrief' for the debrief instead of the raw session",
      },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'decision.log',
    description: 'session.decision.log (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'context.drift',
    description: 'session.context.drift (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'handoff.show',
    description:
      'session.handoff.show - Show handoff data from the most recent ended session (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'scope', type: 'string', required: false, description: "'global' or 'epic:<id>'" },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'job.list',
    description:
      'Inspect local registered jobs, process state and restart holds. Use id for one job.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'id', type: 'string', required: false, description: 'Registered job id' },
      {
        name: 'gone',
        type: 'boolean',
        required: false,
        description: 'Only jobs whose process is gone, including held jobs',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'directive.list',
    description:
      'List standing lead directives and the STOPs and HOLDs in task notes with their state: current, superseded or retired. Read only.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'taskId', type: 'string', required: false, description: 'Only this root task' },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'board',
    description:
      'Resume or continue any project. First call with only lead=true. Check the current lead, saved next steps, holds and review order. For a separate task list, omit lead. Read only. No IDs required.',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'state',
        type: 'string',
        required: false,
        enum: ['active', 'paused', 'waiting-on-owner', 'blocked', 'ready', 'proposed'],
        description: 'Filter the task page by board state',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Page size, 1 to 500 for tasks and Git or 1 to 50 for jobs, default 50',
      },
      {
        name: 'cursor',
        type: 'string',
        required: false,
        description:
          'Continue tasks with tasks.coverage.nextCursor, read only epic rollups with epics.coverage.nextCursor or continue jobs with coverage.nextCursor',
      },
      {
        name: 'lead',
        type: 'boolean',
        required: false,
        description:
          'For lead recovery set true alone. No transfer. Add prs=true for live PRs or mbx=false offline. Retain the result and repeat the same flags with cursor=refreshCursor for a replacement on change, or cursor=recheckCursor to reject changes.',
      },
      {
        name: 'crashCheckpoint',
        type: 'boolean',
        required: false,
        description:
          'Read the saved crash checkpoint with lead=true. Only cursor may be added for previous, tasks or workers. No transfer.',
      },
      {
        name: 'resume',
        type: 'boolean',
        required: false,
        description:
          'What cleo resume prints, without session recovery: the typed lead handoff in a few KB, or the board when there is none. Use only with prs=false or mbx=false to skip a source.',
      },
      {
        name: 'workers',
        type: 'boolean',
        required: false,
        description:
          'Read active local Orca dispatches for this project, separately from registered jobs. Use alone or with the previous worker recheck cursor. Check coverage before relying on an empty list.',
      },
      {
        name: 'jobs',
        type: 'boolean',
        required: false,
        description:
          'Inspect unowned, orphaned and stale jobs only. Use with limit and cursor, without state, gitCursor or live sources.',
      },
      {
        name: 'compact',
        type: 'boolean',
        required: false,
        description:
          'Share repeated handoff text using $ref on the board or noteParts on lead checkpoints. Retain the entire result. Incompatible with jobs.',
      },
      {
        name: 'gitCursor',
        type: 'string',
        required: false,
        description: 'Continue Git rows separately with git.coverage.nextCursor',
      },
      {
        name: 'gitPage',
        type: 'boolean',
        required: false,
        description:
          'Set false to skip the separate Git page and checkout status probes. Task branch evidence remains. Omit gitCursor when false.',
      },
      {
        name: 'prs',
        type: 'boolean',
        required: false,
        description:
          'With lead, opt in to a fresh open PR head check. Otherwise read the GitHub merge queue by default. Set false to skip.',
      },
      {
        name: 'mbx',
        type: 'boolean',
        required: false,
        description: 'Read project mailbox task context by default. Set false to skip.',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'briefing.show',
    description: 'session.briefing.show - Composite session-start context (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'prs',
        type: 'boolean',
        required: false,
        description: 'Check PR states for saved actions',
      },
      { name: 'maxNextTasks', type: 'number', required: false, description: 'Cap on next tasks' },
      { name: 'maxBugs', type: 'number', required: false, description: 'Cap on bugs' },
      { name: 'maxBlocked', type: 'number', required: false, description: 'Cap on blocked tasks' },
      { name: 'maxEpics', type: 'number', required: false, description: 'Cap on epics' },
      { name: 'scope', type: 'string', required: false, description: 'Scope filter' },
      {
        name: 'strict',
        type: 'boolean',
        required: false,
        description: 'Fail on any contract violation',
      },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  // T4959: Rich debrief removed — merged into session.show via include param (T5615)
  {
    gateway: 'query',
    domain: 'session',
    operation: 'find',
    description: 'session.find (query) — lightweight session discovery',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'status', type: 'string', required: false, description: 'Filter by status' },
      { name: 'scope', type: 'string', required: false, description: 'Filter by scope' },
      {
        name: 'query',
        type: 'string',
        required: false,
        description:
          'Part of a session name or ID, or an exact agent handle or identifier. Check parentSessionId before resuming.',
      },
      { name: 'limit', type: 'number', required: false, description: 'Maximum sessions to return' },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'session',
    operation: 'lint',
    description:
      'session.lint (query) — agent-accountability harness: flag raw-md writes to canonical doc paths in a transcript (T9797)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['transcript'],
    params: [
      {
        name: 'transcript',
        type: 'string',
        required: true,
        description: 'Absolute path to the *.jsonl session transcript to lint',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'status',
    description: 'orchestrate.status (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // T11921 — gateway SSE streaming on /v1. The agent/worker/board event stream
  // the Studio Kanban (T11929) + Pi-TUI (T11936) consume as a realtime
  // transport. Served as `GET /v1/orchestrate/events` → a `text/event-stream`
  // body of `GatewayStreamEvent` frames terminated by a `done` frame, NOT as a
  // unary POST. Secrets never touch the wire — the source resolves server-side.
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'events',
    description:
      'orchestrate.events (query, streaming) — SSE stream of agent/worker/board lifecycle events',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    streaming: true,
    requiredParams: [],
    params: [
      {
        name: 'ticks',
        type: 'number',
        required: false,
        description:
          'Maximum number of event frames to emit before the terminal `done` frame (default: open-ended until client disconnect)',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'next',
    description: 'orchestrate.next (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'ready',
    description: 'orchestrate.ready (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'analyze',
    description:
      'orchestrate.analyze (query) — absorbs critical.path via mode param; Wave 7a adds mode="parallel-safety"',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'epicId',
        type: 'string',
        required: false,
        description:
          'Epic ID for standard analysis (required unless mode=critical-path or parallel-safety)',
      },
      {
        name: 'mode',
        type: 'string',
        required: false,
        description:
          'Analysis mode: omit for standard analysis, "critical-path" for CPM, "parallel-safety" for dep-graph grouping',
      },
      {
        name: 'taskIds',
        type: 'array',
        required: false,
        description:
          'Task ID list for mode="parallel-safety" — returns {parallelSafe, groups} dep-graph analysis',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'context',
    description: 'orchestrate.context (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'waves',
    description: 'orchestrate.waves (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'report',
    description:
      'orchestrate.report (query) — grouped readiness report: ready, blocked, blockedBy, gate-blocked, invalid (T10631)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['epicId'],
    params: [
      {
        name: 'epicId',
        type: 'string',
        required: true,
        description: 'Epic ID to generate the report for',
        cli: { positional: true },
      },
      {
        name: 'page',
        type: 'number',
        required: false,
        description: 'Page number for paginated output (1-indexed, default 1)',
      },
      {
        name: 'pageSize',
        type: 'number',
        required: false,
        description: 'Page size for paginated output (default 50, max 200)',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'plan',
    description: 'orchestrate.plan (query) — deterministic wave+worker plan (T889)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['epicId'],
    params: [
      {
        name: 'epicId',
        type: 'string',
        required: true,
        description: 'Epic ID to emit a plan for',
        cli: { positional: true },
      },
      {
        name: 'preferTier',
        type: 'number',
        required: false,
        description: 'Preferred resolver tier (0=project, 1=global, 2=packaged)',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'bootstrap',
    description: 'orchestrate.bootstrap (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'unblock.opportunities',
    description: 'orchestrate.unblock.opportunities (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // orchestrate.critical.path removed — merged into analyze via mode param (T5615)
  // ---------------------------------------------------------------------------
  // memory — brain.db cognitive memory (T5241 cutover)
  // ---------------------------------------------------------------------------
  // memory.show removed — use memory.fetch with single-element ids array (T5615)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'find',
    description: 'memory.find (query) — cross-table brain.db FTS5 search',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['query'],
    params: [
      { name: 'query', type: 'string', required: true, description: 'Search text' },
      {
        name: 'also',
        type: 'array',
        required: false,
        description:
          'Up to eight further wordings of the same question, such as a likely title, the technical terms, the cause or the fix. Search goes by words, so add some whenever the entry may use other words',
        cli: { flag: 'also' },
      },
      { name: 'limit', type: 'number', required: false, description: 'Maximum results' },
      { name: 'tables', type: 'array', required: false, description: 'Memory tables to search' },
      {
        name: 'includeHistory',
        type: 'boolean',
        required: false,
        description: 'Include superseded entries',
      },
      { name: 'dateStart', type: 'string', required: false, description: 'ISO date lower bound' },
      { name: 'dateEnd', type: 'string', required: false, description: 'ISO date upper bound' },
      {
        name: 'agent',
        type: 'string',
        required: false,
        description:
          'Filter results to observations produced by the named agent (T418 mental models)',
        cli: { flag: 'agent' },
      },
      { name: 'lessons', type: 'boolean', required: false, description: 'Lessons only' },
      {
        name: 'includePartial',
        type: 'boolean',
        required: false,
        description:
          'Include partial full-text matches and current project or owner lesson suggestions after stronger hits. Each fallback is marked partial.',
        cli: { flag: 'include-partial' },
      },
      {
        name: 'allowIncomplete',
        type: 'boolean',
        required: false,
        description:
          'Answer from the readable memory stores and name the others in unavailableScopes, instead of refusing partial recall',
      },
      {
        name: 'compact',
        type: 'boolean',
        required: false,
        description: 'Return each hit as id, type, title, date and its fetch command only',
      },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'timeline',
    description: 'memory.timeline (query) — chronological context around anchor',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['anchor'],
    params: [
      {
        name: 'anchor',
        type: 'string',
        required: true,
        description: 'anchor parameter',
      },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'fetch',
    description: 'memory.fetch (query) — batch fetch brain entries by IDs',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['ids'],
    params: [
      {
        name: 'ids',
        type: 'array',
        required: true,
        description: 'One or more BRAIN entry IDs, one per array item (e.g. ["O-1", "D-2"]).',
      },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  // memory.stats, memory.contradictions, memory.superseded removed — dashboard-only (T5615)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'decision.find',
    description: 'memory.decision.find (query) — search decisions in brain.db',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'query', type: 'string', required: false, description: 'Search text' },
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description: 'Decisions linked to this task',
      },
      { name: 'limit', type: 'number', required: false, description: 'Maximum results' },
      {
        name: 'includeAgentDispatch',
        type: 'boolean',
        required: false,
        description: 'Include agent-dispatch decisions',
      },
      {
        name: 'epicId',
        type: 'string',
        required: false,
        description: 'Decisions linked to this epic or a task under it (T14930)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'decision.get',
    description:
      'memory.decision.get (query) — one decision by id, with the session and agent that recorded it (the agent id is a convention, not an attestation)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      {
        name: 'id',
        type: 'string',
        required: true,
        description: 'Decision id (D###)',
        cli: { positional: true },
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Store to read: project (default) or global, the synced main brain',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'pattern.find',
    description:
      'memory.pattern.find (query) — search BRAIN pattern memory by type, impact, or keyword',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'type', type: 'string', required: false, description: 'Pattern type' },
      { name: 'impact', type: 'string', required: false, description: 'Pattern impact' },
      { name: 'query', type: 'string', required: false, description: 'Search text' },
      { name: 'minFrequency', type: 'number', required: false, description: 'Minimum frequency' },
      { name: 'limit', type: 'number', required: false, description: 'Maximum results' },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  // memory.pattern.stats removed — dashboard-only (T5615)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'learning.find',
    description:
      'memory.learning.find (query) — search BRAIN learning memory by confidence, actionability, or keyword',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'query', type: 'string', required: false, description: 'Search text' },
      { name: 'minConfidence', type: 'number', required: false, description: 'Minimum confidence' },
      {
        name: 'actionableOnly',
        type: 'boolean',
        required: false,
        description: 'Only actionable learnings',
      },
      { name: 'applicableType', type: 'string', required: false, description: 'Applicable type' },
      { name: 'limit', type: 'number', required: false, description: 'Maximum results' },
    ] satisfies ParamDef[],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  // memory.learning.stats removed — dashboard-only (T5615)
  // memory — PageIndex graph queries (T5385)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'graph.show',
    description: 'memory.graph.show (query) — get a PageIndex graph node and its edges',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['nodeId'],
    params: [
      {
        name: 'nodeId',
        type: 'string',
        required: true,
        description: 'nodeId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'graph.neighbors',
    description: 'memory.graph.neighbors (query) — get neighbor nodes from the PageIndex graph',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['nodeId'],
    params: [
      {
        name: 'nodeId',
        type: 'string',
        required: true,
        description: 'nodeId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  // memory — Graph traversal (T535)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'graph.trace',
    description:
      'memory.graph.trace (query) — BFS traversal from a seed node via recursive CTE (T535)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['nodeId'],
    params: [
      {
        name: 'nodeId',
        type: 'string',
        required: true,
        description: 'nodeId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'graph.related',
    description:
      'memory.graph.related (query) — 1-hop typed neighbours of a brain graph node (T535)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['nodeId'],
    params: [
      {
        name: 'nodeId',
        type: 'string',
        required: true,
        description: 'nodeId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'graph.context',
    description:
      'memory.graph.context (query) — 360-degree context view: node + all edges + neighbours (T535)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['nodeId'],
    params: [
      {
        name: 'nodeId',
        type: 'string',
        required: true,
        description: 'nodeId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'graph.stats',
    description: 'memory.graph.stats (query) — aggregate node and edge counts by type (T535)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // memory — Reasoning & hybrid search (T5388-T5393)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'reason.why',
    description: 'memory.reason.why (query) — causal trace through task dependency chains',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'reason.similar',
    description: 'memory.reason.similar (query) — find semantically similar brain entries',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['entryId'],
    params: [
      {
        name: 'entryId',
        type: 'string',
        required: true,
        description: 'entryId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'search.hybrid',
    description: 'memory.search.hybrid (query) — hybrid search across FTS5, vector, and graph',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['query'],
    params: [
      {
        name: 'query',
        type: 'string',
        required: true,
        description: 'query parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'stage.validate',
    description: 'pipeline.stage.validate (query) — absorbs stage.prerequisites in response',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['epicId', 'targetStage'],
    params: [
      {
        name: 'epicId',
        type: 'string',
        required: true,
        description: 'Epic (or task) whose lifecycle is checked',
      },
      {
        name: 'targetStage',
        type: 'string',
        required: true,
        description: 'Stage the epic wants to enter (prerequisites are validated)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'stage.status',
    description: 'pipeline.stage.status (query) — absorbs stage.gates via include param',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['epicId'],
    params: [
      {
        name: 'epicId',
        type: 'string',
        required: true,
        description: 'Epic (or task) whose lifecycle stage status is read',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'stage.history',
    description: 'pipeline.stage.history (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Epic or task whose stage transition history is read',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'stage.guidance',
    description:
      'pipeline.stage.guidance (query) — stage-aware LLM prompt guidance (Phase 2). Pi extensions shell out to this on before_agent_start.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'stage',
        type: 'string',
        required: false,
        description: 'Stage to fetch guidance for; defaults to the epic active stage',
      },
      {
        name: 'epicId',
        type: 'string',
        required: false,
        description: 'Epic whose active stage is used when stage is omitted',
      },
      {
        name: 'format',
        type: 'string',
        required: false,
        description: 'Guidance shape: markdown prompt (default) or json',
        enum: ['markdown', 'json'],
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  // stage.gates removed — merged into stage.status via include param (T5615)
  // stage.prerequisites removed — always returned in stage.validate response (T5615)
  // T5326: Phase management operations
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'phase.show',
    description: 'Show phase details by slug or current phase (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'phaseId',
        type: 'string',
        required: false,
        description: 'Phase slug (omit for current phase)',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'phase.list',
    description: 'List all phases with status and task counts (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // pipeline manifest query operations (T5241 — moved from memory)
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'manifest.show',
    description: 'pipeline.manifest.show (query) — get manifest entry by ID',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['entryId'],
    params: [
      {
        name: 'entryId',
        type: 'string',
        required: true,
        description: 'entryId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'manifest.list',
    description: 'pipeline.manifest.list (query) — list manifest entries with filters',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'manifest.find',
    description: 'pipeline.manifest.find (query) — search manifest entries by text',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['query'],
    params: [
      {
        name: 'query',
        type: 'string',
        required: true,
        description: 'query parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  // manifest.pending removed — merged into manifest.list via filter param (T5615)
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'manifest.stats',
    description: 'pipeline.manifest.stats (query) — manifest statistics',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'schema',
    description: 'check.schema (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['type'],
    params: [
      {
        name: 'type',
        type: 'string',
        required: true,
        description: 'Schema type to validate (todo, config, archive, log, sessions)',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'protocol',
    description: 'check.protocol (query) — absorbs all protocol.* ops via protocolType param',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'task',
    description: 'check.task (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'manifest',
    description: 'check.manifest (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'output',
    description: 'check.output (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'compliance.summary',
    description:
      'check.compliance.summary (query) — absorbs compliance.violations via detail param',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // compliance.violations removed — merged into compliance.summary via detail param (T5615)
  // test.status removed — merged into test op (T5615)
  {
    gateway: 'query',
    domain: 'check',
    operation: 'test',
    description: 'check.test (query) — combined test status and coverage via format param',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'test.coverage',
    description: 'check.test.coverage (query) — dedicated test coverage sub-op (T1434)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'coherence',
    description: 'check.coherence (query) — renamed from coherence.check (T5615)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },

  // Protocol validation operations (T5327) — protocol.consensus/contribution/decomposition/implementation/specification
  // removed — folded into check.protocol via protocolType param (T5615)

  // T14879: PR review over MCP and cleo-rpc for agents without the CLI.
  {
    gateway: 'query',
    domain: 'check',
    operation: 'review.packet',
    description:
      'check.review.packet (query) — the review packet for one task on a PR: the diff at the PR head and the task criteria, with PR prose withheld, plus its packetSha256',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['prNumber', 'taskId'],
    params: [
      { name: 'prNumber', type: 'number', required: true, description: 'PR number' },
      { name: 'taskId', type: 'string', required: true, description: 'Task id' },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'review.check',
    description:
      "check.review.check (query) — each criterion's review state on the PR's current head (met, or missing / unmet / stale with why) and whether the PR is ready",
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['prNumber', 'taskIds'],
    params: [
      { name: 'prNumber', type: 'number', required: true, description: 'PR number' },
      { name: 'taskIds', type: 'string', required: true, description: 'Task ids, comma-separated' },
      {
        name: 'acs',
        type: 'string',
        required: false,
        description:
          "Only these criteria, comma-separated (default: the PR's Closes: line, else all)",
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'check',
    operation: 'review.verdict',
    description:
      "check.review.verdict (mutate) — record the caller's verdict on one criterion under the caller's own session, bound to the PR head; refused from an author of the task or on a changed packet",
    tier: 1,
    idempotent: false,
    sessionRequired: true,
    requiredParams: ['prNumber', 'taskId', 'ac', 'verdict', 'reason', 'packetSha256'],
    params: [
      { name: 'prNumber', type: 'number', required: true, description: 'PR number' },
      { name: 'taskId', type: 'string', required: true, description: 'Task id' },
      {
        name: 'ac',
        type: 'string',
        required: true,
        description: 'Criterion alias (AC1, AC2, ...)',
      },
      {
        name: 'verdict',
        type: 'string',
        required: true,
        description: 'met or unmet',
        enum: ['met', 'unmet'],
      },
      {
        name: 'reason',
        type: 'string',
        required: true,
        description: 'What in the diff does or does not implement it',
      },
      {
        name: 'packetSha256',
        type: 'string',
        required: true,
        description: 'packetSha256 of the packet reviewed (from check.review.packet)',
      },
      {
        name: 'answers',
        type: 'string',
        required: false,
        description: 'With met: the id of the earlier unmet verdict on this head it answers',
      },
      {
        name: 'shadow',
        type: 'boolean',
        required: false,
        description: 'Record a shadow verdict that never counts toward a merge',
      },
      {
        name: 'agent',
        type: 'string',
        required: false,
        description:
          "The reviewing agent's id. Over cleo-rpc it is the authenticated caller's label and must equal it; omitted, the verdict uses the bound session's own agent handle",
      },
      {
        name: 'expectedEpoch',
        type: 'number',
        required: false,
        description:
          'Reject the verdict when its retained claim generation differs (task/v1 fencing)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  // gate.verify split into gate.status (query) + gate.set (mutate) (T5615)
  {
    gateway: 'query',
    domain: 'check',
    operation: 'gate.status',
    description: 'check.gate.status (query) — read-only gate state; split from gate.verify (T5615)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  // T12308: the typed-gate runner `cleo verify <id> --run`. A query — it
  // executes the gates and reports them, and records nothing. Documented as
  // the canonical driver since T768 and emitted into every validation-stage
  // spawn prompt, but the flag had been dropped from the command.
  {
    gateway: 'query',
    domain: 'check',
    operation: 'gate.run',
    description:
      "check.gate.run (query) — execute a task's typed acceptance gates and report results; persists nothing (T12308)",
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task whose typed gates should run',
        cli: { positional: true },
      },
      {
        name: 'agent',
        type: 'string',
        required: false,
        description: 'Actor attribution recorded on each gate result',
      },
      {
        name: 'req',
        type: 'string',
        required: false,
        description:
          'Comma-separated REQ-IDs: run and cache only these typed gates; the others are not run (T13486)',
        cli: { flag: 'req' },
      },
    ] satisfies ParamDef[],
  },
  // check.archive.stats incoming from admin (T5615)
  {
    gateway: 'query',
    domain: 'check',
    operation: 'archive.stats',
    description: 'check.archive.stats (query) — archive analytics; moved from admin (T5615)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // check.grade and check.grade.list incoming from admin (T5615)
  {
    gateway: 'query',
    domain: 'check',
    operation: 'grade',
    description: 'check.grade (query) — grade agent behavioral session; moved from admin (T5615)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['sessionId'],
    params: [
      {
        name: 'sessionId',
        type: 'string',
        required: true,
        description: 'sessionId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'check',
    operation: 'grade.list',
    description:
      'check.grade.list (query) — list past session grade results; moved from admin (T5615)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'sessionId',
        type: 'string',
        required: false,
        description: 'Filter grades by session ID',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum grade entries to return',
      },
      {
        name: 'offset',
        type: 'number',
        required: false,
        description: 'Skip this many grade entries before returning results',
      },
    ],
  },
  // T646: Canon drift detection — CI gate
  {
    gateway: 'query',
    domain: 'check',
    operation: 'canon',
    description:
      'check.canon (query) — CI gate: detects canon drift between docs and live code (CANONICAL_DOMAINS count, forbidden phrases, required assertions)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // T9796: Docs canon-routing CI gate — block raw *.md writes that bypass SSoT
  {
    gateway: 'query',
    domain: 'check',
    operation: 'canon.docs',
    description:
      'check.canon.docs (query) — CI gate: rejects new *.md files that bypass the docs SSoT (.cleo/canon.yml routing). Scans git diff additions against rawMdPaths whose owning DocKind has rawMdAllowed:false.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'baseRef',
        type: 'string',
        required: false,
        description: 'Git revision to diff against (default: origin/main)',
      },
    ],
  },
  // T065: Agent workflow compliance telemetry
  {
    gateway: 'query',
    domain: 'check',
    operation: 'workflow.compliance',
    description:
      'check.workflow.compliance (query) — WF-001..WF-005 compliance dashboard; AC rate, session rate, gate rate',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'since',
        type: 'string',
        required: false,
        description: 'ISO 8601 date; only include tasks/events on or after this date',
      },
    ],
  },

  {
    gateway: 'query',
    domain: 'admin',
    operation: 'version',
    description: 'admin.version (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'health',
    description: 'admin.health (query) — absorbs doctor via mode param',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'config.show',
    description: 'admin.config.show (query) — show config value',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'config.presets',
    description:
      'admin.config.presets (query) — list all strictness presets with descriptions and values',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'config.get',
    description:
      'admin.config.get (query) — resolve a single config value via the ConfigManifest cascade (T11917)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['key'],
    params: [
      {
        name: 'key',
        type: 'string',
        required: true,
        description: 'Dot-notation config key to read (e.g. "release.branchModel")',
        cli: { positional: true },
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Cascade slice to read from. Defaults to merged.',
        enum: ['global', 'project', 'merged'],
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'config.list',
    description:
      'admin.config.list (query) — resolve the full config cascade and its flattened keys (T11917)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Cascade slice to project. Defaults to merged.',
        enum: ['global', 'project', 'merged'],
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'config.validate',
    description:
      'admin.config.validate (query) — schema-validate a scoped config file via its manifest entry (T11917)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Scope to validate (global or project). Defaults to project.',
        enum: ['global', 'project'],
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'stats',
    description: 'admin.stats (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'context',
    description: 'admin.context (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'session',
        type: 'string',
        required: false,
        description: 'Session to read the context window of (default: the current one)',
      },
    ],
  },
  {
    // T549 Wave 5-A: JIT task context pull — bundles task + brain memories + handoff
    gateway: 'query',
    domain: 'admin',
    operation: 'context.pull',
    description:
      'admin.context.pull (query) — JIT bundle: task details + brain memories + last handoff',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'runtime',
    description: 'admin.runtime (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'paths',
    description:
      'admin.paths (query) — report all CleoOS paths (project + global hub) and scaffolding status',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // admin.job.status + admin.job.list merged into admin.job via action param (T5615)
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'job',
    description: 'admin.job (query) — absorbs job.status and job.list via action param',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'action',
        type: 'string',
        required: false,
        description: 'Action: status (default) or list',
      },
      {
        name: 'status',
        type: 'string',
        required: false,
        description: 'Filter jobs by status (for list action)',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum jobs to return (for list action)',
      },
      {
        name: 'offset',
        type: 'number',
        required: false,
        description: 'Skip this many jobs before returning results',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'dash',
    description: 'admin.dash (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'roadmap',
    description:
      'admin.roadmap (query) — project roadmap from task provenance, epics grouped by status with progress',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'includeHistory',
        type: 'boolean',
        required: false,
        description: 'Include release history from CHANGELOG.md',
      },
      {
        name: 'upcomingOnly',
        type: 'boolean',
        required: false,
        description: 'Only show pending/upcoming epics (exclude completed)',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'log',
    description: 'admin.log (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'sequence',
    description: 'admin.sequence (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'help',
    description: 'Get operations list and guidance filtered to specified disclosure tier',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'tier',
        type: 'number',
        required: false,
        description:
          'Progressive disclosure tier: 0=basic (default), 1=+memory/check, 2=all operations',
        cli: { flag: 'tier', short: '-t' },
      },
      {
        name: 'verbose',
        type: 'boolean',
        required: false,
        description: 'Return full operation objects instead of compact domain-grouped format',
        cli: { flag: 'verbose' },
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'issue.diagnostics',
    description: 'tools.issue.diagnostics (query) — CLEO install integrity check',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // tools.issue.templates and tools.issue.validate.labels moved to ct-github-issues plugin (T5615)
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.list',
    description: 'tools.skill.list (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.show',
    description: 'tools.skill.show (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'name',
        type: 'string',
        required: false,
        description: 'Name of the skill',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.find',
    description: 'tools.skill.find (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.federated.find',
    description: 'tools.skill.federated.find (T9731 federation-aware multi-source query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.dispatch',
    description: 'tools.skill.dispatch (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.verify',
    description: 'tools.skill.verify (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'name',
        type: 'string',
        required: false,
        description: 'Name of the skill, or its folder at the command line',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.dependencies',
    description: 'tools.skill.dependencies (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.spawn.providers',
    description: 'List spawn-capable providers by capability (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // skill.catalog.protocols/profiles/resources/info merged into skill.catalog via type param (T5615)
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.catalog',
    description:
      'tools.skill.catalog (query) — CAAMP catalog; absorbs catalog.protocols/profiles/resources/info via type param',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'type',
        type: 'string',
        required: false,
        description: 'Catalog type: protocols, profiles, resources, or info (default)',
      },
    ],
  },
  // skill.precedence.show/resolve merged into skill.precedence via action param (T5615)
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.precedence',
    description:
      'tools.skill.precedence (query) — absorbs precedence.show and precedence.resolve via action param',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'action',
        type: 'string',
        required: false,
        description: 'Action: show (default) or resolve',
      },
      {
        name: 'providerId',
        type: 'string',
        required: false,
        description: 'Provider ID for resolve action',
      },
    ],
  },
  // T9652 — skill.doctor.diagnose: read-only health report
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.doctor.diagnose',
    description:
      'tools.skill.doctor.diagnose (query) — read-only health report on skill storage layout, db drift, orphans, and bridge symlinks',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'verbose',
        type: 'boolean',
        required: false,
        description: 'Include per-skill detail in the rendered human-readable summary',
      },
    ],
  },
  // T9693 — skill.prune.telemetry: skill_usage retention sweep
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'skill.prune.telemetry',
    description:
      'tools.skill.prune.telemetry (mutate) — delete skill_usage rows older than --older-than DAYS (default 180)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'olderThanDays',
        type: 'number',
        required: false,
        description: 'Age threshold in days (default 180)',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Return the plan without touching the DB',
      },
      {
        name: 'vacuum',
        type: 'boolean',
        required: false,
        description: 'Run VACUUM after the delete to reclaim disk space',
      },
    ],
  },
  // T9691 — skill.import.hermes: Hermes sidecar migration
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'skill.import.hermes',
    description:
      'tools.skill.import.hermes (mutate) — migrate ~/.hermes/skills/.usage.json sidecars into CLEO skills.db',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'hermesHome',
        type: 'string',
        required: false,
        description: 'Override Hermes home directory (default: $HERMES_HOME or ~/.hermes)',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Print planned writes without mutating skills.db',
      },
    ],
  },
  // T9742 — skill.migrate: legacy XDG store → ~/.cleo/skills/
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'skill.migrate',
    description:
      'tools.skill.migrate (mutate) — migrate ~/.local/share/agents/skills into ~/.cleo/skills (SSoT); supports --dry-run preview + --rollback restore',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Preview the plan without writing anything',
      },
      {
        name: 'rollback',
        type: 'boolean',
        required: false,
        description: 'Restore the legacy tree from the most recent backup tarball',
      },
    ],
  },
  // T9690 — skill.stats: Sphere B telemetry rollup
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'skill.stats',
    description:
      'tools.skill.stats (query) — Sphere B telemetry rollup; top-N usage, lifecycle / source-type breakdowns, agent-created list',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'top',
        type: 'number',
        required: false,
        description: 'Top-N usage rollup limit (default 10)',
      },
      {
        name: 'sinceDays',
        type: 'number',
        required: false,
        description: 'Restrict top-N rollup to the last N days (default: all-time)',
      },
      {
        name: 'bySource',
        type: 'boolean',
        required: false,
        description: 'Include source-type breakdown facet',
      },
      {
        name: 'byLifecycle',
        type: 'boolean',
        required: false,
        description: 'Include lifecycle-state breakdown facet',
      },
      {
        name: 'agentCreated',
        type: 'boolean',
        required: false,
        description: 'Include agent-created skill list facet',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'provider.list',
    description: 'tools.provider.list (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'provider.detect',
    description: 'tools.provider.detect (query)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'provider.inject.status',
    description: 'tools.provider.inject.status (query)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'provider.supports',
    description: 'tools.provider.supports (query) - check if provider supports capability',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['providerId', 'capability'],
    params: [
      {
        name: 'providerId',
        type: 'string',
        required: true,
        description: 'Provider ID (e.g., claude-code)',
      },
      {
        name: 'capability',
        type: 'string',
        required: true,
        description: 'Capability path in dot notation (e.g., spawn.supportsSubagents)',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'provider.hooks',
    description: 'tools.provider.hooks (query) - list providers by hook event support',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['event'],
    params: [
      {
        name: 'event',
        type: 'string',
        required: true,
        description: 'Hook event to query (e.g., onSessionStart, onToolComplete)',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'add',
    description: 'tasks.add (mutate)',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['title'],
    params: [
      {
        name: 'title',
        type: 'string',
        required: true,
        description: 'Task title (3\u2013500 characters)',
        cli: { positional: true },
      },
      {
        name: 'parent',
        type: 'string',
        required: false,
        description: 'Parent task ID (makes this task a subtask)',
        cli: { flag: 'parent' },
      },
      {
        name: 'priority',
        type: 'string',
        required: false,
        description: 'Task priority',
        enum: ['low', 'medium', 'high', 'critical'] as const,
        cli: { flag: 'priority', short: '-p' },
      },
      {
        name: 'type',
        type: 'string',
        required: false,
        description: 'Task type',
        enum: ['saga', 'epic', 'task', 'subtask'] as const,
        cli: { flag: 'type', short: '-t' },
      },
      {
        name: 'size',
        type: 'string',
        required: false,
        description: 'Scope size estimate',
        enum: ['small', 'medium', 'large'] as const,
        cli: { flag: 'size' },
      },
      {
        name: 'description',
        type: 'string',
        required: false,
        description: 'Detailed task description (must differ meaningfully from title)',
        cli: { flag: 'description', short: '-d' },
      },
      {
        name: 'acceptance',
        type: 'array',
        required: false,
        description: 'Pipe-separated acceptance criteria (e.g. "AC1|AC2|AC3")',
        cli: { flag: 'acceptance' },
      },
      {
        name: 'labels',
        type: 'array',
        required: false,
        description: 'Comma-separated labels',
        cli: { flag: 'labels', short: '-l' },
      },
      {
        name: 'depends',
        type: 'array',
        required: false,
        description: 'Comma-separated dependency task IDs',
        cli: { flag: 'depends', short: '-D' },
      },
      {
        name: 'phase',
        type: 'string',
        required: false,
        description: 'Phase slug to assign the task to',
        cli: { flag: 'phase', short: '-P' },
      },
      {
        name: 'notes',
        type: 'string',
        required: false,
        description: 'Initial note entry for the task',
        cli: { flag: 'notes' },
      },
      {
        name: 'dependsWaiver',
        type: 'string',
        required: false,
        description: 'Nonempty reason waiving dependencies for explicit critical priority',
        cli: { flag: 'depends-waiver' },
      },
      {
        name: 'files',
        type: 'array',
        required: false,
        description: 'Associated repository file paths',
        cli: { flag: 'files' },
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Preview creation without task or committed audit writes',
        cli: { flag: 'dry-run' },
      },
      {
        name: 'parentSearch',
        type: 'string',
        required: false,
        description: 'Search term for resolving the parent task',
        cli: { flag: 'parent-search' },
      },
      {
        name: 'kind',
        type: 'string',
        required: false,
        description: 'Task intent, independent of hierarchy',
        enum: ['work', 'research', 'experiment', 'bug', 'spike', 'release'] as const,
        cli: { flag: 'kind' },
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Task granularity',
        enum: ['project', 'feature', 'unit'] as const,
        cli: { flag: 'scope' },
      },
      {
        name: 'severity',
        type: 'string',
        required: false,
        description: 'Project-authorized severity with transactional signed evidence',
        enum: ['P0', 'P1', 'P2', 'P3'] as const,
        cli: { flag: 'severity' },
      },
      {
        name: 'waitingOn',
        type: 'string',
        required: false,
        description: 'What the task waits on; cleo resume groups by it (T14921)',
        enum: ['owner', 'person', 'pr', 'lab', 'ci'] as const,
        cli: { flag: 'waiting-on' },
      },
      {
        name: 'forceDuplicate',
        type: 'boolean',
        required: false,
        description: 'Bypass duplicate rejection with committed decision provenance',
        cli: { flag: 'force-duplicate' },
      },
      {
        name: 'autoDecompose',
        type: 'boolean',
        required: false,
        description:
          "Move the parent's text acceptance criteria onto a new first subtask when they would otherwise block this add (PM-Core V2 design-point 3) (T12298)",
        cli: { flag: 'auto-decompose' },
      },
      {
        // T14871: the CLI reads the global --idempotency-key flag; no per-command flag.
        name: 'idempotencyKey',
        type: 'string',
        required: false,
        description:
          'Retry key: a repeat with the same key returns the task the first call created and creates nothing (T14871)',
      },
    ] satisfies ParamDef[],
    handlesIdempotencyKey: true,
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'add-batch',
    description:
      'tasks.add-batch (mutate) — bulk-create N tasks atomically in a single transaction (epic decomposition: 1 call instead of N)',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['tasks'],
    params: [
      {
        name: 'tasks',
        type: 'array',
        required: true,
        description: 'Array of task specs to insert atomically (each must have a title)',
      },
      {
        name: 'defaultParent',
        type: 'string',
        required: false,
        description: 'Optional default parent task ID applied when a task spec omits parent',
      },
      {
        name: 'expectedEpoch',
        type: 'number',
        required: false,
        description:
          "Reject the batch when the parent's retained claim generation differs (task/v1 fencing)",
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Validate and predict IDs without writing to the database',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    // T11784 (epic T11556 · E1-GATEWAY-CRUD) — the OperationDef.params used to
    // declare ONLY `taskId`, so every other mutable field a Studio form binds
    // to was invisible to dispatch introspection (`cleo update --describe`, the
    // SDK `describeOperation`) and silently dropped at the dispatch boundary.
    // The full mutable-field set is now enumerated here, grounded in
    // {@link TasksUpdateQueryParams} / {@link TASKS_UPDATE_INPUT_SCHEMA}; a
    // regression test (operations-registry tasks-update parity) asserts the
    // param names stay in sync with the schema's `properties`.
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'update',
    description: 'tasks.update (mutate) — partial update; only supplied fields are mutated',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID to update',
        cli: { positional: true },
      },
      { name: 'title', type: 'string', required: false, description: 'New title (3–500 chars)' },
      {
        name: 'description',
        type: 'string',
        required: false,
        description: 'New description',
        cli: { flag: 'description', short: '-d' },
      },
      {
        name: 'status',
        type: 'string',
        required: false,
        description: 'New status',
        enum: ['pending', 'active', 'blocked', 'done', 'cancelled'] as const,
        cli: { flag: 'status', short: '-s' },
      },
      {
        name: 'priority',
        type: 'string',
        required: false,
        description: 'New priority (orthogonal to severity)',
        enum: ['low', 'medium', 'high', 'critical'] as const,
        cli: { flag: 'priority', short: '-p' },
      },
      {
        name: 'notes',
        type: 'string',
        required: false,
        description: 'Append a note or an ordered JSON array of notes. Checkpoints take one note.',
      },
      {
        name: 'checkpointPr',
        type: 'number',
        required: false,
        description:
          'Save one PR action. Separate subsequent PRs with "Queue after it:" and constraints with "Holds:".',
      },
      {
        name: 'confirmDirection',
        type: 'string',
        required: false,
        description:
          'Confirm a pinned historical direction for review on checkpointPr, preserving the original constraints',
        cli: { flag: 'confirm-direction' },
      },
      {
        name: 'checkpointTask',
        type: 'string',
        required: false,
        description: 'Save notes as the next action for a distinct open project task without a PR',
      },
      {
        name: 'checkpointBlockers',
        type: 'array',
        required: false,
        description: 'Holds to retain with checkpointPr or checkpointTask',
        cli: { flag: 'blocker' },
      },
      {
        name: 'retireHandoff',
        type: 'boolean',
        required: false,
        description: 'Retire the saved lead handoff. A plain note always keeps it',
        cli: { flag: 'retire-handoff' },
      },
      {
        name: 'labels',
        type: 'array',
        required: false,
        description: 'Replace labels (comma-separated)',
        cli: { flag: 'labels', short: '-l' },
      },
      {
        name: 'addLabels',
        type: 'array',
        required: false,
        description: 'Add labels incrementally',
      },
      {
        name: 'removeLabels',
        type: 'array',
        required: false,
        description: 'Remove labels incrementally',
      },
      {
        name: 'depends',
        type: 'array',
        required: false,
        description: 'Replace dependency task IDs',
        cli: { flag: 'depends', short: '-D' },
      },
      {
        name: 'addDepends',
        type: 'array',
        required: false,
        description: 'Add dependency task IDs incrementally',
      },
      {
        name: 'removeDepends',
        type: 'array',
        required: false,
        description: 'Remove dependency task IDs incrementally',
      },
      {
        name: 'acceptance',
        type: 'array',
        required: false,
        description: 'Replace acceptance criteria (pipe-separated)',
      },
      {
        name: 'parent',
        type: 'string',
        required: false,
        description: 'Set parent task ID (null/empty promotes to root)',
      },
      {
        name: 'type',
        type: 'string',
        required: false,
        description: 'New hierarchy type',
        enum: ['saga', 'epic', 'task', 'subtask'] as const,
        cli: { flag: 'type', short: '-t' },
      },
      {
        name: 'size',
        type: 'string',
        required: false,
        description: 'New scope-size estimate',
        enum: ['small', 'medium', 'large'] as const,
      },
      {
        name: 'files',
        type: 'array',
        required: false,
        description: 'Replace associated file paths',
      },
      {
        name: 'addFiles',
        type: 'array',
        required: false,
        description: 'Add file paths incrementally',
      },
      {
        name: 'removeFiles',
        type: 'array',
        required: false,
        description: 'Remove file paths incrementally',
      },
      {
        name: 'pipelineStage',
        type: 'string',
        required: false,
        description: 'Set pipeline stage (forward-only)',
      },
      {
        name: 'kind',
        type: 'string',
        required: false,
        description: 'Task kind / intent axis (orthogonal to type)',
        enum: ['work', 'research', 'experiment', 'bug', 'spike', 'release'] as const,
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Task scope / granularity axis',
        enum: ['project', 'feature', 'unit'] as const,
      },
      {
        name: 'severity',
        type: 'string',
        required: false,
        description: 'Severity level (orthogonal to priority)',
        enum: ['P0', 'P1', 'P2', 'P3'] as const,
      },
      {
        name: 'waitingOn',
        type: 'string',
        required: false,
        description: 'What the task waits on; none clears it (T14921)',
        enum: ['owner', 'person', 'pr', 'lab', 'ci', 'none'] as const,
      },
      {
        name: 'waitingFor',
        type: 'string',
        required: false,
        description: 'The party or condition that ends the wait; none clears it (T14997)',
      },
      {
        name: 'waitingUntil',
        type: 'string',
        required: false,
        description: 'When to look at the wait again, ISO-8601; none clears it (T14997)',
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description: 'Operator override reason for the AC-immutability guard',
      },
      {
        name: 'dependsWaiver',
        type: 'string',
        required: false,
        description: 'Justification to waive the critical-priority --depends requirement',
      },
      {
        name: 'blockedBy',
        type: 'string',
        required: false,
        description: 'Set the free-text blockedBy reason (gh#1106)',
      },
      {
        name: 'clearBlockedBy',
        type: 'boolean',
        required: false,
        description: 'Clear the free-text blockedBy reason',
      },
      {
        name: 'relates',
        type: 'array',
        required: false,
        description: 'Replace related-task edges ({taskId, type, reason?})',
      },
      {
        name: 'addRelates',
        type: 'array',
        required: false,
        description: 'Add related-task edges without overwriting existing',
      },
      {
        name: 'removeRelates',
        type: 'array',
        required: false,
        description: 'Remove related-task edges by taskId',
      },
      {
        name: 'phase',
        type: 'string',
        required: false,
        description: 'Project-defined phase, independent of pipeline stage',
        cli: { flag: 'phase' },
      },
      {
        name: 'noAutoComplete',
        type: 'boolean',
        required: false,
        description: 'Disable automatic parent completion',
        cli: { flag: 'no-auto-complete' },
      },
      {
        name: 'expectedUpdatedAt',
        type: 'string',
        required: false,
        description:
          'Optimistic-concurrency guard: fail with E_CONFLICT unless the task updatedAt still equals this value',
        cli: { flag: 'expected-updated-at' },
      },
      {
        name: 'expectedEpoch',
        type: 'number',
        required: false,
        description:
          'Reject the update when its retained claim generation differs (task/v1 fencing)',
      },
    ] satisfies ParamDef[],
    inputSchema: tasksUpdateInputContract,
    outputSchema: OUTPUT_CONTRACTS['tasks.update'],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'complete',
    description: 'tasks.complete (mutate)',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        name: 'notes',
        type: 'string',
        required: false,
        description: 'Optional completion note recorded on the task',
      },
      {
        name: 'prNumber',
        type: 'number',
        required: false,
        description: 'PR carrying the completion evidence',
      },
      {
        name: 'expectedUpdatedAt',
        type: 'string',
        required: false,
        description:
          'Optimistic-concurrency guard: fail with E_CONFLICT unless the task updatedAt still equals this value',
        cli: { flag: 'if-match' },
      },
      {
        name: 'expectedEpoch',
        type: 'number',
        required: false,
        description:
          'Reject completion when its retained claim generation differs (task/v1 fencing)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'cancel',
    description:
      'tasks.cancel (mutate) — cancel task (soft terminal state; reversible via tasks.restore)',
    tier: 1,
    // T9838: re-cancel returns `alreadyCancelled: true` instead of failing,
    // so the operation is idempotent at the registry level.
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        // T9838: reason was implicitly accepted by the dispatch handler but
        // missing from the registry schema, so dispatch tooling treated it
        // as an unknown param.
        name: 'reason',
        type: 'string',
        required: false,
        description: 'Optional human-readable cancellation reason stored on the task',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'delete',
    description: 'tasks.delete (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        name: 'force',
        type: 'boolean',
        required: false,
        description: 'Allow dependents and orphan children unless cascade is enabled',
      },
      {
        name: 'cascade',
        type: 'boolean',
        required: false,
        description: 'Archive all descendants with the selected task',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
    mcpApprovalRequired: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'reconcile-scope',
    description:
      'tasks.reconcile-scope (mutate) — sweep a saga/epic subtree for tasks whose scope overlaps and propose merge/absorb/split/link; read-only unless --apply',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['rootId'],
    params: [
      {
        name: 'rootId',
        type: 'string',
        required: true,
        description: 'Saga, epic or other container to sweep (its whole subtree is considered)',
        cli: { positional: true },
      },
      {
        name: 'apply',
        type: 'boolean',
        required: false,
        description: 'Write the proposed `relates` edges (read-only without it)',
        cli: { flag: 'apply' },
      },
      {
        name: 'threshold',
        type: 'number',
        required: false,
        description: 'Report pairs at or above this similarity score, 0-1 (default 0.55)',
        cli: { flag: 'threshold' },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'decompose',
    description:
      'tasks.decompose (mutate) — move a task’s free-text acceptance criteria onto a new first child, turning the leaf into a container (PM-Core V2 design-point 3)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task whose text acceptance criteria move to a new child',
        cli: { positional: true },
      },
      {
        name: 'childTitle',
        type: 'string',
        required: false,
        description: 'Title for the child that inherits the criteria (default: the parent’s)',
      },
      {
        name: 'childDescription',
        type: 'string',
        required: false,
        description: 'Description for the child (default: the parent’s)',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Preview the move without writing',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'archive',
    description: 'tasks.archive (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'restore',
    description: 'tasks.restore (mutate) — absorbs reopen and unarchive via from param',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'reparent',
    description: 'tasks.reparent (mutate) — absorbs promote via newParentId:null',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        name: 'newParentId',
        type: 'string',
        required: false,
        description: 'New parent task ID; omit or null to promote to top level',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'reorder',
    description: 'tasks.reorder (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'position'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        name: 'position',
        type: 'string',
        required: true,
        description: 'position parameter',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  // T11786 (epic T11556 · E1-GATEWAY-CRUD) — bulk task mutate ops the Studio
  // interactive Kanban (M6) binds to: within-column re-rank, atomic multi-move,
  // and first-class assignee (distinct from the agent claim lock).
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'reorder-rank',
    description:
      'tasks.reorder-rank (mutate) — within-column positional re-rank from an explicit top-to-bottom task-ID order (Kanban drag-reorder)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['orderedIds'],
    params: [
      {
        name: 'orderedIds',
        type: 'array',
        required: true,
        description:
          'Ordered task IDs describing the desired top-to-bottom column order; each task position is set to its 1-based index',
      },
    ] satisfies ParamDef[],
    outputSchema: OUTPUT_CONTRACTS['tasks.reorder-rank'],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'bulk-move',
    description:
      'tasks.bulk-move (mutate) — atomically move N tasks to a new status and/or pipeline stage in a single transaction (Kanban multi-card column move)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskIds'],
    params: [
      {
        name: 'taskIds',
        type: 'array',
        required: true,
        description: 'Task IDs to move (all-or-nothing; any failure rolls back every move)',
      },
      {
        name: 'status',
        type: 'string',
        required: false,
        description: 'Target lifecycle status applied to every task',
        enum: [
          'pending',
          'active',
          'blocked',
          'done',
          'cancelled',
          'archived',
          'proposed',
        ] as const,
      },
      {
        name: 'pipelineStage',
        type: 'string',
        required: false,
        description: 'Target pipeline stage applied to every task (forward-only)',
      },
    ] satisfies ParamDef[],
    outputSchema: OUTPUT_CONTRACTS['tasks.bulk-move'],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'assignee',
    description:
      'tasks.assignee (mutate) — set/clear a first-class human assignee (DISTINCT from the agent claim/unclaim lock; pass assignee:null to clear)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID whose assignee is being set or cleared',
        cli: { positional: true },
      },
      {
        name: 'assignee',
        type: 'string',
        required: false,
        description: 'Assignee to set; omit / empty / null clears the assignee',
      },
    ] satisfies ParamDef[],
    outputSchema: OUTPUT_CONTRACTS['tasks.assignee'],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'ranking.revert',
    description:
      'tasks.ranking.revert (mutate) — undo one recorded ranking change (priority/severity/kind/depends) as a new audited change (T12693, D11161)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['entryId'],
    params: [
      {
        name: 'entryId',
        type: 'string',
        required: true,
        description: 'ranking_changed audit row id (cleo history ranking <taskId>)',
        cli: { positional: true },
      },
      { name: 'reason', type: 'string', required: false, description: 'Why it is reverted' },
      {
        name: 'force',
        type: 'boolean',
        required: false,
        description: 'Revert even though a field changed again since',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'relates.add',
    description: 'tasks.relates.add (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'type'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        name: 'type',
        type: 'string',
        required: true,
        description: 'type parameter',
      },
      {
        name: 'relatedId',
        type: 'string',
        required: false,
        description:
          'Target task ID of the relation (required by the handler; targetId is a legacy alias)',
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description: 'Why the two tasks are related (audit)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    // T11575 — the handler (dispatch/domains/tasks.ts 'relates.add-batch') and
    // CLI command (cli/commands/relates.ts add-batch) shipped, but no
    // OperationDef existed here, so `resolve()` returned undefined and the
    // dispatcher rejected the call with E_INVALID_OPERATION before it ever
    // reached the handler. Registering the op (gateway:'mutate') closes the gap.
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'relates.add-batch',
    description:
      'tasks.relates.add-batch (mutate) — bulk-add advisory relation edges from a JSON payload ({relations:[...]} or {edges:[...]}); use dryRun to preview without writing.',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    // Neither `relations` nor `edges` is individually required — the handler
    // accepts either shape and validates emptiness in core — so no param is
    // declared required at the dispatch boundary.
    requiredParams: [],
    params: [
      {
        name: 'relations',
        type: 'array',
        required: false,
        description: 'Array of relation edges ({from|taskId, to|relatedId, type, reason})',
      },
      {
        name: 'edges',
        type: 'array',
        required: false,
        description: 'Alias for `relations` — array of relation edges',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Validate and report what would be created without writing',
      },
      {
        name: 'reasonWaiver',
        type: 'string',
        required: false,
        description: 'Explicit audit waiver text for edges without per-edge reasons',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'relates.remove',
    description:
      'tasks.relates.remove (mutate) — delete a relation between two tasks. Pass `type` to scope deletion to a single relation kind; omit to remove any type.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId', 'relatedId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Source task ID',
        cli: { positional: true },
      },
      {
        name: 'relatedId',
        type: 'string',
        required: true,
        description: 'Target task ID to remove the relation to',
        cli: { positional: true },
      },
      {
        name: 'type',
        type: 'string',
        required: false,
        description:
          'Optional relation type (blocks|related|duplicates|absorbs|fixes|extends|supersedes). Omit to remove any type.',
        cli: { flag: 'type' },
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  // === saga sub-domain (ADR-088 PM-Core V2 — canonical containment tier) ===
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'saga.create',
    description:
      'tasks.saga.create (mutate) — create a Saga as a first-class TaskType (type=saga) per ADR-083',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['title'],
    params: [
      {
        name: 'title',
        type: 'string',
        required: true,
        description: 'Saga title (3–500 characters)',
        cli: { flag: 'title' },
      },
      {
        name: 'description',
        type: 'string',
        required: false,
        description: 'Saga description',
        cli: { flag: 'description', short: '-d' },
      },
      {
        name: 'acceptance',
        type: 'array',
        required: false,
        description: 'Pipe-separated acceptance criteria',
        cli: { flag: 'acceptance' },
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Validate and preview without writing task, relation, or doc rows',
        cli: { flag: 'dry-run' },
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'saga.add',
    description: 'tasks.saga.add (mutate) — link an Epic to a Saga via task_relations type=groups',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['sagaId', 'epicId'],
    params: [
      {
        name: 'sagaId',
        type: 'string',
        required: true,
        description: 'Saga task ID (must have type=saga)',
        cli: { positional: true },
      },
      {
        name: 'epicId',
        type: 'string',
        required: true,
        description: 'Epic task ID to link as member',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'saga.detach',
    description:
      'tasks.saga.detach (mutate) — remove a Saga member relation (task_relations type=groups); idempotent; appends to .cleo/audit/saga-detach.jsonl (T10118)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['sagaId', 'memberId'],
    params: [
      {
        name: 'sagaId',
        type: 'string',
        required: true,
        description: 'Saga task ID',
        cli: { positional: true },
      },
      {
        name: 'memberId',
        type: 'string',
        required: true,
        description: 'Member task ID to detach from the Saga',
        cli: { positional: true },
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description: 'Human-readable reason recorded in the audit log entry',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'saga.list',
    description: 'tasks.saga.list (query) — list all Sagas (labeled top-level Epics)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'saga.members',
    description: 'tasks.saga.members (query) — list member Epics linked to a Saga',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['sagaId'],
    params: [
      {
        name: 'sagaId',
        type: 'string',
        required: true,
        description: 'Saga task ID',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'saga.rollup',
    description:
      'tasks.saga.rollup (query) — aggregate member Epic statuses (total/done/active/blocked/pending + completionPct)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['sagaId'],
    params: [
      {
        name: 'sagaId',
        type: 'string',
        required: true,
        description: 'Saga task ID',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    // [LEGACY T10117] Detach I5-violating parentId and re-attach via task_relations
    // type=groups (ADR-073 §1.2 invariant I5). Idempotent.
    // PM-Core V2 (ADR-088): parent_id is canonical containment; this repair
    // direction is the inverse of the canonical model.
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'saga.repair',
    description:
      'tasks.saga.repair (mutate) — detach I5-violating parentId and re-attach via task_relations type=groups; idempotent',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['sagaId'],
    params: [
      {
        name: 'sagaId',
        type: 'string',
        required: true,
        description: 'Saga task ID (must have type=saga)',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    // T10121 — idempotent cron-safe saga auto-close repair. Re-applies
    // T10116 logic for sagas whose members reached 100% terminal via paths
    // OTHER than completeTask (bulk SQL, crash recovery, manual edits).
    // Supersedes T10098 standalone scope.
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'saga.reconcile',
    description:
      'tasks.saga.reconcile (mutate) — idempotent cron-safe saga auto-close repair; per-saga advisory lock + audit log; supersedes T10098',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'sagaId',
        type: 'string',
        required: false,
        description: 'Optional saga task ID. Omit to walk every saga.',
        cli: { positional: true },
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Report what would happen without mutating rows or writing audit log',
      },
    ] satisfies ParamDef[],
  },
  {
    // [LEGACY T10637] Pre-ADR-088 migration: convert parent_id-based Saga
    // membership to groups relations. PM-Core V2 (ADR-088) canonicalizes
    // parent_id as the sole containment edge. This operation is retained
    // for historical reference; its migration direction is the opposite
    // of the PM-Core V2 canonical model.
    // Converts Epics whose parent_id points to a type='saga' task into proper
    // groups relations. Non-Epic tasks are documented as conflicts.
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'saga.migrate-containment',
    description:
      'tasks.saga.migrate-containment (mutate) — convert parent_id-based Saga membership to groups relations; idempotent; audits to saga-contain-migration.jsonl',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'sagaId',
        type: 'string',
        required: false,
        description: 'Optional saga task ID. Omit to migrate all sagas.',
        cli: { positional: true },
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Report what would happen without mutating rows or writing audit log',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'start',
    description:
      "tasks.start (mutate) — start work and take the caller session's leased claim (E_TASK_CLAIMED when another session holds it)",
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        name: 'takeOver',
        type: 'boolean',
        required: false,
        description:
          'Take over a lease that expired, or whose holder session ended or process is proven dead (audited)',
        cli: { flag: 'take-over' },
      },
      {
        name: 'forceClaim',
        type: 'boolean',
        required: false,
        description: "Take over another session's LIVE claim lease (audited)",
        cli: { flag: 'force-claim' },
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'stop',
    description: 'tasks.stop (mutate)',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
    mcpExposed: true,
  },
  // === tasks.sync sub-domain (provider-agnostic task reconciliation) ===
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'sync.reconcile',
    description: 'tasks.sync.reconcile (mutate) — reconcile external tasks with CLEO as SSoT',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['providerId', 'externalTasks'],
    params: [
      {
        name: 'providerId',
        type: 'string',
        required: true,
        description: 'Provider identifier (e.g. linear, jira, github)',
      },
      {
        name: 'externalTasks',
        type: 'array',
        required: true,
        description: 'Array of normalized ExternalTask objects',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Compute actions without applying them',
      },
      {
        name: 'conflictPolicy',
        type: 'string',
        required: false,
        description: 'Conflict resolution: cleo-wins, provider-wins, latest-wins, report-only',
      },
      {
        name: 'defaultPhase',
        type: 'string',
        required: false,
        description: 'Default phase for newly created tasks',
      },
      {
        name: 'defaultLabels',
        type: 'array',
        required: false,
        description: 'Default labels for newly created tasks',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'sync.links',
    description: 'tasks.sync.links (query) — list external task links by provider or task ID',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'providerId',
        type: 'string',
        required: false,
        description: 'Filter links by provider',
      },
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description: 'Filter links by CLEO task ID',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'sync.links.remove',
    description: 'tasks.sync.links.remove (mutate) — remove all external task links for a provider',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['providerId'],
    params: [
      {
        name: 'providerId',
        type: 'string',
        required: true,
        description: 'Provider whose links should be removed',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'claim',
    description:
      "tasks.claim (mutate) — take, renew or override the caller session's leased claim on a task (never the human assignee)",
    tier: 0,
    idempotent: false,
    sessionRequired: true,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID to claim',
      },
      {
        name: 'agentId',
        type: 'string',
        required: false,
        description:
          "Agent ID recorded with the lease (default: the session's agent / CLEO_AGENT_ID)",
      },
      {
        name: 'renew',
        type: 'boolean',
        required: false,
        description: "Renew the caller's own lease",
      },
      {
        name: 'takeOver',
        type: 'boolean',
        required: false,
        description:
          'Take over a lease that expired, or whose holder session ended or process is proven dead (audited)',
      },
      {
        name: 'forceClaim',
        type: 'boolean',
        required: false,
        description: "Take over another session's LIVE lease (audited)",
      },
      {
        name: 'expectedEpoch',
        type: 'number',
        required: false,
        description: 'Reject the claim when its retained generation differs (task/v1 fencing)',
      },
      {
        name: 'note',
        type: 'string',
        required: false,
        description: 'Optional progress note appended atomically with the claim renewal',
      },
    ],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'tasks',
    operation: 'claim.show',
    description:
      'tasks.claim.show (query) — read the lease on a task (holder session and agent, expiry, live or expired) without changing anything',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    mcpExposed: true,
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task whose lease to read',
        cli: { positional: true },
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'unclaim',
    description:
      "tasks.unclaim (mutate) — release the caller session's claim lease (never the human assignee)",
    tier: 0,
    idempotent: false,
    sessionRequired: true,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID to unclaim',
      },
      {
        name: 'forceClaim',
        type: 'boolean',
        required: false,
        description: "Release another session's lease (audited)",
      },
      {
        name: 'expectedEpoch',
        type: 'number',
        required: false,
        description:
          'Reject the release when its retained claim generation differs (task/v1 fencing)',
      },
      {
        name: 'reserveFor',
        type: 'string',
        required: false,
        description:
          'Reserve the released task for one full target mailbox address (task/v1 handoff)',
      },
      {
        name: 'reserveUntil',
        type: 'string',
        required: false,
        description:
          'Reservation expiry, at most 15 minutes ahead and never past the intent horizon',
      },
      {
        name: 'note',
        type: 'string',
        required: false,
        description: 'Handoff note appended atomically with the release',
      },
    ],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'start',
    description: 'session.start (mutate)',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'end',
    description: 'session.end (mutate)',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'resume',
    description: 'session.resume (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'suspend',
    description: 'session.suspend (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'gc',
    description: 'session.gc (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'record.decision',
    description: 'session.record.decision (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'record.assumption',
    description: 'session.record.assumption (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'job.hold',
    description:
      'Withhold a local job from restart suggestions until explicitly released. Leaves the process alone.',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id', 'reason'],
    params: [
      { name: 'id', type: 'string', required: true, description: 'Registered job id' },
      {
        name: 'reason',
        type: 'string',
        required: true,
        description: 'Why to wait and what to verify before release, up to 300 characters',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'job.release',
    description:
      'Clear the observed local restart hold after verifying its condition. Does not start a process.',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id', 'holdId'],
    params: [
      { name: 'id', type: 'string', required: true, description: 'Registered job id' },
      {
        name: 'holdId',
        type: 'string',
        required: true,
        description: 'The current restartHold.id from session job list',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'directive.add',
    description:
      'Record a standing directive that every later lead read shows in full until it is replaced or retired.',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['text'],
    params: [
      { name: 'text', type: 'string', required: true, description: 'The whole instruction' },
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description: 'Root task it stands on (default: the declared continuation root)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'directive.replace',
    description: 'Replace a current standing directive. The old one stays listed as superseded.',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id', 'text', 'reason'],
    params: [
      { name: 'id', type: 'string', required: true, description: 'Current directive id' },
      { name: 'text', type: 'string', required: true, description: 'The whole new instruction' },
      { name: 'reason', type: 'string', required: true, description: 'Why it changed' },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'directive.retire',
    description:
      'Withdraw a current standing directive, or the STOP or HOLD of one task note. It stays listed as retired.',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id', 'reason'],
    params: [
      {
        name: 'id',
        type: 'string',
        required: true,
        description: 'Current directive id, or <taskId>#<note number> for a hold in a task note',
      },
      { name: 'reason', type: 'string', required: true, description: 'Why it no longer applies' },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  // T9975 — per-agent session isolation: adopt rebinds env to a specific session.
  {
    gateway: 'mutate',
    domain: 'session',
    operation: 'adopt',
    description:
      'session.adopt — rebind env to a specific session for multi-agent isolation (T9975)',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'sessionId',
        type: 'string',
        required: true,
        description: 'Session ID to adopt',
      },
    ],
  },
  // session.context.inject moved to admin.context.inject (T5615)
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'start',
    description: 'orchestrate.start (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'spawn',
    description: 'orchestrate.spawn (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'handoff',
    description:
      'orchestrate.handoff (mutate) — composite handoff (context.inject -> session.end -> spawn)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'protocolType'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Successor task ID for spawn context',
      },
      {
        name: 'protocolType',
        type: 'string',
        required: true,
        description: 'Protocol name for handoff context injection',
      },
      {
        name: 'note',
        type: 'string',
        required: false,
        description: 'Optional handoff note persisted through session.end',
      },
      {
        name: 'nextAction',
        type: 'string',
        required: false,
        description: 'Optional next action metadata for the handoff payload',
      },
      {
        name: 'variant',
        type: 'string',
        required: false,
        description: 'Optional context injection variant',
      },
      {
        name: 'tier',
        type: 'number',
        required: false,
        description: 'Progressive disclosure tier (0-2)',
      },
      {
        name: 'idempotencyKey',
        type: 'string',
        required: false,
        description: 'Caller-provided retry correlation key (reported in metadata)',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'spawn.execute',
    description:
      'orchestrate.spawn.execute (mutate) — execute spawn for a task using adapter registry',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      { name: 'taskId', type: 'string', required: true, description: 'Task ID to spawn' },
      {
        name: 'adapterId',
        type: 'string',
        required: false,
        description: 'Adapter ID (auto-select if omitted)',
      },
      {
        name: 'protocolType',
        type: 'string',
        required: false,
        description: 'Protocol type override',
      },
      {
        name: 'tier',
        type: 'number',
        required: false,
        description: 'Progressive disclosure tier (0-2)',
      },
      {
        name: 'leadMbx',
        type: 'string',
        required: false,
        description: 'Verified AgentMBX mailbox for worker reports',
      },
      {
        name: 'role',
        type: 'string',
        required: false,
        description:
          'T16374: start a persistent agent under this role name instead of a worker named after the task; leads and orchestrators only',
      },
      {
        name: 'baseRef',
        type: 'string',
        required: false,
        description:
          'T14046: ref the task branch is created from instead of HEAD; a provisioning failure refuses the spawn',
      },
      {
        name: 'override',
        type: 'boolean',
        required: false,
        description:
          'T14805: bypass the lane session cap (orchestrate.maxPerLane) and the load queue; needs overrideReason and is audited',
      },
      {
        name: 'overrideReason',
        type: 'string',
        required: false,
        description: 'T14805: why the lane cap and load queue are bypassed (10+ characters)',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'validate',
    description: 'orchestrate.validate (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // T1596 — pivot: first-class context-switch verb that audits + memorializes
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'pivot',
    description:
      'orchestrate.pivot (mutate) — record an audited context switch from one task to another (replaces silent reframes)',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['fromTaskId', 'toTaskId', 'reason'],
    params: [
      {
        name: 'fromTaskId',
        type: 'string',
        required: true,
        description: 'Currently-active task ID being paused',
        cli: { positional: true },
      },
      {
        name: 'toTaskId',
        type: 'string',
        required: true,
        description: 'Task ID becoming active in the current session',
        cli: { positional: true },
      },
      {
        name: 'reason',
        type: 'string',
        required: true,
        description: 'Free-form rationale for the pivot — REQUIRED, no silent pivots',
      },
      {
        name: 'blocksFrom',
        type: 'boolean',
        required: false,
        description:
          'When true (default), adds toTaskId as a dependency on fromTaskId so it cannot complete before the pivot resolves',
      },
      {
        name: 'takeOver',
        type: 'boolean',
        required: false,
        description:
          'Take over a lease that expired, or whose holder session ended or process is proven dead, on toTaskId (audited)',
        cli: { flag: 'take-over' },
      },
      {
        name: 'forceClaim',
        type: 'boolean',
        required: false,
        description: "Take over another session's LIVE claim on toTaskId (audited)",
        cli: { flag: 'force-claim' },
      },
    ],
  },
  // parallel.start and parallel.end merged into orchestrate.parallel via action param (T5615)
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'parallel',
    description:
      'orchestrate.parallel (mutate) — absorbs parallel.start and parallel.end via action param',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['action'],
    params: [
      { name: 'action', type: 'string', required: true, description: 'Action: start or end' },
    ],
  },
  // memory mutate — brain.db cognitive memory (T5241 cutover)
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'usage.report',
    description: 'Record explicit use or non-use of an existing memory for a project task',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['memoryId', 'taskId', 'used'],
    params: [
      {
        name: 'memoryId',
        type: 'string',
        required: true,
        description: 'Existing memory ID',
        cli: { positional: true },
      },
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Existing task in the current project',
      },
      {
        name: 'used',
        type: 'boolean',
        required: true,
        description: 'True if applied, false if explicitly unused',
      },
      { name: 'scope', type: 'string', required: false, description: 'project or global' },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'observe',
    description: 'memory.observe (mutate) — save observation to brain.db',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['text'],
    params: [
      {
        name: 'text',
        type: 'string',
        required: true,
        description: 'Observation text. For a lesson, explain why the rule applies.',
        cli: { positional: true },
      },
      {
        name: 'type',
        type: 'string',
        required: false,
        description: 'Observation category. Use lesson to save a reusable rule.',
      },
      {
        name: 'title',
        type: 'string',
        required: false,
        description: 'Short title. A lesson requires a one-line rule here.',
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description:
          'Lessons default to global (owner memory across projects). Use project for project rules. Other observations default to project.',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'decision.store',
    description: 'memory.decision.store (mutate) — store decision to brain.db',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['decision', 'rationale'],
    params: [
      {
        name: 'decision',
        type: 'string',
        required: true,
        description: 'decision parameter',
        cli: { positional: true },
      },
      {
        name: 'rationale',
        type: 'string',
        required: true,
        description: 'rationale parameter',
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Store to write: project (default) or global, the synced main brain (T13720)',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'pattern.store',
    description:
      'memory.pattern.store (mutate) — store a reusable workflow or anti-pattern in BRAIN pattern memory',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['pattern', 'context'],
    params: [
      {
        name: 'pattern',
        type: 'string',
        required: true,
        description: 'pattern parameter',
        cli: { positional: true },
      },
      {
        name: 'context',
        type: 'string',
        required: true,
        description: 'context parameter',
      },
      {
        name: 'linkedDoc',
        type: 'string',
        required: false,
        description:
          'Source document by slug, id or SHA-256; an unknown one is refused and nothing is stored',
        cli: { flag: 'doc' },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'learning.store',
    description:
      'memory.learning.store (mutate) — store an insight or lesson learned in BRAIN learning memory',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['insight', 'source'],
    params: [
      {
        name: 'insight',
        type: 'string',
        required: true,
        description: 'insight parameter',
        cli: { positional: true },
      },
      {
        name: 'source',
        type: 'string',
        required: true,
        description: 'source parameter',
      },
      {
        name: 'linkedDoc',
        type: 'string',
        required: false,
        description:
          'Source document by slug, id or SHA-256; an unknown one is refused and nothing is stored',
        cli: { flag: 'doc' },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'link',
    description: 'memory.link (mutate) — link brain entry to task',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'entryId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'taskId parameter',
        cli: { positional: true },
      },
      {
        name: 'entryId',
        type: 'string',
        required: true,
        description: 'entryId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  // memory.unlink removed — rarely needed; direct repair if needed (T5615)
  // memory — PageIndex graph mutations (T5385)
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'graph.add',
    description: 'memory.graph.add (mutate) — add a node or edge to the PageIndex graph',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'graph.remove',
    description: 'memory.graph.remove (mutate) — remove a node or edge from the PageIndex graph',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'quality',
    description: 'Memory quality report: retrieval stats, noise ratio, tier distribution',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'project or global for owner memory use in this project',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'code.links',
    description: 'List code_reference edges connecting memories to nexus code symbols',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'code.memories-for-code',
    description: 'Find memories linked to a code symbol via code_reference edges',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['symbol'],
    params: [
      {
        name: 'symbol',
        type: 'string',
        required: true,
        description: 'symbol parameter',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'code.for-memory',
    description: 'Find code symbols linked to a memory entry via code_reference edges',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['memoryId'],
    params: [
      {
        name: 'memoryId',
        type: 'string',
        required: true,
        description: 'memoryId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'code.link',
    description: 'Create code_reference edge from memory to nexus symbol',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['memoryId', 'codeSymbol'],
    params: [
      {
        name: 'memoryId',
        type: 'string',
        required: true,
        description: 'memoryId parameter',
        cli: { positional: true },
      },
      {
        name: 'codeSymbol',
        type: 'string',
        required: true,
        description: 'codeSymbol parameter',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'code.auto-link',
    description: 'Scan memories for entity references and auto-link to nexus nodes',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // T1262 — memory-doctor read-only noise detector (E1-parallel per council verdict)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'doctor',
    description:
      'memory.doctor (query) — read-only brain noise scan: detects duplicate-content, missing-type, missing-provenance, orphan-edge, low-confidence, stale-unverified patterns. Used as M7 assert-clean gate for Sentient v1 activation.',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'assert-clean',
        type: 'boolean',
        required: false,
        description:
          'If true, exit non-zero when any noise patterns are detected (M7 gate for Sentient v1).',
      },
    ],
  },
  // T1147 W7 — BRAIN noise sweep (shadow-write envelope, self-healing gate)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'sweep',
    description:
      'memory.sweep (query/mutate) — T1147 W7 BRAIN noise sweep. ' +
      'dry-run: detect noise candidates and write sample JSON to agent-outputs. ' +
      'approve <runId>: apply sweep to live brain tables (sets killSwitch during tx). ' +
      'status: list all noise-sweep-2440 runs. ' +
      'rollback <runId>: discard a staged run without applying changes.',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'dry-run',
        type: 'boolean',
        required: false,
        description: 'Detect noise candidates without staging DB writes.',
      },
      {
        name: 'approve',
        type: 'string',
        required: false,
        description: 'Run ID to approve and apply to live tables.',
      },
      {
        name: 'status',
        type: 'boolean',
        required: false,
        description: 'List recent noise-sweep-2440 runs.',
      },
      {
        name: 'rollback',
        type: 'string',
        required: false,
        description: 'Run ID to roll back without applying changes.',
      },
    ],
  },
  // T1147 W7 — sweep mutate variant (approve, rollback) — routes to same handler as query
  // Registered separately so mutate:memory.sweep resolves correctly (T1496/P0-1)
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'sweep',
    description:
      'memory.sweep (mutate) — T1147 W7 BRAIN noise sweep approve/rollback. ' +
      'approve <runId>: apply sweep to live brain tables. ' +
      'rollback <runId>: discard a staged run without applying changes.',
    tier: 0,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'approve',
        type: 'string',
        required: false,
        description: 'Run ID to approve and apply to live tables.',
      },
      {
        name: 'rollback',
        type: 'string',
        required: false,
        description: 'Run ID to roll back without applying changes.',
      },
    ],
  },
  // T791 — LLM extraction backend status
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'llm-status',
    description:
      'memory.llm-status (query) — report LLM backend resolution status and extraction readiness',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // T792 — pending verification queue
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'pending-verify',
    description:
      'memory.pending-verify (query) — list unverified brain entries with citation_count >= threshold',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'minCitations',
        type: 'number',
        required: false,
        description: 'Minimum citation count threshold (default: 5)',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum entries to return (default: 50)',
      },
    ],
  },
  // T999 — live memory-bridge content from brain.db (cli mode default)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'bridge',
    description:
      'memory.bridge (query) — stream brain.db memory-bridge content directly (cli mode default)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // T997 — read-only explainability view for STDP + retrieval + citation promotion decisions
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'promote-explain',
    description:
      'memory.promote-explain (query) — read-only view over STDP weights, retrieval log, and citation_count for a brain entry; returns tier decision and score breakdown',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      {
        name: 'id',
        type: 'string',
        required: true,
        description: 'Brain entry id (e.g. O-abc123, D-def456, P-ghi789, L-jkl012)',
      },
    ],
  },
  // T1006 — summarized top-N observations as session briefing digest
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'digest',
    description:
      'memory.digest (query) — summarized top-N observations by citation_count for session briefings',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Max observations to include in digest (default: 10)',
      },
    ],
  },
  // T1006 — tail recent observations with optional filters
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'recent',
    description:
      'memory.recent (query) — tail recent brain_observations with optional filters (since, type, session, tier)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Max entries to return (default: 20)',
      },
      {
        name: 'since',
        type: 'string',
        required: false,
        description: "ISO timestamp or duration (e.g. '24h', '7d') to filter from",
      },
      {
        name: 'type',
        type: 'string',
        required: false,
        description: 'Filter by observation type (e.g. diary, observation, pattern)',
      },
      {
        name: 'session',
        type: 'string',
        required: false,
        description: 'Filter by source_session_id',
      },
      {
        name: 'tier',
        type: 'string',
        required: false,
        description: 'Filter by memory_tier (short, medium, long)',
      },
    ],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  // T1006 — read diary-typed observations (requires diary enum from T1005)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'diary',
    description:
      "memory.diary (query) — list observations with type='diary' in reverse chronological order",
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Max diary entries to return (default: 20)',
      },
    ],
  },
  // T13949 — curated lessons index (D11181)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'lessons',
    description:
      "memory.lessons (query) — list current type='lesson' observations (one-line rule + why), newest first, superseded hidden",
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Store to read: project, global (the main brain) or all (default)',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Max lessons to return (default: 50)',
      },
    ],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  // T15658 — replace or retire a lesson
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'lesson.replace',
    description:
      'memory.lesson.replace (mutate) — store a new lesson and retire the current one it replaces',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id', 'text', 'title'],
    params: [
      { name: 'id', type: 'string', required: true, description: 'Current lesson to replace' },
      { name: 'text', type: 'string', required: true, description: 'Why the new rule applies' },
      { name: 'title', type: 'string', required: true, description: 'The new one-line rule' },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Store holding the lesson: project or global (found by id when omitted)',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'lesson.retire',
    description:
      'memory.lesson.retire (mutate) — retire a lesson that no longer applies; the row is kept as history',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id', 'reason'],
    params: [
      { name: 'id', type: 'string', required: true, description: 'Current lesson to retire' },
      {
        name: 'reason',
        type: 'string',
        required: true,
        description: 'Why it no longer applies; kept in the audit log',
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Store holding the lesson: project or global (found by id when omitted)',
      },
    ],
  },
  // T1006 — long-poll stream of recent brain writes (SSE-style polling stub)
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'watch',
    description:
      'memory.watch (query) — poll for new brain_observations since a cursor; returns nextCursor for chained polling',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'cursor',
        type: 'string',
        required: false,
        description: 'ISO datetime cursor; only observations after this time are returned',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Max events per poll (default: 10)',
      },
    ],
  },
  // T1006 — write a diary-typed observation
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'diary.write',
    description:
      "memory.diary.write (mutate) — store an observation with type='diary' (thin wrapper over observe)",
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['text'],
    params: [
      { name: 'text', type: 'string', required: true, description: 'Diary entry text' },
      { name: 'title', type: 'string', required: false, description: 'Optional title' },
      {
        name: 'sourceSessionId',
        type: 'string',
        required: false,
        description: 'Session that produced this entry',
      },
      { name: 'agent', type: 'string', required: false, description: 'Agent provenance' },
    ],
  },
  // T792 — promote entry to verified=true (project-orchestrator or owner only)
  // T1258 E1 migration shim: 'cleo-prime' accepted as legacy alias for 'project-orchestrator'
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'verify',
    description:
      'memory.verify (mutate) — flip verified=1 on a brain entry; requires project-orchestrator or owner identity',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      { name: 'id', type: 'string', required: true, description: 'Brain entry ID to verify' },
      {
        name: 'agent',
        type: 'string',
        required: false,
        description:
          "Caller identity ('project-orchestrator' or 'owner'). Legacy alias 'cleo-prime' accepted per T1258 E1 migration shim. Omit for terminal invocation.",
      },
    ],
  },
  // T1004 — flush in-flight observations + WAL checkpoint before context compaction
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'precompact-flush',
    description:
      'memory.precompact-flush (mutate) — flush in-flight brain observations and issue a WAL checkpoint before context window compaction',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // T1003 — staged graph backfill operations
  {
    gateway: 'query',
    domain: 'memory',
    operation: 'backfill.list',
    description:
      'memory.backfill.list (query) — list staged backfill runs with status (pending/approved/rolled-back)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'backfill.run',
    description:
      'memory.backfill.run (mutate) — stage a new graph backfill run (rows held pending approval)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'source',
        type: 'string',
        required: false,
        description: 'Source of the reviewed backfill request.',
      },
      { name: 'kind', type: 'string', required: false, description: 'Backfill classification.' },
      {
        name: 'targetTable',
        type: 'string',
        required: false,
        description: 'Derived brain_page_nodes target only.',
      },
      {
        name: 'nodeIds',
        type: 'array',
        required: false,
        description:
          'Exact qualified graph node IDs to stage; all must resolve to missing, eligible typed sources.',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'backfill.approve',
    description:
      'memory.backfill.approve (mutate) — approve a staged backfill run (commits rows to live tables)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['runId'],
    params: [
      { name: 'runId', type: 'string', required: true, description: 'Backfill run ID to approve' },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'memory',
    operation: 'backfill.rollback',
    description:
      'memory.backfill.rollback (mutate) — rollback a backfill run (removes staged/committed rows)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['runId'],
    params: [
      { name: 'runId', type: 'string', required: true, description: 'Backfill run ID to rollback' },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'stage.record',
    description: 'pipeline.stage.record (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'stage', 'status'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Epic or task ID',
      },
      {
        name: 'stage',
        type: 'string',
        required: true,
        description: 'Lifecycle stage to record',
      },
      {
        name: 'status',
        type: 'string',
        required: true,
        description: 'Stage status to record',
      },
      {
        name: 'notes',
        type: 'string',
        required: false,
        description: 'Notes for the stage record',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'stage.skip',
    description: 'pipeline.stage.skip (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'stage', 'reason'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Epic or task ID',
      },
      {
        name: 'stage',
        type: 'string',
        required: true,
        description: 'Lifecycle stage to skip',
      },
      {
        name: 'reason',
        type: 'string',
        required: true,
        description: 'Why the stage is skipped (audit)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'stage.reset',
    description: 'pipeline.stage.reset (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'stage', 'reason'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Epic or task ID',
      },
      {
        name: 'stage',
        type: 'string',
        required: true,
        description: 'Lifecycle stage to reset',
      },
      {
        name: 'reason',
        type: 'string',
        required: true,
        description: 'Why the stage is reset (audit)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
    // Rewinds recorded lifecycle progress: remote callers need a signed confirm ticket.
    mcpApprovalRequired: true,
  },
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'stage.gate.pass',
    description: 'pipeline.stage.gate.pass (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'gateName'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Epic or task ID',
      },
      {
        name: 'gateName',
        type: 'string',
        required: true,
        description: 'Name of the stage gate to pass',
      },
      {
        name: 'agent',
        type: 'string',
        required: false,
        description: 'Agent that performed the gate check (default system)',
      },
      {
        name: 'notes',
        type: 'string',
        required: false,
        description: 'Notes for the gate pass',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'stage.gate.fail',
    description: 'pipeline.stage.gate.fail (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId', 'gateName'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Epic or task ID',
      },
      {
        name: 'gateName',
        type: 'string',
        required: true,
        description: 'Name of the stage gate to fail',
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description: 'Why the gate failed',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  // pipeline manifest mutate operations (T5241 — moved from memory)
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'manifest.append',
    description:
      'pipeline.manifest.append (mutate) — append entry to pipeline_manifest (SQLite table per ADR-027)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['entry'],
    params: [
      {
        name: 'entry',
        type: 'string',
        required: true,
        description: 'entry parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'manifest.update',
    description:
      'pipeline.manifest.update (mutate) — change only the given fields of a manifest entry; linkTask adds a linked task (T13678)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      { name: 'id', type: 'string', required: true, description: 'Manifest entry id' },
      {
        name: 'linkTask',
        type: 'string',
        required: false,
        description: 'Task id to add to linked_tasks',
      },
      { name: 'title', type: 'string', required: false, description: 'New title' },
      { name: 'topics', type: 'array', required: false, description: 'Replacement topics' },
      {
        name: 'key_findings',
        type: 'array',
        required: false,
        description: 'Replacement key findings',
      },
      { name: 'status', type: 'string', required: false, description: 'New status' },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'manifest.archive',
    description: 'pipeline.manifest.archive (mutate) — archive old manifest entries',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['beforeDate'],
    params: [
      {
        name: 'beforeDate',
        type: 'string',
        required: true,
        description: 'beforeDate parameter',
      },
    ] satisfies ParamDef[],
  },
  // T5326: Phase mutation operations
  {
    gateway: 'mutate' as const,
    domain: 'pipeline' as const,
    operation: 'phase.set',
    description: 'Set the active phase',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['phaseId'],
    params: [
      {
        name: 'phaseId',
        type: 'string',
        required: true,
        description: 'Phase slug to set as current',
      },
      {
        name: 'rollback',
        type: 'boolean',
        required: false,
        description: 'Allow backward phase movement',
      },
      { name: 'force', type: 'boolean', required: false, description: 'Skip confirmation prompt' },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Preview changes without modifying files',
      },
    ],
  },
  // phase.start and phase.complete removed — merged into phase.set via action param (T5615)
  {
    gateway: 'mutate' as const,
    domain: 'pipeline' as const,
    operation: 'phase.advance',
    description: 'Complete current phase and start next',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'force',
        type: 'boolean',
        required: false,
        description: 'Skip validation and interactive prompt',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'pipeline' as const,
    operation: 'phase.rename',
    description: 'Rename a phase and update all task references',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['oldName', 'newName'],
    params: [
      {
        name: 'oldName',
        type: 'string',
        required: true,
        description: 'oldName parameter',
      },
      {
        name: 'newName',
        type: 'string',
        required: true,
        description: 'newName parameter',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate' as const,
    domain: 'pipeline' as const,
    operation: 'phase.delete',
    description: 'Delete a phase with task reassignment protection',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['phaseId'],
    params: [
      { name: 'phaseId', type: 'string', required: true, description: 'Phase slug to delete' },
      {
        name: 'reassignTo',
        type: 'string',
        required: false,
        description: 'Reassign tasks to another phase',
      },
      { name: 'force', type: 'boolean', required: false, description: 'Required safety flag' },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'check',
    operation: 'compliance.record',
    description: 'check.compliance.record (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'check',
    operation: 'test.run',
    description: 'check.test.run (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'check',
    operation: 'compliance.sync',
    description: 'check.compliance.sync (mutate) — sync project compliance metrics to global',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'check',
    operation: 'gate.set',
    description:
      'check.gate.set (mutate) — write path of former gate.verify; set/reset gates (T5615)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task whose verification gates are set',
      },
      {
        name: 'gate',
        type: 'string',
        required: false,
        description: 'Gate name to set (e.g. implemented, testsPassed, qaPassed)',
      },
      {
        name: 'value',
        type: 'boolean',
        required: false,
        description: 'Gate value (default true)',
      },
      {
        name: 'agent',
        type: 'string',
        required: false,
        description: 'Agent recording the gate',
      },
      {
        name: 'all',
        type: 'boolean',
        required: false,
        description: 'Set every gate',
      },
      {
        name: 'reset',
        type: 'boolean',
        required: false,
        description: 'Reset gates to unset',
      },
      {
        name: 'evidence',
        type: 'string',
        required: false,
        description: 'Evidence atoms (e.g. commit:<sha>;files:<path>;tool:<name>)',
      },
      {
        name: 'sessionId',
        type: 'string',
        required: false,
        description: 'Session recording the gate',
      },
      {
        name: 'sharedEvidence',
        type: 'boolean',
        required: false,
        description: 'Acknowledge evidence reuse across more than 3 tasks in one session',
      },
      {
        name: 'noRun',
        type: 'boolean',
        required: false,
        description: 'Serve typed gates from the result cache only; execute none',
      },
      {
        name: 'runTyped',
        type: 'boolean',
        required: false,
        description: 'Execute uncached typed gates during this write (refused over cleo-rpc)',
      },
      {
        name: 'req',
        type: 'string',
        required: false,
        description: 'Run and cache only these comma-separated typed-gate REQ-IDs',
      },
      {
        name: 'criterion',
        type: 'boolean',
        required: false,
        description: 'Record a per-criterion receipt from evidence instead of a gate',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  // T1006 — human-readable breakdown of why gates pass/fail for a task
  {
    gateway: 'query',
    domain: 'check',
    operation: 'verify.explain',
    description:
      'check.verify.explain (query) — show evidence atoms + gate state for a task in human-readable format (read-only)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID to explain verification state for (e.g. T1006)',
      },
    ],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'release.list',
    description: 'List all releases from release_manifests table',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'release.show',
    description: 'Show details for a specific release version',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'version parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'release.channel.show',
    description: 'Show the current release channel based on git branch (latest/beta/alpha)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'pipeline',
    operation: 'release.pr-status',
    description:
      'Poll GitHub CI check statuses for the open release PR matching release/v<version> (T9095)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'Release version (e.g. 2026.5.43 or v2026.5.43)',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  // release.prepare/changelog/commit/tag/push/gates.run removed — merged into release.ship via step param (T5615)
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'release.cancel',
    description: 'pipeline.release.cancel (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'version parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'release.rollback',
    description: 'pipeline.release.rollback (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // pipeline.release.ship removed in T9540 (Phase 6 of T9499) — the legacy
  // `releaseShip` monolith was deleted. `cleo release ship` is still a
  // deprecated CLI alias (R-420) but now forwards to `release.plan` +
  // `release.open` (handled by the release domain), not the pipeline domain.
  {
    gateway: 'mutate',
    domain: 'pipeline',
    operation: 'release.rollback.full',
    description:
      'Full rollback: delete git tag (local + remote), revert release commit, remove manifest record (T820 RELEASE-05)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'version parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'init',
    description: 'admin.init (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'scaffold-hub',
    description:
      'admin.scaffold-hub (mutate) — create CleoOS Hub dirs (global-recipes, pi-extensions, cant-workflows, agents) and seed starter justfile',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'config.set',
    description: 'admin.config.set (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'config.set-preset',
    description:
      'admin.config.set-preset (mutate) — apply a strictness preset (strict, standard, minimal)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['preset'],
    params: [
      {
        name: 'preset',
        type: 'string',
        required: true,
        description: 'Preset name: strict | standard | minimal',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'config.unset',
    description:
      'admin.config.unset (mutate) — remove a key from a scoped config file (idempotent) (T11917)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['key'],
    params: [
      {
        name: 'key',
        type: 'string',
        required: true,
        description: 'Dot-notation config key to remove',
        cli: { positional: true },
      },
      {
        name: 'global',
        type: 'boolean',
        required: false,
        description: 'Remove from the global file instead of the project file',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'backup',
    description: 'admin.backup (query) — list available backups (read-only)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'backup',
    description: 'admin.backup (mutate) — absorbs restore and backup.restore via action param',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'action',
        type: 'string',
        required: false,
        description:
          'Omit to create a backup; restore, keep and release take backupId, restore.file takes file',
        enum: ['restore', 'restore.file', 'keep', 'release'],
      },
      {
        name: 'type',
        type: 'string',
        required: false,
        description: 'Kind of the new backup, a plain name (default: snapshot)',
      },
      {
        name: 'note',
        type: 'string',
        required: false,
        description: 'Note to keep with the new backup',
      },
      {
        name: 'keep',
        type: 'string',
        required: false,
        description: 'Keep the new backup from every rotation, and why',
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description: 'keep, release: why',
      },
      {
        name: 'backupId',
        type: 'string',
        required: false,
        description: 'ID of the backup to restore, keep or release',
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Which backup the ID names: of this project (default) or of the global store',
        enum: ['project', 'global'],
      },
      {
        name: 'force',
        type: 'boolean',
        required: false,
        description: 'Restore over data that is already there',
      },
      {
        name: 'confirmOwnerStore',
        type: 'boolean',
        required: false,
        description: 'Allow a restore from a worktree to replace the store of the owning project',
      },
      {
        name: 'file',
        type: 'string',
        required: false,
        description: 'Backup file to restore (action restore.file)',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Show what restore.file would do and write nothing',
      },
      {
        name: 'destination',
        type: 'string',
        required: false,
        description: 'Directory for the new backup, outside the rotation',
      },
      {
        name: 'includeGlobal',
        type: 'boolean',
        required: false,
        description: 'Also back up the global store',
      },
    ],
  },
  // admin.restore and admin.backup.restore removed — merged into admin.backup via action param (T5615)
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'migrate',
    description: 'admin.migrate (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'cleanup',
    description: 'admin.cleanup (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'job.cancel',
    description: 'admin.job.cancel (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'safestop',
    description: 'admin.safestop (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'inject.generate',
    description: 'admin.inject.generate (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // admin.sequence (mutate) removed — duplicate name; expose via config.set if needed (T5615)
  // tools.issue.add.bug/feature/help moved to ct-github-issues plugin (T5615)
  // tools.issue.generate.config removed — stub with no runtime need (T5615)
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'skill.install',
    description: 'tools.skill.install (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'name',
        type: 'string',
        required: false,
        description: 'Name to install the skill under',
      },
      {
        name: 'source',
        type: 'string',
        required: false,
        description:
          'Where the skill comes from: library:NAME (default), owner/repo, a GitHub or GitLab URL, @author/name, or a local path at the command line',
      },
      {
        name: 'isGlobal',
        type: 'boolean',
        required: false,
        description: 'Install for every project (default) or for this one',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'skill.uninstall',
    description: 'tools.skill.uninstall (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'name',
        type: 'string',
        required: false,
        description: 'Name of the installed skill',
      },
      {
        name: 'isGlobal',
        type: 'boolean',
        required: false,
        description: 'Remove the global install (default) or that of this project',
      },
    ],
  },
  // skill.enable/disable removed — aliases for install/uninstall (T5615)
  // skill.configure removed — stub with no real behavior (T5615)
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'skill.refresh',
    description: 'tools.skill.refresh (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'provider.inject',
    description: 'tools.provider.inject (mutate)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // === adapter sub-domain (T5240) ===
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'adapter.list',
    description: 'tools.adapter.list (query) — list all discovered provider adapters',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'adapter.show',
    description: 'tools.adapter.show (query) — show details for a specific adapter',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [{ name: 'id', type: 'string', required: true, description: 'Adapter ID' }],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'adapter.capabilities',
    description: 'tools.adapter.capabilities (query) — negotiated host capabilities and gaps',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      {
        name: 'id',
        type: 'string',
        required: true,
        description: 'Host ID from the host-plugin specification',
        cli: { positional: true },
      },
      {
        name: 'compact',
        type: 'boolean',
        required: false,
        description: 'Return the full structured report without duplicate display text',
      },
    ] satisfies ParamDef[],
    mcpExposed: true, // Local host observation only. Never include in the remote RPC allowlist.
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'adapter.detect',
    description: 'tools.adapter.detect (query) — detect active providers in current environment',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'tools',
    operation: 'adapter.health',
    description: 'tools.adapter.health (query) — health status for adapters',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'id',
        type: 'string',
        required: false,
        description: 'Specific adapter ID (omit for all)',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'adapter.activate',
    description: 'tools.adapter.activate (mutate) — load and activate a provider adapter',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [{ name: 'id', type: 'string', required: true, description: 'Adapter ID to activate' }],
  },
  {
    gateway: 'mutate',
    domain: 'tools',
    operation: 'adapter.dispose',
    description: 'tools.adapter.dispose (mutate) — dispose one or all adapters',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'id',
        type: 'string',
        required: false,
        description: 'Adapter ID (omit to dispose all)',
      },
    ],
  },
  // T4916: Global install refresh
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'install.global',
    description: 'Refresh global CLEO setup: provider files, configs, ~/.agents/AGENTS.md',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // admin.grade/grade.list/archive.stats moved to check domain (T5615)
  // admin.token.summary/list/show merged into admin.token (query) (T5615)
  {
    gateway: 'query',
    domain: 'admin',
    operation: 'token',
    description:
      'admin.token (query) — summarize/list/show token telemetry; absorbs token.summary, token.list, token.show via action param',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'action',
        type: 'string',
        required: false,
        description: 'Action: summary (default), list, or show',
      },
      { name: 'tokenId', type: 'string', required: false, description: 'Token ID for show action' },
      { name: 'provider', type: 'string', required: false, description: 'Filter by provider' },
      { name: 'transport', type: 'string', required: false, description: 'Filter by transport' },
      { name: 'domain', type: 'string', required: false, description: 'Filter by domain' },
      {
        name: 'operationName',
        type: 'string',
        required: false,
        description: 'Filter by operation name',
      },
      { name: 'sessionId', type: 'string', required: false, description: 'Filter by session ID' },
      { name: 'taskId', type: 'string', required: false, description: 'Filter by task ID' },
      { name: 'limit', type: 'number', required: false, description: 'Maximum records to return' },
      {
        name: 'offset',
        type: 'number',
        required: false,
        description: 'Skip this many records before returning results',
      },
    ],
  },
  // admin.token.record/delete/clear merged into admin.token (mutate) (T5615)
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'token',
    description:
      'admin.token (mutate) — record/delete/clear token telemetry; absorbs token.record, token.delete, token.clear via action param',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'action',
        type: 'string',
        required: false,
        description: 'Action: record (default), delete, or clear',
      },
      {
        name: 'tokenId',
        type: 'string',
        required: false,
        description: 'Token ID for delete action',
      },
    ],
  },

  // ADR operations (ADR-017 §2, Tier 2 — admin domain)
  // admin.adr.list merged into adr.find (absent query = list all) (T5615)
  {
    gateway: 'query' as const,
    domain: 'admin',
    operation: 'adr.show',
    description: 'admin.adr.show (query) — retrieve single ADR by ID with frontmatter',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['adrId'],
    params: [
      {
        name: 'adrId',
        type: 'string',
        required: true,
        description: 'adrId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate' as const,
    domain: 'admin',
    operation: 'adr.sync',
    description:
      'admin.adr.sync (mutate) — sync docs/adr/ markdown files into architecture_decisions DB table; absorbs adr.validate via validate flag',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // admin.adr.validate removed — merged into adr.sync via validate flag (T5615)
  {
    gateway: 'query' as const,
    domain: 'admin',
    operation: 'adr.find',
    description: 'admin.adr.find (query) — fuzzy search ADRs; absorbs adr.list when query absent',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'query',
        type: 'string',
        required: false,
        description: 'Search query (omit to list all ADRs)',
      },
      { name: 'status', type: 'string', required: false, description: 'Filter ADRs by status' },
      {
        name: 'since',
        type: 'string',
        required: false,
        description: 'Filter ADRs created on or after this date',
      },
      { name: 'limit', type: 'number', required: false, description: 'Maximum ADRs to return' },
      {
        name: 'offset',
        type: 'number',
        required: false,
        description: 'Skip this many ADRs before returning results',
      },
    ],
  },
  // admin.doctor removed — merged into admin.health via mode:"diagnose" param (T5615)
  // admin.fix removed — merged into admin.health (mutate) via mode:"repair" param (T5615)
  {
    gateway: 'mutate' as const,
    domain: 'admin',
    operation: 'health',
    description:
      'admin.health (mutate) — auto-fix failed health/doctor checks; mode:"repair" form of admin.health query (T5615)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // admin.context.inject moved from session.context.inject (T5615)
  {
    gateway: 'mutate' as const,
    domain: 'admin',
    operation: 'context.inject',
    description:
      'admin.context.inject (mutate) — inject protocol content into session context; moved from session domain (T5615)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['protocolType'],
    params: [
      {
        name: 'protocolType',
        type: 'string',
        required: true,
        description: 'protocolType parameter',
      },
    ] satisfies ParamDef[],
  },
  // admin.snapshot.export/export.tasks merged into admin.export via scope param (T5615)
  {
    gateway: 'query' as const,
    domain: 'admin',
    operation: 'export',
    description:
      'admin.export (query) — export tasks; absorbs snapshot.export and export.tasks via scope param',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // admin.snapshot.import/import.tasks merged into admin.import via scope param (T5615)
  {
    gateway: 'mutate' as const,
    domain: 'admin',
    operation: 'import',
    description:
      'admin.import (mutate) — import tasks; absorbs snapshot.import and import.tasks via scope param',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['file'],
    params: [
      {
        name: 'file',
        type: 'string',
        required: true,
        description: 'file parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate' as const,
    domain: 'admin',
    operation: 'detect',
    description: 'Refresh project-context.json — re-detect project type, framework, and LLM hints',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query' as const,
    domain: 'admin',
    operation: 'smoke',
    description: 'admin.smoke (query) — operational smoke test: one read-only query per domain',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query' as const,
    domain: 'admin',
    operation: 'smoke.provider',
    description:
      'admin.smoke.provider (query) — ADR-049 harness sovereignty probe: verify adapter shape, DB locality, hooks, spawn, and agent folder for a named provider',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['provider'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description:
          'Provider ID to probe (claude-code | claude-sdk | codex | cursor | gemini-cli | kimi | openai-sdk | opencode | pi)',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'admin',
    operation: 'hooks.matrix',
    description:
      'admin.hooks.matrix (query) — cross-provider hook support matrix using CAAMP canonical taxonomy',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'providerIds',
        type: 'string',
        required: false,
        description: 'Limit matrix to specific provider IDs (default: all mapped providers)',
      },
      {
        name: 'detectProvider',
        type: 'boolean',
        required: false,
        description: 'Detect current runtime provider (default: true)',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'admin',
    operation: 'tool-tree',
    description:
      'admin.tool-tree (query) — the whole tool tree in one call: every CLI command and subcommand with args, every operation with params and examples, the MCP tool name of each exposed operation, and the gaps between the three surfaces',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    mcpExposed: true,
    params: [
      {
        name: 'domain',
        type: 'string',
        required: false,
        description:
          'Keep only operations of this domain (and the CLI commands that dispatch to it)',
        cli: { flag: 'domain' },
      },
      {
        name: 'command',
        type: 'string',
        required: false,
        description:
          "Select a CLI root with its operation links or a quoted path such as 'memory find' for just that subtree. Nested paths cannot be combined with domain or mcpOnly.",
        cli: { flag: 'command' },
      },
      {
        name: 'mcpOnly',
        type: 'boolean',
        required: false,
        description: 'Keep only MCP-exposed operations and drop the CLI tree',
        cli: { flag: 'mcp-only' },
      },
      {
        name: 'detail',
        type: 'string',
        required: false,
        description:
          'Detail level: full (default: descriptions, args, tiers, params, examples and CLI links), index (one-line descriptions and links) or names (paths, operation keys and MCP tool names only). Slice full with domain or command',
        enum: ['names', 'index', 'full'],
        cli: { flag: 'detail' },
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'admin',
    operation: 'map',
    description: 'admin.map (query) — analyze codebase structure, return structured mapping',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'focus',
        type: 'string',
        required: false,
        description:
          'Focus analysis on one area: stack, architecture, structure, conventions, testing, integrations, concerns',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'admin',
    operation: 'map',
    description: 'admin.map (mutate) — analyze codebase and store findings to brain.db',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'focus',
        type: 'string',
        required: false,
        description:
          'Focus analysis on one area: stack, architecture, structure, conventions, testing, integrations, concerns',
      },
    ],
  },

  // ---------------------------------------------------------------------------
  // T1061 — nexus.augment (PreToolUse hook augmenter + T1058 search-code alias)
  // ---------------------------------------------------------------------------
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'augment',
    description: 'nexus.augment (query) — BM25 symbol context for PreToolUse hooks and search-code',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['pattern'],
    params: [
      { name: 'pattern', type: 'string', required: true, description: 'Symbol name or pattern' },
      { name: 'limit', type: 'number', required: false, description: 'Max results (default 5)' },
    ],
  },

  // ---------------------------------------------------------------------------
  // nexus.share — multi-contributor operations
  // ---------------------------------------------------------------------------
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'share.status',
    description: 'nexus.share.status (query) — sharing status',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // nexus.share.remotes removed — git CLI wrapper (T5615)
  // nexus.share.sync.status removed — git CLI wrapper (T5615)
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'share.snapshot.export',
    description: 'nexus.share.snapshot.export (mutate) — export project snapshot',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'share.snapshot.import',
    description: 'nexus.share.snapshot.import (mutate) — import project snapshot',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // nexus.share.sync.gitignore/remote.add/remote.remove/share.push/share.pull removed — git wrappers (T5615)

  // ---------------------------------------------------------------------------
  // nexus — Cross-project coordination (BRAIN Network)
  // ---------------------------------------------------------------------------

  // Query operations
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'status',
    description: 'nexus.status (query) — overall NEXUS health status',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'list',
    description: 'nexus.list (query) — list all registered NEXUS projects',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'show',
    description: 'nexus.show (query) — show a specific project by name or hash',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['name'],
    params: [
      {
        name: 'name',
        type: 'string',
        required: true,
        description: 'name parameter',
      },
    ] satisfies ParamDef[],
  },
  // nexus.query renamed to nexus.resolve — 'query' violates VERB-STANDARDS (T5615)
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'resolve',
    description:
      'nexus.resolve (query) — resolve a cross-project project:taskId reference; renamed from nexus.query (T5615)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['query'],
    params: [
      {
        name: 'query',
        type: 'string',
        required: true,
        description: 'query parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'deps',
    description: 'nexus.deps (query) — cross-project dependency analysis',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['query'],
    params: [
      {
        name: 'query',
        type: 'string',
        required: true,
        description: 'query parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'graph',
    description: 'nexus.graph (query) — global dependency graph across all projects',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'path.show',
    description: 'nexus.path.show (query) — show critical dependency path across projects',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'blockers.show',
    description: 'nexus.blockers.show (query) — show blocking impact for a task query',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['query'],
    params: [
      {
        name: 'query',
        type: 'string',
        required: true,
        description: 'query parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'orphans.list',
    description: 'nexus.orphans.list (query) — list orphaned cross-project dependencies',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // nexus.critical-path/blocking/orphans removed — aliases for path.show/blockers.show/orphans.list (T5615)
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'discover',
    description: 'nexus.discover (query) — discover related tasks across registered projects',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['query'],
    params: [
      {
        name: 'query',
        type: 'string',
        required: true,
        description: 'query parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'search',
    description: 'nexus.search (query) — search for patterns across registered projects',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['pattern'],
    params: [
      {
        name: 'pattern',
        type: 'string',
        required: true,
        description: 'pattern parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },

  // Mutate operations
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'init',
    description: 'nexus.init (mutate) — initialize NEXUS (creates registry and directories)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'register',
    description: 'nexus.register (mutate) — register a project in NEXUS',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['path'],
    params: [
      {
        name: 'path',
        type: 'string',
        required: true,
        description: 'path parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'unregister',
    description: 'nexus.unregister (mutate) — remove a project from NEXUS',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['name'],
    params: [
      {
        name: 'name',
        type: 'string',
        required: true,
        description: 'name parameter',
      },
    ] satisfies ParamDef[],
  },
  // nexus.sync.all merged into nexus.sync via optional name param (T5615)
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'sync',
    description:
      'nexus.sync (mutate) — sync project(s) metadata; absorbs sync.all when name omitted',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'name',
        type: 'string',
        required: false,
        description: 'Project name to sync (omit to sync all)',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'permission.set',
    description: 'nexus.permission.set (mutate) — update project permissions',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['name', 'level'],
    params: [
      {
        name: 'name',
        type: 'string',
        required: true,
        description: 'name parameter',
      },
      {
        name: 'level',
        type: 'string',
        required: true,
        description: 'level parameter',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'reconcile',
    description: 'nexus.reconcile (mutate) — reconcile project identity with global nexus registry',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },

  // ---------------------------------------------------------------------------
  // nexus.transfer — Cross-project task transfer (T046)
  // ---------------------------------------------------------------------------
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'transfer.preview',
    description: 'nexus.transfer.preview (query) — preview a cross-project task transfer',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskIds', 'sourceProject', 'targetProject'],
    params: [
      { name: 'taskIds', type: 'array', required: true, description: 'Task IDs to transfer' },
      {
        name: 'sourceProject',
        type: 'string',
        required: true,
        description: 'Source project name or hash',
      },
      {
        name: 'targetProject',
        type: 'string',
        required: true,
        description: 'Target project name or hash',
      },
      {
        name: 'mode',
        type: 'string',
        required: false,
        description: "Transfer mode: 'copy' (default) or 'move'",
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: "Transfer scope: 'subtree' (default) or 'single'",
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'transfer',
    description: 'nexus.transfer (mutate) — transfer tasks between NEXUS projects',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['taskIds', 'sourceProject', 'targetProject'],
    params: [
      { name: 'taskIds', type: 'array', required: true, description: 'Task IDs to transfer' },
      {
        name: 'sourceProject',
        type: 'string',
        required: true,
        description: 'Source project name or hash',
      },
      {
        name: 'targetProject',
        type: 'string',
        required: true,
        description: 'Target project name or hash',
      },
      {
        name: 'mode',
        type: 'string',
        required: false,
        description: "Transfer mode: 'copy' (default) or 'move'",
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: "Transfer scope: 'subtree' (default) or 'single'",
      },
      {
        name: 'onConflict',
        type: 'string',
        required: false,
        description: "Conflict strategy: 'rename' (default), 'skip', 'duplicate', 'fail'",
      },
      {
        name: 'transferBrain',
        type: 'boolean',
        required: false,
        description: 'Whether to transfer brain observations (default: false)',
      },
    ],
  },
  // T1006 / T1013 — highest-weight symbols from nexus_relations.weight (T998)
  {
    gateway: 'query',
    domain: 'nexus',
    operation: 'top-entries',
    description:
      'nexus.top-entries (query) — top-weighted symbols from nexus_relations by weight DESC (Hebbian plasticity aggregate)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum entries to return (default: 20)',
      },
      {
        name: 'kind',
        type: 'string',
        required: false,
        description: 'Filter by nexus_nodes.kind (e.g. function, method, class, interface)',
      },
    ],
  },
  // T1013 — impact analysis with optional `why` reasons[]
  {
    gateway: 'query',
    domain: 'nexus',
    operation: 'impact',
    description:
      'Find upstream callers of a symbol and report graph coverage. Stale indexes may refresh.',
    mcpExposed: true,
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['symbol'],
    params: [
      {
        name: 'symbol',
        type: 'string',
        required: true,
        description: 'Qualified symbol ID, exact name or case-insensitive substring',
      },
      {
        name: 'why',
        type: 'boolean',
        required: false,
        description:
          'Append reasons[] per affected symbol (caller count, edge strength, hop depth). Default false',
      },
      {
        name: 'depth',
        type: 'number',
        required: false,
        description: 'Maximum BFS depth (default 3, capped at 5)',
      },
      {
        name: 'projectId',
        type: 'string',
        required: false,
        description: 'Override project ID (default: auto-detected from cwd)',
      },
      {
        name: 'coverageDetail',
        type: 'boolean',
        required: false,
        description: 'Return all coverage reasons instead of a sample',
      },
      {
        name: 'noRefresh',
        type: 'boolean',
        required: false,
        description: 'Read the existing graph without refreshing it',
      },
      {
        name: 'allowStale',
        type: 'boolean',
        required: false,
        description: 'Allow an answer from a stale graph',
      },
      {
        name: 'requireFresh',
        type: 'boolean',
        required: false,
        description: 'Refuse stale results with E_NEXUS_INDEX_STALE',
      },
    ],
  },

  // ---------------------------------------------------------------------------
  // T1115 — Living Brain primitives (5 verbs)
  // ---------------------------------------------------------------------------
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'full-context',
    description:
      'nexus.full-context (query) — full 5-substrate Living Brain context for a code symbol (NEXUS callers/callees, BRAIN memories, TASKS, sentient proposals, conduit threads)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['symbol'],
    params: [
      {
        name: 'symbol',
        type: 'string',
        required: true,
        description: 'Symbol name or nexus node ID',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'task-footprint',
    description:
      'nexus.task-footprint (query) — full code impact for a task: files, symbols, blast radius, brain observations, decisions, risk tier',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID (e.g., T001)',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'brain-anchors',
    description:
      'nexus.brain-anchors (query) — code anchors for a brain memory entry: linked nexus nodes, tasks that touched them, plasticity signal',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['entryId'],
    params: [
      {
        name: 'entryId',
        type: 'string',
        required: true,
        description: 'Brain entry node ID (e.g., observation:abc123)',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'why',
    description:
      'nexus.why (query) — causal trace: why is a code symbol structured this way? walks BRAIN decisions, observations, and tasks',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['symbol'],
    params: [
      {
        name: 'symbol',
        type: 'string',
        required: true,
        description: 'Symbol name or nexus node ID to trace',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'impact-full',
    description:
      'nexus.impact-full (query) — merged structural + task + brain impact report for a code symbol',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['symbol'],
    params: [
      {
        name: 'symbol',
        type: 'string',
        required: true,
        description: 'Symbol name or nexus node ID to analyze',
      },
    ],
  },

  // ---------------------------------------------------------------------------
  // T1116 — Code Intelligence CLI surface (4 verbs)
  // ---------------------------------------------------------------------------
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'route-map',
    description:
      'nexus.route-map (query) — display all routes with their handlers and dependencies for a project (route ID, handler name, HTTP method/path, dep count, caller count)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'projectId',
        type: 'string',
        required: false,
        description: 'Project identifier (auto-derived from project root if omitted)',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'shape-check',
    description:
      'nexus.shape-check (query) — check response shape compatibility between a route handler and its callers; returns per-caller compatibility status and recommendations',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['routeSymbol'],
    params: [
      {
        name: 'routeSymbol',
        type: 'string',
        required: true,
        description: 'Route symbol ID (format: <filePath>::<routeName>)',
      },
      {
        name: 'projectId',
        type: 'string',
        required: false,
        description: 'Project identifier (auto-derived from project root if omitted)',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'search-code',
    description:
      'nexus.search-code (query) — BM25 search of code symbols in nexus.db; returns symbol names, kinds, file paths, and relevance scores',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['pattern'],
    params: [
      {
        name: 'pattern',
        type: 'string',
        required: true,
        description: 'Search query (symbol name, file pattern, or keyword)',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Max results (default: 10)',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'wiki',
    description:
      'nexus.wiki (query) — generate community-grouped wiki index from the nexus code graph; scaffold mode when LOOM provider unavailable',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'outputDir',
        type: 'string',
        required: false,
        description: 'Output directory for wiki files (default: <projectRoot>/.cleo/wiki)',
      },
      {
        name: 'communityFilter',
        type: 'string',
        required: false,
        description: 'Filter generation to a single community ID (e.g. "community:3")',
      },
      {
        name: 'incremental',
        type: 'boolean',
        required: false,
        description:
          'Only regenerate communities whose symbols changed since last wiki run (uses .cleo/wiki-state.json)',
      },
    ],
  },

  // T1117 — contracts + ingestion bridge (2 query, 3 mutate)
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'contracts-show',
    description:
      'nexus.contracts-show (query) — show contract compatibility matrix between two registered projects; matches HTTP/gRPC/topic contracts and returns per-match compatibility scores',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['projectA', 'projectB'],
    params: [
      {
        name: 'projectA',
        type: 'string',
        required: true,
        description: 'First project name or ID',
      },
      {
        name: 'projectB',
        type: 'string',
        required: true,
        description: 'Second project name or ID',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'task-symbols',
    description:
      'nexus.task-symbols (query) — show code symbols touched by a task via task_touches_symbol forward-lookup; returns symbol label, kind, filePath, weight, matchStrategy',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID to look up (e.g. T001)',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'contracts-sync',
    description:
      'nexus.contracts-sync (mutate) — extract HTTP, gRPC, and topic contracts from a project and store them in nexus.db; idempotent upsert',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'repoPath',
        type: 'string',
        required: false,
        description: 'Path to project directory (default: cwd / projectRoot)',
      },
      {
        name: 'projectId',
        type: 'string',
        required: false,
        description: 'Override the project ID (default: auto-detected from repoPath)',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'contracts-link-tasks',
    description:
      'nexus.contracts-link-tasks (mutate) — link extracted contracts to tasks that touch their source symbols via task_touches_symbol edges; runs git-log task linker',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'repoPath',
        type: 'string',
        required: false,
        description: 'Path to project directory (default: cwd / projectRoot)',
      },
      {
        name: 'projectId',
        type: 'string',
        required: false,
        description: 'Override the project ID (default: auto-detected from repoPath)',
      },
    ],
  },

  // ---------------------------------------------------------------------------
  // T1080 — nexus.profile — user identity / preference profile (PSYCHE Wave 1)
  // ---------------------------------------------------------------------------

  // Query operations
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'profile.view',
    description:
      'nexus.profile.view (query) — list all user-profile traits, optionally filtered by minimum confidence',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'minConfidence',
        type: 'number',
        required: false,
        description: 'Minimum confidence threshold in [0.0, 1.0]. Defaults to 0.0.',
      },
      {
        name: 'includeSuperseded',
        type: 'boolean',
        required: false,
        description: 'Include superseded (deprecated) traits. Defaults to false.',
      },
    ],
  },
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'profile.get',
    description: 'nexus.profile.get (query) — fetch a single user-profile trait by key',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['traitKey'],
    params: [
      {
        name: 'traitKey',
        type: 'string',
        required: true,
        description: 'Trait key to retrieve (e.g. "prefers-zero-deps")',
        cli: { positional: true },
      },
    ],
  },

  // Mutate operations
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'profile.import',
    description:
      'nexus.profile.import (mutate) — import user-profile traits from a portable JSON file (default: ~/.cleo/user_profile.json)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'path',
        type: 'string',
        required: false,
        description: 'Absolute path to the JSON file. Defaults to ~/.cleo/user_profile.json.',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'profile.export',
    description:
      'nexus.profile.export (mutate) — export user-profile traits to a portable JSON file (default: ~/.cleo/user_profile.json)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'path',
        type: 'string',
        required: false,
        description: 'Absolute output path. Defaults to ~/.cleo/user_profile.json.',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'profile.reinforce',
    description:
      'nexus.profile.reinforce (mutate) — increment reinforcement count and boost confidence for a user-profile trait',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['traitKey'],
    params: [
      {
        name: 'traitKey',
        type: 'string',
        required: true,
        description: 'Key of the trait to reinforce',
        cli: { positional: true },
      },
      {
        name: 'source',
        type: 'string',
        required: false,
        description: 'Source identifier for this reinforcement event. Defaults to "manual".',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'profile.upsert',
    description:
      'nexus.profile.upsert (mutate) — create or update a user-profile trait in nexus.db',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['trait'],
    params: [
      {
        name: 'trait',
        type: 'string',
        required: true,
        description:
          'UserProfileTrait JSON object with traitKey, traitValue, confidence, source (accepted as JSON string at CLI boundary; parsed in dispatch handler)',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'profile.supersede',
    description:
      'nexus.profile.supersede (mutate) — mark a user-profile trait as superseded by another (T1139 supersession prep)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['oldKey', 'newKey'],
    params: [
      {
        name: 'oldKey',
        type: 'string',
        required: true,
        description: 'Trait key being deprecated',
      },
      {
        name: 'newKey',
        type: 'string',
        required: true,
        description: 'Trait key that replaces the old one',
      },
    ],
  },

  // ---------------------------------------------------------------------------
  // T1386 — nexus.sigil — peer-card identity (PSYCHE Wave 8 follow-up)
  // ---------------------------------------------------------------------------

  // Query: list every sigil currently stored in nexus.db
  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'sigil.list',
    description:
      'nexus.sigil.list (query) — list every sigil currently stored in nexus.db, optionally filtered by role',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'role',
        type: 'string',
        required: false,
        description:
          'Filter by role (e.g. "orchestrator", "lead", "worker", "specialist", "subagent")',
      },
    ],
  },

  // Mutate: populate sigils from canonical CANT agents
  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'sigil.sync',
    description:
      'nexus.sigil.sync (mutate) — populate the sigils table with one row per canonical CANT agent (cleo-subagent + 5 seed roles + 2 meta agents). Idempotent.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },

  // ---------------------------------------------------------------------------
  // T1510 — Phase 2 nexus dispatch ops
  // ---------------------------------------------------------------------------

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'clusters',
    description:
      'nexus.clusters (query) — list all detected Louvain community clusters for a project from nexus.db',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'projectId', type: 'string', required: false, description: 'Override project ID' },
      {
        name: 'repoPath',
        type: 'string',
        required: false,
        description: 'Path to project directory (default: cwd)',
      },
    ],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'flows',
    description:
      'nexus.flows (query) — list all detected execution flow nodes for a project from nexus.db',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'projectId', type: 'string', required: false, description: 'Override project ID' },
      {
        name: 'repoPath',
        type: 'string',
        required: false,
        description: 'Path to project directory (default: cwd)',
      },
    ],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'context',
    description:
      'nexus.context (query) — show callers, callees, community membership, and process participation for a code symbol',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['symbol'],
    params: [
      {
        name: 'symbol',
        type: 'string',
        required: true,
        description: 'Symbol name to look up',
        cli: { positional: true },
      },
      { name: 'projectId', type: 'string', required: false, description: 'Override project ID' },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Max callers/callees per side (default: 20)',
      },
      {
        name: 'content',
        type: 'boolean',
        required: false,
        description: 'Append source code content',
      },
    ],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'projects.list',
    description:
      'nexus.projects.list (query) — list all projects registered in the global nexus registry',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'projects.fleet',
    description:
      'nexus.projects.fleet (query) — fleet view: every project with its location on each device, last recorded git state (local, and remote as of the last fetch) and staleness; paged, counts first, read-only',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'device',
        type: 'string',
        required: false,
        description: 'Only locations on this device (device id, hostname, or current)',
      },
      {
        name: 'missing',
        type: 'boolean',
        required: false,
        description: 'Only projects with a missing location',
      },
      {
        name: 'dirty',
        type: 'boolean',
        required: false,
        description: 'Only projects with a dirty location',
      },
      {
        name: 'behind',
        type: 'boolean',
        required: false,
        description: 'Only projects with a location behind its upstream (as of the last fetch)',
      },
      {
        name: 'ahead',
        type: 'boolean',
        required: false,
        description: 'Only projects with a location ahead of its upstream (as of the last fetch)',
      },
      {
        name: 'stale',
        type: 'boolean',
        required: false,
        description: 'Only projects with a never-probed, old-probe or old-fetch location',
      },
      {
        name: 'errored',
        type: 'boolean',
        required: false,
        description: 'Only projects whose last probe recorded an error',
      },
      {
        name: 'staleAfterMs',
        type: 'number',
        required: false,
        description: 'Staleness window for probes, fetches and heartbeats (default 24h)',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Page size in projects (default 50, max 500; 0 = all)',
      },
      {
        name: 'offset',
        type: 'number',
        required: false,
        description: 'Projects skipped before the page',
      },
    ],
  },

  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'projects.register',
    description:
      'nexus.projects.register (mutate) — register a project in the global nexus registry',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['path'],
    params: [
      {
        name: 'path',
        type: 'string',
        required: true,
        description: 'Path to the project directory',
        cli: { positional: true },
      },
      { name: 'name', type: 'string', required: false, description: 'Custom project name' },
    ],
  },

  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'projects.remove',
    description: 'nexus.projects.remove (mutate) — remove a project from the global nexus registry',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['nameOrHash'],
    params: [
      {
        name: 'nameOrHash',
        type: 'string',
        required: true,
        description: 'Project name or hash to remove',
        cli: { positional: true },
      },
    ],
  },

  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'projects.scan',
    description:
      'nexus.projects.scan (mutate) — walk filesystem roots to discover unregistered .cleo/ project directories',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'roots',
        type: 'string',
        required: false,
        description: 'Comma-separated search roots',
      },
      {
        name: 'maxDepth',
        type: 'number',
        required: false,
        description: 'Maximum traversal depth (default: 4)',
      },
      {
        name: 'autoRegister',
        type: 'boolean',
        required: false,
        description: 'Auto-register discovered projects',
      },
      {
        name: 'includeExisting',
        type: 'boolean',
        required: false,
        description: 'Also report already-registered projects',
      },
    ],
  },

  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'projects.status',
    description:
      'nexus.projects.status (mutate) — probe and record git state of every project location on this device (bounded, parallel; no network unless fetch)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'fetch',
        type: 'boolean',
        required: false,
        description: 'Run git fetch per location first (network; off by default)',
      },
      {
        name: 'concurrency',
        type: 'number',
        required: false,
        description: 'Locations probed at once (default 8, max 64)',
      },
      {
        name: 'timeoutMs',
        type: 'number',
        required: false,
        description: 'Per-location git budget in ms (default 10000; 30000 with fetch)',
      },
      {
        name: 'staleAfterMs',
        type: 'number',
        required: false,
        description: 'A fetch older than this marks remote state stale (default 24h)',
      },
    ],
  },

  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'projects.clean',
    description:
      'nexus.projects.clean (mutate) — bulk-purge project registry rows matching configurable criteria',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Dry-run only (no deletions)',
      },
      {
        name: 'pattern',
        type: 'string',
        required: false,
        description: 'JS regex matched against project_path',
      },
      {
        name: 'includeTemp',
        type: 'boolean',
        required: false,
        description: 'Match .temp/ or OS temp-directory paths',
      },
      {
        name: 'includeTests',
        type: 'boolean',
        required: false,
        description: 'Match test/tmp/fixture paths',
      },
      {
        name: 'matchUnhealthy',
        type: 'boolean',
        required: false,
        description: 'Match unhealthy rows',
      },
      {
        name: 'matchNeverIndexed',
        type: 'boolean',
        required: false,
        description: 'Match never-indexed rows',
      },
      {
        name: 'matchOrphaned',
        type: 'boolean',
        required: false,
        description: 'Match rows whose project_path no longer exists on disk (T9117)',
      },
      {
        name: 'removeFs',
        type: 'boolean',
        required: false,
        description: 'After DB delete, rm -rf each matched on-disk directory (T9117)',
      },
      {
        name: 'vacuum',
        type: 'boolean',
        required: false,
        description:
          'After delete, VACUUM the global registry store (<cleoHome>/cleo.db) to reclaim space (T9117 · T12324)',
      },
    ],
  },

  {
    gateway: 'mutate' as const,
    domain: 'nexus',
    operation: 'refresh-bridge',
    description:
      'nexus.refresh-bridge (mutate) — regenerate .cleo/nexus-bridge.md from the existing nexus.db index',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'repoPath',
        type: 'string',
        required: false,
        description: 'Path to project directory (default: cwd)',
      },
      { name: 'projectId', type: 'string', required: false, description: 'Override project ID' },
    ],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'diff',
    description:
      'nexus.diff (query) — compare NEXUS index state between two git commits; shows new/removed relations and broken call chains',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'beforeRef',
        type: 'string',
        required: false,
        description: 'Git ref for "before" snapshot (default: HEAD~1)',
      },
      {
        name: 'afterRef',
        type: 'string',
        required: false,
        description: 'Git ref for "after" snapshot (default: HEAD)',
      },
      {
        name: 'repoPath',
        type: 'string',
        required: false,
        description: 'Repository path (default: cwd)',
      },
      { name: 'projectId', type: 'string', required: false, description: 'Override project ID' },
    ],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'query-cte',
    description:
      'nexus.query-cte (query) — execute a recursive CTE query against nexus.db; supports template aliases (callers-of, callees-of, co-changed, co-cited, path-between, community-members)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['cte'],
    params: [
      {
        name: 'cte',
        type: 'string',
        required: true,
        description: 'CTE SQL or template alias',
        cli: { positional: true },
      },
      {
        name: 'params',
        type: 'string',
        required: false,
        description: 'Comma-separated CTE parameters',
      },
    ],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'hot-paths',
    description:
      'nexus.hot-paths (query) — list highest-weight relation edges by Hebbian plasticity weight',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum edges to return (default: 20)',
      },
    ],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'hot-nodes',
    description: 'nexus.hot-nodes (query) — list symbols with highest aggregate Hebbian weight',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Maximum nodes to return (default: 20)',
      },
    ],
  },

  {
    gateway: 'query' as const,
    domain: 'nexus',
    operation: 'cold-symbols',
    description:
      'nexus.cold-symbols (query) — list cold symbols (stale access + low weight) as pruning candidates',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'days',
        type: 'number',
        required: false,
        description: 'Age threshold in days (default: 30)',
      },
    ],
  },

  // ---------------------------------------------------------------------------
  // sticky — Ephemeral notes for quick capture (T5282)
  // ---------------------------------------------------------------------------

  // Query operations
  {
    gateway: 'query' as const,
    domain: 'sticky',
    operation: 'list',
    description: 'sticky.list (query) — list sticky notes',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query' as const,
    domain: 'sticky',
    operation: 'show',
    description: 'sticky.show (query) — show a specific sticky note',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['stickyId'],
    params: [
      {
        name: 'stickyId',
        type: 'string',
        required: true,
        description: 'stickyId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },

  // Mutate operations
  {
    gateway: 'mutate' as const,
    domain: 'sticky',
    operation: 'add',
    description: 'sticky.add (mutate) — create a new sticky note',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['content'],
    params: [
      {
        name: 'content',
        type: 'string',
        required: true,
        description: 'content parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate' as const,
    domain: 'sticky',
    operation: 'convert',
    description:
      'sticky.convert (mutate) — convert sticky to task, memory, task_note, or session_note',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['stickyId', 'targetType'],
    params: [
      { name: 'stickyId', type: 'string', required: true, description: 'ID of the sticky note' },
      {
        name: 'targetType',
        type: 'string',
        required: true,
        description: 'Target type: task, memory, task_note, or session_note',
      },
      {
        name: 'title',
        type: 'string',
        required: false,
        description: 'Optional task title (for task conversion)',
      },
      {
        name: 'memoryType',
        type: 'string',
        required: false,
        description: 'Optional memory type (for memory conversion)',
      },
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description: 'Target task ID (required for task_note conversion)',
      },
      {
        name: 'sessionId',
        type: 'string',
        required: false,
        description:
          'Target session ID (optional for session_note conversion, defaults to active session)',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'sticky',
    operation: 'archive',
    description: 'sticky.archive (mutate) — archive sticky notes',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['stickyId'],
    params: [
      {
        name: 'stickyId',
        type: 'string',
        required: true,
        description: 'stickyId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate' as const,
    domain: 'sticky',
    operation: 'purge',
    description: 'sticky.purge (mutate) — permanently delete sticky notes',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['stickyId'],
    params: [
      {
        name: 'stickyId',
        type: 'string',
        required: true,
        description: 'stickyId parameter',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  // orchestrate — Wave 7a dispatch ops (T408, T409, T410, T415)
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'classify',
    description:
      'orchestrate.classify (query) — classify a request against CANT team registry to route to correct team/lead/protocol',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['request'],
    params: [
      {
        name: 'request',
        type: 'string',
        required: true,
        description: 'The request or task description to classify against team consult-when hints',
      },
      {
        name: 'context',
        type: 'string',
        required: false,
        description: 'Optional additional context to improve classification accuracy',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'fanout.status',
    description:
      'orchestrate.fanout.status (query) — get status of a running fanout by its manifest entry ID',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['manifestEntryId'],
    params: [
      {
        name: 'manifestEntryId',
        type: 'string',
        required: true,
        description: 'Manifest entry ID returned by orchestrate.fanout',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'fanout',
    description:
      'orchestrate.fanout (mutate) — fan out N spawn requests in parallel via Promise.allSettled',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['items'],
    params: [
      {
        name: 'items',
        type: 'array',
        required: true,
        description: 'Array of {team, taskId, skill?} objects to fan out',
      },
    ],
  },
  // orchestrate — Wave 7a: analyze parallel-safety mode (T410)
  // Note: orchestrate.analyze already registered above; this documents the new
  // mode="parallel-safety" variant via the existing analyze operation's params.
  // ===========================================================================
  // intelligence — Predictive Quality Intelligence (query-only)
  // ===========================================================================

  {
    gateway: 'query',
    domain: 'intelligence',
    operation: 'predict',
    description: 'Calculate risk score for a task, or predict validation outcome for a stage',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      { name: 'taskId', type: 'string' as const, required: true, description: 'Task ID to assess' },
      {
        name: 'stage',
        type: 'string' as const,
        required: false,
        description: 'Lifecycle stage for validation outcome prediction',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'intelligence',
    operation: 'suggest',
    description: 'Suggest verification gate focus for a task',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string' as const,
        required: true,
        description: 'Task ID to analyze',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'intelligence',
    operation: 'learn-errors',
    description: 'Extract recurring failure patterns from task and brain history',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number' as const,
        required: false,
        description: 'Maximum number of patterns to return',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'intelligence',
    operation: 'confidence',
    description: 'Score verification confidence for a task based on current gate state',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      { name: 'taskId', type: 'string' as const, required: true, description: 'Task ID to score' },
    ],
  },
  {
    gateway: 'query',
    domain: 'intelligence',
    operation: 'match',
    description: 'Match known brain patterns against a task',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string' as const,
        required: true,
        description: 'Task ID to match patterns against',
      },
    ],
  },

  // ===========================================================================
  // DIAGNOSTICS domain (T624) — opt-in telemetry for self-improvement
  // ===========================================================================

  {
    gateway: 'query',
    domain: 'diagnostics',
    operation: 'status',
    description: 'diagnostics.status (query) — show telemetry opt-in state and DB path',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'query',
    domain: 'diagnostics',
    operation: 'analyze',
    description:
      'diagnostics.analyze (query) — aggregate telemetry patterns; surface failing/slow commands and generate BRAIN observations',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'days',
        type: 'number' as const,
        required: false,
        description: 'Analysis window in days (default: 30)',
        cli: { flag: 'days', short: '-d' },
      },
      {
        name: 'noBrain',
        type: 'boolean' as const,
        required: false,
        description: 'Skip pushing observations to BRAIN',
        cli: { flag: 'no-brain' },
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'diagnostics',
    operation: 'export',
    description: 'diagnostics.export (query) — JSON dump of all telemetry events',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'days',
        type: 'number' as const,
        required: false,
        description: 'Limit export to last N days (default: all)',
        cli: { flag: 'days', short: '-d' },
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'diagnostics',
    operation: 'enable',
    description:
      'diagnostics.enable (mutate) — opt in to anonymous command telemetry; generates stable anonymousId',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate',
    domain: 'diagnostics',
    operation: 'disable',
    description: 'diagnostics.disable (mutate) — opt out of telemetry collection',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },

  // ── docs (T797) ────────────────────────────────────────────────────────────

  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'add',
    description:
      'docs.add (mutate) — attach a local file, URL, or inline content to a CLEO owner entity (task, session, observation)',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['ownerId'],
    params: [
      {
        name: 'ownerId',
        type: 'string' as const,
        required: true,
        description: 'Owner entity ID (e.g. T123, ses_*, O-abc)',
      },
      {
        name: 'file',
        type: 'string' as const,
        required: false,
        description: 'Path to local file to attach',
      },
      {
        name: 'url',
        type: 'string' as const,
        required: false,
        description: 'Remote URL to attach',
      },
      {
        name: 'content',
        type: 'string' as const,
        required: false,
        description: 'Inline document body (T10965); mutually exclusive with file/url',
      },
      {
        name: 'desc',
        type: 'string' as const,
        required: false,
        description: 'Free-text description',
      },
      {
        name: 'labels',
        type: 'string' as const,
        required: false,
        description: 'Comma-separated labels',
      },
      {
        name: 'attachedBy',
        type: 'string' as const,
        required: false,
        description: 'Agent identity (defaults to "human")',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'list',
    description: 'docs.list (query) — list attachments associated with a CLEO owner entity',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'task',
        type: 'string' as const,
        required: false,
        description: 'Filter by task ID (e.g. T123)',
      },
      {
        name: 'session',
        type: 'string' as const,
        required: false,
        description: 'Filter by session ID (e.g. ses_*)',
      },
      {
        name: 'observation',
        type: 'string' as const,
        required: false,
        description: 'Filter by observation ID (e.g. O-abc)',
      },
    ],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'fetch',
    description:
      'docs.fetch (query) — retrieve attachment bytes and metadata by attachment ID or SHA-256',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['attachmentRef'],
    params: [
      {
        name: 'attachmentRef',
        type: 'string' as const,
        required: true,
        description: 'Attachment ID (att_*) or SHA-256 hex',
      },
    ],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'remove',
    description:
      'docs.remove (mutate) — take a document and its earlier versions from an owner; no stored bytes are deleted',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['attachmentRef', 'from'],
    params: [
      {
        name: 'attachmentRef',
        type: 'string' as const,
        required: true,
        description: 'Attachment ID (att_*) or SHA-256 hex',
      },
      {
        name: 'from',
        type: 'string' as const,
        required: true,
        description: 'Owner entity ID to remove the ref from',
      },
    ],
  },
  // ── docs.link-decision / docs.unlink-decision (T13598) ──────────────────
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'link-decision',
    description:
      'docs.link-decision (mutate) — link a D#### decision to the ADR doc that ratifies it (decision_adr_links); idempotent, refuses a revoked pair (T13598)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['adrSlug', 'decisionId'],
    params: [
      {
        name: 'adrSlug',
        type: 'string' as const,
        required: true,
        description: 'Slug of the ADR doc',
        cli: { positional: true },
      },
      {
        name: 'decisionId',
        type: 'string' as const,
        required: true,
        description: 'The D#### brain ledger decision id the ADR ratifies',
        cli: { positional: true },
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'unlink-decision',
    description:
      'docs.unlink-decision (mutate) — revoke a decision-to-ADR link as a permanent tombstone; the pair can never be re-linked (T13598)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['adrSlug', 'decisionId'],
    params: [
      {
        name: 'adrSlug',
        type: 'string' as const,
        required: true,
        description: 'Slug of the ADR doc',
        cli: { positional: true },
      },
      {
        name: 'decisionId',
        type: 'string' as const,
        required: true,
        description: 'The D#### brain ledger decision id to unlink',
        cli: { positional: true },
      },
    ],
  },
  // ── docs.supersede (T10162) ──────────────────────────────────────────────
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'supersede',
    description:
      'docs.supersede (mutate) — atomically flip an older doc to `superseded` and link both rows via the supersedes/superseded_by self-FK pointers (T10162 · Saga T9855)',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['oldSlug', 'newSlug'],
    params: [
      {
        name: 'oldSlug',
        type: 'string' as const,
        required: true,
        description: 'Slug of the doc being replaced',
        cli: { positional: true },
      },
      {
        name: 'newSlug',
        type: 'string' as const,
        required: true,
        description: 'Slug of the doc that replaces oldSlug',
        cli: { positional: true },
      },
      {
        name: 'reason',
        type: 'string' as const,
        required: false,
        description: 'Optional human-readable reason carried back on the response',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'status',
    description: 'docs.status (query) — inspect published documentation drift',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'export',
    description: 'docs.export (query) — Export a task document',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string' as const,
        required: true,
        description: 'Task whose document to export',
      },
      {
        name: 'includeAttachments',
        type: 'boolean' as const,
        required: false,
        description: 'Include attachment manifest',
      },
      {
        name: 'includeMemoryRefs',
        type: 'boolean' as const,
        required: false,
        description: 'Include memory references',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'search',
    description: 'docs.search (query) — Search document content',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['query'],
    params: [
      {
        name: 'query',
        type: 'string' as const,
        required: true,
        description: 'Document search text',
      },
      {
        name: 'ownerId',
        type: 'string' as const,
        required: false,
        description: 'Optional owner scope',
      },
      {
        name: 'project',
        type: 'string' as const,
        required: false,
        description: 'Registered local project name or ID for read-only CLI search',
      },
      { name: 'limit', type: 'number' as const, required: false, description: 'Maximum matches' },
      {
        name: 'type',
        type: 'string' as const,
        required: false,
        description: 'Document kind filter',
      },
    ],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'find',
    description: 'docs.find (query) — Find similar documents',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['similarSlug'],
    params: [
      {
        name: 'similarSlug',
        type: 'string' as const,
        required: true,
        description: 'Existing document slug to compare',
      },
      { name: 'limit', type: 'number' as const, required: false, description: 'Maximum matches' },
      {
        name: 'threshold',
        type: 'number' as const,
        required: false,
        description: 'Minimum similarity',
      },
      {
        name: 'allKinds',
        type: 'boolean' as const,
        required: false,
        description: 'Compare all document kinds',
      },
    ],
    mcpExposed: true, // T14879: read-only, for agents without the CLI
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'merge',
    description: 'docs.merge (query) — Preview a document merge',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['attA', 'attB'],
    params: [
      {
        name: 'attA',
        type: 'string' as const,
        required: true,
        description: 'First attachment reference',
      },
      {
        name: 'attB',
        type: 'string' as const,
        required: true,
        description: 'Second attachment reference',
      },
      {
        name: 'strategy',
        type: 'string' as const,
        required: false,
        description: 'three-way, cherry-pick, or multi-diff',
      },
      {
        name: 'base',
        type: 'string' as const,
        required: false,
        description: 'Common ancestor attachment reference',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'rank',
    description: 'docs.rank (query) — Rank owner documents',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['ownerId'],
    params: [
      {
        name: 'ownerId',
        type: 'string' as const,
        required: true,
        description: 'Owner whose documents to rank',
      },
      {
        name: 'query',
        type: 'string' as const,
        required: false,
        description: 'Optional ranking query',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'versions',
    description: 'docs.versions (query) — List document versions',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['ownerId'],
    params: [
      { name: 'ownerId', type: 'string' as const, required: true, description: 'Document owner' },
      {
        name: 'name',
        type: 'string' as const,
        required: false,
        description: 'Optional document name',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'publish',
    description: 'docs.publish (mutate) — Publish a document to a file or pull request',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'target',
        type: 'string' as const,
        required: false,
        description: 'Publication target: file or pr',
      },
      {
        name: 'ownerId',
        type: 'string' as const,
        required: false,
        description: 'Required for file publication',
      },
      {
        name: 'toPath',
        type: 'string' as const,
        required: false,
        description: 'Required destination for file publication',
      },
      {
        name: 'attachmentId',
        type: 'string' as const,
        required: false,
        description:
          'Document to publish to a file: a slug or file name (its current version), or an attachment ID or SHA-256 (that version). Required when the owner has several documents',
      },
      {
        name: 'dryRun',
        type: 'boolean' as const,
        required: false,
        description:
          'Check a file publication and report what would be written, without writing. File target only',
      },
      {
        name: 'slugOrId',
        type: 'string' as const,
        required: false,
        description: 'Required document reference for PR publication',
      },
      {
        name: 'slug',
        type: 'string' as const,
        required: false,
        description: 'Override document slug',
      },
      {
        name: 'type',
        type: 'string' as const,
        required: false,
        description: 'Override document kind',
      },
      { name: 'title', type: 'string' as const, required: false, description: 'Override PR title' },
      { name: 'body', type: 'string' as const, required: false, description: 'Override PR body' },
      { name: 'base', type: 'string' as const, required: false, description: 'PR base branch' },
      {
        name: 'taskId',
        type: 'string' as const,
        required: false,
        description: 'Owning task id (T####) for the PR commit subject',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'publish-pr',
    description: 'docs.publish-pr (mutate) — Legacy alias for PR publication',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['slugOrId'],
    params: [
      {
        name: 'slugOrId',
        type: 'string' as const,
        required: true,
        description: 'Document reference to publish',
      },
      {
        name: 'slug',
        type: 'string' as const,
        required: false,
        description: 'Override document slug',
      },
      {
        name: 'type',
        type: 'string' as const,
        required: false,
        description: 'Override document kind',
      },
      { name: 'title', type: 'string' as const, required: false, description: 'Override PR title' },
      { name: 'body', type: 'string' as const, required: false, description: 'Override PR body' },
      { name: 'base', type: 'string' as const, required: false, description: 'PR base branch' },
      {
        name: 'taskId',
        type: 'string' as const,
        required: false,
        description: 'Owning task id (T####) for the PR commit subject',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'sync',
    description: 'docs.sync (mutate) — Sync document content from a file',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['ownerId', 'fromPath'],
    params: [
      { name: 'ownerId', type: 'string' as const, required: true, description: 'Document owner' },
      {
        name: 'fromPath',
        type: 'string' as const,
        required: true,
        description: 'Source file path',
      },
      {
        name: 'blobName',
        type: 'string' as const,
        required: false,
        description: 'Document blob name',
      },
      {
        name: 'contentType',
        type: 'string' as const,
        required: false,
        description: 'Document media type',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'import',
    description: 'docs.import (mutate) — Import classified project documents',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['scanRoot'],
    params: [
      {
        name: 'scanRoot',
        type: 'string' as const,
        required: true,
        description: 'Root directory to scan',
      },
      {
        name: 'dryRun',
        type: 'boolean' as const,
        required: false,
        description: 'Preview without writing',
      },
      {
        name: 'force',
        type: 'boolean' as const,
        required: false,
        description: 'Replace conflicting import mappings',
      },
      {
        name: 'manifestPath',
        type: 'string' as const,
        required: false,
        description: 'Import manifest path',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'audit',
    description: 'docs.audit (query) — inspect document history or verify audit chain integrity',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'slug',
        type: 'string' as const,
        required: false,
        description: 'Document slug whose history to inspect',
      },
      {
        name: 'verify',
        type: 'boolean' as const,
        required: false,
        description: 'Verify the full audit chain',
      },
    ],
  },
  // ── docs.doctor (T13447 — Epic T13340 / Saga T13339) ──────────────────────
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'doctor',
    description:
      'docs.doctor (query) — docs store health diagnostics (dry-run): dangling local-file ' +
      'pointers, docVersion skew vs the audit log, empty topics/related_tasks provenance, ' +
      'docs_wikilinks drift, legacy store surfaces, stale drafts. Reports a repair plan.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'olderThanDays',
        type: 'number' as const,
        required: false,
        description: 'Age threshold in days for the stale-drafts check (default 30)',
      },
      {
        name: 'only',
        type: 'string' as const,
        required: false,
        description:
          'Comma-separated repair classes to scope the plan (and apply) to, e.g. publication-ledger-drift (T14174)',
      },
      {
        name: 'publication',
        type: 'string' as const,
        required: false,
        description:
          'With archiveInto: the docs_publications path of a gone row whose blob it alone references (T14651)',
      },
      {
        name: 'archiveInto',
        type: 'string' as const,
        required: false,
        description:
          'Archive the only-held blob of the publication row into this adopted doc; the next run prunes the row (T14651)',
      },
    ],
  },
  // ── docs.triage (T13446 — Epic T13340 / Saga T13339) ──────────────────────
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'triage',
    description:
      'docs.triage (query) — batch-triage docs through the docs.triage decision site: ' +
      'proposed keep/update/supersede/archive verdicts plus staleness scores, oldest first ' +
      '(default: drafts). Proposals only — never mutates a doc; --record persists each ' +
      'verdict as a proposed D#### decision.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number' as const,
        required: false,
        description: 'Maximum docs to scan, oldest first (default 25)',
      },
      {
        name: 'status',
        type: 'string' as const,
        required: false,
        description: 'Lifecycle status to scan (default draft)',
      },
      {
        name: 'record',
        type: 'boolean' as const,
        required: false,
        description: 'Persist every verdict as a proposed D#### decision (default false)',
      },
    ],
  },
  // ── docs.stats (T13363 — Epic T13340 / Saga T13339) ───────────────────────
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'stats',
    description:
      'docs.stats (query) — per-project CleoDocs adoption metrics (read-only): add:update ' +
      'ratio from the docs audit log, loose-markdown count with scanned/excluded dirs, ' +
      'docs_wikilinks edge count, and live decision_adr_links count. Emitted for the ' +
      'Council pilot baseline comparisons.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  // ── docs.rot (T14111 — Epic T14106) ──────────────────────────────────────
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'rot',
    description:
      'docs.rot (query) — docs-rot report from git alone: docs whose covers: code changed ' +
      'after them (stale), duplicate docs, and orphaned docs (dead covers globs, ' +
      'unreferenced docs/ files). changed:<base>..<head> also lists the docs that merged ' +
      'change left stale. Read-only.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'changed',
        type: 'string' as const,
        required: false,
        description: 'Git range <base>..<head> of a merged change to flag docs for',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'doctor',
    description:
      'docs.doctor (mutate) — apply the docs doctor repairs: set docVersion from the audit ' +
      'log, backfill topics/related_tasks from content, archive dangling local-file rows, ' +
      'rebuild docs_wikilinks, and backfill hash-verified legacy bytes into the blob store. ' +
      'The dispatch layer creates a fresh backup (cleo backup add ' +
      'path) and requires its receipt before any write. repair:true restricts the run to ' +
      'the legacy-blob-coverage backfill only (T13653).',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'apply',
        type: 'boolean' as const,
        required: false,
        description: 'Execute repairs (default false — dry-run plan only)',
      },
      {
        name: 'repair',
        type: 'boolean' as const,
        required: false,
        description:
          'Execute ONLY the legacy-blob-coverage backfill: mirror hash-verified legacy ' +
          'bytes into the blob store so unmigrated docs become readable (T13653)',
      },
      {
        name: 'olderThanDays',
        type: 'number' as const,
        required: false,
        description: 'Age threshold in days for the stale-drafts check (default 30)',
      },
      {
        name: 'only',
        type: 'string' as const,
        required: false,
        description:
          'Comma-separated repair classes to scope the plan (and apply) to, e.g. publication-ledger-drift (T14174)',
      },
      {
        name: 'publication',
        type: 'string' as const,
        required: false,
        description:
          'With archiveInto: the docs_publications path of a gone row whose blob it alone references (T14651)',
      },
      {
        name: 'archiveInto',
        type: 'string' as const,
        required: false,
        description:
          'Archive the only-held blob of the publication row into this adopted doc; the next run prunes the row (T14651)',
      },
    ],
  },
  // ── docs.migrate (T13360 — Epic T13340 / Saga T13339) ─────────────────────
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'migrate',
    description:
      'docs.migrate (mutate) — the T13360 legacy docs migration (spec §5): import legacy ' +
      'docs + history into the re-keyed conduit store inside the T13448 safety harness ' +
      '(pre-step VACUUM INTO backup, before/after fingerprints, COMMIT only on full ' +
      'verification). Imported rows are labeled origin:migrated; dangling-pointer docs are ' +
      'content-captured or recorded dangling in conduit_doc_migration_ledger. Idempotent — ' +
      'a re-run is a verified no-op.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number' as const,
        required: false,
        description:
          'At most this many docs per run, oldest first (T14329); default all. Run again to continue',
      },
      {
        name: 'dryRun',
        type: 'boolean' as const,
        required: false,
        description: 'Report the plan counts and write nothing (T14331)',
      },
    ],
  },
  // ── docs.modernize (T14113 — Epic T14106) ─────────────────────────────────
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'modernize',
    description:
      'docs.modernize (mutate) — turn a messy docs folder into clean, linked CleoDocs. Dry run ' +
      'by default: proposes per file a kind, a stable slug (no task, session or date tokens) ' +
      'and keep/rename/merge-into/delete with reasons and any System One judgment. --apply ' +
      'stores, merges, supersedes, moves files and writes wikilink edges with a receipt; ' +
      '--rollback <runId> reverses a run.',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'path',
        type: 'string' as const,
        required: false,
        description: 'Folder to modernize (required unless --rollback)',
      },
      {
        name: 'apply',
        type: 'boolean' as const,
        required: false,
        description: 'Execute the plan (default: dry run, nothing written)',
      },
      {
        name: 'planFile',
        type: 'string' as const,
        required: false,
        description: 'Apply this saved plan JSON verbatim',
      },
      {
        name: 'out',
        type: 'string' as const,
        required: false,
        description: 'Save the plan JSON to this path',
      },
      {
        name: 'rollback',
        type: 'string' as const,
        required: false,
        description: 'Roll back the apply run with this id',
      },
      {
        name: 'exclude',
        type: 'string' as const,
        required: false,
        description: 'Extra folder names to skip, comma-separated',
      },
      {
        name: 'overrides',
        type: 'string' as const,
        required: false,
        description: 'Reviewer decisions JSON keyed by path (DocsModernizeOverrides)',
      },
      {
        name: 'kind',
        type: 'string' as const,
        required: false,
        description: 'Use this kind for every file instead of classifying',
      },
      {
        name: 'storeOnly',
        type: 'boolean' as const,
        required: false,
        description: 'Ingest every file into the store and leave the folder untouched',
      },
      {
        name: 'allowDirty',
        type: 'boolean' as const,
        required: false,
        description: 'Apply even when the root is not a clean git checkout',
      },
      {
        name: 'wikilinks',
        type: 'boolean' as const,
        required: false,
        description:
          'Rewrite relative links to planned docs as [[slug]] wikilinks (default: keep markdown links, re-pointed at the new paths)',
      },
      {
        name: 'store',
        type: 'boolean' as const,
        required: false,
        description: 'Modernize the docs already in the store instead of a folder',
      },
    ],
  },
  // ── docs.generate (T798) ─────────────────────────────────────────────────
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'generate',
    description:
      'docs.generate (query) — generate llms.txt-format doc summarising all attachments on a CLEO entity',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['for'],
    params: [
      {
        name: 'for',
        type: 'string' as const,
        required: true,
        description: 'Target entity ID (e.g. T798, ses_*, O-abc)',
      },
      {
        name: 'attach',
        type: 'boolean' as const,
        required: false,
        description: 'Save the generated output as an llms-txt attachment on the target entity',
      },
    ],
  },
  // ── docs.llm-output (T11137) — unified LLM output surface ──────────────────
  {
    gateway: 'query',
    domain: 'docs',
    operation: 'llm-output',
    description:
      'docs.llm-output (query) — unified LLM output: task export (rich Markdown) or attachment-bundle (llms.txt). Replaces `docs export` and `docs generate`.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['for'],
    params: [
      { name: 'for', type: 'string' as const, required: true, description: 'Target entity ID' },
      {
        name: 'mode',
        type: 'string' as const,
        required: false,
        description: 'Output mode: task-export|attachment-bundle (auto-detected)',
      },
      { name: 'out', type: 'string' as const, required: false, description: 'Output file path' },
      {
        name: 'includeAttachments',
        type: 'boolean' as const,
        required: false,
        description: 'Include attachment manifest (task-export)',
      },
      {
        name: 'includeMemoryRefs',
        type: 'boolean' as const,
        required: false,
        description: 'Include memory refs (task-export)',
      },
      {
        name: 'attach',
        type: 'boolean' as const,
        required: false,
        description: 'Save as llms-txt attachment (attachment-bundle)',
      },
    ],
  },
  // ── docs.update (T10161 — Epic T10157 / Saga T9855) ──────────────────────
  {
    gateway: 'mutate',
    domain: 'docs',
    operation: 'update',
    description:
      'docs.update (mutate) — replace blob content for an existing slug while preserving the slug. ' +
      'New sha256 + new attachment row; the old row stays reachable by ID for history. ' +
      'A supersession edge is written only by --status superseded with --superseded-by. ' +
      'Audit log entry appended to .cleo/audit/docs-versioning.jsonl (squashed within a 5-min window).',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['slug'],
    params: [
      {
        name: 'slug',
        type: 'string' as const,
        required: true,
        description: 'Slug of the existing attachment to update',
        cli: { positional: true },
      },
      {
        name: 'file',
        type: 'string' as const,
        required: false,
        description: 'Path to a local file containing the new content',
      },
      {
        name: 'allowExternal',
        type: 'boolean' as const,
        required: false,
        description:
          'Permit --file to resolve outside the canonical project root; required for explicit external/worktree update ingestion.',
        cli: { flag: 'allow-external' },
      },
      {
        name: 'content',
        type: 'string' as const,
        required: false,
        description: 'Inline UTF-8 content (mutually exclusive with file)',
      },
      {
        name: 'baseVersionUid',
        type: 'string' as const,
        required: false,
        description:
          'Expected base version uid — the metadata.headVersionUid from the `cleo docs fetch <slug>` envelope the edit was authored against (T13674). ' +
          'When the stored head has moved past it: append-shaped section edits are three-way merged through the section CRDT (both writers survive); ' +
          'a non-mergeable section edit is recorded as a named section conflict — nothing is silently dropped. ' +
          "A base that does not resolve to this doc's version history is refused with E_DOC_BASE_UNKNOWN before any write. " +
          'Works with --content and with a UTF-8 text --file; a non-text --file with a base is refused with E_DOC_BASE_UNSUPPORTED. ' +
          'The update result carries the new headVersionUid, so edits can chain without a re-fetch. ' +
          'Omit only when the edit was not based on an earlier fetch (the current head is then assumed).',
        cli: { flag: 'base-version-uid' },
      },
      {
        name: 'message',
        type: 'string' as const,
        required: false,
        description: 'One-line summary describing the change (recorded in the audit log)',
      },
      {
        name: 'status',
        type: 'string' as const,
        required: false,
        enum: DOCS_LIFECYCLE_STATUSES,
        description:
          'Override the new lifecycle status. Defaults to "draft" on every update. ' +
          'Alone (no file or content) it changes only the lifecycle status. ' +
          `Valid: ${DOCS_LIFECYCLE_STATUSES.join('|')}.`,
      },
      {
        name: 'supersededBy',
        type: 'string' as const,
        required: false,
        description:
          'Slug of the doc that replaces this one (T14657). Use with --status superseded and no file or content: ' +
          "records the successor link (this doc's superseded_by, the successor's supersedes) that `cleo docs supersede` wrote.",
        cli: { flag: 'superseded-by' },
      },
      {
        name: 'dryRun',
        type: 'boolean' as const,
        required: false,
        description:
          'Preview validation and resulting envelope without mutating attachment rows, blob storage, or audit logs.',
        cli: { flag: 'dry-run' },
      },
      {
        name: 'strict',
        type: 'boolean' as const,
        required: false,
        description:
          'Fail body-schema diagnostics instead of surfacing advisory warnings before the write.',
      },
      {
        name: 'attachedBy',
        type: 'string' as const,
        required: false,
        description: 'Agent identity that performed the update (defaults to "human")',
        cli: { flag: 'attached-by' },
      },
    ],
  },
  // ── playbook.* HITL CLI surface (T935) ───────────────────────────────────
  {
    gateway: 'mutate',
    domain: 'playbook',
    operation: 'run',
    description:
      'playbook.run (mutate) — load a .cantbook by name and execute it via the playbook runtime state machine',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['name'],
    params: [
      {
        name: 'name',
        type: 'string' as const,
        required: true,
        description: 'Playbook name (looks up <name>.cantbook in the configured search path)',
        cli: { positional: true },
      },
      {
        name: 'context',
        type: 'string' as const,
        required: false,
        description: 'JSON object string seeding the initial run context (e.g. {"epicId":"T999"})',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'playbook',
    operation: 'status',
    description:
      'playbook.status (query) — return the current state of a playbook run from playbook_runs',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['runId'],
    params: [
      {
        name: 'runId',
        type: 'string' as const,
        required: true,
        description: 'Playbook run identifier (FK into playbook_runs.run_id)',
        cli: { positional: true },
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'playbook',
    operation: 'resume',
    description:
      'playbook.resume (mutate) — resume a paused playbook run once its HITL gate is approved',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['runId'],
    params: [
      {
        name: 'runId',
        type: 'string' as const,
        required: true,
        description: 'Playbook run identifier to resume',
        cli: { positional: true },
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'playbook',
    operation: 'list',
    description:
      'playbook.list (query) — enumerate playbook runs with optional status filter (active|completed|pending)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'status',
        type: 'string' as const,
        required: false,
        description: 'Filter on status (active|running|pending|paused|completed|failed|cancelled)',
      },
      {
        name: 'epicId',
        type: 'string' as const,
        required: false,
        description: 'Filter runs by the epic they belong to',
      },
      {
        name: 'limit',
        type: 'number' as const,
        required: false,
        description: 'Maximum number of runs to return',
      },
      {
        name: 'offset',
        type: 'number' as const,
        required: false,
        description: 'Skip the first N runs (applied after limit)',
      },
    ],
  },
  // ── playbook.validate (T1261 PSYCHE E4) ──────────────────────────────────
  {
    gateway: 'query',
    domain: 'playbook',
    operation: 'validate',
    description:
      'playbook.validate (query) — parse and validate a .cantbook file without executing it; exit 0 on success, exit 70 on parse error',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'file',
        type: 'string' as const,
        required: false,
        description: 'Absolute or relative path to the .cantbook file',
        cli: { positional: true },
      },
      {
        name: 'name',
        type: 'string' as const,
        required: false,
        description: 'Playbook name (resolved through the standard search path)',
      },
    ],
  },
  // ── orchestrate.{approve,reject,pending} HITL gate decisions (T935) ──────
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'approve',
    description:
      'orchestrate.approve (mutate) — approve a pending playbook approval gate to unblock the run',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['resumeToken'],
    params: [
      {
        name: 'resumeToken',
        type: 'string' as const,
        required: true,
        description: 'HMAC-signed resume token returned when the gate was created',
        cli: { positional: true },
      },
      {
        name: 'reason',
        type: 'string' as const,
        required: false,
        description: 'Optional justification note recorded on the approval row',
      },
      {
        name: 'approver',
        type: 'string' as const,
        required: false,
        description: 'Identity of the approver (defaults to cli-user)',
      },
    ],
  },
  {
    gateway: 'mutate',
    domain: 'orchestrate',
    operation: 'reject',
    description:
      'orchestrate.reject (mutate) — reject a pending playbook approval gate with a mandatory reason',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['resumeToken', 'reason'],
    params: [
      {
        name: 'resumeToken',
        type: 'string' as const,
        required: true,
        description: 'HMAC-signed resume token returned when the gate was created',
        cli: { positional: true },
      },
      {
        name: 'reason',
        type: 'string' as const,
        required: true,
        description: 'Justification for the rejection (recorded on the audit row)',
      },
      {
        name: 'approver',
        type: 'string' as const,
        required: false,
        description: 'Identity of the rejector (defaults to cli-user)',
      },
    ],
  },
  {
    gateway: 'query',
    domain: 'orchestrate',
    operation: 'pending',
    description:
      'orchestrate.pending (query) — list all approval gates awaiting a decision across every run',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [],
  },
  {
    gateway: 'mutate' as const,
    domain: 'orchestrate',
    operation: 'worktree.complete',
    description:
      'orchestrate.worktree.complete (mutate) — merge (--no-ff) a task worktree branch into the project default branch (preserves agent commit SHAs per ADR-062) and clean up the worktree. T9548: idempotent (re-run on completed worktree = no-op).',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string' as const,
        required: true,
        description: 'Task ID whose worktree should be merged and cleaned up',
      },
      {
        name: 'resolve',
        type: 'string' as const,
        required: false,
        description:
          'T9548 conflict-recovery mode: "auto" (default — attempt git merge --no-ff) or "manual" (skip merge, mark worktree as manually-handled in audit log)',
      },
    ],
  },
  {
    gateway: 'mutate' as const,
    domain: 'orchestrate',
    operation: 'worktree.cleanup',
    description:
      'orchestrate.worktree.cleanup (mutate) — prune orphaned agent worktrees (e.g. after agent crash or session end)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'olderThanHours',
        type: 'number' as const,
        required: false,
        description: 'Remove worktrees idle for longer than this many hours (default: 24)',
      },
    ],
  },
  // T1462 — Single-task worktree prune (auto-triggered by cleo complete)
  {
    gateway: 'mutate' as const,
    domain: 'orchestrate',
    operation: 'worktree.prune',
    description:
      'orchestrate.worktree.prune (mutate) — prune the worktree for a single completed task, or all orphaned worktrees when no taskId is supplied',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'taskId',
        type: 'string' as const,
        required: false,
        description: 'Task ID whose worktree should be pruned (omit for bulk prune)',
      },
    ],
  },

  // ---------------------------------------------------------------------------
  // Sentient domain — T1726 SDK surface parity
  //
  // Sentient ops were dispatched via SentientHandler (registered under 'sentient'
  // in the DomainHandler map) but absent from OPERATIONS, making them invisible
  // to public SDK consumers using @cleocode/core. Adding all 10 ops here.
  // ---------------------------------------------------------------------------

  // sentient query: status (T11448 — exposed over MCP; mirrors the standalone
  // mcp-adapter `cleo_sentient_status` tool + the `cleo sentient status` CLI op).
  {
    gateway: 'query',
    domain: 'sentient',
    operation: 'status',
    description:
      'sentient.status (query) — daemon state, kill-switch status, Tier-2 enabled flag, and proposal statistics',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
    mcpExposed: true,
  },

  // sentient query: propose.list
  {
    gateway: 'query',
    domain: 'sentient',
    operation: 'propose.list',
    description:
      'sentient.propose.list (query) — list all pending Tier-2 proposals (status=proposed)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'limit',
        type: 'number' as const,
        required: false,
        description: 'Maximum number of proposals to return (default: 50)',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },

  // sentient query: propose.diff
  {
    gateway: 'query',
    domain: 'sentient',
    operation: 'propose.diff',
    description: 'sentient.propose.diff (query) — show what a proposal would change (Tier-3 stub)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      {
        name: 'id',
        type: 'string',
        required: true,
        description: 'Proposal task ID',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },

  // sentient query: allowlist.list
  {
    gateway: 'query',
    domain: 'sentient',
    operation: 'allowlist.list',
    description: 'sentient.allowlist.list (query) — list owner pubkeys in the sentient allowlist',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
  },

  // sentient mutate: propose.accept
  {
    gateway: 'mutate',
    domain: 'sentient',
    operation: 'propose.accept',
    description:
      'sentient.propose.accept (mutate) — accept a Tier-2 proposal, transitioning proposed → pending',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      {
        name: 'id',
        type: 'string',
        required: true,
        description: 'Proposal task ID to accept',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },

  // sentient mutate: propose.reject
  {
    gateway: 'mutate',
    domain: 'sentient',
    operation: 'propose.reject',
    description:
      'sentient.propose.reject (mutate) — reject a Tier-2 proposal, transitioning proposed → cancelled',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      {
        name: 'id',
        type: 'string',
        required: true,
        description: 'Proposal task ID to reject',
        cli: { positional: true },
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description: 'Human-readable reason for rejection',
      },
    ] satisfies ParamDef[],
  },

  // sentient mutate: propose.run
  {
    gateway: 'mutate',
    domain: 'sentient',
    operation: 'propose.run',
    description:
      'sentient.propose.run (mutate) — manually trigger a single Tier-2 propose tick in-process',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
  },

  // sentient mutate: propose.enable
  {
    gateway: 'mutate',
    domain: 'sentient',
    operation: 'propose.enable',
    description:
      'sentient.propose.enable (mutate) — enable Tier-2 autonomous proposal generation (M7 gate)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
    mcpExposed: true,
  },

  // sentient mutate: propose.disable
  {
    gateway: 'mutate',
    domain: 'sentient',
    operation: 'propose.disable',
    description:
      'sentient.propose.disable (mutate) — disable Tier-2 autonomous proposal generation',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
  },

  // sentient mutate: allowlist.add
  {
    gateway: 'mutate',
    domain: 'sentient',
    operation: 'allowlist.add',
    description:
      'sentient.allowlist.add (mutate) — add a base64-encoded owner pubkey to the sentient allowlist',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['pubkey'],
    params: [
      {
        name: 'pubkey',
        type: 'string',
        required: true,
        description: 'Base64-encoded public key to add',
      },
    ] satisfies ParamDef[],
  },

  // sentient mutate: allowlist.remove
  {
    gateway: 'mutate',
    domain: 'sentient',
    operation: 'allowlist.remove',
    description:
      'sentient.allowlist.remove (mutate) — remove a base64-encoded owner pubkey from the sentient allowlist',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['pubkey'],
    params: [
      {
        name: 'pubkey',
        type: 'string',
        required: true,
        description: 'Base64-encoded public key to remove',
      },
    ] satisfies ParamDef[],
  },

  // ---------------------------------------------------------------------------
  // Release domain — T1726 SDK surface parity
  //
  // Release ops dispatched via ReleaseHandler (registered under 'release' in
  // the DomainHandler map). The IVTR-only ops `release.gate` and
  // `release.ivtr-suggest` were deleted in T14311 with the retired
  // `ivtr_state` column.
  // ---------------------------------------------------------------------------

  // release.start / release.verify / release.publish removed in T9540
  // (Phase 6 of T9499) — backing functions in
  // `packages/core/src/release/pipeline.ts` (the legacy 4-step pipeline)
  // were deleted. The canonical replacement surface is the SPEC-T9345
  // 4-verb pipeline registered below: `release.plan`, `release.open`,
  // `release.reconcile`, plus `cleo verify <task> --gate X --evidence …`
  // for per-task gate verification (R-422 / ADR-051).

  // release mutate: plan (T9525 / SPEC-T9345 §4.2 — Phase 1 plan verb)
  {
    gateway: 'mutate',
    domain: 'release',
    operation: 'plan',
    description:
      'release.plan (mutate) — build canonical Release Plan envelope, write .cleo/release/<version>.plan.json, INSERT/UPDATE releases row status=planned (T9525 / SPEC-T9345 §4.2).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'Candidate version (e.g. v2026.5.80)',
      },
      {
        name: 'epicId',
        type: 'string',
        required: false,
        description:
          'Epic task ID whose children scope the release (R-303); mutually exclusive with sagaId/taskIds',
      },
      {
        name: 'sagaId',
        type: 'string',
        required: false,
        description:
          'Saga task ID whose grouped member Epics scope the release; mutually exclusive with epicId/taskIds',
      },
      {
        name: 'taskIds',
        type: 'array',
        required: false,
        description:
          'Explicit task-list release scope; mutually exclusive with epicId/sagaId (T10088)',
      },
      {
        name: 'scheme',
        type: 'string',
        required: false,
        description: 'Versioning scheme: calver | semver | calver-suffix',
      },
      {
        name: 'channel',
        type: 'string',
        required: false,
        description: 'Release channel: latest | beta | alpha | rc | canary',
      },
      {
        name: 'hotfix',
        type: 'boolean',
        required: false,
        description: 'Mark plan as release_kind=hotfix',
      },
      {
        name: 'hooksV1Promotion',
        type: 'boolean',
        required: false,
        description: 'Require the unified-hooks pilot for this stable promotion',
      },
      {
        name: 'hooksV1Waiver',
        type: 'string',
        required: false,
        description:
          'Audited reason to ship a source change that opens the hooks-v1 gate without the promotion',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Compute the plan without writing file or DB row',
      },
    ] satisfies ParamDef[],
  },

  // release mutate: open (T9530 / SPEC-T9345 §4.3 — Phase 3 open verb)
  {
    gateway: 'mutate',
    domain: 'release',
    operation: 'open',
    description:
      'release.open (mutate) — dispatch release-prepare.yml via gh workflow run, UPDATE releases.status to pr-opened (T9530 / SPEC-T9345 §4.3).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'Release version whose plan file lives at .cleo/release/<version>.plan.json',
      },
      {
        name: 'workflow',
        type: 'string',
        required: false,
        description: 'Workflow file name (default: release-prepare.yml)',
      },
      {
        name: 'watch',
        type: 'boolean',
        required: false,
        description: 'Poll gh run watch until terminal state',
      },
      {
        name: 'commitPlan',
        type: 'boolean',
        required: false,
        description: 'Commit plan file before dispatching',
      },
      // T12089: the plan SCOPE. The workflow regenerates the plan when no
      // committed plan is supplied, and `cleo release plan` requires
      // `--saga | --epic | --tasks` — so without one of these the dispatched
      // run dies at "Prepare bump-PR" after a fully green preflight.
      //
      // A param absent from this registry is STRIPPED before the domain handler
      // sees it, silently. `--tasks` was accepted by the CLI, forwarded by the
      // handler and by `releaseOpen`, and still arrived empty at the workflow
      // because this declaration was the fourth hop in the chain.
      {
        name: 'epic',
        type: 'string',
        required: false,
        description: 'Epic task ID forwarded as the plan scope (e.g. T9999)',
      },
      {
        name: 'tasks',
        type: 'string',
        required: false,
        description:
          'Comma-separated task IDs forwarded as the plan scope for a task-scoped release',
      },
      // T13825: the single release PR's plan branch.
      {
        name: 'ref',
        type: 'string',
        required: false,
        description:
          'Branch to dispatch release-prepare on (release/plan-<version>: the plan + CHANGELOG commit on top of the default branch), so the bump PR carries the plan too',
      },
    ] satisfies ParamDef[],
  },

  // release mutate: reconcile (T9526 / SPEC-T9345 §4.4 — v2 reconcile verb)
  {
    gateway: 'mutate',
    domain: 'release',
    operation: 'reconcile',
    description:
      'release.reconcile (mutate) — v2 reconcile verb: backfill the 11 provenance tables from git log + gh api. Single SQLite TX, UPSERT-everywhere, idempotent (T9526 / SPEC-T9345 §4.4).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'Version string whose tag has landed on main (e.g. v2026.6.0)',
      },
      {
        name: 'fromWorkflow',
        type: 'boolean',
        required: false,
        description: 'Indicates invocation from release-publish.yml (affects logging only)',
      },
      {
        name: 'rollback',
        type: 'boolean',
        required: false,
        description: 'Reconcile a rollback rather than a publish (deferred to T9528)',
      },
    ] satisfies ParamDef[],
  },

  // release mutate: cut (T14102 — one-command release from the newest green
  // default-branch commit; replaces plan → open → bump-PR → hand tag).
  {
    gateway: 'mutate',
    domain: 'release',
    operation: 'cut',
    description:
      'release.cut (mutate) — tag the newest default-branch commit with green CI as v<version> once confirmed with --yes (D11211/D11212); release.yml writes the CHANGELOG from changesets and publishes. Without --yes it reports the commit, notes, packages and task status and prints the confirm command (T14102).',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'Release version (accepts v2026.10.28 or 2026.10.28)',
        cli: { positional: true },
      },
      {
        name: 'sha',
        type: 'string',
        required: false,
        description: 'Pin the commit instead of the newest green one; it must itself be green',
      },
      {
        name: 'lead',
        type: 'string',
        required: false,
        description: 'Markdown file that leads the notes (Update now + Highlights)',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Report the commit, notes, packages and tasks without creating the tag',
      },
      {
        name: 'yes',
        type: 'boolean',
        required: false,
        description:
          'Create the tag (D11212): the version typed on the controlling terminal (/dev/tty), or a standing release authorization (T14141), allows it. Without it the cut only reports and prints the confirm command',
      },
      {
        name: 'allowInFlight',
        type: 'boolean',
        required: false,
        description:
          "Cut even while a lower tag's release.yml run is still in progress; its entries repeat in these notes (T14184)",
      },
    ] satisfies ParamDef[],
  },

  // release mutate: write-changelog (T14102 — CHANGELOG section from the
  // changesets since the previous tag; run by release.yml on the tagged checkout).
  {
    gateway: 'mutate',
    domain: 'release',
    operation: 'write-changelog',
    description:
      'release.write-changelog (mutate) — write the ## [VERSION] CHANGELOG.md section from the changesets added since the previous release tag, led by the tag annotation; leaves an existing section untouched (T14102).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'Release version (accepts v2026.10.28 or 2026.10.28)',
        cli: { positional: true },
      },
      {
        name: 'ref',
        type: 'string',
        required: false,
        description: 'Commit the release was cut from (default: tag v<version>, else HEAD)',
      },
    ] satisfies ParamDef[],
  },

  // release query: verify-tag (T14102 — release.yml refuses to publish a tag
  // that is not a green first-parent commit of the default branch).
  {
    gateway: 'query',
    domain: 'release',
    operation: 'verify-tag',
    description:
      'release.verify-tag (query) — refuse a release tag whose commit is not a first-parent commit of origin/main with every required check (release.prRequiredWorkflows, app-pinned) green on its push run. Run by release.yml before publishing (T14102).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'Release version whose tag is checked (accepts v2026.10.28 or 2026.10.28)',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },

  // release query: validate-changelog (T9937 / Saga T9862 — canonical CHANGELOG
  // header validator that replaces the brittle inline grep step in
  // .github/workflows/release.yml). Read-only — exposed only under the query
  // gateway because no DB or filesystem mutation occurs.
  {
    gateway: 'query',
    domain: 'release',
    operation: 'validate-changelog',
    description:
      'release.validate-changelog (query) — validate that CHANGELOG.md contains the canonical `## [VERSION]` header per ADR-028 §2.5. Replaces the brittle inline grep in .github/workflows/release.yml (T9937 / Saga T9862).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['version'],
    params: [
      {
        name: 'version',
        type: 'string',
        required: true,
        description: 'Release version (accepts v2026.5.94 or 2026.5.94)',
        cli: { positional: true },
      },
      {
        name: 'changelogPath',
        type: 'string',
        required: false,
        description: 'Override the CHANGELOG file path (default: <projectRoot>/CHANGELOG.md)',
      },
    ] satisfies ParamDef[],
  },

  // ---------------------------------------------------------------------------
  // Provenance domain — `cleo provenance` CLI surface (T9528 · Phase 2 of T9493)
  // ---------------------------------------------------------------------------

  // provenance mutate: backfill (T9528 / SPEC-T9345 §8.3)
  {
    gateway: 'mutate',
    domain: 'provenance',
    operation: 'backfill',
    description:
      'provenance.backfill (mutate) — walk historical git tags from --since forward and populate the 11 provenance tables. UPSERT-everywhere, idempotent, restartable via .cleo/release/backfill-state.json (T9528 / SPEC-T9345 §8.3).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['since'],
    params: [
      {
        name: 'since',
        type: 'string',
        required: true,
        allowEmpty: true,
        description:
          'Lower-bound version (exclusive). Empty string = walk every reachable tag from the beginning of history.',
      },
      {
        name: 'forceOverwrite',
        type: 'boolean',
        required: false,
        description: 'UPDATE existing rows on conflict (audit-logged). Default: UPSERT only.',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Enumerate the tag set and return the plan without writing to the DB',
      },
      {
        name: 'resetCheckpoint',
        type: 'boolean',
        required: false,
        description: 'Clear .cleo/release/backfill-state.json before starting (do NOT resume)',
      },
    ] satisfies ParamDef[],
  },

  // provenance query: verify (T9529 / SPEC-T9345 §4.6)
  {
    gateway: 'query',
    domain: 'provenance',
    operation: 'verify',
    description:
      'provenance.verify (query) — READ-ONLY audit of the 11 provenance tables for a release. Checks FK integrity (release_commits, task_commits, pr_commits, pr_tasks, release_changes, release_artifacts), orphan rows, and ADR-051 evidence-atom staleness. Exit code 0 on pass, non-zero on any fail (T9529 / SPEC-T9345 §4.6).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'version',
        type: 'string',
        required: false,
        description: 'Release version to verify (e.g. v2026.6.0). Required unless --all is set.',
      },
      {
        name: 'all',
        type: 'boolean',
        required: false,
        description: 'Verify the most-recent N releases instead of a single version',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'How many releases to verify in --all mode (default 5)',
      },
    ] satisfies ParamDef[],
  },

  // ---------------------------------------------------------------------------
  // LLM domain — `cleo llm` CLI surface (T9258 · T-LLM-CRED Phase 2)
  // ---------------------------------------------------------------------------

  // llm query: list — redacted credential pool view
  {
    gateway: 'query',
    domain: 'llm',
    operation: 'list',
    description:
      'llm.list (query) — list redacted credentials from the multi-credential pool, optionally filtered by provider',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: false,
        description: 'Filter to a single provider transport',
      },
    ] satisfies ParamDef[],
  },

  // llm query: test — round-trip provider ping
  {
    gateway: 'query',
    domain: 'llm',
    operation: 'test',
    description:
      'llm.test (query) — round-trip ping against the resolved provider; returns latency + response id (tokens never surfaced)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['provider'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Provider transport to probe',
        cli: { positional: true },
      },
      {
        name: 'label',
        type: 'string',
        required: false,
        description: 'Credential label to pin the test to a specific store entry',
      },
      {
        name: 'model',
        type: 'string',
        required: false,
        description: "Model override (defaults to the provider's implicit fallback)",
      },
    ] satisfies ParamDef[],
  },

  // llm query: whoami — role-by-role resolver dump
  {
    gateway: 'query',
    domain: 'llm',
    operation: 'whoami',
    description:
      'llm.whoami (query) — resolve every role and report which provider / model / credential would be picked',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'role',
        type: 'string',
        required: false,
        description:
          'Optional role filter (extraction | consolidation | derivation | hygiene | judgement)',
      },
    ] satisfies ParamDef[],
  },

  // llm query: auxiliary-status — show configured auxiliary fallback chain
  {
    gateway: 'query',
    domain: 'llm',
    operation: 'auxiliary-status',
    description:
      'llm.auxiliary-status (query) — show the active multi-provider auxiliary fallback chain and how to configure it (T9319)',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'projectRoot',
        type: 'string',
        required: false,
        description: 'Optional project root for config resolution',
      },
    ] satisfies ParamDef[],
  },

  // llm mutate: add — upsert credential into the pool
  {
    gateway: 'mutate',
    domain: 'llm',
    operation: 'add',
    description:
      'llm.add (mutate) — upsert a credential into the multi-credential pool; auto-detects authType from token prefix',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['provider', 'apiKey'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Provider transport',
        cli: { positional: true },
      },
      {
        name: 'apiKey',
        type: 'string',
        required: true,
        description: 'API key or OAuth bearer token to persist',
      },
      {
        name: 'label',
        type: 'string',
        required: false,
        description: "Human-readable label, unique within provider (default: 'default')",
      },
      {
        name: 'baseUrl',
        type: 'string',
        required: false,
        description: 'Optional override for the provider base URL',
      },
      {
        name: 'authType',
        type: 'string',
        required: false,
        description: "Explicit auth type override ('api_key' | 'oauth' | 'aws_sdk')",
      },
      {
        name: 'priority',
        type: 'number',
        required: false,
        description: 'Optional priority override (lower wins)',
      },
    ] satisfies ParamDef[],
  },

  // llm mutate: remove — delete (provider, label) pair
  {
    gateway: 'mutate',
    domain: 'llm',
    operation: 'remove',
    description: 'llm.remove (mutate) — delete a (provider, label) credential pair from the pool',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['provider', 'label'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Provider transport',
        cli: { positional: true },
      },
      {
        name: 'label',
        type: 'string',
        required: true,
        description: 'Label of the credential to remove',
      },
    ] satisfies ParamDef[],
  },

  // llm mutate: use — set llm.default.{provider,model}
  {
    gateway: 'mutate',
    domain: 'llm',
    operation: 'use',
    description: 'llm.use (mutate) — set llm.default.{provider,model} in the global config',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['provider'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Provider transport to mark as default',
        cli: { positional: true },
      },
      {
        name: 'model',
        type: 'string',
        required: false,
        description: 'Optional default model identifier',
      },
    ] satisfies ParamDef[],
  },

  // llm mutate: profile — set llm.roles[role]
  {
    gateway: 'mutate',
    domain: 'llm',
    operation: 'profile',
    description:
      'llm.profile (mutate) — pin a role to a specific provider / model / credential label',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['role', 'provider'],
    params: [
      {
        name: 'role',
        type: 'string',
        required: true,
        description: 'Role name (extraction | consolidation | derivation | hygiene | judgement)',
        cli: { positional: true },
      },
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Provider transport for this role',
        cli: { positional: true },
      },
      {
        name: 'model',
        type: 'string',
        required: false,
        description: 'Optional model identifier for this role',
      },
      {
        name: 'credentialLabel',
        type: 'string',
        required: false,
        description: 'Optional credential label to pin this role to a specific store entry',
      },
    ] satisfies ParamDef[],
  },

  // ---------------------------------------------------------------------------
  // Upgrade domain — `cleo upgrade workflows` (T9536 · Phase 4 of T9497)
  // ---------------------------------------------------------------------------

  // upgrade query: workflows — read-only drift detection.
  {
    gateway: 'query',
    domain: 'upgrade',
    operation: 'workflows',
    description:
      'upgrade.workflows (query) — re-render the four release-pipeline workflow templates and report drift against .github/workflows/release-*.yml. Read-only (forces dryRun). Honours .workflow-overrides.yml for operator-declared customizations (T9536).',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'includeRendered',
        type: 'boolean',
        required: false,
        description: 'Include the freshly rendered YAML in the response (for diff display)',
      },
    ] satisfies ParamDef[],
  },

  // upgrade mutate: workflows — re-render + optional re-write with --force.
  {
    gateway: 'mutate',
    domain: 'upgrade',
    operation: 'workflows',
    description:
      'upgrade.workflows (mutate) — re-render the four release-pipeline workflow templates; with force=true, overwrite drifted files and audit-log to .cleo/audit/upgrade-workflows.jsonl. .workflow-overrides.yml entries are preserved (operator-declared customization). hasDrift flag in the response drives the --check exit-code contract (T9536).',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'force',
        type: 'boolean',
        required: false,
        description: 'Overwrite drifted files (excluding .workflow-overrides.yml keys)',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Print the per-template diff without writing',
      },
      {
        name: 'includeRendered',
        type: 'boolean',
        required: false,
        description: 'Include the freshly rendered YAML in the response (for diff display)',
      },
    ] satisfies ParamDef[],
  },

  // ---------------------------------------------------------------------------
  // Worktree domain — `cleo worktree list/prune/force-unlock` (T9546/T9547)
  // ---------------------------------------------------------------------------
  {
    gateway: 'query',
    domain: 'worktree',
    operation: 'list',
    description:
      'worktree.list (query) — enumerate git worktrees with 4 status categories (active|redundant|keep|unknown) from the disposal proof (T14274). Reads tasks.db for owning-task status. 60s git timeout (T9546).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'statusFilter',
        type: 'string',
        required: false,
        description: 'Filter to one or more status categories (comma-separated)',
      },
      {
        name: 'staleDays',
        type: 'number',
        required: false,
        description: 'Days of inactivity before flagging stale (default 7)',
      },
    ] satisfies ParamDef[],
  },
  // T16743 — the one command for a worktree made by hand
  {
    gateway: 'mutate',
    domain: 'worktree',
    operation: 'create',
    description:
      'worktree.create (mutate) — make the worktree and branch of a task at the one known place and record task, maker and purpose, or name the worktree the task has already (T16743).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      { name: 'taskId', type: 'string', required: true, description: 'Task it is for' },
      {
        name: 'base',
        type: 'string',
        required: false,
        description:
          'Branch, tag or commit to start from (default: the default branch of the remote, fetched now)',
      },
      {
        name: 'purpose',
        type: 'string',
        required: false,
        description: 'What it is for; kept in the lifecycle log',
      },
      {
        name: 'finish',
        type: 'boolean',
        required: false,
        description: 'Complete a worktree whose making was cut off',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'worktree',
    operation: 'prune',
    description:
      'worktree.prune (mutate) — remove orphaned worktrees with per-orphan confirmation. Audit-logs to .cleo/audit/worktree-lifecycle.jsonl (T9547).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'paths',
        type: 'array',
        required: false,
        description: 'Pre-confirmed paths to remove',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Enumerate orphans without acting',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'worktree',
    operation: 'forceUnlock',
    description:
      'worktree.forceUnlock (mutate) — remove .git/index.lock and run git worktree unlock for a task. Warns on uncommitted changes (T9547).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: true,
        description: 'Task ID whose worktree (branch task/T<id>) to unlock',
      },
    ] satisfies ParamDef[],
  },
  // T14694 — preserve stray worker reports so report-only worktrees become disposable
  {
    gateway: 'mutate',
    domain: 'worktree',
    operation: 'preserveReports',
    description:
      'worktree.preserveReports (mutate) — store every worktree temp/cleo-worker-report.txt as a content-addressed blob attachment on its task, idempotently, so the disposal proof treats an unchanged report as preserved. Never deletes (T14694).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Report what would be preserved without writing',
      },
    ] satisfies ParamDef[],
  },
  // T14775 — push a task branch and open its draft PR at the first commit
  {
    gateway: 'mutate',
    domain: 'worktree',
    operation: 'publish',
    description:
      'worktree.publish (mutate) — push the task branch (fast-forward only, no prompt, gh credential helper per command, timeout) and open a draft PR if none is open, looking for one before every create retry. Reports commits on no remote before the push. Never pushes main, never force-pushes (T14775).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description: 'Task id; derived from the task/T#### branch when omitted',
      },
      {
        name: 'path',
        type: 'string',
        required: false,
        description: 'Task worktree; defaults to the current directory',
      },
      {
        name: 'base',
        type: 'string',
        required: false,
        description: 'PR base branch; defaults to origin default branch',
      },
      { name: 'title', type: 'string', required: false, description: 'PR title' },
      { name: 'noPr', type: 'boolean', required: false, description: 'Push only; open no PR' },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Report what would happen without pushing',
      },
    ] satisfies ParamDef[],
  },
  // T14803 — daily sweep: rescue unsaved work, remove merged worktrees and branches
  {
    gateway: 'mutate',
    domain: 'worktree',
    operation: 'sweepMerged',
    description:
      'worktree.sweepMerged (mutate) — for every worktree whose task merged (stored done or cancelled): commit uncommitted work and push unpushed commits to rescue/<lane>/<task>, then remove the worktree and delete the merged local branch. A failed rescue push keeps the worktree. Run daily (T14803).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'List what would be rescued and removed without touching anything',
      },
      {
        name: 'lane',
        type: 'string',
        required: false,
        description: 'Lane name for rescue branches (default: project folder name)',
      },
      {
        name: 'remote',
        type: 'boolean',
        required: false,
        description: 'Also delete merged task branches on origin (default true)',
      },
    ] satisfies ParamDef[],
  },
  // T9804 — Claude Code Agent isolation:worktree bridge (adopt)
  {
    gateway: 'mutate',
    domain: 'worktree',
    operation: 'adopt',
    description:
      'worktree.adopt (mutate) — register an externally-created worktree (e.g. Claude Code Agent isolation:worktree) in the CLEO SSoT. Writes to .cleo/worktrees.json sentinel index and appends audit entry (T9804).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['worktreePath'],
    params: [
      {
        name: 'worktreePath',
        type: 'string',
        required: true,
        description: 'Absolute or relative path to the worktree directory to adopt',
      },
      {
        name: 'source',
        type: 'string',
        required: false,
        description:
          'Source classification (claude-agent | manual | adopted). Inferred from path when omitted.',
      },
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description:
          'Task ID to associate with this worktree. Extracted from branch name when omitted.',
      },
      {
        name: 'actor',
        type: 'string',
        required: false,
        description: 'Override actor name written to the audit log.',
      },
    ] satisfies ParamDef[],
  },
  // T9805 — Explicit single-worktree destruction with sentinel + audit update
  {
    gateway: 'mutate',
    domain: 'worktree',
    operation: 'destroy',
    description:
      'worktree.destroy (mutate) — explicitly destroy the XDG worktree for a task, remove its sentinel index entry, and append an audit-log row to .cleo/audit/worktree-lifecycle.jsonl (T9805 AC1).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description:
          'Task ID whose XDG worktree should be destroyed (e.g. T9805). Give it or worktreePath, not both.',
        cli: { positional: true },
      },
      {
        name: 'worktreePath',
        type: 'string',
        required: false,
        description:
          'Exact path of a registered linked worktree to destroy, for one no task id names such as a detached HEAD (T14627). CLI: --path.',
        cli: { flag: 'path' },
      },
      {
        name: 'force',
        type: 'boolean',
        required: false,
        description:
          'Force removal even when the worktree has uncommitted changes. Default: false.',
      },
      {
        name: 'deleteBranch',
        type: 'boolean',
        required: false,
        description:
          'Delete the task branch (task/T<id>) after removing the worktree. Default: true.',
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description:
          'Free-form reason recorded in the audit log (e.g. pr-merged, manual, idle-timeout). Default: manual.',
      },
    ] satisfies ParamDef[],
  },

  // ---------------------------------------------------------------------------
  // T9973 — focus domain: single-envelope task orientation (8 calls → 1)
  // ---------------------------------------------------------------------------
  {
    gateway: 'query' as const,
    domain: 'focus',
    operation: 'show',
    description:
      'focus.show (query) — single-envelope orientation for a task, epic, or saga. ' +
      'Aggregates identity + scope + members + blockers + readyWave + attachedDocs + ' +
      'recentActivity + brainContext into ≤ 1 500 tokens.',
    tier: 0,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['id'],
    params: [
      {
        name: 'id',
        type: 'string' as const,
        required: true,
        description: 'Task, Epic, or Saga ID to orient on (e.g. T9973, T9831)',
      },
    ] satisfies ParamDef[],
  },

  // ---------------------------------------------------------------------------
  // T11373 — attention domain: Tier-2 scope-keyed working-memory jots (E2)
  // ---------------------------------------------------------------------------
  {
    gateway: 'mutate' as const,
    domain: 'attention',
    operation: 'add',
    description:
      'attention.add (mutate · alias jot) — record a scope-keyed working-memory ' +
      'jot. Session/agent identity + current task are auto-resolved from the ' +
      'environment (E0); the item keys to the narrowest scope (agent>task>epic>' +
      'saga>session>global). No session/agent/task flags by default.',
    tier: 1,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['content'],
    params: [
      {
        name: 'content',
        type: 'string' as const,
        required: true,
        description: 'The jot content',
        cli: { positional: true },
      },
      {
        name: 'tags',
        type: 'array' as const,
        required: false,
        description: 'Tags to attach (comma-separated on the CLI)',
      },
      {
        name: 'scope',
        type: 'string' as const,
        required: false,
        description:
          'Explicit scope escalation: agent|task|epic|saga|session|global (default: narrowest)',
      },
      {
        name: 'ttlSeconds',
        type: 'number' as const,
        required: false,
        description: 'Optional time-to-live in seconds (sets expires_at)',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query' as const,
    domain: 'attention',
    operation: 'list',
    description:
      'attention.list (query) — list open working-memory jots visible to the ' +
      'calling agent across its resolved scope chain. Optional --scope / --tag filters.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'scope',
        type: 'string' as const,
        required: false,
        description: 'Restrict to one scope kind: agent|task|epic|saga|session|global',
      },
      {
        name: 'tags',
        type: 'array' as const,
        required: false,
        description: 'Filter by tags (contains-ALL; comma-separated on the CLI)',
      },
      {
        name: 'includeAll',
        type: 'boolean' as const,
        required: false,
        description: 'Include non-open (consolidated/discarded) items too. Default: false',
      },
      {
        name: 'limit',
        type: 'number' as const,
        required: false,
        description: 'Maximum rows. Default: 50',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query' as const,
    domain: 'attention',
    operation: 'show',
    description:
      'attention.show (query) — synonym for attention.list; emits the open ' +
      'working-memory jots for the calling agent within token budget.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'scope',
        type: 'string' as const,
        required: false,
        description: 'Restrict to one scope kind: agent|task|epic|saga|session|global',
      },
      {
        name: 'tags',
        type: 'array' as const,
        required: false,
        description: 'Filter by tags (contains-ALL; comma-separated on the CLI)',
      },
      {
        name: 'includeAll',
        type: 'boolean' as const,
        required: false,
        description: 'Include non-open items too. Default: false',
      },
      {
        name: 'limit',
        type: 'number' as const,
        required: false,
        description: 'Maximum rows. Default: 50',
      },
    ] satisfies ParamDef[],
  },

  // ---------------------------------------------------------------------------
  // T10629 — tasks.context: bounded task-scoped context pack with token budget
  // ---------------------------------------------------------------------------
  {
    gateway: 'query' as const,
    domain: 'tasks',
    operation: 'context',
    description:
      'tasks.context (query) — bounded context pack for a single task. ' +
      'Combines identity + acceptance criteria + blockers + attached docs + ' +
      'graph edges (from tasks.slice) + recent activity within a configurable ' +
      'token budget, with explicit omission tracking and expansion hints.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['taskId'],
    params: [
      {
        name: 'taskId',
        type: 'string' as const,
        required: true,
        description: 'Task ID to build context for (e.g. T10629)',
        cli: { positional: true },
      },
      {
        name: 'budgetTokens',
        type: 'number' as const,
        required: false,
        description: 'Maximum token budget for the returned pack. Default: 1500',
      },
      {
        name: 'includeAcceptance',
        type: 'boolean' as const,
        required: false,
        description: 'Include acceptance criteria in the pack. Default: true',
      },
      {
        name: 'includeBlockers',
        type: 'boolean' as const,
        required: false,
        description: 'Include blocker summary in the pack. Default: true',
      },
      {
        name: 'includeDocs',
        type: 'boolean' as const,
        required: false,
        description: 'Include attached docs in the pack. Default: true',
      },
      {
        name: 'includeEdges',
        type: 'boolean' as const,
        required: false,
        description:
          'Include graph edges (upstream/downstream/siblings/related) in the pack. Default: true',
      },
      {
        name: 'includeActivity',
        type: 'boolean' as const,
        required: false,
        description: 'Include recent activity (audit log) in the pack. Default: true',
      },
      {
        name: 'activityLimit',
        type: 'number' as const,
        required: false,
        description: 'Maximum number of recent activity events. Default: 10',
      },
      {
        name: 'edgeDepth',
        type: 'number' as const,
        required: false,
        description: 'Maximum depth for graph edges when includeEdges is true. Default: 1',
      },
    ] satisfies ParamDef[],
  },

  // ── selfimprove query: probe (T11988 — seeded-code-regression scenario) ────────
  // Pure read-only op that returns `{ probe: 'ok', version: probeVersion() }`.
  // The `probe-helper.ts` intentionally ships with `probeVersion()` returning `2`
  // (should be `1`) so the seeded-code-regression scenario replay diverges from its
  // golden (`version: 1`) and gives the fix-gen LLM stage a real, patchable bug.
  {
    gateway: 'query',
    domain: 'selfimprove',
    operation: 'probe',
    description:
      'selfimprove.probe (query) — returns { probe: "ok", version: 1 } (health/version probe). Used by the seeded-code-regression scenario to validate the fix-gen pipeline (T11988).',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
  },

  // ── selfimprove mutate: run (T11889 / T11889-D — the self-dogfooding loop) ──
  // Boots ONE sandbox → replays the named canned scenario → diffs result
  // envelopes vs the golden → on a regression emits ONE leased `selfimprove_dhq`
  // row and opens ONE DRAFT PR. The walking skeleton's default scenario is
  // query-only so the in-process replay never mutates. DEFAULT OFF: without
  // `execute` the loop runs DRY-RUN (replay + diff + report; NO DB write, NO PR).
  // The CORE engine (`runSelfImprove`) owns boot/replay/diff/persist/egress +
  // the budget + circuit-breaker; the dispatch handler is a thin delegate that
  // supplies the in-process `ReplayDispatch` port (Gate-6). `sessionRequired`
  // links each run to its origin session for provenance.
  {
    gateway: 'mutate',
    domain: 'selfimprove',
    operation: 'run',
    description:
      'selfimprove.run (mutate) — boot ONE sandbox, replay a canned dogfood scenario, diff vs golden; on regression emit ONE leased selfimprove_dhq row + ONE DRAFT PR. Default OFF — requires --execute (else DRY-RUN). Budget-capped + circuit-broken (T11889 / T11889-D).',
    tier: 2,
    idempotent: false,
    sessionRequired: true,
    requiredParams: ['scenario'],
    params: [
      {
        name: 'scenario',
        type: 'string',
        required: true,
        description: 'Canned dogfood scenario name to replay (e.g. dhq-replay-find)',
      },
      {
        name: 'execute',
        type: 'boolean',
        required: false,
        description:
          'Permit mutation (leased DHQ UPSERT) + egress (draft PR). DEFAULT false ⇒ DRY-RUN (replay + diff + report only — no DB write, no PR).',
      },
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description:
          'Force DRY-RUN explicitly (no DB write, no PR). Equivalent to omitting --execute; the loop is default-OFF.',
      },
      {
        name: 'backend',
        type: 'string',
        required: false,
        description:
          "Confinement backend preference: 'gondolin' (micro-VM; degrades to the in-process guarded env when VM infra is absent — the CI path) | 'guarded'. Default: gondolin.",
      },
    ] satisfies ParamDef[],
  },

  // ── service domain: universal service-vault OAuth flow (T11939 · epic T11765) ──
  // Four verbs driving the declarative SERVICE_PROVIDERS registry: auth-url (query
  // — build a PKCE authorization URL), exchange (mutate — persist encrypted tokens
  // from an auth code), refresh (mutate — renew an access token honoring the
  // per-provider RefreshConfig), self-heal (mutate — resolve + transparently
  // refresh a past-expiry connection). The flow lives in CORE (store/service-oauth.ts).
  {
    gateway: 'query',
    domain: 'service',
    operation: 'auth-url',
    description:
      'service.auth-url (query) — build a PKCE OAuth authorization URL for a service provider; returns the URL + the code verifier + state to round-trip into service.exchange.',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['provider'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description:
          'Service provider key (e.g. github, google, notion) — must be in SERVICE_PROVIDERS.',
      },
      {
        name: 'state',
        type: 'string',
        required: false,
        description: 'Opaque CSRF state to embed; a random value is generated when omitted.',
      },
      {
        name: 'scope',
        type: 'string',
        required: false,
        description: 'Scope override (e.g. a BYOC custom scope). Defaults to the provider scope.',
      },
      {
        name: 'redirectUri',
        type: 'string',
        required: false,
        description: 'Redirect URI override. Defaults to the provider loopback redirect.',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'service',
    operation: 'exchange',
    description:
      'service.exchange (mutate) — exchange an OAuth authorization code (+ PKCE verifier) for tokens and PERSIST them encryptGlobal-encrypted into service_connections. Returns the non-secret connection identity.',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['provider', 'code', 'codeVerifier', 'redirectUri'],
    params: [
      { name: 'provider', type: 'string', required: true, description: 'Service provider key.' },
      {
        name: 'code',
        type: 'string',
        required: true,
        description: 'Authorization code from the redirect callback.',
      },
      {
        name: 'codeVerifier',
        type: 'string',
        required: true,
        description: 'PKCE code verifier from service.auth-url (round-tripped).',
      },
      {
        name: 'redirectUri',
        type: 'string',
        required: true,
        description: 'Redirect URI used in service.auth-url (must match).',
      },
      {
        name: 'label',
        type: 'string',
        required: false,
        description: 'Connection label, unique within the provider. Defaults to "default".',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'service',
    operation: 'refresh',
    description:
      'service.refresh (mutate) — refresh a service connection access token honoring the per-provider RefreshConfig (Form/Json × Body/BasicAuth, plus github-app / service-account-jwt / client-credentials variants); re-encrypts + persists the new blob.',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['agentId', 'provider', 'label'],
    params: [
      {
        name: 'agentId',
        type: 'string',
        required: true,
        description: 'Agent requesting the refresh (trust-gated).',
      },
      { name: 'provider', type: 'string', required: true, description: 'Service provider key.' },
      { name: 'label', type: 'string', required: true, description: 'Connection label.' },
      {
        name: 'approved',
        type: 'boolean',
        required: false,
        description: 'Out-of-band manual-approval flag forwarded to the trust gate.',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'service',
    operation: 'self-heal',
    description:
      'service.self-heal (mutate) — resolve a service connection and, when its expires_at is past, transparently refresh + re-encrypt + persist; returns a fresh sealed-credential reference (agents never see a stale token).',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['agentId', 'provider', 'label'],
    params: [
      {
        name: 'agentId',
        type: 'string',
        required: true,
        description: 'Agent requesting the connection (trust-gated).',
      },
      { name: 'provider', type: 'string', required: true, description: 'Service provider key.' },
      { name: 'label', type: 'string', required: true, description: 'Connection label.' },
      {
        name: 'approved',
        type: 'boolean',
        required: false,
        description: 'Out-of-band manual-approval flag forwarded to the trust gate.',
      },
    ] satisfies ParamDef[],
  },

  // ── service domain: user-facing service-vault CLI verbs (T11941 · M2-W4) ──
  // Four verbs making the universal vault USABLE from the CLI: connect (mutate —
  // store a credential via token-direct or paste-code OAuth exchange), list
  // (query — redacted connection views, NEVER the token), revoke (mutate — hard
  // delete + cascade agent grants), status (query — connection health: expired?
  // needsRefresh?). Thin handlers delegate to CORE accessor + service-oauth.
  {
    gateway: 'mutate',
    domain: 'service',
    operation: 'connect',
    description:
      'service.connect (mutate) — connect a service credential: store an already-obtained token (--token) OR exchange an OAuth authorization code (--paste-code + --code-verifier + --redirect-uri). Persists the token blob encryptGlobal-encrypted; returns the NON-SECRET connection identity (never the token).',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['provider'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Service provider key (e.g. github, google, notion).',
      },
      {
        name: 'label',
        type: 'string',
        required: false,
        description: "Connection label, unique within the provider. Defaults to 'default'.",
      },
      {
        name: 'token',
        type: 'string',
        required: false,
        description: 'Direct access token to store (token-direct mode). SECRET — never echoed.',
      },
      {
        name: 'refreshToken',
        type: 'string',
        required: false,
        description: 'Optional refresh token paired with --token. SECRET.',
      },
      {
        name: 'expiresAt',
        type: 'string',
        required: false,
        description: 'ISO-8601 access-token expiry (token-direct mode).',
      },
      {
        name: 'code',
        type: 'string',
        required: false,
        description: 'OAuth authorization code from the redirect callback (paste-code mode).',
      },
      {
        name: 'codeVerifier',
        type: 'string',
        required: false,
        description: 'PKCE code verifier from service.auth-url, round-tripped (paste-code mode).',
      },
      {
        name: 'redirectUri',
        type: 'string',
        required: false,
        description: 'Redirect URI used in service.auth-url; must match (paste-code mode).',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'service',
    operation: 'list',
    description:
      'service.list (query) — list service connections as NON-SECRET views (provider/label/status/scopes/expiresAt/hasCredentials). The decrypted token is NEVER surfaced.',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: false,
        description: 'Optional provider filter; lists all providers when omitted.',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'service',
    operation: 'revoke',
    description:
      'service.revoke (mutate) — DELETE a service connection and CASCADE its agent_service_grants. Returns the {count, deleted, grantsRemoved} envelope (count=0 when no such connection).',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['provider', 'label'],
    params: [
      { name: 'provider', type: 'string', required: true, description: 'Service provider key.' },
      {
        name: 'label',
        type: 'string',
        required: true,
        description: 'Connection label to revoke.',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'service',
    operation: 'status',
    description:
      'service.status (query) — report connection health: each connection adds `expired` + `needsRefresh` booleans computed from expires_at. NON-SECRET; never surfaces a token.',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: false,
        description: 'Optional provider filter; reports all connections when omitted.',
      },
    ] satisfies ParamDef[],
  },

  // ── 5-entity provider experience (T11700 · epic T11666 · North-Star §2) ──
  // The addressable Provider / Alias / Account / Model / Profile surface. Each op
  // dispatches to the CORE entity-ops layer (llm/entity-ops.ts), which is a thin
  // composition over the ALREADY-MERGED accessors: the credential pool
  // (account.* — secret-bearing, redacted to tokenPreview), the declarative
  // `providers` table (#1039), the `models_catalog` table (#1037), and the
  // resolver-consumed `llm.profiles[name]` config (profile.*). The secret-bearing
  // ops carry NO `mcpExposed` flag → they are MCP-default-denied (AC5/AC7); read
  // ops are also unary CLI/RPC/HTTP (no `mcpExposed`), keeping the MCP surface
  // curated. INPUT + OUTPUT contracts live in contracts/operations/entities.ts.

  // account.* — the credential pool (the rename/successor of the secret-bearing
  // `llm` pool ops). `account.add` is SECRET-BEARING (cli-only; MCP-denied).
  {
    gateway: 'mutate',
    domain: 'account',
    operation: 'add',
    description:
      'account.add (mutate) — store a pooled provider credential. SECRET-BEARING (cli-only): accepts an API key / OAuth token and persists it encrypted; returns the NON-SECRET redacted view (tokenPreview last-4 ONLY — never the raw secret).',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['provider', 'token'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'LLM provider transport key (e.g. anthropic, openai).',
        cli: { positional: true },
      },
      {
        name: 'token',
        type: 'string',
        required: true,
        description: 'API key or OAuth bearer token to persist. SECRET — never echoed.',
      },
      {
        name: 'label',
        type: 'string',
        required: false,
        description: "Account label, unique within the provider (default: 'default').",
      },
      {
        name: 'baseUrl',
        type: 'string',
        required: false,
        description: 'Optional override for the provider base URL.',
      },
      {
        name: 'authType',
        type: 'string',
        required: false,
        description: "Explicit auth-type override ('api_key' | 'oauth' | 'aws_sdk').",
      },
      {
        name: 'priority',
        type: 'number',
        required: false,
        description: 'Optional priority override (lower wins).',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'account',
    operation: 'list',
    description:
      'account.list (query) — list pooled accounts as NON-SECRET redacted views (provider/label/authType/tokenPreview). The decrypted secret is NEVER surfaced.',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: false,
        description: 'Optional provider filter; lists all providers when omitted.',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'account',
    operation: 'remove',
    description:
      'account.remove (mutate) — delete a (provider, label) account from the pool. Returns the {count, deleted} envelope (count=0 when absent — idempotent).',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['provider', 'label'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'LLM provider transport key.',
        cli: { positional: true },
      },
      {
        name: 'label',
        type: 'string',
        required: true,
        description: 'Account label to remove.',
      },
    ] satisfies ParamDef[],
  },

  // provider.* — the declarative `providers` table (#1039) + alias resolution.
  {
    gateway: 'query',
    domain: 'provider',
    operation: 'list',
    description:
      'provider.list (query) — list every declarative provider as a NON-SECRET view (id/displayName/aliases/authMethods/modelsDevId) from the providers table.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'provider',
    operation: 'show',
    description:
      'provider.show (query) — resolve ONE provider by id OR case-insensitive alias against the declarative alias index; returns the provider view + the id/alias matched.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['provider'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Provider id OR a case-insensitive alias.',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'provider',
    operation: 'connect',
    description:
      'provider.connect (mutate) — connect a provider by storing a token as one of its accounts (token-direct). SECRET-BEARING (cli-only): resolves the provider (id/alias) then delegates to the secret-bearing account write; returns the NON-SECRET account identity (never the raw token). OAuth flows route through `cleo service`.',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['provider'],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Provider id or alias to connect.',
        cli: { positional: true },
      },
      {
        name: 'token',
        type: 'string',
        required: false,
        description: 'Direct API key / bearer token to store (token-direct mode). SECRET.',
      },
      {
        name: 'label',
        type: 'string',
        required: false,
        description: "Account label to create (default: 'default').",
      },
      {
        name: 'authType',
        type: 'string',
        required: false,
        description: "Explicit auth-type override ('api_key' | 'oauth' | 'aws_sdk').",
      },
    ] satisfies ParamDef[],
  },

  // model.* — the models.dev catalog (`models_catalog` table, #1037). QUERY-ONLY.
  {
    gateway: 'query',
    domain: 'model',
    operation: 'query',
    description:
      'model.query (query) — read the models.dev catalog (models_catalog table) newest-first by release date; optionally filtered by provider (models.dev id) and capped by --limit. Returns NON-SECRET catalog views.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'provider',
        type: 'string',
        required: false,
        description:
          'Optional provider filter (models.dev id); queries all providers when omitted.',
      },
      {
        name: 'limit',
        type: 'number',
        required: false,
        description: 'Optional cap on the number of rows returned (newest-first).',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'model',
    operation: 'show',
    description:
      'model.show (query) — resolve ONE catalog model by id; returns {found, model} (found=false when the id is absent — not an error).',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['model'],
    params: [
      {
        name: 'model',
        type: 'string',
        required: true,
        description: 'Model id (catalog key) to resolve.',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },

  // profile.* — the named binding account+model[+params+role], persisted into
  // `llm.profiles[name]` (the resolver-consumed config SSoT).
  {
    gateway: 'mutate',
    domain: 'profile',
    operation: 'create',
    description:
      'profile.create (mutate) — bind an account + model into a named, addressable profile. Validates the binding (the pinned account must exist; the model must be in the catalog) then persists into llm.profiles[name]. Returns {count, created, profile}.',
    tier: 2,
    idempotent: false,
    sessionRequired: false,
    requiredParams: ['name', 'provider', 'model'],
    params: [
      {
        name: 'name',
        type: 'string',
        required: true,
        description: 'Profile name (the addressable handle).',
        cli: { positional: true },
      },
      {
        name: 'provider',
        type: 'string',
        required: true,
        description: 'Provider transport the bound account belongs to.',
      },
      {
        name: 'model',
        type: 'string',
        required: true,
        description: 'Model id to bind (validated against the catalog).',
      },
      {
        name: 'label',
        type: 'string',
        required: false,
        description: 'Account label to pin (the credential binding). Validated to exist.',
      },
      {
        name: 'role',
        type: 'string',
        required: false,
        description: 'Optional role this profile occupies (extraction | consolidation | …).',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'query',
    domain: 'profile',
    operation: 'list',
    description:
      'profile.list (query) — list every named profile from llm.profiles (name + provider + model + optional credentialLabel).',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'profile',
    operation: 'pin',
    description:
      'profile.pin (mutate) — pin a role to a named profile (llm.roles[role].profile). The role must be a valid background role and the profile must already exist.',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['name', 'role'],
    params: [
      {
        name: 'name',
        type: 'string',
        required: true,
        description: 'Profile name to pin (must exist).',
        cli: { positional: true },
      },
      {
        name: 'role',
        type: 'string',
        required: true,
        description: 'Role to pin to this profile (extraction | consolidation | derivation | …).',
      },
    ] satisfies ParamDef[],
  },
  {
    gateway: 'mutate',
    domain: 'profile',
    operation: 'use',
    description:
      'profile.use (mutate) — set a named profile as the global default binding (llm.defaultProfile). The profile must already exist.',
    tier: 2,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['name'],
    params: [
      {
        name: 'name',
        type: 'string',
        required: true,
        description: 'Profile name to mark as default (must exist).',
        cli: { positional: true },
      },
    ] satisfies ParamDef[],
  },
  // T11995 — Janitor MVP: orphan process reaper + stale scope/lock/debris sweep
  {
    gateway: 'mutate',
    domain: 'admin',
    operation: 'janitor.run',
    description:
      'admin.janitor.run (mutate) — run the janitor sweep: reap orphan processes, stop dead cleo-owned scopes, reclaim stale locks, prune tmp debris',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'dryRun',
        type: 'boolean',
        required: false,
        description: 'Report planned actions without mutating anything.',
      },
      {
        name: 'gracePeriodMs',
        type: 'number',
        required: false,
        description:
          'Minimum age (ms) of an unregistered process before reap eligibility (default: 600000).',
      },
    ] satisfies ParamDef[],
  },
  // T16332 — goal domain: read a project's goals. No start, close or approval here.
  {
    gateway: 'query',
    domain: 'goal',
    operation: 'list',
    description:
      'goal.list (query) — live project goals or one named goal in any state, independent of a host session.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      { name: 'slug', type: 'string', required: false, description: 'Only this project goal' },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'goal',
    operation: 'status',
    description:
      'goal.status (query) — the drafted goals, the tasks they serve, and the live goal run (else the newest finished one), without check output.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description: 'Only goals serving this task',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'goal',
    operation: 'progress',
    description:
      'goal.progress (query) — compact progress of the goal run: tasks served, state of each criterion, the next one open, budget and blocker.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: [],
    params: [
      {
        name: 'taskId',
        type: 'string',
        required: false,
        description: 'Only a goal serving this task',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
  {
    gateway: 'query',
    domain: 'goal',
    operation: 'draft.show',
    description:
      'goal.draft.show (query) — one drafted goal contract with its lock and any issues. Writes nothing.',
    tier: 1,
    idempotent: true,
    sessionRequired: false,
    requiredParams: ['slug'],
    params: [
      {
        name: 'slug',
        type: 'string',
        required: true,
        description: 'Goal slug, as goal.status lists it',
      },
    ] satisfies ParamDef[],
    mcpExposed: true,
  },
];
