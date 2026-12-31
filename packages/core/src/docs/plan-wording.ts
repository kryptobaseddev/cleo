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

/** Which words of a question a plan holds. A word it lacks never rules it out. */
export interface PlanWords {
  /** Those in its title or handle. */
  readonly title: readonly string[];
  /** Those that only its text has. */
  readonly text: readonly string[];
}

/**
 * The words of a question a plan holds.
 *
 * @param work - {@link askedWork} of the question.
 * @param title - Title and handle of the plan.
 * @param text - Its whole text.
 * @returns The words by where they stand; both empty when it has none.
 */
export function planWords(work: readonly string[], title: string, text: string): PlanWords {
  const holds = (where: string, start: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${start}`, 'iu').test(where);
  const inTitle = work.filter((start) => holds(title, start));
  return {
    title: inTitle,
    text: work.filter((start) => !inTitle.includes(start) && holds(text, start)),
  };
}

/** Whether a plan is about the work itself: its title says two of the words. */
export const isAbout = ({ title }: PlanWords): boolean => title.length > 1;

/**
 * How well each plan answers the question: by the words it holds. One that few plans hold says
 * more than one that many hold, and one in the title three times as much as one in the text.
 *
 * @param plans - The words of every plan that was read.
 * @returns A number for each, in the same order. More is better.
 */
export function planScores(plans: readonly PlanWords[]): number[] {
  const holders = new Map<string, number>();
  for (const { title, text } of plans)
    for (const word of [...title, ...text]) holders.set(word, (holders.get(word) ?? 0) + 1);
  const worth = (word: string) => Math.log(1 + plans.length / (holders.get(word) ?? 1));
  const sum = (words: readonly string[]) => words.reduce((total, word) => total + worth(word), 0);
  return plans.map(({ title, text }) => 3 * sum(title) + sum(text));
}
