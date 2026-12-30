/**
 * Which plans of a task an owner question is about (T16683). A task can have several plans and
 * questions about other things, so a question makes a plan wait only when it names that plan.
 *
 * @task T16683
 */

/** What a question can call a plan. */
export interface PlanNames {
  /** Document id. */
  readonly id: string;
  /** Its handle, when it has one. */
  readonly slug: string | null;
  /** Its title, when its text has one. */
  readonly title: string | undefined;
}

/** A pattern for a name on its own: "goal-recovery" is not named by "goal-recovery-v2". */
function alone(name: string, before = ''): RegExp {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${before}${literal}(?![\\p{L}\\p{N}_-])`, 'giu');
}

/**
 * The plans a question names.
 *
 * A handle, id or title of more than one word counts wherever it stands on its own; a single
 * word only in backticks or after a command that takes a plan. Of names that overlap the longest
 * counts, so "Goal recovery" is not meant where "Goal recovery across providers" is written.
 * "This plan" or "the plan" means the only plan of the task.
 *
 * @param question - The question as asked.
 * @param plans - The open plans of its task.
 * @returns The ids of the plans it is about; empty when it is about something else.
 */
export function plansAsked(question: string, plans: readonly PlanNames[]): string[] {
  const names = plans
    .flatMap(({ id, slug, title }) =>
      [id, slug, title].flatMap((name) => (name?.trim() ? [{ id, name: name.trim() }] : [])),
    )
    .sort((a, b) => b.name.length - a.name.length);
  const asked = new Set<string>();
  let left = question;
  for (const name of new Set(names.map((row) => row.name.toLowerCase()))) {
    const pattern = /[\s-]/.test(name)
      ? alone(name)
      : alone(name, '(?:`|cleo[ ]plan[ ]|cleo[ ]docs[ ]fetch[ ])');
    if (!pattern.test(left)) continue;
    for (const row of names) if (row.name.toLowerCase() === name) asked.add(row.id);
    left = left.replace(pattern, ' … ');
  }
  const [only, ...more] = plans;
  if (asked.size === 0 && only && more.length === 0 && /\b(?:this|the) plan\b/i.test(question))
    asked.add(only.id);
  return [...asked];
}
