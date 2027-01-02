/**
 * OUTPUT_CONTRACTS data — the proof-set of per-operation OUTPUT contracts.
 *
 * SSoT for the OUTPUT (result) shape of CLEO's highest-traffic operations
 * (DHQ-057 · T11692). Each entry is an {@link OperationOutputContract}: a
 * JSON Schema draft-07 document for the LAFS envelope's `data` payload plus
 * the curated list of valid `--field` JSON pointers.
 *
 * Populated INCREMENTALLY — high-traffic operations first. This is the OUTPUT
 * mirror of `INPUT_CONTRACTS` (which lives in core). The data lives here in
 * `contracts` (a leaf package, zero runtime deps) so every consumer — CLI
 * `--describe`, the SDK `describeOperation`, REST clients — resolves against
 * one source of truth.
 *
 * Each `dataSchema` is grounded in the concrete result interface declared in
 * `./tasks.js` (e.g. {@link TasksShowResult}, {@link MinimalMutateEnvelope}) so
 * the schema can never drift from the typed shape without a compile-time touch
 * to this file.
 *
 * @packageDocumentation
 * @module @cleocode/contracts/operations/output-contracts-data
 *
 * @epic T11679
 * @task T11692 — DHQ-057: per-operation output schema SSoT
 */

import { checkGateSetOutputContract, checkGateStatusOutputContract } from './check.js';
import {
  accountAddOutputContract,
  accountListOutputContract,
  accountRemoveOutputContract,
  modelQueryOutputContract,
  modelShowOutputContract,
  profileCreateOutputContract,
  profileListOutputContract,
  profilePinOutputContract,
  profileUseOutputContract,
  providerConnectOutputContract,
  providerListOutputContract,
  providerShowOutputContract,
} from './entities.js';
import type { JsonSchema } from './input-contract.js';
import type { MemoryDecisionGetResult, MemoryDecisionRecorder } from './memory.js';
import type {
  OperationOutputContract,
  OperationOutputContractRegistry,
} from './output-contract.js';
import {
  serviceConnectOutputContract,
  serviceListOutputContract,
  serviceRevokeOutputContract,
  serviceStatusOutputContract,
} from './service.js';

// ---------------------------------------------------------------------------
// tasks.show — the operation that bit us (DHQ-057 reproduction)
// ---------------------------------------------------------------------------

/**
 * OUTPUT contract for `tasks.show`.
 *
 * Grounded in {@link TasksShowResult}: `{ task, view, attachments, acRows?,
 * relations? }`. The task body is nested under `task` — so the canonical
 * pointer for the title is `/data/task/title`, NOT `/data/title`. This is the
 * exact shape whose absence produced `cleo show --field /data/title` →
 * `E_FIELD_NOT_FOUND`.
 */
/**
 * JSON schema of a {@link TaskClaim} lease (T12502), shared by `tasks.show`,
 * `tasks.start` and `tasks.claim`.
 */
const TASK_CLAIM_SCHEMA = {
  type: 'object',
  description:
    'Agent claim lease (T12502): the holder session, its agent, and when the lease lapses unless renewed. Absent when unclaimed.',
  required: ['sessionId', 'agentId', 'claimedAt', 'leaseExpiresAt'],
  properties: {
    sessionId: { type: 'string', description: 'Session holding the lease.' },
    agentId: { type: ['string', 'null'], description: 'Agent identity of the holder.' },
    claimedAt: { type: 'string', description: 'When the lease was taken (ISO-8601 UTC).' },
    leaseExpiresAt: {
      type: 'string',
      description: 'When the lease lapses unless renewed (ISO-8601 UTC).',
    },
  },
} as const;

const tasksShowOutputContract: OperationOutputContract = {
  operation: 'tasks.show',
  shapeNote:
    'The task record is nested under `task` — use /data/task/<field>, not /data/<field>. ' +
    'Mutation envelopes are FLAT by contrast (/data/created/0, /data/updated/0), which is ' +
    'the asymmetry that produced GH #1225/#1239/#1231. ' +
    '`view` may be null. `acRows` and `relations` are conditional. ' +
    'With --recent-notes, the default response keeps task id, title, status and ' +
    '/data/task/notePage (including total). Add --full for the complete record. ' +
    'The default (MVI) projection withholds each `acRows` UUID and names it once in ' +
    '`/data/_withheld` as `acRows/*/id` (T12523); cite a criterion by `alias` (AC1..n). ' +
    '`description`, `acceptance` and `verification` are withheld by the default (MVI) ' +
    'projection but `--field` resolves them transparently (T12108) — no `--full` needed. ' +
    'Evidence is NOT a task field: it lives at /data/task/verification/evidence ' +
    '(keyed by gate), alongside /data/task/verification/gates. T12127 (GH #1231) — the ' +
    'previous wording advertised `/data/task/evidence`, which does not exist, in the very ' +
    'text shown to an agent whose pointer had just failed.',
  dataSchema: {
    type: 'object',
    required: ['task'],
    additionalProperties: true,
    properties: {
      task: {
        type: 'object',
        description: 'Task identity and the requested fields.',
        required: ['id', 'title', 'status'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string' },
          priority: { type: 'string' },
          type: { type: 'string' },
          parentId: { type: ['string', 'null'] },
          // T12503: the optimistic-concurrency version agents pass to --if-match.
          updatedAt: {
            type: ['string', 'null'],
            description:
              'Task version for optimistic concurrency: pass it to `cleo update|complete --if-match`. A stale version fails with E_CONFLICT (23); E_TASK_RENAMED (26) when sync re-numbered the task you read (details.expected is its new id).',
          },
          // T12502: the human assignee and the agent claim lease are separate.
          assignee: {
            type: ['string', 'null'],
            description: 'Human / owner assignee. Separate from `claim`.',
          },
          claim: TASK_CLAIM_SCHEMA,
          // T14043: optional fields a record may omit. `--field` on one that is
          // absent prints its empty value (`[]` for a list, `null` otherwise).
          description: { type: ['string', 'null'] },
          acceptance: {
            type: 'array',
            description: 'Acceptance criteria (strings or typed gates).',
          },
          notes: { type: 'array', description: 'Timestamped notes; absent when none.' },
          notePage: {
            type: 'object',
            required: ['items', 'total', 'nextBeforeNote'],
            properties: {
              items: { type: 'array', items: { type: 'string' } },
              total: { type: 'integer' },
              nextBeforeNote: { type: ['integer', 'null'] },
              newer: {
                type: 'object',
                description: 'Later notes and the next tasks.show read in storage order.',
                required: ['count', 'params'],
                properties: {
                  count: { type: 'integer', minimum: 1 },
                  params: {
                    type: 'object',
                    required: ['taskId', 'recentNotes', 'beforeNote'],
                    properties: {
                      taskId: { type: 'string' },
                      recentNotes: { type: 'integer', minimum: 1, maximum: 20 },
                      beforeNote: { type: 'integer', minimum: 1 },
                    },
                  },
                },
              },
            },
          },
          labels: { type: 'array' },
          files: { type: 'array', description: 'Declared files (`--files`).' },
          depends: { type: 'array' },
          relates: { type: 'array' },
          size: { type: ['string', 'null'] },
          kind: { type: ['string', 'null'] },
          verification: { type: ['object', 'null'] },
          completedAt: { type: ['string', 'null'] },
          cancelledAt: { type: ['string', 'null'] },
        },
      },
      view: {
        type: ['object', 'null'],
        description:
          'Canonical task view projection produced by computeTaskView. Null when unavailable.',
      },
      attachments: {
        type: 'array',
        description: 'Docs attachments linked to this task. Withheld on compact note pages.',
      },
      acRows: {
        type: 'array',
        description:
          'Acceptance-criterion rows (alias AC<n>, ordinal, text; the UUID id only with --full). Optional.',
      },
      _withheld: {
        type: 'object',
        description:
          'UTF-8 bytes withheld by the default projection, e.g. `acRows/*/id` or all of `acRows` on a note page. Absent with --full.',
      },
      relations: {
        type: 'object',
        description: 'Expanded relation/doc lists. Present only with --relations.',
      },
    },
  },
  fieldPointers: [
    '/data/task/id',
    '/data/task/title',
    '/data/task/status',
    '/data/task/priority',
    '/data/task/type',
    '/data/task/parentId',
    // T12503 — the optimistic-concurrency version for `--if-match`; withheld
    // by the MVI projection, resolved from the full record by `--field`.
    '/data/task/updatedAt',
    // T12502 — the agent claim lease (withheld by MVI; resolved by --field).
    '/data/task/assignee',
    '/data/task/claim',
    '/data/task/claim/sessionId',
    '/data/task/claim/leaseExpiresAt',
    // T12127 (GH #1231) — withheld by the MVI projection but resolvable
    // through `--field` since T12108. They were absent from this list, so the
    // remediation an agent is shown on a failed pointer never mentioned the
    // fields it most often wanted, and `cleo show --field /data/task` came
    // back looking like a write that had silently done nothing.
    '/data/task/description',
    '/data/task/acceptance',
    '/data/task/verification',
    '/data/task/verification/gates',
    '/data/task/verification/evidence',
    '/data/task/notes',
    '/data/task/notePage',
    '/data/view/id',
    '/data/view/title',
  ],
};

// ---------------------------------------------------------------------------
// tasks.list — array-of-tasks plus counts
// ---------------------------------------------------------------------------

/**
 * OUTPUT contract for `tasks.list`.
 *
 * Grounded in {@link TasksListResult}: `{ tasks: TaskOp[], total, filtered }`.
 */
const taskPopulationSchema = {
  type: 'object',
  required: ['matched', 'returned', 'truncated', 'archive', 'limit', 'offset'],
  properties: {
    matched: { type: 'number', description: 'All rows matching the query before pagination.' },
    returned: {
      type: 'number',
      description: 'Rows present in this response; also --output count.',
    },
    truncated: { type: 'boolean', description: 'Matching rows are omitted by this page.' },
    archive: { type: 'string', enum: ['included', 'excluded', 'only'] },
    limit: { type: ['number', 'null'] },
    offset: { type: 'number' },
  },
} as const;

const tasksListOutputContract: OperationOutputContract = {
  operation: 'tasks.list',
  shapeNote: 'Rows are under /data/tasks (an array); counts are /data/total and /data/filtered.',
  dataSchema: {
    type: 'object',
    required: ['tasks', 'total', 'filtered', 'population'],
    additionalProperties: true,
    properties: {
      tasks: {
        type: 'array',
        description: 'Task rows matching the filters.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'string' },
          },
        },
      },
      total: { type: 'number', description: 'Total tasks before filtering.' },
      filtered: { type: 'number', description: 'Number of tasks after filters applied.' },
      population: taskPopulationSchema,
    },
  },
  fieldPointers: [
    '/data/tasks/0/id',
    '/data/tasks/0/title',
    '/data/tasks/0/status',
    '/data/total',
    '/data/filtered',
    '/data/population/matched',
    '/data/population/returned',
    '/data/population/archive',
  ],
};

// ---------------------------------------------------------------------------
// tasks.find — { results: MinimalTask[], total, query, searchType }
// ---------------------------------------------------------------------------

/**
 * OUTPUT contract for `tasks.find`.
 *
 * Grounded in the actual return shape from `findTasks()` (find.ts:503-505)
 * and the MVI projection plan (mvi-projection.ts:330 `path: 'results'`):
 * `{ results: MinimalTask[], total: number, query: string, searchType: string }`.
 *
 * The `data` payload is a **wrapper object** (NOT a bare array). Results live
 * under `/data/results`; the total count is at `/data/total`.
 */
const tasksFindOutputContract: OperationOutputContract = {
  operation: 'tasks.find',
  shapeNote:
    'Results are wrapped: /data/results (array of matches), /data/total (count). ' +
    'Use /data/results/0/id — NOT /data/0/id.',
  dataSchema: {
    type: 'object',
    required: ['results', 'total', 'population'],
    additionalProperties: true,
    properties: {
      results: {
        type: 'array',
        description: 'Array of minimal task matches.',
        items: {
          type: 'object',
          required: ['id', 'title'],
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'string' },
          },
        },
      },
      total: { type: 'number', description: 'Total matching tasks.' },
      population: taskPopulationSchema,
      query: { type: 'string', description: 'The query string that was searched.' },
      searchType: {
        type: 'string',
        description:
          'Requested matching mode: lexical (default), fuzzy (explicit opt-in), exact, id, or filter.',
      },
    },
  },
  fieldPointers: [
    '/data/results/0/id',
    '/data/results/0/title',
    '/data/results/0/status',
    '/data/results/0/match',
    '/data/searchType',
    '/data/total',
    '/data/population/matched',
    '/data/population/returned',
    '/data/population/archive',
  ],
};

// ---------------------------------------------------------------------------
// Mutation envelope shape (T9931 / T10608) — shared by add / add-batch /
// update / complete / delete / cancel / restore (T14220).
//
// DEFAULT (minimal) shape — what `--field` resolves against — is
// `MinimalMutateEnvelope` from `mutate-projection.ts`:
//   { count, created: string[], updated: string[], deleted: string[], ids: string[], ... }
//
// `created`, `updated`, and `deleted` contain BARE TASK ID STRINGS, not
// objects. `/data/created/0` resolves to a string like "T11692" directly.
// The object-array shape (`TaskMutationEnvelope`) is the `--full` shape only.
// ---------------------------------------------------------------------------

/**
 * The shared JSON Schema for the minimal mutate projection envelope
 * (`MinimalMutateEnvelope` — T9931 / mutate-projection.ts). `created`,
 * `updated`, and `deleted` are always present arrays of **bare task ID strings**
 * (not objects). The gateway populates only the relevant bucket. Pointers:
 * - `/data/created/0` → first created task ID string (e.g. "T11692")
 * - `/data/updated/0` → first updated task ID string
 * - `/data/deleted/0` → first deleted task ID string
 *
 * This is the DEFAULT shape (applies unless caller passes `--full`).
 */
const TASK_MUTATION_DATA_SCHEMA = {
  type: 'object',
  required: ['count', 'created', 'updated', 'deleted'],
  additionalProperties: true,
  properties: {
    count: { type: 'number', description: 'Number of records the mutation affected.' },
    created: {
      type: 'array',
      description:
        'Task IDs created by the mutation (bare strings, e.g. "T11692"). ' +
        'Empty for update/delete-only mutations.',
      items: { type: 'string' },
    },
    updated: {
      type: 'array',
      description:
        'Task IDs updated by the mutation (bare strings). ' +
        'Empty for create/delete-only mutations.',
      items: { type: 'string' },
    },
    deleted: {
      type: 'array',
      description:
        'Task IDs deleted by the mutation (bare strings). ' +
        'Empty for create/update-only mutations.',
      items: { type: 'string' },
    },
    ids: {
      type: 'array',
      description: 'Deprecated alias for the non-empty bucket. Prefer created/updated/deleted.',
      items: { type: 'string' },
    },
    dryRun: { type: 'boolean', description: 'True when this was a preview-only mutation.' },
    status: { type: 'string', description: 'Post-mutation task status (add/update/complete).' },
  },
} as const;

/**
 * OUTPUT contract for `tasks.add`.
 *
 * Grounded in `MinimalMutateEnvelope` (mutate-projection.ts) — the created
 * task ID lands as a bare string in `created[0]`.
 * Use `/data/created/0` (a string like "T11692"), NOT `/data/created/0/id`.
 */
const tasksAddOutputContract: OperationOutputContract = {
  operation: 'tasks.add',
  shapeNote:
    'The created task ID (bare string) is at /data/created/0 — NOT /data/created/0/id. ' +
    'Example: /data/created/0 → "T11692".',
  dataSchema: { ...TASK_MUTATION_DATA_SCHEMA },
  fieldPointers: ['/data/created/0', '/data/count'],
};

/**
 * OUTPUT contract for `tasks.add-batch`.
 *
 * Grounded in `MinimalMutateEnvelope` (mutate-projection.ts). For dry-run,
 * `wouldCreate` and `insertedCount` are projected to the **root** of the
 * envelope data (NOT under `dryRunSummary`) — confirmed in
 * mutate-projection.ts lines 224/232.
 */
const tasksAddBatchOutputContract: OperationOutputContract = {
  operation: 'tasks.add-batch',
  shapeNote:
    'Atomic batch insert. Each created task ID (bare string) is in /data/created (array). ' +
    'Dry-run projections are at root: /data/wouldCreate and /data/insertedCount (=0). ' +
    'NOT under /data/dryRunSummary.',
  dataSchema: {
    type: 'object',
    required: ['count', 'created', 'updated', 'deleted'],
    additionalProperties: true,
    properties: {
      ...TASK_MUTATION_DATA_SCHEMA.properties,
      wouldCreate: {
        type: 'number',
        description: 'Dry-run: predicted write count. Present only when dryRun=true.',
      },
      insertedCount: {
        type: 'number',
        description: 'Dry-run: always 0 (no DB write). Present only when dryRun=true.',
      },
      wouldAffect: {
        type: 'number',
        description: 'Dry-run: generic affected count. Present only when dryRun=true.',
      },
    },
  },
  fieldPointers: ['/data/created/0', '/data/count', '/data/wouldCreate', '/data/insertedCount'],
};

/**
 * OUTPUT contract for `tasks.update` (and the `complete` alias, which is an
 * update to `status: done`).
 *
 * Grounded in `MinimalMutateEnvelope` (mutate-projection.ts) — the changed
 * task ID lands as a bare string in `updated[0]`.
 * Use `/data/updated/0` (a string like "T11692"), NOT `/data/updated/0/id`.
 */
const tasksUpdateOutputContract: OperationOutputContract = {
  operation: 'tasks.update',
  shapeNote:
    'The updated task ID (bare string) is at /data/updated/0 — NOT /data/updated/0/id. ' +
    'Use /data/status for the post-mutation status.',
  dataSchema: {
    ...TASK_MUTATION_DATA_SCHEMA,
    properties: {
      ...TASK_MUTATION_DATA_SCHEMA.properties,
      handoff: {
        type: 'string',
        description:
          'What happened to the saved lead handoff: saved, kept, replaced or retired. Absent when the task has none.',
      },
    },
  },
  fieldPointers: ['/data/updated/0', '/data/status', '/data/count'],
};

/**
 * OUTPUT contract for `tasks.complete`.
 *
 * Identical envelope to `tasks.update` — completion is a status mutation that
 * lands the task ID in `updated[0]` as a bare string.
 */
const tasksCompleteOutputContract: OperationOutputContract = {
  operation: 'tasks.complete',
  shapeNote:
    'Completion is a status mutation — the task ID (bare string) is at /data/updated/0 ' +
    '(status=done). Use /data/status for the post-mutation status.',
  dataSchema: { ...TASK_MUTATION_DATA_SCHEMA },
  fieldPointers: ['/data/updated/0', '/data/status', '/data/count'],
};

// ---------------------------------------------------------------------------
// tasks.reorder-rank / tasks.bulk-move / tasks.assignee — bulk Kanban mutate
// ops (T11786 · epic T11556). These ops have NO MUTATE_PROJECTION_PLANS entry,
// so their raw core result is returned under `envelope.data` unchanged.
// ---------------------------------------------------------------------------

/**
 * OUTPUT contract for `tasks.reorder-rank`.
 *
 * Grounded in `TasksReorderRankResult`: `{ ranked, skipped, count }`. `ranked`
 * is the new top-to-bottom order; `skipped` lists request IDs that did not
 * resolve to a task.
 */
const tasksReorderRankOutputContract: OperationOutputContract = {
  operation: 'tasks.reorder-rank',
  shapeNote:
    'Re-ranked IDs (new order) at /data/ranked; unresolved request IDs at /data/skipped; count at /data/count.',
  dataSchema: {
    type: 'object',
    required: ['ranked', 'skipped', 'count'],
    additionalProperties: true,
    properties: {
      ranked: {
        type: 'array',
        description: 'Task IDs whose position was written, in the new top-to-bottom order.',
        items: { type: 'string' },
      },
      skipped: {
        type: 'array',
        description: 'Request IDs that did not resolve to a task (no-op for these).',
        items: { type: 'string' },
      },
      count: { type: 'number', description: 'Number of tasks re-ranked.' },
    },
  },
  fieldPointers: ['/data/ranked/0', '/data/skipped/0', '/data/count'],
};

/**
 * OUTPUT contract for `tasks.bulk-move`.
 *
 * Grounded in `TasksBulkMoveResult`: `{ moved, status?, pipelineStage?, count }`.
 */
const tasksBulkMoveOutputContract: OperationOutputContract = {
  operation: 'tasks.bulk-move',
  shapeNote:
    'Moved task IDs at /data/moved (all-or-nothing); applied status/stage at /data/status and /data/pipelineStage; count at /data/count.',
  dataSchema: {
    type: 'object',
    required: ['moved', 'count'],
    additionalProperties: true,
    properties: {
      moved: {
        type: 'array',
        description: 'Task IDs successfully moved (atomic — empty only when count is 0).',
        items: { type: 'string' },
      },
      status: { type: 'string', description: 'The status applied, when supplied.' },
      pipelineStage: { type: 'string', description: 'The pipeline stage applied, when supplied.' },
      count: { type: 'number', description: 'Number of tasks moved.' },
    },
  },
  fieldPointers: ['/data/moved/0', '/data/status', '/data/pipelineStage', '/data/count'],
};

/**
 * OUTPUT contract for `tasks.assignee`.
 *
 * Grounded in `TasksAssigneeResult`: `{ taskId, assignee, assigned }`. `assignee`
 * is null when cleared; `assigned` is the boolean verb result.
 */
const tasksAssigneeOutputContract: OperationOutputContract = {
  operation: 'tasks.assignee',
  shapeNote:
    'The new assignee is at /data/assignee (null when cleared); /data/assigned is true on set, false on clear.',
  dataSchema: {
    type: 'object',
    required: ['taskId', 'assignee', 'assigned'],
    additionalProperties: true,
    properties: {
      taskId: { type: 'string', description: 'The task ID whose assignee changed.' },
      assignee: {
        type: ['string', 'null'],
        description: 'The new assignee value (null when cleared).',
      },
      assigned: { type: 'boolean', description: 'True when an assignee was set; false on clear.' },
    },
  },
  fieldPointers: ['/data/taskId', '/data/assignee', '/data/assigned'],
};

/**
 * OUTPUT contract for `tasks.start` (T12502).
 *
 * Grounded in `TasksStartQueryResult`: `{ taskId, previousTask, claim }`.
 */
const tasksStartOutputContract: OperationOutputContract = {
  operation: 'tasks.start',
  shapeNote:
    'The claim lease this start holds is at /data/claim (null when the caller is not bound to a session). ' +
    'Another session holding the task fails with E_TASK_CLAIMED (exit 35); error.details.holder names it.',
  dataSchema: {
    type: 'object',
    required: ['taskId', 'previousTask'],
    additionalProperties: true,
    properties: {
      taskId: { type: 'string', description: 'The task now active.' },
      previousTask: { type: ['string', 'null'], description: 'The task active before, if any.' },
      claim: { ...TASK_CLAIM_SCHEMA, type: ['object', 'null'] },
    },
  },
  fieldPointers: [
    '/data/taskId',
    '/data/previousTask',
    '/data/claim',
    '/data/claim/sessionId',
    '/data/claim/leaseExpiresAt',
  ],
};

/**
 * OUTPUT contract for `tasks.claim` (T12502).
 *
 * Grounded in `TasksClaimResult`: `{ taskId, agentId, claim }`.
 */
const tasksClaimOutputContract: OperationOutputContract = {
  operation: 'tasks.claim',
  shapeNote:
    'The lease now held by your session is at /data/claim; renew it with --renew. ' +
    'Another holder fails with E_TASK_CLAIMED (exit 35): --take-over (expired lease, or ended or dead holder) or --force-claim (live holder, owner decision).',
  dataSchema: {
    type: 'object',
    required: ['taskId', 'agentId', 'claim'],
    additionalProperties: true,
    properties: {
      taskId: { type: 'string', description: 'The claimed task.' },
      agentId: { type: ['string', 'null'], description: 'Agent recorded with the lease.' },
      claim: TASK_CLAIM_SCHEMA,
    },
  },
  fieldPointers: ['/data/taskId', '/data/agentId', '/data/claim', '/data/claim/leaseExpiresAt'],
};

/**
 * OUTPUT contract for `tasks.unclaim` (T12502).
 *
 * Grounded in `TasksUnclaimResult`: `{ taskId, released }`.
 */
const tasksUnclaimOutputContract: OperationOutputContract = {
  operation: 'tasks.unclaim',
  shapeNote: '/data/released is true when a lease was cleared, false when the task was unclaimed.',
  dataSchema: {
    type: 'object',
    required: ['taskId', 'released'],
    additionalProperties: true,
    properties: {
      taskId: { type: 'string', description: 'The released task.' },
      released: { type: 'boolean', description: 'Whether a lease was cleared.' },
    },
  },
  fieldPointers: ['/data/taskId', '/data/released'],
};

// ---------------------------------------------------------------------------
// admin.config.* — config-as-domain (T11917 · M5/AC3 · ConfigManifest cascade)
// ---------------------------------------------------------------------------

/**
 * OUTPUT contract for `admin.config.get`.
 *
 * Grounded in `AdminConfigGetResult`: `{ key, scope, value, found }`. The
 * resolved value lives at `/data/value`; `found` disambiguates a present `null`
 * value from an absent key.
 */
const adminConfigGetOutputContract: OperationOutputContract = {
  operation: 'admin.config.get',
  shapeNote:
    'The resolved value is at /data/value (may be null). /data/found is false when the key is absent.',
  dataSchema: {
    type: 'object',
    required: ['key', 'scope', 'value', 'found'],
    additionalProperties: true,
    properties: {
      key: { type: 'string', description: 'The dot-notation key that was resolved.' },
      scope: {
        type: 'string',
        description: 'Cascade slice the value was resolved against.',
        enum: ['global', 'project', 'merged'],
      },
      value: { description: 'Resolved value, or null when the key is absent.' },
      found: { type: 'boolean', description: 'True IFF the key resolved to a defined value.' },
    },
  },
  fieldPointers: ['/data/key', '/data/scope', '/data/value', '/data/found'],
};

/**
 * OUTPUT contract for `admin.config.list`.
 *
 * Grounded in `AdminConfigListResult`: `{ scope, config, keys }`. The full
 * resolved config object is at `/data/config`; flattened keys are at
 * `/data/keys`.
 */
const adminConfigListOutputContract: OperationOutputContract = {
  operation: 'admin.config.list',
  shapeNote:
    'The full resolved config is at /data/config (an object); flattened dot-notation keys are at /data/keys (an array).',
  dataSchema: {
    type: 'object',
    required: ['scope', 'config', 'keys'],
    additionalProperties: true,
    properties: {
      scope: {
        type: 'string',
        description: 'Cascade slice the config was resolved against.',
        enum: ['global', 'project', 'merged'],
      },
      config: {
        type: 'object',
        description: 'Full resolved config object for the slice.',
        additionalProperties: true,
      },
      keys: {
        type: 'array',
        description: 'Flattened dot-notation keys present in the resolved config.',
        items: { type: 'string' },
      },
    },
  },
  fieldPointers: ['/data/scope', '/data/keys/0', '/data/keys'],
};

/**
 * OUTPUT contract for `admin.config.validate`.
 *
 * Grounded in `AdminConfigValidateResult`: `{ scope, ok, issues }`. `ok` is the
 * pass/fail verdict; `issues` carries human-readable rejection reasons.
 */
const adminConfigValidateOutputContract: OperationOutputContract = {
  operation: 'admin.config.validate',
  shapeNote:
    'The pass/fail verdict is at /data/ok; rejection reasons are at /data/issues (empty when ok=true).',
  dataSchema: {
    type: 'object',
    required: ['scope', 'ok', 'issues'],
    additionalProperties: true,
    properties: {
      scope: {
        type: 'string',
        description: 'Scope that was validated.',
        enum: ['global', 'project'],
      },
      ok: { type: 'boolean', description: 'True IFF every gate passed.' },
      issues: {
        type: 'array',
        description: 'Human-readable schema issues. Empty when ok=true.',
        items: { type: 'string' },
      },
    },
  },
  fieldPointers: ['/data/scope', '/data/ok', '/data/issues/0', '/data/issues'],
};

/**
 * OUTPUT contract for `admin.config.unset`.
 *
 * Grounded in `AdminConfigUnsetResult`: `{ key, scope, removed }`. `removed` is
 * `true` IFF the key existed and was deleted (idempotent: `false` when absent).
 */
const adminConfigUnsetOutputContract: OperationOutputContract = {
  operation: 'admin.config.unset',
  shapeNote:
    '/data/removed is true IFF a value was deleted; false when the key was already absent (idempotent).',
  dataSchema: {
    type: 'object',
    required: ['key', 'scope', 'removed'],
    additionalProperties: true,
    properties: {
      key: { type: 'string', description: 'The dot-notation key that was targeted.' },
      scope: {
        type: 'string',
        description: 'Scope the key was removed from.',
        enum: ['project', 'global'],
      },
      removed: { type: 'boolean', description: 'True IFF a value was actually deleted.' },
    },
  },
  fieldPointers: ['/data/key', '/data/scope', '/data/removed'],
};

/** A decision and its recording context in one store (T16154). */
const memoryDecisionGetOutputContract: OperationOutputContract = {
  operation: 'memory.decision.get',
  shapeNote:
    'Check confirmationState before using a decision. Follow supersededBy in the same scope when present. A swept decision may have no successor.',
  dataSchema: {
    type: 'object',
    required: [
      'id',
      'decision',
      'rationale',
      'decidedBy',
      'confirmationState',
      'linkedTask',
      'scope',
      'createdAt',
      'supersededBy',
      'recorder',
    ],
    properties: {
      id: { type: 'string' },
      decision: { type: 'string' },
      rationale: { type: 'string' },
      decidedBy: {
        type: 'string',
        enum: ['owner', 'council', 'agent'],
        description: 'Attribution recorded by the caller. Verify authority separately.',
      },
      confirmationState: { type: 'string', enum: ['proposed', 'accepted', 'superseded'] },
      linkedTask: { type: ['string', 'null'] },
      scope: { type: 'string', enum: ['project', 'global'] },
      createdAt: { type: 'string', format: 'date-time' },
      supersededBy: { type: ['string', 'null'] },
      recorder: {
        type: 'object',
        required: ['sessionId', 'agentId'],
        properties: {
          sessionId: { type: ['string', 'null'] },
          agentId: {
            type: ['string', 'null'],
            description: 'Caller-supplied agent ID. This does not prove identity.',
          },
        } satisfies Record<keyof MemoryDecisionRecorder, JsonSchema>,
      },
    } satisfies Record<keyof MemoryDecisionGetResult, JsonSchema>,
  },
  // CLI field errors show only the first five suggestions.
  fieldPointers: [
    '/data/confirmationState',
    '/data/supersededBy',
    '/data/scope',
    '/data/decision',
    '/data/recorder',
    '/data/id',
    '/data/rationale',
    '/data/decidedBy',
    '/data/linkedTask',
    '/data/createdAt',
    '/data/recorder/sessionId',
    '/data/recorder/agentId',
  ],
};

// ---------------------------------------------------------------------------
// goal.* — read a project's goals (T16332)
// ---------------------------------------------------------------------------

/**
 * OUTPUT contract for `goal.status`. The goal contracts live here, not in
 * `./goal.ts`: that file is types only, so it adds no module to CLI startup.
 */
const goalStatusOutputContract: OperationOutputContract = {
  operation: 'goal.status',
  shapeNote:
    'goals[] are the drafted goals and the tasks they serve; live is the live run, else the newest finished one, or null.',
  dataSchema: {
    type: 'object',
    required: ['runtime', 'live', 'goals'],
    additionalProperties: true,
    properties: {
      runtime: { type: 'string', enum: ['installed', 'not-installed'] },
      live: { type: ['object', 'null'], additionalProperties: true },
      goals: {
        type: 'array',
        items: {
          type: 'object',
          required: ['slug', 'title', 'tasks'],
          additionalProperties: true,
          properties: {
            slug: { type: 'string' },
            title: { type: ['string', 'null'] },
            tasks: { type: 'array', items: { type: 'string' } },
            problem: { type: 'string' },
          },
        },
      },
      continuationWarning: { type: 'string' },
    },
  },
  fieldPointers: ['/data/runtime', '/data/live', '/data/goals', '/data/goals/0/slug'],
};

/** Project view. Keep all session and evidence fields out of this schema. */
const goalListOutputContract: OperationOutputContract = {
  operation: 'goal.list',
  shapeNote:
    'Up to 25 live project goals in slug order, or one named goal. The starter and current holder can differ. Linked files are never followed.',
  dataSchema: {
    type: 'object',
    required: ['version', 'view', 'total', 'truncated', 'goals'],
    additionalProperties: false,
    properties: {
      version: { type: 'integer', enum: [1] },
      view: { type: 'string', enum: ['project'] },
      total: { type: 'integer', minimum: 0 },
      truncated: { type: 'boolean' },
      goals: {
        type: 'array',
        maxItems: 25,
        items: {
          type: 'object',
          required: [
            'slug',
            'title',
            'state',
            'progress',
            'harness',
            'startedBy',
            'holder',
            'driven',
            'lastTurnAt',
            'quietSince',
          ],
          additionalProperties: false,
          properties: {
            slug: { type: 'string' },
            title: { type: 'string' },
            state: { type: 'string' },
            harness: { type: ['string', 'null'] },
            startedBy: { type: ['string', 'null'] },
            holder: { type: ['string', 'null'] },
            driven: { type: 'string', enum: ['yes', 'held', 'no', 'unknown'] },
            lastTurnAt: { type: ['integer', 'null'], minimum: 0 },
            quietSince: { type: ['integer', 'null'], minimum: 0 },
            progress: {
              type: ['object', 'null'],
              additionalProperties: false,
              required: ['proven', 'total'],
              properties: {
                proven: { type: 'integer', minimum: 0 },
                total: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
      },
    },
  },
  fieldPointers: [
    '/data/version',
    '/data/view',
    '/data/total',
    '/data/truncated',
    '/data/goals',
    '/data/goals/0/slug',
  ],
};

/** OUTPUT contract for `goal.progress`. */
const goalProgressOutputContract: OperationOutputContract = {
  operation: 'goal.progress',
  shapeNote:
    'run is the live run, else the newest finished one, or null when there is none; next is the first essential criterion not met.',
  dataSchema: {
    type: 'object',
    required: ['runtime', 'run'],
    additionalProperties: false,
    properties: {
      runtime: { type: 'string', enum: ['installed', 'not-installed'] },
      run: {
        type: ['object', 'null'],
        required: ['goal', 'runId', 'status', 'tasks', 'proven', 'total', 'criteria', 'next'],
        additionalProperties: false,
        properties: {
          goal: { type: 'string' },
          runId: { type: ['string', 'null'] },
          title: { type: 'string' },
          status: { type: 'string' },
          reason: { type: ['string', 'null'] },
          harness: { type: ['string', 'null'] },
          tasks: { type: 'array', items: { type: 'string' } },
          turn: { type: 'number' },
          proven: { type: 'number' },
          total: { type: 'number' },
          criteria: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'statement', 'status', 'essential', 'invariant'],
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                statement: { type: 'string' },
                status: { type: 'string' },
                essential: { type: 'boolean' },
                invariant: { type: 'boolean' },
              },
            },
          },
          next: { type: ['string', 'null'] },
          budgetRatio: { type: 'number' },
          blocker: { type: ['string', 'null'] },
          updatedAt: { type: 'number' },
        },
      },
      continuationWarning: { type: 'string' },
    },
  },
  fieldPointers: [
    '/data/runtime',
    '/data/run',
    '/data/run/goal',
    '/data/run/runId',
    '/data/run/status',
    '/data/run/tasks',
    '/data/run/proven',
    '/data/run/total',
    '/data/run/next',
  ],
};

/** OUTPUT contract for `goal.draft.show`. */
const goalDraftShowOutputContract: OperationOutputContract = {
  operation: 'goal.draft.show',
  shapeNote: 'contract is the goal/v1 contract, or null when an error in issues[] refuses it.',
  dataSchema: {
    type: 'object',
    required: ['slug', 'tasks', 'lock', 'contract', 'issues'],
    additionalProperties: false,
    properties: {
      slug: { type: 'string' },
      tasks: { type: 'array', items: { type: 'string' } },
      lock: { type: 'string' },
      contract: { type: ['object', 'null'], additionalProperties: true },
      issues: {
        type: 'array',
        items: {
          type: 'object',
          required: ['level', 'path', 'message'],
          additionalProperties: false,
          properties: {
            level: { type: 'string', enum: ['error', 'warning'] },
            path: { type: 'string' },
            message: { type: 'string' },
          },
        },
      },
    },
  },
  fieldPointers: ['/data/slug', '/data/tasks', '/data/lock', '/data/contract', '/data/issues'],
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * SSoT registry of per-operation OUTPUT contracts, keyed by the canonical
 * `<domain>.<verb>` operation id. Extend this map as operations are migrated
 * to the schema-first OUTPUT surface (high-traffic first).
 *
 * @task T11692
 */
export const OUTPUT_CONTRACTS: OperationOutputContractRegistry = {
  // gate verification (T12192 · gh#1420 · gh#1423) — `cleo verify`, the op
  // every agent is told to run before every `cleo complete`, previously fell
  // through to the generic contract with an EMPTY pointer list.
  'check.gate.set': checkGateSetOutputContract,
  'check.gate.status': checkGateStatusOutputContract,
  'memory.decision.get': memoryDecisionGetOutputContract,
  'tasks.show': tasksShowOutputContract,
  'tasks.list': tasksListOutputContract,
  'tasks.find': tasksFindOutputContract,
  'tasks.add': tasksAddOutputContract,
  'tasks.add-batch': tasksAddBatchOutputContract,
  'tasks.update': tasksUpdateOutputContract,
  'tasks.complete': tasksCompleteOutputContract,
  // T11786 (epic T11556) — bulk Kanban mutate ops.
  'tasks.reorder-rank': tasksReorderRankOutputContract,
  'tasks.bulk-move': tasksBulkMoveOutputContract,
  'tasks.assignee': tasksAssigneeOutputContract,
  // T12502 — leased task claims.
  'tasks.start': tasksStartOutputContract,
  'tasks.claim': tasksClaimOutputContract,
  'tasks.unclaim': tasksUnclaimOutputContract,
  'admin.config.get': adminConfigGetOutputContract,
  'admin.config.list': adminConfigListOutputContract,
  'admin.config.validate': adminConfigValidateOutputContract,
  'admin.config.unset': adminConfigUnsetOutputContract,
  // service-vault CLI verbs (T11941 · epic T11765 · M2-W4)
  'service.connect': serviceConnectOutputContract,
  'service.list': serviceListOutputContract,
  'service.revoke': serviceRevokeOutputContract,
  'service.status': serviceStatusOutputContract,
  // 5-entity provider-experience ops (T11700 · epic T11666)
  'account.add': accountAddOutputContract,
  'account.list': accountListOutputContract,
  'account.remove': accountRemoveOutputContract,
  'provider.list': providerListOutputContract,
  'provider.show': providerShowOutputContract,
  'provider.connect': providerConnectOutputContract,
  'model.query': modelQueryOutputContract,
  'model.show': modelShowOutputContract,
  'profile.create': profileCreateOutputContract,
  'profile.list': profileListOutputContract,
  'profile.pin': profilePinOutputContract,
  'profile.use': profileUseOutputContract,
  // goal.* — read a project's goals (T16332)
  'goal.list': goalListOutputContract,
  'goal.status': goalStatusOutputContract,
  'goal.progress': goalProgressOutputContract,
  'goal.draft.show': goalDraftShowOutputContract,
};
