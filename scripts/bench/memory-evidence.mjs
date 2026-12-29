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
 * and one for each surface, part and kind. `coverage` is the share of the question's own
 * words that the first hit's stored text holds. The scores are those of the search.
 *
 * Uses no network and no vectors: the search is full text and graph. Everything lies in
 * one temporary folder that is removed at the end. Exits with 1 when it could not measure.
 * It only runs when called: CI does not.
 *
 * Usage (after `pnpm run build`): node scripts/bench/memory-evidence.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

/** Words that only frame a question. Our own list, so a change of the product's cannot move a baseline. */
const FRAME = new Set(
  `a an and are as at be been by can could did do does for from had has have how i in into is it its
  may my of on or our should so that the their there they this to up was we were what when where
  which who why will with without would you your`.split(/\s+/),
);
const wordsOf = (text) => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];

/** Which words of a question a text holds. As in the search, a word may go on: sensor, sensors. */
export function coverage(query, text) {
  const asked = wordsOf(query).filter((word) => !FRAME.has(word));
  const held = wordsOf(text);
  const found = asked.filter((word) => held.some((other) => other.startsWith(word)));
  return { found: found.length, of: asked.length };
}

/** One answer as a line. `hits` are in the order in which a reader meets them. */
export function lineOf(surface, question, hits, textOf) {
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
          coverage: coverage(question.query, textOf(first.id)),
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
      found: answered.filter(({ place }) => place !== null).length,
      found_first: answered.filter(({ place }) => place === 1).length,
      places: answered.map(({ place }) => place),
      without_answer: empty.length,
      without_answer_but_hits: empty.filter(({ hits }) => hits > 0).length,
      with_trap: group.filter(({ trap }) => trap.length > 0).length,
      trap_shown: group.filter(({ trap_place }) => trap_place !== null).length,
      first_rrf: group.map(({ first }) => first?.rrf ?? null),
      first_coverage: group.map(({ first }) =>
        first ? `${first.coverage.found}/${first.coverage.of}` : null,
      ),
    };
  });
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
        peer_id AS peer, created_at AS at FROM brain_decisions
      UNION ALL SELECT 'pattern', id, type, pattern, context, peer_id, extracted_at FROM brain_patterns
      UNION ALL SELECT 'learning', id, NULL, insight, source, peer_id, created_at FROM brain_learnings
      UNION ALL SELECT 'observation', id, type, title, narrative, peer_id, created_at
        FROM brain_observations
      ORDER BY id`)
    .all()
    .map(({ at, ...row }) => ({
      ...row,
      days_old: Math.round((now - Date.parse(`${at.replace(' ', 'T')}Z`)) / DAY_MS),
    }));
  const edges = db
    .prepare('SELECT from_id, to_id, edge_type FROM brain_page_edges ORDER BY from_id, to_id')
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

async function measure(project) {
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
  const { computeBriefingRecoverySection } = await load('sessions/briefing');
  const texts = new Map(set.entries.map((entry) => [entry.id, `${entry.title} ${bodyOf(entry)}`]));
  const textOf = (id) => {
    assert(texts.has(id), `a hit is not of the set: ${id}`);
    return texts.get(id);
  };
  const lines = [];
  for (const question of set.questions) {
    const { success, data, error } = await memoryFind({ query: question.query, ...FIND }, project);
    assert(success, error?.message);
    assert.equal(data.unavailableScopes, undefined, 'a store could not be searched');
    lines.push(lineOf('find', question, data.results, textOf));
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
    lines.push(lineOf('briefing', question, briefings.get(scope), textOf));
  }
  const plain = lines.filter(
    ({ surface, kind }) => surface === 'find' && kind === 'related_same_words',
  );
  assert(
    plain.some(({ place }) => place !== null),
    'no plain question found its entry, so the empty answers mean nothing',
  );
  await (await load('store/background-ops')).awaitBackgroundOps();
  return [run, ...lines, ...summarize(lines)];
}

async function main() {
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
    for (const line of await measure(env.CLEO_PROJECT_ROOT)) console.log(JSON.stringify(line));
  } catch (error) {
    console.error(String(error?.stack ?? error).replaceAll(root, '<run>'));
    stop(1);
  }
  stop(0);
}

if (isMain(import.meta.url)) await main();
