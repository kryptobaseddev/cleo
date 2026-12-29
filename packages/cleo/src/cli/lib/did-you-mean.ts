/**
 * Levenshtein distance-based did-you-mean suggestions for CLI verbs
 *
 * Provides fuzzy matching for unknown commands with configurable
 * distance threshold. Calculates edit distance (insertions, deletions,
 * substitutions) to suggest similar known commands.
 */

/**
 * Calculate the Levenshtein distance between two strings.
 * Distance = minimum number of single-character edits (insert, delete, substitute)
 * needed to change one string into another.
 *
 * @param input - The mistyped command
 * @param candidate - A known command to compare against
 * @returns Edit distance between the two strings
 */
export function levenshteinDistance(input: string, candidate: string): number {
  const inputLen = input.length;
  const candidateLen = candidate.length;

  // Create a 2D array for dynamic programming
  const matrix: number[][] = Array.from({ length: inputLen + 1 }, (_, i) => [i]);

  for (let j = 1; j <= candidateLen; j++) {
    matrix[0]![j] = j;
  }

  for (let i = 1; i <= inputLen; i++) {
    for (let j = 1; j <= candidateLen; j++) {
      const cost = input[i - 1] === candidate[j - 1] ? 0 : 1;
      matrix[i]![j] = Math.min(
        matrix[i - 1]![j]! + 1, // deletion
        matrix[i]![j - 1]! + 1, // insertion
        matrix[i - 1]![j - 1]! + cost, // substitution
      );
    }
  }

  return matrix[inputLen]![candidateLen]!;
}

/**
 * Invocations an agent reaches for by intent rather than by spelling (T15044).
 *
 * Edit distance cannot connect `comment` to `update --note`, so a verb an
 * agent guesses for an action maps here to the commands that do it. Values are
 * written without the leading `cleo`, like the fuzzy suggestions.
 */
export const INTENT_SUGGESTIONS: Readonly<Record<string, readonly string[]>> = {
  notes: ['note <taskId> "<text>"', 'update <taskId> --note "<text>"'],
  comment: ['note <taskId> "<text>"', 'update <taskId> --note "<text>"'],
  annotate: ['note <taskId> "<text>"', 'update <taskId> --note "<text>"'],
};

/**
 * Suggestions for an unknown command by intent, then by spelling.
 *
 * @param input - The unknown command
 * @param candidates - Known command names
 * @returns Intent matches first, then fuzzy matches (max 3), de-duplicated
 * @example
 * ```ts
 * suggestCommands('comment', ['update']); // ['note <taskId> "<text>"', 'update <taskId> --note "<text>"']
 * ```
 */
export function suggestCommands(input: string, candidates: string[]): string[] {
  const intent = INTENT_SUGGESTIONS[input.toLowerCase()] ?? [];
  return [...new Set([...intent, ...didYouMean(input, candidates, 3)])];
}

/** Words an agent tries for mail between agents, which CLEO has no command for (T16351). */
const MAIL_WORDS: ReadonlySet<string> = new Set(['mbx', 'mail', 'message']);

/**
 * What the CLI prints for an unknown command: the mail route for a mail word
 * (T16351), else the suggestions of {@link suggestCommands}.
 *
 * @param input - The unknown command
 * @param candidates - Known command names
 * @returns The text for stderr, ending in a newline
 * @example
 * ```ts
 * unknownCommandText('shwo', ['show']); // 'Unknown command shwo\n\nDid you mean one of:\n  cleo show\n'
 * ```
 */
export function unknownCommandText(input: string, candidates: string[]): string {
  const head = `Unknown command ${input}\n`;
  if (MAIL_WORDS.has(input.toLowerCase())) {
    return `${head}\nMail to agents outside your own harness team goes through AgentMBX: use the mbx tools of your harness (mbx_whoami, mbx_inbox, mbx_send), or agentmbx send in a shell.\n`;
  }
  const suggestions = suggestCommands(input, candidates);
  if (suggestions.length === 0) return head;
  return `${head}\nDid you mean one of:\n${suggestions.map((s) => `  cleo ${s}\n`).join('')}`;
}

/**
 * Find did-you-mean suggestions for a mistyped command.
 *
 * Returns candidates with edit distance <= maxDistance, sorted by distance
 * ascending, then alphabetically. If no candidates match, returns empty array.
 *
 * @param input - The mistyped command
 * @param candidates - Array of known command names to suggest from
 * @param maxDistance - Maximum edit distance to consider (default: 2)
 * @returns Array of suggested commands, sorted by relevance
 */
export function didYouMean(input: string, candidates: string[], maxDistance = 2): string[] {
  const suggestions = candidates
    .map((candidate) => ({
      command: candidate,
      distance: levenshteinDistance(input, candidate),
    }))
    .filter((item) => item.distance <= maxDistance)
    .sort((a, b) => {
      // Sort by distance first, then alphabetically
      if (a.distance !== b.distance) {
        return a.distance - b.distance;
      }
      return a.command.localeCompare(b.command);
    })
    .map((item) => item.command);

  return suggestions;
}
