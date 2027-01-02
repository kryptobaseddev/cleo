#!/usr/bin/env node
/**
 * How near a stored entry must be to a question before `memory find` shows it for its
 * meaning (T16150).
 *
 * Embeds the invented entries and questions of memory-meaning-distance.json with the
 * BUILT core and the cached model, and measures the distance that sqlite-vec gives:
 * L2 between vectors of length one. The questions are split by SEED into two halves of
 * the same kinds. The first half chooses the limit; the second only checks it.
 *
 * Rules set before the first run: the limit is the midpoint between two neighbouring
 * distances of the first half that has the most answers kept minus questions without an
 * answer that still show something, and the smaller of two equal ones. It is useful when
 * the second half keeps at least 2/3 of its answers and at most 1/3 of its questions
 * without an answer show something.
 *
 * Prints JSON lines: the run, one line for each question, the limit, and each half with
 * that limit and with none. Never downloads the model, opens no store and writes nothing
 * outside one temporary folder. It only runs when called: CI does not.
 *
 * Usage (after `pnpm run build`):
 *   node scripts/bench/memory-meaning-distance.mjs [--core <packages/core/dist of a build>]
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

const SEED = 16150;
const SET_SHA256 = '3018930e83c542f8ef5bd7ec9433c130e2475971e511d3c60e6d1d8b55e83194';
/** As in the product: at most this many entries are shown for their meaning. */
const SHOWN = 5;

const at = process.argv.indexOf('--core');
const dist =
  at > 0
    ? pathToFileURL(`${resolve(process.argv[at + 1])}/`)
    : new URL('../../packages/core/dist/', import.meta.url);
const text = readFileSync(new URL('memory-meaning-distance.json', import.meta.url), 'utf8');
assert.equal(createHash('sha256').update(text).digest('hex'), SET_SHA256, 'the set was changed');
const { entries, questions } = JSON.parse(text);

/** The text that the backfill embeds for an entry (embedding-backfill.ts). */
const embedded = ({ type, title, text }) =>
  type === 'observation' ? text : type === 'learning' ? title : `${title} — ${text}`;

/** Numbers from 0 to 1 that the seed alone decides (mulberry32). */
function seeded(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The ids of the first half: every other question of each kind, after a seeded shuffle. */
function firstHalf() {
  const random = seeded(SEED);
  const ids = new Set();
  let place = 0;
  for (const group of Map.groupBy(questions, ({ kind }) => kind).values())
    for (const { id } of group
      .map((question) => ({ id: question.id, order: random() }))
      .sort((a, b) => a.order - b.order))
      if (place++ % 2 === 0) ids.add(id);
  return ids;
}

/** What a limit does to these questions; `shown` entries at most for each. */
function outcome(lines, limit, shown = SHOWN) {
  const visible = ({ near }) => near.slice(0, shown).filter(({ distance }) => distance <= limit);
  const answered = lines.filter(({ right }) => right);
  const empty = lines.filter(({ right }) => !right);
  const wrong = (line) => visible(line).filter(({ id }) => id !== line.right).length;
  const sum = (group) => group.reduce((total, line) => total + wrong(line), 0);
  return {
    with_answer: answered.length,
    answer_kept: answered.filter((l) => visible(l).some(({ id }) => id === l.right)).length,
    wrong_beside_answer: sum(answered),
    without_answer: empty.length,
    without_answer_but_shown: empty.filter((line) => wrong(line) > 0).length,
    wrong_without_answer: sum(empty),
  };
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-meaning-distance-')));
try {
  // Nothing of the caller's settings: downloads stay off, and no store of theirs is found.
  const { NODE_OPTIONS: _, ...env } = sandboxEnvironment(root);
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
  process.chdir(env.CLEO_PROJECT_ROOT);
  const { LocalEmbeddingProvider } = await import(new URL('memory/embedding-local.js', dist).href);
  const provider = new LocalEmbeddingProvider();
  const stored = await provider.embedBatch(entries.map(embedded));
  const asked = await provider.embedBatch(questions.map(({ query }) => query));

  const chooses = firstHalf();
  const lines = questions.map(({ id, kind, right }, i) => ({
    id,
    kind,
    right,
    half: chooses.has(id) ? 'choose' : 'check',
    near: stored
      .map((vector, n) => ({
        id: entries[n].id,
        distance: Number(Math.hypot(...vector.map((value, k) => value - asked[i][k])).toFixed(4)),
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, SHOWN),
  }));
  const [choose, check] = ['choose', 'check'].map((half) => lines.filter((l) => l.half === half));

  const distances = [...new Set(choose.flatMap(({ near }) => near.map((n) => n.distance)))].sort(
    (a, b) => a - b,
  );
  let best = { limit: 0, score: Number.NEGATIVE_INFINITY };
  for (let i = 1; i < distances.length; i++) {
    const limit = Number(((distances[i - 1] + distances[i]) / 2).toFixed(4));
    const { answer_kept, without_answer_but_shown } = outcome(choose, limit);
    const score = answer_kept - without_answer_but_shown;
    if (score > best.score) best = { limit, score };
  }
  const { limit } = best;
  const checked = outcome(check, limit);
  const none = Number.POSITIVE_INFINITY;
  for (const line of [
    { model: provider.model, seed: SEED, set_sha256: SET_SHA256, node: process.version },
    ...lines,
    { half: 'choose', limit, ...outcome(choose, limit) },
    { half: 'check', limit, ...checked },
    { half: 'check', limit: null, shown: SHOWN, ...outcome(check, none) },
    { half: 'check', limit: null, shown: 2, ...outcome(check, none, 2) },
    {
      useful:
        checked.answer_kept >= (checked.with_answer * 2) / 3 &&
        checked.without_answer_but_shown <= checked.without_answer / 3,
    },
  ])
    console.log(JSON.stringify(line));
} finally {
  process.chdir(tmpdir());
  rmSync(root, { recursive: true, force: true });
}
