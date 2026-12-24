/**
 * Identify a written STOP or HOLD without rewriting the original evidence.
 * Session-end capture, ranking and cold recovery must agree on the boundary.
 * @task T15683
 */

// Only a line or sentence may start a directive. Include Markdown, checkbox,
// quote and emoji marks in the scan. Never match STOPPED or a word fragment.
const directive =
  /(?:^|[.!?;](?=[\t\p{Zs}]))(?:[\t\p{Zs}*#>_+•☐"'“‘([-]|\u200d|\ufe0f|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\[[\t\p{Zs}]\]|\d+[.)]|\d\ufe0f?\u20e3)*(STOP|HOLD)_{0,2}(?![\p{L}\p{N}_])/gimu;
const listPrefix = /^[.!?;]?(?:[\t\p{Zs}#>+•-]|\*[\t\p{Zs}]|\d+[.)]|\[[\t\p{Zs}]\])*/u;
const stopNoun = /^[\t\p{Zs}-]+(?:gaps?|loss(?:es)?)\b/iu;
const holdNoun = /^[\t\p{Zs}-]+music\b/iu;
const releaseCondition = /^[^.!?;\r\n]*\b(?:deploy(?:ment)?|until|pending|awaiting)\b/iu;

/** Offset of the first directive, preserving quotes, emphasis and emoji. @internal */
export function sessionHoldStart(text: string): number | null {
  for (const match of text.matchAll(directive)) {
    const word = match[1]!;
    const rest = text.slice(match.index + match[0].length);
    const hold = word.toUpperCase() === 'HOLD';
    if (hold && /^[\t\p{Zs}]+on[,!.]/iu.test(rest)) continue;

    // Treat compound nouns as prose unless an explicit capitalized command
    // names a deployment or condition in the same sentence. Prefer a visible
    // hold in that ambiguous case. A later sentence is evaluated separately.
    if (
      (hold ? holdNoun : stopNoun).test(rest) &&
      !(word === word.toUpperCase() && releaseCondition.test(rest))
    )
      continue;
    return match.index + (listPrefix.exec(match[0])?.[0].length ?? 0);
  }
  return null;
}

/** Whether the source contains a hold, regardless of its position. @internal */
export function isSessionHold(text: string): boolean {
  return sessionHoldStart(text) !== null;
}
