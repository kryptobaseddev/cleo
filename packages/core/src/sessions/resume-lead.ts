/**
 * Opt-in passive lead evidence. A lead record never licenses a transfer.
 * @task T15426
 */
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import type { ActionPrStatus, ResumeLeadHandoff } from '@cleocode/contracts/resume.js';
import { readPortableProjectId } from '@cleocode/paths';
import { z } from 'zod';
import type { MbxRunner } from '../orchestrate/agentmbx.js';

const receipt = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const number = z.number().int().positive().safe();
const nonblank = z.string().regex(/\S/);
const continuationNote = z.object({
  leadHandoff: z
    .object({
      sourceTaskIds: z.tuple([nonblank, nonblank]),
      prNumber: number,
      receiptId: receipt,
      revisionSha: revision,
      blockers: z.array(nonblank),
      savedNextAction: nonblank,
    })
    .strict(),
});
const queueNote = z.object({
  openPRs: z.array(z.object({ number, head: revision, receiptId: receipt.optional() })),
});

// Only whole JSON notes, optionally prefixed by the stamp from tasks.update.
// Never extract fields from prose, a preview, a previous note or model output.
function noteValue(note?: string): unknown {
  if (!note) return null;
  try {
    return JSON.parse(note.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /, ''));
  } catch {
    return null;
  }
}

/** Join only the complete lead snapshot's declared task notes, without another store read. */
export function readLeadHandoff(
  continuation: string,
  notes: ReadonlyMap<string, string>,
): EngineResult<ResumeLeadHandoff> {
  const parsed = continuationNote.safeParse(noteValue(notes.get(continuation)));
  if (!parsed.success)
    // @sync-invariant none:local-only This projection leaves unstructured task notes intact.
    return engineError('E_VALIDATION', 'No typed handoff.', {
      fix: 'Verify the latest leadHandoff note.',
    });
  const saved = parsed.data.leadHandoff;
  const [lead, queue] = saved.sourceTaskIds;
  const other = queueNote.safeParse(noteValue(notes.get(queue)));
  const matches = other.success
    ? other.data.openPRs.filter((pr) => pr.number === saved.prNumber)
    : [];
  if (
    lead !== continuation ||
    queue === lead ||
    matches.length !== 1 ||
    matches[0]?.receiptId !== saved.receiptId ||
    matches[0].head !== saved.revisionSha
  )
    // @sync-invariant none:local-only Conflicting evidence disables the passive view only.
    return engineError('E_VALIDATION', 'Handoff mismatch.', {
      fix: 'Reconcile sources, PR head and receipt.',
    });
  return engineSuccess(saved);
}

// A successful empty connection and an incomplete response must never be
// confused. Query the count and the heads together, without bodies or cache.
const liveRepository = z.object({
  errors: z
    .array(
      z.object({
        type: z.literal('NOT_FOUND'),
        path: z.tuple([z.literal('repository'), z.string()]),
      }),
    )
    .nonempty()
    .optional(),
  data: z.object({
    repository: z.object({
      id: nonblank,
      pullRequests: z
        .object({
          totalCount: z.number().int().nonnegative(),
          pageInfo: z.object({ hasNextPage: z.literal(false) }),
          nodes: z.array(z.object({ number, headRefOid: revision })),
        })
        .optional(),
    }),
  }),
});

// Only repository-local, unambiguous references. Never interpolate saved prose
// in GraphQL. A state describes a PR, not the validity of the instruction.
function actionNumber(text?: string | null): number | undefined {
  if (!text || typeof text !== 'string' || text.endsWith('…') || /[^\s(]#\d|\/pull\/\d/i.test(text))
    return;
  const refs = new Set(
    Array.from(text.matchAll(/(?:^|[\s(])(?:#|PR\s+#?)([1-9]\d{0,9})\b/gi), (m) => Number(m[1])),
  );
  const [id] = refs;
  return refs.size === 1 && id && id <= 2147483647 ? id : undefined;
}

/** Identify a saved checkpoint for navigation only. Its sources still need a fresh lead read. */
export function leadCheckpointPreview(
  note: string,
  taskId: string,
  roots: readonly string[],
  budget: number,
) {
  const parsed = continuationNote.safeParse(noteValue(note));
  if (!parsed.success) return;
  const {
    sourceTaskIds: [lead, queue],
    prNumber,
    blockers,
  } = parsed.data.leadHandoff;
  if (lead !== taskId || queue === lead || !roots.includes(queue)) return;
  const count = blockers.length;
  const preview = {
    text: `Unverified PR #${prNumber}, ${count} blocker${count === 1 ? '' : 's'}.`,
    lead: {
      cli: 'cleo session board --lead',
      mcp: 'cleo_session_board',
      params: { lead: true },
    },
  } as const;
  // Include all holds or just the count. Never clip a hold mid-instruction.
  const withHolds = { ...preview, reportedBlockers: blockers };
  return Buffer.byteLength(JSON.stringify(withHolds)) <= budget ? withHolds : preview;
}

/** Recover a typed target or one local PR from a complete recommendation. */
export function leadActionNumber(note?: string) {
  const parsed = continuationNote.safeParse(noteValue(note));
  if (parsed.success) return parsed.data.leadHandoff.prNumber;
  return actionNumber(note);
}

type SavedAction = {
  actionPrStatus?: ActionPrStatus;
  nextAction?: string | null;
  continuation?: { nextActions?: string[] } | null;
};

/** Annotate only these fresh projections, never the stored rows. One request, no bodies. */
export async function checkSavedActions(
  root: string,
  preview: { text: string; actionPrStatus?: ActionPrStatus } | undefined,
  rows: SavedAction[],
) {
  const targets = new Map<SavedAction, number>();
  const add = (row: SavedAction, id?: number) => {
    row.actionPrStatus = 'unknown';
    if (id) targets.set(row, id);
  };
  if (preview) add(preview, leadActionNumber(preview.text));
  for (const row of rows) {
    const actions = row.continuation?.nextActions;
    if (row.nextAction || actions?.length)
      add(
        row,
        actionNumber(row.nextAction || (Array.isArray(actions) ? actions.join(' ') : undefined)),
      );
  }
  const ids = [...new Set(targets.values())].slice(0, 32);
  if (!ids.length) return;
  const live = await readLeadPrHeads(root, ids, false);
  for (const [row, id] of targets) row.actionPrStatus = live?.states[id] ?? 'unknown';
}

const actionState = z.object({ number, state: z.enum(['OPEN', 'MERGED', 'CLOSED']) }).nullable();
const statuses = { OPEN: 'verified-open', MERGED: 'merged', CLOSED: 'closed' } as const;

// Only an explicitly null, requested action alias may be absent. An issue has
// a repository number but no pullRequest node. Never ignore a connection error.
function missingActionsOnly(out: string, ids: number[]): boolean {
  try {
    const response = JSON.parse(out);
    const { errors } = liveRepository.parse(response);
    const requested = new Set(ids.map((id) => `p${id}`));
    return !!errors?.every(
      ({ path: [, alias] }) => requested.has(alias) && response.data.repository[alias] === null,
    );
  } catch {
    return false;
  }
}

/** Read the requested action states alongside the optional complete open-head set. */
export async function readLeadPrHeads(
  projectRoot: string,
  ids: number[] = [],
  includeHeads = true,
) {
  try {
    const { resolveEvidenceExecutionRoot } = await import('../tasks/evidence.js');
    const { MERGE_TRAIN_PR_LIMIT, runMergeTrainGh } = await import('../tasks/merge-train.js');
    if (ids.length > 32 || ids.some((id) => !Number.isSafeInteger(id) || id < 1 || id > 2147483647))
      return null;
    const actions = ids.map((id) => `p${id}:pullRequest(number:${id}){number state}`).join(' ');
    const heads = includeHeads
      ? 'pullRequests(first:$limit,states:OPEN){totalCount pageInfo{hasNextPage} nodes{number headRefOid}}'
      : '';
    const out = await runMergeTrainGh(
      [
        'api',
        'graphql',
        '-F',
        'owner={owner}',
        '-F',
        'name={repo}',
        ...(includeHeads ? ['-F', `limit=${MERGE_TRAIN_PR_LIMIT}`] : []),
        '-f',
        `query=query($owner:String!, $name:String!${includeHeads ? ', $limit:Int!' : ''}) { repository(owner:$owner, name:$name){id ${heads} ${actions}}}`,
      ],
      resolveEvidenceExecutionRoot(projectRoot),
      { timeoutMs: 5000, acceptPartialGraphql: (out) => missingActionsOnly(out, ids) },
    );
    const response = JSON.parse(out);
    if (response.errors !== undefined && !missingActionsOnly(out, ids)) return null;
    const repo = response.data.repository;
    const { id, pullRequests } = liveRepository.parse(response).data.repository;
    if (includeHeads && !pullRequests) return null;
    const nodes = pullRequests?.nodes ?? [];
    if (
      pullRequests &&
      (nodes.length !== pullRequests.totalCount || nodes.length > MERGE_TRAIN_PR_LIMIT)
    )
      return null;
    nodes.sort((a, b) => a.number - b.number);
    if (nodes.some((pr, i) => pr.number === nodes[i - 1]?.number)) return null;
    const states: Record<number, ActionPrStatus> = {};
    for (const number of ids) {
      const pr = actionState.parse(repo[`p${number}`]);
      if (pr && pr.number !== number) return null;
      if (includeHeads && nodes.some((node) => node.number === number) !== (pr?.state === 'OPEN'))
        return null;
      states[number] = pr ? statuses[pr.state] : 'unknown';
    }
    return { id, nodes, states };
  } catch {
    // API diagnostics may contain private repository or account details.
    return null;
  }
}

/** Compare one unambiguous structured queue among the visible roots. Never parse PRs from prose. */
export function compareLeadQueue(
  notes: ReadonlyMap<string, string>,
  live: NonNullable<Awaited<ReturnType<typeof readLeadPrHeads>>>,
): 'unknown' | 'differs' | 'matches' {
  let saved: z.infer<typeof queueNote> | undefined;
  for (const note of notes.values()) {
    const value = noteValue(note);
    if (!value || typeof value !== 'object' || !('openPRs' in value)) continue;
    const parsed = queueNote.safeParse(value);
    if (saved || !parsed.success) return 'unknown';
    saved = parsed.data;
  }
  if (!saved) return 'unknown';
  const heads = new Map(saved.openPRs.map((pr) => [pr.number, pr.head]));
  if (heads.size !== saved.openPRs.length) return 'unknown';
  return heads.size === live.nodes.length &&
    live.nodes.every((pr) => heads.get(pr.number) === pr.headRefOid)
    ? 'matches'
    : 'differs';
}

const name = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
// Strip every undeclared field, including session IDs, record IDs, generation,
// mode, signals and free-form diagnostics. Only this projection leaves core.
const observation = z.object({
  key: z.string(),
  epoch: z.number().int().nonnegative().safe(),
  state: z.enum(['live', 'stale', 'expired', 'revoked', 'none']),
  evidence: z.enum(['lease-lost', 'unknown', 'unverified']).nullable(),
  head: z
    .object({
      agent: name,
      host: name,
      exp: z.string().datetime(),
      kind: z.enum(['owner', 'appointment', 'revoke', 'legacy']),
      authority: z.enum(['owner', 'mode']),
    })
    .nullable(),
  liveness: z
    .object({
      state: z.enum(['active', 'idle', 'stale', 'unknown', 'released', 'dead', 'pid-reused']),
      authoritative: z.boolean(),
      scope: z.enum(['native', 'peer']),
      heartbeat_age_s: z.number().nonnegative().nullable(),
      stale_after_s: z.number().positive(),
    })
    .nullable(),
});

/** Read a fresh observation only for a matching portable project. No cache or lease. */
export async function observeLead(root: string, expected: string | null, runner?: MbxRunner) {
  const unknown = (reason: string) => ({ state: 'unknown' as const, reason });
  try {
    const project = readPortableProjectId(root);
    if (project.status !== 'valid' || project.projectId !== expected) return unknown('identity');
    const { runnerOf } = await import('../orchestrate/agentmbx.js');
    const run = runnerOf(runner);
    const disabled = !runner && process.env['CLEO_AGENTMBX_DISABLE'] === '1';
    const result = await run(['lead', 'state', '--project', root, '--json'], { timeoutMs: 1500 });
    if (result.missing) return unknown(disabled ? 'disabled' : 'unavailable');
    if (result.exitCode !== 0) return unknown(result.exitCode === null ? 'timeout' : 'unavailable');
    const parsed = observation.safeParse(JSON.parse(result.stdout));
    if (!parsed.success) return unknown('invalid');
    const { key, epoch, state, evidence, head, liveness } = parsed.data;
    if (key !== expected) return unknown('project-mismatch');
    if (evidence === 'unverified' || (state === 'none') !== (head === null))
      return unknown('unverified');
    // A new mailbox after a restore can be empty while the same project
    // still has a live lead on another device. Never infer vacancy here.
    if (state === 'none') {
      if (epoch !== 0 || liveness || evidence) return unknown('inconsistent');
      return { ...unknown('no-local-record'), reportedState: state };
    }
    if (
      state === 'live' &&
      (!head ||
        head.kind === 'revoke' ||
        Date.parse(head.exp) <= Date.now() ||
        evidence ||
        !liveness ||
        !['active', 'idle'].includes(liveness.state) ||
        (liveness.heartbeat_age_s !== null && liveness.heartbeat_age_s >= liveness.stale_after_s))
    )
      return unknown('inconsistent');
    return { state, epoch, head, liveness, evidence, observedAt: new Date().toISOString() };
  } catch {
    return unknown('unavailable');
  }
}
