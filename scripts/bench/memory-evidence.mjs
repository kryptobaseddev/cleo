#!/usr/bin/env node
/**
 * What memory answers when it knows the answer, and when it does not (T16268).
 *
 * Fills an empty project store with the invented memories of memory-evidence.json and
 * asks its frozen questions of the BUILT core in two ways: `find`, memoryFind with what
 * `cleo memory find` passes, and `briefing`, the memory section of a briefing. A briefing
 * is never told the question: it gets the epic at hand or no scope, and its entries are
 * counted in the order of its sections. It measures and judges no threshold.
 *
 * Prints JSON lines: the run (commit, digests), one line for each question and surface,
 * and one for each surface, part and kind. `coverage` is how many of the question's words
 * the first hit's stored text holds, counted by the product's own function. `said` is what
 * the reply of `find` says of its best hit. The scores are those of the search.
 *
 * Uses no network. The lines `find` and `briefing` use no vectors either: they are asked before
 * any is stored. Everything lies in one temporary folder that is removed at the end. Exits
 * with 1 when it could not measure. It only runs when called: CI does not.
 *
 * With --model it then embeds the memories and asks `find` in three ways (T16150):
 *
 *   off     brain.embedding.enabled is false
 *   rule    as in a new process: the vectors are searched when the words find too little
 *   host    as in a long-running host, which searches them for every question
 *
 * The folder holds the files that scripts/lib/embedding-model.mjs lists; nothing is downloaded.
 * It counts by question, for each half and group, and judges nothing. A pass line stood here on
 * 2026-12-30. It was taken out the same day, before any run with vectors, because the set cannot
 * decide it: read without vectors, only 5 of the 10 questions in other words reach the search by
 * meaning under the rule, so one answer is 10 points of recall, and none of the 18 other
 * questions with an answer does, so they could not lose one.
 *
 * Usage (after `pnpm run build`): node scripts/bench/memory-evidence.mjs [--model <folder>]
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { copyModel, MODEL, onlyCacheEnv, useOnlyCache } from '../lib/embedding-model.mjs';
import { isMain } from '../lib/is-main.mjs';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

const DIST = new URL('../../packages/core/dist/', import.meta.url);
const LIMIT_MS = 300_000;
const DAY_MS = 86_400_000;
const load = (path) => import(new URL(`${path}.js`, DIST).href);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** The frozen set and the digest of its file. */
export function readSet() {
  const text = readFileSync(new URL('memory-evidence.json', import.meta.url), 'utf8');
  return { ...JSON.parse(text), digest: sha256(text) };
}

/** One answer as a line. `hits` are in the order in which a reader meets them. */
export function lineOf(surface, question, hits, coverageOf) {
  const placeOf = (ids) => {
    const place = hits.findIndex(({ id }) => ids.includes(id));
    return place < 0 ? null : place + 1;
  };
  const [first] = hits;
  return {
    surface,
    ...question,
    hits: hits.length,
    place: placeOf(question.right),
    trap_place: placeOf(question.trap),
    first: first
      ? {
          id: first.id,
          partial: first.partial === true,
          rrf: first.rrfScore ?? null,
          bm25: first.bm25Score ?? null,
          relevance: first.relevance ?? null,
          coverage: coverageOf(question.query, first.id),
        }
      : null,
  };
}

/** One line for each surface, part and kind. Questions with and without an answer are counted apart. */
export function summarize(lines) {
  const groups = Map.groupBy(lines, ({ surface, part, kind }) => `${surface} ${part} ${kind}`);
  return [...groups.values()].map((group) => {
    const answered = group.filter(({ right }) => right.length > 0);
    const empty = group.filter(({ right }) => right.length === 0);
    const { surface, part, kind } = group[0];
    return {
      surface,
      part,
      kind,
      with_answer: answered.length,
      with_answer_weak_match: answered.filter(({ weak_match }) => weak_match).length,
      found: answered.filter(({ place }) => place !== null).length,
      found_but_weak_match: answered.filter(({ place, weak_match }) => place !== null && weak_match)
        .length,
      found_first: answered.filter(({ place }) => place === 1).length,
      places: answered.map(({ place }) => place),
      without_answer: empty.length,
      without_answer_but_hits: empty.filter(({ hits }) => hits > 0).length,
      without_answer_weak_match: empty.filter(({ weak_match }) => weak_match).length,
      with_trap: group.filter(({ trap }) => trap.length > 0).length,
      trap_shown: group.filter(({ trap_place }) => trap_place !== null).length,
      first_rrf: group.map(({ first }) => first?.rrf ?? null),
      first_coverage: group.map(({ first }) =>
        first ? `${first.coverage.found}/${first.coverage.of}` : null,
      ),
    };
  });
}

/** How many answers of a find count: the first page. */
const TOP = 10;

const groupOf = ({ kind, right }) => {
  if (right.length === 0) return 'without an answer';
  return kind === 'related_other_words' ? 'in other words' : 'other questions with an answer';
};

/**
 * Count by question what three ways to ask bring, for each half of the set and each group.
 *
 * @param {{id: string, part: string, kind: string, right: string[]}[]} questions
 * @param {{off: Map<string, string[]>, rule: Map<string, string[]>, host: Map<string, string[]>}} ways -
 *   The ids of the hits of each question, best first.
 * @param {Set<string>} reached - The questions for which the rule searched the vectors.
 */
export function tally(questions, ways, reached) {
  const top = (way, { id }) => ways[way].get(id).slice(0, TOP);
  /** The place of the first right answer on the first page, or null. */
  const placeOf = (way, one) => {
    const place = top(way, one).findIndex((id) => one.right.includes(id));
    return place < 0 ? null : place + 1;
  };
  const held = (way, one) => one.right.filter((id) => top(way, one).includes(id)).length;
  const ids = (group, test) => group.filter(test).map(({ id }) => id);
  const answers = (way, group) => ({
    found: ids(group, (one) => placeOf(way, one) !== null).length,
    places: group.map((one) => placeOf(way, one)),
    more_than_off: ids(group, (one) => held(way, one) > held('off', one)),
    fewer_than_off: ids(group, (one) => held(way, one) < held('off', one)),
    later_than_off: ids(group, (one) => {
      const [before, now] = [placeOf('off', one), placeOf(way, one)];
      return before !== null && now !== null && now > before;
    }),
  });
  const shown = (way, group) => ({
    shows_something: ids(group, (one) => top(way, one).length > 0).length,
    shows_what_off_does_not: ids(group, (one) =>
      top(way, one).some((id) => !top('off', one).includes(id)),
    ),
  });
  const groups = Map.groupBy(questions, (one) => `${one.part}, ${groupOf(one)}`);
  return [...groups.values()].map((group) => {
    const [first] = group;
    const count = first.right.length > 0 ? answers : shown;
    return {
      surface: 'find by meaning',
      part: first.part,
      group: groupOf(first),
      questions: group.length,
      rule_searched_vectors: ids(group, ({ id }) => reached.has(id)),
      off: count('off', group),
      rule: count('rule', group),
      host: count('host', group),
    };
  });
}

/** What the lines about meaning do not say. The set must not be read as more than it is. */
const CANNOT_SHOW = [
  'It shows a direction and decides nothing. The set is small, and only 5 of its 28 questions with an answer reach the vectors under the rule: see rule_searched_vectors.',
  'The halves stand apart: the share of words below which a match is weak was tuned on the half "tuning" (T16268), and the half "held_out" has been read since, so neither is unseen.',
  'The memories are invented.',
  'It is not the benchmark of T13728 (cleo docs fetch embeddings-recall-benchmark-2026-10): 50 questions on a copy of real memory, with the vectors always searched. With all four tables embedded, memory find gained 8 points of recall on paraphrases there, under the 10 that it had set, and 0.139 of mean reciprocal rank, over the 0.05. It also asked for no net loss of recall on exact questions, a mean reciprocal rank at most 0.03 lower there, and a warm p95 of at most 500 ms; those held.',
  'The rule was never measured in T13728.',
  '"host" is how a long-running host ranks: it fuses the vectors with the words for every question and sets no limit of distance, which the rule does. So it differs from the rule in more than when the vectors are searched.',
  'A new process that searches the vectors for every question, with the limit of distance of the rule, was not measured.',
];

const NODE_TYPES = { decision: 'decision', pattern: 'pattern', learning: 'learning' };
const nodeOf = ({ id, type }) => `${NODE_TYPES[type] ?? 'observation'}:${id}`;
/** Every entry names its epic, as a briefing with a scope searches for that name. */
const bodyOf = ({ text, epic }) => `${text} Epic ${epic}.`;

/** Open an empty project store with every table, and write the entries and links. */
async function fill(project, { entries, links }, now) {
  const { openDualScopeDb } = await load('store/dual-scope-db');
  const handle = await openDualScopeDb('project', project);
  assert.equal(handle.dbPath, join(process.env.CLEO_DIR, 'cleo.db'));
  await (await load('store/sqlite')).getDb(project);
  const memory = await (await load('store/memory-accessor')).getBrainAccessor(project);
  await (await load('store/conduit-sqlite')).bindConduitDomain(project);
  (await load('memory/brain-search')).ensureFts5Tables(handle.db.$client);
  for (const entry of entries) {
    const { id, type, title, days_old, peer = 'global' } = entry;
    const text = bodyOf(entry);
    const at = new Date(now - days_old * DAY_MS).toISOString().slice(0, 19).replace('T', ' ');
    const row = { id, qualityScore: 0.7, validAt: at, peerId: peer };
    if (type === 'decision') {
      const state = { type: 'technical', confidence: 'high', confirmationState: 'accepted' };
      await memory.addDecision({
        ...row,
        ...state,
        decision: title,
        rationale: text,
        createdAt: at,
      });
    } else if (type === 'pattern') {
      const own = { type: 'workflow', pattern: title, context: text, extractedAt: at };
      await memory.addPattern({ ...row, ...own });
    } else if (type === 'learning') {
      const own = { insight: title, source: text, confidence: 0.8, createdAt: at };
      await memory.addLearning({ ...row, ...own });
    } else {
      await memory.addObservation({ ...row, type, title, narrative: text, createdAt: at });
    }
    const nodeType = NODE_TYPES[type] ?? 'observation';
    await memory.addPageNode({ id: nodeOf(entry), nodeType, label: title });
  }
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  for (const { from, to } of links) {
    const [fromId, toId] = [from, to].map((id) => nodeOf(byId.get(id)));
    await memory.addPageEdge({ fromId, toId, edgeType: 'references' });
  }
  return handle.dbPath;
}

/** The digest of what the store holds, read back from its file. Ages stand for dates, so every run gives the same. */
function storeDigest(path, now, count) {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db
    .prepare(`SELECT 'decision' AS kind, id, type, decision AS title, rationale AS text,
        peer_id AS peer, created_at AS at FROM main.brain_decisions
      UNION ALL SELECT 'pattern', id, type, pattern, context, peer_id, extracted_at FROM main.brain_patterns
      UNION ALL SELECT 'learning', id, NULL, insight, source, peer_id, created_at FROM main.brain_learnings
      UNION ALL SELECT 'observation', id, type, title, narrative, peer_id, created_at
        FROM main.brain_observations
      ORDER BY id`)
    .all()
    .map(({ at, ...row }) => ({
      ...row,
      days_old: Math.round((now - Date.parse(`${at.replace(' ', 'T')}Z`)) / DAY_MS),
    }));
  const edges = db
    .prepare('SELECT from_id, to_id, edge_type FROM main.brain_page_edges ORDER BY from_id, to_id')
    .all();
  db.close();
  assert.equal(rows.length, count, 'the store does not hold the entries of the set');
  return sha256(JSON.stringify([rows, edges]));
}

/** What `cleo memory find <query>` passes when no flag is given. */
const FIND = {
  includePartial: true,
  allowIncomplete: true,
  tables: ['decisions', 'patterns', 'learnings', 'observations', 'docs'],
};

/** Embed the memories, and ask every question in the three ways. */
async function withVectors(project, { entries, questions }) {
  const { memoryFind } = await load('memory/engine-compat');
  const { populateEmbeddings } = await load('memory/retrieval/observe');
  const { clearEmbeddingProvider, ensureEmbeddingProvider } = await load('memory/brain-embedding');
  const { BRAIN_HOST_FLAG } = await load('memory/brain-host');
  const embedded = await populateEmbeddings(project);
  const { processed, skipped, errors } = embedded;
  assert.deepEqual(
    { processed, skipped, errors },
    { processed: entries.length, skipped: 0, errors: 0 },
    'not every memory was embedded',
  );
  // As in a new process, which has no provider until a search needs the model.
  clearEmbeddingProvider();
  const embeddings = (enabled) =>
    writeFileSync(
      join(process.env.CLEO_DIR, 'config.json'),
      JSON.stringify({ brain: { embedding: { enabled } } }),
    );
  const ask = async (allowed) => {
    const hits = new Map();
    const said = new Map();
    for (const { id, query } of questions) {
      const { success, data, error } = await memoryFind({ query, ...FIND }, project);
      assert(success, error?.message);
      hits.set(
        id,
        data.results.map((hit) => hit.id),
      );
      said.set(id, data.meaningSearch);
      assert(allowed.includes(data.meaningSearch), `${id} says ${data.meaningSearch}`);
    }
    return { hits, said };
  };
  embeddings(false);
  const off = await ask(['not-needed', 'disabled']);
  embeddings(true);
  const rule = await ask(['not-needed', 'used']);
  // The product's own way in a daemon or Studio, by the switch that starts one.
  process.env[BRAIN_HOST_FLAG] = '1';
  assert(await ensureEmbeddingProvider(project), 'no embedding provider');
  const host = await ask(['used']);
  delete process.env[BRAIN_HOST_FLAG];
  clearEmbeddingProvider();
  // A search leaves a trace in the store. It must not be what makes the difference.
  embeddings(false);
  const again = await ask(['not-needed', 'disabled']);
  assert.deepEqual(again.hits, off.hits, 'the same questions gave other hits later');
  const reached = new Set(
    questions.map(({ id }) => id).filter((id) => rule.said.get(id) === 'used'),
  );
  const ways = { off: off.hits, rule: rule.hits, host: host.hits };
  const page = (way, id) => ways[way].get(id).slice(0, TOP);
  return [
    { model: MODEL.name, commit: MODEL.commit, embedded: processed },
    ...questions.map(({ id, part, kind, right }) => ({
      surface: 'find by meaning',
      id,
      part,
      kind,
      right,
      rule_searched_vectors: reached.has(id),
      off: page('off', id),
      rule: page('rule', id),
      host: page('host', id),
    })),
    ...tally(questions, ways, reached),
    { cannot_show: CANNOT_SHOW },
  ];
}

async function measure(project, vectors) {
  const set = readSet();
  const { gitHead } = JSON.parse(readFileSync(new URL('build-provenance.json', DIST), 'utf8'));
  assert(gitHead, 'the build names no commit');
  const now = Date.now();
  const path = await fill(project, set, now);
  const run = {
    build_sha: gitHead,
    store_digest: storeDigest(path, now, set.entries.length),
    set_digest: set.digest,
    entries: set.entries.length,
    questions: set.questions.length,
    vectors: vectors ? 'in the lines "find by meaning" only' : false,
  };

  const { memoryFind } = await load('memory/engine-compat');
  const { countWordsHeld, questionWords } = await load('memory/recall-ranking');
  const { computeBriefingRecoverySection } = await load('sessions/briefing');
  const texts = new Map(set.entries.map((entry) => [entry.id, `${entry.title} ${bodyOf(entry)}`]));
  const coverageOf = (query, id) => {
    assert(texts.has(id), `a hit is not of the set: ${id}`);
    const words = questionWords(query);
    return { found: countWordsHeld(words, texts.get(id)), of: words.length };
  };
  const lines = [];
  for (const question of set.questions) {
    const { success, data, error } = await memoryFind({ query: question.query, ...FIND }, project);
    assert(success, error?.message);
    assert.equal(data.unavailableScopes, undefined, 'a store could not be searched');
    lines.push({
      ...lineOf('find', question, data.results, coverageOf),
      said: data.wordsCovered ?? null,
      weak_match: data.weakMatch === true,
    });
  }
  const briefings = new Map();
  for (const question of set.questions) {
    const scope = question.epic ? `epic:${question.epic}` : 'global';
    if (!briefings.has(scope)) {
      const memory = await computeBriefingRecoverySection(project, 'memoryContext', scope);
      const hits = [
        ...memory.recentDecisions,
        ...memory.relevantPatterns,
        ...memory.recentObservations,
        ...memory.recentLearnings,
      ];
      // A briefing that fails to read its memory says nothing and looks empty.
      assert(hits.length > 0, `the briefing for ${scope} has no memory`);
      briefings.set(scope, hits);
    }
    lines.push(lineOf('briefing', question, briefings.get(scope), coverageOf));
  }
  const plain = lines.filter(
    ({ surface, kind }) => surface === 'find' && kind === 'related_same_words',
  );
  assert(
    plain.some(({ place }) => place !== null),
    'no plain question found its entry, so the empty answers mean nothing',
  );
  const meaning = vectors ? await withVectors(project, set) : [];
  await (await load('store/background-ops')).awaitBackgroundOps();
  return [run, ...lines, ...summarize(lines), ...meaning];
}

async function main(folder) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-memory-evidence-')));
  const home = process.cwd();
  const source = folder && resolve(folder);
  const stop = (code) => {
    process.chdir(home);
    rmSync(root, { recursive: true, force: true });
    process.exit(code);
  };
  setTimeout(() => {
    console.error(`not done after ${LIMIT_MS / 1000} seconds`);
    stop(1);
  }, LIMIT_MS);
  try {
    // Nothing of the caller's environment is left when core loads: its stores, sign-ins and homes.
    const { NODE_OPTIONS: _, ...env } = sandboxEnvironment(root);
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, env, { CLEO_AGENT_ID: 'memory-evidence' });
    process.chdir(env.CLEO_PROJECT_ROOT);
    if (source) {
      const cache = await copyModel(source, join(root, 'model-cache'));
      Object.assign(process.env, onlyCacheEnv(process.env, cache));
      useOnlyCache(cache);
    }
    for (const line of await measure(env.CLEO_PROJECT_ROOT, Boolean(source)))
      console.log(JSON.stringify(line));
  } catch (error) {
    console.error(String(error?.stack ?? error).replaceAll(root, '<run>'));
    stop(1);
  }
  stop(0);
}

if (isMain(import.meta.url)) {
  const [option, folder, ...more] = process.argv.slice(2);
  const understood = option === undefined || (option === '--model' && folder && !more.length);
  assert(understood, 'usage: memory-evidence.mjs [--model <folder>]');
  await main(folder);
}
