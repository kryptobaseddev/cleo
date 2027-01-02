/**
 * `memory find` with further wordings of the same question (T16940): which wordings count, and how
 * their hits join those of the question.
 *
 * @task T16940
 */

import type { BrainCompactHit } from '@cleocode/contracts';

/** The most further wordings one find takes. */
export const MOST_WORDINGS = 8;

/** The first hits of the question, which no further wording moves. */
const KEPT = 3;

/**
 * How places are added up behind the kept ones: 1 / (PLACES + place), for a further wording times
 * OTHER. Chosen among 26 rules on 165 searches of real use and on 65 questions that share no word
 * with their entry. Other wordings of the same question brought the entry into the first ten far
 * more often, and unrelated ones pushed few out. More weight brings more and pushes more out.
 */
const PLACES = 5;
const OTHER = 0.4;

/**
 * The further wordings that are asked: trimmed, each once, and none that is the question itself.
 *
 * @param query - The question.
 * @param also - The wordings as they were given.
 * @returns The wordings to search for.
 * @example
 * ```ts
 * otherWordings('tag rules', [' release tag ', 'tag rules']); // ['release tag']
 * ```
 */
export function otherWordings(query: string, also: readonly string[] = []): string[] {
  const plain = (text: string): string => text.trim().toLowerCase();
  const seen = new Set(['', plain(query)]);
  return also.flatMap((text) => {
    if (seen.has(plain(text))) return [];
    seen.add(plain(text));
    return [text.trim()];
  });
}

/** One wording and its hits, the best first. */
export interface WordingHits {
  wording: string;
  hits: readonly BrainCompactHit[];
}

/**
 * Join the hits of a question and of its further wordings to one list without doubles.
 *
 * The first hits of the question stay in front. A hit that the question did not find names the
 * wording that found it in `foundBy`; a hit that one wording matched whole is not partial.
 *
 * @param question - The question's own hits.
 * @param others - The further wordings with theirs.
 * @returns The joined hits, the best first, not cut.
 * @example
 * ```ts
 * joinWordings(asked, [{ wording: 'release tag', hits }]).slice(0, 10);
 * ```
 */
export function joinWordings(
  question: readonly BrainCompactHit[],
  others: readonly WordingHits[],
): BrainCompactHit[] {
  const joined = new Map<string, { hit: BrainCompactHit; score: number; best: number }>();
  const add = (hits: readonly BrainCompactHit[], weight: number, foundBy?: string): void => {
    for (const [place, hit] of hits.entries()) {
      const key = `${hit.scope ?? 'project'}:${hit.id}`;
      const known = joined.get(key);
      if (!known) {
        const first = { ...hit, ...(foundBy !== undefined && { foundBy }) };
        joined.set(key, { hit: first, score: weight / (PLACES + place), best: place });
        continue;
      }
      known.score += weight / (PLACES + place);
      if (!hit.partial) delete known.hit.partial;
      if (foundBy !== undefined && known.hit.foundBy !== undefined && place < known.best) {
        known.hit.foundBy = foundBy;
        known.best = place;
      }
    }
  };
  add(question, 1);
  for (const { wording, hits } of others) add(hits, OTHER, wording);
  const all = [...joined.values()];
  const kept = all.splice(0, Math.min(KEPT, question.length));
  return [...kept, ...all.sort((a, b) => b.score - a.score)].map(({ hit }) => hit);
}
