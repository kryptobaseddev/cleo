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

/** Characters per token, matching `estimateTokens` in `metrics/token-estimation`. */
const CHARS_PER_TOKEN = 4;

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
 * @param full - True for the uncut record.
 * @returns The command line.
 */
export function briefingRecoveryCommand(section: BriefingRecoverySection, full = false): string {
  return `cleo briefing inject --section ${section}${full ? ' --full' : ''}`;
}

/**
 * Map each withheld recovery section of a briefing payload to the command that
 * prints it, for the `_withheldFetch` notice beside `_withheld`.
 *
 * @param withheld - The payload's `_withheld` marker (field → bytes).
 * @returns Section → command, or null when no recovery section was withheld.
 */
export function withheldRecoveryCommands(withheld: unknown): Record<string, string> | null {
  if (!withheld || typeof withheld !== 'object' || Array.isArray(withheld)) return null;
  const commands: Record<string, string> = {};
  for (const section of BRIEFING_RECOVERY_SECTIONS) {
    if (section in withheld) commands[section] = briefingRecoveryCommand(section);
  }
  return Object.keys(commands).length > 0 ? commands : null;
}

/** Result of {@link readBriefingRecoverySection}. */
export interface BriefingRecoveryRead {
  /** The section name. */
  section: BriefingRecoverySection;
  /** The section as JSON text, cut to the token bound unless `full`; null when the briefing has none. */
  content: string | null;
  /** True when `content` was cut to the bound. */
  truncated: boolean;
  /** Estimated tokens of the whole section. */
  totalTokens: number;
  /** The bound applied, in tokens; null for a `full` read. */
  tokenBound: number | null;
  /** The command that prints the uncut record. */
  full: string;
}

/**
 * Compute the briefing and return one recovery section, token-bounded.
 *
 * @param projectRoot - Project root.
 * @param section - The recovery section to read.
 * @param options - `full` skips the bound; `tokenBound` overrides it.
 * @returns The section text with its size and the uncut-record pointer.
 * @task T15051
 */
export async function readBriefingRecoverySection(
  projectRoot: string,
  section: BriefingRecoverySection,
  options: { full?: boolean; tokenBound?: number } = {},
): Promise<BriefingRecoveryRead> {
  // computeBriefing resolves the caller's bound session itself (T12501).
  const { computeBriefing } = await import('./briefing.js');
  const briefing = await computeBriefing(projectRoot);
  const value = briefing[section];
  const text = value === undefined || value === null ? null : JSON.stringify(value, null, 2);
  const totalTokens = text === null ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN);
  const bound = options.full ? null : (options.tokenBound ?? BRIEFING_RECOVERY_TOKEN_BOUND);
  const truncated = text !== null && bound !== null && totalTokens > bound;
  return {
    section,
    content: truncated && bound !== null ? text.slice(0, bound * CHARS_PER_TOKEN) : text,
    truncated,
    totalTokens,
    tokenBound: bound,
    full: briefingRecoveryCommand(section, true),
  };
}
