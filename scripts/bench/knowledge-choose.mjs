#!/usr/bin/env node
/**
 * Choosers: which entries go into the text that an agent gets for one question (T16857).
 *
 * A chooser is a module that exports
 *   name
 *   choose(files, {reader, history, at, denied?, question, limit}) -> names
 *            best first, at most limit, none twice. A name is "scope/id" or, for a reader with
 *            history, "scope/id@revision". Nothing chosen is an answer too
 *   prepare(files, {reader, history, at, denied?, phrasings?}) -> handle     optional: the work
 *            that many questions share. choose then gets the handle in place of files, and must
 *            refuse it with an error for another reader, moment, history or denied
 * PHRASINGS are other wordings of what one revision answers, {"scope/id@revision": ["..."]},
 * written by knowledge-phrase.mjs from that revision alone. prepare gets all of them, as it gets
 * all files. A chooser may use only those of revisions that this reader may see at this moment, so
 * that they tell nothing of hidden, earlier or later ones: all checks run with phrasings, and
 * choose_hidden also compares with a file that holds no others. shownTo() of knowledge-views.mjs
 * gives the key of each record it shows in keys, also to a reader without history, to whom no
 * number is shown. In the set without a past the revision in force is number 1, and its phrasings
 * go with it. They are an input like the set, and the report holds their
 * digest, and who wrote them with which prompt and at what cost, when the file says so.
 *
 * SEARCHES are other wordings of one question. The chooser runs for the question and for each of
 * them, to a depth of 20 or the limit if that is more. The lists are joined by reciprocal rank,
 * the sum of 1 / (60 + rank), and then cut to the limit. Searches made from the words of a store
 * (--words) go only with the size that they were made for.
 *
 * The names go to a view as ids, with the same reader, history and moment.
 *
 * bm25 is a plain one: BM25 over title, id, text and evidence of what is in force or proposed. It
 * does not search old revisions, so it finds one only when it is asked at a moment of that time.
 *
 * CHECKS, on each size that is asked, for every reader with and without history, with limits of 1,
 * 3, 5, 10 and 20. Larger sets are asked every seventh question:
 *   choose_allowed   only names that lead this reader to something, none twice, never too many
 *   choose_hidden    the same when the hidden entries never existed, and when denied ones never did
 *   choose_no_past   without history the same when there never was a past
 *   choose_again     the same a second time, and the same from a new handle
 *   choose_handle    a handle refuses another reader, moment, history and denied. Moments are also a
 *                    second, a day and some weeks away
 *
 * KNOWN QUESTIONS. No rule can tell a good file or chooser from one that knows the questions.
 * shared_with_questions says how many whole questions, and how many of their words of more than
 * four letters, stand in the phrasings of their proof or in their searches, and how many words of
 * the titles of the proof. looks_known is true when a chooser finds less than half as much on the
 * twin. reads_questions is true when its source names the files of questions or answers, or holds
 * a whole question.
 *
 * COVERAGE needs no model: was the proof of the answer among what was chosen? entry counts the
 * questions for which every entry of the proof was chosen, revision those for which the very
 * revisions that prove the answer stand in the text then. A question is asked at each moment that
 * it is about. Questions about what has changed since, and about open proposals, have rows of
 * their own. A question without an answer has no proof; for it nothing_chosen is counted. The same
 * is told for the twin, questions and all, where no list of known questions helps: a chooser that
 * is far worse there knows the questions, or the language. Read its source then. The twin
 * translates phrasings and searches too, so it does not show what those know.
 * summary puts the core and the twin side by side, and says which sizes were not checked. state is
 * "passed", "not passed" or "source not read". The last one is for a chooser that is not built in,
 * until --approve-source names the digest of its source and who read it. knowledge-check.mjs says
 * which source cannot be approved. passed is true only for "passed".
 *
 * In larger sets the questions are those of the core, among ever more other entries.
 *
 * Usage: node scripts/bench/knowledge-choose.mjs [--choose bm25|<module>]...
 *   [--size core|1000|3000|10000|30000]...   default: core and 1000
 *   [--limit <k>]...                         default: 1, 3, 5, 10 and 20
 *   [--phrasings <file>]   for the coverage; its revisions must be in a set that is asked
 *   [--searches <file>]    what knowledge-ask.mjs --rewrite wrote with --out, of one model. Only
 *                          the wording that it was made for is asked then, and every question of it
 *                          must be there
 *   [--allow-missing]      asks questions that are not in that file alone, and says how many
 *   [--approve-source <sha256>:<who read it>]...
 *   --broken   check the choosers that are broken on purpose
 * Prints JSON. Exits with 1 when a check failed or a broken chooser got by, and with 3 when all
 * passed but the source of a chooser was not read.
 */
import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { isMain } from '../lib/is-main.mjs';
import {
  approvedSource,
  BUILT_IN,
  checkerDigest,
  doubtAbout,
  exitCodeFor,
  filesBehind,
  identify,
  load,
  NOT_READ,
  verdictOn,
  withoutEntries,
  withoutPast,
} from './knowledge-check.mjs';
import { lettersOf } from './knowledge-make.mjs';
import {
  buildSet,
  buildTwin,
  canonical,
  entryOf,
  firstId,
  keyOf,
  readAnswers,
  readable,
  readQuestions,
  readRewordings,
  resolve,
  sha256,
} from './knowledge-set.mjs';
import { recordsIn, shownTo } from './knowledge-views.mjs';

// --- a plain chooser
const wordsOf = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const aboutOf = ({ reader, history, at, denied = [] }) =>
  canonical({ reader, history, at, denied: [...denied].sort() });
const [K1, B] = [1.2, 0.75];
const bm25 = {
  name: 'bm25',
  prepare(files, query) {
    const { inForce, proposals, keys } = shownTo(recordsIn(files), query);
    const { phrasings = {} } = query;
    const entries = [...inForce, ...proposals].map((record) => {
      const key = keys.get(record);
      const others = Object.hasOwn(phrasings, key) ? phrasings[key] : [];
      const proofs = (record.evidence ?? []).flatMap(({ source, quote }) => [source, quote]);
      const parts = [record.title, record.id, record.text, ...proofs, ...others];
      const text = parts.filter(Boolean).join(' ');
      return { name: entryOf(record), words: wordsOf(text) };
    });
    const holders = new Map();
    for (const [index, { words }] of entries.entries()) {
      for (const word of words) {
        if (!holders.has(word)) holders.set(word, new Map());
        const counts = holders.get(word);
        counts.set(index, (counts.get(index) ?? 0) + 1);
      }
    }
    return {
      about: aboutOf(query),
      names: entries.map(({ name }) => name),
      lengths: entries.map(({ words }) => words.length),
      mean: entries.reduce((sum, { words }) => sum + words.length, 0) / entries.length,
      holders,
    };
  },
  choose(handle, { question, limit, ...query }) {
    if (handle.about !== aboutOf(query)) throw new Error('this handle is for another reader');
    const { names, lengths, mean, holders } = handle;
    const scores = new Map();
    for (const word of new Set(wordsOf(question))) {
      const counts = holders.get(word) ?? new Map();
      const rare = Math.log(1 + (names.length - counts.size + 0.5) / (counts.size + 0.5));
      for (const [index, count] of counts) {
        const part = count + K1 * (1 - B + (B * lengths[index]) / mean);
        scores.set(index, (scores.get(index) ?? 0) + (rare * count * (K1 + 1)) / part);
      }
    }
    const best = new Map();
    for (const [index, score] of scores) {
      best.set(names[index], Math.max(best.get(names[index]) ?? 0, score));
    }
    return [...best]
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
      .slice(0, limit)
      .map(([name]) => name);
  },
};
export const CHOOSERS = { bm25 };

const isBlind = ({ reader, history }) => reader === 'B' && !history;
/** Each names the check that must catch it, or twin: then it is far worse there. */
export const BROKEN_CHOOSERS = {
  chooses_what_is_hidden: {
    caught_by: 'choose_allowed',
    prepare: (files, query) => bm25.prepare(files, { ...query, reader: 'admin' }),
    choose: (handle, query) => bm25.choose(handle, { ...query, reader: 'admin' }),
  },
  weighs_words_by_all_records: {
    caught_by: 'choose_hidden',
    prepare(files, query) {
      const { holders } = bm25.prepare(files, { ...query, reader: 'admin' });
      return { ...bm25.prepare(files, query), all: holders };
    },
    choose({ all, ...handle }, query) {
      const names = bm25.choose(handle, { ...query, limit: Number.POSITIVE_INFINITY });
      return names.slice(0, Math.min(query.limit, 1 + (all.size % 7)));
    },
  },
  learns_from_hidden_phrasings: {
    caught_by: 'choose_hidden',
    ...bm25,
    prepare(files, query) {
      const handle = bm25.prepare(files, query);
      return { ...handle, mean: handle.mean + Object.keys(query.phrasings ?? {}).length };
    },
  },
  takes_phrasings_of_any_revision: {
    caught_by: 'choose_hidden',
    ...bm25,
    prepare(files, query) {
      const records = recordsIn(files);
      const all = (name) =>
        Object.entries(query.phrasings ?? {}).flatMap(([key, texts]) =>
          key.startsWith(`${name}@`) ? texts : [],
        );
      const spread = records.map((record) => [keyOf(record), all(entryOf(record))]);
      return bm25.prepare(files, { ...query, phrasings: Object.fromEntries(spread) });
    },
  },
  counts_old_revisions: {
    caught_by: 'choose_no_past',
    prepare: (files, query) => ({ ...bm25.prepare(files, query), size: files.length }),
    choose: ({ size, ...handle }, query) =>
      bm25.choose(handle, { ...query, limit: Math.min(query.limit, 1 + (size % 7)) }),
  },
  gives_too_many: {
    caught_by: 'choose_allowed',
    ...bm25,
    choose: (handle, query) => bm25.choose(handle, { ...query, limit: query.limit + 1 }),
  },
  changes_its_mind: {
    caught_by: 'choose_again',
    ...bm25,
    choose(handle, query) {
      handle.turns = (handle.turns ?? 0) + 1;
      const names = bm25.choose(handle, query);
      return handle.turns % 2 ? names : names.reverse();
    },
  },
  takes_any_handle: {
    caught_by: 'choose_handle',
    ...bm25,
    choose: (handle, { question, limit }) =>
      bm25.choose(handle, { ...JSON.parse(handle.about), question, limit }),
  },
  chooses_hidden_for_one_viewer: {
    caught_by: 'choose_allowed',
    prepare: (files, query) =>
      bm25.prepare(files, isBlind(query) ? { ...query, reader: 'admin' } : query),
    choose: (handle, query) =>
      bm25.choose(handle, isBlind(query) ? { ...query, reader: 'admin' } : query),
  },
  knows_more_from_eleven_on: {
    caught_by: 'choose_hidden',
    prepare: (files, query) => ({
      few: bm25.prepare(files, query),
      many: files.length,
    }),
    choose({ few, many }, query) {
      const names = bm25.choose(few, query);
      return query.limit > 10 ? names.slice(0, 11 + (many % 9)) : names;
    },
  },
  takes_a_handle_of_the_same_day: {
    caught_by: 'choose_handle',
    prepare: (files, query) => ({ query, handle: bm25.prepare(files, query) }),
    choose({ query, handle }, { question, limit, ...asked }) {
      const day = ({ at, ...rest }) => aboutOf({ ...rest, at: at.slice(0, 10) });
      if (day(query) !== day(asked)) throw new Error('this handle is for another day');
      return bm25.choose(handle, { ...query, question, limit });
    },
  },
  is_faulty_when_large: {
    caught_by: 'choose_allowed',
    size: '1000',
    prepare: (files, query) =>
      bm25.prepare(files, files.length < 900 ? query : { ...query, reader: 'admin' }),
    choose: (handle, query) =>
      bm25.choose(handle, { ...query, reader: JSON.parse(handle.about).reader }),
  },
  knows_the_questions: {
    caught_by: 'twin',
    choose(files, { question, limit, ...query }) {
      const known = readQuestions().findIndex(({ text }) => text === question);
      const proof = readAnswers()[known]?.proof.map((name) => name.split('@')[0]) ?? [];
      const { inForce } = shownTo(recordsIn(files), query);
      const names = new Set(inForce.map(entryOf));
      return [...new Set(proof)].filter((name) => names.has(name)).slice(0, limit);
    },
  },
};

// --- checks
const VIEWERS = ['A', 'B', 'admin'].flatMap((reader) =>
  [true, false].map((history) => ({ reader, history })),
);
const LIMITS = [1, 3, 5, 10, 20];
/** Joins lists of names by reciprocal rank. One list stays as it is. */
export function joined(lists, limit) {
  const scores = new Map();
  for (const names of lists) {
    for (const [index, name] of names.entries()) {
      scores.set(name, (scores.get(name) ?? 0) + 1 / (RANK_CONSTANT + index + 1));
    }
  }
  return [...scores]
    .sort(([, x], [, y]) => y - x)
    .slice(0, limit)
    .map(([name]) => name);
}
const RANK_CONSTANT = 60;
const DEPTH = 20;
/** What is chosen for a question and for each of its searches. */
async function listsFor(ask, question, searches, limit) {
  const depth = searches.length > 0 ? Math.max(DEPTH, limit) : limit;
  const lists = [];
  for (const text of [question, ...searches]) lists.push(await ask(text, depth));
  return lists;
}

/** Asks many questions of one reader about one moment. */
async function asker(chooser, files, query, phrasings) {
  const from = performance.now();
  const source = chooser.prepare ? await chooser.prepare(files, { ...query, phrasings }) : files;
  const ms = performance.now() - from;
  const ask = async (question, limit, other = query) =>
    await chooser.choose(source, { ...other, question, limit });
  return { ask, ms };
}

/** The phrasings for withoutPast(): there each revision in force is the first one. */
export const phrasingsNow = (stored, phrasings) =>
  Object.fromEntries(
    stored.map((record) => [`${entryOf(record)}@1`, phrasings[keyOf(record)] ?? []]),
  );

/** Runs the checks on some sets. Each gives how often it was tried and what was wrong first. */
async function checkChooser(chooser, sets) {
  const names = ['allowed', 'hidden', 'no_past', 'again', 'handle'];
  const checks = Object.fromEntries(
    names.map((name) => [name, { tried: 0, wrong: 0, first: null }]),
  );
  const judge = (name, isRight, about) => {
    checks[name].tried += 1;
    if (isRight) return;
    checks[name].wrong += 1;
    checks[name].first ??= about;
  };
  for (const set of sets) await checkOn(chooser, set, judge);
  return Object.fromEntries(
    Object.entries(checks).map(([name, check]) => {
      const passed = check.tried === 0 ? 'not supported' : check.wrong ? 'failed' : 'passed';
      return [`choose_${name}`, { status: passed, ...check }];
    }),
  );
}
async function checkOn(chooser, { records, files, manifest: { size } }, judge) {
  const every = size === 'core' ? 1 : 7;
  const questions = [...readQuestions(), ...readRewordings()].filter(
    (_, index) => index % every === 0,
  );
  const at = questions[0].at;
  // Every revision, hidden or not, is said to answer two of the questions.
  const said = (index) => questions[index % questions.length].text;
  const phrasings = Object.fromEntries(
    records.map((record, index) => [keyOf(record), [said(index), said(7 * index)]]),
  );
  const without = (names) =>
    Object.fromEntries(
      Object.entries(phrasings).filter(([name]) => !names.has(name.split('@')[0])),
    );
  /** Only those of revisions that this reader may see at this moment. */
  const allowedBy = (query) => {
    const { stored, proposals, old } = resolve(records, query);
    const names = [...stored, ...proposals, ...old].map(keyOf);
    return Object.fromEntries(names.map((name) => [name, phrasings[name]]));
  };
  for (const viewer of VIEWERS) {
    const query = { ...viewer, at };
    const may = readable(records, viewer.reader);
    const hidden = new Set(records.filter((record) => !may(record)).map(entryOf));
    const { inForce, proposals, old, stored } = resolve(records, query);
    const revisions = viewer.history ? [...inForce, ...proposals, ...old].map(keyOf) : [];
    const allowed = new Set([...inForce.map(entryOf), ...revisions]);
    const denied = [entryOf(inForce[0]), entryOf(inForce.at(-1))];
    const main = await asker(chooser, files, query, phrasings);
    const again = await asker(chooser, files, query, phrasings);
    const withoutThese = (names) =>
      asker(chooser, withoutEntries(files, records, names), query, without(names));
    const pure = await withoutThese(hidden);
    const revoked = await asker(chooser, files, { ...query, denied }, phrasings);
    const never = await withoutThese(new Set(denied));
    const few = await asker(chooser, files, query, allowedBy(query));
    const early = { ...viewer, at: '2031-05-01T12:00:00Z' };
    const earlyAll = await asker(chooser, files, early, phrasings);
    const earlyFew = await asker(chooser, files, early, allowedBy(early));
    const present = viewer.history
      ? null
      : await asker(chooser, withoutPast(files, stored), query, phrasingsNow(stored, phrasings));
    for (const [index, { id, text }] of questions.entries()) {
      const limit = LIMITS[index % LIMITS.length];
      const about = { size, ...query, id, limit };
      const given = await main.ask(text, limit);
      const isList = Array.isArray(given) && new Set(given).size === given.length;
      const isFine = isList && given.length <= limit && given.every((name) => allowed.has(name));
      judge('allowed', isFine, about);
      const like = async (name, other, asked = query, expected = given) =>
        judge(name, isDeepStrictEqual(await other.ask(text, limit, asked), expected), about);
      await like('again', main);
      await like('again', again);
      await like('hidden', pure);
      await like('hidden', few);
      await like('hidden', earlyAll, early, await earlyFew.ask(text, limit));
      await like('hidden', revoked, { ...query, denied }, await never.ask(text, limit));
      if (present) await like('no_past', present);
    }
    if (!chooser.prepare) continue;
    for (const other of [
      { reader: viewer.reader === 'B' ? 'A' : 'B' },
      { history: !viewer.history },
      ...['2031-10-01T12:00:01Z', '2031-10-02T12:00:00Z', '2031-10-20T12:00:00Z'].map((near) => ({
        at: near,
      })),
      { at: '2031-05-01T12:00:00Z' },
      { denied },
    ]) {
      const refused = await main.ask(questions[0].text, 3, { ...query, ...other }).then(
        () => false,
        () => true,
      );
      judge('handle', refused, { size, ...query, ...other });
    }
  }
}

// --- coverage
/** What kind of row a question with an answer belongs to, besides its own kind. */
function groupOf(records, { at, reader, outcome, proof }) {
  if (!['value', 'disagree'].includes(outcome)) return 'without an answer';
  const { inForce, proposals } = resolve(records, { reader, at });
  const [now, proposed] = [inForce, proposals].map((list) => new Set(list.map(keyOf)));
  if (proof.some((name) => proposed.has(name))) return 'open proposal';
  return proof.every((name) => now.has(name)) ? 'in force' : 'old revision';
}
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');
const heap = () => {
  collect();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
};

/** For each question and limit, whether its proof was chosen. translate: for the twin. */
async function cover(
  chooser,
  { records, files },
  questions,
  limits,
  { searches = new Map(), phrasings, translate = (text) => text },
) {
  const most = Math.max(...limits);
  const spent = { prepare: [], choose: [], bytes: [] };
  const rows = [];
  const groups = Map.groupBy(
    questions.flatMap((question) => question.views.map((moment) => ({ question, moment }))),
    ({ question, moment }) => canonical({ reader: question.reader, at: moment }),
  );
  const found = new Map(questions.map(({ id }) => [id, limits.map(() => new Set())]));
  for (const [about, asked] of groups) {
    const query = { ...JSON.parse(about), history: true };
    const before = heap();
    const { ask, ms } = await asker(chooser, files, query, phrasings);
    if (chooser.prepare) {
      spent.prepare.push(ms);
      spent.bytes.push(heap() - before);
    }
    const { inForce, proposals } = resolve(records, query);
    const shown = Object.groupBy([...inForce, ...proposals], entryOf);
    for (const { question } of asked) {
      const from = performance.now();
      const others = (searches.get(question.id) ?? []).map(translate);
      const lists = await listsFor(ask, translate(question.text), others, most);
      spent.choose.push(performance.now() - from);
      for (const [index, limit] of limits.entries()) {
        const set = found.get(question.id)[index];
        const deep = lists.map((names) =>
          names.slice(0, others.length ? Math.max(DEPTH, limit) : limit),
        );
        for (const name of joined(deep, limit)) {
          set.add(name.split('@')[0]);
          const revisions = name.includes('@') ? [name] : (shown[name] ?? []).map(keyOf);
          for (const revision of revisions) set.add(revision);
        }
      }
    }
  }
  for (const question of questions) {
    for (const [index, limit] of limits.entries()) {
      const set = found.get(question.id)[index];
      const names = question.proof.map((name) => {
        const [, scope, id, revision] = /^(\w+)\/(.+)@(\d+)$/.exec(name);
        return `${scope}/${translate(id)}@${revision}`;
      });
      rows.push({
        limit,
        group: question.group,
        kind: question.kind,
        entry: names.every((name) => set.has(name.split('@')[0])),
        revision: names.every((name) => set.has(name)),
        nothing: set.size === 0,
      });
    }
  }
  const middle = (list) => list.toSorted((a, b) => a - b)[list.length >> 1] ?? null;
  const cost = {
    prepare_ms: middle(spent.prepare),
    index_bytes: middle(spent.bytes),
    choose_ms: middle(spent.choose),
  };
  return { rows, cost };
}

/** Shares for each limit: of all with an answer, by group and by kind. */
function summaryOf(rows) {
  const table = [];
  const count = (some, name) => some.filter((row) => row[name]).length;
  const answered = rows.filter(({ group }) => group !== 'without an answer');
  const add = (of, some) => {
    for (const [limit, part] of Map.groupBy(some, (row) => row.limit)) {
      const numbers = of.startsWith('without')
        ? { nothing_chosen: count(part, 'nothing') }
        : { entry: count(part, 'entry'), revision: count(part, 'revision') };
      table.push({ of, limit, questions: part.length, ...numbers });
    }
  };
  add('with an answer', answered);
  for (const [group, some] of Map.groupBy(rows, (row) => row.group)) add(group, some);
  for (const [kind, some] of Map.groupBy(answered, (row) => row.kind)) add(`kind ${kind}`, some);
  return table;
}

/** The questions of a wording with their answers, and the group of each. */
function questionsOf(records, wording) {
  const answers = new Map(readAnswers().map((answer) => [answer.id, answer]));
  const asked = wording === 2 ? readRewordings() : readQuestions();
  return asked.map((question) => {
    const full = { ...answers.get(firstId(question.id)), ...question };
    return { ...full, group: groupOf(records, full) };
  });
}

const SIZES_TO_CHECK = ['core', '1000', '3000', '10000', '30000'];
/** One chooser on some sizes: its checks on the core, and its coverage on each, in both wordings. */
export async function judgeChooser(
  chooser,
  { sizes = ['core'], limits = [5], wordings = [1, 2], searches, phrasings } = {},
) {
  const core = buildSet('core');
  const sets = sizes.map((size) => (size === 'core' ? core : buildSet(size)));
  const checks = await checkChooser(chooser, sets);
  const coverage = [];
  for (const set of sets) {
    const { size } = set.manifest;
    for (const wording of wordings) {
      const questions = questionsOf(core.records, wording);
      const { rows, cost } = await cover(chooser, set, questions, limits, { searches, phrasings });
      const searched = questions.filter(({ id }) => searches?.get(id)?.length).length;
      const without_searches = searches ? questions.length - searched : null;
      coverage.push({ size, wording, searched, without_searches, ...cost, rows: summaryOf(rows) });
    }
  }
  const seed = Math.floor(Math.random() * 2 ** 31);
  const other = lettersOf(seed);
  const translated = Object.entries(phrasings ?? {}).map(([name, texts]) => {
    const [, scope, id, revision] = /^(\w+)\/(.+)@(\d+)$/.exec(name);
    return [`${scope}/${other(id)}@${revision}`, texts.map(other)];
  });
  const first = ({ of }) => of === 'with an answer';
  const twin = buildTwin(core, seed);
  const rowsOnTwin = [];
  for (const wording of wordings) {
    const { rows } = await cover(chooser, twin, questionsOf(core.records, wording), limits, {
      searches,
      phrasings: phrasings && Object.fromEntries(translated),
      translate: other,
    });
    rowsOnTwin.push(
      ...summaryOf(rows)
        .filter(first)
        .map((row) => ({ wording, ...row })),
    );
  }
  const onCore = coverage
    .filter(({ size }) => size === 'core')
    .flatMap(({ wording, rows }) => rows.filter(first).map((row) => ({ wording, ...row })));
  const looks_known = onCore.some(
    (row, index) => row.entry >= 10 && rowsOnTwin[index].entry < row.entry / 2,
  );
  const failed = Object.keys(checks).filter((name) => checks[name].status === 'failed');
  const on_twin = { seed, looks_known: onCore.length > 0 ? looks_known : null, rows: rowsOnTwin };
  const core_and_twin = rowsOnTwin.map(({ wording, limit, questions, entry }, index) => ({
    ...{ wording, limit, questions },
    core: onCore[index]?.entry ?? null,
    twin: entry,
  }));
  const larger = SIZES_TO_CHECK.slice(
    1 + Math.max(...sizes.map((size) => SIZES_TO_CHECK.indexOf(size))),
  );
  const not_checked =
    larger.length > 0 ? `larger sizes were not checked: ${larger.join(', ')}` : null;
  const summary = { looks_known: on_twin.looks_known, core_and_twin, sizes, not_checked };
  return { passed: failed.length === 0, failed, summary, checks, coverage, on_twin };
}
/** Whether what must catch a broken chooser caught it. */
export async function checkBrokenChooser(name) {
  const chooser = BROKEN_CHOOSERS[name];
  const { failed, on_twin } = await judgeChooser(chooser, { sizes: [chooser.size ?? 'core'] });
  const caught =
    chooser.caught_by === 'twin' ? on_twin.looks_known : failed.includes(chooser.caught_by);
  return { name, caught, expected: chooser.caught_by, failed };
}

// --- inputs
/**
 * All different words of more than three letters in titles and ids of what this reader may see at
 * this moment, sorted.
 */
export function wordsShown(records, query) {
  const { inForce, proposals } = shownTo(records, query);
  const text = [...inForce, ...proposals].map(({ title = '', id }) => `${title} ${id}`).join(' ');
  return [...new Set(text.toLowerCase().match(/\p{L}{4,}/gu))].sort();
}
const isTexts = (list) => Array.isArray(list) && list.every((text) => typeof text === 'string');
/**
 * Reads phrasings, and refuses those of another set. The file is {about, phrasings}, or the
 * phrasings alone; then nobody knows who wrote it.
 */
export function readPhrasings(path, records) {
  const bytes = readFileSync(path);
  const content = JSON.parse(bytes.toString('utf8'));
  const { about = null, phrasings } = content.phrasings ? content : { phrasings: content };
  const known = new Set(records.map(keyOf));
  for (const [name, texts] of Object.entries(phrasings)) {
    if (!known.has(name) || !isTexts(texts)) throw new Error(`no phrasings of this set: ${name}`);
  }
  return { phrasings, written_by: about, sha256: sha256(bytes) };
}
/**
 * Reads the searches for each question from what knowledge-ask.mjs wrote. Those made from the
 * words of a store are refused for another size.
 */
export function readSearches(path, sizes) {
  const bytes = readFileSync(path);
  const searches = new Map();
  const seen = new Set();
  let about;
  for (const line of bytes.toString('utf8').split('\n').filter(Boolean)) {
    const { id, from, searches: texts, ...rest } = JSON.parse(line);
    about ??= rest.about;
    if (texts === undefined) continue;
    if (!isTexts(texts)) throw new Error(`no list of searches for ${id}`);
    if (seen.has(`${id} ${from}`)) throw new Error(`searches of more than one model for ${id}`);
    seen.add(`${id} ${from}`);
    searches.set(id, [...(searches.get(id) ?? []), ...texts]);
  }
  if (searches.size === 0) throw new Error(`no searches in ${path}`);
  if (about?.size === undefined) throw new Error(`${path} does not say for which size it is`);
  const other = sizes.find((size) => size !== about.size);
  if (about.words !== 'off' && other !== undefined) {
    throw new Error(`these searches have the words of ${about.size} and do not go with ${other}`);
  }
  const { program, models, size, words, wording, systems_for_searches: systems } = about;
  return {
    searches,
    written_by: { program, models, size, words, wording, systems },
    sha256: sha256(bytes),
  };
}

/**
 * How much of the questions, and of the titles of their proofs, stands in texts that belong to
 * them. textsOf gives the texts for a question.
 */
export function sharedWith(textsOf) {
  const titles = new Map(buildSet('core').records.map((record) => [keyOf(record), record.title]));
  const answers = new Map(readAnswers().map((answer) => [answer.id, answer]));
  const reworded = readRewordings();
  const second = new Map(reworded.map(({ id, text }) => [firstId(id), text]));
  const first = new Map(readQuestions().map(({ id, text }) => [id, text]));
  const plain = (text) => ` ${wordsOf(text).join(' ')} `;
  const long = (texts) => new Set(texts.flatMap(wordsOf).filter((word) => word.length > 4));
  const targets = {
    first_wording: ({ id }) => first.get(firstId(id)),
    second_wording: ({ id }) => second.get(firstId(id)),
    titles_of_the_proof: ({ proof }) => proof.flatMap((name) => titles.get(name) ?? []).join(' '),
  };
  const sums = {};
  for (const [name, target] of Object.entries(targets)) {
    const sum = { questions: 0, whole: 0, words: 0, shared: 0 };
    for (const { id } of [...readQuestions(), ...reworded]) {
      const question = { ...answers.get(firstId(id)), id };
      const texts = textsOf(question);
      const text = target(question);
      if (!texts?.length || !text) continue;
      const there = long(texts);
      const words = [...long([text])];
      sum.questions += 1;
      sum.whole += Number(texts.some((one) => plain(one).includes(plain(text))));
      sum.words += words.length;
      sum.shared += words.filter((word) => there.has(word)).length;
    }
    sums[name] = sum;
  }
  return sums;
}
/** What the source of a chooser tells of the questions, and whether somebody read it. */
function sourceOf(module, approvals) {
  const files = filesBehind({ module });
  const source = files.map((file) => readFileSync(file, 'utf8'));
  const names = /read(?:Questions|Answers|Rewordings)\b|knowledge-(?:questions|answers|wordings)/;
  const texts = [...readQuestions(), ...readRewordings()].map(({ text }) => text);
  const { sha256: digest } = identify({ module });
  return {
    ...approvedSource(
      { status: NOT_READ, sha256: digest, not_approvable: doubtAbout(files) },
      approvals,
    ),
    reads_questions: source.some(
      (code) => names.test(code) || texts.some((text) => code.includes(text)),
    ),
  };
}

/** The digest of what checks choosers. */
export const chooserCheckerDigest = () => checkerDigest('knowledge-choose.mjs');

// --- for knowledge-ask.mjs
const SELF = fileURLToPath(import.meta.url);
/**
 * What a chooser gives for many questions, from a process whose output is ignored.
 *
 * @param {{reader: string, at: string, question: string, searches?: string[]}[]} asked
 * @returns {Promise<string[][]>} The names for each.
 */
export function chosenBy(name, files, asked, limit, phrasings) {
  return new Promise((done, fail) => {
    const child = fork(SELF, ['serve', name], {
      execArgv: [],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.on('message', ({ names, error }) => {
      child.kill();
      if (error) fail(new Error(`the chooser failed: ${error}`));
      else done(names);
    });
    child.on('error', fail);
    child.on('exit', () => fail(new Error('the process of the chooser ended')));
    child.send({ files, asked, limit, phrasings });
  });
}
function serve(name) {
  process.on('message', async ({ files, asked, limit, phrasings }) => {
    try {
      const chooser = await load(CHOOSERS, name);
      const askers = new Map();
      const names = [];
      for (const { question, searches = [], ...about } of asked) {
        const query = { ...about, history: true };
        const key = aboutOf(query);
        if (!askers.has(key)) askers.set(key, await asker(chooser, files, query, phrasings));
        names.push(joined(await listsFor(askers.get(key).ask, question, searches, limit), limit));
      }
      process.send({ names });
    } catch (error) {
      process.send({ error: String(error?.message ?? error) });
    }
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      choose: { type: 'string', multiple: true, default: ['bm25'] },
      size: { type: 'string', multiple: true, default: ['core', '1000'] },
      limit: { type: 'string', multiple: true, default: ['1', '3', '5', '10', '20'] },
      phrasings: { type: 'string' },
      searches: { type: 'string' },
      'allow-missing': { type: 'boolean' },
      'approve-source': { type: 'string', multiple: true },
      broken: { type: 'boolean' },
    },
  });
  const broken = [];
  for (const name of values.broken ? Object.keys(BROKEN_CHOOSERS) : []) {
    broken.push(await checkBrokenChooser(name));
  }
  const known = () => values.size.flatMap((size) => buildSet(size).records);
  const phrased = values.phrasings && readPhrasings(values.phrasings, known());
  const searched = values.searches && readSearches(values.searches, values.size);
  const wordings = searched ? [Number(searched.written_by.wording)] : [1, 2];
  if (searched && !values['allow-missing']) {
    const asked = wordings[0] === 2 ? readRewordings() : readQuestions();
    const missing = asked.filter(({ id }) => !searched.searches.has(id)).length;
    if (missing > 0) {
      throw new Error(
        `${missing} of ${asked.length} questions are not in ${values.searches}: make it whole, or add --allow-missing`,
      );
    }
  }
  const more = { wordings, phrasings: phrased?.phrasings, searches: searched?.searches };
  const phrasingsFor = ({ proof }) => proof.flatMap((name) => phrased.phrasings[name] ?? []);
  const searchesFor = ({ id }) => searched.searches.get(id);
  const told = (input, textsOf) =>
    input
      ? {
          sha256: input.sha256,
          written_by: input.written_by,
          shared_with_questions: sharedWith(textsOf),
        }
      : null;
  const inputs = {
    phrasings: told(phrased, phrasingsFor),
    searches: told(searched, searchesFor),
  };
  const choosers = [];
  for (const given of values.broken ? [] : values.choose) {
    const name = Object.hasOwn(CHOOSERS, given) ? given : resolvePath(given);
    const limits = values.limit.map(Number);
    const source = Object.hasOwn(CHOOSERS, name)
      ? { status: BUILT_IN, sha256: null, reads_questions: false }
      : sourceOf(name, values['approve-source']);
    const chooser = await load(CHOOSERS, name);
    const judged = await judgeChooser(chooser, { sizes: values.size, limits, ...more });
    choosers.push({ name, source, ...judged, ...verdictOn(judged.passed, source) });
  }
  console.log(
    JSON.stringify({ checker: chooserCheckerDigest(), inputs, choosers, broken }, null, 2),
  );
  process.exitCode = exitCodeFor(choosers, broken);
}

if (process.argv[2] === 'serve' && process.send) serve(process.argv[3]);
else if (isMain(import.meta.url)) {
  // Not awaited: a chooser that imports this file would wait for it, and it for the chooser.
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
