/**
 * Opt-in passive lead evidence. A lead record never licenses a transfer.
 * @task T15426
 */
import { hash } from 'node:crypto';
import type { TasksUpdateQueryParams } from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  ActionPrStatus,
  ResumeLeadCheckpoint,
  ResumeLeadHandoff,
  ResumeProjectAnchors,
  ResumeTaskHandoff,
} from '@cleocode/contracts/resume.js';
import { isSettledChild, TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { readPortableProjectId } from '@cleocode/paths';
import { z } from 'zod';
import { CleoError } from '../errors.js';
import type { MbxRunner } from '../orchestrate/agentmbx.js';

const receipt = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const number = z.number().int().positive().safe();
const nonblank = z.string().regex(/\S/);
const sourceIds = z.tuple([nonblank, nonblank]);
const actionFields = {
  blockers: z.array(nonblank),
  savedNextAction: nonblank,
};
const continuationNote = z.object({
  queueDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  leadHandoff: z.union([
    z
      .object({
        sourceTaskIds: sourceIds,
        prNumber: number,
        revisionSha: revision,
        receiptId: receipt,
        ...actionFields,
      })
      .strict(),
    z
      .object({
        kind: z.literal('task'),
        sourceTaskIds: sourceIds,
        taskStatus: z.enum(TASK_STATUSES),
        taskUpdatedAt: nonblank,
        ...actionFields,
      })
      .strict(),
  ]),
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

// Preserve the exact PR digest format. The task variant separates its evidence by kind.
function checkpointDigest(
  action: ResumeLeadCheckpoint,
  evidence: (string | readonly string[] | undefined)[],
) {
  return hash(
    'sha256',
    JSON.stringify([...evidence, action.savedNextAction, action.blockers]),
    'hex',
  );
}

async function taskSource(
  projectRoot: string,
  continuation: string,
  notes: ReadonlyMap<string, string>,
  target: string,
  manifest: string,
) {
  if (target === continuation) return;
  let queueId: string | undefined;
  for (const [id, note] of notes) {
    if (id === continuation) continue;
    const value = noteValue(note);
    if (!value || typeof value !== 'object' || !('openPRs' in value)) continue;
    const queue = queueNote.safeParse(value);
    if (queueId || !queue.success || queue.data.openPRs.length) return;
    queueId = id;
  }
  const { getIndependentUnclaimedTask } = await import('../store/tasks-sqlite.js');
  const row = getIndependentUnclaimedTask(projectRoot, continuation, target);
  const status = z.enum(TASK_STATUSES).safeParse(row?.status);
  if (
    !status.success ||
    isSettledChild(status.data) ||
    typeof row?.updated_at !== 'string' ||
    !row.updated_at.trim()
  )
    return;
  const identity: Pick<
    ResumeTaskHandoff,
    'kind' | 'sourceTaskIds' | 'taskStatus' | 'taskUpdatedAt'
  > = {
    kind: 'task',
    sourceTaskIds: [continuation, target],
    taskStatus: status.data,
    taskUpdatedAt: row.updated_at,
  };
  return {
    identity,
    digest: (action: ResumeTaskHandoff) =>
      checkpointDigest(action, [
        manifest,
        identity.kind,
        identity.sourceTaskIds,
        identity.taskStatus,
        identity.taskUpdatedAt,
        queueId,
        queueId && notes.get(queueId),
      ]),
  };
}

// A normal review link already contains the full revision, observation time and a
// durable receipt. Never guess the queue from its title or synthesize an ID from prose.
async function linkedSource(
  projectRoot: string,
  continuation: string,
  notes: ReadonlyMap<string, string>,
  pr: number,
  manifest: string,
) {
  const ids = [...notes.keys()].filter((id) => id !== continuation);
  if (!ids.length) return;
  const { latestPrLinks } = await import('../tasks/pr-link.js');
  const links = (await latestPrLinks(projectRoot, ids)).filter((row) => row.prNumber === pr);
  const [link] = links;
  if (
    links.length !== 1 ||
    !link ||
    link.state !== 'OPEN' ||
    !link.headSha ||
    !revision.safeParse(link.headSha).success ||
    !z.string().uuid().safeParse(link.id).success ||
    !['success', 'failure', 'pending', 'none'].includes(link.ciState)
  )
    return;

  // A declared queue, including an empty one, has veto power. A stale or
  // ambiguous snapshot cannot be replaced with the first matching PR.
  for (const id of ids) {
    const value = noteValue(notes.get(id));
    if (!value || typeof value !== 'object' || !('openPRs' in value)) continue;
    if (id !== link.taskId) return;
    const queue = queueNote.safeParse(value);
    const rows = queue.success ? queue.data.openPRs.filter((row) => row.number === pr) : [];
    const [row] = rows;
    if (
      !row ||
      rows.length !== 1 ||
      row.head !== link.headSha ||
      (row.receiptId !== undefined && row.receiptId !== link.id)
    )
      return;
  }
  const sourceTaskIds: ResumeLeadHandoff['sourceTaskIds'] = [continuation, link.taskId];
  const revisionSha = link.headSha;
  return {
    identity: { sourceTaskIds, prNumber: pr, revisionSha, receiptId: link.id },
    digest: (action: ResumeLeadHandoff) =>
      checkpointDigest(action, [
        manifest,
        sourceTaskIds,
        notes.get(link.taskId),
        link.id,
        revisionSha,
        link.ciState,
      ]),
    ciState: link.ciState,
  };
}

const targetConflict = 'Checkpoint action conflicts with its target.';
const targetFix =
  'Use an explicit PR number for each gh pr command and name only the linked local PR. Omit PR references for a task checkpoint.';

// Only inspect text. Never run the supplied command. Short options are case-sensitive.
// Value flags vary by verb. In particular, -s is boolean on merge, and
// --comment takes text on close/reopen but is boolean on review.
const body = '-b --body -F --body-file';
const format = '--json --jq -q --template -t';
const prValueFlags: Record<string, string> = {
  merge: body + ' -A --author-email -t --subject --match-head-commit',
  review: body,
  comment: body + ' --attach',
  close: '-c --comment',
  reopen: '-c --comment',
  checks: format + ' -i --interval',
  view: format,
  diff: '--color -e --exclude',
  checkout: '-b --branch --worktree',
  list:
    format +
    ' -s --state -L --limit -B --base -H --head -A --author -a --assignee -l --label -S --search --app',
  edit:
    body +
    ' -t --title -B --base -m --milestone --add-label --remove-label --add-assignee --remove-assignee --add-reviewer --remove-reviewer --add-project --remove-project',
  create:
    body +
    ' -B --base -H --head -t --title --attach --recover -T --template -r --reviewer -a --assignee -p --project -l --label -m --milestone',
  status: format,
  'update-branch': '',
  ready: '',
  lock: '-r --reason',
  unlock: '',
};

function commandTargetsMatch(action: string, target: string | undefined) {
  // Scan each invocation independently, including commands quoted in prose.
  // Do not infer a repository or branch from the verifier's own checkout.
  const commands = /(?:^|[\s"'(\x60;|&])(?:[^\s"'()\x60;|&]*[/\\])?gh(?=[ \t])/gi;
  for (const match of action.matchAll(commands)) {
    const suffix = action.slice(match.index + match[0].length);
    const words = suffix.match(/"[^"\n]*"|'[^'\n]*'|[^\s"'()\x60;|&]+|[()'"\x60;|&\n]/g) ?? [];
    const pr = words.findIndex((token) => token.toLowerCase() === 'pr');
    if (pr < 0) continue;
    const prefix = words.slice(0, pr);
    if (prefix.length && !prefix[0]?.startsWith('-')) continue;
    if (prefix.length || !target) return false;
    const verb = words[pr + 1]?.toLowerCase();
    if (!verb || !Object.hasOwn(prValueFlags, verb)) return false;
    const values = prValueFlags[verb]!.split(' ');
    let seen = false;
    for (let i = pr + 2; i < words.length; i++) {
      const token = words[i]!;
      if (/^(?:[;|&)\x60'"\n]|then)$/i.test(token)) break;
      if (/^and$/i.test(token) && words[i + 1]?.toLowerCase() === 'then') break;
      if (token.startsWith('-R') || token === '--repo' || token.startsWith('--repo=')) return false;
      if (values.includes(token)) {
        const value = words[++i];
        if (!value || /^(?:[;|&)\x60\n]|then)$/i.test(value) || value.startsWith('-')) return false;
        continue;
      }
      if (token.startsWith('-')) continue;
      const positional = token.replace(/^['"]|['".,]$/g, '');
      if (/^\d+$/.test(positional)) {
        if (positional !== target) return false;
        seen = true;
      } else if (seen && /^(?:after|before|with|once|when)$/i.test(positional)) {
        break;
      } else return false;
    }
    if (!seen) return false;
  }
  return true;
}

// Lists may elide the PR prefix. Quantities such as "3 approvals" are not targets.
function matchesCheckpointAction(action: string, pr?: number) {
  const target = pr?.toString();
  if (/\/pull\/\d/i.test(action) || !commandTargetsMatch(action, target)) return false;
  const tokens = action.matchAll(
    /\b(?:PRs?|pull\s+requests?)\s*(?:[:-]|no\.?|number)?\s*#?\s*(\d+)\b|#\s*(\d+)\b|[,&/–—-]|\b\w+\b|[^\s]/gi,
  );
  let list = false;
  let separator = false;
  for (const token of tokens) {
    const [text, named, numbered] = token;
    if (named || numbered) {
      if (numbered && /[\w./-]/.test(action[token.index - 1] ?? '')) return false;
      if ((named ?? numbered) !== target) return false;
      list = true;
      separator = false;
    } else if (list && /^(?:[,&/–—-]|and|or|to|plus)$/i.test(text)) {
      separator = true;
    } else if (list && separator && /^\d+$/.test(text)) {
      const rest = action.slice(token.index + text.length);
      if (
        /^\s+(?:approvals?|tests?|shards?|checks?|files?|jobs?|runs?|minutes?|hours?|days?)\b/i.test(
          rest,
        )
      ) {
        list = false;
      } else if (text !== target) return false;
      separator = false;
    } else {
      list = false;
    }
  }
  return true;
}

/** Prepare an ordinary task note from project evidence. No write or network. */
export async function linkedCheckpointNote(
  projectRoot: string,
  continuation: string,
  notes: ReadonlyMap<string, string>,
  manifest: string,
  input: Pick<
    TasksUpdateQueryParams,
    'checkpointPr' | 'checkpointTask' | 'notes' | 'checkpointBlockers'
  >,
) {
  const parsed = z
    .object({
      checkpointPr: number.optional(),
      checkpointTask: nonblank.optional(),
      notes: nonblank,
      checkpointBlockers: z.array(nonblank).default([]),
    })
    .safeParse(input);
  if (!parsed.success) return;
  const {
    checkpointPr,
    checkpointTask,
    notes: savedNextAction,
    checkpointBlockers: blockers,
  } = parsed.data;
  if (!matchesCheckpointAction(savedNextAction, checkpointPr)) {
    // @sync-invariant none:input-shape Reject contradictory prose before appending a note.
    throw new CleoError(ExitCode.VALIDATION_ERROR, targetConflict, { fix: targetFix });
  }
  if (checkpointTask) {
    if (checkpointPr !== undefined) return;
    const source = await taskSource(projectRoot, continuation, notes, checkpointTask, manifest);
    if (!source) return;
    const action = { ...source.identity, blockers, savedNextAction };
    return encodeCheckpoint(action, source.digest(action));
  }
  if (!checkpointPr) return;
  const source = await linkedSource(projectRoot, continuation, notes, checkpointPr, manifest);
  if (!source) return;
  if (source.ciState !== 'success') blockers.push(`PR #${checkpointPr} CI: ${source.ciState}`);
  const leadHandoff: ResumeLeadHandoff = { ...source.identity, blockers, savedNextAction };
  return encodeCheckpoint(leadHandoff, source.digest(leadHandoff));
}

function encodeCheckpoint(leadHandoff: ResumeLeadCheckpoint, queueDigest: string) {
  const note = JSON.stringify({ leadHandoff, queueDigest });
  // Bound writes independently of the reader's optional lossless projection.
  return Buffer.byteLength(JSON.stringify([note, leadHandoff])) <= 8192 ? note : undefined;
}

/** Only expose a usable action when both its evidence and explicit target agree. */
export async function readLeadHandoff(
  continuation: string,
  notes: ReadonlyMap<string, string>,
  projectRoot: string,
  manifest: string,
): Promise<EngineResult<ResumeLeadCheckpoint> & { unboundQueue?: string }> {
  const checked = await readCheckpointSource(continuation, notes, projectRoot, manifest);
  if (!checked.success) return checked;
  const saved = checked.data;
  if (!matchesCheckpointAction(saved.savedNextAction, 'kind' in saved ? undefined : saved.prNumber))
    // @sync-invariant none:local-only Keep the historical note available for inspection.
    return engineError('E_VALIDATION', targetConflict, { fix: targetFix });
  return checked;
}

/** Join only the visible task notes and, for linked checkpoints, their exact current PR receipt. */
async function readCheckpointSource(
  continuation: string,
  notes: ReadonlyMap<string, string>,
  projectRoot: string,
  manifest: string,
): Promise<EngineResult<ResumeLeadCheckpoint> & { unboundQueue?: string }> {
  const parsed = continuationNote.safeParse(noteValue(notes.get(continuation)));
  if (!parsed.success)
    // @sync-invariant none:local-only This projection leaves unstructured task notes intact.
    return engineError('E_VALIDATION', 'No typed handoff.', {
      fix:
        'Verify the queue. Link the PR with `cleo review link <pr> --task <root>`. Save the action with `cleo update ' +
        continuation +
        ' --checkpoint-pr <pr> --note <action> [--blocker <hold>]`. With no PR use --checkpoint-task <id> instead.',
    });
  const saved = parsed.data.leadHandoff;
  const [lead, queue] = saved.sourceTaskIds;
  if ('kind' in saved) {
    const source = await taskSource(projectRoot, continuation, notes, queue, manifest);
    if (
      lead === continuation &&
      source &&
      source.identity.taskUpdatedAt === saved.taskUpdatedAt &&
      source.identity.taskStatus === saved.taskStatus &&
      source.digest(saved) === parsed.data.queueDigest
    )
      return engineSuccess(saved);
    // @sync-invariant none:local-only Stale evidence is never a current action.
    return engineError('E_VALIDATION', 'Task checkpoint source changed.', {
      fix: 'Recheck the target, claim and queue.',
    });
  }
  if (parsed.data.queueDigest) {
    const source = await linkedSource(projectRoot, continuation, notes, saved.prNumber, manifest);
    if (
      lead === continuation &&
      source &&
      source.identity.sourceTaskIds[1] === queue &&
      source.digest(saved) === parsed.data.queueDigest &&
      saved.receiptId === source.identity.receiptId &&
      saved.revisionSha === source.identity.revisionSha
    )
      return engineSuccess(saved);
    // @sync-invariant none:local-only A changed receipt is not an instruction to mutate the project.
    return engineError('E_VALIDATION', 'Checkpoint source changed.', {
      fix: 'Recheck the queue and PR link before saving a new action.',
    });
  }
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
  // A legacy receipt proves the selected PR fields only. Without a digest,
  // even a matching queue can carry new instructions outside those fields.
  return { ...engineSuccess(saved), unboundQueue: queue };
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

const unavailableCheckpoint = 'Saved checkpoint unavailable. Check the latest sources.';

/** Show a saved checkpoint only after checking its local sources. No remote or role checks here. */
export async function leadCheckpointPreview(
  projectRoot: string,
  taskId: string,
  note: string | undefined,
  sources: { notes: ReadonlyMap<string, string>; manifest: string } | undefined,
  budget: number,
) {
  const historical = { text: unavailableCheckpoint };
  if (!note) return { text: 'Large note. Read the pinned source.' };
  const value = noteValue(note);
  if (!value || typeof value !== 'object' || !('leadHandoff' in value)) return;
  if (!sources) return historical;
  const checked = await readCheckpointSource(taskId, sources.notes, projectRoot, sources.manifest);
  if (!checked.success) return historical;
  const { blockers, savedNextAction } = checked.data;
  const target =
    'kind' in checked.data
      ? `task ${checked.data.sourceTaskIds[1]} (${checked.data.taskStatus})`
      : `PR #${checked.data.prNumber}`;
  const count = blockers.length;
  const preview = {
    text: `Unverified ${target}, ${count} blocker${count === 1 ? '' : 's'}.`,
    lead: {
      cli: 'cleo session board --lead',
      mcp: 'cleo_session_board',
      params: { lead: true },
    },
  } as const;
  // Charge the text and every hold together. The fixed CLI/MCP lookup
  // belongs to the enclosing projection and never displaces a hold.
  const fits = (text: string) =>
    Buffer.byteLength(JSON.stringify({ text, reportedBlockers: blockers })) <= budget;
  if (!fits(preview.text)) return preview;
  const withHolds = { ...preview, reportedBlockers: blockers };
  const text = preview.text + ' Saved action: ' + savedNextAction;
  return fits(text) &&
    !savedNextAction.endsWith('…') &&
    matchesCheckpointAction(
      savedNextAction,
      'kind' in checked.data ? undefined : checked.data.prNumber,
    )
    ? { ...withHolds, text }
    : withHolds;
}

/** Recover a typed target or one local PR from a complete recommendation. */
export function leadActionNumber(note?: string) {
  const parsed = continuationNote.safeParse(noteValue(note));
  if (parsed.success)
    return 'kind' in parsed.data.leadHandoff ? undefined : parsed.data.leadHandoff.prNumber;
  return actionNumber(note);
}

type SavedAction = {
  actionPrStatus?: ActionPrStatus;
  nextAction?: string | null;
  continuation?: { nextActions?: string[] } | null;
};

type ActionPreview = Pick<
  NonNullable<NonNullable<ResumeProjectAnchors['continuation']>['latestNote']>,
  'text' | 'actionPrStatus' | 'lead' | 'reportedBlockers'
>;

/** Annotate only these fresh projections, never the stored rows. One request, no bodies. */
export async function checkSavedActions(
  root: string,
  preview: ActionPreview | undefined,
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
  if (
    preview?.lead &&
    (preview.actionPrStatus === 'merged' || preview.actionPrStatus === 'closed')
  ) {
    delete preview.lead;
    delete preview.reportedBlockers;
    preview.text = unavailableCheckpoint;
  }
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
