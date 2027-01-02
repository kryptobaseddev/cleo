/**
 * The steps a plan document names (T16617).
 *
 * @task T16617
 */

const FENCE_RE = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm;
const STEPS_HEADING_RE = /^#{1,6}[ \t]+[^\n]*\bsteps?\b[^\n]*$/im;
const BOX_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[([ xX])\][ \t]+(\S.*?)[ \t\r]*$/gm;
const NUMBERED_RE = /^\d+[.)][ \t]+(\S.*?)[ \t\r]*$/gm;
const BULLET_RE = /^(?:[-*+]|\d+[.)])[ \t]+(\S.*?)[ \t\r]*$/gm;

/** One step as the document has it. */
export interface DocumentStep {
  readonly text: string;
  /** Ticked in the document. This is a claim of the text, never a proof. */
  readonly ticked: boolean;
}

/**
 * Read the steps of a plan: the list under a heading with the word "steps", else its check
 * boxes, else its numbered lines. Code blocks are skipped.
 *
 * @param markdown - The plan document.
 * @returns The steps in order; empty when the document has no such list.
 * @example
 * ```ts
 * planSteps('## Steps\n1. Read it\n2. Build it\n').map((s) => s.text); // ['Read it', 'Build it']
 * ```
 */
export function planSteps(markdown: string): DocumentStep[] {
  const prose = markdown.replace(FENCE_RE, '');
  const heading = STEPS_HEADING_RE.exec(prose);
  const after = heading ? prose.slice(heading.index + heading[0].length) : '';
  const section = after.split(/^#{1,6}[ \t]/m)[0] ?? '';
  const boxes = (text: string): DocumentStep[] =>
    [...text.matchAll(BOX_RE)].map((m) => ({ text: m[2] ?? '', ticked: m[1] !== ' ' }));
  const items = (text: string, pattern: RegExp): DocumentStep[] =>
    [...text.matchAll(pattern)].map((m) => ({ text: m[1] ?? '', ticked: false }));
  for (const found of [boxes(section), items(section, BULLET_RE), boxes(prose)])
    if (found.length > 0) return found;
  return items(prose, NUMBERED_RE);
}

/**
 * The step to go on with after a plan was edited during its goal.
 *
 * @param before - Steps when the goal started.
 * @param now - Steps now.
 * @param criteria - The goal's criteria in order, with whether each is proven.
 * @returns The step; null when the edit changed no step, or none is left.
 */
export function nextStepAfterEdit(
  before: readonly DocumentStep[],
  now: readonly DocumentStep[],
  criteria: readonly { readonly proven: boolean }[],
): string | null {
  const known = new Set(before.map((step) => step.text));
  const open = now.filter((step) => !step.ticked);
  if (now.length === before.length && now.every((step) => known.has(step.text))) return null;
  // A goal drafted from the plan has one criterion per step, so the first unproven one says where it is.
  const at = criteria.length === before.length ? criteria.findIndex((c) => !c.proven) : -1;
  const same = open.find((step) => step.text === before[at]?.text);
  const here = now[at];
  if (same) return same.text;
  if (here && !here.ticked) return here.text;
  return (open.find((step) => !known.has(step.text)) ?? open[0])?.text ?? null;
}
