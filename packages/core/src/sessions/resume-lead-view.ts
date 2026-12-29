/**
 * Fit the lead's typed handoff into the few KB `cleo resume` prints first.
 * @task T15646
 */
import type { LiveRelease } from '@cleocode/contracts';
import type {
  AmbiguousDirection,
  ResumeHarnessJobs,
  ResumeLeadHold,
  ResumeLeadJob,
  ResumeLeadNote,
  ResumeLeadOmission,
  ResumeLeadView,
} from '@cleocode/contracts/resume.js';
import { holdsWarning } from '../dispatch/mvi-projection.js';
import { cutChanges } from '../tasks/owner-ask.js';
import { DIRECTIVE_BUDGET_BYTES, holdExcerpts, recoveredMark } from './handoff.js';
import { HOLD_CHECK_BRIEF, unshownHolds } from './task-holds.js';

/** Ceiling for the lead view, in UTF-8 bytes of JSON. */
export const RESUME_LEAD_BYTES = 4096;

/** Ceiling when the action, holds and blockers leave no room under {@link RESUME_LEAD_BYTES}, for a root note included. */
export const RESUME_LEAD_MAX_BYTES = 8192;

/** A source note before it is cut: its text and the command that prints it whole. */
export interface LeadNoteSource {
  at: string | null;
  text: string;
  read: string;
}

/** A hold, with its 1-based position in the task's notes when a task carries it. */
export type LeadHoldSource = ResumeLeadHold & {
  noteNumber?: number;
  /** A standing directive that is not a STOP or HOLD: left out before any hold or blocker is. */
  rule?: true;
  /** Left at the end of a session that is not the lead's: gives way to any other (T16129). */
  foreign?: true;
  /** On a task below the roots. There may be hundreds, so one read lists all that do not fit. */
  below?: true;
};

/** Everything the view shows, uncut. */
export interface LeadViewSource
  extends Omit<
    ResumeLeadView,
    | 'holds'
    | 'directives'
    | 'inFlight'
    | 'harnessJobs'
    | 'clipped'
    | 'omitted'
    | 'partial'
    | 'budget'
  > {
  more: { lead: string; board: string };
  /** What a view past {@link RESUME_LEAD_BYTES} says instead, so that no hold pays for a check line. */
  brief?: Pick<ResumeLeadView, 'holdsCheck' | 'outsideHolds' | 'workers'>;
  /** The command that prints the handoff note whole. */
  handoffRead: string;
  /** Re-read the same open revisions when only a prefix fits. */
  headsRead?: string;
  /** Most important first: the last ones are the first left out. */
  holds: LeadHoldSource[];
  directives: (LeadNoteSource & { taskId: string })[];
  inFlight: (Omit<ResumeLeadView['inFlight'][number], 'note'> & { note?: LeadNoteSource })[];
  /** Every registered job, most urgent first. */
  harnessJobs?: ResumeHarnessJobs;
  /** What the reads behind this view already left out. */
  omitted: ResumeLeadOmission[];
}

/** Bytes per directive, bytes per task note, and rows kept per list. */
type Step = readonly [noteBytes: number, taskBytes: number, rows: number];

/** From roomy to bare. */
const STEPS: readonly Step[] = [
  [1600, 240, 20],
  [1000, 240, 20],
  [600, 200, 16],
  [400, 160, 12],
  [240, 120, 10],
  [120, 80, 8],
  [80, 0, 8],
  [0, 0, 4],
];
const BARE: Step = [0, 0, 0];

/** Most task ids spelled out in one `cleo show` command. */
const SHOW_IDS = 40;

/** UTF-8 bytes of a value as JSON. */
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Cut to JSON bytes on a character boundary, never inside a multibyte sequence. */
function cut(text: string, bytes: number): string {
  if (size(text) - 2 <= bytes) return text;
  let end = 0;
  let used = 0;
  for (const char of text) {
    used += size(char) - 2;
    if (used > bytes) break;
    end += char.length;
  }
  return `${text.slice(0, end)}…`;
}

/** Page legacy directions that predate the checkpoint write cap, preserving the exact source read. */
export function pageAmbiguousDirection(
  direction: AmbiguousDirection,
  read: string,
): AmbiguousDirection {
  const text = cut(direction.text, 1024);
  return text === direction.text ? direction : { ...direction, text, clipped: true, read };
}

/** Room beyond {@link RESUME_LEAD_MAX_BYTES} for the `omitted` entry that counts the jobs left out, and nothing else. */
const JOB_COUNT_BYTES = 96;

/** Bytes of a job's command or hold reason, and of its shorter fields. */
const JOB_TEXT_BYTES = 240;
const JOB_FIELD_BYTES = 80;

/** The first line of a text, cut to `bytes` and marked with an ellipsis when anything is missing. */
export function firstLine(text: string, bytes: number): string {
  const whole = text.trim();
  const line = whole.split(/[\r\n\u2028\u2029]/, 1)[0] ?? '';
  const kept = cut(line, bytes);
  return kept === line && line !== whole ? `${line}…` : kept;
}

/**
 * Every STOP or HOLD of a text, each from its own marker and cut to `bytes`. One that does not
 * fit shortens its recovery mark first, so the order itself is seen (T16277).
 */
export function holdLines(text: string, bytes: number): string[] {
  return holdExcerpts(text).map((hold) =>
    cut(size(hold) - 2 <= bytes ? hold : hold.replace(recoveredMark, '[recovered]'), bytes),
  );
}

/** The first hold of a text on one page, with a count of the others. */
function firstHold(text: string, bytes: number): string {
  const [first = cut(text, bytes), ...others] = holdLines(text, bytes);
  return others.length ? `${first} (+${others.length} more STOP or HOLD)` : first;
}

/** A job as one bounded line. A live one needs no command; a `notice` view names only reads. */
function jobRow(job: ResumeHarnessJobs['items'][number], readOnly: boolean): ResumeLeadJob {
  const field = (text?: string) => text && firstLine(text, JOB_FIELD_BYTES);
  const { status, id, needsRearm, holdReason, rearmCommand } = job;
  const row = {
    kind: field(job.kind),
    owner: field(job.owner),
    target: field(job.target),
    status,
  };
  if (status === 'live') return row;
  const command = rearmCommand && firstLine(rearmCommand, JOB_TEXT_BYTES);
  return {
    ...row,
    id,
    host: field(job.host),
    remoteId: field(job.remoteId),
    needsRearm,
    ...(holdReason && { holdReason: firstLine(holdReason, JOB_TEXT_BYTES) }),
    ...(command &&
      !readOnly && {
        rearmCommand: command,
        ...(command !== rearmCommand.trim() && { rearmBytes: Buffer.byteLength(rearmCommand) }),
      }),
  };
}

function noteOf({ at, text, read }: LeadNoteSource, bytes: number): ResumeLeadNote {
  // A short root instruction can cost less than the pointer that would replace it.
  if (!bytes && text.length <= read.length && !text.endsWith('…') && size(text) <= size(read))
    return { at, text };
  const kept = cut(text, bytes);
  // A task note arrives already cut to one line, marked with the same ellipsis.
  return { at, text: kept, ...((kept !== text || text.endsWith('…')) && { read }) };
}

/** Read the newest page covering these 1-based positions. Follow nextBeforeNote for older pages. */
export function notesRead(taskId: string, numbers: readonly number[]): string {
  return noteOmission('earlierNotes', taskId, numbers).read;
}

/** Pin the newest page and name the oldest omitted note, even for sparse holds. */
export function noteOmission(
  section: 'holds' | 'retiredHolds' | 'earlierNotes',
  taskId: string,
  numbers: readonly number[],
): ResumeLeadOmission {
  const first = numbers.reduce((a, b) => Math.min(a, b));
  const last = numbers.reduce((a, b) => Math.max(a, b));
  const span = last - first + 1;
  const size = Math.min(20, span);
  const warning = [
    section === 'earlierNotes' && 'May hold standing rules.',
    span > size && `Follow nextBeforeNote through note ${first}.`,
  ]
    .filter(Boolean)
    .join(' ');
  return {
    section,
    count: numbers.length,
    read: `cleo show ${taskId} --recent-notes ${size} --before-note ${last} --field /data/task/notePage`,
    ...(warning && { warning }),
  };
}

/** Keep the exact note range when the optional field selector crowds out evidence. */
export function compactNoteRead(item: ResumeLeadOmission): ResumeLeadOmission {
  return { ...item, read: item.read.replace(/ --field \/data\/task\/notePage$/, '') };
}

/** One entry per root (or for all sessions), so every hold left out stays reachable. */
function heldBack(holds: readonly LeadHoldSource[]): ResumeLeadOmission[] {
  const read = HOLD_CHECK_BRIEF;
  const rules = holds.filter((hold) => hold.rule).length;
  const standing = holds.filter((hold) => hold.directiveId || hold.below).length - rules;
  const groups = new Map<string | undefined, number[]>();
  for (const { taskId, noteNumber = 0, directiveId, below } of holds)
    if (!directiveId && !below) groups.set(taskId, [...(groups.get(taskId) ?? []), noteNumber]);
  return [
    ...(standing ? [{ section: 'holds' as const, count: standing, read }] : []),
    ...(rules ? [{ section: 'directives' as const, count: rules, read }] : []),
    ...[...groups].map(([taskId, numbers]) =>
      taskId
        ? noteOmission('holds', taskId, numbers)
        : {
            section: 'holds' as const,
            count: numbers.length,
            read: 'cleo session board --lead --cursor holds.first',
          },
    ),
  ];
}

/** What one attempt at the view keeps. */
interface Kept {
  step: Step;
  heads: number;
  holds: readonly LeadHoldSource[];
  /** Print a directive as its id and text, or as its text alone, so that more of them fit. */
  brief?: 'id' | 'text';
  blockers: readonly string[];
  /** Unset until the rest is settled. The jobs left out are then counted. */
  jobs?: readonly ResumeLeadJob[];
  action: string;
  reason?: string;
  directives: boolean;
  /** Under pressure a fresh read is cheaper than displacing a hold for a cursor. */
  compactReads?: boolean;
  /** Shorten only paged reads, preserving the selected holds and cursor. */
  compactOmissions?: boolean;
  pageHistory?: boolean;
}

function build(
  source: LeadViewSource,
  kept: Kept,
  includeQueue = false,
): Omit<ResumeLeadView, 'budget'> {
  const { step, blockers } = kept;
  let holds = kept.holds;
  const [noteBytes, taskBytes, rows] = step;
  const { heads = [], ...prs } = source.prs;
  const { recovery } = source;
  const left = source.holds.filter((hold) => !holds.includes(hold));
  const omitted = [...source.omitted, ...heldBack(left)];
  // One note can carry several holds. Its row counts once, so add the others.
  const extra = (from: readonly LeadHoldSource[]) =>
    from.reduce(
      (n, { rule, text }) =>
        n +
        (rule || holdExcerpts(text).length < 2
          ? 0
          : Math.max(0, unshownHolds([{ text }], holds) - 1)),
      0,
    );
  let several = extra(left);
  const others = left.filter((hold) => hold.foreign);
  const foreign = others.length + extra(others);
  if (kept.pageHistory && source.checkpoint.savedAt) {
    const saved = Date.parse(source.checkpoint.savedAt);
    holds = holds.filter(({ taskId, noteNumber, at, text, below }) => {
      if (below || !taskId || !noteNumber || !at || !(Date.parse(at) < saved)) return true;
      several += Math.max(0, holdExcerpts(text).length - 1);
      omitted.push({
        ...noteOmission('holds', taskId, [noteNumber]),
        warning: firstHold(text, 120),
      });
      return false;
    });
  }
  const omit = (section: ResumeLeadOmission['section'], count: number, read: string) => {
    if (count > 0) omitted.push({ section, count, read });
  };
  if (prs.savedPrQueue && !includeQueue) {
    omit('savedPrQueue', prs.savedPrQueue.entries.length, source.handoffRead);
    delete prs.savedPrQueue;
  }
  const unseen = omitted.reduce(
    (n, row) => n + (row.section === 'holds' ? (row.count ?? 0) : 0),
    several,
  );
  // A saved action never stands alone while a STOP or HOLD is out of sight (T15642, T15916).
  // Any note may carry a rule, so a cut one leaves the view partial, as on the board.
  const cutNotes = kept.directives
    ? source.directives.filter((note) => noteOf(note, noteBytes).read).length
    : source.directives.length;
  const reason = [
    unseen > 0 && holdsWarning(unseen, 'omitted[].read', foreign),
    // Notes left out whole are already counted in `omitted`.
    cutNotes > 0 &&
      kept.directives &&
      source.status === 'checked' &&
      `${cutNotes} note(s) cut: run directives[].read.`,
    kept.reason,
  ]
    .filter(Boolean)
    .join(' ');
  omit('blockers', source.blockers.length - blockers.length, source.handoffRead);
  const { harnessJobs } = source;
  if (harnessJobs && kept.jobs) {
    const { available, items, cli } = harnessJobs;
    if (available) omit('jobs', items.length - kept.jobs.length, cli);
    else omitted.push({ section: 'jobs', count: null, read: cli });
  }
  if (!kept.directives) omit('directives', source.directives.length, source.more.lead);
  const hidden = source.inFlight.slice(rows).map((task) => task.id);
  omit(
    'tasks',
    hidden.length,
    hidden.length > SHOW_IDS ? `${source.more.board} --limit 500` : `cleo show ${hidden.join(' ')}`,
  );
  // At the STOP boundary the board can supply the revisions or their bound cursor.
  omit(
    'prHeads',
    heads.length - kept.heads,
    kept.compactReads ? source.more.lead : (source.headsRead ?? source.more.lead),
  );
  // Each adoption or release is one audit row, and this call wrote the newest ones.
  const log = (action: string, count: number) => `cleo log --operation ${action} --limit ${count}`;
  const [adopted, released] = [recovery?.adopted ?? [], recovery?.released ?? []];
  omit('adoptedClaims', adopted.length - rows, log('task_claim_adopted', adopted.length));
  omit('releasedClaims', released.length - rows, log('task_claim_force_release', released.length));
  const partial =
    cutNotes > 0 ||
    omitted.some(
      ({ section }) =>
        section === 'holds' || section === 'blockers' || section === 'sessionBlockers',
    );
  // Those of other sessions stand last, after the rules of the lead too (T16129).
  const ordered = [
    ...holds.filter((hold) => !hold.foreign),
    ...holds.filter((hold) => hold.foreign),
  ];
  const shown = ordered.map(
    ({ noteNumber: _, rule: _rule, foreign: _foreign, below: _below, ...hold }) => {
      const { directiveId, text } = hold;
      if (!kept.brief) return hold;
      if (!directiveId) {
        if (!kept.compactReads) return hold;
        const { at: _at, ...identified } = hold;
        return kept.brief === 'id' ? identified : { text };
      }
      return kept.brief === 'id' ? { directiveId, text } : { text };
    },
  );
  return {
    ...(source.notice && { notice: source.notice }),
    // An unretired hold may cover the action, so it is read before it (T15717).
    // Neither the count nor the state makes way for anything.
    ...(source.holdsCheck && { holdsCheck: source.holdsCheck }),
    // Paging a hold must never turn stale evidence into a check that can be cleared by reading it.
    status: partial && source.status === 'checked' ? 'partial' : source.status,
    ...(partial && !/^(checked|partial)$/.test(source.status) && { partial: true as const }),
    ...(reason && { statusReason: reason }),
    ...(source.holdsCheck && { holds: shown }),
    ...(source.holdsTotal && { holdsTotal: source.holdsTotal }),
    ...(source.outsideHolds && { outsideHolds: source.outsideHolds }),
    ...(source.duplicateSessions && {
      duplicateSessions: source.duplicateSessions,
      moreDuplicates: source.moreDuplicates,
    }),
    ...(source.crashedSessions && { crashedSessions: source.crashedSessions }),
    ...(source.unverified && { unverified: source.unverified }),
    ...(kept.action && { savedNextAction: kept.action }),
    ...(source.changedSinceSave && { changedSinceSave: source.changedSinceSave }),
    ...(source.workNoteCheck && { workNoteCheck: source.workNoteCheck }),
    ...(source.lastVerified && { lastVerified: source.lastVerified }),
    ...(source.unverifiedSave && { unverifiedSave: source.unverifiedSave }),
    ...(source.newCheckpoint && { newCheckpoint: source.newCheckpoint }),
    ...(source.pendingQuestions && { pendingQuestions: source.pendingQuestions }),
    ...(source.historicalContext && {
      historicalContext: {
        ...source.historicalContext,
        text: cut(source.historicalContext.text, noteBytes),
      },
    }),
    ...(source.ambiguousDirection && { ambiguousDirection: source.ambiguousDirection }),
    ...(source.nextQueue && { nextQueue: source.nextQueue }),
    holds: shown,
    blockers,
    ...(source.savedNextAction &&
      kept.action !== source.savedNextAction && { clipped: source.handoffRead }),
    checkpoint: source.checkpoint,
    directives: kept.directives
      ? source.directives.map((d) => ({ taskId: d.taskId, ...noteOf(d, noteBytes) }))
      : [],
    ...(source.unknownHolders && { unknownHolders: source.unknownHolders }),
    inFlight: source.inFlight.slice(0, rows).map(({ note, title, ...row }) => ({
      ...row,
      ...(title && { title: cut(title, 72) }),
      ...(note && taskBytes > 0 && { note: noteOf(note, taskBytes) }),
    })),
    ...(source.rootsWithoutNote?.length && { rootsWithoutNote: source.rootsWithoutNote }),
    prs:
      kept.heads || (source.prs.heads && !heads.length)
        ? { ...prs, heads: heads.slice(0, kept.heads) }
        : prs,
    incumbent: source.incumbent,
    goal: source.goal,
    transferAuthorized: false,
    ...(recovery && {
      recovery: {
        ...recovery,
        adopted: adopted.slice(0, rows),
        released: released.slice(0, rows),
      },
    }),
    workers: source.workers,
    ...(harnessJobs &&
      kept.jobs?.length && { harnessJobs: { items: [...kept.jobs], cli: harnessJobs.cli } }),
    ...(omitted.length > 0 && {
      omitted: kept.compactReads || kept.compactOmissions ? omitted.map(compactNoteRead) : omitted,
    }),
    cursor: kept.compactReads || unseen > 0 ? null : source.cursor,
    // When there is no recheck link to trade for a child-report warning, reserve
    // that warning here. Adding it after fitting can exceed the byte ceiling.
    ...(source.holdsCheck &&
    source.holdsCheck === source.brief?.holdsCheck &&
    (kept.compactReads || unseen > 0 || !source.cursor)
      ? { more: { board: source.more.board }, reviewChildTasks: source.reviewChildTasks }
      : { more: source.more }),
  };
}

/**
 * Shape and fit the view. The action, then every hold, then every blocker stay
 * whole while they fit {@link RESUME_LEAD_MAX_BYTES}; many directives first lose their
 * provenance, never their text. Before paging a saved blocker, try one warning and an
 * exact read per older task hold. Newer and undated holds keep their priority. Root previews
 * and optional field selectors give way to PR heads before any selected hold loses its source.
 * Task notes and list rows give way first. Registered jobs come last, in the room
 * the rest left under {@link RESUME_LEAD_MAX_BYTES}. They never cut a hold, blocker, directive or
 * task, but go before PR heads when the head list does not fit whole. Only the count of jobs left
 * out may pass that ceiling, by at most {@link JOB_COUNT_BYTES}.
 * A cut note names the read that returns it, and anything left out is counted in `omitted` with the command that lists it.
 *
 * @param source - The uncut handoff, holds, directives, tasks and jobs.
 * @returns The view, never above the ceiling in its `budget`.
 */
export function fitLeadView(source: LeadViewSource): ResumeLeadView {
  const full = fitChanges(source);
  const { targetCi, ...prs } = source.prs;
  if (!targetCi || !source.holds.length) return full;
  // A check or its lookup must never cost the reader an instruction.
  const bare = fitChanges({ ...source, prs });
  if (firm(full) === firm(bare)) return full;
  if (targetCi.read) {
    const { read: _, ...summary } = targetCi;
    const short = fitChanges({ ...source, prs: { ...prs, targetCi: summary } });
    if (firm(short) === firm(bare)) return short;
  }
  return bare;
}

function firm({ status, savedNextAction, holds, blockers }: ResumeLeadView) {
  return JSON.stringify([status, savedNextAction, holds, blockers]);
}

function fitChanges(source: LeadViewSource): ResumeLeadView {
  const { changedSinceSave: changed } = source;
  if (!changed?.items.length) return fitTotal(source);
  const listed = (rows: number) =>
    fitTotal({
      ...source,
      changedSinceSave: cutChanges(changed, rows),
    });
  // The count always stays. A row never costs a hold, a blocker or the status.
  const bare = listed(0);
  for (const rows of [changed.items.length, 1]) {
    const view = listed(rows);
    if (firm(view) === firm(bare)) return view;
  }
  return bare;
}

function fitTotal(source: LeadViewSource): ResumeLeadView {
  const view = fitSource(source);
  if (!source.holdsTotal || view.budget.limitBytes === RESUME_LEAD_BYTES) return view;
  // The board gives the total too. It never costs a text, a note or a PR head here.
  const without = fitSource({ ...source, holdsTotal: undefined });
  const { holdsTotal: _total, budget: _budget, ...rest } = view;
  const { budget: _other, ...same } = without;
  return JSON.stringify(rest) === JSON.stringify(same) ? view : without;
}

function fitSource(source: LeadViewSource): ResumeLeadView {
  const heads = source.prs.heads?.length ?? 0;
  // Room for the budget object itself: exactly its bytes when a hold's check line needs the rest.
  const budgetBytes = source.brief ? 42 : 48;
  const fits = (kept: Kept, limit: number) => size(build(source, kept)) + budgetBytes <= limit;
  // The longest prefix of PR heads that fits. All of them need no marker.
  const headsWithin = (kept: Kept, limitBytes: number): number => {
    if (fits({ ...kept, heads }, limitBytes)) return heads;
    let above = heads;
    let count = 0;
    while (above - count > 1) {
      const middle = (count + above) >> 1;
      if (fits({ ...kept, heads: middle }, limitBytes)) count = middle;
      else above = middle;
    }
    return count;
  };
  const done = (
    kept: Kept,
    limitBytes: number,
    count = headsWithin(kept, limitBytes),
  ): ResumeLeadView => {
    // Keep every fitted hold. When declared heads match, the ordered
    // dispositions already carry their revisions. Page the duplicate live
    // heads before paging dispositions. Never do this on drift or outage.
    if (source.prs.savedPrQueue) {
      const matching =
        count &&
        source.prs.savedQueue === 'matches' &&
        source.prs.savedPrQueue.source === 'declared';
      for (const heads of matching ? [count, 0] : [count]) {
        const complete = build(source, { ...kept, heads }, true);
        const bytes = size(complete);
        if (bytes + 48 <= RESUME_LEAD_MAX_BYTES) {
          const limit = bytes + 48 <= limitBytes ? limitBytes : RESUME_LEAD_MAX_BYTES;
          return { ...complete, budget: { bytes, limitBytes: limit } };
        }
      }
    }
    const view = build(source, { ...kept, heads: count });
    return { ...view, budget: { bytes: size(view), limitBytes } };
  };
  const whole = {
    heads: 0,
    holds: source.holds,
    blockers: source.blockers,
    action: source.savedNextAction ?? '',
    reason: source.statusReason,
    directives: true,
  };
  const rows = source.harnessJobs?.items.map((job) => jobRow(job, !!source.notice)) ?? [];
  // The rest is settled, so jobs take what it left. A PR list that fits whole stays whole.
  const withJobs = (settled: Kept, limit: number): ResumeLeadView => {
    if (!source.harnessJobs) return done(settled, limit);
    if (fits({ ...settled, jobs: rows }, limit)) return done({ ...settled, jobs: rows }, limit);
    let shown: readonly ResumeLeadJob[] = [];
    for (const row of rows) {
      const next = [...shown, row];
      if (!fits({ ...settled, jobs: next }, RESUME_LEAD_MAX_BYTES)) break;
      shown = next;
    }
    const kept = { ...settled, jobs: shown };
    const max = RESUME_LEAD_MAX_BYTES;
    if (fits(kept, max)) return done(kept, max);
    // The count alone uses the extra room: PR heads stay as they are without it.
    return done(kept, max + JOB_COUNT_BYTES, headsWithin(settled, max));
  };
  for (const limit of source.ambiguousDirection
    ? [RESUME_LEAD_MAX_BYTES]
    : [RESUME_LEAD_BYTES, RESUME_LEAD_MAX_BYTES]) {
    if (limit === RESUME_LEAD_MAX_BYTES) source = { ...source, ...source.brief };
    for (const step of [...STEPS, BARE])
      if (fits({ ...whole, step, heads }, limit)) {
        // A bare "…" says nothing. Print text past the first ceiling, with 1 KB left for what is added later.
        const text =
          limit === RESUME_LEAD_BYTES &&
          source.directives.some((note) => noteOf(note, step[0]).text === '…') &&
          STEPS.find(
            (roomy) =>
              roomy[0] && fits({ ...whole, step: roomy, heads }, RESUME_LEAD_MAX_BYTES - 1024),
          );
        return text
          ? withJobs({ ...whole, step: text, heads }, RESUME_LEAD_MAX_BYTES)
          : withJobs({ ...whole, step, heads }, limit);
      }
    if (fits({ ...whole, step: BARE }, limit)) return withJobs({ ...whole, step: BARE }, limit);
  }

  const limit = RESUME_LEAD_MAX_BYTES;
  // Give up the recheck cursor and field projections before queue evidence
  // or an outage diagnostic displaces a STOP. Keep every exact note selector.
  const compactReads =
    !!source.holdsCheck ||
    !!source.prs.savedPrQueue ||
    !!source.ambiguousDirection ||
    source.prs.state === 'unavailable';
  const guarded = { ...whole, step: BARE, compactReads, directives: false };
  if (fits(guarded, limit)) return withJobs(guarded, limit);

  // Many holds: where each came from gives way before any text does.
  for (const brief of ['id', 'text'] as const)
    if (fits({ ...whole, step: BARE, brief }, limit))
      return withJobs({ ...whole, step: BARE, brief }, limit);

  // A changed queue is already identified in prs.savedQueue. Keep the
  // refusal and exact hold texts before timestamps or longer recovery advice.
  const refusal =
    source.status !== 'unconfirmed'
      ? guarded.reason
      : source.checkpoint.pr?.state === 'merged'
        ? 'PR merged.'
        : source.prs.savedQueue === 'differs'
          ? 'PR queue changed.'
          : guarded.reason;
  if (compactReads) {
    for (const brief of ['id', 'text'] as const) {
      const small = { ...guarded, brief, reason: refusal };
      if (fits(small, limit)) return withJobs(small, limit);
    }
  }

  // The command for a new checkpoint never costs a hold its text. It returns below.
  const { newCheckpoint } = source;
  source = { ...source, newCheckpoint: undefined };

  // Settle the action first, then add what fits: holds, blockers, other directives.
  const bare: Kept = {
    ...whole,
    step: BARE,
    brief: 'text',
    compactReads,
    holds: [],
    blockers: [],
    reason: source.statusReason && cut(source.statusReason, 1200),
  };
  if (source.ambiguousDirection && !fits({ ...bare, directives: false }, limit)) {
    source = {
      ...source,
      ambiguousDirection: pageAmbiguousDirection(source.ambiguousDirection, source.handoffRead),
      historicalContext: undefined,
    };
  }
  let kept = bare;
  for (const bytes of [Number.POSITIVE_INFINITY, 4096, 2048, 1024]) {
    const action = cut(whole.action, bytes);
    kept = { ...bare, action };
    if (fits(kept, limit)) break;
    kept = { ...kept, directives: false };
    if (fits(kept, limit)) break;
  }
  const addHolds = (rule: boolean) => {
    for (const hold of source.holds) {
      if (Boolean(hold.rule) !== rule || kept.holds.includes(hold) || size(hold) > limit) continue;
      const next = { ...kept, holds: [...kept.holds, hold] };
      if (fits(next, limit)) kept = next;
      else if (!rule && compactReads) {
        // A queue marker costs bytes too. Drop ordinary root previews and
        // shorten the refusal before leaving a whole STOP off this page.
        // Keep the queue count and its exact read even at the byte boundary.
        const priority = { ...next, directives: false, reason: refusal };
        if (fits(priority, limit)) kept = priority;
      }
    }
  };
  const settled = kept;
  addHolds(false);
  // The last blocker removes its omission marker, so try the complete set first.
  // Root previews and optional field selectors give way before a parked decision.
  const all = { ...kept, blockers: source.blockers };
  const priority = { ...all, directives: false };
  const options = [all, priority, { ...priority, compactOmissions: true }];
  const complete =
    options.find((page) => fits({ ...page, heads }, limit)) ??
    options.find((page) => fits(page, limit));
  if (complete) kept = complete;
  else {
    // A preview is never a cleared hold. Its pinned read keeps the action partial.
    const paged = { ...priority, compactOmissions: true, pageHistory: true };
    const history = { ...paged, holds: source.holds.filter((hold) => !hold.rule) };
    if (fits(history, limit)) kept = history;
    else if (fits(paged, limit)) kept = paged;
    else {
      for (const blocker of source.blockers) {
        if (size(blocker) > limit) continue;
        const blockers = [...kept.blockers, blocker];
        const page = options.find((option) => fits({ ...option, blockers }, limit));
        if (page) kept = { ...page, blockers };
      }
    }
  }
  // One long hold must not push another out of sight (T15916): give each a line, keeping the
  // texts and blockers above when they fit beside it, then restore whole texts. A cut hold is
  // not in `source.holds`, so `omitted` counts it.
  // A line does for other sessions' holds too when rules of the lead need the room (T16129), as
  // on the board within DIRECTIVE_BUDGET_BYTES.
  const holds = source.holds.filter((hold) => !hold.rule);
  let room = DIRECTIVE_BUDGET_BYTES;
  const rules = source.holds.filter((hold) => {
    if (!hold.rule || size(hold.text) > room) return false;
    room -= size(hold.text);
    return true;
  });
  const crowded =
    rules.length > 0 &&
    holds.some((hold) => hold.foreign) &&
    !fits({ ...kept, holds: [...kept.holds, ...rules] }, limit);
  const short = kept.holds.length < holds.length;
  if (crowded || short) {
    const before = crowded ? { ...kept, holds: kept.holds.filter((hold) => !hold.foreign) } : kept;
    const quote = (hold: LeadHoldSource, bytes: number, each: boolean): LeadHoldSource => {
      const text = each
        ? holdLines(hold.text, bytes).join('\n') || cut(hold.text, bytes)
        : firstHold(hold.text, bytes);
      return size(text) < size(hold.text) ? { ...hold, text } : hold;
    };
    const tries: [blockers: readonly string[], whole: readonly LeadHoldSource[]][] = [
      [source.blockers, before.holds],
      [source.blockers, []],
      [before.blockers, before.holds],
      [[], []],
    ];
    const pages = tries.map(([blockers, whole]) =>
      (
        [
          [240, true],
          [120, true],
          [60, true],
          [30, true],
          [60, false],
          [30, false],
        ] as const
      ).map(([bytes, each]) => ({
        ...settled,
        directives: false,
        compactOmissions: true,
        reason: refusal,
        blockers,
        holds: holds.map((hold) => (whole.includes(hold) ? hold : quote(hold, bytes, each))),
      })),
    );
    // A shorter line before a dropped PR head, and a dropped head before a cut text.
    const sets = pages.flatMap((set) => [...set.map((page) => ({ ...page, heads })), ...set]);
    const linesWith = (extra: readonly LeadHoldSource[]) =>
      sets
        .filter((page) => !extra.length || page.blockers.length >= kept.blockers.length)
        .map((page) => ({ ...page, holds: [...page.holds, ...extra] }))
        .find((page) => fits(page, limit));
    // As many rules as fit beside those lines, newest first. Never at the cost of a blocker.
    let count = crowded ? rules.length : 0;
    let lines = linesWith(rules.slice(0, count));
    while (!lines && count > 0) lines = linesWith(rules.slice(0, --count));
    if (lines && (short || count > 0)) {
      kept = { ...lines, heads: settled.heads };
      for (const [i, hold] of holds.entries()) {
        const next = { ...kept, holds: kept.holds.with(i, hold) };
        if (fits(next, limit)) kept = next;
      }
      for (const blocker of kept.blockers.length ? [] : source.blockers) {
        const next = { ...kept, blockers: [...kept.blockers, blocker] };
        if (fits(next, limit)) kept = next;
      }
    }
  }
  const said = newCheckpoint
    ? [newCheckpoint, `${newCheckpoint.split('. ', 1)[0]}. New checkpoint: ${source.more.lead}`]
    : [];
  const named = said
    .map((line) => ({ ...source, newCheckpoint: line }))
    .find((item) => size(build(item, kept)) + budgetBytes <= limit);
  if (named) source = named;
  addHolds(true);
  return withJobs(kept, limit);
}

/**
 * What a reader of this view is still missing. The native hook reports it, so it
 * describes the view that was sent and never the longer board behind it.
 *
 * @param view - The fitted view.
 * @returns The gaps, empty when the view is whole and confirmed.
 */
export function leadViewIncomplete(view: ResumeLeadView): string[] {
  const { prs, omitted = [], rootsWithoutNote = [] } = view;
  const gaps = new Set<string>();
  if (view.status !== 'checked') gaps.add('handoff');
  if (view.clipped) gaps.add('action text');
  if (view.incumbent.state !== 'live') gaps.add('incumbent');
  if (!view.cursor) gaps.add('cursor');
  if (view.pendingQuestions?.count === null) gaps.add('owner questions');
  if (view.goal?.status === 'unknown' || view.goal?.status === 'withheld') gaps.add('goal');
  if (view.decisions?.count === null) gaps.add('decisions');
  if (view.unmetVerdicts?.count === null) gaps.add('review verdicts');
  if (view.changedSinceSave?.count === null) gaps.add('decision changes');
  if (view.reviewChildTasks === 'incomplete' || view.reviewChildTasks?.more)
    gaps.add('child task updates');
  const governed = view.workers?.governed;
  if (governed && (governed.unknown || governed.unregistered || governed.gaps?.length))
    gaps.add('governed runs');
  if (rootsWithoutNote.some((root) => root.reason !== 'no-notes')) gaps.add('notes');
  if (view.directives.some((d) => d.read)) gaps.add('directives');
  if (prs.state !== 'live') gaps.add('PR heads');
  else if (prs.savedQueue === 'differs') gaps.add('changed PR queue');
  else if (prs.savedQueue !== 'matches') gaps.add('unknown PR queue');
  for (const { section } of omitted) gaps.add(section === 'prHeads' ? 'PR heads' : section);
  return [...gaps];
}

/** Bytes of one follow-up, and of the version the platform gave. */
const RELEASE_TEXT_BYTES = 160;

/** A longer rollback is left out whole: nobody should run half a command. */
const RELEASE_ROLLBACK_BYTES = 480;

/**
 * The live release for a view of limited size, from ten follow-ups to none (T16551).
 * The count, the notice and the command that prints the whole record always stay.
 *
 * @param live - The live release, or null when it could not be read.
 * @returns Ever smaller views. The second is short enough for any page.
 */
export function liveReleaseViews(live: LiveRelease | null): (LiveRelease | null)[] {
  if (!live) return [null];
  const { rollback, liveVersion, openFollowUps, ...facts } = live;
  const { count, items } = openFollowUps;
  const bare = {
    ...facts,
    ...(liveVersion && { liveVersion: firstLine(liveVersion, RELEASE_TEXT_BYTES) }),
  };
  const full = {
    ...bare,
    ...(rollback && size(rollback) <= RELEASE_ROLLBACK_BYTES && { rollback }),
  };
  const rows = (shown: number) => ({
    count,
    items: items.slice(0, shown).map((item) => firstLine(item, RELEASE_TEXT_BYTES)),
  });
  return [
    { ...full, openFollowUps: rows(10) },
    { ...full, openFollowUps: rows(3) },
    { ...full, openFollowUps: rows(0) },
    { ...bare, openFollowUps: rows(0) },
  ];
}
