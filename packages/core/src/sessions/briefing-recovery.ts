/**
 * Bounded reads of the briefing's recovery sections (T15051).
 *
 * `cleo briefing` keeps its envelope under a token ceiling, so the large
 * recovery sections (`projectHandoff`, `lastSession`, `resume`,
 * `memoryContext`) are often dropped and named only in `_withheld`. A cold
 * agent fetches each one with `cleo briefing inject --section <name>`, which
 * prints it token-bounded with a pointer to the uncut record.
 *
 * @task T15051
 */

import type {
  ProjectHandoff,
  ProjectHandoffWorkstream,
  ResumeSummary,
  SessionContinuation,
} from '@cleocode/contracts';
import {
  capEnvelopeData,
  displayedSteps,
  type EnvelopeCapMarker,
} from '../dispatch/mvi-projection.js';
import { BRIEFING_RECOVERY_SECTIONS, type BriefingRecoverySection } from './types.js';

export { BRIEFING_RECOVERY_SECTIONS, type BriefingRecoverySection };

/** Default token bound for one recovery section (~4 characters per token). */
export const BRIEFING_RECOVERY_TOKEN_BOUND = 2000;

/** Bytes per token, matching `estimateTokens` in `metrics/token-estimation`. */
const BYTES_PER_TOKEN = 4;

/**
 * Whether a name is a briefing recovery section.
 *
 * @param name - Section name passed to `cleo briefing inject --section`.
 * @returns True for one of {@link BRIEFING_RECOVERY_SECTIONS}.
 */
export function isBriefingRecoverySection(name: string): name is BriefingRecoverySection {
  return (BRIEFING_RECOVERY_SECTIONS as readonly string[]).includes(name);
}

/**
 * The exact command that prints a recovery section, bounded or (`full`) uncut.
 *
 * @param section - The recovery section.
 * @param options - `full` for the uncut record; `scope` repeats the briefing's `--scope`.
 * @returns The command line.
 */
export function briefingRecoveryCommand(
  section: BriefingRecoverySection,
  options: { full?: boolean; scope?: string } = {},
): string {
  const scope = options.scope ? ` --scope ${options.scope}` : '';
  return `cleo briefing inject --section ${section}${scope}${options.full ? ' --full' : ''}`;
}

/**
 * Map each recovery section a briefing payload withheld or shortened to the
 * command that prints it, for the `_withheldFetch` notice beside `_withheld`.
 *
 * A section counts when the token budget dropped it (a key of `_withheld`) or
 * the envelope byte cap shortened it (a path under it in `_capped.trimmed`,
 * or `/` when the cap kept nothing).
 *
 * @param data - The budget-enforced briefing payload.
 * @param scope - The briefing's `--scope`, repeated in each command.
 * @param original - Source briefing when a root-only byte cap omits the field names.
 * @returns Section → command, or null when no recovery section was cut.
 */
export function withheldRecoveryCommands(
  data: Record<string, unknown>,
  scope?: string,
  original?: unknown,
): Record<string, string> | null {
  const withheld = data['_withheld'];
  const capped = data['_capped'];
  const trimmed =
    capped && typeof capped === 'object' && 'trimmed' in capped && Array.isArray(capped.trimmed)
      ? capped.trimmed.filter((path): path is string => typeof path === 'string')
      : [];
  const commands: Record<string, string> = {};
  const dropped = (key: string) =>
    withheld !== null &&
    typeof withheld === 'object' &&
    !Array.isArray(withheld) &&
    key in withheld;
  for (const section of BRIEFING_RECOVERY_SECTIONS) {
    const cut = trimmed.some((path) => path === '/' || path.split('/')[1] === section);
    if (dropped(section) || cut) commands[section] = briefingRecoveryCommand(section, { scope });
  }
  // A crowded board gives up its last plan line before a hold (T16671).
  const showsPlan = (value: unknown) => {
    const lines = (value as { resume?: ResumeSummary } | null)?.resume?.plans?.lines;
    return Array.isArray(lines) && lines.length > 0;
  };
  const field = (path: string) =>
    `cleo briefing --field /data/${path}${scope ? ' --scope=' + scope : ''}`;
  if (showsPlan(original) && !showsPlan(data)) commands['plans'] = field('resume/plans');
  // A cap on the whole briefing need not leave any part of the alert in the view.
  const alerts =
    original && typeof original === 'object' && 'stuckAgents' in original
      ? original.stuckAgents
      : undefined;
  for (const key of ['lessons', 'currentGuidance', 'agentDecisions', 'stuckAgents']) {
    const rows = data[key];
    const cut = trimmed.some(
      (path) =>
        path.split('/')[1] === key || (path === '/' && Array.isArray(rows) && rows.length > 0),
    );
    // The token budget records an empty array as two JSON bytes.
    const withheldBytes = dropped(key) ? (withheld as Record<string, number>)[key] : 0;
    const missingAlerts =
      key === 'stuckAgents' &&
      Array.isArray(alerts) &&
      alerts.length > 0 &&
      JSON.stringify(rows) !== JSON.stringify(alerts);
    if (withheldBytes > 2 || cut || missingAlerts)
      // The parent command also has subcommands. A separate value is parsed as a verb.
      commands[key] = field(key);
  }
  return Object.keys(commands).length > 0 ? commands : null;
}

/** Result of {@link readBriefingRecoverySection}. */
export interface BriefingRecoveryRead {
  /** The section name. */
  section: BriefingRecoverySection;
  /**
   * The section as JSON text, always valid JSON: when it is over the bound,
   * its values are shortened (`_capped` names them) rather than the text cut.
   * Null when the briefing has no such section.
   */
  content: string | null;
  /** True when `content` was shortened to the bound. */
  truncated: boolean;
  /** Estimated tokens of the whole section. */
  totalTokens: number;
  /** The bound applied, in tokens; null for a `full` read. */
  tokenBound: number | null;
  /** The command that prints the uncut record. */
  full: string;
}

function displayHandoff(value: ProjectHandoff, warnings?: Map<string, string[]>) {
  const display = (row: ProjectHandoffWorkstream) => {
    const actions = row.continuation?.nextActions;
    if (
      !Array.isArray(actions) ||
      (!row.nextActionTruncation && !actions.some((s) => s.length >= 490))
    )
      return row;
    const { nextAction, nextActions, nextActionTruncation } = displayedSteps(row, actions);
    warnings?.set(row.sessionId, displayedSteps(row, actions, true).nextActions!);
    return {
      ...row,
      nextAction: nextAction ?? row.nextAction,
      nextActionTruncation,
      continuation: { ...row.continuation!, nextActions: nextActions! },
    };
  };
  return {
    ...value,
    workstreams: value.workstreams.map(display),
    ...('history' in value &&
      Array.isArray(value.history) && { history: value.history.map(display) }),
  };
}

/** Give each active workstream a turn before long notes and repeated task lists. */
async function fitHandoff(
  value: ProjectHandoff,
  capBytes: number,
  originalBytes: number,
  fullView: string,
) {
  const warnings = new Map<string, string[]>();
  value = displayHandoff(value, warnings);
  const marker: EnvelopeCapMarker = {
    capBytes,
    originalBytes,
    fullView,
    trimmed: ['/'],
    trimmedCount: 1,
  };
  let rows = value.workstreams.filter(
    (w) =>
      w.continuation ||
      w.nextAction ||
      w.note ||
      w.lastTask ||
      w.tasksCompleted?.length ||
      w.claimedTaskIdsAtEnd?.length,
  );
  if (!rows.length) return;
  if (rows.some((row) => row.recoveredActivity)) {
    const { selectHandoffWorkstreams } = await import('./handoff.js');
    rows = selectHandoffWorkstreams(rows, rows.length, 'resume');
  }
  type Preview = Partial<Omit<ProjectHandoffWorkstream, 'continuation'>> & {
    continuation?: Partial<SessionContinuation>;
  };
  const workstreams: Preview[] = [];
  const out = {
    workstreams,
    sessionsRead: value.sessionsRead,
    ...(value.superseded && { superseded: value.superseded }),
    ...(value.cut && { cut: value.cut, full: fullView }),
    truncated: true,
    _truncated: true,
    _capped: marker,
  };
  const size = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
  let remaining = capBytes - size(out);
  if (remaining < 0) return;
  const offer = (i: number, patch: Preview) => {
    const prior = workstreams[i];
    const next = { ...prior, ...patch };
    const delta = prior ? size(next) - size(prior) : size(next) + Number(workstreams.length > 0);
    if (delta > remaining) return;
    remaining -= delta;
    workstreams[i] = next;
  };
  const kept: ProjectHandoffWorkstream[] = [];
  for (const row of rows) {
    offer(kept.length, {
      key: row.key,
      sessionId: row.sessionId,
      epicId: row.epicId,
      lastTask: row.lastTask,
      recoveredActivity: row.recoveredActivity,
      generatedContinuation: row.generatedContinuation,
      actionPrStatus: row.actionPrStatus,
    });
    if (workstreams.length > kept.length) kept.push(row);
  }
  // Never split an instruction, even when a single value exceeds the entire cap.
  for (const key of ['blockers', 'nextActions', 'refs', 'prHeads'] as const) {
    if (key === 'nextActions')
      kept.forEach((row, i) => {
        if (row.note?.trim()) offer(i, { note: row.note });
      });
    kept.forEach((row, i) => {
      if (row.generatedContinuation && key === 'nextActions') return;
      const first = row.continuation?.[key]?.[0];
      if (first) offer(i, { continuation: { ...workstreams[i]?.continuation, [key]: [first] } });
    });
  }
  // Fit the whole written plan before any generated claim suggestion.
  const offerSteps = (row: ProjectHandoffWorkstream, i: number) => {
    const actions = row.continuation?.nextActions;
    if (!actions?.length) return;
    for (let j = 0; j < actions.length; j++) {
      const prior = workstreams[i]?.continuation?.nextActions ?? [];
      if (prior.length > j) continue;
      const step = actions[j]!;
      const append = (value: string) =>
        offer(i, {
          continuation: { ...workstreams[i]?.continuation, nextActions: [...prior, value] },
        });
      append(step);
      if ((workstreams[i]?.continuation?.nextActions?.length ?? 0) > j) continue;
      const warning = warnings.get(row.sessionId)?.[j];
      if (warning && warning !== step) append(warning);
      if ((workstreams[i]?.continuation?.nextActions?.length ?? 0) <= j) break;
    }
  };
  for (const generated of [false, true])
    kept.forEach((row, i) => {
      if (!!row.generatedContinuation === generated) offerSteps(row, i);
    });
  kept.forEach((row, i) => {
    const changedWork = row.continuation?.changedWork;
    if (changedWork?.length)
      offer(i, { continuation: { ...workstreams[i]?.continuation, changedWork } });
  });
  for (const key of [
    'nextActionTruncation',
    'nextAction',
    'note',
    'lastTask',
    'endedAt',
    'agent',
    'continuation',
    'tasksCompleted',
    'claimedTaskIdsAtEnd',
    'nextSuggested',
    'openBlockers',
  ] as const) {
    // A capped response can fit the project-wide IDs once. Only share a
    // list if every original stream has exactly that list in that order.
    if ((key === 'nextSuggested' || key === 'openBlockers') && kept.length > 1) {
      const ids = value[key];
      if (
        ids?.length &&
        value.workstreams.every(
          (row) => row[key]?.length === ids.length && ids.every((id, i) => row[key][i] === id),
        )
      ) {
        const delta = size({ [key]: ids }) - 1;
        if (delta <= remaining) {
          Object.assign(out, { [key]: ids });
          remaining -= delta;
          continue;
        }
      }
    }
    kept.forEach((row, i) => {
      if (row[key] != null) offer(i, { [key]: row[key] });
    });
  }
  return { data: out, capped: true };
}

/**
 * Read one recovery section of the briefing, token-bounded.
 *
 * @param projectRoot - Project root.
 * @param section - The recovery section to read.
 * @param options - `full` skips the bound; `tokenBound` overrides it; `scope`
 *   is the briefing scope (`global` or `epic:T###`).
 * @returns The section text with its size and the uncut-record pointer.
 * @task T15051
 */
export async function readBriefingRecoverySection(
  projectRoot: string,
  section: BriefingRecoverySection,
  options: { full?: boolean; tokenBound?: number; scope?: string } = {},
): Promise<BriefingRecoveryRead> {
  const { computeBriefingRecoverySection } = await import('./briefing.js');
  const readFull = async () => {
    const handoff = await (await import('./handoff.js')).getProjectHandoff(
      projectRoot,
      undefined,
      true,
    );
    return handoff.sessionsRead ? handoff : null;
  };
  const value =
    options.full && section === 'projectHandoff'
      ? await readFull()
      : await computeBriefingRecoverySection(projectRoot, section, options.scope);
  const fullCommand = briefingRecoveryCommand(section, { full: true, scope: options.scope });
  const bound = options.full ? null : (options.tokenBound ?? BRIEFING_RECOVERY_TOKEN_BOUND);
  if (value === null || value === undefined) {
    return {
      section,
      content: null,
      truncated: false,
      totalTokens: 0,
      tokenBound: bound,
      full: fullCommand,
    };
  }
  const shown =
    section === 'projectHandoff' && 'workstreams' in value ? displayHandoff(value) : value;
  const text = JSON.stringify(shown);
  const originalBytes = Buffer.byteLength(text, 'utf8');
  const totalTokens = Math.ceil(originalBytes / BYTES_PER_TOKEN);
  const cut =
    bound === null
      ? { data: shown, capped: false }
      : ((totalTokens > bound && section === 'projectHandoff' && 'workstreams' in value
          ? await fitHandoff(value, bound * BYTES_PER_TOKEN, originalBytes, fullCommand)
          : undefined) ??
        capEnvelopeData(shown, { fullView: fullCommand, capBytes: bound * BYTES_PER_TOKEN }));
  return {
    section,
    content: cut.capped ? JSON.stringify(cut.data) : text,
    truncated: cut.capped,
    totalTokens,
    tokenBound: bound,
    full: fullCommand,
  };
}
