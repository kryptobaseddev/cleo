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
 * Uses no network and no vectors: the search is full text and graph. Everything lies in
 * one temporary folder that is removed at the end. Exits with 1 when it could not measure.
 * It only runs when called: CI does not.
 *
 * With --model it then embeds the memories and asks `find` again with embeddings turned off
 * and on (T16150). The folder holds the files that scripts/lib/embedding-model.mjs lists;
 * nothing is downloaded. Set before the first run with vectors, T13728's margin and one more:
 * PASS below. That is no proof on unseen questions, and the last line says why.
 *
 * Usage (after `pnpm run build`): node scripts/bench/memory-evidence.mjs [--model <folder>]
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkModel, MODEL, makeModelCache, useOnlyCache } from '../lib/embedding-model.mjs';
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

/** How many answers of a find are judged: the first page. */
const TOP = 10;
/**
 * What embeddings must bring, fixed on 2026-12-30 before any run with them. Questions in other
 * words: recall in the first ten and mean reciprocal rank, on over off. Every other question
 * with an answer: nothing lost. Questions without an answer: at most this share shows
 * something that it did not show without.
 */
export const PASS = { recall: 0.1, mrr: 0.05, shown: 1 / 3 };

/**
 * Judge the same questions, asked with embeddings off and on, by {@link PASS}.
 *
 * @param {{id: string, kind: string, right: string[]}[]} questions
 * @param {Map<string, string[]>} off - The ids of the hits of each question, best first.
 * @param {Map<string, string[]>} on
 */
export function judge(questions, off, on) {
  const top = (side, { id }) => side.get(id).slice(0, TOP);
  const recall = (side, one) =>
    one.right.filter((id) => top(side, one).includes(id)).length / one.right.length;
  const reciprocal = (side, one) => {
    const place = top(side, one).findIndex((id) => one.right.includes(id));
    return place < 0 ? 0 : 1 / (place + 1);
  };
  const mean = (group, value) => group.reduce((sum, one) => sum + value(one), 0) / group.length;
  const figures = (group) => ({
    questions: group.length,
    recall_off: mean(group, (one) => recall(off, one)),
    recall_on: mean(group, (one) => recall(on, one)),
    mrr_off: mean(group, (one) => reciprocal(off, one)),
    mrr_on: mean(group, (one) => reciprocal(on, one)),
  });
  const answered = questions.filter(({ right }) => right.length > 0);
  const others = answered.filter(({ kind }) => kind === 'related_other_words');
  const plain = answered.filter(({ kind }) => kind !== 'related_other_words');
  const empty = questions.filter(({ right }) => right.length === 0);
  const lost = plain.filter(
    (one) => recall(on, one) < recall(off, one) || reciprocal(on, one) < reciprocal(off, one),
  );
  const shown = empty.filter((one) => top(on, one).some((id) => !top(off, one).includes(id)));
  const other = figures(others);
  // Sums of tenths are not exact.
  const reaches = (gain, wanted) => gain >= wanted - 1e-9;
  const passes = {
    other_words:
      reaches(other.recall_on - other.recall_off, PASS.recall) &&
      reaches(other.mrr_on - other.mrr_off, PASS.mrr),
    plain: lost.length === 0,
    without_answer: shown.length <= empty.length * PASS.shown,
  };
  return {
    other_words: other,
    plain: { ...figures(plain), lost: lost.map(({ id }) => id) },
    without_answer: { questions: empty.length, shows_new: shown.map(({ id }) => id) },
    passes,
    passed: Object.values(passes).every(Boolean),
  };
}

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

/** Embed the memories, and ask every question with embeddings off, on and off again. */
async function withVectors(project, questions) {
  const { memoryFind } = await load('memory/engine-compat');
  const { populateEmbeddings } = await load('memory/retrieval/observe');
  const { clearEmbeddingProvider } = await load('memory/brain-embedding');
  const embedded = await populateEmbeddings(project);
  assert(embedded.processed > 0, 'no memory was embedded');
  assert.equal(embedded.skipped + embedded.errors, 0, 'some memories were not embedded');
  // As in a new process, which has no provider until a search needs the model.
  clearEmbeddingProvider();
  const ask = async (enabled) => {
    const config = JSON.stringify({ brain: { embedding: { enabled } } });
    writeFileSync(join(process.env.CLEO_DIR, 'config.json'), config);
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
      const allowed = ['not-needed', enabled ? 'used' : 'disabled'];
      assert(allowed.includes(data.meaningSearch), `${id} says ${data.meaningSearch}`);
    }
    return { hits, said };
  };
  const off = await ask(false);
  const on = await ask(true);
  // A search leaves a trace in the store. It must not be what makes the difference.
  assert.deepEqual((await ask(false)).hits, off.hits, 'the same questions gave other hits later');
  assert([...on.said.values()].includes('used'), 'no question was searched by meaning');
  const lines = questions.map(({ id, part, kind, right }) => ({
    surface: 'find by meaning',
    id,
    part,
    kind,
    right,
    said: on.said.get(id),
    off: off.hits.get(id).slice(0, TOP),
    on: on.hits.get(id).slice(0, TOP),
  }));
  return [
    { model: MODEL.name, commit: MODEL.commit, embedded: embedded.processed, pass_line: PASS },
    ...lines,
    judge(questions, off.hits, on.hits),
    {
      cannot_show:
        'Ten questions in other words have an answer, so one of them is 10 points of recall. ' +
        'Both halves of the set have been read before. The memories are invented and few. ' +
        'This is not the benchmark on real memory that T13728 asks for.',
    },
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
    vectors: false,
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
  const meaning = vectors ? await withVectors(project, set.questions) : [];
  await (await load('store/background-ops')).awaitBackgroundOps();
  return [run, ...lines, ...summarize(lines), ...meaning];
}

async function main(folder) {
  const model = folder && (await checkModel(folder));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-memory-evidence-')));
  const home = process.cwd();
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
    if (model) useOnlyCache(makeModelCache(join(root, 'model-cache'), model));
    for (const line of await measure(env.CLEO_PROJECT_ROOT, Boolean(model)))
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
