/**
 * Whether a plan is about what somebody asks in everyday words (T16683): "recover goals after a
 * crash" means the plan "Goal recovery", whose words end differently.
 *
 * @task T16683
 */

/** Words that say nothing about the work. Every document asked here is a plan. */
const FILLERS = new Set(
  'a about after all an and any are as at before by can did do does for from get how i in into is it its me my not of on or our out over plan plans that the their then there this to up was we what when where which who why will with work you'.split(
    ' ',
  ),
);

/** The start of a word its other forms share: recovery, recovering and recovers begin alike. */
function stem(word: string): string {
  const short = word.replace(/(?:ies|ing|ed|es|s|y|e)$/u, '');
  return short.length >= 4 ? short : word;
}

/** The words of a question that name work, by their stems. */
export function askedWork(query: string): string[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return [...new Set(words.filter((word) => word.length > 2 && !FILLERS.has(word)).map(stem))];
}

/**
 * How well a plan fits a question.
 *
 * @param work - {@link askedWork} of the question.
 * @param title - Title and handle of the plan.
 * @param text - Its whole text.
 * @returns How many of the words its title holds; 0 unless the title holds two, and title and
 *   text together all of them.
 */
export function planFit(work: readonly string[], title: string, text: string): number {
  const holds = (where: string, start: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${start}`, 'iu').test(where);
  const inTitle = work.filter((start) => holds(title, start)).length;
  if (inTitle < 2) return 0;
  return work.every((start) => holds(title, start) || holds(text, start)) ? inTitle : 0;
}
