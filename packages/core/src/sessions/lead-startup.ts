/**
 * Passive startup evidence retained by a host, independently of model tool selection.
 * @task T15596
 */
import {
  GOAL_RUN_STATES,
  RESUME_GOAL_BYTES,
  RESUME_GOAL_LINE_BYTES,
} from '@cleocode/contracts/goal-runtime.js';
import type { ResumeGoal, ResumeLeadRead } from '@cleocode/contracts/resume.js';
import type { ResolvedProject } from '@cleocode/paths';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { z } from 'zod';
import { getProjectRoot } from '../project-scope.js';

type LeadQuery = ResumeLeadRead['params'] & { readonly prs: true; readonly cursor?: string };
type ReadBoard = (projectRoot: string, params: LeadQuery) => Promise<unknown>;

// Accept the installed board without leadTransfer as well as the newer explicit refusal.
// Keep the original note strings and checkpoint fields, including a split note's JSON target.
const observation = z.object({
  cloud: z
    .string()
    .max(128)
    .regex(/^[ -~]+$/)
    .optional()
    .catch(undefined),
  authority: z.literal('evidence-only'),
  projectId: z.string().min(1),
  incumbent: z.looseObject({
    state: z.string(),
    head: z.looseObject({ agent: z.string(), host: z.string() }).nullish(),
    liveness: z
      .looseObject({
        scope: z.string(),
        authoritative: z.boolean(),
        heartbeat_age_s: z.number().nonnegative().nullable(),
      })
      .nullish(),
  }),
  prCheck: z.looseObject({ state: z.string() }),
  actionPrStatus: z.string(),
  leadTransfer: z.looseObject({ authorized: z.literal(false) }).optional(),
  holds: z.looseObject({ total: z.number(), notes: z.array(z.unknown()) }).optional(),
});
const checkpoint = z.looseObject({
  sourceTaskIds: z.tuple([z.string(), z.string()]),
  savedNextAction: z.string().min(1),
  blockers: z.array(z.string()),
});
const JOB_LOOKUP = 'cleo session job list';
const JOB_COUNT = /^(?:\d+ jobs|Jobs unreadable): cleo session job list$/;
/** Another save of the handoff. A reply with any other command loses only this field. */
const namedSave = z
  .looseObject({
    author: z.string(),
    text: z.string(),
    read: z
      .string()
      .regex(/^cleo show \S+ --recent-notes 1 --before-note \d+ --field \/data\/task\/notePage$/),
  })
  .optional()
  .catch(undefined);
const harnessJobs = z.object({
  available: z.boolean(),
  items: z.array(
    z.object({
      id: z.string(),
      kind: z.string().optional(),
      owner: z.string().optional(),
      target: z.string().optional(),
      host: z.string().optional(),
      remoteId: z.string().optional(),
      status: z.enum(['live', 'gone', 'unknown']),
      needsRearm: z.boolean(),
      rearmCommand: z.string().optional(),
      holdReason: z.string().optional(),
    }),
  ),
  omitted: z.number().int().nonnegative(),
  cli: z.literal(JOB_LOOKUP),
});
// Accept counts only. A malformed local observation is a coverage gap, never
// a reason to discard STOPs or to project arbitrary diagnostics into a prompt.
const count = z.number().int().nonnegative();
const goalRead = z.enum(['cleo goal status', 'cleo goal status --open']);
const goalState = z.enum([...GOAL_RUN_STATES, 'files-missing', 'not-driven', 'unrecognized']);
const goal: z.ZodType<ResumeGoal> = z
  .union([
    z.object({ status: z.literal('none') }),
    z.object({
      status: z.literal('unknown'),
      state: z.string().optional(),
      read: goalRead,
    }),
    // Strict: a goal with a damaged fact must not pass as one whose facts were left out.
    z.strictObject({ status: goalState, line: z.string().optional(), read: goalRead }),
    z.object({
      status: goalState,
      selection: z.enum(['latest-live', 'latest-open', 'latest-finished']).optional(),
      goal: z.string().min(1),
      line: z.string().optional(),
      step: z.string().optional(),
      text: z.string().optional(),
      usage: z
        .object({
          tokenBudget: count.nullable(),
          tokensUsed: count,
          secondsUsed: count,
          turnBudget: count.optional(),
          secondsBudget: count.optional(),
        })
        .optional(),
      planChange: z
        .object({ plan: z.string(), to: z.string(), next: z.string().nullable() })
        .optional(),
      from: z.array(z.string()).optional(),
      became: z.array(z.string()).optional(),
      runId: z.string().min(1),
      proven: count,
      total: count,
      counts: z.record(z.string(), count),
      byCriterion: z.record(z.string().min(1), z.string().min(1)).optional(),
      updatedAt: count,
      stalledSince: count.optional(),
      next: z
        .object({
          id: z.string().min(1),
          status: z.string().min(1),
          statement: z.string().optional(),
        })
        .optional(),
      read: goalRead,
    }),
  ])
  .refine((row) => {
    const { line, ...facts } = { line: undefined, ...row };
    if (Buffer.byteLength(JSON.stringify(facts)) > RESUME_GOAL_BYTES) return false;
    if (line && Buffer.byteLength(line) > RESUME_GOAL_LINE_BYTES) return false;
    if (!('counts' in row)) return true;
    if ((row.counts['pass'] ?? 0) !== row.proven) return false;
    if (Object.values(row.counts).reduce((a, b) => a + b, 0) !== row.total) return false;
    if (!row.byCriterion) return true;
    if (row.next && row.byCriterion[row.next.id] !== row.next.status) return false;
    const states = Object.values(row.byCriterion);
    return (
      states.length === row.total &&
      Object.entries(row.counts).every(
        ([status, n]) => states.filter((state) => state === status).length === n,
      )
    );
  });
const DECISION_ID = /^D[\w-]+$/;
const runs = z
  .object({
    active: count,
    waiting: count,
    historical: count,
    unknown: count,
    unregistered: count,
    gaps: z
      .array(
        z.enum([
          'admission-incomplete',
          'runners-incomplete',
          'project-unavailable',
          'checkouts-unavailable',
          'run-scope-unknown',
          'registrations-unavailable',
          'duplicate-runner',
        ]),
      )
      .max(7)
      .optional(),
  })
  .refine((row) => row.unregistered <= row.active + row.waiting + row.unknown);
const board = observation.extend({
  goal: goal.optional().catch({ status: 'unknown', read: 'cleo goal status' }),
  governed: runs.nullish().catch(null),
  reviewChildTasks: z
    .object({
      ids: z
        .array(z.string().regex(/^[A-Za-z0-9_-]{1,80}$/))
        .min(1)
        .max(8),
      more: z.literal(true).optional(),
    })
    .or(z.literal('incomplete'))
    .optional()
    .catch('incomplete'),
  pendingQuestions: z
    .object({
      count: count.nullable(),
      read: z.union([
        z.string().regex(/^cleo ask show D[0-9]+$/),
        z.literal('cleo briefing --field /data/openQuestions'),
      ]),
    })
    .optional()
    .catch({ count: null, read: 'cleo briefing --field /data/openQuestions' }),
  changedSinceSave: z
    .object({
      count: count.nullable(),
      more: z.literal('cleo memory decision-find --limit 20').optional(),
      items: z
        .array(
          z.object({
            id: z.string().regex(DECISION_ID),
            cited: z.literal(true).optional(),
            answer: z.string().optional(),
            supersededBy: z.string().regex(DECISION_ID).optional(),
            decision: z.string().optional(),
            read: z.string().regex(/^cleo (?:ask show|memory decision-get) D[\w-]+$/),
          }),
        )
        .max(3),
    })
    .optional()
    .catch({ count: null, items: [] }),
  anchors: z.string(),
  source: z.string().nullish(),
  index: z.string().nullish(),
  withheldRead: z.string().optional(),
  directives: z
    .looseObject({
      current: z.array(z.looseObject({ id: z.string().optional(), text: z.string() })),
      omitted: z.looseObject({ read: z.string() }).optional(),
    })
    .optional(),
  sessionHoldsIncomplete: z.string().optional(),
  unscannedSessions: z.number().int().positive().optional(),
  recentSessionHolds: z
    .union([
      z.array(
        z.object({
          sessionId: z.string().min(1),
          endedAt: z.string().min(1),
          unreadable: z.boolean().optional(),
          note: z.string().optional(),
          blockers: z.array(z.string()).optional(),
        }),
      ),
      z.literal('cleo session board --lead --cursor holds.first'),
    ])
    .optional(),
  continuation: z.string().min(1).nullable(),
  open: z.record(z.string(), z.number().int().nonnegative()),
  handoff: z.discriminatedUnion('success', [
    z.looseObject({ success: z.literal(false) }),
    // Parsing a shaped object reorders keys, which would corrupt noteParts.
    z.object({
      success: z.literal(true),
      data: z.custom<z.infer<typeof checkpoint>>((value) => checkpoint.safeParse(value).success),
    }),
  ]),
  handoffState: z.enum(['current', 'drifted', 'held', 'partial']).optional(),
  // Who stands behind the handoff, and the saves beside it (T16164).
  unverified: z.literal(true).optional(),
  lastVerified: namedSave,
  unverifiedSave: namedSave,
  roots: z.array(z.looseObject({ id: z.string(), status: z.string() })),
  historicalBlockers: z.array(z.string()).optional(),
  // A full board replaces its pointer with the job count.
  next: z
    .union([z.literal('cleo session board'), z.string().regex(JOB_COUNT)])
    .optional()
    .catch(undefined),
  mcp: z.literal('cleo_session_board').optional().catch(undefined),
  // Retain the fixed passive worker lookup only. A changed or unrecognized
  // hint must not discard the checkpoint or inject a command into the host.
  localOrca: z
    .object({
      cli: z.literal('cleo session board --workers'),
      mcp: z.literal('cleo_session_board'),
      params: z.object({ workers: z.literal(true) }),
    })
    .optional()
    .catch(undefined),
  // An unrecognized shape is a gap to look up, not a reason to lose the checkpoint.
  harnessJobs: harnessJobs
    .optional()
    .catch({ available: false, items: [], omitted: 0, cli: JOB_LOOKUP }),
  headsRead: z
    .string()
    .regex(/^cleo session board --lead --cursor heads\.0\.[A-Za-z0-9_-]{43}$/)
    .optional()
    .catch(undefined),
  openPrHeads: z
    .array(
      z.object({
        number: z.number().int().positive(),
        linkedRoot: z.string().min(1).optional(),
        headRefOid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
      }),
    )
    .optional(),
  refreshCursor: z
    .string()
    .regex(/^refresh\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/)
    .optional(),
  recheckCursor: z
    .string()
    .regex(/^lead\.[A-Za-z0-9_-]{43}$/)
    .nullable(),
});
const checked = observation.extend({ unchanged: z.literal(true) });
const response = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true), data: z.unknown() }),
  z.object({
    success: z.literal(false),
    error: z.object({
      code: z.union([z.string(), z.number()]).optional(),
      codeName: z.string().optional(),
    }),
  }),
]);
type Board = z.infer<typeof board>;

/** A one-shot native host uses the same passive read as CLI and MCP session.board.
 * No inherited session binding, project note or model-selected input is required.
 * With a typed handoff, `resume` is the view `cleo resume` prints and `incomplete` lists
 * the gaps in that view (T15646). Only a project without one gets the lead `board`.
 * @internal
 */
export async function readLeadStartup(cwd: string) {
  const projectRoot = getProjectRoot(cwd);
  const projectId = readDeclaredProjectIdentity(projectRoot)?.projectId;
  if (!projectId) return null;
  const { computeLeadContinuity, freeSeatOf, readResumeLead } = await import('./resume-board.js');
  // A failed view throws, so the host shows its refusal instead of a longer board.
  const resume = await computeLeadContinuity(projectRoot);
  if (resume) {
    const { leadViewIncomplete } = await import('./resume-lead-view.js');
    const incomplete = leadViewIncomplete(resume);
    const seatFree = freeSeatOf(resume.notice);
    return { transferAuthorized: false as const, incomplete, board: null, resume, seatFree };
  }
  const read = createLeadStartup(async (root, params) => ({
    success: true,
    data: await readResumeLead(root, true, params.prs),
  }));
  const evidence = await read({ projectRoot, projectId });
  const seatFree = freeSeatOf(evidence.board?.leadTransfer?.['notice']);
  return { ...evidence, resume: null, seatFree };
}

function projectEvidence(value: Board) {
  const { recheckCursor, refreshCursor: _refreshCursor, ...data } = value;
  const incomplete: string[] = [];
  if (data.anchors !== 'valid') incomplete.push('anchors');
  if (data.source !== 'resolved') incomplete.push('source');
  if (data.index != null && data.index !== 'resolved') incomplete.push('index');
  if (!data.continuation) incomplete.push('continuation');
  if (!data.roots.length) incomplete.push('roots');
  if (data.pendingQuestions?.count === null) incomplete.push('owner questions');
  if (data.goal && data.goal.status !== 'none' && !('runId' in data.goal)) incomplete.push('goal');
  if (data.changedSinceSave?.count === null) incomplete.push('decision changes');
  if (!recheckCursor) incomplete.push('cursor');
  const { head, liveness, state } = data.incumbent;
  if (
    state !== 'live' ||
    !head ||
    !liveness?.authoritative ||
    liveness.scope !== 'native' ||
    liveness.heartbeat_age_s === null
  )
    incomplete.push('incumbent');
  if (!data.handoff.success) incomplete.push('handoff');
  if (
    data.governed === null ||
    (data.governed &&
      (!data.localOrca ||
        data.governed.unknown ||
        data.governed.unregistered ||
        data.governed.gaps?.length))
  )
    incomplete.push('governed runs');
  if (data.reviewChildTasks === 'incomplete' || data.reviewChildTasks?.more)
    incomplete.push('child task updates');
  const { harnessJobs: jobs, next } = data;
  if ((jobs && (!jobs.available || jobs.omitted)) || (next && next !== 'cleo session board'))
    incomplete.push('jobs');
  if (data.directives?.omitted) incomplete.push('directives');
  if (data.sessionHoldsIncomplete || typeof data.recentSessionHolds === 'string')
    incomplete.push('session holds');
  if (
    data.prCheck.state !== 'live' ||
    data.prCheck.headsOmitted ||
    !data.openPrHeads ||
    data.prCheck.open !== data.openPrHeads.length
  )
    incomplete.push('PR heads');
  if (data.prCheck.savedQueue === 'differs') incomplete.push('changed PR queue');
  else if (data.prCheck.state === 'live' && data.prCheck.savedQueue !== 'matches')
    incomplete.push('unknown PR queue');
  if (
    !data.roots.some((r) => r.id === data.continuation) ||
    data.roots.some(
      (r) =>
        r.status !== 'resolved' ||
        r.unreadable ||
        r.withheld ||
        r.beforeNote !== r.total ||
        (r.total &&
          !r.note &&
          !r.noteParts &&
          !(
            data.handoff.success &&
            r.id === data.continuation &&
            typeof r.queueRead === 'object' &&
            r.queueRead !== null &&
            'count' in r.queueRead &&
            typeof r.queueRead.count === 'number' &&
            Number.isSafeInteger(r.queueRead.count) &&
            r.queueRead.count > 0 &&
            'cli' in r.queueRead &&
            r.queueRead.cli === `cleo show ${r.id} --recent-notes 1 --before-note ${r.beforeNote}`
          )),
    )
  )
    incomplete.push('notes');
  return { transferAuthorized: false as const, incomplete, board: data };
}

/**
 * Create one reader per host session. Supply the CLI or MCP session.board transport
 * returning the unwrapped LAFS envelope. The same project and options are required
 * for every cursor check. Use an advertised refresh cursor to receive a replacement
 * on drift. Legacy stale cursors cost one fresh read. On other failures
 * the previous snapshot is discarded and the model receives no historical fallback.
 * No read establishes the caller's authority or authorizes an action.
 * @task T15596
 */
export function createLeadStartup(read: ReadBoard) {
  let retained: { root: string; value: Board } | undefined;
  let generation = 0;
  return async (project: Pick<ResolvedProject, 'projectRoot' | 'projectId'>) => {
    const current = ++generation;
    const { projectId, projectRoot } = project;
    const previous =
      retained?.root === projectRoot && retained.value.projectId === projectId
        ? retained.value
        : undefined;
    retained = undefined;
    const unavailable = { transferAuthorized: false as const, incomplete: ['board'], board: null };
    const query = { lead: true, prs: true } as const;
    try {
      let value: Board | undefined;
      if (previous?.recheckCursor) {
        const reply = response.parse(
          await read(projectRoot, {
            ...query,
            cursor: previous.refreshCursor ?? previous.recheckCursor,
          }),
        );
        if (reply.success) {
          const check = checked.safeParse(reply.data);
          if (check.success) {
            const { unchanged: _, ...fresh } = check.data;
            // An older or budget-limited reader may omit the current age. Never reuse a stale one.
            value = { ...previous, ...fresh, cloud: fresh.cloud };
          } else if (previous.refreshCursor) {
            // Replace the entire snapshot. No old note, hold or cursor can
            // cross into the new evidence, even if it is a refusal.
            value = board.parse(reply.data);
          } else return unavailable;
        } else if (
          previous.refreshCursor ||
          (reply.error.codeName ?? reply.error.code) !== 'E_CURSOR_STALE'
        )
          return unavailable;
      }
      if (!value) {
        const reply = response.parse(await read(projectRoot, query));
        if (!reply.success) return unavailable;
        value = board.parse(reply.data);
      }
      if (current !== generation || value.projectId !== projectId) return unavailable;
      // A linked revision can point only to a separately resolved project root.
      for (const { linkedRoot } of value.openPrHeads ?? []) {
        if (
          linkedRoot &&
          (linkedRoot === value.continuation ||
            !value.roots.some((root) => root.id === linkedRoot && root.status === 'resolved'))
        )
          return unavailable;
      }
      // A consumer may manipulate its copy while composing model context.
      const result = projectEvidence(value);
      if (
        value.recheckCursor &&
        value.pendingQuestions?.count !== null &&
        !result.incomplete.includes('governed runs') &&
        !result.incomplete.includes('child task updates')
      )
        retained = { root: projectRoot, value: structuredClone(value) };
      return result;
    } catch {
      // Diagnostics may include paths or process output. They are not model context.
      return unavailable;
    }
  };
}
