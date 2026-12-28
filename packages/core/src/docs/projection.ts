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
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import { getBrainAccessor } from '../store/memory-accessor.js';
import { conduitAttachmentVersions } from '../store/schema/cleo-project/conduit.js';
import { getDb } from '../store/sqlite.js';
import { type DocRef, listDocRefs, resolveDocRef } from './slug-rename.js';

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

/** Provenance of the `supersedes` edges between document versions, newer to older. */
const DOCUMENT_VERSION_PROVENANCE = 'docs-version';

/**
 * Make the `supersedes` edges onto a doc's versions, and onto the docs it replaced, match
 * the store: content is replaced by what followed it on the way to a doc's head and by the
 * successor of a superseded doc, and content a live doc still holds is not replaced.
 *
 * @returns Whether the store records which version the doc's current bytes replaced.
 */
async function matchReplacedVersions(projectRoot: string, ref: DocRef): Promise<boolean> {
  const docs = await listDocRefs(projectRoot);
  const db = await getDb(projectRoot);
  const versions = await db
    .select({
      uid: conduitAttachmentVersions.uid,
      docUid: conduitAttachmentVersions.attachmentUid,
      parentUid: conduitAttachmentVersions.parentVersionUid,
      sha256: conduitAttachmentVersions.contentHash,
    })
    .from(conduitAttachmentVersions)
    .all();
  const versionOf = new Map(versions.map((version) => [version.uid, version]));
  const current = new Map(
    docs.flatMap((doc) => [
      [doc.docUid, doc.sha256] as const,
      ...(doc.ownRow.slug === doc.slug ? [[doc.ownRow.id, doc.sha256] as const] : []),
    ]),
  );
  const live = new Set<string>();
  const replacedBy = new Map<string, Set<string>>();
  const replace = (older: string, newer: string): void => {
    if (older === newer) return;
    replacedBy.set(older, (replacedBy.get(older) ?? new Set<string>()).add(newer));
  };
  const own = versions.filter((version) => ref.docUid && version.docUid === ref.docUid);
  const involved = new Set([ref.sha256, ...own.map((version) => version.sha256)]);
  for (const doc of docs) {
    const seen = new Set<string>();
    let version = doc.headVersionUid ? versionOf.get(doc.headVersionUid) : undefined;
    while (version?.parentUid && !seen.has(version.parentUid)) {
      seen.add(version.parentUid);
      const parent: (typeof versions)[number] | undefined = versionOf.get(version.parentUid);
      if (parent) replace(parent.sha256, version.sha256);
      version = parent;
    }
    if (doc.meta.lifecycleStatus !== 'superseded') {
      live.add(doc.sha256);
      continue;
    }
    const { supersededByUid } = doc.meta;
    const successor =
      (supersededByUid ? current.get(supersededByUid) : undefined) ??
      (doc.ownRow.supersededBy ? current.get(doc.ownRow.supersededBy) : undefined);
    if (successor) replace(doc.sha256, successor);
    if (successor === ref.sha256) involved.add(doc.sha256);
  }

  const accessor = await getBrainAccessor(projectRoot);
  const ensureNode = async (sha256: string): Promise<string> => {
    const nodeId = `llmtxt:${sha256}`;
    const write = { explicit: true, ifAbsent: true };
    await upsertGraphNode(
      projectRoot,
      nodeId,
      'llmtxt',
      ref.slug,
      0.8,
      sha256,
      { sha256 },
      undefined,
      write,
    );
    return nodeId;
  };
  await ensureNode(ref.sha256);
  for (const older of involved) {
    const wanted = new Set<string>();
    for (const newer of live.has(older) ? [] : (replacedBy.get(older) ?? [])) {
      const from = await ensureNode(newer);
      const to = await ensureNode(older);
      const provenance = DOCUMENT_VERSION_PROVENANCE;
      await addGraphEdge(projectRoot, from, to, 'supersedes', 1, provenance, undefined, {
        explicit: true,
      });
      wanted.add(from);
    }
    for (const edge of await accessor.getPageEdges(`llmtxt:${older}`, 'in')) {
      if (
        edge.edgeType === 'supersedes' &&
        edge.provenance === DOCUMENT_VERSION_PROVENANCE &&
        !wanted.has(edge.fromId)
      )
        await accessor.removePageEdge(edge.fromId, edge.toId, 'supersedes');
    }
  }
  return ref.docUid
    ? own.some((version) => version.sha256 === ref.sha256)
    : ref.ownRow.docVersion === 1;
}

/**
 * Project a doc's current version into the graph after a committed `docs update` or
 * `docs supersede` (T16080): its node, the owner edges `docs add` writes, and the
 * `supersedes` edges the store's version history and successors call for.
 *
 * @param projectRoot - Absolute project root.
 * @param slug - The doc whose current version is projected (live slug or alias).
 * @param actor - The writer, recorded on the projection job.
 * @returns Nothing. A failure never throws, since the document is already saved: it is a
 *   `W_DOC_GRAPH_PROJECTION_FAILED` warning on the reply.
 * @remarks Everything is worked out from the store, so running it again always reaches
 * the same graph. A binary update records no version: its replaced version is unknown, and
 * a `W_DOC_REPLACED_VERSION_UNKNOWN` warning says so instead of an edge that guesses.
 * @example
 * ```ts
 * await projectDocumentVersion(root, 'my-spec', 'human');
 * ```
 * @task T16080
 */
export async function projectDocumentVersion(
  projectRoot: string,
  slug: string,
  actor: string,
): Promise<void> {
  const failures: string[] = [];
  try {
    const ref = await resolveDocRef(projectRoot, slug, { quiet: true });
    if (!ref) return;
    try {
      if (!(await matchReplacedVersions(projectRoot, ref)))
        pushWarning({
          // @sync-invariant none:input-shape the warning only says a replaced version is not recorded; nothing is rejected
          code: 'W_DOC_REPLACED_VERSION_UNKNOWN',
          message: `doc '${ref.slug}' has no version record for its current bytes (a binary update records none), so the version they replaced is not marked in the graph.`,
        });
    } catch (error) {
      failures.push(boundedErrorMessage(error));
    }
    const nodeId = `llmtxt:${ref.sha256}`;
    const edges = await (await getBrainAccessor(projectRoot)).getPageEdges(nodeId);
    for (const owner of await createAttachmentStore().listRefs(ref.ownRow.id, projectRoot)) {
      const ownerNode = `${owner.ownerType}:${owner.ownerId}`;
      // Both edges, or a run that failed between them would never be finished.
      if (
        edges.some((edge) => edge.edgeType === 'documents' && edge.toId === ownerNode) &&
        edges.some((edge) => edge.edgeType === 'embeds' && edge.fromId === ownerNode)
      )
        continue;
      const capture = await captureDocumentProjection(projectRoot, actor, randomUUID());
      if (capture.status === 'unavailable') {
        failures.push(...capture.outcome.diagnostics);
        break;
      }
      try {
        if (ref.ownRow.sha256 !== ref.sha256) {
          // The head's bytes are another row, so no attachment binds them to this owner.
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
          failures.push(`${ownerNode} ${outcome.status}: ${outcome.diagnostics.join('; ')}`);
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
      `doc '${slug}' is saved, but its graph node and links are incomplete: ${failures.join(' | ')}. ` +
      'Run the same command again to finish them.',
  });
}
