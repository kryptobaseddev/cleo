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

import { capEnvelopeData } from '../dispatch/mvi-projection.js';

/** Briefing fields that `cleo briefing inject --section` prints on its own. */
export const BRIEFING_RECOVERY_SECTIONS = [
  'projectHandoff',
  'lastSession',
  'resume',
  'memoryContext',
] as const;

/** One of {@link BRIEFING_RECOVERY_SECTIONS}. */
export type BriefingRecoverySection = (typeof BRIEFING_RECOVERY_SECTIONS)[number];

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
 * @returns Section → command, or null when no recovery section was cut.
 */
export function withheldRecoveryCommands(
  data: Record<string, unknown>,
  scope?: string,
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
  // Ranked lists belong to the original briefing scope.
  for (const key of ['lessons', 'currentGuidance']) {
    const rows = data[key];
    const cut = trimmed.some(
      (path) =>
        path.split('/')[1] === key || (path === '/' && Array.isArray(rows) && rows.length > 0),
    );
    // The token budget records an empty array as two JSON bytes.
    const withheldBytes = dropped(key) ? (withheld as Record<string, number>)[key] : 0;
    if (withheldBytes > 2 || cut)
      // The parent command also has subcommands. A separate value is parsed as a verb.
      commands[key] = `cleo briefing --field /data/${key}${scope ? ' --scope=' + scope : ''}`;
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
  const value = await computeBriefingRecoverySection(projectRoot, section, options.scope);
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
  const text = JSON.stringify(value);
  const totalTokens = Math.ceil(Buffer.byteLength(text, 'utf8') / BYTES_PER_TOKEN);
  const cut =
    bound === null
      ? { data: value, capped: false }
      : capEnvelopeData(value, { fullView: fullCommand, capBytes: bound * BYTES_PER_TOKEN });
  return {
    section,
    content: cut.capped ? JSON.stringify(cut.data) : text,
    truncated: cut.capped,
    totalTokens,
    tokenBound: bound,
    full: fullCommand,
  };
}
