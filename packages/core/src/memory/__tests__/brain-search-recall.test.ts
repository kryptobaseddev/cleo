/**
 * Recall-quality regressions for BRAIN search (T12073).
 *
 * These lock the two independent defects that made `cleo memory find` return
 * plausible-but-wrong results for anything except an exact rare token:
 *
 *   1. exact-match terms, so morphological variants were invisible; and
 *   2. a fixed table concatenation, so the largest store was structurally
 *      unreachable regardless of relevance (now covered by
 *      `recall-ranking.test.ts`, T13948).
 *
 * @task T12073
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildFts5Queries, escapeFts5Query, matchConjunctiveFirst } from '../brain-search.js';

describe('buildFts5Queries (T12073)', () => {
  it('emits prefix-matching terms so morphological variants are reachable', () => {
    // Measured on the live corpus: `orphan` matched 113 documents while
    // `orphan*` matched 189. Seventy-six documents saying "orphaned" could not
    // be found by searching for "orphan". FTS5's unicode61 tokenizer has no
    // stemmer, so the prefix operator is the substitute.
    const q = buildFts5Queries('orphan');
    expect(q.and).toBe('"orphan"*');
    expect(q.or).toBe('"orphan"*');
  });

  it('produces both a conjunctive and a disjunctive form', () => {
    const q = buildFts5Queries('nexus orphan');
    expect(q.and).toBe('"nexus"* AND "orphan"*');
    expect(q.or).toBe('"nexus"* OR "orphan"*');
    expect(q.termCount).toBe(2);
  });

  it('drops punctuation-only tokens rather than zeroing the query (T553)', () => {
    // The original reason OR semantics were introduced: an em dash or a bare
    // colon cannot be indexed, and under implicit AND that guaranteed zero
    // matches for the whole query.
    const q = buildFts5Queries('EPIC: — auth');
    expect(q.and).toBe('"EPIC"* AND "auth"*');
  });

  it('keeps words of any script and leaves out what surrounds them (T16337)', () => {
    expect(buildFts5Queries('«Йога», λόγος; (決定)').and).toBe('"Йога"* AND "λόγος"* AND "決定"*');
    expect(buildFts5Queries('été café').and).toBe('"été"* AND "café"*');
    expect(buildFts5Queries('पानी').and).toBe('"पानी"*');
  });

  it('requires no new word for a sign after a digit or an emoji (T16337)', () => {
    expect(buildFts5Queries('step 1️⃣ deploy').and).toBe('"step"* AND "deploy"*');
    expect(buildFts5Queries('ℹ️ deploy ❤️').and).toBe('"deploy"*');
    expect(buildFts5Queries('10²').and).toBe('"10"*');
  });

  it('asks the frozen English questions exactly as before T16337', () => {
    const set = new URL('../../../../../scripts/bench/memory-evidence.json', import.meta.url);
    const { questions }: { questions: { query: string }[] } = JSON.parse(readFileSync(set, 'utf8'));
    expect(questions).toHaveLength(60);
    const asked = questions.map(({ query }) => [
      buildFts5Queries(query),
      buildFts5Queries(query, { regularPlurals: true, questionFallback: true }),
    ]);
    // The digest of what the code before T16337 (7b2561b33e) built for them.
    expect(createHash('sha256').update(JSON.stringify(asked)).digest('hex')).toBe(
      '388e448e2c37f76280c27185c03eb358a8636f8b102d3194c0fe3dcc1217d27d',
    );
  });

  it('deduplicates case-insensitively', () => {
    expect(buildFts5Queries('Auth auth AUTH').termCount).toBe(1);
  });

  it('escapes embedded quotes so a query cannot break out of the term', () => {
    const q = buildFts5Queries('say"hi');
    expect(q.and).toBe('"say""hi"*');
  });

  it('returns a safe empty match for an all-punctuation query', () => {
    expect(buildFts5Queries('— :: !').and).toBe('""');
    expect(buildFts5Queries('').termCount).toBe(0);
  });

  it('keeps escapeFts5Query as the disjunctive form for existing callers', () => {
    expect(escapeFts5Query('nexus orphan')).toBe('"nexus"* OR "orphan"*');
  });

  it('drops question framing only on the project fallback and retains quoted identifiers', () => {
    const query = 'How do I use T4057 for pre-flight checks?';
    const strict = buildFts5Queries(query);
    const q = buildFts5Queries(query, { questionFallback: true });
    expect(q.and).toBe(strict.and);
    expect(q.or).toBe('"T4057"* OR "pre-flight"* OR "checks"*');
    expect(escapeFts5Query(query)).toBe(strict.or);
    expect(buildFts5Queries('How do I use it?', { questionFallback: true }).or).toBe('""');
    expect(buildFts5Queries('in OR out', { questionFallback: true })).toEqual(
      buildFts5Queries('in OR out'),
    );
  });
});

describe('matchConjunctiveFirst (T12073)', () => {
  it('prefers the conjunctive result when it is non-empty', () => {
    const seen: string[] = [];
    const rows = matchConjunctiveFirst((expr) => {
      seen.push(expr);
      return expr.includes('AND') ? ['precise'] : ['noisy'];
    }, buildFts5Queries('nexus orphan'));
    expect(rows).toEqual(['precise']);
    expect(seen).toHaveLength(1); // OR never ran
  });

  it('falls back to disjunctive only when the conjunction finds nothing', () => {
    const seen: string[] = [];
    const rows = matchConjunctiveFirst((expr) => {
      seen.push(expr);
      return expr.includes('AND') ? [] : ['fallback'];
    }, buildFts5Queries('nexus orphan'));
    expect(rows).toEqual(['fallback']);
    expect(seen).toEqual(['"nexus"* AND "orphan"*', '"nexus"* OR "orphan"*']);
  });

  it('does not double-run a single-term query (AND and OR are identical)', () => {
    let calls = 0;
    matchConjunctiveFirst(() => {
      calls++;
      return [];
    }, buildFts5Queries('orphan'));
    expect(calls).toBe(1);
  });
});
