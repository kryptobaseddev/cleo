/**
 * Graph auto-population helpers for CLEO BRAIN.
 *
 * Provides upsertGraphNode and addGraphEdge helpers that write to the
 * brain_page_nodes and brain_page_edges tables whenever memory entries
 * are created via the legitimate write paths (storeDecision, observeBrain,
 * storePattern, storeLearning, and task completion).
 *
 * Design constraints:
 * - Legacy writes are best-effort; scoped projections propagate failures.
 * - All writes are gated on brain.autoCapture via isAutoCaptureEnabled.
 * - Uses INSERT OR REPLACE (onConflictDoUpdate) for upsert semantics.
 * - Edge inserts are idempotent via the composite PK (fromId, toId, edgeType).
 *
 * @task T537
 * @epic T523
 */

import { createHash } from 'node:crypto';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import type { DocsGraphProjectionResult } from '@cleocode/contracts/operations/docs';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { resolveCleoConfig } from '../config/registry.js';
import { getLogger } from '../logger.js';
import { generateProjectHash } from '../nexus/hash.js';
import { worktreeScope } from '../paths.js';
import { assertOperationWriteFence } from '../store/background-jobs.js';
import { openDualScopeDb } from '../store/dual-scope-db.js';
import { getBrainDb } from '../store/memory-sqlite.js';
import type { BrainEdgeType, BrainNodeType } from '../store/schema/memory-schema.js';
import { BRAIN_NODE_TYPES, brainPageEdges, brainPageNodes } from '../store/schema/memory-schema.js';
import { MEMORY_LINK_EDGE_PROVENANCE } from './edge-types.js';

// Structured (pino) logger — writes directly to stderr, NOT through `console.*`.
// These are BEST-EFFORT graph side-effects fired from deferred/fire-and-forget
// observers; using `console.warn` here let the post-test log race vitest worker
// teardown (`EnvironmentTeardownError: Closing rpc while onUserConsoleLog was
// pending`). The pino logger bypasses vitest's console interceptor. (T11281/T10490)
const log = getLogger('brain-graph');

// Re-export types so callers can import them from this module without
// reaching into memory-schema directly.
export type { BrainEdgeType, BrainNodeType };

/**
 * Conflict rule of an edge insert: an existing edge stays as it is, except that
 * one only a memory link stood for takes the new writer's provenance, so
 * removing the link no longer removes it (T16478).
 */
export const KEEP_EDGE_OR_TAKE_OVER_LINK = {
  target: [brainPageEdges.fromId, brainPageEdges.toId, brainPageEdges.edgeType],
  set: { provenance: sql`excluded.provenance` },
  setWhere: eq(brainPageEdges.provenance, MEMORY_LINK_EDGE_PROVENANCE),
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Return true when brain.autoCapture is enabled for the project.
 * Delegates to the shared isAutoCaptureEnabled helper in handler-helpers.ts.
 * Returns false on any error to keep graph writes safely disabled when the
 * config or brain.db is unavailable.
 */
async function shouldAutoPopulateGraph(projectRoot: string): Promise<boolean> {
  try {
    const { isAutoCaptureEnabled } = await import('../hooks/handlers/handler-helpers.js');
    return isAutoCaptureEnabled(projectRoot);
  } catch {
    return false;
  }
}

/** Read the captured project's policy without silently treating read failures as disabled. */
async function scopedGraphEnabled(context: OperationExecutionContext): Promise<boolean> {
  context.assertActive();
  const config = await resolveCleoConfig({
    scope: 'merged',
    projectRoot: context.identity.projectRoot,
  });
  context.assertActive();
  const brain = config['brain'];
  if (brain === undefined) return true;
  if (typeof brain !== 'object' || brain === null || Array.isArray(brain)) {
    throw new Error('Invalid brain configuration for graph projection');
  }
  if (!('autoCapture' in brain) || brain.autoCapture === undefined) return true;
  if (typeof brain.autoCapture !== 'boolean') {
    throw new Error('Invalid brain.autoCapture configuration for graph projection');
  }
  return brain.autoCapture;
}

/** Check cancellation and policy for strict callers; retain legacy best-effort behavior. */
async function graphWriteEnabled(
  projectRoot: string,
  context?: OperationExecutionContext,
): Promise<boolean> {
  if (!context) return shouldAutoPopulateGraph(projectRoot);
  context.assertActive();
  if (projectRoot !== context.identity.projectRoot) {
    throw new Error('Graph projection root differs from captured operation scope');
  }
  if (!(await scopedGraphEnabled(context))) {
    throw new Error('Graph projection policy disabled during execution');
  }
  return true;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Options for a graph write the user asked for explicitly (T13600).
 * @example
 * ```ts
 * await addGraphEdge(root, 'decision:D1', 'llmtxt:abc', 'references', 1, 'manual', undefined, {
 *   explicit: true,
 * });
 * ```
 */
export interface GraphWriteOptions {
  /**
   * Write even when `brain.autoCapture` is off, and throw on failure instead of
   * logging: that gate governs automatic capture, not an explicit request.
   */
  readonly explicit?: boolean;
  /** Create the node only when absent; an existing one only gains missing metadata (nodes only). */
  readonly ifAbsent?: boolean;
}

/**
 * Upsert a graph node for a typed table entry.
 *
 * Uses INSERT OR REPLACE to handle both new and existing entries. If the
 * node already exists (same id), its label, qualityScore, lastActivityAt,
 * updatedAt, and metadataJson are refreshed while createdAt is preserved.
 *
 * The contentHash is derived from a SHA-256 prefix of the canonical content.
 * External-reference nodes (task, session, epic) may pass an empty string for
 * content; their hash will be null so duplicates are not rejected.
 *
 * This function is gated on brain.autoCapture. If the gate is disabled or any
 * error occurs, legacy calls return silently. Context-aware calls throw failures.
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param nodeId - Stable composite ID in the form '<type>:<source-id>'.
 * @param nodeType - Discriminated type from BRAIN_NODE_TYPES.
 * @param label - Human-readable label (title, task ID, etc.).
 * @param qualityScore - 0.0 (noise) to 1.0 (canonical).
 * @param content - Canonical text used to derive the content hash.
 * @param metadata - Optional type-specific metadata blob.
 * @param context - Captured scope; when supplied, failures throw and writes check cancellation.
 * @param options - An explicit write skips the capture gate and throws; `ifAbsent` keeps an existing node.
 *
 * @remarks Scoped calls pin storage routing and refuse to join an unowned transaction.
 * @example
 * ```ts
 * await upsertGraphNode(root, 'task:T123', 'task', 'Task', 0.7, '');
 * ```
 * @task T537
 */
export async function upsertGraphNode(
  projectRoot: string,
  nodeId: string,
  nodeType: BrainNodeType,
  label: string,
  qualityScore: number,
  content: string,
  metadata?: Record<string, unknown>,
  context?: OperationExecutionContext,
  options: GraphWriteOptions = {},
): Promise<void> {
  const write = async (): Promise<void> => {
    try {
      if (!options.explicit && !(await graphWriteEnabled(projectRoot, context))) return;

      context?.assertActive();
      // The consolidated project schema already owns graph nodes; use the task
      // transaction's handle without a separate BRAIN schema-writer lease.
      const db = context
        ? await getBrainDb(projectRoot)
        : (await openDualScopeDb('project', projectRoot)).db;
      context?.assertActive();
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

      // Only compute a content hash for non-trivial content (external reference
      // nodes like task/session/epic may have empty content).
      const trimmed = content.trim().toLowerCase();
      const contentHash = trimmed
        ? createHash('sha256').update(trimmed).digest('hex').substring(0, 16)
        : null;

      const insert = db.insert(brainPageNodes).values({
        id: nodeId,
        nodeType,
        label: label.substring(0, 200),
        qualityScore,
        contentHash,
        metadataJson: metadata ? JSON.stringify(metadata) : null,
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now,
      });
      const query = options.ifAbsent
        ? // A node that still lacks both, such as one a memory link created, gets them (T16478).
          insert.onConflictDoUpdate({
            target: brainPageNodes.id,
            set: {
              contentHash: sql`excluded.content_hash`,
              metadataJson: sql`excluded.metadata_json`,
            },
            setWhere: and(isNull(brainPageNodes.contentHash), isNull(brainPageNodes.metadataJson)),
          })
        : insert.onConflictDoUpdate({
            target: brainPageNodes.id,
            set: {
              label: label.substring(0, 200),
              qualityScore,
              lastActivityAt: now,
              updatedAt: now,
              metadataJson: metadata ? JSON.stringify(metadata) : null,
            },
          });
      if (context) {
        db.transaction((tx) => {
          assertOperationWriteFence(tx, context);
          query.run();
        });
      } else {
        query.run();
      }
    } catch (err) {
      if (context || options.explicit) throw err;
      // Log but never surface — this is a best-effort side effect.
      log.warn({ err }, 'upsertGraphNode failed');
    }
  };
  return context
    ? worktreeScope.run(
        {
          worktreeRoot: context.identity.projectRoot,
          projectHash: generateProjectHash(context.identity.projectRoot),
          execution: context,
        },
        write,
      )
    : write();
}

/**
 * Add a directed, typed edge between two graph nodes (idempotent).
 *
 * The composite primary key (fromId, toId, edgeType) prevents duplicate edges
 * of the same type. Conflicting rows are ignored so this is safe to call
 * multiple times with the same arguments.
 *
 * This function is gated on brain.autoCapture. If the gate is disabled or any
 * error occurs, legacy calls return silently. Context-aware calls throw failures.
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param fromId - Source node ID (brain_page_nodes.id).
 * @param toId - Target node ID (brain_page_nodes.id or external nexus ID).
 * @param edgeType - Typed relationship from BRAIN_EDGE_TYPES.
 * @param weight - Edge confidence/weight (0.0–1.0). Defaults to 1.0.
 * @param provenance - Human-readable note on why this edge was emitted.
 * @param context - Captured scope; when supplied, failures throw and writes check cancellation.
 * @param options - An explicit write skips the capture gate and throws on failure.
 *
 * @remarks Scoped calls pin storage routing and refuse to join an unowned transaction.
 * @example
 * ```ts
 * await addGraphEdge(root, 'task:T123', 'llmtxt:hash', 'embeds');
 * ```
 * @task T537
 */
export async function addGraphEdge(
  projectRoot: string,
  fromId: string,
  toId: string,
  edgeType: BrainEdgeType,
  weight = 1.0,
  provenance?: string,
  context?: OperationExecutionContext,
  options: GraphWriteOptions = {},
): Promise<void> {
  const write = async (): Promise<void> => {
    try {
      if (!options.explicit && !(await graphWriteEnabled(projectRoot, context))) return;

      context?.assertActive();
      const db = await getBrainDb(projectRoot);
      context?.assertActive();
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

      const query = db
        .insert(brainPageEdges)
        .values({
          fromId,
          toId,
          edgeType,
          weight,
          provenance: provenance ?? null,
          createdAt: now,
        })
        .onConflictDoUpdate(KEEP_EDGE_OR_TAKE_OVER_LINK);
      if (context) {
        db.transaction((tx) => {
          assertOperationWriteFence(tx, context);
          query.run();
        });
      } else {
        query.run();
      }
    } catch (err) {
      if (context || options.explicit) throw err;
      log.warn({ err }, 'addGraphEdge failed');
    }
  };
  return context
    ? worktreeScope.run(
        {
          worktreeRoot: context.identity.projectRoot,
          projectHash: generateProjectHash(context.identity.projectRoot),
          execution: context,
        },
        write,
      )
    : write();
}

// ---------------------------------------------------------------------------
// T945 Stage A — universal semantic graph hooks
// ---------------------------------------------------------------------------
//
// These helpers ensure every first-class CLEO entity (task, attachment,
// CONDUIT message, git commit) is represented as a node in the brain graph
// at write time, not deferred to completion/consolidation. They close three
// gaps identified in the T945 Round 2 research:
//
//   1. `cleo docs add` never minted `llmtxt:<sha256>` nodes or `embeds` edges
//   2. CONDUIT messages had no node type, so `discusses` edges were unwritable
//   3. `addTask` never minted `task:<id>` nodes — only `completeTask` did,
//      leaving tasks invisible in the graph until completion
//
// All hooks are best-effort wrappers around upsertGraphNode / addGraphEdge:
// failures are swallowed (the graph is a side-effect, never a gate).
//
// Provenance tags follow the `auto:<source>-<event>` convention so consolidation
// passes can trace edge origins and apply the correct plasticity class.

/**
 * Regex matching CLEO task IDs within free-form text.
 *
 * Captures T followed by 3+ digits, with a word boundary on either side so we
 * don't match hex fragments like `T12ab`. Anchored to `T` only — no lowercase
 * `t` to avoid stop-word collisions (`The`, `This`, etc.).
 *
 * @task T945
 */
const TASK_ID_REGEX = /\bT\d{3,}\b/g;

/**
 * Upsert a `task:T###` graph node for a task at creation time (not completion).
 *
 * Prior to T945 Stage A, task nodes were only minted by `completeTask`, which
 * meant brand-new tasks were invisible in the graph until they shipped. This
 * hook fixes that gap by wiring `task:T###` nodes into `addTask` with a
 * quality score of 0.7 (provisional, not yet verified by gate evidence).
 *
 * Graph failures are non-fatal. Task creation awaits this write inside its
 * existing project transaction so the task and its node commit together.
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param taskId - CLEO task ID in `T###` format.
 * @param title - Task title (used as node label).
 * @param metadata - Optional type-specific metadata (priority, type, etc.).
 *
 * @task T945
 */
export async function ensureTaskNode(
  projectRoot: string,
  taskId: string,
  title: string,
  metadata?: Record<string, unknown>,
): Promise<void> {
  try {
    await upsertGraphNode(
      projectRoot,
      `task:${taskId}`,
      'task',
      `${taskId}: ${title}`.substring(0, 200),
      0.7, // provisional; completion upgrades to 1.0 via existing complete.ts hook
      title,
      metadata,
    );
  } catch (err) {
    log.warn({ err }, 'ensureTaskNode failed');
  }
}

/**
 * Upsert an `llmtxt:<sha256>` graph node for an attachment blob and emit an
 * `embeds` edge from the owning entity to the blob.
 *
 * `cleo docs add` stores attachment blobs content-addressably; the blob's
 * SHA-256 becomes its canonical node ID so duplicate attachments across tasks
 * collapse to a single graph node with multiple incoming `embeds` edges.
 *
 * Best-effort: any failure is swallowed.
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param sha256 - Hex-encoded SHA-256 of the blob (content-address).
 * @param ownerId - Full graph node ID of the owner (e.g. `task:T123`).
 * @param label - Human-readable label for the blob (filename or title).
 *
 * @task T945
 */
export async function ensureLlmtxtNode(
  projectRoot: string,
  sha256: string,
  ownerId: string,
  label: string,
): Promise<void> {
  try {
    const nodeId = `llmtxt:${sha256}`;
    await upsertGraphNode(
      projectRoot,
      nodeId,
      'llmtxt',
      label.substring(0, 200),
      0.8, // attachments are explicitly added by humans/agents → high confidence
      sha256, // content hash is the identity; re-deriving is consistent
      { sha256 },
    );
    await addGraphEdge(projectRoot, ownerId, nodeId, 'embeds', 1.0, 'auto:docs-add');
  } catch (err) {
    log.warn({ err }, 'ensureLlmtxtNode failed');
  }
}

/** Provenance of the canonical `llmtxt --documents--> owner` link (T13985). */
export const DOCUMENTS_EDGE_PROVENANCE = 'docs-add';

/**
 * Create the owner node of a `documents` edge when it is absent, so the edge
 * never dangles: with `brain.autoCapture` off nothing else creates `task:<id>`
 * (T13985). An existing node is left unchanged.
 *
 * @param projectRoot - Project whose brain is written.
 * @param ownerId - Qualified owner node id, e.g. `task:T123`.
 * @param context - Captured scope for projection writes; omitted by the backfill.
 * @example
 * ```ts
 * await ensureDocumentOwnerNode(root, 'task:T123');
 * ```
 */
export async function ensureDocumentOwnerNode(
  projectRoot: string,
  ownerId: string,
  context?: OperationExecutionContext,
): Promise<void> {
  const separator = ownerId.indexOf(':');
  const nodeType = BRAIN_NODE_TYPES.find((type) => type === ownerId.slice(0, separator));
  if (separator < 1 || !nodeType) return;
  await upsertGraphNode(
    projectRoot,
    ownerId,
    nodeType,
    ownerId.slice(separator + 1),
    0.7,
    '',
    undefined,
    context,
    { explicit: true, ifAbsent: true },
  );
}

/**
 * Project a canonical document into the graph with captured scope and visible failures.
 *
 * Always writes the `llmtxt:<sha>` node and its `llmtxt --documents--> owner`
 * edge: the document link is canonical (T13985, D11180). The owner's `embeds`
 * edge is auto-capture and follows `brain.autoCapture`; `status: 'disabled'`
 * reports that only the canonical link was written.
 *
 * @remarks Each synchronous write checks the same absolute deadline. This does not preempt
 * SQLite or promise atomicity across the node and edge; a failed edge leaves an
 * idempotently resumable partial projection. Canonical document bytes are untouched.
 *
 * @param context - Caller-owned immutable identity, deadline and cancellation.
 * @param sha256 - Canonical document content hash.
 * @param ownerId - Qualified graph owner identity.
 * @param label - Document display label.
 * @returns Completed or explicitly disabled graph projection in the captured project.
 * @throws Error - Configuration, storage, cancellation or deadline failure.
 * @example
 * ```ts
 * const result = await ensureLlmtxtNodeScoped(context, sha256, 'task:T123', 'Design');
 * ```
 */
export async function ensureLlmtxtNodeScoped(
  context: OperationExecutionContext,
  sha256: string,
  ownerId: string,
  label: string,
): Promise<DocsGraphProjectionResult> {
  const identity = context.identity;
  const result = { projectId: identity.projectId, projectRoot: identity.projectRoot };
  const autoCapture = await scopedGraphEnabled(context);
  const nodeId = `llmtxt:${sha256}`;
  // T13985 (D11180): the document link is canonical, not auto-capture, so the
  // node and its `documents` edge are written whatever brain.autoCapture says.
  await upsertGraphNode(
    identity.projectRoot,
    nodeId,
    'llmtxt',
    label,
    0.8,
    sha256,
    { sha256 },
    context,
    { explicit: true },
  );
  await ensureDocumentOwnerNode(identity.projectRoot, ownerId, context);
  await addGraphEdge(
    identity.projectRoot,
    nodeId,
    ownerId,
    'documents',
    1,
    DOCUMENTS_EDGE_PROVENANCE,
    context,
    { explicit: true },
  );
  if (!autoCapture) return { ...result, status: 'disabled' };
  await addGraphEdge(identity.projectRoot, ownerId, nodeId, 'embeds', 1, 'auto:docs-add', context);
  return { ...result, status: 'completed' };
}

/**
 * Upsert a `msg:<id>` graph node for a CONDUIT message and, when the message
 * body references one or more `T###` task IDs, emit `discusses` edges from
 * the message to each referenced task.
 *
 * Task IDs are extracted from the message content via `TASK_ID_REGEX`. Only
 * unique IDs are linked; duplicates within the same message collapse.
 *
 * Best-effort: any failure is swallowed.
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param msgId - CONDUIT message ID (soft FK into conduit.db).
 * @param content - Full message body (scanned for task references).
 *
 * @task T945
 */
export async function ensureMessageNode(
  projectRoot: string,
  msgId: string,
  content: string,
): Promise<void> {
  try {
    const nodeId = `msg:${msgId}`;
    // Truncate label for display; full content still drives the hash
    const label = content.length > 200 ? `${content.substring(0, 197)}...` : content;
    await upsertGraphNode(
      projectRoot,
      nodeId,
      'msg',
      label || msgId,
      0.5, // messages are ephemeral chatter; consolidation can promote
      content,
      { msgId },
    );

    // Extract unique task references and link them via `discusses` edges.
    const matches = content.match(TASK_ID_REGEX);
    if (!matches) return;
    const unique = Array.from(new Set(matches));
    for (const taskId of unique) {
      await addGraphEdge(
        projectRoot,
        nodeId,
        `task:${taskId}`,
        'discusses',
        0.8,
        'auto:conduit-message',
      );
    }
  } catch (err) {
    log.warn({ err }, 'ensureMessageNode failed');
  }
}

/** Separator between the repository key and the path or sha of a repo-qualified node id (T14012). */
export const REPO_ID_SEPARATOR = '::';

/**
 * Graph node id for a file path or commit sha, qualified by its repository in a
 * multi-repo store: `<prefix>:<repo>::<key>`, or `<prefix>:<key>` when `repo` is
 * `null` (the store's own repository, so single-repo stores keep their ids).
 *
 * @param prefix - Node id prefix, `file` or `commit`.
 * @param repo - Repository key, or `null` for the store's own repository.
 * @param key - Repo-relative POSIX path or commit sha.
 * @returns The node id.
 * @example
 * ```ts
 * repoQualifiedNodeId('file', 'github.com/o/r', 'src/x.ts'); // 'file:github.com/o/r::src/x.ts'
 * ```
 * @task T14012
 */
export function repoQualifiedNodeId(
  prefix: 'file' | 'commit',
  repo: string | null,
  key: string,
): string {
  return repo === null ? `${prefix}:${key}` : `${prefix}:${repo}${REPO_ID_SEPARATOR}${key}`;
}

/**
 * Upsert a `commit:<sha>` graph node for a git commit and emit a `touches_code`
 * edge from the associated task to the commit node.
 *
 * Used by the Tier 3 autonomy audit trail: every commit produced by an agent
 * is recorded as a graph node so operators can traverse task → commit → files
 * touched to reconstruct the audit chain.
 *
 * Best-effort: any failure is swallowed.
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param sha - Full git commit SHA (40 hex chars; short SHAs accepted).
 * @param taskId - CLEO task ID this commit resolves (`T###`).
 * @param options - `provenance` of the edge (default `auto:commit-hook`); `explicit`
 *   writes even when `brain.autoCapture` is off (validated evidence, T13950);
 *   `repo` qualifies the node id with a repository key in a multi-repo store
 *   (T14012).
 *
 * @task T945
 * @task T13950
 */
export async function ensureCommitNode(
  projectRoot: string,
  sha: string,
  taskId: string,
  options: { provenance?: string; explicit?: boolean; repo?: string | null } = {},
): Promise<void> {
  try {
    const nodeId = repoQualifiedNodeId('commit', options.repo ?? null, sha);
    // An explicit link keeps an existing commit node: re-verifying never
    // rewrites its label or moves it to another task (T13950).
    const write = { explicit: options.explicit ?? false, ifAbsent: options.explicit ?? false };
    await upsertGraphNode(
      projectRoot,
      nodeId,
      'commit',
      `${sha.substring(0, 12)} (${taskId})`,
      1.0, // commits are immutable ground truth
      sha,
      options.repo ? { sha, taskId, repo: options.repo } : { sha, taskId },
      undefined,
      write,
    );
    await addGraphEdge(
      projectRoot,
      `task:${taskId}`,
      nodeId,
      'touches_code',
      1.0,
      options.provenance ?? 'auto:commit-hook',
      undefined,
      write,
    );
  } catch (err) {
    if (options.explicit) throw err;
    log.warn({ err }, 'ensureCommitNode failed');
  }
}

/**
 * Write graph nodes (created only when absent) and edges (idempotent) in one
 * brain transaction, whatever `brain.autoCapture` says; failures throw.
 *
 * @param projectRoot - Project whose brain graph is written.
 * @param nodes - Nodes to create when absent.
 * @param edges - Edges to add.
 * @example
 * ```ts
 * await writeGraphBatch(root, [{ id: 'file:a.ts', nodeType: 'file', label: 'a.ts', qualityScore: 0.8 }], []);
 * ```
 * @task T13950
 */
export async function writeGraphBatch(
  projectRoot: string,
  nodes: ReadonlyArray<{
    id: string;
    nodeType: BrainNodeType;
    label: string;
    qualityScore: number;
  }>,
  edges: ReadonlyArray<{
    fromId: string;
    toId: string;
    edgeType: BrainEdgeType;
    provenance: string;
  }>,
): Promise<void> {
  if (nodes.length === 0 && edges.length === 0) return;
  const db = await getBrainDb(projectRoot);
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  db.transaction((tx) => {
    for (const node of nodes) {
      tx.insert(brainPageNodes)
        .values({
          id: node.id,
          nodeType: node.nodeType,
          label: node.label.substring(0, 200),
          qualityScore: node.qualityScore,
          lastActivityAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .run();
    }
    for (const edge of edges) {
      tx.insert(brainPageEdges)
        .values({ ...edge, weight: 1, createdAt: now })
        .onConflictDoUpdate(KEEP_EDGE_OR_TAKE_OVER_LINK)
        .run();
    }
  });
}
