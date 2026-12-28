/** Captured, durable preparation of optional projections after canonical docs storage. */
import { createHash, randomUUID } from 'node:crypto';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import {
  DOCS_PROJECTION_PROPOSAL_SCHEMA,
  DOCS_PROJECTION_RECEIPT_SCHEMA,
  type DocsProjectionCapture,
  type DocsProjectionOutcome,
  type DocsProjectionPreparation,
  type DocsProjectionProposal,
  type DocsProjectionReceipt,
  type DocsProjectionSource,
} from '@cleocode/contracts/operations/docs';
import { eq } from 'drizzle-orm';
import { loadProjectInfo } from '../config/registry.js';
import { boundedErrorMessage } from '../lib/error-message.js';
import {
  addGraphEdge,
  DOCUMENTS_EDGE_PROVENANCE,
  ensureLlmtxtNodeScoped,
  upsertGraphNode,
} from '../memory/graph-auto-populate.js';
import { generateProjectHash } from '../nexus/hash.js';
import { pushWarning } from '../output.js';
import { worktreeScope } from '../paths.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import { assertOperationWriteFence, DurableJobStore } from '../store/background-jobs.js';
import {
  bindOperationWriteFence,
  createOperationExecutionContext,
  observeOperation,
  trackBackgroundOp,
} from '../store/background-ops.js';
import { getConduitAttachmentVersion } from '../store/conduit-doc-history.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { getBrainAccessor } from '../store/memory-accessor.js';
import {
  conduitAttachments,
  conduitAttachmentVersions,
  conduitDocHeads,
} from '../store/schema/cleo-project/conduit.js';
import { getDb } from '../store/sqlite.js';
import { docsAttachments } from '../store/tasks-schema.js';
import { type DocRef, resolveDocRef } from './slug-rename.js';

/**
 * Capture a canonical project identity and one optional-maintenance deadline before storage.
 * @param projectRoot - Explicit root captured synchronously by the calling surface.
 * @param actor - Foreground caller provenance.
 * @param idempotencyKey - Immutable operation key; explicit resume reuses the prepared job identity.
 * @param budgetMs - Shared foreground budget, defaulting to two seconds.
 * @param startedAt - Dispatch time in milliseconds, including any lazy module loading.
 * @returns Captured scope or explicit missing coverage; no guessed project identity.
 * @throws RangeError when the caller supplies an invalid foreground budget.
 * @remarks The metadata read is read-only. Its elapsed time is charged to the same
 * deadline; slow filesystem I/O is not claimed to be synchronously preempted. Missing,
 * malformed or mismatched identity never prevents the independent canonical attachment write.
 * @example
 * ```ts
 * const captured = await captureDocumentProjection(root, actor, invocationId);
 * ```
 */
export async function captureDocumentProjection(
  projectRoot: string,
  actor: string,
  idempotencyKey: string,
  budgetMs = 2000,
  startedAt = Date.now(),
): Promise<DocsProjectionCapture> {
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 0)
    throw new RangeError('Document projection budget must be a nonnegative safe integer');
  const deadlineAt = Math.min(startedAt, Date.now()) + budgetMs;
  try {
    const info = await worktreeScope.run(
      { worktreeRoot: projectRoot, projectHash: generateProjectHash(projectRoot) },
      () => loadProjectInfo(projectRoot),
    );
    if (!info || typeof info.projectId !== 'string' || !info.projectId.trim()) {
      throw new Error('Canonical project-info lacks a stable projectId');
    }
    // T12557: identity is the projectId. A persisted `projectRoot` is a legacy,
    // path-derived value that goes stale on every move; it is never compared.
    const context = createOperationExecutionContext(
      {
        projectId: info.projectId,
        projectRoot,
        actor,
        operation: 'docs.projection',
        idempotencyKey,
      },
      { budgetMs, deadlineAt },
    );
    try {
      context.assertActive();
    } catch (error) {
      context.close();
      throw error;
    }
    return { status: 'ready', context };
  } catch (error) {
    return {
      status: 'unavailable',
      outcome: {
        projectId: null,
        projectRoot,
        status: 'failed',
        coverage: 'missing',
        deadlineAt,
        deadlineExceeded: Date.now() >= deadlineAt,
        diagnostics: [error instanceof Error ? error.message : String(error)],
      },
    };
  }
}

/** Load actual canonical evidence without changing it or admitting an executor. */
async function readProjectionProposal(
  context: OperationExecutionContext,
  captured: DocsProjectionSource,
): Promise<DocsProjectionProposal> {
  const root = context.identity.projectRoot;
  const attachments = createAttachmentStore();
  context.assertActive();
  const owners = await attachments.listByOwner(captured.ownerType, captured.ownerId, root);
  context.assertActive();
  const metadata = owners.find((entry) => entry.id === captured.attachmentId);
  if (!metadata || metadata.sha256 !== captured.sha256) {
    throw new Error('Document projection source or owner no longer matches canonical evidence');
  }
  if ('size' in metadata.attachment) context.consume({ bytes: metadata.attachment.size });
  const stored = await attachments.get(captured.sha256, root);
  context.assertActive();
  if (!stored || stored.metadata.id !== captured.attachmentId) {
    throw new Error('Document projection canonical bytes are unavailable');
  }
  if (createHash('sha256').update(stored.bytes).digest('hex') !== captured.sha256) {
    throw new Error('Document projection canonical bytes fail SHA-256 verification');
  }
  const extras = await attachments.getExtras(captured.attachmentId, root);
  context.assertActive();
  const proposal: DocsProjectionProposal = {
    version: 1,
    operation: 'docs.projection',
    identity: context.identity,
    source: captured,
    observation: {
      kind: 'doc-attachment',
      attachmentId: metadata.id,
      ownerId: captured.ownerId,
      addedAt: metadata.createdAt,
      ...(extras?.slug ? { slug: extras.slug } : {}),
      ...(extras?.type ? { type: extras.type } : {}),
    },
  };
  return proposal;
}

/**
 * Persist authentic optional work before an executor can be scheduled.
 *
 * @param context - Captured project, actor, retry identity and shared deadline.
 * @param source - Canonical attachment and owner to independently verify.
 * @returns Durable pending or coalesced job identity, never projection completion.
 * @throws Error - Missing/changed canonical evidence, cancellation, storage or retry conflict.
 * @remarks Canonical bytes are only read. The existing job store owns the atomic
 * proposal insertion and immutable retry check. No executor, embedding or model
 * starts here. An admitted synchronous store call cannot be timer-preempted;
 * committed preparation is returned with its actual deadline observation.
 * @example
 * ```ts
 * const pending = await prepareDocumentProjection(context, source);
 * // Inspect pending.jobId before explicitly resuming this domain operation.
 * ```
 */
export async function prepareDocumentProjection(
  context: OperationExecutionContext,
  source: DocsProjectionSource,
): Promise<DocsProjectionPreparation> {
  context.assertActive();
  if (context.identity.operation !== 'docs.projection') {
    throw new Error('Document projection requires its captured docs.projection operation');
  }
  const captured = Object.freeze({ ...source });
  if (!/^[a-f0-9]{64}$/.test(captured.sha256)) {
    throw new Error('Document projection requires a canonical SHA-256');
  }
  return worktreeScope.run(
    {
      worktreeRoot: context.identity.projectRoot,
      projectHash: generateProjectHash(context.identity.projectRoot),
      execution: context,
    },
    async () => {
      const root = context.identity.projectRoot;
      const proposal = await readProjectionProposal(context, captured);
      const proposalJson = JSON.stringify(DOCS_PROJECTION_PROPOSAL_SCHEMA.parse(proposal));
      context.consume({ bytes: Buffer.byteLength(proposalJson, 'utf8'), items: 1 });
      const db = await getDb(root);
      context.assertActive();
      const store = new DurableJobStore(db, {
        projectId: context.identity.projectId,
        actor: context.identity.actor,
      });
      const job = store.defer(randomUUID(), proposal.operation, Date.now(), {
        projectId: context.identity.projectId,
        idempotencyKey: context.identity.idempotencyKey,
        proposalJson,
      });
      return {
        jobId: job.id,
        proposalHash: createHash('sha256').update(proposalJson).digest('hex'),
        projectId: context.identity.projectId,
        projectRoot: root,
        jobStatus: job.status,
        deadlineAt: context.deadlineAt,
        deadlineExceeded: Date.now() >= context.deadlineAt,
      };
    },
  );
}

/** Verify actual domain records after writes or when inspecting a completed operation. */
async function verifyProjection(
  context: OperationExecutionContext,
  proposal: DocsProjectionProposal,
  receipt: DocsProjectionReceipt,
): Promise<void> {
  context.assertActive();
  if (receipt.sourceHash !== proposal.source.sha256) {
    // @sync-invariant none:input-shape a receipt for another source is refused before completion
    throw new Error('Document projection receipt names another source');
  }
  const accessor = await getBrainAccessor(context.identity.projectRoot);
  context.assertActive();
  const nodeId = `llmtxt:${proposal.source.sha256}`;
  const ownerId = `${proposal.source.ownerType}:${proposal.source.ownerId}`;
  // Legacy receipts (jobs completed before T13985) verify the observation they wrote.
  if (receipt.observationId !== undefined) {
    const observation = await accessor.getObservation(receipt.observationId);
    context.assertActive();
    if (
      !observation ||
      observation.narrative !== JSON.stringify(proposal.observation) ||
      observation.project !== context.identity.projectId ||
      observation.invalidAt !== null ||
      observation.expiredAt !== null
    ) {
      throw new Error('Document observation verification failed');
    }
  }
  if (receipt.documents === true) {
    const out = await accessor.getPageEdges(nodeId, 'out');
    context.assertActive();
    if (
      !out.some(
        (edge) =>
          edge.toId === ownerId &&
          edge.edgeType === 'documents' &&
          edge.provenance === DOCUMENTS_EDGE_PROVENANCE,
      )
    ) {
      // @sync-invariant none:local-only a missing link leaves the job unfinished; nothing is written
      throw new Error('Document link verification failed');
    }
  }
  if (receipt.graph === 'completed') {
    const node = await accessor.getPageNode(nodeId);
    context.assertActive();
    const edges = await accessor.getPageEdges(nodeId, 'in');
    context.assertActive();
    if (
      !node ||
      node.nodeType !== 'llmtxt' ||
      node.label !== proposal.source.label ||
      !edges.some(
        (edge) =>
          edge.fromId === ownerId &&
          edge.edgeType === 'embeds' &&
          edge.provenance === 'auto:docs-add',
      )
    ) {
      throw new Error('Document graph verification failed');
    }
  }
}

/**
 * Execute only the authentic supported document proposal using its original foreground scope.
 * @param context - Captured routing and shared lifetime; a resume may use a new caller lifetime.
 * @param jobId - Existing durable pending or explicitly expired job identity.
 * @returns Actual verified domain result after the existing job store records completion.
 * @throws Error on stale inputs, ownership, cancellation, unavailable workers or verification failure.
 * @remarks The graph writes (node, canonical `documents` edge, optional `embeds` edge) commit
 * separately and are idempotent; a lost acknowledgement leaves the job inspectable and requires
 * explicit resume after expiry. Since T13985 no "Doc attached" observation is written.
 * No uncertain worker write is replayed inline and no model is used. The receipt is not an
 * atomic cross-database repair guarantee. Synchronous SQLite is cooperatively guarded only.
 * @example
 * ```ts
 * const receipt = await resumeDocumentProjection(capturedContext, pending.jobId);
 * ```
 */
export async function resumeDocumentProjection(
  context: OperationExecutionContext,
  jobId: string,
): Promise<DocsProjectionReceipt> {
  context.assertActive();
  return worktreeScope.run(
    {
      worktreeRoot: context.identity.projectRoot,
      projectHash: generateProjectHash(context.identity.projectRoot),
      execution: context,
    },
    async () => {
      const db = await getDb(context.identity.projectRoot);
      context.assertActive();
      const store = new DurableJobStore(db, {
        projectId: context.identity.projectId,
        actor: context.identity.actor,
      });
      const job = store.get(jobId);
      if (
        !job?.proposalJson ||
        !job.proposalHash ||
        job.operation !== 'docs.projection' ||
        createHash('sha256').update(job.proposalJson).digest('hex') !== job.proposalHash
      ) {
        throw new Error('Document projection requires authentic persisted proposal bytes');
      }
      const proposal = DOCS_PROJECTION_PROPOSAL_SCHEMA.parse(JSON.parse(job.proposalJson));
      if (
        proposal.identity.projectId !== context.identity.projectId ||
        proposal.identity.projectRoot !== context.identity.projectRoot ||
        context.identity.operation !== proposal.operation ||
        proposal.identity.idempotencyKey !== context.identity.idempotencyKey
      ) {
        throw new Error('Document projection scope differs from the immutable proposal');
      }
      const actual = await readProjectionProposal(context, proposal.source);
      if (JSON.stringify(actual.observation) !== JSON.stringify(proposal.observation)) {
        throw new Error('Document projection source metadata changed after preparation');
      }
      if (job.status === 'complete') {
        const receipt = DOCS_PROJECTION_RECEIPT_SCHEMA.parse(job.result);
        await verifyProjection(context, proposal, receipt);
        return receipt;
      }
      context.assertActive();
      const lease = store.claim(job.id, Date.now());
      const execution = bindOperationWriteFence(context, {
        dbPath: resolveDualScopeDbPath('project', context.identity.projectRoot),
        proposalHash: job.proposalHash,
        lease,
      });
      return worktreeScope.run(
        {
          worktreeRoot: context.identity.projectRoot,
          projectHash: generateProjectHash(context.identity.projectRoot),
          execution,
        },
        async () => {
          execution.assertActive();
          store.checkpoint(
            job.id,
            JSON.stringify({ stage: 'graph', sourceHash: proposal.source.sha256 }),
            Date.now(),
          );
          const graph = await ensureLlmtxtNodeScoped(
            execution,
            proposal.source.sha256,
            `${proposal.source.ownerType}:${proposal.source.ownerId}`,
            proposal.source.label,
          );
          const receipt: DocsProjectionReceipt = {
            version: 1,
            sourceHash: proposal.source.sha256,
            graph: graph.status,
            documents: true,
            verifiedAt: new Date().toISOString(),
            actor: context.identity.actor,
          };
          await verifyProjection(execution, proposal, receipt);
          const finalSource = await readProjectionProposal(execution, proposal.source);
          if (JSON.stringify(finalSource.observation) !== JSON.stringify(proposal.observation)) {
            throw new Error('Document source changed before completion');
          }
          execution.assertActive();
          // Finalization uses the existing store transaction. The earlier domain commits
          // remain separately inspectable if ownership/cancellation blocks finalization.
          assertOperationWriteFence(db, execution);
          store.complete(job.id, receipt, Date.now());
          return receipt;
        },
      );
    },
  );
}

/**
 * Prepare authentic optional work and observe its execution within one shared budget.
 * @param context - Context captured before canonical attachment storage or other awaits.
 * @param source - The accepted canonical attachment, preserved on every optional failure.
 * @returns Explicit completion, durable pending identity, or a diagnostic with missing preparation.
 * @remarks A timeout ends observation, not arbitrary work. The hardcoded domain executor
 * guards later handles and writes; teardown cancellation reaches its worker. No model starts.
 * @example
 * ```ts
 * const projection = await projectDocumentAttachment(context, acceptedSource);
 * ```
 */
export async function projectDocumentAttachment(
  context: OperationExecutionContext,
  source: DocsProjectionSource,
): Promise<DocsProjectionOutcome> {
  let prepared: DocsProjectionPreparation | undefined;
  const work = (async () => {
    prepared = await prepareDocumentProjection(context, source);
    context.assertActive();
    return resumeDocumentProjection(context, prepared.jobId);
  })();
  trackBackgroundOp(work);
  const observed = await observeOperation(context, work);
  const base = {
    projectId: context.identity.projectId,
    projectRoot: context.identity.projectRoot,
    deadlineAt: context.deadlineAt,
    deadlineExceeded: observed.deadlineExceeded,
    ...(prepared
      ? {
          jobId: prepared.jobId,
        }
      : {}),
  };
  if (observed.settled && observed.success)
    return {
      ...base,
      status: 'completed',
      coverage: 'current',
      receipt: observed.value,
      diagnostics: [],
    };
  const diagnostics: string[] = [];
  if (observed.settled) {
    // Preserve nested SQLite diagnostics without allowing cyclic causes to loop.
    let error: Error | undefined = observed.error;
    for (let depth = 0; error && depth < 16; depth++) {
      diagnostics.push(error.message);
      error = error.cause instanceof Error ? error.cause : undefined;
    }
  } else {
    diagnostics.push(
      `Foreground observation ended (${observed.reason}); underlying outcome remains unresolved`,
    );
  }
  if (!prepared)
    diagnostics.push(
      'No durable pending identity was observed; inspect the accepted attachment before retrying',
    );
  return {
    ...base,
    status: observed.settled ? 'failed' : 'pending',
    coverage: prepared ? (observed.settled ? 'failed' : 'partial') : 'missing',
    diagnostics,
  };
}

/** Provenance of the `llmtxt --supersedes--> llmtxt` edge from a document version to the one it replaced. */
const DOCUMENT_VERSION_PROVENANCE = 'docs-version';

/** The content the doc held before its current bytes, from its version history. */
async function priorContentHash(projectRoot: string, ref: DocRef): Promise<string | undefined> {
  if (ref.headVersionUid === null) return undefined;
  const head = await getConduitAttachmentVersion(projectRoot, ref.headVersionUid);
  // Bytes no version records (a binary update) are newer than the head.
  if (!head || head.contentHash !== ref.sha256) return head?.contentHash;
  if (!head.parentVersionUid) return undefined;
  return (await getConduitAttachmentVersion(projectRoot, head.parentVersionUid))?.contentHash;
}

/** Whether another doc that is not superseded still has these bytes as its current version. */
async function isCurrentElsewhere(
  projectRoot: string,
  sha256: string,
  slug: string,
): Promise<boolean> {
  const db = await getDb(projectRoot);
  const heads = await db
    .select({ slug: conduitAttachments.slug, status: conduitAttachments.lifecycleStatus })
    .from(conduitDocHeads)
    .innerJoin(conduitAttachments, eq(conduitAttachments.uid, conduitDocHeads.attachmentUid))
    .innerJoin(
      conduitAttachmentVersions,
      eq(conduitAttachmentVersions.uid, conduitDocHeads.headVersionUid),
    )
    .where(eq(conduitAttachmentVersions.contentHash, sha256))
    .all();
  const rows = await db
    .select({ slug: docsAttachments.slug, status: docsAttachments.lifecycleStatus })
    .from(docsAttachments)
    .where(eq(docsAttachments.sha256, sha256))
    .all();
  return [...heads, ...rows].some(
    (doc) => doc.slug !== null && doc.slug !== slug && doc.status !== 'superseded',
  );
}

/** Write the current version's `supersedes` edge, and drop such an edge onto it when it is live. */
async function linkReplacedVersion(
  projectRoot: string,
  ref: DocRef,
  replacedSha256: string | undefined,
): Promise<void> {
  const nodeId = `llmtxt:${ref.sha256}`;
  const ensureNode = (sha256: string): Promise<void> =>
    upsertGraphNode(
      projectRoot,
      `llmtxt:${sha256}`,
      'llmtxt',
      ref.slug,
      0.8,
      sha256,
      { sha256 },
      undefined,
      { explicit: true, ifAbsent: true },
    );
  await ensureNode(ref.sha256);
  if (ref.ownRow.lifecycleStatus !== 'superseded') {
    // A doc that returned to earlier bytes: they are current again, not replaced.
    const accessor = await getBrainAccessor(projectRoot);
    for (const edge of await accessor.getPageEdges(nodeId, 'in')) {
      if (edge.edgeType === 'supersedes' && edge.provenance === DOCUMENT_VERSION_PROVENANCE)
        await accessor.removePageEdge(edge.fromId, nodeId, 'supersedes');
    }
  }
  const replaced =
    replacedSha256 !== undefined && replacedSha256 !== ref.sha256
      ? replacedSha256
      : await priorContentHash(projectRoot, ref);
  if (replaced === undefined || replaced === ref.sha256) return;
  if (await isCurrentElsewhere(projectRoot, replaced, ref.slug)) return;
  await ensureNode(replaced);
  await addGraphEdge(
    projectRoot,
    nodeId,
    `llmtxt:${replaced}`,
    'supersedes',
    1,
    DOCUMENT_VERSION_PROVENANCE,
    undefined,
    { explicit: true },
  );
}

/**
 * Project a doc's current version into the graph after a committed `docs update` or
 * `docs supersede` (T16080): its node, a `documents` edge per owner, and a `supersedes`
 * edge to the version it replaced, whose own node and edges stay.
 *
 * @param projectRoot - Absolute project root.
 * @param version - The doc's slug, the writer, and the content hash it replaced. Without
 *   the hash the replaced version is read from the doc's version history.
 * @returns Nothing. A failure never throws: the document is already saved, so it is
 *   reported as a `W_DOC_GRAPH_PROJECTION_FAILED` warning on the reply.
 * @remarks Idempotent: only missing owner links are projected, so the same command run
 * again finishes a failed projection.
 * @example
 * ```ts
 * await projectDocumentVersion(root, { slug: 'my-spec', actor: 'human', replacedSha256 });
 * ```
 * @task T16080
 */
export async function projectDocumentVersion(
  projectRoot: string,
  version: { readonly slug: string; readonly actor: string; readonly replacedSha256?: string },
): Promise<void> {
  const failures: string[] = [];
  try {
    const ref = await resolveDocRef(projectRoot, version.slug, { quiet: true });
    if (!ref) return;
    try {
      await linkReplacedVersion(projectRoot, ref, version.replacedSha256);
    } catch (error) {
      failures.push(boundedErrorMessage(error));
    }
    const accessor = await getBrainAccessor(projectRoot);
    const linked = new Set(
      (await accessor.getPageEdges(`llmtxt:${ref.sha256}`, 'out'))
        .filter((edge) => edge.edgeType === 'documents')
        .map((edge) => edge.toId),
    );
    for (const owner of await createAttachmentStore().listRefs(ref.ownRow.id, projectRoot)) {
      const ownerNode = `${owner.ownerType}:${owner.ownerId}`;
      if (linked.has(ownerNode)) continue;
      const capture = await captureDocumentProjection(projectRoot, version.actor, randomUUID());
      if (capture.status === 'unavailable') {
        failures.push(...capture.outcome.diagnostics);
        break;
      }
      try {
        if (ref.ownRow.sha256 !== ref.sha256) {
          // The head's bytes are another doc's row, so no attachment binds them to this owner.
          await ensureLlmtxtNodeScoped(capture.context, ref.sha256, ownerNode, ref.slug);
          continue;
        }
        const outcome = await projectDocumentAttachment(capture.context, {
          attachmentId: ref.ownRow.id,
          sha256: ref.sha256,
          ownerId: owner.ownerId,
          ownerType: owner.ownerType,
          label: ref.slug,
        });
        if (outcome.status !== 'completed')
          failures.push(
            `${ownerNode} ${outcome.status}${outcome.jobId ? ` (job ${outcome.jobId})` : ''}: ${outcome.diagnostics.join('; ')}`,
          );
      } finally {
        capture.context.close();
      }
    }
  } catch (error) {
    failures.push(boundedErrorMessage(error));
  }
  if (failures.length === 0) return;
  pushWarning({
    // @sync-invariant none:input-shape the warning only reports a graph projection that did not finish; the document write is committed and nothing is rejected
    code: 'W_DOC_GRAPH_PROJECTION_FAILED',
    message:
      `doc '${version.slug}' is saved, but its graph node and links are incomplete: ${failures.join(' | ')}. ` +
      'Run the same command again to finish them.',
  });
}
