#!/usr/bin/env node
/**
 * How the search of the AKB memory pilot compares with the search of CLEO on the BUILT
 * packages (T16245), for a synthetic store of each scope: what both find, in which
 * order, what one of them misses, how the saved index served, and why they differ.
 *
 * The comparison is the pilot's own, compareMemoryAkb. This script asks both sides again
 * without its limit of ten answers, and looks for the cause of each difference in the
 * rows, the plan and the scores. A cause is named only when a check of that data holds.
 * A difference with several causes counts for each of them, and one that no check
 * explains is counted as such. AKB gives only the total of a score, so no cause says
 * which part of it put a hit ahead.
 *
 * No ranking fails the script: there is no threshold. It fails when the comparison is
 * not ok, which is about wrong answers and not about order. Times stand apart, as they
 * say nothing about quality.
 *
 * It only runs when called: CI does not. After five minutes it stops and fails.
 *
 * Usage (after `pnpm run build`): node scripts/bench/akb-compare.mjs [memories]
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/is-main.mjs';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

const MEMORIES = 400;
/** Both scopes, with some seconds left to clean up. */
const MOST_MS = 290_000;
/** How many answers the comparison looks at, and more than any store here holds. */
const FIRST = 10;
const ALL = 100_000;
const UNKNOWN = 'not explained by the data';
/** Some are forms of one another, or the start of a longer one. */
const WORDS =
  'queue queues cache caching index indexed retry retries batch batches token tokenizer parser writer reader ledger branch segment checkpoint buffer flush'.split(
    ' ',
  );
/** One word, several, another form, a misspelling and the start of a word. */
export const QUESTIONS = [
  'queue',
  'ledger',
  'checkpoint',
  'queue cache',
  'flush buffer',
  'segment writer reader',
  'queues',
  'batches',
  'caching index',
  'retries token',
  'ledgr',
  'checkpont flush',
  'tok',
  'seg',
];
const SOURCES = ['owner', 'task-outcome', 'agent', 'speculative'];
const QUALITIES = [0.9, 0.7, 0.7, 0.5, null, 0.1];
/** The tables a search reads, by the type of their graph ids, with the columns of CLEO's text index. */
const TABLES = {
  decision: { name: 'decisions', prefix: 'D', columns: ['id', 'decision', 'rationale'] },
  pattern: { name: 'patterns', prefix: 'P', columns: ['id', 'pattern', 'context'] },
  learning: { name: 'learnings', prefix: 'L', columns: ['id', 'insight', 'source'] },
  observation: { name: 'observations', prefix: 'O', columns: ['id', 'title', 'narrative'] },
};
const TYPES = Object.keys(TABLES);
const SCOPES = {
  project: { scope: 'project', projectId: 'synthetic-one' },
  global: { scope: 'global' },
};
const load = (path) => import(new URL(`../../packages/core/dist/${path}.js`, import.meta.url).href);

/** A store of this scope with every table, as CLEO makes it, in the temporary folder. */
async function makeEmpty(scope, path) {
  if (scope.scope === 'global') {
    const { openDualScopeDbAtPath } = await load('store/dual-scope-db');
    (await openDualScopeDbAtPath('global', path)).close();
    return;
  }
  const { AKB_COMPARE_ROOT: root, CLEO_DIR: folder, CLEO_PROJECT_ROOT: project } = process.env;
  assert(root && folder.startsWith(root + sep) && project.startsWith(root + sep));
  mkdirSync(folder, { recursive: true });
  const { openDualScopeDb } = await load('store/dual-scope-db');
  const handle = await openDualScopeDb('project', project);
  assert.equal(handle.dbPath, join(folder, 'cleo.db'));
  await (await load('store/sqlite')).getDb(project);
  await (await load('store/memory-sqlite')).getBrainDb(project);
  await (await load('store/conduit-sqlite')).bindConduitDomain(project);
  (await load('memory/brain-search')).ensureFts5Tables(handle.db.$client);
  handle.close();
  // The pilot reads no store in a folder named .cleo, so the memories go into a copy.
  for (const part of ['', '-wal']) {
    if (existsSync(handle.dbPath + part)) copyFileSync(handle.dbPath + part, path + part);
  }
}

/**
 * Fill a store with memories, a node and an edge for each. Gives back their graph ids.
 * Without `ended`, a replaced memory names its successor and has no end date.
 */
function fill(path, count, ended = true) {
  const db = new DatabaseSync(path);
  const put = (table, row) =>
    db
      .prepare(
        `INSERT INTO main.${table} (${Object.keys(row).join(', ')})
         VALUES (${Object.keys(row)
           .map(() => '?')
           .join(', ')})`,
      )
      .run(...Object.values(row));
  const typeOf = (i) => TYPES[i % TYPES.length];
  const idOf = (i) => `${TABLES[typeOf(i)].prefix}-${i}`;
  const nameOf = (i) => `${typeOf(i)}:${idOf(i)}`;
  db.exec('BEGIN; PRAGMA defer_foreign_keys = ON');
  for (let i = 0; i < count; i++) {
    const born = Date.UTC(2026, 0, 1) + i * 21_600_000;
    const at = new Date(born).toISOString();
    const bytes = [...createHash('sha256').update(String(i)).digest()];
    const said = bytes.slice(0, 3 + (bytes[31] % 10)).map((byte) => WORDS[byte % WORDS.length]);
    // The number keeps two memories from having the same words.
    const head = `${said.slice(0, 3).join(' ')} ${i}`;
    const body = `${said.slice(3).join(' ')} ${i}`.trim();
    const type = typeOf(i);
    const standing = bytes[21] % 10;
    const replaced =
      standing === 2 && i + TYPES.length < count && ['decision', 'observation'].includes(type);
    // One in five decisions reads as transcript extraction writes it, which the plan closes.
    const texts = {
      decision: {
        type: 'technical',
        decision: head,
        rationale: bytes[23] % 5 === 0 ? 'See justification' : body,
        confidence: 'high',
      },
      pattern: { type: 'workflow', pattern: head, context: body },
      learning: {
        insight: `${head} ${body}`,
        source: WORDS[bytes[24] % WORDS.length],
        confidence: 0.8,
      },
      observation: { type: 'discovery', title: head, narrative: body },
    };
    put(`brain_${TABLES[type].name}`, {
      id: idOf(i),
      ...texts[type],
      [type === 'pattern' ? 'extracted_at' : 'created_at']: at,
      quality_score: QUALITIES[bytes[20] % QUALITIES.length],
      source_confidence: SOURCES[bytes[22] % SOURCES.length],
      ...(standing === 0 ? { peer_id: 'synthetic-peer' } : {}),
      ...(standing === 1 ? { invalid_at: new Date(born + 3_600_000).toISOString() } : {}),
      ...(replaced
        ? {
            superseded_by: idOf(i + TYPES.length),
            ...(ended
              ? { invalid_at: new Date(born + TYPES.length * 21_600_000).toISOString() }
              : {}),
          }
        : {}),
    });
    put('brain_page_nodes', {
      id: nameOf(i),
      node_type: type,
      label: head,
      created_at: at,
      last_activity_at: at,
    });
    if (i > 0) {
      put('brain_page_edges', {
        from_id: nameOf(i),
        to_id: nameOf(i - 1),
        edge_type: 'supports',
        created_at: at,
      });
    }
  }
  db.exec('COMMIT');
  db.close();
  return Array.from({ length: count }, (_, i) => nameOf(i));
}

const wordsOf = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Look for the causes of every difference that a comparison reports. */
async function explain(scope, storePath, file, found) {
  const { openCleoDbSnapshot } = await load('store/open-cleo-db');
  const { exportMemoryTables } = await load('memory/pilot/export');
  const { graphName, planAkbEntries } = await load('memory/pilot/akb-plan');
  const { memoryReader } = await load('memory/pilot/akb-proof');
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { searchBrainSnapshot } = await load('memory/brain-search');
  const { findGlobalBrain } = await load('memory/global-brain');
  const { memoryEligibilityClause } = await load('memory/eligibility');
  const { recencyWeight, sourceWeight } = await load('memory/recall-ranking');
  const { QUALITY_SCORE_THRESHOLD } = await load('memory/quality-scoring');
  const project = scope.scope === 'project';
  const snapshot = openCleoDbSnapshot(storePath);
  const reader = await loadAkbEngine('akb').openStore(file);
  try {
    const { db } = snapshot;
    const rows = [];
    exportMemoryTables(storePath, scope.scope, (row) => rows.push(row), db);
    const plan = planAkbEntries(rows, scope);
    const moment = new Date().toISOString();
    const entries = new Map();
    const names = new Map();
    for (const entry of plan.entries) {
      const name = graphName(entry.row);
      if (name === undefined || entry.row.table === 'brain_page_nodes') continue;
      entries.set(name, entry);
      names.set(entry.key, name);
    }
    const sources = new Map();
    for (const type of TYPES) {
      const { name: table, columns } = TABLES[type];
      const all = db.prepare(`SELECT * FROM main.brain_${table}`).all();
      const current = new Set(
        db
          .prepare(
            `SELECT id FROM main.brain_${table} AS source
              WHERE true${memoryEligibilityClause(table, 'source')}`,
          )
          .all()
          .map(({ id }) => id),
      );
      for (const row of all) {
        // CLEO's global search does not look into ids.
        const texts = columns.slice(project ? 0 : 1).map((column) => String(row[column] ?? ''));
        sources.set(`${type}:${row.id}`, { type, row, texts, current: current.has(row.id) });
      }
    }

    const compared = project ? TYPES : ['decision', 'observation'];
    const searchCleo = async (query, limit) => {
      const hits = project
        ? searchBrainSnapshot(db, query, limit)
        : await findGlobalBrain(query, { limit }, db);
      return hits.map((hit) => ({ ...hit, name: `${hit.type}:${hit.id}` }));
    };
    const searchAkb = async (query) =>
      (await reader.search(memoryReader(scope, 'personal'), query, { limit: ALL })).flatMap(
        ({ key, score }) => {
          const name = names.get(key);
          return name && compared.includes(name.split(':', 1)[0]) ? [{ name, score }] : [];
        },
      );

    /** Why AKB does not list a memory at all. */
    const absentInAkb = (name, terms) => {
      const entry = entries.get(name);
      if (!entry) return ['the plan holds it back'];
      const causes = [];
      if (entry.audience === 'restricted') causes.push('the plan closes it to ordinary readers');
      if (entry.to !== null && entry.to <= moment) {
        causes.push('the plan has it as replaced or ended, and CLEO still finds it');
      }
      const said = wordsOf(String(entry.data.text));
      if (!terms.some((term) => said.includes(term))) {
        const other = wordsOf(sources.get(name).texts.join(' '));
        if (terms.some((term) => said.some((word) => word.startsWith(term)))) {
          causes.push('the asked word only begins a longer one, which counts for CLEO alone');
        } else if (terms.some((term) => said.some((word) => word.includes(term)))) {
          causes.push(
            'the asked word only stands inside a longer one, which counts for CLEO alone',
          );
        } else if (terms.some((term) => other.some((word) => word.startsWith(term)))) {
          causes.push('the asked word stands in a column that the entry does not repeat');
        }
      }
      return causes;
    };

    /** Why CLEO does not list a memory at all. */
    const absentInCleo = async (name, terms) => {
      const { row, texts, current } = sources.get(name);
      const causes = [];
      if (!current) causes.push('CLEO counts it as ended, and the plan does not');
      if (project && row.quality_score !== null && row.quality_score < QUALITY_SCORE_THRESHOLD) {
        causes.push('its quality is under the floor of CLEO');
      }
      const text = texts.join('\n').toLowerCase();
      const has = (term) =>
        project ? wordsOf(text).some((word) => word.startsWith(term)) : text.includes(term);
      for (const term of terms.filter((one) => !has(one))) {
        // Asked for this word alone, AKB shows whether it takes another word for it.
        const alone = await searchAkb(term);
        causes.push(
          alone.some((hit) => hit.name === name)
            ? 'AKB takes another form or spelling for an asked word, and CLEO does not'
            : 'an asked word is not in it, and CLEO wants every word',
        );
      }
      return [...new Set(causes)];
    };

    const tallies = { misses: {}, extras: {}, order: {} };
    const count = (kind, causes, example) => {
      for (const cause of causes.length > 0 ? causes : [UNKNOWN]) {
        tallies[kind][cause] ??= { count: 0, example };
        tallies[kind][cause].count++;
      }
    };
    const questions = [];
    for (const [nth, query] of QUESTIONS.entries()) {
      const { overlap, misses, extras, staysInSqlite } = found.find[nth];
      const terms = [...new Set(wordsOf(query))];
      const phrase = terms.join(' ');
      const first = (await searchCleo(query, FIRST)).map(({ name }) => name);
      const cleo = new Map((await searchCleo(query, ALL)).map((hit) => [hit.name, hit]));
      const now = Date.now();
      const akb = new Map((await searchAkb(query)).map((hit) => [hit.name, hit]));
      // What is explained here must be what the comparison reports.
      assert.deepEqual(
        [...first].sort(),
        [...overlap, ...misses]
          .map(({ name }) => name)
          .concat(staysInSqlite)
          .sort(),
      );
      assert.deepEqual(
        [...akb.keys()].slice(0, FIRST).sort(),
        [...overlap.map(({ name }) => name), ...extras].sort(),
      );

      /** The parts of a project hit's score. Its place in its own table is worked out from the total. */
      const partsOf = (name) => {
        const { date, score } = cleo.get(name);
        const recency = recencyWeight(date, now);
        const source = sourceWeight(sources.get(name).row);
        const place = (recency * source) / score - 1;
        return {
          recency,
          source,
          place: Math.round(place),
          sure: Math.abs(place % 1) < 0.01 || Math.abs(place % 1) > 0.99,
        };
      };
      const inTitle = (name) => String(cleo.get(name).title).toLowerCase().includes(phrase);
      /** Why CLEO puts one hit ahead of another when AKB has them the other way round. */
      const whyAhead = (ahead, behind) => {
        const causes = [];
        if (akb.get(ahead).score === akb.get(behind).score) causes.push('AKB scores both alike');
        const phraseFirst = inTitle(ahead) && !inTitle(behind);
        if (!project) {
          const allInTitle = (name) =>
            terms.every((term) => String(cleo.get(name).title).toLowerCase().includes(term));
          if (phraseFirst) causes.push('CLEO puts the phrase in a title first');
          else if (inTitle(ahead) !== inTitle(behind)) return causes;
          else if (allInTitle(ahead) && !allInTitle(behind)) {
            causes.push('CLEO puts all words in a title first');
          } else if (allInTitle(ahead) !== allInTitle(behind)) return causes;
          else if (cleo.get(ahead).date > cleo.get(behind).date) {
            causes.push('CLEO sorts by date here and has no text score');
          }
          return causes;
        }
        const [one, other] = [partsOf(ahead), partsOf(behind)];
        if (!one.sure || !other.sure) return causes;
        const sameTable = sources.get(ahead).type === sources.get(behind).type;
        if (one.place < other.place) {
          if (!sameTable) causes.push('CLEO compares places within each table, not text scores');
          else if (sources.get(ahead).type === 'observation' && phraseFirst) {
            causes.push('CLEO puts the phrase in a title first');
          } else causes.push('the text scores of FTS5 and AKB order them differently');
          return causes;
        }
        if (one.recency > other.recency) causes.push('CLEO weighs newer memories more');
        if (one.source > other.source) causes.push('CLEO weighs who a memory comes from');
        return causes;
      };

      const alone = first.filter(
        (name) => !akb.has(name) || !overlap.some((one) => one.name === name),
      );
      const lastExtra = extras.at(-1);
      for (const { name } of misses) {
        if (!akb.has(name)) count('misses', absentInAkb(name, terms), `"${query}" ${name}`);
        else {
          // AKB has it after its first ten, so one that CLEO lacks there stands in its place.
          const why = !lastExtra
            ? []
            : cleo.has(lastExtra)
              ? whyAhead(name, lastExtra)
              : (await absentInCleo(lastExtra, terms)).map(
                  (cause) => `one that CLEO leaves out has its place: ${cause}`,
                );
          count(
            'misses',
            why.map((cause) => `after the first ten of AKB: ${cause}`),
            `"${query}" ${name}`,
          );
        }
      }
      const lastAlone = alone.at(-1);
      for (const name of extras) {
        if (!cleo.has(name)) {
          count('extras', await absentInCleo(name, terms), `"${query}" ${name}`);
          continue;
        }
        let why = [];
        const wouldEnter = cleo.get(name).score > cleo.get(first.at(-1))?.score;
        if (project && wouldEnter && partsOf(name).sure && partsOf(name).place >= FIRST) {
          why = ['CLEO takes only the first ten of each table'];
        } else if (lastAlone && akb.has(lastAlone)) why = whyAhead(lastAlone, name);
        else if (lastAlone) {
          why = absentInAkb(lastAlone, terms).map(
            (cause) => `one that AKB leaves out has its place: ${cause}`,
          );
        }
        count(
          'extras',
          why.map((cause) => `after the first ten of CLEO: ${cause}`),
          `"${query}" ${name}`,
        );
      }
      let turned = 0;
      const both = [...overlap].sort((a, b) => a.sqlite - b.sqlite);
      for (const [at, ahead] of both.entries()) {
        for (const behind of both.slice(at + 1)) {
          if (ahead.akb < behind.akb) continue;
          turned++;
          count(
            'order',
            whyAhead(ahead.name, behind.name),
            `"${query}" ${ahead.name} before ${behind.name}`,
          );
        }
      }
      questions.push({
        query,
        cleo: first.length,
        akb: overlap.length + extras.length,
        both: both.map(({ sqlite, akb: place }) => `${sqlite}/${place}`),
        turned,
        pairs: (both.length * (both.length - 1)) / 2,
        misses: misses.length,
        closed: misses.filter(({ closed }) => closed).length,
        extras: extras.length,
        stays: staysInSqlite.length,
      });
    }
    return { questions, tallies };
  } finally {
    await reader.close();
    snapshot.close();
  }
}

const UNENDED = 'replaced without an end date: CLEO shows it as current, the plan as replaced';

/** Everything that keeps a comparison from being ok, each with how many and the first few. */
function reasonsOf({ ok, proof, unproven, disclosed, unended, find, index, ...answers }) {
  const found = [
    ...['missing', 'changed', 'extra'].map((fault) => [`proof: ${fault}`, proof[fault]]),
    ['not proven', unproven],
    ['in the file and not in the plan', disclosed],
    [UNENDED, unended],
    ['search: closed to the reader', find.flatMap((one) => one.disclosed)],
    ['search: does not apply now', find.flatMap((one) => one.outdated)],
    ['search: another answer with the saved index, by question', index.differing],
  ];
  for (const question of ['fetch', 'fetchThroughPlan', 'neighbours', 'trace']) {
    for (const [kind, tally] of Object.entries(answers[question])) {
      for (const fault of ['missing', 'extra', 'changed', 'misplaced']) {
        found.push([`${question}, ${kind} rows: ${fault}`, tally[fault]]);
      }
    }
  }
  const reasons = found
    .filter(([, rows]) => rows.length > 0)
    .map(([what, rows]) => {
      const some = rows
        .slice(0, 5)
        .map((row) => (typeof row === 'object' ? JSON.stringify(row) : row));
      return `${what}: ${rows.length} (${some.join(', ')}${rows.length > 5 ? ', ...' : ''})`;
    });
  assert.equal(
    reasons.length === 0,
    ok,
    `the reasons do not fit the verdict: ${reasons.join('; ')}`,
  );
  return reasons;
}

/** The ways in which a saved index serves a search. Every search counts in one of them. */
const COUNTERS = ['used', 'bypassed', 'rejected', 'missing'];

/**
 * How the saved index served the searches.
 *
 * @param {Record<string, unknown>} index - What the comparison counted. Other fields count for nothing.
 * @param {number} searches - How many searches it reports.
 * @returns {string} All four counters, also those that are zero.
 */
export function countersOf(index, searches) {
  assert.equal(searches, QUESTIONS.length, 'not every question was searched for');
  let sum = 0;
  for (const name of COUNTERS) {
    const value = index[name];
    assert(Number.isSafeInteger(value) && value >= 0, `the index counter ${name} is ${value}`);
    sum += value;
  }
  assert.equal(sum, searches, 'the index counters do not add up to the searches');
  return COUNTERS.map((name) => `${name} ${index[name]}`).join(', ');
}

/** One scope, from an empty store to its explained comparison. */
async function compareScope(name, storePath, count) {
  const scope = SCOPES[name];
  mkdirSync(dirname(storePath));
  await makeEmpty(scope, storePath);
  const half = `${storePath}.half`;
  for (const part of ['', '-wal']) {
    if (existsSync(storePath + part)) copyFileSync(storePath + part, half + part);
  }
  const { exportMemoryToAkb } = await load('memory/pilot/akb-export');
  const { compareMemoryAkb } = await load('memory/pilot/akb-compare');
  const compareFilled = async (path, ended) => {
    const names = fill(path, count, ended);
    const file = join(process.env.CLEO_HOME, 'akb-pilot', `${name}${ended ? '' : '-half'}.akb`);
    await exportMemoryToAkb({ backend: 'akb', storePath: path, scope, file, device: randomUUID() });
    const questions = {
      fetch: [...names.map((one) => one.slice(one.indexOf(':') + 1)), 'D-none', 'O-none'],
      neighbours: names.slice(0, 50),
      trace: names.slice(0, 10),
      find: QUESTIONS,
    };
    return [
      file,
      await compareMemoryAkb({ backend: 'akb', storePath: path, scope, file, questions }),
    ];
  };
  // A case of its own, as it is never ok: the same memories, the replaced ones without an end.
  const [, halved] = await compareFilled(half, false);
  const [file, found] = await compareFilled(storePath, true);
  const saved = existsSync(`${file}.index.json`);
  const { ok, index, timing, find } = found;
  return {
    ok,
    reasons: reasonsOf(found),
    halved: reasonsOf(halved),
    index: { ...index, saved, counters: countersOf(index, find.length) },
    timing,
    disclosed: find.reduce((sum, one) => sum + one.disclosed.length, 0),
    outdated: find.reduce((sum, one) => sum + one.outdated.length, 0),
    ...(await explain(scope, storePath, file, found)),
  };
}

function print(name, found) {
  const { index, timing } = found;
  const state = found.ok ? 'ok' : 'NOT OK';
  console.log(`
### ${name} store

Comparison: ${state}.${found.reasons.map((one) => `\n- ${one}`).join('')}

Hits that a reader may not see: ${found.disclosed}. Hits that do not apply now: ${found.outdated}.

The same memories, the replaced ones without an end date. Never ok, and that must be the only reason:
${found.halved.map((one) => `- ${one}`).join('\n')}

| question | CLEO | AKB | both | places CLEO/AKB | pairs turned round | misses (closed on purpose) | extras | held back |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |`);
  for (const one of found.questions) {
    console.log(
      `| ${one.query} | ${one.cleo} | ${one.akb} | ${one.both.length} | ${one.both.join(' ')} | ${one.turned} of ${one.pairs} | ${one.misses} (${one.closed}) | ${one.extras} | ${one.stays} |`,
    );
  }
  console.log(
    '\n| difference | cause found in the data | count | example |\n| --- | --- | ---: | --- |',
  );
  for (const [kind, causes] of Object.entries(found.tallies)) {
    const most = Object.entries(causes).sort(([, a], [, b]) => b.count - a.count);
    for (const [cause, { count, example }] of most) {
      console.log(`| ${kind} | ${cause} | ${count} | ${example} |`);
    }
  }
  const ms = (value) => `${value.toFixed(1)} ms`;
  console.log(`
Saved index: ${index.saved ? 'there' : 'MISSING'}. Searches by how it served: ${index.counters}. Other answers than without it: ${index.differing.length}, same answers with other scores: ${index.rescored.length}.

Times, one run each, all questions together, no measure of quality: find CLEO ${ms(timing.find.sqlite)}, AKB ${ms(timing.find.akb)}, AKB with the index ${ms(timing.find.indexed)}; fetch CLEO ${ms(timing.fetch.sqlite)}, AKB ${ms(timing.fetch.akb)}; graph CLEO ${ms(timing.graph.sqlite)}, AKB ${ms(timing.graph.akb)}.`);
}

function main(count) {
  assert(Number.isInteger(count) && count >= 100, 'give a whole number of memories, at least 100');
  const started = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-akb-compare-')));
  try {
    const env = sandboxEnvironment(root);
    const stores = join(root, 'stores');
    mkdirSync(stores);
    // An unreleased build may migrate these stores too (T16107).
    // It covers what lies in a named folder itself, and nothing deeper.
    for (const name of Object.keys(SCOPES)) {
      env.CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS += `${delimiter}${join(stores, name)}`;
    }
    console.log(`## AKB memory search against CLEO

Node ${process.version} on ${process.platform}-${process.arch}. ${count} synthetic memories in each store, the first ${FIRST} answers of each side. A difference with several causes counts for each.`);
    for (const name of Object.keys(SCOPES)) {
      // A fresh process for each scope, whose homes all lie in the temporary folder.
      const child = spawnSync(
        process.execPath,
        [
          fileURLToPath(import.meta.url),
          'scope',
          name,
          join(stores, name, 'cleo.db'),
          String(count),
        ],
        {
          encoding: 'utf8',
          cwd: env.CLEO_PROJECT_ROOT,
          env: { ...env, AKB_COMPARE_ROOT: root },
          stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
          timeout: Math.max(1, Math.floor(MOST_MS - (performance.now() - started))),
        },
      );
      assert.notEqual(child.error?.code, 'ETIMEDOUT', `out of time at the ${name} store`);
      assert.equal(child.status, 0, child.stderr);
      const found = JSON.parse(child.output[3]);
      print(name, found);
      const asExpected = found.halved.length === 1 && found.halved[0].startsWith(UNENDED);
      if (!found.ok || !asExpected) process.exitCode = 1;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const [first, ...rest] = process.argv.slice(2);
  if (first === 'scope') {
    const [name, storePath, count] = rest;
    writeSync(3, JSON.stringify(await compareScope(name, storePath, Number(count))));
  } else {
    main(first === undefined ? MEMORIES : Number(first));
  }
}
