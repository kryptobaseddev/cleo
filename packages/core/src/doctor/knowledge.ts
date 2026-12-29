/**
 * Foreground knowledge assessment and transactional, sourced repair.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified
 * against AGENTS.md. No repair reasoning is delegated to a background model.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  KnowledgeCoverage,
  KnowledgeDoctorOptions,
  KnowledgeDoctorResult,
  KnowledgeEvidenceRef,
  KnowledgeRepairFinding,
  KnowledgeRepairProposal,
  KnowledgeRepairReceipt,
} from '@cleocode/contracts';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import type {
  KnowledgePreparedRepairProposal,
  KnowledgeRepairAction,
  KnowledgeRepairAttemptFailure,
  KnowledgeRepairAttemptOutcome,
  KnowledgeRepairCancellation,
  KnowledgeRepairExecutedResource,
  KnowledgeRepairExecution,
  KnowledgeRepairInspection,
  KnowledgeRepairInventory,
  KnowledgeRepairInventoryQuery,
  KnowledgeRepairPreparation,
  KnowledgeRepairRecoveredState,
  KnowledgeRepairResource,
  KnowledgeWithheldRepair,
} from '@cleocode/contracts/knowledge-health';
import { z } from 'zod';
import { loadProjectInfo } from '../config/registry.js';
import { scanBrainGraphOrphans } from '../memory/brain-doctor.js';
import { pruneObservationStubs, restoreObservationStubs } from '../memory/brain-stub-prune.js';
import { linkDecisionToCodeEvidence } from '../memory/decision-cross-link.js';
import type * as SupersedeRepair from '../memory/supersede-repair.js';
import { generateProjectHash } from '../nexus/hash.js';
import { assessKnowledgeCoverage, readKnowledgeIndexAssessment } from '../nexus/knowledge.js';
import { NEXUS_IDENTITY_REMEDY_COMMAND } from '../nexus/stored-roots.js';
import { getTaskKnowledgeEvidence } from '../nexus/task-evidence.js';
import { worktreeScope } from '../paths.js';
import {
  type BackgroundJob,
  BackgroundJobError,
  DurableJobStore,
} from '../store/background-jobs.js';
import {
  bindOperationWriteFence,
  createOperationExecutionContext,
  OperationExecutionError,
} from '../store/background-ops.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import {
  type DecisionSupersedeLinkRepair,
  readObservationSupersedeImages,
  repairDecisionSupersedeLinksNative,
  restoreDecisionSupersedeSnapshotsNative,
  restoreObservationSupersedesNative,
  supersedeObservationsNative,
} from '../store/memory-accessor.js';
import { getBrainDb, getBrainNativeDb } from '../store/memory-sqlite.js';
import { getNexusDb } from '../store/nexus-sqlite.js';
import { getDb, getNativeDb } from '../store/sqlite.js';

/** Look-alike decision pairs listed one by one; the full count is always reported. */
const MAX_LISTED_SIMILARITY_PAIRS = 100;

/** Supersede-repair scanners and planners, loaded only when an assessment or repair runs. */
type SupersedeRepairModule = typeof SupersedeRepair;

/** Load the supersede-repair module outside any transaction; its users are synchronous. */
function loadSupersedeRepair(): Promise<SupersedeRepairModule> {
  return import('../memory/supersede-repair.js');
}

/** Observation links of one store that need a repair. */
interface ObservationLinkScan {
  links: ReturnType<SupersedeRepairModule['scanBrokenObservationLinks']>;
  undated: ReturnType<SupersedeRepairModule['scanUndatedObservationLinks']>;
}

/** Those of the global store, or why they could not be read. */
interface MainBrainLinkScan extends ObservationLinkScan {
  unread?: string;
}

/** Scan one store for broken links (T14732) and for replaced rows without an end date (T16458). */
const scanObservationLinks = (
  repair: SupersedeRepairModule,
  db: DatabaseSync,
): ObservationLinkScan => ({
  links: repair.scanBrokenObservationLinks(db),
  undated: repair.scanUndatedObservationLinks(db),
});

/** Scan the global store through a read-only snapshot; it is never created, migrated or written. */
async function readMainBrainLinks(repair: SupersedeRepairModule): Promise<MainBrainLinkScan> {
  const path = resolveDualScopeDbPath('global');
  if (!existsSync(path)) return { links: [], undated: [] };
  try {
    const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
    const snapshot = openCleoDbSnapshot(path, { readOnly: true, applyPragmas: false });
    try {
      return scanObservationLinks(repair, snapshot.db);
    } finally {
      snapshot.close();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { links: [], undated: [], unread: `Global observations were not checked: ${reason}` };
  }
}

const evidenceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  source: z.enum(['task', 'verification', 'commit', 'attachment', 'memory', 'index', 'file']),
  revision: z.string().nullable(),
  precision: z.enum(['project', 'record', 'file', 'symbol']),
  contentHash: z.string().optional(),
  excerpt: z.string().optional(),
});
const actionSchema = z.object({
  operation: z.enum([
    'knowledge.quarantine-stubs',
    'knowledge.supersede-decision',
    'knowledge.repair-supersede-links',
    'knowledge.merge-empty-session-summaries',
    'knowledge.rollback',
  ]),
  arguments: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]),
  ),
  prerequisites: z.array(z.string()),
});
const proposalSchema = z.object({
  id: z.string().min(1).max(200),
  findingId: z.string(),
  projectId: z.string(),
  expectedRevision: z.string().nullable(),
  expectedStateHash: z.string(),
  action: actionSchema,
  evidence: z.tuple([evidenceSchema]).rest(evidenceSchema),
});
const decisionSchema = z.object({
  id: z.string(),
  decision: z.string(),
  rationale: z.string(),
  invalid_at: z.string().nullable(),
  superseded_by: z.string().nullable(),
  supersedes: z.string().nullable(),
  confirmation_state: z.string(),
});
const observationSchema = z.object({
  id: z.string(),
  title: z.string(),
  narrative: z.string().nullable(),
  invalid_at: z.string().nullable(),
  verified: z.number().nullable(),
});
const executionIdentitySchema = z
  .object({
    projectId: z.string().min(1),
    projectRoot: z.string().min(1),
    actor: z.string().min(1),
    operation: z.literal('doctor.knowledge'),
    idempotencyKey: z.string().min(1),
  })
  .strict();
const resourceSchema = z
  .object({
    kind: z.enum(['decision', 'observation', 'file']),
    id: z.string().min(1),
    role: z.enum(['affected', 'source']),
    beforeHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const rollbackReferenceSchema = z.object({
  receiptId: z.string().min(1),
  receiptHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const rowImagesSchema = z.object({ beforeJson: z.string(), afterJson: z.string() }).strict();
const rowImageSchema = z.record(z.string(), z.json());
const quarantineFootprintSchema = z
  .object({
    version: z.literal(1),
    operation: z.literal('knowledge.quarantine-stubs'),
    writeFields: z.tuple([z.literal('invalid_at')]),
    usageFields: z.tuple([z.literal('citation_count'), z.literal('updated_at')]),
    protectedBeforeHash: z.string().regex(/^[a-f0-9]{64}$/),
    protectedAfterHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const repairExecutionSchema = z.object({
  rollback: rollbackReferenceSchema.optional(),
  identity: executionIdentitySchema,
  jobId: z.string(),
  ownerId: z.string(),
  fencingEpoch: z.number().int().positive(),
  proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
  generation: z.string().nullable(),
  resources: z.array(
    resourceSchema.extend({
      afterHash: z.string().regex(/^[a-f0-9]{64}$/),
      rowImages: rowImagesSchema.optional(),
      quarantineFootprint: quarantineFootprintSchema.optional(),
    }),
  ),
  eventIds: z.array(z.string()),
});
const receiptSchema = z.object({
  execution: repairExecutionSchema.optional(),
  action: actionSchema.optional(),
  id: z.string(),
  proposalId: z.string(),
  findingId: z.string(),
  projectId: z.string(),
  state: z.enum(['pending', 'running', 'repaired', 'unresolved', 'failed']),
  attempt: z.number(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  recovery: z.object({ snapshotId: z.string(), restoreAction: actionSchema }),
  verificationEvidence: z.array(evidenceSchema),
  reasons: z.array(z.string()),
});
const storedRepairSchema = z.object({
  receipt: receiptSchema,
  postHash: z.string(),
  proposalHash: z.string(),
  rolledBack: z.boolean(),
  // Kept out of readState: a new hashed field would strand every earlier receipt.
  decisions: z.array(decisionSchema.extend({ outcome: z.string().nullable().optional() })),
  quarantine: z
    .object({
      applied: z.boolean(),
      before: z.number(),
      after: z.number(),
      matched: z.number(),
      byRule: z.record(z.string(), z.number()),
      sample: z.array(
        z.object({ id: z.string(), title: z.string(), narrative: z.string(), rule: z.string() }),
      ),
      quarantinedAt: z.string().optional(),
      quarantinedIds: z.array(z.string()).optional(),
    })
    .nullable(),
  mergedObservations: z
    .object({
      supersededAt: z.string(),
      links: z.array(z.object({ id: z.string(), survivorId: z.string() })),
      before: z.array(
        z.object({
          id: z.string(),
          supersededBy: z.string().nullable(),
          invalidAt: z.string().nullable(),
          citationCount: z.number(),
          updatedAt: z.string().nullable(),
        }),
      ),
    })
    .nullable()
    .optional(),
});

const preparedProposalSchema = proposalSchema
  .extend({
    version: z.literal(1),
    rollback: rollbackReferenceSchema.optional(),
    identity: executionIdentitySchema,
    databasePath: z.string().min(1),
    sourceRoot: z.string().min(1),
    expectedGeneration: z.string().nullable(),
    assessmentHash: z.string().regex(/^[a-f0-9]{64}$/),
    resources: z.array(resourceSchema),
  })
  .strict();

/**
 * Validation error preserving a stable repair failure code for CLI envelopes.
 * @remarks Stale proposals and failed source validation never apply a mutation.
 * @example
 * ```ts
 * if (error instanceof KnowledgeRepairError) return error.code;
 * ```
 */
export class KnowledgeRepairError extends Error {
  /** Stable machine-readable repair failure code. */
  readonly code: string;
  /** Observed owned-attempt outcome and truthful persistence status. @defaultValue undefined */
  readonly attemptFailure?: KnowledgeRepairAttemptFailure;
  /** Current recovery state, separate from an unmodified historical receipt. @defaultValue undefined */
  readonly recoveryState?: KnowledgeRepairRecoveredState;
  /**
   * Construct an actionable validation or concurrency error.
   * @param code - Stable repair validation failure code.
   * @param message - Observable reason the repair was rejected.
   * @param attemptFailure - Optional observed attempt with committed or pending finalization.
   * @param recoveryState - Optional current rollback disclosure retaining authentic historical receipts.
   */
  constructor(
    code: string,
    message: string,
    attemptFailure?: KnowledgeRepairAttemptFailure,
    recoveryState?: KnowledgeRepairRecoveredState,
  ) {
    super(message);
    this.name = 'KnowledgeRepairError';
    this.code = code;
    this.attemptFailure = attemptFailure;
    this.recoveryState = recoveryState;
  }
}

/**
 * Parse caller-supplied repair JSON against the supported operation contract.
 * @param text - JSON proposal supplied by the foreground calling agent.
 * @returns Validated proposal with an explicit supported operation.
 * @remarks Parsing does not apply repairs; source and state validation occur transactionally.
 * @example
 * ```ts
 * const proposal = parseKnowledgeRepairProposal(await readFile(path, 'utf8'));
 * ```
 */
export function parseKnowledgeRepairProposal(text: string): KnowledgeRepairProposal {
  return proposalSchema.parse(JSON.parse(text));
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function readState(db: DatabaseSync) {
  return {
    decisions: z
      .array(decisionSchema)
      .parse(
        db
          .prepare(
            'SELECT id, decision, rationale, invalid_at, superseded_by, supersedes, confirmation_state FROM main.brain_decisions ORDER BY id',
          )
          .all(),
      ),
    observations: z
      .array(observationSchema)
      .parse(
        db
          .prepare(
            'SELECT id, title, narrative, invalid_at, verified FROM main.brain_observations ORDER BY id',
          )
          .all(),
      ),
  };
}

function stateHash(db: DatabaseSync): string {
  return hash(JSON.stringify(readState(db)));
}

/** What the retained repair receipts settle for a fresh assessment. */
interface RepairHistory {
  /** Decision pairs, as `previousId->successorId`, a sourced review in force replaced. */
  replaced: Set<string>;
  /** Decision pairs a sourced review in force unlinked. */
  released: Set<string>;
  /** Automatic repairs a caller rolled back, keyed `operation:recordId`. */
  rolledBack: Map<string, KnowledgeRepairReceipt>;
}

/** Read every retained repair receipt once; an unreadable one settles nothing. */
function readRepairHistory(db: DatabaseSync): RepairHistory {
  const history: RepairHistory = {
    replaced: new Set(),
    released: new Set(),
    rolledBack: new Map(),
  };
  const rows = db
    .prepare(
      `SELECT value, EXISTS (SELECT 1 FROM main._nexus_meta b
           WHERE b.key = 'knowledge_rollback:' || substr(r.key, length('knowledge_repair:') + 1)) AS undone
         FROM main._nexus_meta r WHERE key LIKE 'knowledge_repair:%' ORDER BY rowid`,
    )
    .all();
  for (const row of rows) {
    if (typeof row.value !== 'string') continue;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(row.value);
    } catch {
      continue;
    }
    const repair = storedRepairSchema.safeParse(parsedJson).data;
    const action = repair?.receipt.action;
    if (!repair || !action) continue;
    const { previousId, successorId } = action.arguments;
    const sourced = typeof previousId === 'string' && typeof successorId === 'string';
    if (repair.rolledBack || row.undone) {
      if (sourced) continue;
      const recordIds =
        repair.quarantine?.quarantinedIds ??
        repair.mergedObservations?.links.map((link) => link.id) ??
        repair.decisions.map((decision) => decision.id);
      for (const id of recordIds)
        history.rolledBack.set(`${action.operation}:${id}`, repair.receipt);
      continue;
    }
    if (repair.receipt.state !== 'repaired' || !sourced) continue;
    const pair = `${previousId}->${successorId}`;
    if (action.operation === 'knowledge.supersede-decision') history.replaced.add(pair);
    if (action.operation === 'knowledge.repair-supersede-links') history.released.add(pair);
  }
  return history;
}

/**
 * Plan a `knowledge.repair-supersede-links` proposal. `decisionIds` names rows
 * with a structural defect, which need no source. `previousId` and
 * `successorId` name one intact link, removed only on a caller-reviewed source.
 */
function planSupersedeLinkRepairs(
  db: DatabaseSync,
  proposal: KnowledgeRepairProposal,
  projectRoot: string,
  repairModule: SupersedeRepairModule,
): DecisionSupersedeLinkRepair[] {
  const { decisionIds, previousId, successorId } = proposal.action.arguments;
  const { decisions } = readState(db);
  if (previousId === undefined && successorId === undefined) {
    const plan = repairModule.planBrokenDecisionLinkRepairs(
      decisions,
      Array.isArray(decisionIds) ? decisionIds : [],
    );
    // @sync-invariant none:input-shape requested decisionIds must match live broken links before any write
    if (!plan.ok) throw new KnowledgeRepairError('E_REPAIR_SOURCE', plan.reason);
    return plan.repairs;
  }
  const previous = decisions.find((row) => row.id === previousId);
  const successor = decisions.find((row) => row.id === successorId);
  const repairs =
    previous && successor && previous !== successor && decisionIds === undefined
      ? repairModule.planDecisionLinkRemoval(previous, successor)
      : [];
  if (!previous || !successor || repairs.length === 0)
    // @sync-invariant none:input-shape a link removal must name one link the store records
    throw new KnowledgeRepairError(
      'E_REPAIR_INPUT',
      'Removing an intact link requires the previousId and successorId of one recorded link.',
    );
  validateAuthoritySources(db, proposal, previous, successor, projectRoot);
  return repairs;
}

/** Read the complete authentic original snapshot; legacy receipts require their conservative recovery path. */
function rollbackSnapshot(db: DatabaseSync, proposal: KnowledgeRepairProposal, root: string) {
  const id = proposal.action.arguments.receiptId;
  if (typeof id !== 'string' || id === proposal.id)
    throw new KnowledgeRepairError(
      'E_REPAIR_INPUT',
      'Rollback requires a distinct original receiptId.',
    );
  const bytes = db
    .prepare('SELECT value FROM main._nexus_meta WHERE key=?')
    .get(`knowledge_repair:${id}`)?.value;
  if (typeof bytes !== 'string')
    throw new KnowledgeRepairError(
      'E_REPAIR_NOT_FOUND',
      'Original rollback snapshot is unavailable.',
    );
  const stored = storedRepairSchema.parse(JSON.parse(bytes));
  const execution = stored.receipt.execution;
  if (
    !execution ||
    stored.receipt.state !== 'repaired' ||
    stored.receipt.id !== id ||
    stored.receipt.action?.operation === 'knowledge.rollback' ||
    stored.receipt.projectId !== proposal.projectId ||
    execution.identity.projectId !== proposal.projectId ||
    execution.identity.projectRoot !== root ||
    stored.rolledBack ||
    db.prepare('SELECT 1 FROM main._nexus_meta WHERE key=?').get(`knowledge_rollback:${id}`)
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_RECOVERY',
      'Receipt lacks current scoped recovery authority; inspect its retained history.',
    );
  const affected = execution.resources.filter((resource) => resource.role === 'affected');
  const expectedIds =
    stored.quarantine?.quarantinedIds ??
    (stored.mergedObservations
      ? [...new Set(stored.mergedObservations.links.flatMap((link) => [link.id, link.survivorId]))]
      : stored.decisions.map((row) => row.id));
  if (
    !affected.length ||
    affected.some((resource) => resource.kind === 'file') ||
    affected.length !== expectedIds.length ||
    affected.some((resource) => !expectedIds.includes(resource.id)) ||
    new Set(affected.map((resource) => `${resource.kind}:${resource.id}`)).size !== affected.length
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_RECOVERY',
      'Retained snapshot does not cover every affected resource.',
    );
  if (affected.some((resource) => resource.quarantineFootprint)) {
    const job = db
      .prepare(
        'SELECT status,result,proposal_hash,idempotency_key FROM main.background_jobs WHERE id=? AND project_id=?',
      )
      .get(execution.jobId, proposal.projectId);
    if (
      job?.status !== 'complete' ||
      typeof job.result !== 'string' ||
      job.proposal_hash !== execution.proposalHash ||
      job.idempotency_key !== id ||
      JSON.stringify(receiptSchema.parse(JSON.parse(job.result))) !== JSON.stringify(stored.receipt)
    )
      throw new KnowledgeRepairError(
        'E_REPAIR_STALE',
        'Versioned recovery receipt differs from its committed job evidence.',
      );
  }
  return { stored, affected, reference: { receiptId: id, receiptHash: hash(bytes) } };
}

/** Capture exact row identities and complete images without broadening the existing action. */
function repairResources(
  db: DatabaseSync,
  proposal: KnowledgeRepairProposal,
  projectRoot: string,
  repairModule: SupersedeRepairModule,
): KnowledgeRepairResource[] {
  const resources: KnowledgeRepairResource[] = [];
  const capture = (kind: 'decision' | 'observation', id: string, role: 'affected' | 'source') => {
    if (resources.some((resource) => resource.kind === kind && resource.id === id)) return;
    const row =
      kind === 'decision'
        ? db.prepare('SELECT * FROM main.brain_decisions WHERE id = ?').get(id)
        : db.prepare('SELECT * FROM main.brain_observations WHERE id = ?').get(id);
    if (!row) throw new KnowledgeRepairError('E_REPAIR_SOURCE', `Missing ${kind} resource ${id}`);
    resources.push({ kind, id, role, beforeHash: hash(JSON.stringify(row)) });
  };
  const captureSources = () => {
    const { decisions } = readState(db);
    for (const source of proposal.evidence) {
      if (source.source === 'file') {
        resources.push({
          kind: 'file',
          id: source.id,
          role: 'source',
          beforeHash: hash(readFileSync(resolve(projectRoot, source.id), 'utf8')),
        });
      } else if (source.source === 'memory') {
        const kind = decisions.some((row) => row.id === source.id) ? 'decision' : 'observation';
        capture(kind, source.id, 'source');
      }
    }
  };
  if (proposal.action.operation === 'knowledge.rollback') {
    const original = rollbackSnapshot(db, proposal, projectRoot);
    for (const resource of original.affected) {
      const current = resourceImage(db, resource, projectRoot);
      if (resource.quarantineFootprint)
        recoverableQuarantineImage(resource, current, original.stored.receipt.action?.operation);
      else if (hash(current) !== resource.afterHash)
        throw new KnowledgeRepairError(
          'E_REPAIR_STALE',
          `Affected resource ${resource.id} changed after repair; legacy receipts require the complete retained image.`,
        );
      resources.push({
        kind: resource.kind,
        id: resource.id,
        role: 'affected',
        beforeHash: hash(current),
      });
    }
  } else if (proposal.action.operation === 'knowledge.quarantine-stubs') {
    for (const id of pruneObservationStubs(db, false).candidateIds ?? [])
      capture('observation', id, 'affected');
  } else if (proposal.action.operation === 'knowledge.repair-supersede-links') {
    for (const repair of planSupersedeLinkRepairs(db, proposal, projectRoot, repairModule))
      capture('decision', repair.decisionId, 'affected');
    if (proposal.action.arguments.previousId !== undefined) captureSources();
  } else if (proposal.action.operation === 'knowledge.merge-empty-session-summaries') {
    const decoded = repairModule.decodeObservationMergeLinks(proposal.action.arguments.links);
    if (!decoded.ok)
      // @sync-invariant none:input-shape session-summary merge requires valid "<id>-><survivorId>" links
      throw new KnowledgeRepairError('E_REPAIR_INPUT', decoded.reason);
    const valid = repairModule.validateEmptySessionSummaryMergeLinks(db, decoded.links);
    if (!valid.ok)
      // @sync-invariant none:input-shape session-summary merge targets must be current empty duplicate summaries
      throw new KnowledgeRepairError('E_REPAIR_SOURCE', valid.reason);
    for (const link of decoded.links) {
      capture('observation', link.id, 'affected');
      capture('observation', link.survivorId, 'affected');
    }
  } else if (proposal.action.operation === 'knowledge.supersede-decision') {
    const previousId = proposal.action.arguments.previousId;
    const successorId = proposal.action.arguments.successorId;
    if (
      typeof previousId !== 'string' ||
      typeof successorId !== 'string' ||
      previousId === successorId
    )
      throw new KnowledgeRepairError(
        'E_REPAIR_INPUT',
        'Distinct previousId and successorId are required.',
      );
    const state = readState(db);
    const previous = state.decisions.find((row) => row.id === previousId);
    const successor = state.decisions.find((row) => row.id === successorId);
    if (!previous || !successor)
      throw new KnowledgeRepairError('E_REPAIR_SOURCE', 'Missing authority record.');
    validateAuthoritySources(db, proposal, previous, successor, projectRoot);
    capture('decision', previousId, 'affected');
    capture('decision', successorId, 'affected');
    captureSources();
  } else throw new KnowledgeRepairError('E_REPAIR_INPUT', 'Unsupported repair resource action.');
  return resources.sort(
    (left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id),
  );
}

/**
 * Prepare a sourced existing knowledge repair without starting an executor.
 * @param context - Captured project, actor, retry identity, cancellation and shared deadline.
 * @param input - Existing supported proposal whose revision and state must still match.
 * @returns Authentic immutable pending work or the identical existing submission.
 * @throws KnowledgeRepairError when scope, source evidence or preconditions are invalid.
 * @remarks The existing job store commits proposal bytes and their digest atomically.
 * Cancellation is cooperative at guarded boundaries; admitted synchronous SQLite work
 * cannot be preempted by a timer. Preparation never changes authority or quarantine.
 * @example
 * ```ts
 * const pending = await prepareKnowledgeRepair(context, report.proposals[0]);
 * ```
 */
export async function prepareKnowledgeRepair(
  context: OperationExecutionContext,
  input: KnowledgeRepairProposal,
): Promise<KnowledgeRepairPreparation> {
  context.assertActive();
  const proposal = proposalSchema.parse(input);
  if (
    context.identity.operation !== 'doctor.knowledge' ||
    proposal.projectId !== context.identity.projectId ||
    proposal.id !== context.identity.idempotencyKey
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_SCOPE',
      'Repair proposal and captured operation identity must match.',
    );
  return worktreeScope.run(
    {
      worktreeRoot: context.identity.projectRoot,
      projectHash: generateProjectHash(context.identity.projectRoot),
      execution: context,
    },
    async () => {
      const root = context.identity.projectRoot;
      const info = await loadProjectInfo(root);
      context.assertActive();
      if (!info || info.projectId !== context.identity.projectId)
        throw new KnowledgeRepairError(
          'E_REPAIR_SCOPE',
          'Canonical project metadata differs from the captured repair scope.',
        );
      const taskDb = await getDb(root);
      context.assertActive();
      const store = new DurableJobStore(taskDb, {
        projectId: context.identity.projectId,
        actor: context.identity.actor,
      });
      // Existing exact submissions remain inspectable even after a later repair changes source state.
      const prior = store.findSubmission(context.identity.operation, {
        projectId: context.identity.projectId,
        idempotencyKey: context.identity.idempotencyKey,
        proposalJson: JSON.stringify(proposal),
      });
      if (prior) {
        if (
          !prior.proposalJson ||
          !prior.proposalHash ||
          hash(prior.proposalJson) !== prior.proposalHash
        )
          throw new KnowledgeRepairError(
            'E_REPAIR_SOURCE',
            'Existing job lacks authentic prepared input.',
          );
        const prepared = preparedProposalSchema.parse(JSON.parse(prior.proposalJson));
        if (
          JSON.stringify(proposalSchema.parse(prepared)) !== JSON.stringify(proposal) ||
          JSON.stringify(prepared.identity) !==
            JSON.stringify(preparedProposalSchema.shape.identity.parse(context.identity))
        )
          throw new KnowledgeRepairError(
            'E_REPAIR_ID_REUSED',
            'Retry identity already belongs to different immutable inputs.',
          );
        return {
          jobId: prior.id,
          jobStatus: prior.status,
          proposalHash: prior.proposalHash,
          proposal: prepared,
          deadlineAt: context.deadlineAt,
          deadlineExceeded: Date.now() >= context.deadlineAt,
        };
      }
      const coverage = await assessKnowledgeCoverage(
        root,
        context.identity.projectId,
        Math.max(0, context.deadlineAt - Date.now()),
      );
      context.assertActive();
      if (coverage.maintenanceState === 'pending' || coverage.status === 'failed')
        throw new KnowledgeRepairError('E_REPAIR_ASSESSMENT', coverage.reasons.join('; '));
      await getBrainDb(root);
      const assessment = await readKnowledgeIndexAssessment(root);
      const repairModule = await loadSupersedeRepair();
      context.assertActive();
      const db = getBrainNativeDb(root);
      if (!db)
        throw new KnowledgeRepairError('E_REPAIR_STORE', 'Project knowledge store is unavailable.');
      if (
        proposal.action.operation !== 'knowledge.rollback' &&
        (proposal.expectedRevision !== coverage.assessedRevision ||
          proposal.expectedStateHash !== stateHash(db))
      )
        throw new KnowledgeRepairError(
          'E_REPAIR_STALE',
          'Repair preconditions changed; reassess before preparation.',
        );
      const resources = repairResources(db, proposal, root, repairModule);
      const prepared: KnowledgePreparedRepairProposal = preparedProposalSchema.parse({
        ...proposal,
        version: 1,
        identity: context.identity,
        databasePath: resolveDualScopeDbPath('project', root),
        sourceRoot: assessment?.sourceRoot ?? root,
        expectedGeneration: assessment?.generation ?? null,
        assessmentHash: hash(JSON.stringify(assessment)),
        resources,
        rollback:
          proposal.action.operation === 'knowledge.rollback'
            ? rollbackSnapshot(db, proposal, root).reference
            : undefined,
      });
      const proposalJson = JSON.stringify(prepared);
      context.consume({ bytes: Buffer.byteLength(proposalJson, 'utf8'), items: resources.length });
      context.assertActive();
      const job = store.defer(
        randomUUID(),
        context.identity.operation,
        Date.now(),
        {
          projectId: context.identity.projectId,
          idempotencyKey: context.identity.idempotencyKey,
          proposalJson,
        },
        context,
      );
      return {
        jobId: job.id,
        jobStatus: job.status,
        proposalHash: hash(proposalJson),
        proposal: prepared,
        deadlineAt: context.deadlineAt,
        deadlineExceeded: Date.now() >= context.deadlineAt,
      };
    },
  );
}

/** Read a complete resource image using only fixed supported tables and captured paths. */
function resourceImage(db: DatabaseSync, resource: KnowledgeRepairResource, root: string): string {
  if (resource.kind === 'file') return readFileSync(resolve(root, resource.id), 'utf8');
  const row =
    resource.kind === 'decision'
      ? db.prepare('SELECT * FROM main.brain_decisions WHERE id=?').get(resource.id)
      : db.prepare('SELECT * FROM main.brain_observations WHERE id=?').get(resource.id);
  if (!row)
    throw new KnowledgeRepairError('E_REPAIR_STALE', `Resource ${resource.id} disappeared.`);
  return JSON.stringify(row);
}

/** Hash the exact persisted row or original source bytes. */
function resourceHash(db: DatabaseSync, resource: KnowledgeRepairResource, root: string): string {
  return hash(resourceImage(db, resource, root));
}

/** Hash complete parsed fields except a fixed operation-specific exclusion. */
function rowHashExcept(bytes: string, excluded: readonly string[]): string {
  const row = rowImageSchema.parse(JSON.parse(bytes));
  return hash(
    JSON.stringify(
      Object.fromEntries(Object.entries(row).filter(([key]) => !excluded.includes(key))),
    ),
  );
}

/** Parse only canonical UTC SQLite/ISO timestamps without normalizing invalid dates. */
function usageTimestamp(value: ReturnType<typeof rowImageSchema.parse>[string]): number {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z?$/.test(value)
  )
    return Number.NaN;
  const normalized = value.replace(' ', 'T').replace(/Z$/, '') + 'Z';
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) &&
    new Date(parsed).toISOString().slice(0, 19) === normalized.slice(0, 19)
    ? parsed
    : Number.NaN;
}

/** Validate full retained evidence before allowing the declared paired read-usage delta. */
function recoverableQuarantineImage(
  resource: KnowledgeRepairExecutedResource,
  currentJson: string,
  operation: string | undefined,
): string {
  const footprint = resource.quarantineFootprint;
  const images = resource.rowImages;
  if (
    !footprint ||
    !images ||
    operation !== 'knowledge.quarantine-stubs' ||
    resource.kind !== 'observation' ||
    resource.role !== 'affected'
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_RECOVERY',
      'Quarantine footprint lacks complete operation-bound row evidence.',
    );
  quarantineFootprintSchema.parse(footprint);
  const before = rowImageSchema.parse(JSON.parse(images.beforeJson));
  const after = rowImageSchema.parse(JSON.parse(images.afterJson));
  const current = rowImageSchema.parse(JSON.parse(currentJson));
  if (
    hash(images.beforeJson) !== resource.beforeHash ||
    hash(images.afterJson) !== resource.afterHash ||
    before.id !== resource.id ||
    after.id !== resource.id ||
    current.id !== resource.id ||
    before.invalid_at !== null ||
    typeof after.invalid_at !== 'string' ||
    rowHashExcept(images.beforeJson, ['invalid_at']) !==
      rowHashExcept(images.afterJson, ['invalid_at']) ||
    rowHashExcept(images.beforeJson, footprint.usageFields) !== footprint.protectedBeforeHash ||
    rowHashExcept(images.afterJson, footprint.usageFields) !== footprint.protectedAfterHash
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_RECOVERY',
      'Retained quarantine images or declared write footprint disagree with complete hashes.',
    );
  if (rowHashExcept(currentJson, footprint.usageFields) !== footprint.protectedAfterHash)
    throw new KnowledgeRepairError(
      'E_REPAIR_STALE',
      `Protected quarantine resource ${resource.id} changed after repair.`,
    );
  if (hash(currentJson) !== resource.afterHash) {
    const earlier = after.citation_count;
    const now = current.citation_count;
    const earlierTime = usageTimestamp(
      after.updated_at === null && earlier === 0 ? after.created_at : after.updated_at,
    );
    const currentTime = usageTimestamp(current.updated_at);
    if (
      typeof earlier !== 'number' ||
      !Number.isSafeInteger(earlier) ||
      earlier < 0 ||
      typeof now !== 'number' ||
      !Number.isSafeInteger(now) ||
      now <= earlier ||
      !Number.isFinite(earlierTime) ||
      !Number.isFinite(currentTime) ||
      currentTime < earlierTime ||
      currentTime > Date.now()
    )
      throw new KnowledgeRepairError(
        'E_REPAIR_STALE',
        `Resource ${resource.id} has an invalid or nonmonotonic paired retrieval update.`,
      );
  }
  return JSON.stringify({ ...current, invalid_at: before.invalid_at });
}

/** Append immutable ledger bytes and verify their persisted image inside the caller-owned transaction. */
function appendVerifiedMetadata(db: DatabaseSync, key: string, bytes: string): void {
  db.prepare('INSERT INTO main._nexus_meta(key,value) VALUES (?,?)').run(key, bytes);
  if (db.prepare('SELECT value FROM main._nexus_meta WHERE key=?').get(key)?.value !== bytes)
    throw new KnowledgeRepairError(
      'E_REPAIR_VERIFY',
      'Append-only ledger readback differs from observed bytes.',
    );
}

/**
 * Construct a repair invocation using a root and deadline captured before caller asynchronous work.
 * @param projectRoot - Explicit project identity root captured by the foreground caller.
 * @param actor - Explicit stable caller attribution; never copied from stored proposal ownership.
 * @param proposalId - Immutable proposal/retry key supplied by the caller.
 * @param deadlineAt - Original absolute invocation deadline including earlier file reads.
 * @returns Validated execution context that the caller must close in a finally block.
 * @throws KnowledgeRepairError when actor, identity or deadline input is invalid.
 * @remarks Metadata reads do not renew the deadline. This attribution is not an owner signature.
 * @example
 * ```ts
 * const context = await createKnowledgeRepairInvocation(root, actor, proposalId, deadlineAt);
 * ```
 */
export async function createKnowledgeRepairInvocation(
  projectRoot: string,
  actor: string,
  proposalId: string,
  deadlineAt: number,
): Promise<OperationExecutionContext> {
  const root = resolve(projectRoot);
  if (!actor.trim() || !proposalId.trim() || !Number.isSafeInteger(deadlineAt))
    throw new KnowledgeRepairError(
      'E_REPAIR_INPUT',
      'Explicit actor, proposal identity and original deadline are required.',
    );
  const info = await worktreeScope.run(
    { worktreeRoot: root, projectHash: generateProjectHash(root) },
    () => loadProjectInfo(root),
  );
  if (typeof info?.projectId !== 'string' || !info.projectId)
    throw new KnowledgeRepairError(
      'E_REPAIR_SCOPE',
      'Canonical project identity is required for repair execution.',
    );
  const context = createOperationExecutionContext(
    {
      projectId: info.projectId,
      projectRoot: root,
      actor,
      operation: 'doctor.knowledge',
      idempotencyKey: proposalId,
    },
    { budgetMs: Math.max(0, deadlineAt - Date.now()), deadlineAt },
  );
  try {
    context.assertActive();
    return context;
  } catch (error) {
    context.close();
    throw error;
  }
}

/**
 * Prepare guarded recovery from a retained original receipt without applying it.
 * @param context - Explicit recovery actor, new immutable proposal identity and original deadline.
 * @param receiptId - Successful scoped original receipt whose complete affected images are retained.
 * @returns Durable immutable pending rollback through the existing preparation service.
 * @throws KnowledgeRepairError when the receipt, evidence or affected resources cannot authorize recovery.
 * @remarks Historical receipt bytes are retained; unrelated changes do not authorize overwriting an affected edit.
 * @example
 * ```ts
 * const pending = await prepareKnowledgeRollback(context, originalReceiptId);
 * ```
 */
export async function prepareKnowledgeRollback(
  context: OperationExecutionContext,
  receiptId: string,
): Promise<KnowledgeRepairPreparation> {
  context.assertActive();
  return worktreeScope.run(
    {
      worktreeRoot: context.identity.projectRoot,
      projectHash: generateProjectHash(context.identity.projectRoot),
      execution: context,
    },
    async () => {
      await getBrainDb(context.identity.projectRoot);
      context.assertActive();
      const db = getBrainNativeDb(context.identity.projectRoot);
      if (!db) throw new KnowledgeRepairError('E_REPAIR_STORE', 'Recovery store is unavailable.');
      const store = new DurableJobStore(await getDb(context.identity.projectRoot), {
        projectId: context.identity.projectId,
        actor: context.identity.actor,
      });
      const prior = store.findSubmission(context.identity.operation, {
        projectId: context.identity.projectId,
        idempotencyKey: context.identity.idempotencyKey,
        proposalJson: '{}',
      });
      if (prior) {
        const { prepared } = validatePreparedJob(context, prior);
        if (
          prepared.action.operation !== 'knowledge.rollback' ||
          prepared.rollback?.receiptId !== receiptId
        )
          throw new KnowledgeRepairError(
            'E_REPAIR_ID_REUSED',
            'Recovery identity already belongs to different immutable inputs.',
          );
        return prepareKnowledgeRepair(context, proposalSchema.parse(prepared));
      }
      const original = readReceipt(db, receiptId);
      const first = original?.receipt.verificationEvidence[0];
      if (!original || !first)
        throw new KnowledgeRepairError(
          'E_REPAIR_SOURCE',
          'Original sourced receipt is unavailable.',
        );
      return prepareKnowledgeRepair(context, {
        id: context.identity.idempotencyKey,
        findingId: `rollback:${receiptId}`,
        projectId: context.identity.projectId,
        expectedRevision: null,
        expectedStateHash: stateHash(db),
        action: { operation: 'knowledge.rollback', arguments: { receiptId }, prerequisites: [] },
        evidence: [first, ...original.receipt.verificationEvidence.slice(1)],
      });
    },
  );
}

/** Read exact persisted generation bytes for an immediate transactional recheck. */
function assessmentBytes(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT value FROM main._nexus_meta WHERE key='graph_assessment'").get();
  if (!row) return null;
  if (typeof row.value !== 'string')
    throw new KnowledgeRepairError('E_REPAIR_SOURCE', 'Invalid generation metadata.');
  return row.value;
}

/**
 * Apply an authentic prepared repair through the established owned job transaction.
 * @param context - Captured scope and one deadline shared by this foreground attempt.
 * @param jobId - Existing durable pending proposal or inspectable completed operation.
 * @returns Verified receipt committed with the source mutation and terminal job state.
 * @throws KnowledgeRepairError when immutable inputs, resources, generation or identity changed.
 * @remarks Uses the existing domain validators and repair ledger. Synchronous database
 * work cannot be preempted; cancellation is checked at cooperating write boundaries.
 * File hashes are rechecked around mutation but SQLite cannot lock external file edits.
 * A later explicit invocation may supply a new bounded context for the same immutable
 * proposal; an active attempt never renews its deadline. Interrupted uncommitted work
 * records observed failure/cancellation atomically when the original budget and
 * ownership permit; otherwise the error explicitly reports pending finalization
 * and retains the lease/checkpoint. No automatic retry or background reasoning runs.
 * @example
 * ```ts
 * const receipt = await applyPreparedKnowledgeRepair(context, pending.jobId);
 * ```
 */
export async function applyPreparedKnowledgeRepair(
  context: OperationExecutionContext,
  jobId: string,
): Promise<KnowledgeRepairReceipt> {
  return executePreparedKnowledgeRepair(context, jobId, false);
}

/**
 * Explicitly resume immutable repair work, preserving terminal or expired running attempts before retry.
 * @param context - Fresh bounded invocation with the same explicit actor and proposal identity.
 * @param jobId - Authentic prepared job to inspect and revalidate before retry.
 * @returns Existing committed receipt or the newly committed repair receipt.
 * @throws KnowledgeRepairError when actor, source, recovery snapshot or resource preconditions changed.
 * @remarks Terminal retries retain the complete prior stored attempt atomically with a new claim.
 * An active attempt is never stolen and an expired context is never renewed. Already committed
 * effects are not reapplied. Historical outcomes and original repair evidence remain inspectable.
 * @example
 * ```ts
 * const receipt = await resumePreparedKnowledgeRepair(newInvocation, jobId);
 * ```
 */
export async function resumePreparedKnowledgeRepair(
  context: OperationExecutionContext,
  jobId: string,
): Promise<KnowledgeRepairReceipt> {
  return executePreparedKnowledgeRepair(context, jobId, true);
}

/** Authenticate retained proposal bytes before interpreting principal or scope. */
function parsePreparedJob(job: BackgroundJob) {
  if (!job.proposalJson || !job.proposalHash || hash(job.proposalJson) !== job.proposalHash)
    throw new KnowledgeRepairError(
      'E_REPAIR_SOURCE',
      'Authentic prepared repair input is unavailable.',
    );
  const prepared = preparedProposalSchema.parse(JSON.parse(job.proposalJson));
  if ((prepared.action.operation === 'knowledge.rollback') !== Boolean(prepared.rollback))
    throw new KnowledgeRepairError(
      'E_REPAIR_INPUT',
      'Recovery reference must match the supported rollback action.',
    );
  return { prepared, proposalHash: job.proposalHash };
}

/** Parse immutable scoped job input without borrowing its actor or trusting its proposal hash alone. */
function validatePreparedJob(context: OperationExecutionContext, job: BackgroundJob) {
  const root = context.identity.projectRoot;
  const { prepared, proposalHash } = parsePreparedJob(job);
  if (prepared.identity.actor !== context.identity.actor)
    throw new KnowledgeRepairError(
      'E_REPAIR_ACTOR',
      'Explicit actor differs from the immutable repair proposal; retain the original actor or prepare a separately authorized proposal.',
    );
  if (
    JSON.stringify(prepared.identity) !==
      JSON.stringify(executionIdentitySchema.parse(context.identity)) ||
    prepared.id !== context.identity.idempotencyKey ||
    prepared.projectId !== context.identity.projectId ||
    prepared.databasePath !== resolveDualScopeDbPath('project', root) ||
    job.operation !== context.identity.operation ||
    job.idempotencyKey !== context.identity.idempotencyKey
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_SCOPE',
      'Prepared repair does not match the captured operation.',
    );
  return { prepared, proposalHash };
}

/**
 * Discover durable repair jobs for one explicit principal without starting an executor.
 * @param context - Captured project, explicit actor and original invocation deadline.
 * @param query - Candidate limit, text-byte cap, lifecycle filter and scoped continuation.
 * @returns Authenticated matching identities, explicit partial diagnostics and last-scanned cursor.
 * @throws KnowledgeRepairError for missing scope or required storage/metadata failures.
 * @remarks Lease claimant labels never establish proposal authority. This page does not
 * verify current effects or load unbounded attempt ledgers; exact inspection arguments
 * expose the retained history. Independent pages are not a multi-page snapshot.
 * @example
 * ```ts
 * const page = await listPreparedKnowledgeRepairs(context, { limit: 20 });
 * ```
 */
export async function listPreparedKnowledgeRepairs(
  context: OperationExecutionContext,
  query: KnowledgeRepairInventoryQuery = {},
): Promise<KnowledgeRepairInventory> {
  context.assertActive();
  executionIdentitySchema.parse(context.identity);
  if (!context.identity.actor.trim())
    throw new KnowledgeRepairError('E_REPAIR_ACTOR', 'An explicit inventory actor is required.');
  return worktreeScope.run(
    {
      worktreeRoot: context.identity.projectRoot,
      projectHash: generateProjectHash(context.identity.projectRoot),
      execution: context,
    },
    async () => {
      const root = context.identity.projectRoot;
      const metadata = await loadProjectInfo(root);
      context.assertActive();
      if (!metadata || metadata.projectId !== context.identity.projectId)
        throw new KnowledgeRepairError('E_REPAIR_SCOPE', 'Canonical repair identity changed.');
      const taskDb = await getDb(root);
      context.assertActive();
      const store = new DurableJobStore(taskDb, {
        projectId: context.identity.projectId,
        actor: context.identity.actor,
      });
      const page = store.listPage({ ...query, operation: 'doctor.knowledge' }, context);
      const result: KnowledgeRepairInventory = {
        status: 'current',
        scope: page.scope,
        entries: [],
        diagnostics: [],
        scannedCount: page.scannedCount,
        excludedActorCount: 0,
        hasMoreCandidates: page.hasMoreCandidates,
        nextCursor: page.nextCursor,
        matchingTotal: null,
        observation: page.observation,
        history: 'retained-inspection-required',
      };
      for (const job of page.candidates) {
        context.assertActive();
        try {
          const { prepared, proposalHash } = parsePreparedJob(job);
          if (
            job.projectId !== context.identity.projectId ||
            prepared.projectId !== context.identity.projectId ||
            prepared.identity.projectId !== context.identity.projectId ||
            prepared.identity.projectRoot !== root ||
            prepared.identity.operation !== context.identity.operation ||
            job.operation !== context.identity.operation ||
            prepared.databasePath !== resolveDualScopeDbPath('project', root) ||
            prepared.id !== job.idempotencyKey ||
            prepared.identity.idempotencyKey !== prepared.id
          )
            throw new KnowledgeRepairError(
              'E_REPAIR_SCOPE',
              'Retained proposal does not match its project and job identity.',
            );
          if (job.diagnosticError)
            throw new KnowledgeRepairError('E_REPAIR_SOURCE', job.diagnosticError);
          if (prepared.identity.actor !== context.identity.actor) {
            result.excludedActorCount++;
            continue;
          }
          result.entries.push({
            jobId: job.id,
            proposalId: prepared.id,
            proposalHash,
            actor: prepared.identity.actor,
            claimedBy: job.claimedBy ?? null,
            status: job.status,
            submittedAt: job.startedAt,
            attempts: job.attempts,
            fencingEpoch: job.fencingEpoch,
            leaseExpiresAt: job.leaseExpiresAt,
            cancellationRequestedAt: job.cancellationRequestedAt,
            receiptVerification: 'inspection-required',
            inspectArgv: [
              'doctor',
              'knowledge',
              '--inspect',
              job.id,
              '--actor',
              context.identity.actor,
              '--proposal-id',
              prepared.id,
            ],
          });
        } catch (error) {
          result.status = 'partial';
          result.diagnostics.push({
            jobId: job.id,
            code: error instanceof KnowledgeRepairError ? error.code : 'E_REPAIR_INPUT',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      context.assertActive();
      return result;
    },
  );
}

/** Open read/metadata services under the original captured execution scope. */
async function openPreparedKnowledgeRepair(context: OperationExecutionContext, jobId: string) {
  context.assertActive();
  return worktreeScope.run(
    {
      worktreeRoot: context.identity.projectRoot,
      projectHash: generateProjectHash(context.identity.projectRoot),
      execution: context,
    },
    async () => {
      const root = context.identity.projectRoot;
      const metadata = await loadProjectInfo(root);
      context.assertActive();
      if (!metadata || metadata.projectId !== context.identity.projectId)
        throw new KnowledgeRepairError('E_REPAIR_SCOPE', 'Canonical repair identity changed.');
      const taskDb = await getDb(root);
      await getBrainDb(root);
      context.assertActive();
      const db = getBrainNativeDb(root);
      if (!db || getNativeDb(root) !== db)
        throw new KnowledgeRepairError(
          'E_REPAIR_STORE',
          'Repair inspection requires the same scoped database handle.',
        );
      const store = new DurableJobStore(taskDb, {
        projectId: context.identity.projectId,
        actor: context.identity.actor,
      });
      const job = store.get(jobId);
      if (!job)
        throw new KnowledgeRepairError(
          'E_REPAIR_NOT_FOUND',
          'Prepared job was not found in this project.',
        );
      return { db, store, job, ...validatePreparedJob(context, job) };
    },
  );
}

/** Read a bounded page while disclosing all retained matching evidence. */
function inspectPreparedState(
  db: DatabaseSync,
  job: BackgroundJob,
  prepared: KnowledgePreparedRepairProposal,
  proposalHash: string,
  limit: number,
  offset: number,
): KnowledgeRepairInspection {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_INPUT',
      'Inspection limit must be 1–1000 and offset must be a nonnegative integer.',
    );
  const prefixes = [
    'knowledge_repair_event:',
    'knowledge_repair_attempt:',
    'knowledge_repair_retry:',
  ].map((prefix) => `${prefix}${job.id}:`);
  const total = db
    .prepare(
      'SELECT COUNT(*) AS total FROM main._nexus_meta WHERE instr(key,?)=1 OR instr(key,?)=1 OR instr(key,?)=1',
    )
    .get(...prefixes)?.total;
  if (typeof total !== 'number')
    throw new KnowledgeRepairError(
      'E_REPAIR_STORE',
      'Cannot enumerate the retained repair ledger.',
    );
  const ledger = db
    .prepare(
      'SELECT key,value FROM main._nexus_meta WHERE instr(key,?)=1 OR instr(key,?)=1 OR instr(key,?)=1 ORDER BY rowid LIMIT ? OFFSET ?',
    )
    .all(...prefixes, limit, offset)
    .map((row) => {
      if (typeof row.key !== 'string' || typeof row.value !== 'string')
        throw new KnowledgeRepairError('E_REPAIR_STORE', 'Invalid retained lifecycle entry.');
      return { key: row.key, valueJson: row.value };
    });
  const receipt = readReceipt(db, prepared.id)?.receipt ?? null;
  let rollbackReceipt: KnowledgeRepairReceipt | null = null;
  const marker = db
    .prepare('SELECT value FROM main._nexus_meta WHERE key=?')
    .get(`knowledge_rollback:${prepared.id}`)?.value;
  if (marker !== undefined) {
    if (typeof marker !== 'string')
      throw new KnowledgeRepairError('E_REPAIR_VERIFY', 'Invalid rollback marker.');
    const parsed = z
      .object({ receiptId: z.string(), original: rollbackReferenceSchema })
      .parse(JSON.parse(marker));
    rollbackReceipt = readReceipt(db, parsed.receiptId)?.receipt ?? null;
    if (
      !rollbackReceipt ||
      rollbackReceipt.execution?.rollback?.receiptId !== prepared.id ||
      JSON.stringify(rollbackReceipt.execution.rollback) !== JSON.stringify(parsed.original)
    )
      throw new KnowledgeRepairError(
        'E_REPAIR_VERIFY',
        'Rollback marker and retained recovery receipt disagree.',
      );
  }
  if (
    job.status === 'complete' &&
    (!receipt ||
      JSON.stringify(receiptSchema.parse(job.result)) !== JSON.stringify(receipt) ||
      receipt.execution?.jobId !== job.id ||
      receipt.execution?.proposalHash !== job.proposalHash)
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_VERIFY',
      'Completed job and retained receipt disagree.',
    );
  return {
    jobId: job.id,
    status: job.status,
    proposalHash,
    proposal: prepared,
    attempts: job.attempts,
    fencingEpoch: job.fencingEpoch,
    ownerId: job.ownerId,
    leaseExpiresAt: job.leaseExpiresAt,
    cancellationRequestedAt: job.cancellationRequestedAt,
    checkpointJson: job.checkpointJson,
    receipt,
    rollbackReceipt,
    diagnosticError: job.diagnosticError ?? null,
    ledger,
    ledgerTotal: total,
    ledgerComplete: offset === 0 && ledger.length === total,
  };
}

/**
 * Inspect authentic prepared work, its receipt and separate append-only attempt history.
 * @param context - Captured project, explicit original actor and immutable proposal identity.
 * @param jobId - Existing durable operation identity.
 * @param limit - Maximum lifecycle entries, default 100 and bounded to 1000.
 * @param offset - Zero-based ledger page offset, default zero.
 * @returns Actual job state and a page whose completeness is explicit.
 * @throws KnowledgeRepairError when scope, actor, proposal or persisted evidence is inconsistent.
 * @remarks This does not infer a failed outcome from lease expiry or count a cancellation request as rollback.
 * @example
 * ```ts
 * const state = await inspectPreparedKnowledgeRepair(context, jobId, 100, 0);
 * ```
 */
export async function inspectPreparedKnowledgeRepair(
  context: OperationExecutionContext,
  jobId: string,
  limit = 100,
  offset = 0,
): Promise<KnowledgeRepairInspection> {
  const { db, job, prepared, proposalHash } = await openPreparedKnowledgeRepair(context, jobId);
  const result = inspectPreparedState(db, job, prepared, proposalHash, limit, offset);
  context.consume({
    bytes: Buffer.byteLength(JSON.stringify(result), 'utf8'),
    items: result.ledger.length,
  });
  context.assertActive();
  return result;
}

/**
 * Persist an explicit cancellation request under the original invocation budget.
 * @param context - Captured project, explicit actor and immutable proposal identity.
 * @param jobId - Existing prepared work to cancel or signal.
 * @returns Committed request status and actual observed job/receipt state.
 * @throws KnowledgeRepairError when scope or authentic prepared input is invalid.
 * @remarks Running work remains running until its owner acknowledges cancellation; completed
 * effects and receipts are preserved. Cancellation observed after commit cannot erase the request.
 * @example
 * ```ts
 * const cancellation = await cancelPreparedKnowledgeRepair(context, jobId);
 * ```
 */
export async function cancelPreparedKnowledgeRepair(
  context: OperationExecutionContext,
  jobId: string,
): Promise<KnowledgeRepairCancellation> {
  const { db, store, prepared, proposalHash } = await openPreparedKnowledgeRepair(context, jobId);
  const requested = store.requestCancel(jobId, Date.now(), context);
  try {
    context.assertActive();
    const job = store.get(jobId);
    if (!job)
      throw new KnowledgeRepairError(
        'E_REPAIR_VERIFY',
        'Cancellation target disappeared after persistence.',
      );
    const inspection = inspectPreparedState(db, job, prepared, proposalHash, 100, 0);
    context.consume({
      bytes: Buffer.byteLength(JSON.stringify(inspection), 'utf8'),
      items: inspection.ledger.length,
    });
    return {
      requested,
      inspection,
      diagnosticError: null,
      deadlineAt: context.deadlineAt,
      deadlineExceeded: Date.now() >= context.deadlineAt,
    };
  } catch (error) {
    return {
      requested,
      inspection: null,
      diagnosticError: `Cancellation request transaction completed; inspection failed: ${error instanceof Error ? error.message : String(error)}`,
      deadlineAt: context.deadlineAt,
      deadlineExceeded: Date.now() >= context.deadlineAt,
    };
  }
}

/** Execute existing prepared work; explicit terminal retries share the same original invocation deadline. */
async function executePreparedKnowledgeRepair(
  context: OperationExecutionContext,
  jobId: string,
  allowTerminalRetry: boolean,
): Promise<KnowledgeRepairReceipt> {
  context.assertActive();
  return worktreeScope.run(
    {
      worktreeRoot: context.identity.projectRoot,
      projectHash: generateProjectHash(context.identity.projectRoot),
      execution: context,
    },
    async () => {
      const root = context.identity.projectRoot;
      const metadata = await loadProjectInfo(root);
      context.assertActive();
      if (!metadata || metadata.projectId !== context.identity.projectId)
        throw new KnowledgeRepairError('E_REPAIR_SCOPE', 'Canonical repair identity changed.');
      const taskDb = await getDb(root);
      await getBrainDb(root);
      context.assertActive();
      const db = getBrainNativeDb(root);
      if (!db || getNativeDb(root) !== db)
        throw new KnowledgeRepairError(
          'E_REPAIR_STORE',
          'Repair and job store must share the same native transaction handle.',
        );
      const store = new DurableJobStore(taskDb, {
        projectId: context.identity.projectId,
        actor: context.identity.actor,
      });
      const job = store.get(jobId);
      if (!job)
        throw new KnowledgeRepairError(
          'E_REPAIR_NOT_FOUND',
          'Prepared job was not found in this project.',
        );
      const { prepared, proposalHash } = validatePreparedJob(context, job);
      if (job.status === 'complete') {
        const stored = readReceipt(db, prepared.id);
        const result = receiptSchema.parse(job.result);
        if (
          !stored ||
          stored.receipt.execution?.proposalHash !== job.proposalHash ||
          stored.receipt.execution.jobId !== jobId ||
          JSON.stringify(stored.receipt) !== JSON.stringify(result)
        )
          throw new KnowledgeRepairError(
            'E_REPAIR_VERIFY',
            'Completed job and retained receipt disagree.',
          );
        const current = inspectPreparedState(db, job, prepared, proposalHash, 1, 0);
        if (stored.rolledBack || current.rollbackReceipt)
          throw new KnowledgeRepairError(
            'E_REPAIR_ROLLED_BACK',
            'This historical repair was rolled back; inspect its recovery evidence and reassess before proposing new effects.',
            undefined,
            {
              state: 'rolled-back',
              originalReceipt: result,
              rollbackReceipt: current.rollbackReceipt,
            },
          );
        return result;
      }
      if (readReceipt(db, prepared.id))
        throw new KnowledgeRepairError(
          'E_REPAIR_ID_REUSED',
          'A retained repair receipt already owns this proposal identity.',
        );
      const originalAssessment = assessmentBytes(db);
      const assessment = await readKnowledgeIndexAssessment(root);
      const repairModule = await loadSupersedeRepair();
      const report = await assessKnowledge(
        root,
        { dryRun: true, budgetMs: context.remainingMs() },
        context.deadlineAt,
        true,
      );
      context.assertActive();
      if (
        report.health.coverage.maintenanceState === 'pending' ||
        report.health.coverage.status === 'failed'
      )
        throw new KnowledgeRepairError(
          'E_REPAIR_ASSESSMENT',
          report.health.coverage.reasons.join('; '),
        );
      if (
        prepared.action.operation !== 'knowledge.rollback' &&
        (hash(JSON.stringify(assessment)) !== prepared.assessmentHash ||
          (assessment?.generation ?? null) !== prepared.expectedGeneration ||
          (assessment?.sourceRoot ?? root) !== prepared.sourceRoot ||
          assessmentBytes(db) !== originalAssessment)
      )
        throw new KnowledgeRepairError(
          'E_REPAIR_STALE',
          'Published generation changed after preparation.',
        );
      const recheckResources = () => {
        if (
          (prepared.action.operation !== 'knowledge.rollback' &&
            (assessmentBytes(db) !== originalAssessment ||
              stateHash(db) !== prepared.expectedStateHash)) ||
          JSON.stringify(repairResources(db, prepared, root, repairModule)) !==
            JSON.stringify(prepared.resources) ||
          (prepared.rollback !== undefined &&
            JSON.stringify(rollbackSnapshot(db, prepared, root).reference) !==
              JSON.stringify(prepared.rollback))
        )
          throw new KnowledgeRepairError(
            'E_REPAIR_STALE',
            'Prepared resource or generation changed before mutation.',
          );
      };
      const lease =
        allowTerminalRetry &&
        (job.status === 'failed' || job.status === 'cancelled' || job.status === 'running')
          ? store.retryAtomically(jobId, Date.now(), context, (previousAttemptJson) => {
              recheckResources();
              const prior = z
                .object({ id: z.string(), fencingEpoch: z.number().int().nonnegative() })
                .parse(JSON.parse(previousAttemptJson));
              const key = `knowledge_repair_retry:${prior.id}:${prior.fencingEpoch}`;
              appendVerifiedMetadata(db, key, previousAttemptJson);
              return JSON.stringify({ retainedAttemptKey: key, proposalHash });
            })
          : store.claim(jobId, Date.now(), undefined, context);
      const attemptStartedAt = Date.now();
      const startedAt = new Date(attemptStartedAt).toISOString();
      let execution: OperationExecutionContext | undefined;
      try {
        execution = bindOperationWriteFence(
          context,
          {
            lease,
            proposalHash,
            dbPath: prepared.databasePath,
          },
          context.signal.aborted,
        );
        const activeExecution = execution;
        const receiptJson = store.completeAtomically(activeExecution, () => {
          recheckResources();
          const beforeImages = new Map(
            prepared.resources
              .filter((resource) => resource.kind !== 'file')
              .map((resource) => {
                const bytes = resourceImage(db, resource, root);
                activeExecution.consume({ bytes: Buffer.byteLength(bytes) });
                return [`${resource.kind}:${resource.id}`, bytes];
              }),
          );
          const receipt =
            prepared.action.operation === 'knowledge.rollback'
              ? applyRollbackBody(db, prepared, root, store.get(jobId)!.attempts, startedAt)
              : applyProposalBody(
                  db,
                  proposalSchema.parse(prepared),
                  report,
                  root,
                  store.get(jobId)!.attempts,
                  startedAt,
                  repairModule,
                );
          const eventIds = ['started', 'verified', 'committed'].map(
            (stage) => `${jobId}:${lease.epoch}:${stage}`,
          );
          const provenance: KnowledgeRepairExecution = {
            rollback: prepared.rollback,
            identity: prepared.identity,
            jobId,
            ownerId: lease.ownerId,
            fencingEpoch: lease.epoch,
            proposalHash,
            generation: assessment?.generation ?? null,
            resources: prepared.resources.map((resource): KnowledgeRepairExecutedResource => {
              const afterJson = resourceImage(db, resource, root);
              const beforeJson = beforeImages.get(`${resource.kind}:${resource.id}`);
              const result: KnowledgeRepairExecutedResource = {
                ...resource,
                afterHash: hash(afterJson),
              };
              if (beforeJson !== undefined) {
                activeExecution.consume({ bytes: Buffer.byteLength(afterJson) });
                result.rowImages = { beforeJson, afterJson };
                if (
                  prepared.action.operation === 'knowledge.quarantine-stubs' &&
                  resource.kind === 'observation' &&
                  resource.role === 'affected'
                ) {
                  result.quarantineFootprint = {
                    version: 1,
                    operation: 'knowledge.quarantine-stubs',
                    writeFields: ['invalid_at'],
                    usageFields: ['citation_count', 'updated_at'],
                    protectedBeforeHash: rowHashExcept(beforeJson, [
                      'citation_count',
                      'updated_at',
                    ]),
                    protectedAfterHash: rowHashExcept(afterJson, ['citation_count', 'updated_at']),
                  };
                  recoverableQuarantineImage(result, afterJson, prepared.action.operation);
                }
              }
              return result;
            }),
            eventIds,
          };
          if (
            provenance.resources.some(
              (resource) =>
                resource.role === 'source' && resource.beforeHash !== resource.afterHash,
            )
          )
            throw new KnowledgeRepairError(
              'E_REPAIR_STALE',
              'Cited evidence changed during mutation.',
            );
          receipt.execution = provenance;
          const stored = readReceipt(db, prepared.id);
          if (!stored)
            throw new KnowledgeRepairError(
              'E_REPAIR_VERIFY',
              'Repair receipt disappeared during verification.',
            );
          writeReceipt(db, storedRepairSchema.parse({ ...stored, receipt }));
          for (const [index, id] of eventIds.entries()) {
            appendVerifiedMetadata(
              db,
              `knowledge_repair_event:${id}`,
              JSON.stringify({
                id,
                jobId,
                receiptId: receipt.id,
                actor: context.identity.actor,
                fencingEpoch: lease.epoch,
                stage: ['started', 'verified', 'committed'][index],
                at: index === 0 ? startedAt : receipt.completedAt,
                proposalHash,
              }),
            );
          }
          for (const resource of provenance.resources)
            if (resourceHash(db, resource, root) !== resource.afterHash)
              throw new KnowledgeRepairError(
                'E_REPAIR_VERIFY',
                'Affected resources changed during receipt persistence.',
              );
          if (prepared.rollback) {
            const originalBytes = db
              .prepare('SELECT value FROM main._nexus_meta WHERE key=?')
              .get(`knowledge_repair:${prepared.rollback.receiptId}`)?.value;
            if (
              typeof originalBytes !== 'string' ||
              hash(originalBytes) !== prepared.rollback.receiptHash
            )
              throw new KnowledgeRepairError(
                'E_REPAIR_VERIFY',
                'Rollback changed the original retained receipt.',
              );
          }
          activeExecution.assertActive();
          return JSON.stringify(receiptSchema.parse(receipt));
        });
        return receiptSchema.parse(JSON.parse(receiptJson));
      } catch (error) {
        const observedAt = new Date().toISOString();
        const errorCode =
          error instanceof KnowledgeRepairError ||
          error instanceof BackgroundJobError ||
          error instanceof OperationExecutionError
            ? error.code
            : 'E_REPAIR_APPLY';
        const reason = error instanceof Error ? error.message : String(error);
        const status = context.signal.aborted ? 'cancelled' : 'failed';
        const attemptId = `${jobId}:${lease.epoch}`;
        const attempt: KnowledgeRepairAttemptOutcome = {
          id: attemptId,
          proposalId: prepared.id,
          proposalHash,
          identity: prepared.identity,
          jobId,
          ownerId: lease.ownerId,
          fencingEpoch: lease.epoch,
          status,
          errorCode,
          reason,
          startedAt,
          observedAt,
          eventIds: [`${attemptId}:started`, `${attemptId}:${status}`],
        };
        const finalization = execution
          ? store.finalizeAtomically(execution, { status, message: reason }, () => {
              const bytes = JSON.stringify(attempt);
              const key = `knowledge_repair_attempt:${attemptId}`;
              appendVerifiedMetadata(db, key, bytes);
              for (const [index, id] of attempt.eventIds.entries()) {
                const eventKey = `knowledge_repair_event:${id}`;
                const eventBytes = JSON.stringify({
                  id,
                  jobId,
                  attemptId,
                  actor: context.identity.actor,
                  fencingEpoch: lease.epoch,
                  stage: index === 0 ? 'started' : status,
                  at: index === 0 ? startedAt : observedAt,
                  proposalHash,
                });
                appendVerifiedMetadata(db, eventKey, eventBytes);
              }
              return bytes;
            })
          : {
              state: 'pending-finalization' as const,
              reason: 'No usable owned fence could be attached after claim.',
              elapsedMs: Date.now() - attemptStartedAt,
              deadlineExceeded: Date.now() >= context.deadlineAt,
            };
        throw new KnowledgeRepairError(errorCode, reason, { attempt, finalization });
      }
    },
  );
}

function readReceipt(db: DatabaseSync, id: string) {
  const row = db
    .prepare('SELECT value FROM main._nexus_meta WHERE key = ?')
    .get(`knowledge_repair:${id}`);
  if (!row) return null;
  if (typeof row.value !== 'string') throw new Error('Invalid stored repair receipt');
  return storedRepairSchema.parse(JSON.parse(row.value));
}

function writeReceipt(db: DatabaseSync, repair: z.infer<typeof storedRepairSchema>): void {
  const bytes = JSON.stringify(repair);
  const key = `knowledge_repair:${repair.receipt.id}`;
  db.prepare(
    'INSERT INTO main._nexus_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, bytes);
  if (db.prepare('SELECT value FROM main._nexus_meta WHERE key=?').get(key)?.value !== bytes)
    throw new KnowledgeRepairError(
      'E_REPAIR_VERIFY',
      'Repair receipt readback differs from verified bytes.',
    );
}

function validateAuthoritySources(
  db: DatabaseSync,
  proposal: KnowledgeRepairProposal,
  previous: z.infer<typeof decisionSchema>,
  successor: z.infer<typeof decisionSchema>,
  projectRoot: string,
): void {
  const state = readState(db);
  let explicitReplacement = false;
  for (const source of proposal.evidence) {
    if (source.projectId !== proposal.projectId || !['memory', 'file'].includes(source.source)) {
      throw new KnowledgeRepairError(
        'E_REPAIR_SOURCE',
        'Authority changes require a verified memory or file source from this project.',
      );
    }
    const decision = state.decisions.find((row) => row.id === source.id);
    const observation = state.observations.find((row) => row.id === source.id);
    let text = decision?.decision ?? observation?.narrative;
    if (source.source === 'file') {
      const sourcePath = realpathSync(resolve(projectRoot, source.id));
      const sourceRelative = relative(realpathSync(projectRoot), sourcePath);
      if (
        sourceRelative === '..' ||
        sourceRelative.startsWith(`..${sep}`) ||
        isAbsolute(sourceRelative) ||
        source.revision !== proposal.expectedRevision
      ) {
        throw new KnowledgeRepairError(
          'E_REPAIR_SOURCE',
          'File source is outside the project or its revision does not match the assessment.',
        );
      }
      text = readFileSync(sourcePath, 'utf8');
    }
    const invalidAt = decision?.invalid_at ?? observation?.invalid_at;
    if (
      !text ||
      invalidAt ||
      decision?.superseded_by ||
      (decision && decision.confirmation_state !== 'accepted') ||
      !source.excerpt ||
      !text.includes(source.excerpt) ||
      hash(text) !== source.contentHash
    ) {
      throw new KnowledgeRepairError(
        'E_REPAIR_SOURCE',
        `Source ${source.id} is missing, stale, historical, or does not match its cited content hash and excerpt.`,
      );
    }
    if (
      source.excerpt.includes(`Replace "${previous.decision}" with "${successor.decision}"`) ||
      source.excerpt.includes(`Supersede ${previous.id} with "${successor.decision}"`)
    )
      explicitReplacement = true;
  }
  const args = proposal.action.arguments;
  const mappedSource = proposal.evidence.find((source) => source.id === args.sourceId);
  const callerReviewed =
    args.authorityResolution === 'caller-reviewed' &&
    args.scope === proposal.projectId &&
    args.previousContentHash === hash(previous.decision) &&
    args.successorContentHash === hash(successor.decision) &&
    typeof args.rationale === 'string' &&
    args.rationale.trim().length > 0 &&
    typeof args.sourcePolicyStatement === 'string' &&
    args.sourcePolicyStatement.trim().length > 0 &&
    mappedSource?.excerpt?.includes(args.sourcePolicyStatement);
  // A replacement directive is a reason to keep a link, never to remove it.
  const removesLink = proposal.action.operation === 'knowledge.repair-supersede-links';
  if (!callerReviewed && (removesLink || !explicitReplacement)) {
    throw new KnowledgeRepairError(
      'E_REPAIR_SOURCE',
      'Provide an explicit replacement directive or a caller-reviewed source mapping with scope, decision hashes, exact policy statement, and rationale. CLEO validates provenance; semantic relevance remains the responsibility of the calling agent.',
    );
  }
}

/** Existing domain preconditions, mutation and verification inside an owned transaction. */
function applyProposalBody(
  db: DatabaseSync,
  proposal: KnowledgeRepairProposal,
  result: KnowledgeDoctorResult,
  projectRoot: string,
  attempt: number,
  startedAt: string,
  repairModule: SupersedeRepairModule,
): KnowledgeRepairReceipt {
  const prior = readReceipt(db, proposal.id);
  if (prior) {
    if (prior.proposalHash !== hash(JSON.stringify(proposal)))
      throw new KnowledgeRepairError(
        'E_REPAIR_ID_REUSED',
        'A different proposal already uses this idempotency key.',
      );
    if (prior.rolledBack)
      throw new KnowledgeRepairError(
        'E_REPAIR_ROLLED_BACK',
        'This proposal was rolled back; reassess before proposing a new repair.',
      );
    if (prior.receipt.state !== 'failed' || prior.receipt.attempt >= 3) {
      return prior.receipt;
    }
    attempt = prior.receipt.attempt + 1;
  }
  if (
    proposal.projectId !== result.health.coverage.projectId ||
    proposal.expectedRevision !== result.health.coverage.assessedRevision ||
    proposal.expectedStateHash !== stateHash(db)
  ) {
    throw new KnowledgeRepairError(
      'E_REPAIR_STALE',
      'Repair preconditions changed; reassess and submit a fresh proposal.',
    );
  }
  const previous = readState(db);
  const snapshots: z.infer<typeof storedRepairSchema>['decisions'] = [];
  let quarantine: z.infer<typeof storedRepairSchema>['quarantine'] = null;
  let mergedObservations: z.infer<typeof storedRepairSchema>['mergedObservations'] = null;
  if (proposal.action.operation === 'knowledge.quarantine-stubs') {
    const applied = pruneObservationStubs(db, true);
    quarantine = {
      ...applied,
      sample: [...applied.sample],
      quarantinedIds: applied.quarantinedIds ? [...applied.quarantinedIds] : undefined,
    };
    if (applied.matched !== applied.quarantinedIds?.length && applied.matched !== 0) {
      throw new KnowledgeRepairError(
        'E_REPAIR_VERIFY',
        'Quarantine count did not match the observed candidates.',
      );
    }
  } else if (proposal.action.operation === 'knowledge.repair-supersede-links') {
    const repairs = planSupersedeLinkRepairs(db, proposal, projectRoot, repairModule);
    const readOutcome = db.prepare('SELECT outcome FROM main.brain_decisions WHERE id = ?');
    const previousById = new Map(previous.decisions.map((row) => [row.id, row]));
    for (const { decisionId } of repairs) {
      const row = previousById.get(decisionId);
      const outcome = readOutcome.get(decisionId)?.outcome;
      if (row) snapshots.push({ ...row, outcome: typeof outcome === 'string' ? outcome : null });
    }
    repairDecisionSupersedeLinksNative(db, repairs);
    const verifiedById = new Map(readState(db).decisions.map((row) => [row.id, row]));
    for (const repair of repairs) {
      const row = verifiedById.get(repair.decisionId);
      if (
        !row ||
        (repair.clearSupersededBy && (row.superseded_by !== null || row.invalid_at !== null)) ||
        (repair.supersedes !== undefined && row.supersedes !== repair.supersedes)
      ) {
        // @sync-invariant none:local-only postcondition verification aborts repair transaction
        throw new KnowledgeRepairError(
          'E_REPAIR_VERIFY',
          `Supersede links on ${repair.decisionId} were not corrected.`,
        );
      }
    }
  } else if (proposal.action.operation === 'knowledge.merge-empty-session-summaries') {
    const decoded = repairModule.decodeObservationMergeLinks(proposal.action.arguments.links);
    if (!decoded.ok) {
      // @sync-invariant none:input-shape malformed observation merge links refused before mutation
      throw new KnowledgeRepairError('E_REPAIR_INPUT', decoded.reason);
    }
    const valid = repairModule.validateEmptySessionSummaryMergeLinks(db, decoded.links);
    if (!valid.ok) {
      // @sync-invariant none:input-shape observation merge preconditions refused before mutation
      throw new KnowledgeRepairError('E_REPAIR_SOURCE', valid.reason);
    }
    const touchedIds = [
      ...new Set(decoded.links.flatMap((link) => [link.id, link.survivorId])),
    ].sort();
    const before = readObservationSupersedeImages(db, touchedIds);
    const applied = supersedeObservationsNative(db, decoded.links, startedAt);
    if (applied.length !== decoded.links.length) {
      // @sync-invariant none:local-only postcondition verification aborts repair transaction
      throw new KnowledgeRepairError(
        'E_REPAIR_VERIFY',
        'Merged empty session-summary count did not match proposed links.',
      );
    }
    mergedObservations = { supersededAt: startedAt, links: applied, before };
  } else if (proposal.action.operation === 'knowledge.supersede-decision') {
    const oldId = proposal.action.arguments.previousId;
    const newId = proposal.action.arguments.successorId;
    if (typeof oldId !== 'string' || typeof newId !== 'string' || oldId === newId) {
      throw new KnowledgeRepairError(
        'E_REPAIR_INPUT',
        'Distinct previousId and successorId are required.',
      );
    }
    const oldDecision = previous.decisions.find((row) => row.id === oldId);
    const successor = previous.decisions.find((row) => row.id === newId);
    if (
      !oldDecision ||
      !successor ||
      oldDecision.invalid_at ||
      oldDecision.superseded_by ||
      successor.invalid_at ||
      successor.superseded_by ||
      successor.confirmation_state !== 'accepted' ||
      (successor.supersedes && successor.supersedes !== oldId)
    ) {
      throw new KnowledgeRepairError(
        'E_REPAIR_AUTHORITY',
        'Both decisions must be current and the successor must not replace a different decision.',
      );
    }
    validateAuthoritySources(db, proposal, oldDecision, successor, projectRoot);
    snapshots.push(oldDecision, successor);
    db.prepare(
      "UPDATE main.brain_decisions SET superseded_by = ?, invalid_at = ?, confirmation_state = 'superseded' WHERE id = ?",
    ).run(newId, startedAt, oldId);
    db.prepare('UPDATE main.brain_decisions SET supersedes = ? WHERE id = ?').run(oldId, newId);
    const verified = readState(db).decisions.find((row) => row.id === oldId);
    if (verified?.superseded_by !== newId)
      throw new KnowledgeRepairError(
        'E_REPAIR_VERIFY',
        'The sourced successor could not be verified.',
      );
  } else {
    throw new KnowledgeRepairError('E_REPAIR_INPUT', 'Use --rollback <receipt> for recovery.');
  }
  const receipt: KnowledgeRepairReceipt = {
    action: proposal.action,
    id: proposal.id,
    proposalId: proposal.id,
    findingId: proposal.findingId,
    projectId: proposal.projectId,
    state: 'repaired',
    attempt,
    startedAt,
    completedAt: new Date().toISOString(),
    recovery: {
      snapshotId: `knowledge_repair:${proposal.id}`,
      restoreAction: {
        operation: 'knowledge.rollback',
        arguments: { receiptId: proposal.id },
        prerequisites: [
          'All substantive project knowledge must still match the recorded post-state.',
        ],
      },
    },
    verificationEvidence: proposal.evidence,
    reasons:
      proposal.action.arguments.authorityResolution === 'caller-reviewed'
        ? [
            'Source integrity, project scope, accepted successor, and decision hashes verified. Semantic relevance is attested by the foreground calling agent.',
          ]
        : [],
  };
  writeReceipt(
    db,
    storedRepairSchema.parse({
      receipt,
      postHash: stateHash(db),
      proposalHash: hash(JSON.stringify(proposal)),
      rolledBack: false,
      decisions: snapshots,
      quarantine,
      mergedObservations,
    }),
  );
  return receipt;
}

function applyProposal(
  db: DatabaseSync,
  proposal: KnowledgeRepairProposal,
  result: KnowledgeDoctorResult,
  projectRoot: string,
  repairModule: SupersedeRepairModule,
): KnowledgeRepairReceipt {
  let attempt = 1;
  const startedAt = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const priorAttempt = readReceipt(db, proposal.id)?.receipt.attempt;
    if (priorAttempt !== undefined) attempt = priorAttempt + 1;
    const receipt = applyProposalBody(
      db,
      proposal,
      result,
      projectRoot,
      attempt,
      startedAt,
      repairModule,
    );
    db.exec('COMMIT');
    return receipt;
  } catch (error) {
    db.exec('ROLLBACK');
    if (error instanceof KnowledgeRepairError) throw error;
    const receipt: KnowledgeRepairReceipt = {
      id: proposal.id,
      proposalId: proposal.id,
      findingId: proposal.findingId,
      projectId: proposal.projectId,
      action: proposal.action,
      state: 'failed',
      attempt,
      startedAt,
      completedAt: new Date().toISOString(),
      recovery: {
        snapshotId: `knowledge_repair:${proposal.id}`,
        restoreAction: {
          operation: 'knowledge.rollback',
          arguments: { receiptId: proposal.id },
          prerequisites: ['No repair changes were committed.'],
        },
      },
      verificationEvidence: [],
      reasons: [error instanceof Error ? error.message : String(error)],
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      const latest = readReceipt(db, proposal.id);
      if (
        latest &&
        (latest.receipt.state !== 'failed' ||
          latest.receipt.attempt >= attempt ||
          latest.proposalHash !== hash(JSON.stringify(proposal)))
      ) {
        db.exec('COMMIT');
        return latest.receipt;
      }
      writeReceipt(
        db,
        storedRepairSchema.parse({
          receipt,
          postHash: stateHash(db),
          proposalHash: hash(JSON.stringify(proposal)),
          rolledBack: false,
          decisions: [],
          quarantine: null,
        }),
      );
      db.exec('COMMIT');
      return receipt;
    } catch (persistError) {
      db.exec('ROLLBACK');
      throw persistError;
    }
  }
}

/**
 * List accepted sourced repairs without changing retrieval counters.
 * @param projectRoot - Canonical project root containing the repair ledger.
 * @param limit - Maximum receipts read, default 100 and capped at 1000.
 * @returns Repaired receipts that have not been rolled back.
 * @remarks Historical receipts remain stored but cannot reappear as current guidance after rollback.
 * @example
 * ```ts
 * const corrections = await listKnowledgeRepairReceipts(projectRoot, 100);
 * ```
 */
export async function listKnowledgeRepairReceipts(
  projectRoot: string,
  limit = 100,
): Promise<KnowledgeRepairReceipt[]> {
  await getBrainDb(projectRoot);
  await getNexusDb(projectRoot);
  const db = getBrainNativeDb(projectRoot);
  if (!db)
    throw new KnowledgeRepairError('E_REPAIR_STORE', 'Project knowledge store is unavailable.');
  return db
    .prepare(
      "SELECT value FROM main._nexus_meta WHERE key LIKE 'knowledge_repair:%' ORDER BY rowid DESC LIMIT ?",
    )
    .all(Math.max(1, Math.min(1000, limit)))
    .flatMap((row) => {
      if (typeof row.value !== 'string') throw new Error('Invalid stored repair receipt');
      const repair = storedRepairSchema.parse(JSON.parse(row.value));
      return !repair.rolledBack &&
        repair.receipt.state === 'repaired' &&
        !db
          .prepare('SELECT 1 FROM main._nexus_meta WHERE key=?')
          .get(`knowledge_rollback:${repair.receipt.id}`)
        ? [repair.receipt]
        : [];
    });
}

/** Restore only proven affected images inside the existing owned job transaction. */
function applyRollbackBody(
  db: DatabaseSync,
  prepared: KnowledgePreparedRepairProposal,
  root: string,
  attempt: number,
  startedAt: string,
): KnowledgeRepairReceipt {
  const original = rollbackSnapshot(db, prepared, root);
  if (
    !prepared.rollback ||
    JSON.stringify(original.reference) !== JSON.stringify(prepared.rollback)
  )
    throw new KnowledgeRepairError(
      'E_REPAIR_STALE',
      'Original recovery snapshot changed after preparation.',
    );
  const expectedImages = new Map(
    original.affected
      .filter((resource) => resource.quarantineFootprint)
      .map((resource) => [
        resource.id,
        recoverableQuarantineImage(
          resource,
          resourceImage(db, resource, root),
          original.stored.receipt.action?.operation,
        ),
      ]),
  );
  if (original.stored.quarantine) {
    if (restoreObservationStubs(db, original.stored.quarantine) !== original.affected.length)
      throw new KnowledgeRepairError(
        'E_REPAIR_VERIFY',
        'Rollback did not restore every quarantined record.',
      );
  }
  if (original.stored.mergedObservations) {
    const restored = restoreObservationSupersedesNative(
      db,
      original.stored.mergedObservations.links,
      original.stored.mergedObservations.before,
      [],
      original.stored.mergedObservations.supersededAt,
    );
    if (restored.restored !== original.stored.mergedObservations.links.length)
      // @sync-invariant none:local-only rollback postcondition verification aborts transaction
      throw new KnowledgeRepairError(
        'E_REPAIR_VERIFY',
        'Rollback did not restore every merged empty session summary.',
      );
  }
  restoreDecisionSupersedeSnapshotsNative(db, original.stored.decisions);
  for (const resource of original.affected) {
    const expected = expectedImages.get(resource.id);
    if (
      resourceHash(db, resource, root) !==
      (expected === undefined ? resource.beforeHash : hash(expected))
    )
      throw new KnowledgeRepairError(
        'E_REPAIR_VERIFY',
        `Restored ${resource.id} differs from its declared recovery fields and preserved current usage.`,
      );
  }
  const receipt: KnowledgeRepairReceipt = {
    id: prepared.id,
    proposalId: prepared.id,
    findingId: prepared.findingId,
    projectId: prepared.projectId,
    action: prepared.action,
    state: 'repaired',
    attempt,
    startedAt,
    completedAt: new Date().toISOString(),
    recovery: {
      snapshotId: `knowledge_repair:${original.reference.receiptId}`,
      restoreAction: {
        operation: 'knowledge.rollback',
        arguments: { receiptId: prepared.id },
        prerequisites: [
          'This recovery is already complete. Reapplying authority requires a new sourced repair proposal.',
        ],
      },
    },
    verificationEvidence: original.stored.receipt.verificationEvidence,
    reasons: [
      expectedImages.size
        ? 'Declared quarantine fields restored; current retrieval usage preserved. Original complete evidence remains unchanged.'
        : 'Affected resources match their complete original images; original repair evidence remains retained unchanged.',
    ],
  };
  writeReceipt(
    db,
    storedRepairSchema.parse({
      receipt,
      postHash: stateHash(db),
      proposalHash: hash(JSON.stringify(proposalSchema.parse(prepared))),
      rolledBack: false,
      decisions: [],
      quarantine: null,
    }),
  );
  appendVerifiedMetadata(
    db,
    `knowledge_rollback:${original.reference.receiptId}`,
    JSON.stringify({
      receiptId: prepared.id,
      original: original.reference,
      completedAt: receipt.completedAt,
    }),
  );
  return receipt;
}

function rollback(db: DatabaseSync, id: string): KnowledgeRepairReceipt {
  db.exec('BEGIN IMMEDIATE');
  try {
    const stored = readReceipt(db, id);
    if (!stored)
      throw new KnowledgeRepairError('E_REPAIR_NOT_FOUND', `Receipt ${id} was not found.`);
    if (db.prepare('SELECT 1 FROM main._nexus_meta WHERE key=?').get(`knowledge_rollback:${id}`))
      throw new KnowledgeRepairError(
        'E_REPAIR_RECOVERY',
        'Repair already has a separate verified rollback receipt.',
      );
    if (!stored.rolledBack) {
      if (stored.postHash !== stateHash(db))
        throw new KnowledgeRepairError(
          'E_REPAIR_STALE',
          'Knowledge changed after repair; rollback would overwrite concurrent changes.',
        );
      if (stored.quarantine) {
        const restored = restoreObservationStubs(db, stored.quarantine);
        if (restored !== stored.quarantine.quarantinedIds?.length)
          throw new KnowledgeRepairError(
            'E_REPAIR_VERIFY',
            'Rollback did not restore every quarantined record.',
          );
      }
      if (stored.mergedObservations) {
        const restored = restoreObservationSupersedesNative(
          db,
          stored.mergedObservations.links,
          stored.mergedObservations.before,
          [],
          stored.mergedObservations.supersededAt,
        );
        if (restored.restored !== stored.mergedObservations.links.length)
          // @sync-invariant none:local-only rollback postcondition verification aborts transaction
          throw new KnowledgeRepairError(
            'E_REPAIR_VERIFY',
            'Rollback did not restore every merged empty session summary.',
          );
      }
      restoreDecisionSupersedeSnapshotsNative(db, stored.decisions);
      stored.rolledBack = true;
      stored.receipt.state = 'unresolved';
      stored.receipt.reasons.push('Repair rolled back to the captured previous state.');
      writeReceipt(db, stored);
    }
    db.exec('COMMIT');
    return stored.receipt;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * The `graph-coverage` repair finding for non-current graph coverage, or null
 * when coverage is current.
 *
 * An ownership mismatch carries its exact remedy command in
 * `coverage.nextAction` (T12659): a `--full` re-bind for a moved project
 * (same project id), or the identity check for a foreign project id. The
 * finding proposes that command, not a plain `nexus.analyze` that would
 * refuse the same mismatch again.
 *
 * @param coverage - Assessed graph coverage.
 * @returns The finding, or null.
 * @task T12659
 */
export function graphCoverageFinding(coverage: KnowledgeCoverage): KnowledgeRepairFinding | null {
  if (coverage.status === 'current') return null;
  const remedy = coverage.nextAction;
  const identityRemedy = remedy === NEXUS_IDENTITY_REMEDY_COMMAND;
  const rebindRemedy = Boolean(
    remedy?.startsWith('cleo nexus analyze ') && remedy.endsWith(' --full'),
  );
  return {
    id: `graph-coverage:${coverage.projectId}`,
    projectId: coverage.projectId,
    affectedRecordIds: [],
    description: coverage.reasons.join(' '),
    evidence: coverage.evidence,
    repairClass: 'agent-resolvable',
    state: coverage.status === 'failed' ? 'failed' : 'unresolved',
    proposedAction: identityRemedy
      ? {
          operation: 'doctor.project-identity.inspect',
          arguments: {},
          prerequisites: [
            `Run exactly: ${NEXUS_IDENTITY_REMEDY_COMMAND}`,
            'The stored graph names another project id; confirm which identity is correct before rebuilding.',
          ],
        }
      : {
          operation: 'nexus.analyze',
          arguments: rebindRemedy ? { full: true } : {},
          prerequisites: [
            ...(rebindRemedy ? [`Run exactly: ${remedy}`] : []),
            'Confirm the intended source root and repository inclusions.',
          ],
        },
    verification: ['Reassess graph revision, extraction outcomes, and source freshness.'],
    recovery: null,
  };
}

/** Keep the newest state of each receipt and show it on the finding it settles. */
function settleReceipts(result: KnowledgeDoctorResult): void {
  result.receipts = [...new Map(result.receipts.map((receipt) => [receipt.id, receipt])).values()];
  for (const receipt of result.receipts) {
    const finding = result.health.findings.find((entry) => entry.id === receipt.findingId);
    if (finding) {
      finding.state = receipt.state;
      finding.recovery = receipt.recovery;
    }
  }
}

/**
 * Apply every automatic repair the first assessment offers, each through `apply`
 * and each against a fresh assessment, since one repair changes the state the
 * next one guards. A refused repair is reported and the others still run; when
 * nothing could be applied, the first refusal is thrown.
 */
async function repairAutomatically(
  projectRoot: string,
  deadline: number,
  options: Pick<KnowledgeDoctorOptions, 'taskId' | 'decisionId'>,
  apply: (
    proposal: KnowledgeRepairProposal,
    report: KnowledgeDoctorResult,
  ) => Promise<KnowledgeRepairReceipt>,
  proposalId?: string,
): Promise<KnowledgeDoctorResult> {
  const assess = (scope: KnowledgeDoctorOptions, repairsOnly: boolean) =>
    assessKnowledge(
      projectRoot,
      { ...scope, dryRun: true, budgetMs: Math.max(0, deadline - Date.now()) },
      deadline,
      repairsOnly,
    );
  const result = await assess({ taskId: options.taskId, decisionId: options.decisionId }, false);
  result.dryRun = false;
  const withheldIds = new Set(result.withheld?.map((entry) => entry.proposalId));
  const offered = result.proposals.filter((proposal) => !withheldIds.has(proposal.id));
  const queue = offered.filter((proposal) => !proposalId || proposal.id === proposalId);
  if (offered.length > 0 && queue.length === 0)
    // @sync-invariant none:input-shape a pinned proposal id must name an assessed automatic repair
    throw new KnowledgeRepairError(
      'E_REPAIR_INPUT',
      '--proposal-id differs from the assessed proposal.',
    );
  const applied: KnowledgeRepairReceipt[] = [];
  let refusal: Error | undefined;
  let report = result;
  while (
    queue[0] &&
    report.health.coverage.maintenanceState !== 'pending' &&
    report.health.structure.status !== 'failed'
  ) {
    const { findingId } = queue[0];
    const proposal = report.proposals.find((entry) => entry.findingId === findingId);
    // An earlier repair can settle a later finding; then nothing is left to apply.
    if (proposal) {
      try {
        applied.push(await apply(proposal, report));
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        // Out of time, not refused: this repair stays in the queue and is reported as remaining.
        if (Date.now() >= deadline) break;
        refusal ??= error;
        result.withheld?.push({
          proposalId: proposal.id,
          findingId,
          reason: error.message,
          receipt: null,
        });
        const finding = result.health.findings.find((entry) => entry.id === findingId);
        if (finding) finding.state = 'failed';
      }
    }
    queue.shift();
    if (queue.length > 0) report = await assess({}, true);
  }
  if (refusal && applied.length === 0 && queue.length === 0) throw refusal;
  result.receipts.push(...applied);
  settleReceipts(result);
  const { coverage } = result.health;
  const unfinished = (result.withheld ?? [])
    .filter((entry) => !entry.receipt || entry.receipt.state === 'failed')
    .map((entry) => entry.reason);
  const command = 'cleo doctor knowledge --fix --actor <agent> --budget-ms 30000';
  if (queue.length > 0)
    unfinished.push(`${queue.length} automatic repair(s) remain; run ${command} to continue.`);
  // Too little time even to assess: the default budget would end the same way.
  if (coverage.maintenanceState === 'pending' && result.proposals.length === 0)
    coverage.nextAction = command;
  if (unfinished.length > 0) {
    coverage.maintenanceState = 'pending';
    coverage.nextAction = queue.length > 0 ? command : 'cleo doctor knowledge';
    coverage.reasons.push(...unfinished.filter((reason) => !coverage.reasons.includes(reason)));
  }
  return result;
}

/**
 * Apply every automatic knowledge repair through the durable prepare and apply
 * lifecycle, so each one leaves its own job, receipt and rollback.
 * @param projectRoot - Canonical project identity root.
 * @param actor - Stable repair caller recorded on every job.
 * @param deadlineAt - Absolute deadline shared by all repairs of this run.
 * @param options - Findings to include, and a proposal id that limits the run to one repair.
 * @returns The first assessment with every new receipt, what was withheld and why, and how many repairs remain.
 * @throws KnowledgeRepairError when nothing could be applied and a repair was refused.
 * @remarks A repair whose receipt was rolled back is withheld; the others still run.
 * @example
 * ```ts
 * const report = await fixKnowledge(projectRoot, 'agent-1', Date.now() + 30_000);
 * ```
 */
export async function fixKnowledge(
  projectRoot: string,
  actor: string,
  deadlineAt: number,
  options: Pick<KnowledgeDoctorOptions, 'taskId' | 'decisionId'> & { proposalId?: string } = {},
): Promise<KnowledgeDoctorResult> {
  return repairAutomatically(
    projectRoot,
    deadlineAt,
    options,
    async (proposal) => {
      const context = await createKnowledgeRepairInvocation(
        projectRoot,
        actor,
        proposal.id,
        deadlineAt,
      );
      try {
        const prepared = await prepareKnowledgeRepair(context, proposal);
        return await applyPreparedKnowledgeRepair(context, prepared.jobId);
      } finally {
        context.close();
      }
    },
    options.proposalId,
  );
}

/**
 * Assess project knowledge and optionally apply verified foreground repairs.
 * @param projectRoot - Canonical project identity root; source-root selection stays explicit.
 * @param options - Assessment budget, deterministic fix mode, sourced proposal, or receipt recovery.
 * @returns Separate health dimensions, actionable findings, proposals, and durable repair receipts.
 * @remarks Rollback conservatively checks the entire substantive project state, including unrelated later edits. Only `fix`, `proposal` and `rollback` write; every other call is a read. `fix` applies each automatic repair with its own receipt, withholds a rolled-back one and more than 25 confirmed stubs, and stops at the deadline.
 * @example
 * ```ts
 * const options = { fix: true, dryRun: true };
 * const report = await runKnowledgeDoctor(projectRoot, options);
 * ```
 */
export async function runKnowledgeDoctor(
  projectRoot: string,
  options: KnowledgeDoctorOptions = {},
): Promise<KnowledgeDoctorResult> {
  const deadline = Date.now() + Math.max(0, options.budgetMs ?? 2000);
  if (options.fix && !options.dryRun && !options.proposal && !options.rollback)
    return repairAutomatically(projectRoot, deadline, options, async (proposal, report) => {
      const repairModule = await loadSupersedeRepair();
      const db = getBrainNativeDb(projectRoot);
      if (!db)
        // @sync-invariant none:local-only an unavailable store refuses the repair before any write
        throw new KnowledgeRepairError('E_REPAIR_STORE', 'Project knowledge store is unavailable.');
      return applyProposal(db, proposal, report, projectRoot, repairModule);
    });
  return assessKnowledge(projectRoot, options, deadline);
}

/**
 * Run one assessment, or the sourced proposal or rollback in `options`.
 * `repairsOnly` skips the review-only scans, which no repair depends on, so the
 * assessments around each repair leave the budget to the repairs.
 */
async function assessKnowledge(
  projectRoot: string,
  options: KnowledgeDoctorOptions,
  deadline: number,
  repairsOnly = false,
): Promise<KnowledgeDoctorResult> {
  const coverage = await assessKnowledgeCoverage(
    projectRoot,
    undefined,
    Math.max(0, deadline - Date.now()),
  );
  const result: KnowledgeDoctorResult = {
    health: {
      coverage,
      structure: {
        status: 'unavailable',
        reasons: ['Knowledge record checks have not completed.'],
        evidence: [],
      },
      semantics: {
        status: 'unavailable',
        reasons: ['Semantic authority has not been assessed.'],
        evidence: [],
      },
      extraction: {
        status:
          coverage.status === 'failed'
            ? 'failed'
            : coverage.status === 'current'
              ? 'clean'
              : 'unavailable',
        reasons: [...coverage.reasons],
        evidence: coverage.evidence,
      },
      findings: [],
    },
    stateHash: '',
    proposals: [],
    receipts: [],
    withheld: [],
    dryRun: options.dryRun ?? false,
  };
  const defer = (reason: string): KnowledgeDoctorResult => {
    coverage.maintenanceState = 'pending';
    coverage.nextAction = 'cleo doctor knowledge';
    if (!coverage.reasons.includes(reason)) coverage.reasons.push(reason);
    return result;
  };
  if (coverage.maintenanceState === 'pending' || Date.now() >= deadline)
    return defer('Knowledge maintenance exceeded its budget; no automatic repair was applied.');
  try {
    await getBrainDb(projectRoot);
    await getNexusDb(projectRoot);
    const db = getBrainNativeDb(projectRoot);
    if (!db)
      throw new KnowledgeRepairError('E_REPAIR_STORE', 'Project knowledge store is unavailable.');
    if (Date.now() >= deadline)
      return defer('Knowledge record assessment was deferred by the maintenance budget.');
    const volume = db
      .prepare(
        'SELECT (SELECT COUNT(*) FROM main.brain_decisions) + (SELECT COUNT(*) FROM main.brain_observations) AS total',
      )
      .get();
    // A repair already under way is bounded by its deadline, not by this guard for default reads.
    if (
      !repairsOnly &&
      !options.proposal &&
      !options.rollback &&
      (options.budgetMs ?? 2000) <= 2000 &&
      typeof volume?.total === 'number' &&
      volume.total > 2000
    ) {
      if (coverage.status === 'current') coverage.status = 'partial';
      return defer(
        'More than 2000 knowledge records require explicit doctor assessment with a larger budget; bounded maintenance did not scan all records.',
      );
    }
    const state = readState(db);
    result.stateHash = hash(JSON.stringify(state));
    if (Date.now() >= deadline)
      return defer('Knowledge state assessment exceeded the maintenance budget.');
    const orphanFinding = scanBrainGraphOrphans(db);
    const structuralEvidence: KnowledgeEvidenceRef[] = orphanFinding
      ? [
          {
            id: 'brain_page_edges',
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'project',
          },
        ]
      : [];
    result.health.structure = {
      status: orphanFinding ? 'findings' : 'clean',
      reasons: orphanFinding
        ? [orphanFinding.description]
        : [
            'Canonical knowledge records are readable and every brain graph edge has both endpoints.',
          ],
      evidence: structuralEvidence,
    };
    if (orphanFinding)
      result.health.findings.push({
        id: `brain-orphan-edges:${coverage.projectId}`,
        projectId: coverage.projectId,
        affectedRecordIds: orphanFinding.sampleIds,
        description: orphanFinding.description,
        evidence: structuralEvidence,
        repairClass: 'agent-resolvable',
        state: 'unresolved',
        proposedAction: {
          operation: 'memory.backfill.run',
          arguments: { source: 'knowledge-doctor-orphan-review' },
          prerequisites: [
            'Capture a canonical backup before any graph repair.',
            'Select exact qualified nodeIds for source-backed missing endpoints; exclude unrelated dispatch traces and quarantined noise.',
            'Inspect staged candidate IDs and confirm each has an existing typed source record.',
            'Approve only the reviewed staged run with memory.backfill.approve; retain missing-source history as unresolved.',
          ],
        },
        verification: [
          'Rerun memory.doctor and verify both endpoints for reconstructed graph references.',
          'Preserve all historical edges; report any endpoints without backing records as unresolved.',
          'Retain the staged run ID for memory.backfill.rollback and verify only reviewed nodes were inserted.',
        ],
        recovery: null,
      });
    const repairModule = await loadSupersedeRepair();
    const history = readRepairHistory(db);
    const brokenLinks = repairModule.scanBrokenDecisionLinks(state.decisions);
    const questionableLinks = repairModule.scanQuestionableDecisionLinks(
      state.decisions,
      history.replaced,
    );
    const declaredReplacements = repairModule.scanDeclaredDecisionReplacements(
      state.decisions,
      history.released,
    );
    // Half the time left at most, so the review-only scans never cost the repairs their turn.
    const reviewUntil = repairsOnly ? 0 : Date.now() + Math.max(0, deadline - Date.now()) / 2;
    const observationEdges = repairModule.scanObservationSupersedeEdges(db, reviewUntil);
    const similarity = repairModule.scanSimilarityOnlyDecisionPairs(
      state.decisions,
      declaredReplacements,
      reviewUntil,
    );
    // Building and printing the report is outside the budget, so its size is capped.
    const similarityPairs = [...similarity.pairs]
      .sort((left, right) => right.score - left.score)
      .slice(0, MAX_LISTED_SIMILARITY_PAIRS);
    const partialScans = [
      ...(similarity.scanned < similarity.total
        ? [
            `Similarity check stopped at its time budget: scanned ${similarity.scanned} of ${similarity.total} current decisions. Run cleo doctor knowledge --budget-ms 30000 for the rest.`,
          ]
        : []),
      ...(observationEdges.scanned < observationEdges.total
        ? [
            `Observation edge check stopped at its time budget: scanned ${observationEdges.scanned} of ${observationEdges.total} supersedes targets. Run cleo doctor knowledge --budget-ms 30000 for the rest.`,
          ]
        : []),
    ];
    const emptySessionSummaries = repairModule.scanEmptySessionSummaryDuplicates(db);
    const mainBrain: MainBrainLinkScan = repairsOnly
      ? { links: [], undated: [] }
      : await readMainBrainLinks(repairModule);
    if (mainBrain.unread) partialScans.push(mainBrain.unread);
    const observationLinks = [
      { store: 'project', ...scanObservationLinks(repairModule, db) },
      { store: 'global', links: mainBrain.links, undated: mainBrain.undated },
    ];
    const brokenObservationLinks = observationLinks.filter((entry) => entry.links.length > 0);
    const undatedObservationLinks = observationLinks.filter((entry) => entry.undated.length > 0);
    const semanticReasons: string[] = [
      ...brokenLinks.map((item) => item.reason),
      ...questionableLinks.map((item) => item.reason),
      ...(declaredReplacements.length
        ? [
            `${declaredReplacements.length} current decision pair(s) declare replacement or amendment wording and require sourced agent resolution.`,
          ]
        : []),
      ...(similarityPairs.length
        ? [
            `${similarity.pairs.length} similarity-only current decision pair(s) flagged for review; never replaced automatically.${similarity.pairs.length > similarityPairs.length ? ` Only the ${similarityPairs.length} most similar are listed.` : ''}`,
          ]
        : []),
      ...(observationEdges.totalCurrentObservations > 0
        ? [
            `${observationEdges.totalCurrentObservations} current observation(s) sit on the older side of extractor-inferred supersedes edges; flagged for review and never retired automatically.`,
          ]
        : []),
      ...brokenObservationLinks.map(
        ({ store, links }) =>
          `${links.length} ${store} observation(s) are hidden as replaced, but their replacements loop or end in a missing row.`,
      ),
      ...undatedObservationLinks.map(
        ({ store, undated }) =>
          `${undated.length} ${store} observation(s) are replaced but have no end date.`,
      ),
    ];
    result.health.semantics = {
      status: semanticReasons.length ? 'findings' : 'unavailable',
      reasons: [
        ...partialScans,
        ...(semanticReasons.length
          ? semanticReasons
          : [
              'Explicit successor references checked; semantic reconciliation requires the calling agent.',
            ]),
      ],
      evidence: [],
    };
    const graphFinding = graphCoverageFinding(coverage);
    if (graphFinding) result.health.findings.push(graphFinding);
    const recordEvidence = (id: string): KnowledgeEvidenceRef => ({
      id,
      projectId: coverage.projectId,
      source: 'memory',
      revision: coverage.assessedRevision,
      precision: 'record',
    });
    /** List one automatic repair; `withheld` keeps --fix from applying it, never a caller. */
    const propose = (repair: {
      idPrefix: string;
      findingId: string;
      action: KnowledgeRepairAction;
      evidenceIds: readonly string[];
      affectedRecordIds: string[];
      description: string;
      verification: string[];
      withheld?: Pick<KnowledgeWithheldRepair, 'reason' | 'receipt'>;
    }): void => {
      const [first, ...rest] = repair.evidenceIds.map(recordEvidence);
      if (!first) return;
      const proposal: KnowledgeRepairProposal = {
        id: repair.idPrefix,
        findingId: repair.findingId,
        projectId: coverage.projectId,
        expectedRevision: coverage.assessedRevision,
        expectedStateHash: result.stateHash,
        action: repair.action,
        evidence: [first, ...rest],
      };
      // Use the same complete resource images that preparation guards. Retrieval
      // changes usage metadata outside readState; a fresh assessment must not
      // reuse the immutable pending job whose full-row preconditions are stale.
      proposal.id = `${repair.idPrefix}-${hash(
        JSON.stringify([
          proposal.projectId,
          proposal.expectedRevision,
          proposal.expectedStateHash,
          repairResources(db, proposal, projectRoot, repairModule),
        ]),
      ).slice(0, 24)}`;
      result.proposals.push(proposal);
      const previousAttempt = readReceipt(db, proposal.id)?.receipt;
      const failed = previousAttempt?.state === 'failed' ? previousAttempt : undefined;
      if (failed) result.receipts.push(failed);
      const withheld =
        repair.withheld ??
        (failed && failed.attempt >= 3
          ? {
              reason:
                'Automatic repair failed three times for unchanged source state; inspect the failed receipt before retrying.',
              receipt: failed,
            }
          : undefined);
      if (withheld)
        result.withheld?.push({
          proposalId: proposal.id,
          findingId: proposal.findingId,
          ...withheld,
        });
      result.health.findings.push({
        id: proposal.findingId,
        projectId: coverage.projectId,
        affectedRecordIds: repair.affectedRecordIds,
        description: repair.withheld
          ? `${repair.description} ${repair.withheld.reason}`
          : repair.description,
        evidence: proposal.evidence,
        repairClass: 'automatic',
        state: failed ? 'failed' : withheld ? 'unresolved' : 'pending',
        proposedAction: proposal.action,
        verification: repair.verification,
        recovery: null,
      });
    };
    /** Split records so a rolled-back repair is withheld without holding back the others. */
    const splitRolledBack = <T>(
      operation: string,
      items: readonly T[],
      idOf: (item: T) => string,
    ) => {
      const receiptOf = (item: T) => history.rolledBack.get(`${operation}:${idOf(item)}`);
      const held = items.filter((item) => receiptOf(item));
      const receipt = held[0] && receiptOf(held[0]);
      return [
        { items: items.filter((item) => !receiptOf(item)), suffix: '', withheld: undefined },
        {
          items: held,
          suffix: ':rolled-back',
          withheld: receipt && {
            reason: `Receipt ${receipt.id} was rolled back, so --fix skips this repair; to apply it again, submit the proposal with --prepare under a new id.`,
            receipt,
          },
        },
      ].filter((group) => group.items.length > 0);
    };
    const preview = pruneObservationStubs(db, false);
    if (preview.matched) {
      const stubIds = [...(preview.candidateIds ?? preview.sample.map((row) => row.id))];
      // The quarantine predicate takes every stub, so one rolled-back stub withholds it whole.
      const undone = splitRolledBack('knowledge.quarantine-stubs', stubIds, (id) => id).find(
        (group) => group.withheld,
      );
      propose({
        idPrefix: 'quarantine',
        findingId: `observation-stubs:${coverage.projectId}`,
        action: {
          operation: 'knowledge.quarantine-stubs',
          arguments: {},
          prerequisites: ['Only the existing narrow stub predicates may match.'],
        },
        evidenceIds: ['confirmed-observation-stubs'],
        affectedRecordIds: stubIds,
        description: `${preview.matched} confirmed content-free observation stubs.`,
        verification: [
          'All matched rows are retained with a quarantine timestamp and excluded from current retrieval.',
        ],
        withheld:
          undone?.withheld ??
          (preview.matched > 25
            ? {
                reason: 'More than 25 confirmed stubs require explicit proposal submission.',
                receipt: null,
              }
            : undefined),
      });
    }
    for (const group of splitRolledBack(
      'knowledge.repair-supersede-links',
      brokenLinks,
      (item) => item.decisionId,
    )) {
      const decisionIds = group.items.map((item) => item.decisionId);
      propose({
        idPrefix: 'supersede-links',
        findingId: `supersede-broken-links:${coverage.projectId}${group.suffix}`,
        action: {
          operation: 'knowledge.repair-supersede-links',
          arguments: { decisionIds },
          prerequisites: [
            'Only self-links, links to missing decisions, and missing backlinks are corrected.',
          ],
        },
        evidenceIds: decisionIds,
        affectedRecordIds: decisionIds,
        description: `${decisionIds.length} broken decision supersede link(s): ${group.items.map((item) => `${item.decisionId} (${item.kind})`).join(', ')}.`,
        verification: ['Only the broken columns change; the receipt restores every prior value.'],
        withheld: group.withheld,
      });
    }
    for (const group of splitRolledBack(
      'knowledge.merge-empty-session-summaries',
      emptySessionSummaries.links,
      (link) => link.id,
    )) {
      const survivorIds = [...new Set(group.items.map((link) => link.survivorId))].sort();
      propose({
        idPrefix: 'merge-session-summaries',
        findingId: `empty-session-summaries:${coverage.projectId}${group.suffix}`,
        action: {
          operation: 'knowledge.merge-empty-session-summaries',
          arguments: { links: repairModule.encodeObservationMergeLinks(group.items) },
          prerequisites: [
            'Only session summaries that say nothing, or are exact copies, are merged; a summary with content of its own is kept.',
          ],
        },
        evidenceIds: survivorIds,
        affectedRecordIds: [
          ...new Set(group.items.flatMap((link) => [link.id, link.survivorId])),
        ].sort(),
        description: `${group.items.length} duplicate empty session summaries can be merged into ${survivorIds.length} survivor(s) with a reversible receipt.`,
        verification: [
          'Every retired duplicate carries superseded_by and invalid_at pointing at its group survivor; rollback restores exact pre-merge images.',
        ],
        withheld: group.withheld,
      });
    }
    for (const link of questionableLinks) {
      result.health.findings.push({
        id: `supersede-questionable-link:${link.previousId}:${link.successorId}`,
        projectId: coverage.projectId,
        affectedRecordIds: [link.previousId, link.successorId],
        description: `${link.reason} Listed for review only; never changed automatically.`,
        evidence: [
          {
            id: link.previousId,
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'record',
          },
          {
            id: link.successorId,
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'record',
          },
        ],
        repairClass: 'agent-resolvable',
        state: 'unresolved',
        proposedAction: null,
        verification: [
          'Read both decisions. If the link is not a replacement, submit knowledge.repair-supersede-links with previousId, successorId and the caller-reviewed source fields of knowledge.supersede-decision; otherwise leave it.',
        ],
        recovery: null,
      });
    }
    const decisionsById = new Map(state.decisions.map((row) => [row.id, row]));
    for (const pair of declaredReplacements) {
      const previousRow = decisionsById.get(pair.previousId);
      const successorRow = decisionsById.get(pair.successorId);
      if (!previousRow || !successorRow) continue;
      result.health.findings.push({
        id: `supersede-declared:${pair.previousId}:${pair.successorId}`,
        projectId: coverage.projectId,
        affectedRecordIds: [pair.previousId, pair.successorId],
        description: `Current decision ${pair.successorId} says "${pair.excerpt}" while ${pair.previousId} is still current; supply verified source evidence for agent resolution.`,
        evidence: [
          {
            id: pair.previousId,
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'record',
            contentHash: hash(previousRow.decision),
          },
          {
            id: pair.successorId,
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'record',
            contentHash: hash(successorRow.decision),
            excerpt: pair.excerpt,
          },
        ],
        repairClass: 'agent-resolvable',
        state: 'unresolved',
        proposedAction: {
          operation: 'knowledge.supersede-decision',
          arguments: {
            previousId: pair.previousId,
            successorId: pair.successorId,
            authorityResolution: 'caller-reviewed',
            scope: coverage.projectId,
            previousContentHash: hash(previousRow.decision),
            successorContentHash: hash(successorRow.decision),
          },
          prerequisites: [
            ...(pair.successorAccepted
              ? []
              : [
                  `Successor ${pair.successorId} is not yet in accepted confirmation_state; confirm authority before superseding ${pair.previousId}.`,
                ]),
            'Calling agent must verify full replacement vs partial narrowing and supply verified source evidence (sourceId, sourcePolicyStatement, rationale, contentHash, excerpt).',
            'Submit via cleo doctor knowledge --prepare <proposal.json> --actor <agent> then --apply <jobId>; never applied automatically.',
          ],
        },
        verification: [
          'Verify successor is accepted, source hashes match, and superseded decision preserves historical text.',
        ],
        recovery: null,
      });
    }
    for (const pair of similarityPairs) {
      result.health.findings.push({
        id: `supersede-similarity:${pair.olderId}:${pair.newerId}`,
        projectId: coverage.projectId,
        affectedRecordIds: [pair.olderId, pair.newerId],
        description: `Similarity-only current decision pair (${pair.olderId}, ${pair.newerId}, overlap ${pair.score.toFixed(2)}) flagged for review only; never replaced automatically without an explicit source.`,
        evidence: [
          {
            id: pair.olderId,
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'record',
          },
          {
            id: pair.newerId,
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'record',
          },
        ],
        repairClass: 'agent-resolvable',
        state: 'unresolved',
        proposedAction: null,
        verification: [
          'Review both decisions; only submit knowledge.supersede-decision if an explicit external source authorizes replacement.',
        ],
        recovery: null,
      });
    }
    if (observationEdges.totalCurrentObservations > 0) {
      result.health.findings.push({
        id: `supersede-observation-edges:${coverage.projectId}`,
        projectId: coverage.projectId,
        affectedRecordIds: observationEdges.sampleIds,
        description: `${observationEdges.totalCurrentObservations} current observation(s) sit on the older side of extractor-inferred supersedes graph edges; flagged for review only and never retired automatically.`,
        evidence: [
          {
            id: 'brain_page_edges',
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'project',
          },
        ],
        repairClass: 'agent-resolvable',
        state: 'unresolved',
        proposedAction: null,
        verification: [
          'Extractor-inferred supersedes edges require explicit review before retiring any observation.',
        ],
        recovery: null,
      });
    }
    for (const { store, links } of brokenObservationLinks) {
      result.health.findings.push({
        id: `supersede-broken-observation-links:${store === 'global' ? store : coverage.projectId}`,
        projectId: coverage.projectId,
        affectedRecordIds: links.map((link) => link.id),
        description: `Observations in the ${store} store hidden as replaced, whose replacements loop or end in a missing row: ${links.map((link) => `${link.id} -> ${link.supersededBy}`).join(', ')}. Where the replacement is missing: ${repairModule.MISSING_SUCCESSOR_ADVICE}${store === 'global' ? ' Without an end date, another device may show the row as current; the choice "end" hides it there too.' : ''}`,
        evidence: [
          {
            id: 'brain_observations',
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'project',
          },
        ],
        repairClass: 'agent-resolvable',
        state: 'unresolved',
        proposedAction: null,
        verification: [
          `Read each row with cleo memory fetch <id>, choose for each, and preview: cleo doctor knowledge --scope ${store} --links "<id>=restore,<id>=end,<id>=<successor id>". Add --fix --actor <name> to apply.`,
        ],
        recovery: null,
      });
    }
    for (const { store, undated } of undatedObservationLinks) {
      const cap = repairModule.MAX_LISTED_UNDATED;
      const undatable = undated.filter((row) => row.endDate === null);
      const confirm = undatable.slice(0, cap).map((row) => `${row.id}=${row.supersededBy}`);
      result.health.findings.push({
        id: `supersede-undated-observations:${store === 'global' ? store : coverage.projectId}`,
        projectId: coverage.projectId,
        affectedRecordIds: undated.slice(0, cap).map((row) => row.id),
        description: `${undated.length} observation(s) of the ${store} store are replaced but have no end date${undated.length > cap ? ` (the first ${cap} are listed)` : ''}. They are hidden here, but another device may show them as current: an older CLEO release looks only at the end date${store === 'global' ? ', and sync drops a link to a missing row' : ''}.${undatable.length > 0 ? ` ${undatable.length} of them cannot be dated from the store, because a stored date cannot be read.` : ''}`,
        evidence: [
          {
            id: 'brain_observations',
            projectId: coverage.projectId,
            source: 'memory',
            revision: coverage.assessedRevision,
            precision: 'project',
          },
        ],
        repairClass: 'agent-resolvable',
        state: 'unresolved',
        proposedAction: null,
        verification: [
          `Preview: cleo doctor knowledge --scope ${store} --links "all=end-date". Each row gets the date its successor was created, or its own start if later, so every device writes the same. Add --fix --actor <name> to apply.`,
          ...(confirm.length > 0
            ? [
                `Rows that cannot be dated: name the successor each already has to end it at the time of the repair, on one device only: --links "${confirm.join(',')}".`,
              ]
            : []),
        ],
        recovery: null,
      });
    }
    if (options.decisionId && Date.now() < deadline) {
      const decision = await linkDecisionToCodeEvidence(projectRoot, options.decisionId);
      result.health.findings.push(...decision.findings);
      for (const link of decision.links)
        result.health.findings.push({
          id: `decision-link:${link.decisionId}:${link.targetId}`,
          projectId: coverage.projectId,
          affectedRecordIds: [
            link.decisionId,
            ...(link.taskId ? [link.taskId] : []),
            link.targetId,
          ],
          description: `Explicit ${link.precision}-level decision evidence can be reconciled through memory.code.link.`,
          evidence: link.evidence,
          repairClass: 'automatic',
          state: 'pending',
          proposedAction: {
            operation: 'memory.code.link',
            arguments: { memoryId: `decision:${link.decisionId}`, codeSymbol: link.targetId },
            prerequisites: [
              'The accepted decision, task evidence, target file, and graph generation must still match.',
            ],
          },
          verification: [
            'Read code links and inspect retained source, revision, generation, and precision metadata.',
          ],
          recovery: null,
        });
    }
    if (options.taskId && Date.now() < deadline) {
      const taskEvidence = await getTaskKnowledgeEvidence(
        options.taskId,
        projectRoot,
        coverage,
        deadline,
      );
      result.health.findings.push(...taskEvidence.findings);
      if (taskEvidence.files.length)
        result.health.findings.push({
          id: `live-evidence:${options.taskId}`,
          projectId: coverage.projectId,
          affectedRecordIds: [options.taskId],
          description:
            'Explicit task evidence is resolved live; no persistent backfill is required.',
          evidence: taskEvidence.files.flatMap((file) => file.evidence),
          repairClass: 'automatic',
          state: taskEvidence.findings.length ? 'unresolved' : 'repaired',
          proposedAction: null,
          verification: [
            'Footprints consume current task verification, commit references, and canonical attachments with file-level precision.',
          ],
          recovery: null,
        });
    }
    if (Date.now() >= deadline)
      return defer('Knowledge maintenance exceeded its budget; no automatic repair was applied.');
    if (options.dryRun) return result;
    if (options.rollback) result.receipts.push(rollback(db, options.rollback));
    else if (options.proposal)
      result.receipts.push(
        applyProposal(
          db,
          proposalSchema.parse(options.proposal),
          result,
          projectRoot,
          repairModule,
        ),
      );
    settleReceipts(result);
    return result;
  } catch (error) {
    if (error instanceof KnowledgeRepairError) throw error;
    const reason = `Knowledge diagnostics failed: ${error instanceof Error ? error.message : String(error)}`;
    result.health.structure = { status: 'failed', reasons: [reason], evidence: [] };
    result.health.coverage.status = 'failed';
    result.health.coverage.reasons.push(reason);
    return result;
  }
}
