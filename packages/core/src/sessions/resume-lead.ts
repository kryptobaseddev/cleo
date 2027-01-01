/**
 * Opt-in passive lead evidence. A lead record never licenses a transfer.
 * @task T15426
 */
import { hash } from 'node:crypto';
import type { TaskPrLink, TasksUpdateQueryParams } from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  ActionPrStatus,
  AmbiguousDirection,
  LeadQueueItem,
  ResumeLeadCheckpoint,
  ResumeLeadChecks,
  ResumeLeadHandoff,
  ResumeLeadHolds,
  ResumeLeadView,
  ResumeProjectAnchors,
  ResumeTaskHandoff,
} from '@cleocode/contracts/resume.js';
import { isSettledChild, TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { readPortableProjectId } from '@cleocode/paths';
import { z } from 'zod';
import { CleoError } from '../errors.js';
import { shellQuote } from '../lib/shell-quote.js';
import type { MbxRunner } from '../orchestrate/agentmbx.js';
import type { MergeTrainGhOptions, TrainPr } from '../tasks/merge-train.js';
import {
  type HandoffSeat,
  isHandoffNote,
  isLeadQueue,
  newestLeadHandoff,
  noteValue,
  parseLeadCheckpointNote,
} from './handoff-note.js';

export { isHandoffNote, newestLeadHandoff, parseLeadCheckpointNote };

const receipt = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const number = z.number().int().positive().safe();
const nonblank = z.string().regex(/\S/);
const sourceIds = z.tuple([nonblank, nonblank]);
const actionFields = {
  blockers: z.array(nonblank),
  savedNextAction: nonblank,
};
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const continuationNote = z.object({
  /** Note count of every other open root at the save, to order a later note on it. */
  rootNotes: z.record(z.string(), z.number().int().nonnegative()).optional().catch(undefined),
  queueDigest: digest.optional(),
  headsDigest: digest.optional(),
  headsUnverified: z.literal(true).optional(),
  leadHandoff: z.union([
    z
      .object({
        sourceTaskIds: sourceIds,
        prNumber: number,
        revisionSha: revision,
        receiptId: receipt,
        ...actionFields,
        nextQueue: z.custom<LeadQueueItem[]>(isLeadQueue).optional(),
        savedPrQueue: z
          .object({
            source: z.enum(['declared', 'listing']),
            entries: z.array(z.tuple([number, revision, nonblank.nullable()])).min(1),
          })
          .strict()
          .optional(),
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
  openPRs: z.array(
    z.object({
      number,
      head: revision,
      receiptId: receipt.optional(),
      disposition: nonblank.optional().catch(undefined),
    }),
  ),
});

/**
 * Mark a typed checkpoint note whose author could not be verified as the project lead
 * (T15649). The mark sits beside the handoff, so every reader still parses the note.
 *
 * @param note - A note from {@link linkedCheckpointNote}, or a retirement.
 * @param seat - What was known about the author.
 * @returns The same note with its class and `unverified: true`.
 */
export function markUnverified(note: string, seat: HandoffSeat): string {
  return JSON.stringify({ ...JSON.parse(note), seat, unverified: true });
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
  refuse?: (reason: string, fix?: string) => never,
  receipts?: readonly TaskPrLink[],
  mergedReceiptId?: string,
  moved?: { receiptId: string; oldSha: string; newSha: string },
) {
  const ids = [...notes.keys()].filter((id) => id !== continuation);
  if (!ids.length) return refuse?.('No separate open root is declared.');
  const { latestPrLinks } = await import('../tasks/pr-link.js');
  const rows = receipts ?? (await latestPrLinks(projectRoot, ids));
  const links = rows.filter((row) => row.prNumber === pr);
  const [latest] = links;
  if (!latest) {
    // Only a rejected write needs this diagnostic. Never authorize from a child
    // link or expand the passive reader's bounded root set.
    if (!refuse) return;
    const other = (await latestPrLinks(projectRoot, undefined, 100)).find(
      (row) => row.prNumber === pr,
    );
    const open = rows.flatMap((row) =>
      row.state === 'OPEN' ? `#${row.prNumber} on ${row.taskId}` : [],
    );
    return refuse(
      (other
        ? `The link on ${other.taskId} is outside the eligible roots. A child task or continuation cannot supply the queue receipt.`
        : 'No receipt for this PR on an eligible root.') +
        ` Open linked PRs: ${open.join(', ') || 'none'}.`,
      `Run cleo review link ${pr} --task ${ids.length === 1 ? ids[0] : `<${ids.join('|')}>`}, or pass --checkpoint-pr with an open linked PR.`,
    );
  }
  if (links.length !== 1)
    return refuse?.(
      `Multiple roots have links for this PR: ${links.map((row) => row.taskId).join(', ')}.`,
    );
  // A refresh appends a UUID. Only a passive drift report can look across revisions.
  let link = latest;
  const prior = latest.state === 'OPEN' && latest.headSha === moved?.newSha ? moved : undefined;
  const receiptId = latest.state === 'MERGED' ? mergedReceiptId : prior?.receiptId;
  if (receiptId) {
    const { prLinkHistory } = await import('../tasks/pr-link.js');
    let original: TaskPrLink | undefined;
    for (const row of await prLinkHistory(projectRoot, [latest.taskId])) {
      if (row.id !== receiptId) continue;
      if (original || row.prNumber !== pr || row.headSha !== (prior?.oldSha ?? latest.headSha))
        return;
      original = row;
    }
    if (!original) return;
    link = original;
  }
  if (link.state !== 'OPEN') return refuse?.(`The link on ${link.taskId} is ${link.state}.`);
  if (
    !link.headSha ||
    !revision.safeParse(link.headSha).success ||
    !z.string().uuid().safeParse(link.id).success ||
    !['success', 'failure', 'pending', 'none'].includes(link.ciState)
  )
    return refuse?.(`The receipt on ${link.taskId} has an invalid head, identifier or CI state.`);

  let declaredQueue: z.infer<typeof queueNote>['openPRs'] | undefined;
  // A declared queue, including an empty one, has veto power. A stale or
  // ambiguous snapshot cannot be replaced with the first matching PR.
  for (const id of ids) {
    const value = noteValue(notes.get(id));
    if (!value || typeof value !== 'object' || !('openPRs' in value)) continue;
    if (id !== link.taskId)
      return refuse?.(`The queue is on ${id} but the link is on ${link.taskId}.`);
    const queue = queueNote.safeParse(value);
    if (!queue.success) return refuse?.(`The saved queue on ${id} is malformed.`);
    declaredQueue = queue.data.openPRs;
    if (new Set(declaredQueue.map((row) => row.number)).size !== declaredQueue.length)
      return refuse?.(`The saved queue on ${id} has duplicate PR numbers and is ambiguous.`);
    const rows = declaredQueue.filter((row) => row.number === pr);
    const [row] = rows;
    if (
      !row ||
      rows.length !== 1 ||
      row.head !== link.headSha ||
      (row.receiptId !== undefined && row.receiptId !== link.id)
    )
      return refuse?.(
        `The saved queue on ${id} is stale or ambiguous for this PR. Check the number, head and receipt.`,
        `Run cleo review refresh --task ${id}, then reconcile openPRs on ${id} with the refreshed links.`,
      );
  }
  const sourceTaskIds: ResumeLeadHandoff['sourceTaskIds'] = [continuation, link.taskId];
  const revisionSha = link.headSha;
  return {
    identity: { sourceTaskIds, prNumber: pr, revisionSha, receiptId: link.id },
    digest: (
      action: ResumeLeadHandoff,
      headsUnverified?: true,
      receiptId = link.id,
      ciState: string = link.ciState,
    ) =>
      checkpointDigest(action, [
        manifest,
        sourceTaskIds,
        notes.get(link.taskId),
        receiptId,
        revisionSha,
        ciState,
        // Preserve existing checkpoint digests byte-for-byte when absent.
        ...(action.nextQueue ? ['nextQueue', JSON.stringify(action.nextQueue)] : []),
        ...(action.savedPrQueue ? [JSON.stringify(action.savedPrQueue)] : []),
        ...(headsUnverified ? ['headsUnverified'] : []),
      ]),
    ciState: link.ciState,
    declaredQueue,
  };
}

/**
 * Annotate the complete live set after a merge. A link is evidence for inspection
 * only. Reuse the checkpoint's root and receipt checks with one shared read.
 */
export async function remainingLeadHeads(
  projectRoot: string,
  continuation: string,
  notes: ReadonlyMap<string, string>,
  manifest: string,
  live: LiveHeads,
  mergedTarget: number,
) {
  const ids = [...notes.keys()].filter((id) => id !== continuation);
  if (
    !ids.length ||
    !live.nodes.length ||
    live.states[mergedTarget] !== 'merged' ||
    compareLeadQueue(notes, live, undefined, mergedTarget) === 'differs'
  )
    return live.nodes;
  const { latestPrLinks } = await import('../tasks/pr-link.js');
  const receipts = await latestPrLinks(projectRoot, ids);
  return Promise.all(
    live.nodes.map(async (head) => {
      const source = await linkedSource(
        projectRoot,
        continuation,
        notes,
        head.number,
        manifest,
        undefined,
        receipts,
      );
      const linkedRoot =
        source?.identity.revisionSha === head.headRefOid
          ? source.identity.sourceTaskIds[1]
          : undefined;
      return { ...head, linkedRoot };
    }),
  );
}

/** Checkpoint repair guidance. The short form drops examples after holds have been selected. @internal */
export function targetFix(pr?: number, short = false) {
  if (pr === undefined)
    return 'Keep PR references out of a task checkpoint. Write counts in words or put them in the notes.';
  const target = `Name only PR #${pr}.`;
  return short
    ? target
    : `${target} Put later PRs after "Queue after it: #..." and conditions in --blocker. Write counts in words or put them in the notes.`;
}

// These references are for display only. Never use them for a lookup, receipt or target choice.
function queueItems(text: string): LeadQueueItem[] {
  const refs = [
    ...text.matchAll(
      /(?:#|\bPR[\s:-]*#?|\bpull(?: request[\s:]|s?\/)\s*#?|\bgh\s+pr\s+\w+\s+)([1-9]\d{0,9})\b/gi,
    ),
  ];
  return refs.map((ref, index) => {
    const entry = text.slice(ref.index, refs[index + 1]?.index);
    const head = /(?:\b(?:at|head|fix)\s+|@)([a-f\d]{7,64})\b/i.exec(entry)?.[1];
    return { prNumber: Number(ref[1]), ...(head && { head }), text: entry };
  });
}

// Only split literal section boundaries. An unmarked second target stays in the strict validator.
function splitDirection(text: string) {
  const holds = /(?:^|(?<=[.!?])\s+|(?<=[\r\n])[ \t]*)Holds:\s*(?=\S)/iu.exec(text);
  const constraints = holds ? [text.slice(holds.index + holds[0].length).trim()] : [];
  const before = holds ? text.slice(0, holds.index).trimEnd() : text;
  const marker =
    /(?:(?<=[.!?])\s+|(?<=[\r\n])[ \t]*)(?:Queue after it:\s*|Then\s+)(?=(?:PR\s*)?#[1-9]\d{0,9}\b)/iu.exec(
      before,
    );
  const nextQueue = marker ? queueItems(before.slice(marker.index + marker[0].length)) : [];
  const action = marker ? before.slice(0, marker.index).trimEnd() : before;
  return { action, nextQueue, constraints };
}

/** Preserve an unverifiable PR direction, including every byte of the original instruction. */
export function ambiguousDirection(
  saved: ResumeLeadCheckpoint,
  note: string,
  read?: string,
  readOnly = false,
  lead?: { agent: string; host: string },
): AmbiguousDirection | undefined {
  if ('kind' in saved || !checkpointAction(saved).conflict) return;
  const text = saved.savedNextAction;
  const { action, nextQueue, constraints } = splitDirection(text);
  const refs = queueItems(text);
  const namedPrs = [...new Set(refs.map(({ prNumber }) => prNumber))];
  const immediate = action.slice(Math.max(0, action.search(/\bNEXT ACTION:/i)));
  const first = queueItems(immediate);
  const queue = first.some((row) => row.prNumber !== saved.prNumber)
    ? [...first, ...nextQueue]
    : nextQueue;
  // The original stays whole. Repeating its sections can exceed the 8 KiB view on its own.
  const preview = {
    namedPrs,
    ...(action !== text && { actionText: immediate }),
    queue: queue.map(({ text: _, ...ref }) => ref),
    constraints,
  };
  const task = shellQuote(saved.sourceTaskIds[0]);
  return {
    text,
    boundPr: saved.prNumber,
    boundHead: saved.revisionSha,
    ...(Buffer.byteLength(JSON.stringify(preview)) <= 1024
      ? preview
      : {
          namedPrs: namedPrs.slice(0, 32),
          read: read ?? `cleo show ${task} --field /data/task/notes`,
        }),
    ...(!readOnly && {
      confirmCommand: `cleo update ${task} --checkpoint-pr ${saved.prNumber} --confirm-direction ${hash('sha256', note, 'hex')}`,
    }),
    ...(readOnly &&
      lead && {
        settledBy: `Only the current lead, ${lead.agent}@${lead.host}, can settle this. That lead runs cleo session board --lead to review the evidence.`,
      }),
  };
}

// Keep ambiguous numbers out of the action. Only ordinary prose can contain unbound identifiers.
function checkpointConflict(action: string, pr?: number): string | undefined {
  const prefix = 'Checkpoint action conflicts with its target.';
  const named =
    /(?:#|\b(?:gh(?:[-_]+prs?)?|prs?|pulls?(?:[\s_-]*requests?)?)(?:[\s_-]*(?:no\.?|number))?)[\s:/(_-]*$/i;
  const command = /\bgh\s+pr\b[^;\n|&]*$/i;
  const text = action.replace(
    /\b[TD]\d+\b|\bAC[1-9]\d*\b|\bv?\d+(?:\.\d+){1,3}(?:-[a-z][\w.-]*)?\b|\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?\b|\b\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?\b|\b[a-f0-9]{7,}\b/gi,
    (token, index: number) => {
      const before = action.slice(0, index);
      // A numeric PR in a command or list can also look like a short SHA.
      const number =
        /^\d+$/.test(token) && (command.test(before) || /\d(?:,|\s+(?:and|or))\s*$/i.test(before));
      return named.test(before) || number ? token : ' ';
    },
  );
  for (const word of text.matchAll(/[#\w-]+/g)) {
    const token = word[0];
    const firstDigit = token.search(/\d/);
    if (firstDigit < 0) continue;
    const before = text.slice(0, word.index);
    const identifier =
      /^[a-z]/i.test(token) &&
      !token.includes('#') &&
      !named.test(token.slice(0, firstDigit)) &&
      !named.test(before);
    if (identifier) {
      if (command.test(before)) return `${prefix} Ambiguous command argument "${token}".`;
      continue;
    }
    for (const [digits] of token.matchAll(/\d+/g)) {
      if (digits !== pr?.toString()) return `${prefix} Unexpected number ${digits} in "${token}".`;
    }
  }
  // No authenticated repository binding is available in a historical preview.
  // Treat repository overrides and qualified targets as unverifiable.
  // Recognize the standalone readiness probe only. A generic path after
  // a check verb could also name /owner/repo or a remote API target.
  const references = action.replace(
    /(?:^|\s)(?:check|verify|probe|get|head)\s+\/api\/ready(?=[.,]?(?:\s|$))/gi,
    ' ',
  );
  if (/(?:^|[^\w-])(?:-R|--repo\b|GH_REPO\s*=)|[\w.-]+\/[\w.-]+/.test(references))
    return prefix + ' Cannot verify the repository.';
  return undefined;
}

/**
 * Prepare a checkpoint without writing. Check every PR revision against one
 * bounded listing. If unavailable, retain the local evidence as unverified.
 */
export async function linkedCheckpointNote(
  projectRoot: string,
  continuation: string,
  notes: ReadonlyMap<string, string>,
  manifest: string,
  input: Pick<
    TasksUpdateQueryParams,
    'checkpointPr' | 'checkpointTask' | 'notes' | 'checkpointBlockers'
  >,
  rootNotes: Readonly<Record<string, number>>,
  refuse?: (reason: string, fix?: string) => never,
  confirmationRead?: string,
) {
  const parsed = z
    .object({
      checkpointPr: number.optional(),
      checkpointTask: nonblank.optional(),
      notes: nonblank,
      checkpointBlockers: z.array(nonblank).default([]),
    })
    .safeParse(input);
  if (!parsed.success)
    return refuse?.(
      `Invalid or blank checkpoint field: ${parsed.error.issues[0]?.path.join('.')}.`,
    );
  const {
    checkpointPr,
    checkpointTask,
    notes: direction,
    checkpointBlockers: blockers,
  } = parsed.data;
  // Never let a section label inside a command hide a different target or repository.
  const {
    action: savedNextAction,
    nextQueue,
    constraints,
  } = checkpointPr && !/\bgh\b|--repo\b|\x60/i.test(direction)
    ? splitDirection(direction)
    : { action: direction, nextQueue: [], constraints: [] };
  if (!savedNextAction.trim()) return refuse?.('Supply one action before the queue or holds.');
  blockers.push(...constraints);
  const conflict = checkpointConflict(savedNextAction, checkpointPr);
  if (conflict) {
    // @sync-invariant none:input-shape Reject contradictory prose before appending a note.
    throw new CleoError(ExitCode.VALIDATION_ERROR, conflict, { fix: targetFix(checkpointPr) });
  }
  if (checkpointTask) {
    if (checkpointPr !== undefined) return refuse?.('Choose a PR or a task, never both.');
    const source = await taskSource(projectRoot, continuation, notes, checkpointTask, manifest);
    if (!source) return;
    const action = { ...source.identity, blockers, savedNextAction };
    const roots = [...notes.keys()].filter((id) => id !== continuation);
    return boundedCheckpoint(encodeCheckpoint(action, source.digest(action), rootNotes), roots);
  }
  if (!checkpointPr) return;
  const source = await linkedSource(
    projectRoot,
    continuation,
    notes,
    checkpointPr,
    manifest,
    refuse,
  );
  if (!source) return;
  const root = source.identity.sourceTaskIds[1];
  const live = await readLeadPrHeads(projectRoot);
  if (live) {
    const heads = new Map(live.nodes.map(({ number, headRefOid }) => [number, headRefOid]));
    const rows = source.declaredQueue ?? [
      { number: checkpointPr, head: source.identity.revisionSha },
    ];
    const stale = rows.find((row) => heads.get(row.number) !== row.head);
    if (stale)
      return refuse?.(
        `PR #${stale.number} moved or closed.`,
        `Run cleo review refresh --task ${root}.` +
          (source.declaredQueue
            ? ` Reconcile openPRs on ${root} with the live heads and refreshed receipts.`
            : ''),
      );
  }
  const headsUnverified = live ? undefined : true;
  if (source.ciState !== 'success') blockers.push(`PR #${checkpointPr} CI: ${source.ciState}`);
  const leadHandoff: ResumeLeadHandoff = {
    ...source.identity,
    blockers,
    savedNextAction,
    ...(nextQueue.length > 0 && { nextQueue }),
  };
  // The order of the tuples is significant. Only a declared row can supply
  // a disposition. Do not copy arbitrary PR text or infer priority from prose.
  const encode = (queue: ResumeLeadHandoff['savedPrQueue'], listing?: LiveHeads) => {
    const action = queue ? { ...leadHandoff, savedPrQueue: queue } : leadHandoff;
    const digest = source.digest(action, headsUnverified);
    return encodeCheckpoint(
      action,
      digest,
      rootNotes,
      listing && headsDigest(digest, listing),
      headsUnverified,
    );
  };
  if (source.declaredQueue) {
    const rows = source.declaredQueue;
    // A single bare head is already recorded by prNumber and revisionSha.
    if (rows.length > 1 || rows[0]?.disposition) {
      const packed = encode({
        source: 'declared',
        entries: rows.map(({ number, head, disposition }) => [number, head, disposition ?? null]),
      });
      // Declared dispositions are part of the instruction. Never downgrade
      // them silently to a heads-only checksum.
      return boundedCheckpoint(packed, [root], confirmationRead);
    }
  } else if (live) {
    if (live.nodes.length > 1) {
      const packed = encode(
        {
          source: 'listing',
          entries: live.nodes.map(({ number, headRefOid }) => [number, headRefOid, null]),
        },
        live,
      );
      if (checkpointBytes(packed) <= MAX_CHECKPOINT_NOTE_BYTES) return packed;
    }
    const complete = encode(undefined, live);
    if (checkpointBytes(complete) <= MAX_CHECKPOINT_NOTE_BYTES) return complete;
  }
  // If the optional comparison would displace instructions or holds, keep
  // the complete local checkpoint and let the comparison remain unknown.
  return boundedCheckpoint(encode(undefined), [root], confirmationRead);
}

// The lead board shares one copy of the action between the note and the handoff,
// so the note is charged once. The rest of its 8 KB stays free for the other
// roots, the holds and the cursor.
const MAX_CHECKPOINT_NOTE_BYTES = 5120;

/** The JSON bytes the stored note takes, with the UTC stamp tasks.update puts before it. */
function checkpointBytes(note: string) {
  return Buffer.byteLength(JSON.stringify(note)) + 'YYYY-MM-DD HH:MM:SS UTC: '.length;
}

/** Refuse an oversized checkpoint by its size, never as a failed binding (T15702). */
function boundedCheckpoint(note: string, roots: readonly string[], confirmationRead?: string) {
  const bytes = checkpointBytes(note);
  if (bytes <= MAX_CHECKPOINT_NOTE_BYTES) return note;
  // This is our own encoded wrapper. Measure the escaped contributions,
  // including multibyte characters, only on the rejection path.
  const { savedNextAction, blockers, savedPrQueue, nextQueue } = JSON.parse(note)
    .leadHandoff as ResumeLeadHandoff;
  const weight = (value: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
  const notes = weight(savedNextAction) + (nextQueue ? weight(nextQueue) : 0);
  const holds = weight(blockers);
  const queue = savedPrQueue ? weight(savedPrQueue) : 0;
  const field = queue > Math.max(notes, holds) ? 'openPRs' : holds > notes ? 'blockers' : 'notes';
  // @sync-invariant none:input-shape Refuse before appending a checkpoint.
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    `The checkpoint is ${bytes} bytes and the limit is ${MAX_CHECKPOINT_NOTE_BYTES}. Nothing was saved.`,
    {
      codeName: 'E_CHECKPOINT_TOO_LARGE',
      // Holds stay in the typed note, where every board read shows them.
      fix: confirmationRead
        ? `Read the original direction with ${confirmationRead}. Save a shorter checkpoint with --note and preserve every hold in --blocker.`
        : field === 'openPRs'
          ? `Check openPRs[].disposition and the declared queue size on ${roots[0]}. Keep every hold. Shortening --note alone cannot reduce the saved queue.`
          : field === 'blockers'
            ? 'Keep every hold in --blocker. Shorten repeated explanations, preserving the condition for lifting each hold.'
            : `Run cleo update ${roots.length === 1 ? roots[0] : `<${roots.join('|')}>`} --note "<full context>" first. Then save a short checkpoint: --note names the next action, that task ID and the UTC time of its note, with one --blocker for every hold.`,
      details: {
        field,
        bytes,
        limitBytes: MAX_CHECKPOINT_NOTE_BYTES,
      },
    },
  );
}

function encodeCheckpoint(
  leadHandoff: ResumeLeadCheckpoint,
  queueDigest: string,
  rootNotes: Readonly<Record<string, number>>,
  headsDigest?: string,
  headsUnverified?: true,
) {
  return JSON.stringify({
    leadHandoff,
    queueDigest,
    headsDigest,
    headsUnverified,
    rootNotes,
    keepsHolds: true,
  });
}

/** `drifted` is a saved handoff whose evidence changed: shown and labelled, never verified. */
type CheckedHandoff = EngineResult<ResumeLeadCheckpoint> & {
  headsUnverified?: true;
  /** Saved by a version that checked no PR heads and did not say so. */
  older?: boolean;
  unboundQueue?: string;
  drifted?: ResumeLeadCheckpoint;
  /** Which saved source differs now. */
  cause?: string;
  ambiguousDirection?: AmbiguousDirection;
  status?: 'unconfirmed';
  historicalBlockers?: readonly string[];
};

// Pre-T15589 writers put context and instructions in one field. Split only at
// sentence boundaries, never inside a command or a qualified PR reference.
function checkpointAction(saved: ResumeLeadCheckpoint) {
  const text = saved.savedNextAction;
  const pr = 'kind' in saved ? undefined : saved.prNumber;
  const conflict = checkpointConflict(text, pr);
  if (!conflict) return { action: text };
  if (pr === undefined) return { conflict };
  const sentences = text.split(/(?<=[.!?])\s+|[\r\n]+/u);
  const targets = sentences.filter((sentence) => actionNumber(sentence) !== undefined);
  const [action] = targets;
  if (!action || targets.length !== 1 || sentences.length === 1) return { conflict };
  const problem = checkpointConflict(action, pr);
  if (problem) return { conflict: problem };

  // Only discount facts in separate prose. A command, condition, other PR,
  // qualified repository or unexplained number still vetoes the whole read.
  const context = text.replace(action, '').trim();
  if (
    !context ||
    /#|\b(?:prs?\b|pr\d|pulls?\b|gh\b|merge\b|close\b|stop\b|hold\b|not\b|never\b|if\b|until\b|unless\b)/i.test(
      context,
    )
  )
    return { conflict };
  const rest = context
    .replace(/\bv\d+\b(?:\/[\w.-]+)*/gi, ' ')
    .replace(
      /(?:^|\blane \d+ has )\d+ (?:(?:open|outstanding|pending) )?(?:items?|reviews?|heads?|checks?|comments?|approvals?|workers?|jobs?|tests?)\b/gi,
      ' ',
    );
  return checkpointConflict(rest) ? { conflict } : { action, context };
}

/**
 * Read only saved revisions. Version 2026.12.19 pinned its separate queue by digest.
 *
 * @param projectRoot - Project holding the local PR receipts.
 * @param continuation - Task declared as the continuation.
 * @param note - Complete saved handoff note from that task.
 * @param sources - Declared open roots and manifest in the same read.
 * @returns The saved heads, limited to the target when a separate queue cannot be verified.
 * @internal
 */
export async function readLeadCheckpointHeads(
  projectRoot: string,
  continuation: string,
  note: string,
  sources: Parameters<typeof leadCheckpointPreview>[3],
) {
  const parsed = parseLeadCheckpointNote(note);
  if (!parsed || 'kind' in parsed.leadHandoff) return [];
  const saved = parsed.leadHandoff;
  if (saved.savedPrQueue) {
    return saved.savedPrQueue.entries.map(([number, headRefOid]) => ({ number, headRefOid }));
  }
  if (parsed.queueDigest && sources && sources.notes.get(continuation) === note) {
    const checked = await readCheckpointSource(
      continuation,
      sources.notes,
      projectRoot,
      sources.manifest,
    );
    if (checked.success && !checked.unboundQueue) {
      const queue = queueNote.safeParse(noteValue(sources.notes.get(saved.sourceTaskIds[1])));
      if (queue.success)
        return queue.data.openPRs.map(({ number, head }) => ({ number, headRefOid: head }));
    }
  }
  return [{ number: saved.prNumber, headRefOid: saved.revisionSha }];
}

/** Only expose a usable action when both its evidence and explicit target agree. */
export async function readLeadHandoff(
  continuation: string,
  notes: ReadonlyMap<string, string>,
  projectRoot: string,
  manifest: string,
  confirmedMerged?: number,
): Promise<CheckedHandoff> {
  const checked = await readCheckpointSource(
    continuation,
    notes,
    projectRoot,
    manifest,
    confirmedMerged,
  );
  const saved = checked.success ? checked.data : checked.drifted;
  if (!saved) return checked;
  const { action, context, conflict } = checkpointAction(saved);
  if (conflict) {
    const ambiguous = ambiguousDirection(saved, notes.get(continuation) ?? '');
    if (!checked.success && !ambiguous) return checked;
    // @sync-invariant none:local-only Preserve the stored instruction for inspection.
    const refused = engineError<ResumeLeadCheckpoint>('E_VALIDATION', conflict, {
      details: 'context-only',
      fix:
        checked.success && checked.older
          ? 'Read the root notes and verify the current target before saving a new checkpoint.'
          : targetFix('kind' in saved ? undefined : saved.prNumber),
    });
    if (!ambiguous) return { ...refused, older: checked.success && checked.older };
    return {
      ...(checked.success ? refused : { ...checked, drifted: undefined }),
      status: 'unconfirmed',
      historicalBlockers: saved.blockers,
      ambiguousDirection: ambiguous,
    };
  }
  if (checked.success && action && context)
    return { ...checked, data: { ...saved, savedNextAction: action, historicalContext: context } };
  return checked;
}

/** The heads a separate declared queue note saved, when the checkpoint carries none (T15916). @internal */
export function declaredQueueHeads(note?: string): (readonly [number: number, head: string])[] {
  const queue = queueNote.safeParse(noteValue(note));
  return queue.success ? queue.data.openPRs.map(({ number, head }) => [number, head]) : [];
}

/** Name the local source that no longer matches a saved PR checkpoint, so drift never reads as a moved head (T15916). */
async function sourceChange(
  projectRoot: string,
  saved: ResumeLeadHandoff,
  { queueDigest, headsUnverified, rootNotes }: z.infer<typeof continuationNote>,
  source: Awaited<ReturnType<typeof linkedSource>>,
): Promise<string> {
  const pr = `PR #${saved.prNumber}`;
  const [lead, root] = saved.sourceTaskIds;
  if (!source) return `The link or saved queue for ${pr} on ${root} no longer resolves.`;
  const { sourceTaskIds, revisionSha, receiptId } = source.identity;
  if (sourceTaskIds[1] !== root) return `${pr} is now linked on ${sourceTaskIds[1]}, not ${root}.`;
  if (revisionSha !== saved.revisionSha)
    return `The link for ${pr} on ${root} now records head ${revisionSha}, saved ${saved.revisionSha}.`;
  // Restoring one saved value must reproduce the digest exactly, so the cause is proven.
  const ci = ['success', 'failure', 'pending', 'none'].find(
    (state) => source.digest(saved, headsUnverified, saved.receiptId, state) === queueDigest,
  );
  if (ci && (ci !== source.ciState || receiptId !== saved.receiptId))
    return ci === source.ciState
      ? `Only the link receipt for ${pr} was refreshed; its head is unchanged.`
      : `CI for ${pr} went from ${ci} to ${source.ciState}; its head is unchanged.`;
  const unchanged = `the linked head of ${pr} is unchanged${receiptId === saved.receiptId ? '' : ', though its receipt was refreshed'}.`;
  const seen = rootNotes?.[root];
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const task = await (await getTaskAccessor(projectRoot)).loadSingleTask(root);
  const added = (task?.notes?.length ?? 0) - (seen ?? Number.NaN);
  // The digest covers all three sources at once, so claim only what the note count proves.
  if (added > 0) return `${root} (the PR queue) has ${added} newer note(s); ${unchanged}`;
  return added === 0
    ? `The saved action or its blockers on ${lead}, or the latest note on ${root}, were edited in place, or the project anchors changed; ${unchanged}`
    : `The saved action on ${lead}, the latest note on ${root} (the PR queue) or the project anchors changed; ${unchanged}`;
}

/** Join only the visible task notes and, for linked checkpoints, their exact current PR receipt. */
async function readCheckpointSource(
  continuation: string,
  notes: ReadonlyMap<string, string>,
  projectRoot: string,
  manifest: string,
  confirmedMerged?: number,
): Promise<CheckedHandoff> {
  const parsed = continuationNote.safeParse(noteValue(notes.get(continuation)));
  if (!parsed.success)
    // @sync-invariant none:local-only This projection leaves unstructured task notes intact.
    return engineError('E_VALIDATION', 'No typed handoff.', {
      fix: 'Report the lead, actions, holds and PR order with exact IDs from every root note. Verify before acting.',
    });
  const saved = parsed.data.leadHandoff;
  const [lead, queue] = saved.sourceTaskIds;
  // Every save since T15916 counts the root notes. 2026.12.19 did not, and checked no PR heads (T15980).
  const older =
    !!parsed.data.queueDigest &&
    !parsed.data.rootNotes &&
    !parsed.data.headsDigest &&
    !parsed.data.headsUnverified &&
    !('savedPrQueue' in saved && saved.savedPrQueue);
  if ('kind' in saved) {
    const source = await taskSource(projectRoot, continuation, notes, queue, manifest);
    if (
      lead === continuation &&
      source &&
      source.identity.taskUpdatedAt === saved.taskUpdatedAt &&
      source.identity.taskStatus === saved.taskStatus &&
      source.digest(saved) === parsed.data.queueDigest
    )
      return { ...engineSuccess(saved), older };
    return {
      // @sync-invariant none:local-only Stale evidence is never a current action.
      ...engineError<ResumeLeadCheckpoint>('E_VALIDATION', 'Task checkpoint source changed.', {
        fix: 'Recheck the target, claim and queue.',
      }),
      drifted: lead === continuation ? saved : undefined,
    };
  }
  if (parsed.data.queueDigest) {
    const source = await linkedSource(
      projectRoot,
      continuation,
      notes,
      saved.prNumber,
      manifest,
      undefined,
      undefined,
      saved.prNumber === confirmedMerged ? saved.receiptId : undefined,
    );
    if (
      lead === continuation &&
      source &&
      source.identity.sourceTaskIds[1] === queue &&
      !(source.declaredQueue && parsed.data.headsDigest) &&
      source.digest(saved, parsed.data.headsUnverified) === parsed.data.queueDigest &&
      saved.receiptId === source.identity.receiptId &&
      saved.revisionSha === source.identity.revisionSha
    ) {
      // An automatic listing verifies revisions, never instructions in a prose root.
      return {
        ...engineSuccess(saved),
        headsUnverified: parsed.data.headsUnverified,
        older,
        unboundQueue: source.declaredQueue ? undefined : queue,
      };
    }
    const cause = await sourceChange(projectRoot, saved, parsed.data, source);
    return {
      // @sync-invariant none:local-only A changed receipt is not an instruction to mutate the project.
      ...engineError<ResumeLeadCheckpoint>('E_VALIDATION', 'Checkpoint source changed.', {
        fix: `${cause} Recheck the queue and PR link before saving a new action.`,
      }),
      cause,
      drifted: lead === continuation ? saved : undefined,
    };
  }
  const other = queueNote.safeParse(noteValue(notes.get(queue)));
  const matches = other.success
    ? other.data.openPRs.filter((pr) => pr.number === saved.prNumber)
    : [];
  if (
    saved.savedPrQueue ||
    saved.nextQueue ||
    lead !== continuation ||
    queue === lead ||
    matches.length !== 1 ||
    matches[0]?.receiptId !== saved.receiptId ||
    matches[0].head !== saved.revisionSha
  ) {
    const [row] = matches;
    const listed = `The queue on ${queue} lists PR #${saved.prNumber}`;
    const cause = !other.success
      ? `The latest note on ${queue} is not a PR queue.`
      : matches.length !== 1
        ? `${listed} ${matches.length} times.`
        : row?.head !== saved.revisionSha
          ? `${listed} at ${row?.head}, saved ${saved.revisionSha}.`
          : row.receiptId !== saved.receiptId
            ? `${listed} with another receipt; its head is unchanged.`
            : undefined;
    return {
      // @sync-invariant none:local-only Conflicting evidence disables the passive view only.
      ...engineError<ResumeLeadCheckpoint>('E_VALIDATION', 'Handoff mismatch.', {
        fix: `${cause ? `${cause} ` : ''}Reconcile sources, PR head and receipt.`,
      }),
      cause,
      drifted: lead === continuation && queue !== lead ? saved : undefined,
    };
  }
  // A legacy receipt proves the selected PR fields only. Without a digest,
  // even a matching queue can carry new instructions outside those fields.
  return { ...engineSuccess(saved), unboundQueue: queue };
}

// A successful empty connection and an incomplete response must never be
// confused. Query the count and the heads together, without bodies or cache.
const checkRun = z.object({
  name: nonblank,
  databaseId: number,
  status: nonblank,
  conclusion: nonblank.nullable(),
  checkSuite: z
    .object({
      workflowRun: z
        .object({ runNumber: number, workflow: z.object({ databaseId: number }) })
        .nullable(),
    })
    .nullable(),
});
const checkContexts = z
  .object({
    totalCount: z.number().int().nonnegative(),
    nodes: z.array(
      z.union([
        checkRun,
        z.object({
          context: nonblank,
          state: z.enum(['SUCCESS', 'FAILURE', 'ERROR', 'EXPECTED', 'PENDING']),
        }),
      ]),
    ),
  })
  .refine((c) => c.nodes.length === c.totalCount);

// A PR rollup includes merge policy and superseded attempts. Reduce only complete,
// head-matched connections. The same job name in another workflow is independent.
function latestChecks(
  contexts: z.infer<typeof checkContexts>,
  pr: number,
  ci: ResumeLeadChecks,
  required: string[] | null,
) {
  const successful = new Set<string>();
  const latest = new Map<string, z.infer<typeof checkRun>>();
  const runs = new Map<number, number>();
  const states: string[] = [];
  for (const entry of contexts.nodes) {
    const run = 'checkSuite' in entry && entry.checkSuite?.workflowRun;
    if (run)
      runs.set(
        run.workflow.databaseId,
        Math.max(runs.get(run.workflow.databaseId) ?? 0, run.runNumber),
      );
  }
  for (const entry of contexts.nodes) {
    if ('context' in entry) {
      if (entry.context === 'cleo/merge-close') {
        ci.mergeClose ??= {};
        ci.mergeClose[pr] = entry.state;
      } else {
        states.push(entry.state);
        if (entry.state === 'SUCCESS') successful.add(entry.context);
      }
      continue;
    }
    const run = entry.checkSuite?.workflowRun;
    if (run && runs.get(run.workflow.databaseId) !== run.runNumber) continue;
    const key = JSON.stringify([run?.workflow.databaseId, entry.name]);
    if ((latest.get(key)?.databaseId ?? 0) < entry.databaseId) latest.set(key, entry);
  }
  for (const job of latest.values()) {
    const state = job.status === 'COMPLETED' ? (job.conclusion ?? 'UNKNOWN') : 'PENDING';
    states.push(state);
    if (state === 'SUCCESS') successful.add(job.name);
  }
  if (
    states.some((s) =>
      [
        'FAILURE',
        'ERROR',
        'CANCELLED',
        'TIMED_OUT',
        'ACTION_REQUIRED',
        'STARTUP_FAILURE',
        'STALE',
      ].includes(s),
    )
  )
    ci.failed.push(pr);
  else if (states.some((s) => s === 'PENDING' || s === 'EXPECTED')) ci.pending.push(pr);
  else if (
    successful.size > 0 &&
    required?.every((name) => successful.has(name)) &&
    states.every((s) => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(s))
  )
    ci.passed++;
  else ci.unknown.push(pr);
}

const lastCommit = z.object({
  nodes: z.tuple([
    z.object({
      commit: z.object({ oid: revision, statusCheckRollup: z.object({ contexts: checkContexts }) }),
    }),
  ]),
});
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
          pageInfo: z.object({ hasNextPage: z.boolean() }),
          nodes: z.array(
            z.object({
              number,
              headRefOid: revision,
              // A missing or malformed rollup cannot substantiate a passing check.
              commits: lastCommit.nullish().catch(null),
            }),
          ),
        })
        .optional(),
    }),
  }),
});

/** An explicit wait can suppress a reminder, never attest a head or authorize work. */
export function isLeadWait(action: string) {
  return /^\s*(?:next action:\s*)?(?:wait(?:ing)? (?:for|on|until)|await(?:ing)?)\s+\S/i.test(
    action,
  );
}

/** Local PR references only. Never look up a qualified or clipped reference here. */
export function actionReferences(text?: string | null) {
  if (!text || typeof text !== 'string' || text.endsWith('…') || /[^\s(]#\d|\/pull\/\d/i.test(text))
    return;
  return new Set(
    Array.from(text.matchAll(/(?:^|[\s(])(?:#|PR\s+#?)([1-9]\d{0,9})\b/gi), (m) => Number(m[1])),
  );
}

/**
 * Compare a refused checkpoint with an already complete live listing (T15773).
 * A missing number in historical text may have been an issue. Never label it
 * closed or merged, treat it as an instruction, or send it to GitHub.
 * @internal
 */
export function leadPrMismatch(saved: ResumeLeadCheckpoint, heads: LiveHeads['nodes']): string {
  if ('kind' in saved) return '';
  const current = new Map(heads.map(({ number, headRefOid }) => [number, headRefOid]));
  const entries = saved.savedPrQueue?.entries;
  const revisions = new Map(entries?.map(([number, head]) => [number, head] as const));
  if (
    entries &&
    (revisions.size !== entries.length || revisions.get(saved.prNumber) !== saved.revisionSha)
  )
    return '';
  const ids = entries ? revisions.keys() : actionReferences(saved.savedNextAction);
  if (!ids) return '';
  const absent: number[] = [];
  const changed: number[] = [];
  for (const id of ids) {
    if (id > 2147483647) return '';
    if (!current.has(id)) absent.push(id);
    else if (entries && current.get(id) !== revisions.get(id)) changed.push(id);
  }
  const describe = (label: string, numbers: number[]) =>
    numbers.length
      ? label +
        numbers
          .slice(0, 3)
          .map((id) => '#' + id)
          .join(', ') +
        (numbers.length > 3 ? ` (+${numbers.length - 3})` : '') +
        '.'
      : '';
  return [describe('No open PR matches ', absent), describe('Head differs for ', changed)]
    .filter(Boolean)
    .join(' ');
}

// Only repository-local, unambiguous references. Never interpolate saved prose
// in GraphQL. A state describes a PR, not the validity of the instruction.
function actionNumber(text?: string | null): number | undefined {
  const refs = actionReferences(text);
  if (!refs) return;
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
  holds?: ResumeLeadHolds,
) {
  const checked = await checkpointPreview(projectRoot, taskId, note, sources, budget, !!holds);
  return checked && holds
    ? { ...checked, text: heldText(holds, checked.text), handoffState: 'held' as const, holds }
    : checked;
}

/** A hold is quoted before anything the saved handoff says. */
function heldText(holds: ResumeLeadHolds, rest: string) {
  const [first] = holds.notes;
  const more = holds.total > 1 ? ` (${holds.total} holds in total)` : '';
  return `Held by ${first?.taskId}: ${first?.text}${more} ${rest}`;
}

async function checkpointPreview(
  projectRoot: string,
  taskId: string,
  note: string | undefined,
  sources: { notes: ReadonlyMap<string, string>; manifest: string } | undefined,
  budget: number,
  held: boolean,
) {
  const historical = { text: unavailableCheckpoint };
  if (!note) return { text: 'Large note. Read the pinned source.' };
  const value = noteValue(note);
  // A retired handoff (`leadHandoff: null`) is an ordinary note.
  if (!value || typeof value !== 'object' || !('leadHandoff' in value) || !value.leadHandoff)
    return;
  if (!sources) return historical;
  const checked = await readCheckpointSource(taskId, sources.notes, projectRoot, sources.manifest);
  const saved = checked.success ? checked.data : checked.drifted;
  if (!saved) return historical;
  const older = checked.success && checked.older;
  const handoffState =
    checked.headsUnverified || older
      ? undefined
      : checked.success
        ? ('current' as const)
        : ('drifted' as const);
  const { blockers } = saved;
  const { action } = checkpointAction(saved);
  const target =
    'kind' in saved
      ? `task ${saved.sourceTaskIds[1]} (${saved.taskStatus})`
      : `PR #${saved.prNumber}`;
  const count = blockers.length;
  const preview = {
    text: `${held ? 'Drifted, do not follow:' : older ? 'Saved by an older version, PR heads not checked:' : checked.success ? 'Unverified' : 'Drifted, verify before acting:'} ${target}, ${count} blocker${count === 1 ? '' : 's'}.`,
    handoffState,
    // Its own field: the cause must never take a blocker's room in the text.
    ...(checked.cause && { driftCause: checked.cause }),
    lead: {
      cli: older ? 'cleo session board --lead --prs' : 'cleo session board --lead',
      mcp: 'cleo_session_board',
      params: { lead: true, ...(older && { prs: true }) },
    },
  } as const;
  // Charge the text and every hold together. The fixed CLI/MCP lookup
  // belongs to the enclosing projection and never displaces a hold.
  const fits = (text: string) =>
    Buffer.byteLength(JSON.stringify({ text, reportedBlockers: blockers })) <= budget;
  if (!fits(preview.text)) return preview;
  const withHolds = { ...preview, reportedBlockers: blockers };
  if (!action || action.endsWith('…')) return withHolds;
  const text = preview.text + ' Saved action: ' + action;
  return fits(text) ? { ...withHolds, text } : withHolds;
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
  'text' | 'actionPrStatus' | 'lead' | 'reportedBlockers' | 'holds' | 'checkpoint'
>;

/** Annotate only these fresh projections, never the stored rows. One request, no bodies. */
export async function checkSavedActions(
  root: string,
  preview: ActionPreview | undefined,
  rows: SavedAction[],
) {
  const { ids, apply } = savedActionChecks(preview, rows);
  const live = ids.length ? await readLeadPrHeads(root, ids, false) : null;
  apply(live?.states);
}

/** Stage action checks so the board can request their states with the queue. */
export function savedActionChecks(
  preview: ActionPreview | undefined,
  rows: SavedAction[],
  hasCheckpoint = !!preview?.checkpoint,
) {
  const targets = new Map<SavedAction, number>();
  const add = (row: SavedAction, id?: number) => {
    row.actionPrStatus = 'unknown';
    if (id) targets.set(row, id);
  };
  if (preview && !hasCheckpoint) add(preview, leadActionNumber(preview.text));
  for (const row of rows) {
    const actions = row.continuation?.nextActions;
    if (row.nextAction || actions?.length)
      add(
        row,
        actionNumber(row.nextAction || (Array.isArray(actions) ? actions.join(' ') : undefined)),
      );
  }
  const ids = [...new Set(targets.values())].slice(0, 32);
  function apply(states?: Record<number, ActionPrStatus>) {
    for (const [row, id] of targets) row.actionPrStatus = states?.[id] ?? 'unknown';
    if (
      preview?.lead &&
      (preview.actionPrStatus === 'merged' || preview.actionPrStatus === 'closed')
    ) {
      delete preview.lead;
      delete preview.reportedBlockers;
      preview.text = preview.holds
        ? heldText(preview.holds, unavailableCheckpoint)
        : unavailableCheckpoint;
    }
  }
  return { ids, apply };
}

const actionState = z
  .object({
    number,
    state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
    mergedAt: z.string().datetime().nullish().catch(null),
    headRefOid: revision.optional(),
  })
  .nullable();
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

// The full board needs the same fields as the merge train, including paths from this head.
const queueNodes = z.array(
  z
    .object({
      number,
      headRefOid: revision,
      headRefName: nonblank,
      isCrossRepository: z.boolean(),
      isDraft: z.boolean(),
      body: z.string(),
      baseRefName: nonblank,
      labels: z.object({ nodes: z.array(z.object({ name: nonblank })) }),
      files: z
        .object({
          pageInfo: z.object({ hasNextPage: z.boolean() }),
          nodes: z.array(z.object({ path: nonblank, changeType: nonblank })),
        })
        .nullable(),
    })
    .transform(
      (pr): TrainPr => ({
        number: pr.number,
        headSha: pr.headRefOid,
        ...(!pr.isCrossRepository && { headRef: pr.headRefName }),
        isDraft: pr.isDraft,
        body: pr.body,
        baseRef: pr.baseRefName,
        labels: pr.labels.nodes.map(({ name }) => name),
        ...(pr.files &&
          !pr.files.pageInfo.hasNextPage && {
            files: pr.files.nodes.map(({ path, changeType }) => ({
              path,
              change: changeType.toLowerCase(),
            })),
          }),
      }),
    ),
);

/** Read checkpoint states with the requested open listing or default-branch merge count. */
export async function readLeadPrHeads(
  projectRoot: string,
  actions: number[] = [],
  includeHeads: boolean | 'withChecks' | { queue: MergeTrainGhOptions } = true,
  checkpointIds: number[] = [],
  since?: string | null,
) {
  try {
    const { resolveEvidenceExecutionRoot } = await import('../tasks/evidence.js');
    const { MERGE_TRAIN_PR_LIMIT, runMergeTrainGh } = await import('../tasks/merge-train.js');
    const ids = [...new Set([...actions, ...checkpointIds])];
    if (
      actions.length > 32 ||
      ids.length > 256 ||
      ids.some((id) => !Number.isSafeInteger(id) || id < 1 || id > 2147483647)
    )
      return null;
    // Only a briefing needs head aliases. A null timestamp still checks revisions without a merge count.
    const fields =
      !includeHeads && since !== undefined ? 'number state headRefOid' : 'number state';
    const requests = ids
      .map(
        (id) =>
          `p${id}:pullRequest(number:${id}){${fields}${checkpointIds.length ? ' mergedAt' : ''}}`,
      )
      .join(' ');
    const queue = typeof includeHeads === 'object' ? includeHeads.queue : undefined;
    const queueFields = queue
      ? ' headRefName isCrossRepository isDraft body baseRefName labels(first:100){nodes{name}} files(first:100){pageInfo{hasNextPage} nodes{path changeType}}'
      : '';
    const cwd = resolveEvidenceExecutionRoot(projectRoot);
    const base = since
      ? ((await import('../git/base-ref.js')).resolveDefaultBranchRef(cwd)?.branch ?? 'main')
      : undefined;
    const search = since ? 'search(query:$merged,type:ISSUE,first:1){issueCount}' : '';
    const checks =
      includeHeads === 'withChecks'
        ? ' commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){totalCount nodes{... on CheckRun{databaseId name status conclusion checkSuite{workflowRun{runNumber workflow{databaseId}}}} ... on StatusContext{context state}}}}}}}'
        : '';
    const query = (checkFields: string, timeoutMs: number, signal?: AbortSignal) => {
      const heads = includeHeads
        ? `pullRequests(first:$limit,states:OPEN){totalCount pageInfo{hasNextPage} nodes{number headRefOid${queueFields}${checkFields}}}`
        : '';
      return runMergeTrainGh(
        [
          'api',
          'graphql',
          '-F',
          'owner={owner}',
          '-F',
          'name={repo}',
          ...(includeHeads ? ['-F', `limit=${MERGE_TRAIN_PR_LIMIT}`] : []),
          ...(since
            ? [
                '-F',
                `merged=repo:{owner}/{repo} is:pr is:merged base:${base} merged:>${new Date(since).toISOString().slice(0, 19)}Z`,
              ]
            : []),
          '-f',
          `query=query($owner:String!, $name:String!${includeHeads ? ', $limit:Int!' : ''}${since ? ', $merged:String!' : ''}) { repository(owner:$owner, name:$name){id ${heads} ${requests}} ${search}}`,
        ],
        cwd,
        {
          timeoutMs,
          signal,
          ...queue,
          acceptPartialGraphql: (out) => missingActionsOnly(out, ids),
        },
      );
    };
    // Reserve the last part of the five-second budget for a smaller heads-only read.
    const signal = checks ? AbortSignal.timeout(3500) : undefined;
    const out = await query(checks, 5000, signal).catch((error) => {
      if (!signal?.aborted) throw error;
      return query('', 1500);
    });
    const response = JSON.parse(out);
    if (response.errors !== undefined && !missingActionsOnly(out, ids)) return null;
    const repo = response.data.repository;
    const { id, pullRequests } = liveRepository.parse(response).data.repository;
    if (includeHeads && !pullRequests) return null;
    const nodes = pullRequests?.nodes ?? [];
    const truncated = pullRequests?.pageInfo.hasNextPage;
    if (pullRequests) {
      const expected = queue
        ? Math.min(pullRequests.totalCount, MERGE_TRAIN_PR_LIMIT)
        : pullRequests.totalCount;
      if (
        nodes.length !== expected ||
        nodes.length > MERGE_TRAIN_PR_LIMIT ||
        truncated !== nodes.length < pullRequests.totalCount
      )
        return null;
    }
    nodes.sort((a, b) => a.number - b.number);
    if (nodes.some((pr, i) => pr.number === nodes[i - 1]?.number)) return null;
    const states: Record<number, ActionPrStatus> = {};
    const mergedAt: Record<number, string> = {};
    for (const number of ids) {
      // The complete listing already proves a secondary open head. Absence never proves a merge.
      if (!actions.includes(number) && repo[`p${number}`] === undefined) {
        states[number] = nodes.some((node) => node.number === number) ? 'verified-open' : 'unknown';
        continue;
      }
      const pr = actionState.parse(repo[`p${number}`]);
      if (pr && pr.number !== number) return null;
      if (
        includeHeads &&
        !(truncated && pr?.state === 'OPEN') &&
        nodes.some((node) => node.number === number) !== (pr?.state === 'OPEN')
      )
        return null;
      states[number] = pr ? statuses[pr.state] : 'unknown';
      if (pr?.state === 'MERGED' && pr.mergedAt) mergedAt[number] = pr.mergedAt;
      if (!includeHeads && pr?.state === 'OPEN' && pr.headRefOid)
        nodes.push({ number, headRefOid: pr.headRefOid });
    }
    const checksTimedOut = signal?.aborted;
    let ci: ResumeLeadChecks | undefined;
    if (checks && nodes.length) {
      const { defaultMergeCloseDeps } = await import('../tasks/merge-close.js');
      const required = await defaultMergeCloseDeps
        .requiredChecks(projectRoot, 'pull_request')
        .catch(() => null);
      ci = { passed: 0, failed: [], pending: [], unknown: [] };
      for (const { number, headRefOid, commits } of nodes) {
        const commit = commits?.nodes[0].commit;
        if (commit?.oid === headRefOid)
          latestChecks(commit.statusCheckRollup.contexts, number, ci, required);
        else ci.unknown.push(number);
      }
    }
    const count = z.number().int().nonnegative().safeParse(response.data.search?.issueCount);
    return {
      id,
      // Only revisions belong in the saved queue digest. The live cursor also covers CI.
      nodes: nodes.map(({ number, headRefOid }) => ({ number, headRefOid })),
      states,
      ...(Object.keys(mergedAt).length && { mergedAt }),
      ...(ci && { ci }),
      ...(checksTimedOut && { checksTimedOut }),
      ...(queue && { open: queueNodes.parse(repo.pullRequests.nodes) }),
      ...(since && { mergesToMainSince: count.success ? count.data : null }),
    };
  } catch {
    // API diagnostics may contain private repository or account details.
    return null;
  }
}

type LiveHeads = NonNullable<Awaited<ReturnType<typeof readLeadPrHeads>>>;

/** Restore listing revisions only. Membership, order and the repository must still match. */
export function matchesListing(
  parsed: ReturnType<typeof parseLeadCheckpointNote>,
  live: LiveHeads,
) {
  if (!parsed?.queueDigest || !parsed.headsDigest || !('prNumber' in parsed.leadHandoff))
    return false;
  const queue = parsed.leadHandoff.savedPrQueue;
  if (
    queue?.source !== 'listing' ||
    queue.entries.length !== live.nodes.length ||
    queue.entries.some(([number], i) => live.nodes[i]?.number !== number)
  )
    return false;
  const nodes = queue.entries.map(([number, headRefOid]) => ({ number, headRefOid }));
  return headsDigest(parsed.queueDigest, { ...live, nodes }) === parsed.headsDigest;
}

/** Bind the sorted complete listing to this repository and this exact checkpoint. */
function headsDigest(checkpoint: string, live: LiveHeads) {
  return hash('sha256', JSON.stringify([checkpoint, live.id, live.nodes]), 'hex');
}

/**
 * Compare saved revisions with the existing live read. Never return an action or transfer authority.
 * @internal
 */
export async function leadHeadChanges(
  projectRoot: string,
  continuation: string,
  sources: Parameters<typeof leadCheckpointPreview>[3],
  live: LiveHeads,
): Promise<ResumeLeadView['prs']['headChanges']> {
  if (!sources) return;
  const { notes, manifest } = sources;
  const parsed = continuationNote.safeParse(noteValue(notes.get(continuation)));
  if (!parsed.success || !parsed.data.queueDigest) return;
  const { leadHandoff: saved, queueDigest, headsDigest: digest, headsUnverified } = parsed.data;
  if (
    'kind' in saved ||
    saved.sourceTaskIds[0] !== continuation ||
    checkpointAction(saved).conflict
  )
    return;
  const root = saved.sourceTaskIds[1];
  const current = new Map(live.nodes.map((pr) => [pr.number, pr.headRefOid]));
  const primary = current.get(saved.prNumber);
  if (!primary || live.states[saved.prNumber] !== 'verified-open') return;
  const source = await linkedSource(
    projectRoot,
    continuation,
    notes,
    saved.prNumber,
    manifest,
    undefined,
    undefined,
    undefined,
    primary !== saved.revisionSha
      ? { receiptId: saved.receiptId, oldSha: saved.revisionSha, newSha: primary }
      : undefined,
  );
  if (
    !source ||
    source.identity.sourceTaskIds[1] !== root ||
    source.identity.receiptId !== saved.receiptId ||
    source.identity.revisionSha !== saved.revisionSha ||
    source.digest(saved, headsUnverified) !== queueDigest ||
    (source.declaredQueue && digest)
  )
    return;

  const entries =
    saved.savedPrQueue?.entries.map(([number, head, disposition]) => ({
      number,
      head,
      disposition,
    })) ?? source.declaredQueue;
  const revisions = new Map(entries?.map((row) => [row.number, row.head]));
  if (
    entries &&
    (revisions.size !== entries.length ||
      revisions.size !== current.size ||
      revisions.get(saved.prNumber) !== saved.revisionSha ||
      entries.some((row) => !current.has(row.number)))
  )
    return;
  revisions.set(saved.prNumber, saved.revisionSha);
  // Older saves may only have a digest. Restoring the known revisions must reproduce it exactly.
  if (
    digest &&
    headsDigest(queueDigest, {
      ...live,
      nodes: live.nodes.map((pr) => ({
        ...pr,
        headRefOid: revisions.get(pr.number) ?? pr.headRefOid,
      })),
    }) !== digest
  )
    return;
  const rows: NonNullable<ResumeLeadView['prs']['headChanges']>['rows'] = [];
  const { reviewVerdictsFor } = await import('../tasks/review-verdict.js');
  for (const [number, oldSha] of revisions) {
    const newSha = current.get(number);
    if (!newSha || newSha === oldSha) continue;
    const disposition = entries?.find((row) => row.number === number)?.disposition;
    const verdicts = (await reviewVerdictsFor(projectRoot, root, number))
      .filter((v) => v.headSha === oldSha)
      .map(({ ac, verdict }) => ({ ac, verdict }));
    rows.push({
      number,
      oldSha,
      newSha,
      historical: { ...(disposition && { disposition }), verdicts },
    });
  }
  if (!rows.length) return;
  return {
    state: 'head-moved',
    scope: entries || digest ? 'queue' : 'primary-only',
    fix: `cleo review refresh --task ${root}`,
    rows,
  };
}

/** Compare either a declared queue or a verified checkpoint's saved listing. */
export function compareLeadQueue(
  notes: ReadonlyMap<string, string>,
  live: LiveHeads,
  verifiedContinuation?: string,
  mergedTarget?: number,
): 'unknown' | 'differs' | 'matches' {
  let saved: z.infer<typeof queueNote> | undefined;
  for (const note of notes.values()) {
    const value = noteValue(note);
    if (!value || typeof value !== 'object' || !('openPRs' in value)) continue;
    const parsed = queueNote.safeParse(value);
    if (saved || !parsed.success) return 'unknown';
    saved = parsed.data;
  }
  if (!saved) {
    if (!verifiedContinuation) return 'unknown';
    const checkpoint = continuationNote.safeParse(noteValue(notes.get(verifiedContinuation)));
    if (!checkpoint.success || !checkpoint.data.queueDigest || !checkpoint.data.headsDigest)
      return 'unknown';
    return headsDigest(checkpoint.data.queueDigest, live) === checkpoint.data.headsDigest
      ? 'matches'
      : 'differs';
  }
  const heads = new Map(saved.openPRs.map((pr) => [pr.number, pr.head]));
  if (heads.size !== saved.openPRs.length) return mergedTarget ? 'differs' : 'unknown';
  // Compare the remainder only for a passive inspection hint. The board
  // still reports drift against the full saved queue.
  if (mergedTarget !== undefined && !heads.delete(mergedTarget)) return 'differs';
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

/** AgentMBX's mark on a seat whose holder it lost sight of, while the lease stands (T16196). */
const unverifiedSeat = z.object({
  state: z.literal('stale'),
  evidence: z.enum(['unknown', 'unverified']),
  liveness: z.object({
    state: z.literal('unknown'),
    unverified: z.object({
      reason: z.string().regex(/^[a-z-]{1,40}$/),
      last_confirmed: z.string().datetime().nullable().catch(null),
    }),
  }),
});

/** A lease-bound wait and a private correlation key for an uncertain start. */
export type WaitSeat = { lease: string; native: string };

function nativeWaitIdentity(project: string | null, id: string) {
  return hash('sha256', JSON.stringify([project, id]));
}

/** Correlate only one unambiguous native harness, never a tab, worker name or task. */
export async function callerWaitIdentity(
  project: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const { TERMINAL_KEY_SOURCES } = await import('./terminal-identity.js');
  const own = new Set<string>();
  for (const { kind, envVar } of TERMINAL_KEY_SOURCES) {
    const value = env[envVar] ?? process.env[envVar];
    if (kind === 'provider' && value) own.add(value);
  }
  const [id] = own;
  return own.size === 1 && id ? nativeWaitIdentity(project, id) : null;
}

/** AgentMBX lets another agent take a lost seat only in these modes, and only with a signed mode (T16193). */
const claimMode = z.object({
  mode: z.object({ mode: z.enum(['balanced', 'yolo']), authorized: z.literal(true) }),
});

/** The harness session behind a live lead. Compared here only: the id never leaves this module. */
const seatHolder = z.object({
  liveness: z.object({ session: z.object({ session_id: z.string().min(1) }) }),
});

/**
 * Observe the lead, and whether the caller's own harness session holds the seat
 * (T15646). Only a live, authoritative local lease counts. A worker, a separately
 * named agent or a harness nested in the lead's inherits the lead's session id
 * without being the lead, so each of those is refused.
 *
 * @param root - Project root.
 * @param expected - The declared project id.
 * @param runner - Replaces the AgentMBX CLI (tests).
 * @returns The observation, `held`, false whenever it cannot be proven, and `missing` when
 *   AgentMBX is not installed or disabled, which is no failed read. `claimable` when the lead
 *   mode lets another agent claim a seat that is lost.
 */
export async function observeLeadSeat(root: string, expected: string | null, runner?: MbxRunner) {
  let raw: unknown;
  const incumbent = await observeLead(root, expected, runner, (state) => {
    raw = state;
  });
  const holder = seatHolder.safeParse(raw);
  const { CLEO_AGENT_ROLE: role, CLEO_AGENT_ID: agent } = process.env;
  if (
    incumbent.state !== 'live' ||
    !incumbent.liveness?.authoritative ||
    incumbent.liveness.scope !== 'native' ||
    !holder.success
  )
    return {
      incumbent,
      held: false,
      waitSeat: null,
      ...(raw === NOT_INSTALLED && { missing: true as const }),
      ...(claimMode.safeParse(raw).success && { claimable: true as const }),
    };
  // Wait evidence follows one native lease, even when the same named lead
  // restarts. Never persist the provider's raw session identifier.
  const lease = hash(
    'sha256',
    JSON.stringify([
      expected,
      incumbent.epoch,
      incumbent.head?.agent,
      incumbent.head?.host,
      holder.data.liveness.session.session_id,
    ]),
  );
  const waitSeat = {
    lease,
    native: nativeWaitIdentity(expected, holder.data.liveness.session.session_id),
  };
  if (role === 'worker' || role === 'subagent' || (agent && agent !== incumbent.head?.agent))
    return { incumbent, held: false, waitSeat, claimable: undefined };
  const held = (await callerWaitIdentity(expected)) === waitSeat.native;
  return { incumbent, held, waitSeat, claimable: undefined };
}

/**
 * Whether AgentMBX names this agent as the live lead, in the caller's own conversation (T16745).
 *
 * @param root - Project root.
 * @param name - The agent's name.
 * @returns `false` whenever it cannot be proven.
 * @task T16745
 */
export async function isVerifiedLead(root: string, name: string): Promise<boolean> {
  const { readDeclaredProjectIdentity } = await import('@cleocode/paths');
  const projectId = readDeclaredProjectIdentity(root)?.projectId ?? null;
  const { held, incumbent } = await observeLeadSeat(root, projectId);
  return held && 'head' in incumbent && incumbent.head?.agent === name;
}

/** What {@link observeLead} hands on when there is no AgentMBX to ask. */
const NOT_INSTALLED = 'not-installed';

/** Read a fresh observation only for a matching portable project. No cache or lease. */
export async function observeLead(
  root: string,
  expected: string | null,
  runner?: MbxRunner,
  onState?: (state: unknown) => void,
) {
  const unknown = (reason: string) => ({ state: 'unknown' as const, reason });
  try {
    const project = readPortableProjectId(root);
    if (project.status !== 'valid' || project.projectId !== expected) return unknown('identity');
    const { runnerOf } = await import('../orchestrate/agentmbx.js');
    const run = runnerOf(runner);
    const disabled = !runner && process.env['CLEO_AGENTMBX_DISABLE'] === '1';
    const result = await run(['lead', 'state', '--project', root, '--json'], { timeoutMs: 1500 });
    if (result.missing) {
      onState?.(NOT_INSTALLED);
      return unknown(disabled ? 'disabled' : 'unavailable');
    }
    if (result.exitCode !== 0) return unknown(result.exitCode === null ? 'timeout' : 'unavailable');
    const raw = JSON.parse(result.stdout);
    onState?.(raw);
    const parsed = observation.safeParse(raw);
    if (!parsed.success) return unknown('invalid');
    const { key, epoch, state, evidence, head, liveness } = parsed.data;
    if (key !== expected) return unknown('project-mismatch');
    // Neither proof of life nor a free seat. A lead that is truly stale has no such mark.
    const lost = unverifiedSeat.safeParse(raw);
    if (head && lost.success) {
      const { reason, last_confirmed: lastConfirmed } = lost.data.liveness.unverified;
      return { state: 'unverified' as const, reason, lastConfirmed, epoch, head };
    }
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
