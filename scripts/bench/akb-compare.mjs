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
 * Which side answers better is measured apart (T16466). The generator knows which words it
 * put into a memory, and each question names the subjects it means, so what is relevant is
 * fixed before either side is asked. A relevant memory is current and holds every subject
 * asked for, in any form. One that holds only some of them is counted as partly relevant.
 * Where a learning comes from is no subject of it, though CLEO also searches that column.
 * A question for which AKB has fewer relevant memories in its first ten than CLEO is named
 * as a regression. AKB also lists nodes of the graph, and in the global store patterns and
 * learnings, which CLEO's search does not show. So its first ten are judged twice. As it answers,
 * each hit keeps its place, and a node counts as the memory it repeats: once for the two, at the
 * place of the first. And after all of these are left out. Regressions go by the first view.
 * What one side withholds on purpose, by the quality floor of CLEO's project search or by the
 * export plan, is counted as found for neither side. It is named with its reason and counted
 * beside, also where it takes one of the other side's ten places. A memory that the plan lacks or
 * closes without a reason we know is a fault, and the report is not ok.
 *
 * The choice of questions leans to AKB: other forms of a word count as the same subject, and six
 * of the fourteen ask for other forms or misspellings, which this reader of CLEO does not take.
 *
 * Change neither the questions nor what they mean after seeing answers. A second list was held
 * back for one last check. It was asked on 2026-12-29 for AKB 0.16.0 (T16469), so its answers are
 * known and it can judge nothing any more. No path of this script asks it, and --held-back is refused.
 * That goes for a single word of an open question too, which the search for causes asks alone.
 *
 * CLEO is asked with the readers below `cleo memory find`, on one snapshot. They do not try a
 * misspelt question again with the nearest stored word, as the command does (T16467), and show no
 * partial matches. AKB is asked without the checks of the pilot's own reader (akb-read.ts).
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
  readFileSync,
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
/** How often each time is taken. */
const ROUNDS = 5;
const SIDES = ['CLEO', 'AKB', 'AKB with the index'];
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const ENGINE = join(REPO, 'packages/core/vendor/akb');
const UNKNOWN = 'not explained by the data';
/** Some are forms of one another, or the start of a longer one. */
export const WORDS =
  'queue queues cache caching index indexed retry retries batch batches token tokenizer parser writer reader ledger branch segment checkpoint buffer flush'.split(
    ' ',
  );
/** The subjects with more than one form. Every other word is a subject of its own, also "tokenizer". */
export const FORMS = {
  queue: ['queue', 'queues'],
  cache: ['cache', 'caching'],
  index: ['index', 'indexed'],
  retry: ['retry', 'retries'],
  batch: ['batch', 'batches'],
};
/**
 * One word, several, another form, a misspelling and the start of a word. After each question
 * stand the subjects it means, where a list says that any of them will do.
 */
export const ASKED = [
  ['queue', 'queue'],
  ['ledger', 'ledger'],
  ['checkpoint', 'checkpoint'],
  ['queue cache', 'queue', 'cache'],
  ['flush buffer', 'flush', 'buffer'],
  ['segment writer reader', 'segment', 'writer', 'reader'],
  ['queues', 'queue'],
  ['batches', 'batch'],
  ['caching index', 'cache', 'index'],
  ['retries token', 'retry', 'token'],
  ['ledgr', 'ledger'],
  ['checkpont flush', 'checkpoint', 'flush'],
  ['tok', ['token', 'tokenizer']],
  ['seg', 'segment'],
];
/** Of the same sorts, and used up (T16469). Kept as a record: never ask or print them again. */
const HELD_BACK = [
  ['cache', 'cache'],
  ['parser', 'parser'],
  ['branch', 'branch'],
  ['retry index', 'retry', 'index'],
  ['writer buffer', 'writer', 'buffer'],
  ['token ledger reader', 'token', 'ledger', 'reader'],
  ['indexed', 'index'],
  ['retries', 'retry'],
  ['caching batch', 'cache', 'batch'],
  ['tokens parser', 'token', 'parser'],
  ['bufer', 'buffer'],
  ['tokenzer queue', 'tokenizer', 'queue'],
  ['che', 'checkpoint'],
  ['bra', 'branch'],
];
export const QUESTIONS = ASKED.map(([query]) => query);
const wordsOf = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const USED_UP = new Set(HELD_BACK.map(([query]) => wordsOf(query).join(' ')));
/**
 * Whether a search may be asked: not when it is a used up question, whatever its case and signs.
 *
 * @param {string} query - What would be asked, a whole question or one word of it.
 * @returns {boolean} False for a used up one, which is never to be printed.
 */
export const mayAsk = (query) => !USED_UP.has(wordsOf(query).join(' '));
assert(QUESTIONS.every(mayAsk), 'a used up question is asked (T16469)');
/** The cause that stands where a check would need such a word alone. */
const NOT_ASKED =
  'not looked into: a word that would be asked alone is a used up question (T16469)';
/** The change that hides a replaced observation without an end date (T14732, #3860). */
const END_DATE_FIX = '47f433e41596f699e6e7662692191c5f3ab1032b';
/**
 * Questions of the known set on which the sides differed most, named in every report beside what
 * 2cb8318af9 gave with AKB 0.14.0: how many of ten answers CLEO had, AKB had, and both shared.
 * "tok" and "seg" are beginnings of words, which AKB completes since 0.16.0. So both sides should
 * answer them now. That is no condition: where AKB has fewer relevant ones, it is a regression.
 */
const PROBES = {
  queues: { project: [10, 10, 3], global: [10, 10, 0] },
  tok: { project: [10, 0, 0], global: [10, 0, 0] },
  seg: { project: [10, 0, 0], global: [10, 0, 0] },
  ledgr: { project: [0, 10, 0], global: [0, 10, 0] },
  'checkpont flush': { project: [0, 10, 0], global: [0, 10, 0] },
};
/** What transcript extraction leaves for a reason, by which the plan knows its rows. */
const UNSAID = 'See justification';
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
 * Fill a store with memories, a node and an edge for each. Gives back the graph id of each,
 * the words put into it, and whether it is current.
 */
function fill(path, count) {
  const made = [];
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
    const unsaid = type === 'decision' && bytes[23] % 5 === 0;
    made.push({
      name: nameOf(i),
      words: unsaid ? said.slice(0, 3) : said,
      current: standing !== 1 && !replaced,
      quality: QUALITIES[bytes[20] % QUALITIES.length],
      extracted: unsaid,
      source: type === 'learning' ? [WORDS[bytes[24] % WORDS.length]] : [],
    });
    const texts = {
      decision: {
        type: 'technical',
        decision: head,
        rationale: unsaid ? UNSAID : body,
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
            invalid_at: new Date(born + TYPES.length * 21_600_000).toISOString(),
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
  return made;
}

/**
 * Which memories are relevant to a question, from what the generator put into them.
 *
 * @param {{name: string, words: string[], current: boolean}[]} memories - Those that both sides can list.
 * @param {(string | string[])[]} subjects - What the question means. A list says that any of them will do.
 * @returns {{full: Set<string>, part: Set<string>}} By graph id: with every subject, and with only some.
 */
export function relevantTo(memories, subjects) {
  const relevant = { full: new Set(), part: new Set() };
  for (const { name, words, current } of memories) {
    const held = subjects.filter((subject) =>
      [subject].flat().some((one) => (FORMS[one] ?? [one]).some((form) => words.includes(form))),
    );
    if (!current || held.length === 0) continue;
    relevant[held.length === subjects.length ? 'full' : 'part'].add(name);
  }
  return relevant;
}

/**
 * What a side withholds on purpose, and what the plan lacks or closes for no reason we know.
 *
 * @param {{name: string, current: boolean, quality: number | null, extracted: boolean}[]} memories - The whole store.
 * @param {{floor: number | null, held: Map<string, string>, audiences: Map<string, string>}} rules - The
 *   quality under which CLEO's search drops a memory, if it does; and from the plan, the reason of
 *   each memory that it holds back, and the audience of each that it carries.
 * @returns {{withheld: Map<string, string>, faults: string[]}} The first with the reasons, by graph id.
 */
export function withheldBy(memories, { floor, held, audiences }) {
  const withheld = new Map();
  const faults = [];
  for (const { name, current, quality, extracted } of memories) {
    const reasons = [];
    if (floor !== null && quality !== null && quality < floor) {
      reasons.push(`CLEO drops it: its quality is under ${floor}`);
    }
    if (held.has(name)) reasons.push(`AKB lacks it: ${held.get(name)}`);
    else if (!audiences.has(name)) faults.push(`${name} is not in the plan, which gives no reason`);
    else if (current && audiences.get(name) === 'restricted') {
      // The plan reports that it closes a memory, not why. For a current one here this is its only rule.
      if (extracted) reasons.push('AKB closes it: a decision that reads as extracted');
      else faults.push(`${name} is closed by the plan for no reason we know`);
    }
    if (reasons.length > 0) withheld.set(name, reasons.join(', and '));
  }
  return { withheld, faults };
}

/** Whether an answer is a memory that CLEO's search of the store shows, and not a kind in brackets. */
const isMemory = ({ name }) => !name.startsWith('(');

/** What stands at the place of an answer that repeats an earlier one. */
const REPEAT = '(repeat)';

/**
 * The names of answers in their order, where a node and the memory it repeats count once.
 *
 * @param {{name: string}[]} answers - Both have the graph id of the memory for a name.
 * @returns {string[]} As many names. The later one of the two only keeps its place.
 */
export function onceEach(answers) {
  const seen = new Set();
  return answers.map((answer) => {
    if (!isMemory(answer)) return answer.name;
    if (seen.has(answer.name)) return REPEAT;
    seen.add(answer.name);
    return answer.name;
  });
}

/**
 * How relevant the first ten answers of one side are.
 *
 * @param {string[]} answers - Graph ids in their order.
 * @param {{full: Set<string>, part: Set<string>}} relevant - As relevantTo gives it.
 * @param {Map<string, string>} withheld - What a side withholds on purpose, relevant or not, with the reason.
 * @returns {{relevant: number, own: number, first: number | null, part: number, without: number, lost: string[], repeats: number, other: number}}
 *   How many are relevant, the place of the first of these, how many are partly relevant and how
 *   many not at all, each of those that both sides would show. "lost" names the others, which take
 *   a place. "own" is how many are relevant with them. "repeats" are answers that
 *   repeat an earlier one, and "other" those of what CLEO's search does not show.
 */
export function scoreOf(answers, { full, part }, withheld) {
  const all = answers.slice(0, FIRST);
  const lost = all.filter((name) => withheld.has(name));
  // They keep their places, so that the first relevant one stands where a reader finds it.
  const ten = all.map((name) => (withheld.has(name) ? null : name));
  const relevant = ten.filter((name) => full.has(name)).length;
  const partly = ten.filter((name) => part.has(name)).length;
  const repeats = all.filter((name) => name === REPEAT).length;
  const other = all.filter((name) => !isMemory({ name })).length - repeats;
  const at = ten.findIndex((name) => full.has(name));
  return {
    relevant,
    own: all.filter((name) => full.has(name)).length,
    first: at < 0 ? null : at + 1,
    part: partly,
    without: ten.length - relevant - partly - lost.length - repeats - other,
    lost,
    repeats,
    other,
  };
}

/**
 * What stands out in the scores of a store: where one side finds fewer relevant memories than
 * the other, by question, and where a side finds nothing.
 *
 * @param {{query: string, sides: {names: string[], score: {relevant: number, own: number, lost: string[], other?: number}}[], only: string[][], withheld: string[][]}[]} rows -
 *   One for each question, with CLEO first and AKB second. "only" has the relevant ones that the
 *   other side lacks, without any that are withheld. "withheld" has the relevant ones that a side
 *   withholds, each with the reason.
 * @returns {{regressions: string[], gains: string[], onPurpose: string[][], silent: string[][]}}
 *   The first two with counts and ids. "onPurpose" has, for CLEO and for AKB, the questions on
 *   which that side has fewer only because of what is withheld: by "own" and not by "relevant".
 */
export function summaryOf(rows) {
  const summary = { regressions: [], gains: [], onPurpose: [[], []], silent: [[], []] };
  for (const { query, sides, only, withheld } of rows) {
    const [cleo, akb] = sides.map(({ score }) => score.relevant);
    const said = `"${query}" CLEO ${cleo}, AKB ${akb}`;
    const lost = sides.map(({ score }) => score.lost.length);
    const enough = Math.abs(cleo - akb) <= lost[akb < cleo ? 1 : 0];
    const places = lost.some((one) => one > 0)
      ? `; places lost to withheld ones: CLEO ${lost[0]}, AKB ${lost[1]}${enough ? ', which can explain it' : ''}`
      : '';
    const never = sides[1].score.other;
    const taken = never > 0 ? `; ${never} of AKB's places hold what CLEO's search never shows` : '';
    if (akb < cleo) {
      summary.regressions.push(`${said} (only CLEO: ${only[0].join(' ')}${places}${taken})`);
    } else if (akb > cleo) {
      summary.gains.push(`${said} (only AKB: ${only[1].join(' ')}${places})`);
    }
    for (const [side, { names, score }] of sides.entries()) {
      const other = sides[1 - side];
      if (score.own < other.score.own && score.relevant >= other.score.relevant) {
        const why = withheld
          .filter(([name]) => other.names.includes(name) && !names.includes(name))
          .map(([name, reason]) => `${name}, ${reason}`);
        const own = sides.map((one) => one.score.own);
        summary.onPurpose[side].push(
          `"${query}" CLEO ${own[0]}, AKB ${own[1]} (${why.join('; ')})`,
        );
      }
      if (names.length === 0) summary.silent[side].push(`"${query}"`);
    }
  }
  return summary;
}

/** Whether a word only begins a longer one among these. */
const begins = (term, words) =>
  !words.includes(term) && words.some((word) => word.startsWith(term));

/**
 * Whether an asked word that only begins a longer one in a memory counts for nothing in AKB.
 *
 * AKB 0.16 tries beginnings when a question finds nothing else, and every AKB takes some longer
 * forms, such as a plural. So its own answers decide, and not its version.
 *
 * @param {string[]} terms - The asked words.
 * @param {string[]} said - The words of the memory, which holds no asked word whole.
 * @param {(term: string) => Promise<string[][]>} found - The words of each memory that AKB lists for one word alone.
 * @returns {Promise<boolean>} True if AKB lists no memory for such a word because of a longer one.
 */
export async function beginsInVain(terms, said, found) {
  for (const term of terms.filter((one) => begins(one, said))) {
    if (!(await found(term)).some((words) => begins(term, words))) return true;
  }
  return false;
}

/** Look for the causes of every difference that a comparison reports. */
async function explain(scope, storePath, file, found, asked, made) {
  const { openCleoDbSnapshot } = await load('store/open-cleo-db');
  const { exportMemoryTables } = await load('memory/pilot/export');
  const { graphName, planAkbEntries } = await load('memory/pilot/akb-plan');
  const { memoryReader } = await load('memory/pilot/akb-proof');
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { searchBrainSnapshot } = await load('memory/brain-search');
  const { findGlobalBrain } = await load('memory/global-brain');
  const { memoryEligibilityClause } = await load('memory/eligibility');
  const { recencyWeight, sourceWeight, UNSCORED_QUALITY } = await load('memory/recall-ranking');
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
    const nodes = new Map();
    for (const entry of plan.entries) {
      const name = graphName(entry.row);
      if (name === undefined) continue;
      if (entry.row.table === 'brain_page_nodes') {
        nodes.set(entry.key, name);
        continue;
      }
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
    /** What AKB answers. A name in brackets is that of a kind which CLEO's search does not show. */
    const answersOfAkb = async (query) => {
      assert(mayAsk(query), 'a used up question is asked (T16469)');
      const hits = await reader.search(memoryReader(scope, 'personal'), query, { limit: ALL });
      return hits.map(({ key, kind, score }) => {
        const node = nodes.has(key);
        // A node has the graph id of the memory that it repeats.
        const name = names.get(key) ?? nodes.get(key);
        const shown = name && sources.has(name) && compared.includes(name.split(':', 1)[0]);
        return { name: shown ? name : `(${kind})`, node, score };
      });
    };
    const isShown = (answer) => isMemory(answer) && !answer.node;
    const searchAkb = async (query) => (await answersOfAkb(query)).filter(isShown);

    const textOf = (name) => wordsOf(String(entries.get(name).data.text));
    /** Why AKB does not list a memory at all. */
    const absentInAkb = async (name, terms) => {
      const entry = entries.get(name);
      if (!entry) return ['the plan holds it back'];
      const causes = [];
      if (entry.audience === 'restricted') causes.push('the plan closes it to ordinary readers');
      if (entry.to !== null && entry.to <= moment) {
        causes.push('the plan has it as replaced or ended, and CLEO still finds it');
      }
      const said = textOf(name);
      if (!terms.some((term) => said.includes(term))) {
        const other = wordsOf(sources.get(name).texts.join(' '));
        if (terms.some((term) => said.some((word) => word.startsWith(term)))) {
          const found = async (term) => (await searchAkb(term)).map((hit) => textOf(hit.name));
          if (await beginsInVain(terms.filter(mayAsk), said, found)) {
            causes.push('the asked word only begins a longer one, which counts for CLEO alone');
          } else if (terms.some((term) => !mayAsk(term) && begins(term, said))) {
            causes.push(NOT_ASKED);
          }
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
        if (!mayAsk(term)) {
          causes.push(NOT_ASKED);
          continue;
        }
        // Asked for this word alone, AKB shows whether it takes another word for it.
        const alone = await searchAkb(term);
        causes.push(
          alone.some((hit) => hit.name === name)
            ? 'AKB takes another form or spelling for an asked word, and this reader of CLEO does not'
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
        const quality = (name) => sources.get(name).row.quality_score ?? UNSCORED_QUALITY;
        if (one.place === other.place && quality(ahead) > quality(behind)) {
          causes.push('CLEO puts the better quality first where words match equally');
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
        if (!akb.has(name)) count('misses', await absentInAkb(name, terms), `"${query}" ${name}`);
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
          why = (await absentInAkb(lastAlone, terms)).map(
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
    // From the rules of both sides alone, before any answer. A node has the graph id of its memory.
    const { withheld, faults } = withheldBy(made, {
      floor: project ? QUALITY_SCORE_THRESHOLD : null,
      held: new Map(
        plan.held
          .filter(({ table }) => table !== 'brain_page_nodes')
          .map(({ row, reason }) => [graphName(row), reason]),
      ),
      audiences: new Map([...entries].map(([name, { audience }]) => [name, audience])),
    });
    const relevance = [];
    for (const { query, full, part, sourced } of asked) {
      const relevant = { full: new Set(full), part: new Set(part) };
      const answers = await answersOfAkb(query);
      const [cleo, own, shown] = [
        await searchCleo(query, FIRST),
        answers,
        answers.filter(isShown),
      ].map((hits) => onceEach(hits.slice(0, FIRST)));
      const alone = (names, others) =>
        names.filter(
          (name) => relevant.full.has(name) && !withheld.has(name) && !others.includes(name),
        );
      const listed = [...new Set([...cleo, ...own, ...shown])];
      const sides = [cleo, own, shown].map((names) => ({
        names,
        score: scoreOf(names, relevant, withheld),
      }));
      relevance.push({
        query,
        all: full.length,
        withheld: full
          .filter((name) => withheld.has(name))
          .map((name) => [name, withheld.get(name)]),
        cleo: sides[0],
        own: { ...sides[1], only: [alone(cleo, own), alone(own, cleo)] },
        shown: { ...sides[2], only: [alone(cleo, shown), alone(shown, cleo)] },
        bySource: sourced.filter((name) => listed.includes(name)),
        lost: listed.filter((name) => withheld.has(name)).map((name) => [name, withheld.get(name)]),
      });
    }
    return { questions, tallies, relevance, faults };
  } finally {
    await reader.close();
    snapshot.close();
  }
}

/** Everything that keeps a comparison from being ok, each with how many and the first few. */
function reasonsOf({ ok, proof, unproven, disclosed, find, index, ...answers }) {
  const found = [
    ...['missing', 'changed', 'extra'].map((fault) => [`proof: ${fault}`, proof[fault]]),
    ['not proven', unproven],
    ['in the file and not in the plan', disclosed],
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
  const { exportMemoryToAkb } = await load('memory/pilot/akb-export');
  const { compareMemoryAkb } = await load('memory/pilot/akb-compare');
  const made = fill(storePath, count);
  const names = made.map((one) => one.name);
  // Before either side is asked. CLEO's global search reads two of the four tables.
  const listed =
    name === 'global' ? made.filter((one) => /^(decision|observation):/.test(one.name)) : made;
  const withSource = listed.map((one) => ({ ...one, words: [...one.words, ...one.source] }));
  const asked = ASKED.map(([query, ...subjects]) => {
    const { full, part } = relevantTo(listed, subjects);
    const sourced = [...relevantTo(withSource, subjects).full].filter((name) => !full.has(name));
    return { query, full: [...full], part: [...part], sourced };
  });
  const file = join(process.env.CLEO_HOME, 'akb-pilot', `${name}.akb`);
  await exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device: randomUUID() });
  const questions = {
    fetch: [...names.map((one) => one.slice(one.indexOf(':') + 1)), 'D-none', 'O-none'],
    neighbours: names.slice(0, 50),
    trace: names.slice(0, 10),
    find: QUESTIONS,
  };
  const compare = () => compareMemoryAkb({ backend: 'akb', storePath, scope, file, questions });
  const found = await compare();
  // The first comparison only warms up. Each opens both files anew and reads them before it asks.
  const rounds = [];
  for (let i = 0; i < ROUNDS; i++) {
    const { ok, timing } = await compare();
    assert.equal(ok, found.ok, 'the comparison said something else the second time');
    rounds.push(timing);
  }
  const saved = existsSync(`${file}.index.json`);
  let alone = { why: 'no saved index' };
  if (saved) {
    const { loadAkbEngine } = await load('memory/pilot/akb-engine');
    const { memoryReader } = await load('memory/pilot/akb-proof');
    const reader = memoryReader(scope, 'personal');
    // One object for every search, as a host would keep it.
    const opts = { index: JSON.parse(readFileSync(`${file}.index.json`, 'utf8')), limit: FIRST };
    alone = await timeIndexAlone(
      () => loadAkbEngine('akb').openStore(file),
      (store, query, onIndex) => store.search(reader, query, opts, onIndex),
    );
    if (!alone.why) {
      alone.file = [];
      for (let i = 0; i < ROUNDS; i++) {
        const start = performance.now();
        JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
        alone.file.push(performance.now() - start);
      }
    }
  }
  const { given, ...warm } = await timeWarm(scope, storePath, file, questions, names);
  const { ok, index, find } = found;
  const { faults, ...explained } = await explain(scope, storePath, file, found, asked, made);
  return {
    ok: ok && faults.length === 0,
    reasons: [...reasonsOf(found), ...faults],
    index: { ...index, saved, counters: countersOf(index, find.length) },
    rounds,
    warm,
    alone,
    asked: {
      ...given,
      graph: `${questions.neighbours.length} + ${questions.trace.length}`,
    },
    disclosed: find.reduce((sum, one) => sum + one.disclosed.length, 0),
    outdated: find.reduce((sum, one) => sum + one.outdated.length, 0),
    ...explained,
  };
}

/**
 * Time both sides for the same questions in this process, on files that stay open.
 *
 * @returns Milliseconds of each round by question and side, and in "given" how many memories both
 *   sides, one or neither give when asked for them by id.
 */
async function timeWarm(scope, storePath, file, { neighbours, trace }, names) {
  const { openCleoDbSnapshot } = await load('store/open-cleo-db');
  const { loadNodeSqliteDrizzle } = await load('store/drizzle-node-sqlite');
  const { BrainDataAccessor } = await load('store/memory-accessor');
  const { searchBrainSnapshot } = await load('memory/brain-search');
  const { findGlobalBrain, fetchGlobalBrain } = await load('memory/global-brain');
  const { fetchBrainEntries } = await load('memory/retrieval/fetch');
  const { traceBrainGraph } = await load('memory/graph-queries');
  const { exportMemoryTables } = await load('memory/pilot/export');
  const { graphName, planAkbEntries } = await load('memory/pilot/akb-plan');
  const { memoryReader } = await load('memory/pilot/akb-proof');
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const project = scope.scope === 'project';
  const root = dirname(storePath);
  const indexFile = `${file}.index.json`;
  const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : null;
  const snapshot = openCleoDbSnapshot(storePath);
  const reader = await loadAkbEngine('akb').openStore(file);
  try {
    const { db } = snapshot;
    const drizzle = loadNodeSqliteDrizzle()({ client: db });
    const accessor = new BrainDataAccessor(drizzle);
    const me = memoryReader(scope, 'personal');
    const rows = [];
    exportMemoryTables(storePath, scope.scope, (row) => rows.push(row), db);
    const keys = new Map(
      planAkbEntries(rows, scope)
        .entries.filter(({ row }) => row.table !== 'brain_page_nodes')
        .map(({ row, key }) => [graphName(row), key]),
    );
    const fetchCleo = async (name) => {
      const ids = [name.slice(name.indexOf(':') + 1)];
      if (!project) return (await fetchGlobalBrain(ids, db)).length > 0;
      return (await fetchBrainEntries(root, { ids }, drizzle)).results.length > 0;
    };
    // One that the export leaves out has no key, so there is nothing to ask for.
    const fetchAkb = async (name) => {
      const key = keys.get(name);
      return key !== undefined && (await reader.get(me, key))?.key === key;
    };
    const both = [];
    const other = [];
    const given = { both: 0, cleoAlone: 0, akbAlone: 0, neither: 0 };
    for (const name of names) {
      const [cleo, akb] = [await fetchCleo(name), await fetchAkb(name)];
      (cleo && akb ? both : other).push(name);
      given[cleo ? (akb ? 'both' : 'cleoAlone') : akb ? 'akbAlone' : 'neither']++;
    }
    const each = (list, ask) => async () => {
      for (const one of list) await ask(one);
    };
    const findAkb = (opts) => each(QUESTIONS, (query) => reader.search(me, query, opts));
    /** What is asked together; its sides take turns at going first. */
    const groups = [
      {
        findCleo: each(QUESTIONS, (query) =>
          project
            ? searchBrainSnapshot(db, query, FIRST)
            : findGlobalBrain(query, { limit: FIRST }, db),
        ),
        findAkb: findAkb({ limit: FIRST }),
        findIndexed: findAkb({ index, limit: FIRST }),
      },
      { bothCleo: each(both, fetchCleo), bothAkb: each(both, fetchAkb) },
      { otherCleo: each(other, fetchCleo), otherAkb: each(other, fetchAkb) },
      {
        graphCleo: async () => {
          for (const name of neighbours) await accessor.getNeighbors(name);
          for (const name of trace) await traceBrainGraph(root, name, 3, db);
        },
      },
    ];
    const times = {};
    // Round 0 warms up and is not counted.
    for (let round = 0; round <= ROUNDS; round++) {
      for (const group of groups) {
        const sides = Object.entries(group);
        for (let i = 0; i < sides.length; i++) {
          const [what, ask] = sides[(i + round) % sides.length];
          const start = performance.now();
          await ask();
          const time = performance.now() - start;
          times[what] ??= [];
          if (round > 0) times[what].push(time);
        }
      }
    }
    return { ...times, given };
  } finally {
    await reader.close();
    snapshot.close();
  }
}

/**
 * Time searches with the saved index on readers that never load the view, each open for one round.
 *
 * AKB reads the whole view when it does not use the index it is given, so one other answer than
 * "used" makes the times worthless, and there are none.
 *
 * @param {() => Promise<{search: Function, close: () => Promise<void>}>} open - Opens a new reader of the export.
 * @param {(reader: object, query: string, onIndex: (status: string) => void) => Promise<unknown>} ask -
 *   One search with the saved index.
 * @returns {Promise<{first: number[], rest: number[]} | {why: string}>} Milliseconds of each round for
 *   the first question and for all the others together, or why there are none.
 */
export async function timeIndexAlone(open, ask) {
  const times = { first: [], rest: [] };
  for (let i = 0; i < ROUNDS; i++) {
    const reader = await open();
    try {
      const marks = [performance.now()];
      for (const query of QUESTIONS) {
        let status = 'not reported';
        await ask(reader, query, (one) => {
          status = one;
        });
        marks.push(performance.now());
        if (status !== 'used') {
          const view = status === 'not reported' ? 'the view may be loaded' : 'the view was loaded';
          return { why: `no time: index ${status} for "${query}", so ${view}` };
        }
      }
      times.first.push(marks[1] - marks[0]);
      times.rest.push(marks.at(-1) - marks[1]);
    } finally {
      await reader.close();
    }
  }
  return times;
}

/** One side opens its file in a fresh process and answers its first question. */
async function openCold(name, storePath, file, side) {
  const scope = SCOPES[name];
  const [query] = QUESTIONS;
  const started = performance.now();
  let loaded;
  let opened;
  let hits;
  if (side === SIDES[0]) {
    const { openCleoDbSnapshot } = await load('store/open-cleo-db');
    const { searchBrainSnapshot, findGlobalBrain } = await load(
      name === 'project' ? 'memory/brain-search' : 'memory/global-brain',
    );
    loaded = performance.now();
    const { db } = openCleoDbSnapshot(storePath);
    opened = performance.now();
    hits =
      name === 'project'
        ? searchBrainSnapshot(db, query, FIRST)
        : await findGlobalBrain(query, { limit: FIRST }, db);
  } else {
    const { loadAkbEngine } = await load('memory/pilot/akb-engine');
    const { memoryReader } = await load('memory/pilot/akb-proof');
    const engine = loadAkbEngine('akb');
    loaded = performance.now();
    const reader = await engine.openStore(file);
    opened = performance.now();
    const index = side === SIDES[2] ? JSON.parse(readFileSync(`${file}.index.json`, 'utf8')) : null;
    hits = await reader.search(memoryReader(scope, 'personal'), query, { index, limit: FIRST });
  }
  const done = performance.now();
  assert(hits.length > 0, `${side} found nothing`);
  return {
    load: loaded - started,
    open: opened - loaded,
    first: done - opened,
    all: done - started,
  };
}

/** Whether the built packages hide a replaced observation that has no end date (T14732). */
async function hidesReplaced() {
  const { memoryEligibilityClause } = await load('memory/eligibility');
  return memoryEligibilityClause('observations').includes('superseded_by');
}

/** What was compared: both revisions, read from Git and from the engine file itself. */
function revisions(fixed) {
  const git = (...args) => {
    return spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  };
  const head = git('rev-parse', 'HEAD');
  const revision = head.status === 0 ? head.stdout.trim() : 'UNKNOWN';
  const changed = git('status', '--porcelain', '--untracked-files=no').stdout?.trim();
  // 1 says no. Anything else is no answer, such as for a commit that a shallow clone lacks.
  const { status } = git('merge-base', '--is-ancestor', END_DATE_FIX, 'HEAD');
  const contained = { 0: 'yes', 1: 'NO' }[status] ?? 'UNKNOWN';
  const pin = JSON.parse(readFileSync(join(ENGINE, 'manifest.json'), 'utf8'))['engine-file.mjs'];
  const digest = createHash('sha256').update(readFileSync(join(ENGINE, 'engine-file.mjs')));
  return `CLEO ${revision}${changed ? ', with uncommitted changes' : ''}. Contains #3860 (${END_DATE_FIX.slice(0, 10)}): ${contained}. The built packages hide a replaced observation without an end date: ${fixed ? 'yes' : 'NO'}.
AKB ${pin.version}, commit ${pin.commit}, SHA-256 of the engine file ${digest.digest('hex')}.`;
}

/** Withheld memories of all questions, one line for each reason, each id once. */
function byReason(lists) {
  const found = new Map();
  for (const [name, reason] of lists.flat()) {
    found.set(reason, (found.get(reason) ?? new Set()).add(name));
  }
  return [...found].map(([reason, names]) => `${reason}: ${names.size} (${[...names].join(' ')})`);
}

function printRelevance(name, rows) {
  const list = (what) => (what.length > 0 ? what.map((one) => `\n- ${one}`).join('') : ' none');
  const others =
    name === 'global' ? 'nodes of the graph, patterns and learnings' : 'nodes of the graph';
  /** What stands out when one of the two first tens of AKB is judged against that of CLEO. */
  const printView = (view, first, silence) => {
    const { regressions, gains, onPurpose, silent } = summaryOf(
      rows.map(({ cleo, [view]: akb, ...row }) => ({ ...row, sides: [cleo, akb], only: akb.only })),
    );
    console.log(`
${first}

Regressions, fewer relevant memories there than in the first ten of CLEO: ${regressions.length} of ${rows.length}.${list(regressions)}

The reverse, fewer in the first ten of CLEO: ${gains.length} of ${rows.length}.${list(gains)}

Fewer there only because of entries withheld on purpose, with those counted: ${onPurpose[1].length} of ${rows.length}.${list(onPurpose[1])}

The reverse, fewer in the first ten of CLEO only because of them: ${onPurpose[0].length} of ${rows.length}.${list(onPurpose[0])}

${silence}: ${silent[1].join(', ') || 'never'}.`);
    return silent[0];
  };
  console.log(`
#### Relevance, ${name} store

The choice of questions leans to AKB: other forms of a word count as the same subject, and six of the ${QUESTIONS.length} questions ask for other forms or misspellings, which this reader of CLEO does not take.

AKB also lists ${others}, which CLEO's search of this store does not show. A node repeats the beginning of its memory and counts as that memory.${name === 'global' ? ' Patterns and learnings, and their nodes, never count as relevant here, whatever they say.' : ''}`);
  const sum = (count) => rows.reduce((total, { own }) => total + count(own), 0);
  const repeats = sum(({ score }) => score.repeats);
  const places = sum(({ names }) => names.length);
  const silent = printView(
    'own',
    `**The first ten of AKB as it answers**, where every hit keeps its place. A node and its memory count as one relevant entry, at the place of the first of the two. ${repeats} of ${places} places went to such repeats. Regressions go by this one.`,
    'AKB found nothing at all',
  );
  printView(
    'shown',
    `**The first ten of AKB after ${others} are left out**, so that later answers move up.`,
    'AKB found nothing that is left',
  );
  console.log(`
CLEO found nothing at all: ${silent.join(', ') || 'never'}. That is its reader alone, which wants every word of a question. \`cleo memory find\` also shows partial matches, and when it finds nothing it asks once more with the nearest stored words (T16467). So it can find something for a question that stands here.

Withheld on purpose by one side, so counted as found for neither, and not by itself a regression. Relevant ones, by reason:${list(byReason(rows.map((one) => one.withheld)))}

Places in the first ten lost to withheld ones, relevant or not:${list(byReason(rows.map((one) => one.lost)))}

Learnings that have an asked subject only as their source, which CLEO searches and AKB's entry does not repeat. They count as partly relevant or as "none" for the side that shows them:${list(rows.filter((one) => one.bySource.length > 0).map((one) => `"${one.query}" ${one.bySource.join(' ')}`))}

"with" and "without withheld" count the relevant memories in the store. "relevant" is how many of the latter stand in the first ten, and "own" adds those that only this side would show. "first" is the place of the first of them. "partly" has some of the subjects asked for, "none" has none or is not current. "lost" is a place that a withheld one takes, "repeat" one where AKB shows a node or a memory after the other of the two, and "other" one of anything that CLEO's search of this store never shows.

| question | side | with withheld | without withheld | relevant | own | first | partly | none | lost | repeat | other |
| --- | --- |${' ---: |'.repeat(10)}`);
  for (const { query, all, withheld, cleo, own, shown } of rows) {
    for (const [side, { score }] of [
      ['CLEO', cleo],
      ['AKB as it answers', own],
      ['AKB, others left out', shown],
    ]) {
      const cells = [score.relevant, score.own, score.first ?? '-', score.part, score.without];
      const row = [
        query,
        side,
        all,
        all - withheld.length,
        ...cells,
        score.lost.length,
        score.repeats,
        score.other,
      ];
      console.log(`| ${row.join(' | ')} |`);
    }
  }
}

function printTimes({ rounds, warm, alone, asked }, cold) {
  const spread = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const [low, middle, high] = [0, (sorted.length - 1) / 2, sorted.length - 1].map((at) =>
      sorted[at].toFixed(1),
    );
    return `${middle} (${low} to ${high})`;
  };
  const compared = (what, side) => spread(rounds.map((round) => round[what][side]));
  const opened = (what) => SIDES.map((side) => spread(cold[side].map((one) => one[what])));
  const row = (what, cells) => console.log(`| ${[what, ...cells].join(' | ')} |`);
  const { both, cleoAlone, akbAlone, neither } = asked;
  console.log(`
Times in milliseconds, the median of ${ROUNDS} rounds with the least and the most, no measure of quality. Neither side is timed with all that a product call does: CLEO without its command, its log of retrieval and its second try, AKB without the checks that the pilot's own reader makes before and after each answer.

- Cold is a fresh process each time, without Node's start and with the file system's cache. "load" is the code each side needs and no other: the modules of CLEO's store and search, or those of the pilot's loader with the check and start of the AKB engine. "first find" asks for ${FIRST} answers, and with the index it includes reading and parsing its file.
- Warm is one process with both files open, after one pass over the same questions, and the sides take turns at going first. The rows "AKB asked for 200", "the index alone" and "graph" differ from that, as said below.
- "find" asks each side for ${FIRST} answers. The reader of AKB has its whole view in memory, also for the searches with the index.
- "AKB asked for 200" is what the pilot's comparison needs to have ten left after it leaves out what CLEO's search does not show. Each round opens the file anew before it is timed.
- "the index alone" has a new reader for each round, which is asked only with the index and never loads the view: AKB reported the index as used for every question, or the row gives the reason instead of a time. Opening the reader is not in it, and reading and parsing the index file stands in a row of its own.
- "fetch" asks for one memory at a time, as AKB takes one key a call. CLEO can take many ids in one call, which is not timed. ${both} memories are given by both sides. Of the other ${cleoAlone + akbAlone + neither} only CLEO gives ${cleoAlone}, only AKB ${akbAlone}, and neither ${neither}: AKB leads from a replaced one to its successor, which does not count as giving it, and one that the export leaves out has no key to ask it for, which takes no time. One that has ended, or a decision that the export closes, is asked for by its key and not given, which does take time.
- "graph" is no question that AKB answers by itself here: the pilot's comparison reads all nodes and ties out of the file, once a round, and follows them in memory, all in the time given. That time is taken in the comparison before, on a file opened anew each round, and not in turns with CLEO. CLEO reads its store for each question, and gets the neighbours along ties of every type at once.

| what | ${SIDES.join(' | ')} |
| --- |${' ---: |'.repeat(SIDES.length)}`);
  row('cold: load', opened('load'));
  row('cold: open', opened('open'));
  row('cold: first find', opened('first'));
  row('cold: all three', opened('all'));
  row(`warm: find, ${QUESTIONS.length} questions, ${FIRST} answers each`, [
    spread(warm.findCleo),
    spread(warm.findAkb),
    alone.why ? '-' : spread(warm.findIndexed),
  ]);
  row('warm: the same, AKB asked for 200', [
    '-',
    compared('find', 'akb'),
    compared('find', 'indexed'),
  ]);
  const withIndex = (part) => ['-', '-', alone.why ?? spread(alone[part])];
  row('warm: find with the index alone, first question', withIndex('first'));
  row(`warm: find with the index alone, the other ${QUESTIONS.length - 1}`, withIndex('rest'));
  row('reading and parsing the index file, once', withIndex('file'));
  row(`warm: fetch, the ${both} that both give`, [
    spread(warm.bothCleo),
    spread(warm.bothAkb),
    '-',
  ]);
  row(`warm: fetch, the other ${cleoAlone + akbAlone + neither}`, [
    spread(warm.otherCleo),
    spread(warm.otherAkb),
    '-',
  ]);
  row(`warm: graph, ${asked.graph} neighbours + traces`, [
    spread(warm.graphCleo),
    compared('graph', 'akb'),
    '-',
  ]);
}

/** The known probes, before and now. */
function printProbes(name, { questions, relevance }) {
  console.log(`
#### Known regression probes, ${name} store

Answers in the first ten, on 2cb8318af9 with AKB 0.14.0 and now, both times after what CLEO's search does not show is left out for AKB. "as it answers" is AKB's own first ten.

| question | CLEO, AKB, shared before | now | relevant now: CLEO, AKB as it answers, AKB with others left out |
| --- | --- | --- | --- |`);
  for (const [query, before] of Object.entries(PROBES)) {
    const now = questions.find((one) => one.query === query);
    const { cleo, own, shown } = relevance.find((one) => one.query === query);
    const relevant = [cleo, own, shown].map(({ score }) => score.relevant).join(', ');
    console.log(
      `| ${query} | ${before[name].join(', ')} | ${now.cleo}, ${now.akb}, ${now.both.length} | ${relevant} |`,
    );
  }
  console.log(`
"tok" and "seg" begin a word. AKB completes a beginning since 0.16.0, from three letters on and when nothing else matches, so both sides should answer them. First it cuts endings such as a last s. Where fewer than three letters are left it still finds nothing by a beginning, and CLEO does: no question here is of that kind.`);
}

function print(name, found, cold, compared) {
  const { index, relevance } = found;
  const state = found.ok ? 'ok' : 'NOT OK';
  console.log(`
### ${name} store

${compared}

Comparison: ${state}.${found.reasons.map((one) => `\n- ${one}`).join('')}

Hits of AKB that a reader may not see: ${found.disclosed}. Hits of AKB that do not apply now: ${found.outdated}.

The next two tables are about the first ${FIRST} answers of each side after what CLEO's search does not show is left out for AKB: nodes of the graph${name === 'global' ? ', patterns and learnings' : ''}. A miss is an answer of CLEO that AKB lacks there, an extra one of AKB that CLEO lacks. "held back" are answers of CLEO that the export leaves out as private; they are no misses.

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
  console.log(`
Saved index: ${index.saved ? 'there' : 'MISSING'}. Searches by how it served: ${index.counters}. Other answers than without it: ${index.differing.length}, same answers with other scores: ${index.rescored.length}.`);
  printRelevance(name, relevance);
  printProbes(name, found);
  printTimes(found, cold);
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
    /** A step in a fresh process, whose homes all lie in the temporary folder. */
    const run = (step, name, ...args) => {
      const child = spawnSync(
        process.execPath,
        [
          fileURLToPath(import.meta.url),
          step,
          name,
          join(stores, name, 'cleo.db'),
          ...args.map(String),
        ],
        {
          encoding: 'utf8',
          cwd: env.CLEO_PROJECT_ROOT,
          env: { ...env, AKB_COMPARE_ROOT: root },
          stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
          maxBuffer: 64 * 1024 * 1024,
          timeout: Math.max(1, Math.floor(MOST_MS - (performance.now() - started))),
        },
      );
      assert.notEqual(child.error?.code, 'ETIMEDOUT', `out of time at the ${name} store`);
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.output[3]);
    };
    const compared = revisions(run('rules', 'project'));
    console.log(`## AKB memory search against CLEO

${compared}
Node ${process.version} on ${process.platform}-${process.arch}. ${count} synthetic memories in each store, with a node and a tie for each. A difference with several causes counts for each.`);
    for (const name of Object.keys(SCOPES)) {
      const found = run('scope', name, count);
      const cold = Object.fromEntries(SIDES.map((side) => [side, []]));
      for (let i = 0; i < ROUNDS; i++) {
        for (const side of SIDES) {
          cold[side].push(run('open', name, join(env.CLEO_HOME, 'akb-pilot', `${name}.akb`), side));
        }
      }
      print(name, found, cold, compared);
      if (!found.ok) process.exitCode = 1;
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
  } else if (first === 'rules') {
    writeSync(3, JSON.stringify(await hidesReplaced()));
  } else if (first === 'open') {
    writeSync(3, JSON.stringify(await openCold(...rest)));
  } else {
    const [count = MEMORIES, ...more] = process.argv.slice(2);
    if ([count, ...more].includes('--held-back')) {
      console.error(
        'Refused: the held-back questions were used up by T16469 and are never asked again.',
      );
      process.exit(2);
    }
    assert.equal(more.length, 0, `not understood: ${more.join(' ')}`);
    main(Number(count));
  }
}
