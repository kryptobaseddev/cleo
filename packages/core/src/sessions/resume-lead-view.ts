/**
 * Fit the lead's typed handoff into the few KB `cleo resume` prints first.
 * @task T15646
 */
import type { ResumeLeadNote, ResumeLeadView } from '@cleocode/contracts/resume.js';

/** Ceiling for the lead view, in UTF-8 bytes of JSON. */
export const RESUME_LEAD_BYTES = 4096;

/** Ceiling when the saved action and blockers alone leave no room under {@link RESUME_LEAD_BYTES}. */
export const RESUME_LEAD_MAX_BYTES = 8192;

/** A source note before it is cut: its text and the command that prints it whole. */
export interface LeadNoteSource {
  at: string | null;
  text: string;
  read: string;
}

/** Everything the view shows, uncut. */
export interface LeadViewSource
  extends Omit<
    ResumeLeadView,
    'directives' | 'inFlight' | 'inFlightOmitted' | 'clipped' | 'budget'
  > {
  /** The command that prints the handoff note whole. */
  handoffRead: string;
  directives: (LeadNoteSource & { taskId: string })[];
  inFlight: (Omit<ResumeLeadView['inFlight'][number], 'note'> & { note?: LeadNoteSource })[];
}

/** Bytes per directive, bytes per task note and task rows kept, from roomy to bare. */
const STEPS: readonly (readonly [number, number, number])[] = [
  [1600, 240, 20],
  [1000, 240, 20],
  [600, 200, 16],
  [400, 160, 12],
  [240, 120, 10],
  [120, 80, 8],
  [80, 0, 8],
  [0, 0, 4],
  [0, 0, 0],
];

/** Cut on a character boundary, never inside a multibyte sequence. */
function cut(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  let end = 0;
  let used = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > bytes) break;
    end += char.length;
  }
  return `${text.slice(0, end)}…`;
}

function noteOf({ at, text, read }: LeadNoteSource, bytes: number): ResumeLeadNote {
  const kept = cut(text, bytes);
  // A task note arrives already cut to one line, marked with the same ellipsis.
  return { at, text: kept, ...((kept !== text || text.endsWith('…')) && { read }) };
}

/**
 * Shape and fit the view. The action and every blocker stay whole while they
 * fit {@link RESUME_LEAD_MAX_BYTES}; directives, task notes, task rows and PR
 * heads give way first, each cut marked with the read that returns the rest.
 *
 * @param source - The uncut handoff, directives and tasks.
 * @returns The view, never above {@link RESUME_LEAD_MAX_BYTES}.
 */
export function fitLeadView(source: LeadViewSource): ResumeLeadView {
  const { directives, inFlight, handoffRead, prs, ...core } = source;
  const { heads, ...prSummary } = prs;
  const build = (
    [noteBytes, taskBytes, rows]: readonly [number, number, number],
    withHeads: boolean,
    over: Partial<ResumeLeadView> = {},
  ): Omit<ResumeLeadView, 'budget'> => ({
    savedNextAction: core.savedNextAction,
    status: core.status,
    ...(core.statusReason && { statusReason: core.statusReason }),
    blockers: core.blockers,
    ...over,
    checkpoint: core.checkpoint,
    directives: directives.map((d) => ({ taskId: d.taskId, ...noteOf(d, noteBytes) })),
    inFlight: inFlight.slice(0, rows).map(({ note, title, ...row }) => ({
      ...row,
      ...(title && { title: cut(title, 72) }),
      ...(note && taskBytes > 0 && { note: noteOf(note, taskBytes) }),
    })),
    ...(inFlight.length > rows && { inFlightOmitted: inFlight.length - rows }),
    prs: withHeads && heads ? { ...prSummary, heads } : prSummary,
    incumbent: core.incumbent,
    transferAuthorized: false,
    ...(core.recovery && { recovery: core.recovery }),
    board: core.board,
  });
  const size = (view: object) => Buffer.byteLength(JSON.stringify(view));
  const done = (view: Omit<ResumeLeadView, 'budget'>, limitBytes: number): ResumeLeadView => ({
    ...view,
    budget: { bytes: size(view), limitBytes },
  });
  // Room for the budget object itself.
  const fits = (view: object, limit: number) => size(view) + 48 <= limit;
  for (const limit of [RESUME_LEAD_BYTES, RESUME_LEAD_MAX_BYTES]) {
    for (const step of STEPS) {
      const view = build(step, false);
      if (!fits(view, limit)) continue;
      const listed = build(step, true);
      return done(fits(listed, limit) ? listed : view, limit);
    }
  }
  // Only a hand-written note can get here: the checkpoint writer caps its own size.
  const bare = STEPS[STEPS.length - 1]!;
  for (let bytes = 4096; ; bytes = Math.floor(bytes / 2)) {
    const view = build(bare, false, {
      savedNextAction: cut(core.savedNextAction, bytes),
      blockers: core.blockers.slice(0, 20).map((b) => cut(b, Math.floor(bytes / 20))),
      clipped: handoffRead,
    });
    if (bytes === 0 || fits(view, RESUME_LEAD_MAX_BYTES)) return done(view, RESUME_LEAD_MAX_BYTES);
  }
}
