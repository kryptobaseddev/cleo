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
import { and, eq, inArray } from 'drizzle-orm';
import { loadProjectInfo, resolveCleoConfig } from '../config/registry.js';
import { boundedErrorMessage } from '../lib/error-message.js';
import {
  DOCUMENTS_EDGE_PROVENANCE,
  ensureLlmtxtNodeScoped,
  writeGraphBatch,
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
import { getBrainDb } from '../store/memory-sqlite.js';
import { isYieldedDocSlug } from '../store/row-identity.js';
import {
  conduitAttachments,
  conduitAttachmentVersions,
} from '../store/schema/cleo-project/conduit.js';
import { brainPageEdges } from '../store/schema/memory-schema.js';
import { getDb } from '../store/sqlite.js';
import { docsAttachments } from '../store/tasks-schema.js';
import { type DocRef, resolveDocRef, supersessionSlugs } from './slug-rename.js';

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

/** Whether the store tells which version the doc's current bytes replaced, if they did. */
async function recordsReplacedVersion(projectRoot: string, ref: DocRef): Promise<boolean> {
  if (ref.ownRow.docVersion === 1) return true;
  if (!ref.headVersionUid) return false;
  const head = await getConduitAttachmentVersion(projectRoot, ref.headVersionUid);
  return head?.contentHash === ref.sha256 && head.parentVersionUid !== null;
}

/**
 * Make the `supersedes` edges onto a doc's versions, and onto the docs it replaced, match
 * the store. Content is replaced by what followed its last occurrence on the way to a doc's
 * head, and by the successor of a superseded doc. Content a live doc holds is not replaced.
 * Only docs that share this content are read, and only differences are written.
 */
async function matchReplacedVersions(
  context: OperationExecutionContext,
  ref: DocRef,
): Promise<void> {
  const { projectRoot } = context.identity;
  const db = await getDb(projectRoot);
  const docs = new Map([[ref.slug, ref]]);
  const load = async (rows: ReadonlyArray<{ slug: string | null }>): Promise<void> => {
    for (const { slug } of rows) {
      if (slug === null || docs.has(slug)) continue;
      const doc = await resolveDocRef(projectRoot, slug, { quiet: true });
      if (doc && !isYieldedDocSlug(doc.slug, doc.ownRow.uid)) docs.set(doc.slug, doc);
    }
  };
  const versionsOf = async (refs: Iterable<DocRef>) =>
    db
      .select({
        uid: conduitAttachmentVersions.uid,
        parentUid: conduitAttachmentVersions.parentVersionUid,
        sha256: conduitAttachmentVersions.contentHash,
      })
      .from(conduitAttachmentVersions)
      .where(
        inArray(
          conduitAttachmentVersions.attachmentUid,
          Array.from(refs).flatMap((doc) => doc.docUid ?? []),
        ),
      )
      .all();

  // The docs this one replaced, then every doc that holds or held the content involved.
  if (ref.docUid)
    await load(
      await db
        .select({ slug: conduitAttachments.slug })
        .from(conduitAttachments)
        .where(eq(conduitAttachments.supersededByUid, ref.docUid))
        .all(),
    );
  await load(
    await db
      .select({ slug: docsAttachments.slug })
      .from(docsAttachments)
      .where(eq(docsAttachments.supersededBy, ref.ownRow.id))
      .all(),
  );
  const involved = new Set([
    ...Array.from(docs.values(), (doc) => doc.sha256),
    ...(await versionsOf([ref])).map((version) => version.sha256),
  ]);
  await load(
    await db
      .selectDistinct({ slug: conduitAttachments.slug })
      .from(conduitAttachmentVersions)
      .innerJoin(
        conduitAttachments,
        eq(conduitAttachments.uid, conduitAttachmentVersions.attachmentUid),
      )
      .where(inArray(conduitAttachmentVersions.contentHash, [...involved]))
      .all(),
  );
  await load(
    await db
      .select({ slug: docsAttachments.slug })
      .from(docsAttachments)
      .where(inArray(docsAttachments.sha256, [...involved]))
      .all(),
  );

  const versionOf = new Map(
    (await versionsOf(docs.values())).map((version) => [version.uid, version]),
  );
  const live = new Set<string>();
  const slugOf = new Map<string, string>();
  const replacedBy = new Map<string, Set<string>>();
  const replace = (older: string, newer: string): void => {
    if (older === newer) return;
    replacedBy.set(older, (replacedBy.get(older) ?? new Set<string>()).add(newer));
  };
  const name = (sha256: string, slug: string): void => {
    if (!slugOf.has(sha256)) slugOf.set(sha256, slug);
  };
  for (const doc of docs.values()) {
    if (doc.meta.lifecycleStatus !== 'superseded') {
      live.add(doc.sha256);
      slugOf.set(doc.sha256, doc.slug);
      continue;
    }
    name(doc.sha256, doc.slug);
    const { supersededBy } = await supersessionSlugs(projectRoot, doc);
    const successor =
      supersededBy && (await resolveDocRef(projectRoot, supersededBy, { quiet: true }));
    if (!successor) continue;
    replace(doc.sha256, successor.sha256);
    name(successor.sha256, successor.slug);
  }
  for (const doc of docs.values()) {
    let version = doc.headVersionUid ? versionOf.get(doc.headVersionUid) : undefined;
    const visited = new Set<string>();
    const followed = new Set(version ? [version.sha256] : []);
    while (version) {
      name(version.sha256, doc.slug);
      const { parentUid }: { parentUid: string | null } = version;
      if (!parentUid || visited.has(parentUid)) break;
      visited.add(parentUid);
      const parent = versionOf.get(parentUid);
      if (parent && !followed.has(parent.sha256)) {
        followed.add(parent.sha256);
        replace(parent.sha256, version.sha256);
      }
      version = parent;
    }
  }

  const nodeOf = (sha256: string): string => `llmtxt:${sha256}`;
  const existing = await (await getBrainDb(projectRoot))
    .select()
    .from(brainPageEdges)
    .where(
      and(
        eq(brainPageEdges.edgeType, 'supersedes'),
        inArray(brainPageEdges.toId, Array.from(involved, nodeOf)),
      ),
    )
    .all();
  const accessor = await getBrainAccessor(projectRoot);
  const nodes = new Set((await accessor.getPageNode(nodeOf(ref.sha256))) ? [] : [ref.sha256]);
  const missing: Parameters<typeof writeGraphBatch>[2][number][] = [];
  const stale = new Set(existing.filter((e) => e.provenance === DOCUMENT_VERSION_PROVENANCE));
  for (const older of involved) {
    if (live.has(older)) continue;
    for (const newer of replacedBy.get(older) ?? []) {
      const [fromId, toId] = [nodeOf(newer), nodeOf(older)];
      const found = existing.find((edge) => edge.fromId === fromId && edge.toId === toId);
      if (found) {
        stale.delete(found);
        continue;
      }
      nodes.add(newer).add(older);
      const provenance = DOCUMENT_VERSION_PROVENANCE;
      missing.push({ fromId, toId, edgeType: 'supersedes', provenance });
    }
  }
  context.assertActive();
  await writeGraphBatch(
    projectRoot,
    Array.from(nodes, (sha256) => ({
      id: nodeOf(sha256),
      nodeType: 'llmtxt' as const,
      label: slugOf.get(sha256) ?? ref.slug,
      qualityScore: 0.8,
    })),
    missing,
  );
  for (const edge of stale) {
    context.assertActive();
    await accessor.removePageEdge(edge.fromId, edge.toId, 'supersedes');
  }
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
 * the same graph, and writes nothing once it is there. When the store does not record which
 * version was replaced, a `W_DOC_REPLACED_VERSION_UNKNOWN` warning says so.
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
  const failures = new Set<string>();
  /** Run one step under its own captured deadline; its failure never stops the next. */
  const attempt = async (
    step: (context: OperationExecutionContext) => Promise<void>,
  ): Promise<void> => {
    const capture = await captureDocumentProjection(projectRoot, actor, randomUUID());
    if (capture.status === 'unavailable') {
      for (const diagnostic of capture.outcome.diagnostics) failures.add(diagnostic);
      return;
    }
    try {
      await step(capture.context);
    } catch (error) {
      failures.add(boundedErrorMessage(error));
    } finally {
      capture.context.close();
    }
  };
  try {
    const ref = await resolveDocRef(projectRoot, slug, { quiet: true });
    if (!ref) return;
    if (!(await recordsReplacedVersion(projectRoot, ref)))
      pushWarning({
        // @sync-invariant none:input-shape the warning only says a replaced version is not recorded; nothing is rejected
        code: 'W_DOC_REPLACED_VERSION_UNKNOWN',
        message:
          `the store does not record which version the current bytes of doc '${ref.slug}' replaced, so that version is not marked as replaced in the graph ` +
          '(updates made before version history, and earlier updates of binary files, are not recorded).',
      });
    const { brain } = await resolveCleoConfig({ scope: 'merged', projectRoot });
    const embeds = !(
      typeof brain === 'object' &&
      brain !== null &&
      'autoCapture' in brain &&
      brain.autoCapture === false
    );
    const nodeId = `llmtxt:${ref.sha256}`;
    const edges = await (await getBrainAccessor(projectRoot)).getPageEdges(nodeId);
    for (const owner of await createAttachmentStore().listRefs(ref.ownRow.id, projectRoot)) {
      const ownerNode = `${owner.ownerType}:${owner.ownerId}`;
      // Every edge the projection writes, or a run that failed between them stays unfinished.
      if (
        edges.some((edge) => edge.edgeType === 'documents' && edge.toId === ownerNode) &&
        (!embeds || edges.some((edge) => edge.edgeType === 'embeds' && edge.fromId === ownerNode))
      )
        continue;
      await attempt(async (context) => {
        if (ref.ownRow.sha256 !== ref.sha256) {
          // The head's bytes are another row, so no attachment binds them to this owner.
          await ensureLlmtxtNodeScoped(context, ref.sha256, ownerNode, ref.slug);
          return;
        }
        const outcome = await projectDocumentAttachment(context, {
          attachmentId: ref.ownRow.id,
          sha256: ref.sha256,
          ownerId: owner.ownerId,
          ownerType: owner.ownerType,
          label: ref.slug,
        });
        if (outcome.status !== 'completed')
          failures.add(`${ownerNode} ${outcome.status}: ${outcome.diagnostics.join('; ')}`);
      });
    }
    await attempt((context) => matchReplacedVersions(context, ref));
  } catch (error) {
    failures.add(boundedErrorMessage(error));
  }
  if (failures.size === 0) return;
  pushWarning({
    // @sync-invariant none:input-shape the warning only reports a graph projection that did not finish; the document write is committed and nothing is rejected
    code: 'W_DOC_GRAPH_PROJECTION_FAILED',
    message:
      `doc '${slug}' is saved, but its graph node and links are incomplete: ${[...failures].join(' | ')}. ` +
      'Run the same command again to finish them.',
  });
}

/**
 * Take an owner's links to a removed document out of the graph, after the store dropped the
 * owner's ref (T16080): the `documents` edge and the `embeds` edge `docs add` paired with it.
 *
 * @param cwd - Project root, or undefined for the current project.
 * @param owner - The owner whose ref was removed.
 * @param contents - The content hashes the removed ref stood for, or null when the attachment
 *   is already gone (a repeated removal): every link the store no longer explains goes then.
 * @returns Whether the graph held such a link. A failure never throws, since the removal is
 *   already saved: it is a `W_DOC_GRAPH_PROJECTION_FAILED` warning on the reply.
 * @remarks A link stays while the owner still holds the content, by its own ref or as the
 * current bytes of a doc it owns. The content's node goes with its last edge once no
 * attachment holds the content, as a deleted task's node does; a node that a `supersedes`
 * edge or any other link still names is kept.
 * @example
 * ```ts
 * await removeDocumentLinks(root, { ownerType: 'task', ownerId: 'T123' }, [sha256]);
 * ```
 * @task T16080
 */
export async function removeDocumentLinks(
  cwd: string | undefined,
  owner: { readonly ownerType: string; readonly ownerId: string },
  contents: readonly string[] | null,
): Promise<boolean> {
  const ownerNode = `${owner.ownerType}:${owner.ownerId}`;
  const prefix = 'llmtxt:';
  let found = false;
  try {
    const accessor = await getBrainAccessor(cwd);
    const edges: Awaited<ReturnType<typeof accessor.getPageEdges>> = [];
    for (const nodeId of contents?.map((sha256) => `${prefix}${sha256}`) ?? [ownerNode])
      edges.push(...(await accessor.getPageEdges(nodeId)));
    const links = new Map<string, typeof edges>();
    for (const edge of edges) {
      const isDocuments =
        edge.edgeType === 'documents' &&
        edge.provenance === DOCUMENTS_EDGE_PROVENANCE &&
        edge.toId === ownerNode;
      const isEmbeds =
        edge.edgeType === 'embeds' &&
        edge.provenance === 'auto:docs-add' &&
        edge.fromId === ownerNode;
      const nodeId = isDocuments ? edge.fromId : isEmbeds ? edge.toId : '';
      if (!nodeId.startsWith(prefix)) continue;
      const sha256 = nodeId.slice(prefix.length);
      links.set(sha256, [...(links.get(sha256) ?? []), edge]);
    }
    if (links.size === 0) return false;

    const db = await getDb(cwd);
    const store = createAttachmentStore();
    const owns = async (attachmentId: string): Promise<boolean> =>
      (await store.listRefs(attachmentId, cwd)).some(
        (ref) => ref.ownerType === owner.ownerType && ref.ownerId === owner.ownerId,
      );
    const stale: typeof edges = [];
    const unheld: string[] = [];
    for (const [sha256, linked] of links) {
      const row = await db
        .select({ id: docsAttachments.id })
        .from(docsAttachments)
        .where(eq(docsAttachments.sha256, sha256))
        .get();
      let held = row !== undefined && (await owns(row.id));
      let earlier = false;
      const docs = held
        ? []
        : await db
            .selectDistinct({ slug: conduitAttachments.slug })
            .from(conduitAttachmentVersions)
            .innerJoin(
              conduitAttachments,
              eq(conduitAttachments.uid, conduitAttachmentVersions.attachmentUid),
            )
            .where(eq(conduitAttachmentVersions.contentHash, sha256))
            .all();
      for (const { slug } of docs) {
        const doc = await resolveDocRef(db, slug, { quiet: true });
        if (!doc || !(await owns(doc.ownRow.id))) continue;
        if (doc.sha256 === sha256) held = true;
        else earlier = true;
      }
      // Without the removed row, an earlier version whose bytes are still stored is no leftover.
      if (held || (contents === null && row !== undefined && earlier)) continue;
      stale.push(...linked);
      if (row === undefined) unheld.push(`${prefix}${sha256}`);
    }
    if (stale.length === 0) return false;
    found = true;
    await accessor.removePageLinks(stale, unheld);
  } catch (error) {
    pushWarning({
      // @sync-invariant none:input-shape the warning only reports graph links that were not removed; the removal is committed and nothing is rejected
      code: 'W_DOC_GRAPH_PROJECTION_FAILED',
      message:
        `the attachment is removed from '${owner.ownerId}', but its graph links to that owner remain: ${boundedErrorMessage(error)}. ` +
        'Run the same command again to finish them.',
    });
  }
  return found;
}
