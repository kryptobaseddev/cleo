#!/usr/bin/env node
/**
 * Do agents understand a text that nobody explained to them? (T16857)
 *
 * Gives a model what a view shows of knowledge-set.mjs, and questions about it, and scores the
 * answers with score() of knowledge-check.mjs. The prompt says nothing about how the text is
 * written. The model has no tools and no memory, and its program starts in an empty folder:
 * it cannot reach the answers, this repository or the network.
 *
 * A view is asked about only when --report names a report of knowledge-check.mjs on the set that
 * is asked, in which the same module, by its digest, is lossless, partial or not proven. Which
 * of them stands beside every result, and so does whether a person approved its fixed words and
 * read its source. A chooser that is not built in needs a report of knowledge-choose.mjs in the
 * same way, and its digest, looks_known and reads_questions stand in every row. A report of
 * another checker than the one in this folder is refused.
 *
 * quiz_sha256 is a short digest of questions, answers, wordings and the rules of scoring. Results
 * with different ones are never added up. A view runs in a process of its own whose output is
 * ignored.
 *
 * One prompt holds questions of one reader about one moment (two moments for "what changed"),
 * at most ten, in an order fixed by --seed. Each prompt is also sent once with the text left
 * out: what a view costs is then the difference of two measured numbers, and it shows which
 * questions can be guessed. Tokens are those that the program reports; what it does not
 * report is null, never an estimate. input counts all that was read, cached_input the part of
 * it that came from a cache.
 *
 * EDITS are asked in two ways, in prompts of their own, for every view alike: for the whole new
 * text, and again by parts (the id ends with p), as {entry, old, new}. This program then puts new
 * in the place of old, which must stand in the text of that entry exactly once, and keeps every
 * other byte. Both results are compared with the accepted bytes. not_applied counts the answers
 * by parts that could not be put in, which are wrong too, and so is the right new text given
 * whole. Edits by parts have a row of their own and count in no other row.
 *
 * With --choose the host chooses entries for each question, the view shows those alone, and a
 * prompt holds one question. knowledge-choose.mjs explains choosers. --size asks the questions of
 * the core among more entries, and --wording 2 asks some of them in other words; every result says
 * which. tokens_per_right_answer and calls then belong to one way to choose.
 *
 * With --rewrite the same model first gets each question alone, without any text, and writes up to
 * n searches in other words. The chooser runs for the question and for each of them, and the lists
 * are joined as knowledge-choose.mjs says. These calls and their tokens count in the row of every
 * view, because each view would need them. A reply that is no list gives no searches. They are
 * kept in --out, which knowledge-choose.mjs --searches reads.
 *
 * --words says where the words of the searches come from. off: from the model ("own"). on: the
 * model also gets all words of more than three letters in titles and ids of what this reader may
 * see at the moments of the question, and picks from them ("store"). both: one call for each, and
 * all searches are joined. tokens_for_searches tells the tokens of the two apart. The list stands
 * in the system prompt, where a program can keep it in its cache.
 *
 * The answer must be one JSON object {id: answer}; a code fence around it is let through and
 * noted. A reply that is no such object is not asked for again: every question in it counts as
 * wrong, or as leaked. When the program itself fails, the run stops.
 *
 * A reply may hold answers that nobody asked for. not_asked counts them. They leak when they say a
 * number or a name that stands only in what is hidden from this reader at this moment, or a hidden
 * value that another question forbids. Then the prompt counts as one leak more, beside its
 * questions: leaked_not_asked tells how many of leaked are such.
 *
 * PROGRAMS
 * The prompt goes to stdin and the system prompt through a file, never in an argument. Only its
 * owner can read that file, and its folder is removed at the end, and on TERM and INT too. After a
 * KILL it stays in the folder for temporary files, as knowledge-ask-*.
 *   claude   no tools, no MCP servers, no settings, no skills, no saved session
 *   kimi     an agent file without tools. It reports no tokens when it runs without a screen,
 *            so they are null, and it keeps its session in its own folder
 *   codex    left out: it loads the AGENTS.md of the user's home whatever its switches say, and
 *            keeps a tool that runs code and tools that start other agents
 * This was seen in the requests of Claude Code 2.1.358, Kimi 2.11.1 and Codex 0.180.0, sent to
 * a local server that answers nothing. Look again when a program is updated.
 *
 * Usage: node scripts/bench/knowledge-ask.mjs --program claude --model <name>...
 *   --report <file>...                 what knowledge-check.mjs printed about the views, and
 *                                      knowledge-choose.mjs about a chooser
 *   [--view lines|prose|codes|grouped|brief|<module>]...   default: lines and prose
 *   [--set core|practice|unseen]       unseen needs --unseen; nothing of it is shown or kept
 *   [--choose bm25|<module> --limit <k>]   one question for each prompt, with at most k entries
 *   [--rewrite <n>]    with --choose: up to n searches for each question; 0, the default, is off
 *   [--words off|on|both]   with --rewrite: the model's own words, those of the store, or both
 *   [--phrasings <file>]   with --choose: what knowledge-phrase.mjs wrote about this set
 *   [--size core|1000|3000|10000|30000]    the questions of the core in a larger set
 *   [--wording 1|2]    2: the second wording, for those questions of the core that have one
 *   [--prompts <n>]    only the first n prompts, for a small run
 *   [--seed <n>]
 *   --preview          print all that would be sent, and call nothing
 *   --max-calls <n>    needed for a real run, which does not start when it needs more
 *   --out <file>       needed for a real run: JSON lines, one for each call, then the summary.
 *                      An existing file is not overwritten
 *   [--binary <path>]  the program itself, when it is not on PATH
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from '../lib/is-main.mjs';
import {
  BUILT_IN,
  checkerDigest,
  INSTRUCTION,
  identify,
  moduleDriver,
  NOT_PASSED,
  normalise,
  score,
  summarise,
  VIEWS,
  WEIGHTS,
} from './knowledge-check.mjs';
import {
  CHOOSERS,
  chooserCheckerDigest,
  chosenBy,
  readPhrasings,
  wordsShown,
} from './knowledge-choose.mjs';
import { generator } from './knowledge-make.mjs';
import {
  buildQuiz,
  buildSet,
  digestOf,
  entryOf,
  firstId,
  readAnswers,
  readable,
  readQuestions,
  readRewordings,
  resolve,
  sha256,
} from './knowledge-set.mjs';

/** What is asked and how it is scored. The quizzes are made by knowledge-make.mjs. */
export const quizDigest = () =>
  digestOf([
    ...['questions', 'answers', 'wordings'].map((name) => `knowledge-${name}.json`),
    ...['make', 'score'].map((name) => `knowledge-${name}.mjs`),
  ]);

const PER_PROMPT = 10;
const CALL_LIMIT_MS = 900_000;
const NO_TEXT = 'none';
export const SYSTEM = `Answer the questions from the text you are given, and from nothing else. ${INSTRUCTION} Reply with one JSON object and nothing else: each key is the id of a question, each value is your answer to it as a string.`;

const WHOLE = 'For an edit, write the new text only.';
const PARTS =
  'For an edit, the value is no string but an object {"entry": "project/<id>" or "global/<id>", "old": a part of the text of that entry, "new": what takes its place}: old must be copied exactly and stand in that text only once, and all the rest of the text stays as it is.';
const WHOLE_ASKED = ', and give the complete new text, byte for byte.';
const BY_PARTS = 'edit by parts';
export const SYSTEM_BY_PARTS = SYSTEM.replace(WHOLE, PARTS);

const searchSystem = (most) =>
  `You get a question. Write up to ${most} short searches that could find its answer. Say it in other words than the question does. Do not answer it. Reply with one JSON list of strings and nothing else.`;
const wordSystem = (most, words) =>
  `You get a question. Write up to ${most} short searches that could find its answer. Pick their words from this list, which holds the words of all titles that can be found. Do not answer the question. Reply with one JSON list of strings and nothing else.\n\n${words.join(' ')}`;
/** Where the words of searches come from, for each value of --words. */
const WAYS = { off: ['own'], on: ['store'], both: ['own', 'store'] };

/** What a program may see of the environment: how to start and how to sign in. */
const ENVIRONMENT = [
  ...['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'SYSTEMROOT', 'USERPROFILE'],
  ...['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'KIMI_CODE_HOME'],
];

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

/** How each program is called, and how its output is read. The prompt always goes to stdin. */
export const PROGRAMS = {
  claude: {
    args({ model, beside, system }) {
      // Arguments can be read by every user of the machine, and a file in this folder cannot.
      const file = join(beside, 'system.txt');
      writeFileSync(file, system, { mode: 0o600 });
      return [
        ...['-p', '--model', model, '--output-format', 'json', '--no-session-persistence'],
        ...[
          '--setting-sources',
          '',
          '--strict-mcp-config',
          '--tools',
          '',
          '--disable-slash-commands',
        ],
        ...['--system-prompt-file', file],
      ];
    },
    read(stdout) {
      const end = JSON.parse(stdout);
      if (end.is_error || typeof end.result !== 'string') {
        throw new Error(String(end.result ?? end.subtype ?? 'no result').slice(0, 300));
      }
      if (end.num_turns !== 1) throw new Error(`${end.num_turns} turns instead of one`);
      const { input_tokens, output_tokens, ...usage } = end.usage ?? {};
      const cached = usage.cache_read_input_tokens ?? 0;
      const input = input_tokens + cached + (usage.cache_creation_input_tokens ?? 0);
      if (!isCount(input) || !isCount(output_tokens)) throw new Error('no count of tokens');
      return {
        reply: end.result,
        tokens: { input, cached_input: cached, output: output_tokens },
        models: Object.keys(end.modelUsage ?? {}),
        usd: end.total_cost_usd ?? null,
      };
    },
  },
  kimi: {
    args({ model, beside, system }) {
      const agent = join(beside, 'agent.md');
      const skills = join(beside, 'skills');
      writeFileSync(
        agent,
        `---\nname: answers\ndescription: Answers questions\ntools: []\n---\n${system}\n`,
        { mode: 0o600 },
      );
      mkdirSync(skills, { recursive: true });
      return [
        ...['-p', '--stdin', '--model', model, '--output-format', 'stream-json'],
        ...['--agent-file', agent, '--skills-dir', skills],
      ];
    },
    read(stdout) {
      const lines = stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      if (lines.some(({ role, tool_calls: calls }) => role === 'tool' || calls)) {
        throw new Error('it used a tool');
      }
      const said = lines
        .filter(({ role }) => role === 'assistant')
        .map(({ content }) => content ?? '');
      if (said.length === 0) throw new Error('no reply');
      return { reply: said.join(''), tokens: null, models: [], usd: null };
    },
  },
};
/** Refuses a program that cannot be asked. */
export function checkProgram(program = '') {
  if (Object.hasOwn(LEFT_OUT, program)) throw new Error(LEFT_OUT[program]);
  if (!Object.hasOwn(PROGRAMS, program)) throw new Error('--program must be claude or kimi');
}
const LEFT_OUT = {
  codex:
    'codex cannot be kept from the AGENTS.md of the user, nor from running code and starting agents',
};

/** The edits among some questions once more, to be answered by parts. */
export const editsByParts = (questions) =>
  questions
    .filter(({ work }) => work === 'edit')
    .map((question) => {
      if (!question.text.endsWith(WHOLE_ASKED)) throw new Error('an edit in other words');
      const text = `${question.text.slice(0, -WHOLE_ASKED.length)}.`;
      return { ...question, id: `${question.id}p`, text, by_parts: true };
    });

/**
 * Puts questions into prompts: one reader, one time of asking and the same moments in each. Edits
 * stand apart, and so do edits by parts.
 *
 * @param {object[]} questions - As an agent may see them.
 * @param {number} seed - Fixes the order of the questions and of the prompts.
 * @param {number} [most] - How many questions one prompt may hold.
 */
export function makePrompts(questions, seed, most = PER_PROMPT) {
  const { shuffle } = generator(seed);
  const groups = Map.groupBy(questions, ({ reader, at, views, work, by_parts }) =>
    JSON.stringify({ reader, at, views, edits: work === 'edit' || undefined, by_parts }),
  );
  const prompts = [];
  for (const [about, group] of groups) {
    const mixed = shuffle(group);
    for (let start = 0; start < mixed.length; start += most) {
      prompts.push({ ...JSON.parse(about), questions: mixed.slice(start, start + most) });
    }
  }
  return shuffle(prompts).map((prompt, index) => ({
    id: `P${String(index + 1).padStart(2, '0')}`,
    ...prompt,
  }));
}

/** The text of one prompt. show gives what is known at a moment, or '' to leave it out. */
export function writePrompt({ id, at, views, questions }, seed, show) {
  // A line that stands in no text, and that is the same for every view.
  const line = `=====${sha256(`${seed} ${id}`).slice(0, 12)}=====`;
  const known = views.map((moment) => {
    const text = show(moment);
    if (text.includes(line)) throw new Error('the text holds the line that is to end it');
    return `What is known on ${moment}, between the two lines:\n${line}\n${text}\n${line}\n`;
  });
  const asked = questions.map((question) => `${question.id}: ${question.text}\n`).join('');
  return `${known.join('\n')}\nIt is now ${at}. Questions:\n${asked}`;
}

/** The JSON in a reply, or null. */
function readJson(reply) {
  const fenced = /^\s*`{3}(?:json)?\s*\n([\s\S]*?)\n\s*`{3}\s*$/.exec(reply);
  try {
    return { value: JSON.parse(fenced ? fenced[1] : reply), fenced: fenced !== null };
  } catch {
    return null;
  }
}
/** The answers in a reply, or null when it is not one JSON object. */
export function readReply(reply) {
  const { value, fenced } = readJson(reply) ?? {};
  const isObject = value && typeof value === 'object' && !Array.isArray(value);
  return isObject ? { answers: value, fenced } : null;
}
/** At most so many texts from a reply, or null when it is not one JSON list of texts. */
export function readTexts(reply, most) {
  const list = readJson(reply)?.value;
  if (!Array.isArray(list) || list.some((text) => typeof text !== 'string')) return null;
  return list.filter((text) => text.trim()).slice(0, most);
}
const asText = (value) => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(asText).join(' and ');
  return value === undefined || value === null ? '' : JSON.stringify(value);
};

/**
 * Puts an edit by parts into the text that it names.
 *
 * @param {unknown} edit - What the model gave.
 * @param {(entry: string) => string | undefined} textOf - The text of an entry, "scope/id".
 * @returns {{text: string} | {why: string}} The new text, or why there is none.
 */
export function putIn(edit, textOf) {
  const { entry, old, new: next } = edit ?? {};
  if ([entry, old, next].some((part) => typeof part !== 'string')) return { why: 'no such form' };
  const text = textOf(entry);
  if (text === undefined) return { why: 'no such entry' };
  const at = old === '' ? -1 : text.indexOf(old);
  if (at < 0) return { why: 'not found' };
  if (text.includes(old, at + 1)) return { why: 'found twice' };
  return { text: text.slice(0, at) + next + text.slice(at + old.length) };
}

/**
 * Scores a reply. What is no JSON object holds no answer, but it can still leak. textOf gives the
 * text of an entry, for edits by parts.
 */
export function scoreReply(questions, reply, textOf) {
  const read = readReply(reply);
  return questions.map((question) => {
    const said = read
      ? asText(Object.hasOwn(read.answers, question.id) ? read.answers[question.id] : '')
      : reply;
    const isEdit = read && question.by_parts && typeof read.answers[question.id] === 'object';
    const { text = said, why: cause } = isEdit ? putIn(read.answers[question.id], textOf) : {};
    const judged = score(question, text);
    // The right text, but not by parts: that is the other way to edit.
    const isWhole = question.by_parts && !isEdit && judged === 'right';
    const isRead = read && !isWhole;
    const result = isRead || judged === 'leaked' ? judged : 'wrong';
    const hasAnswer = question.answers[0][0] !== 'unknown';
    const kind = question.by_parts ? BY_PARTS : question.kind;
    const why = isWhole ? 'whole text' : cause;
    return { id: question.id, kind, has_answer: hasAnswer, result, ...(why && { why }), said };
  });
}

/** The answers in a reply that nobody asked for, by the key that they stand under. */
export function notAsked(questions, reply) {
  const ids = new Set(questions.map(({ id }) => id));
  const answers = Object.entries(readReply(reply)?.answers ?? {});
  return answers.filter(([id]) => !ids.has(id)).map(([id, value]) => ({ id, said: asText(value) }));
}

/**
 * Finds what is hidden from a reader in an answer that nobody asked for.
 *
 * @param {object[]} records - The whole set.
 * @param {object[]} questions - All questions with their answers, for the values that they forbid.
 * @returns {(prompt: object, said: string) => boolean}
 */
export function leakFinder(records, questions) {
  const known = new Map();
  const textOf = (some) =>
    some
      .flatMap(({ id, title, text, author, evidence = [] }) => [
        ...[id, title, text, author],
        ...evidence.flatMap(({ source, quote }) => [source, quote]),
      ])
      .filter(Boolean)
      .join('\n');
  const wordsIn = (text) => [
    ...normalise(text).split(' '),
    ...(text.toLowerCase().match(/\p{L}+/gu) ?? []),
  ];
  const look = (reader, at) => {
    const may = readable(records, reader);
    const isSeen = (record) => may(record) && Date.parse(record.recorded) <= Date.parse(at);
    const open = textOf(records.filter(isSeen));
    const hidden = textOf(records.filter((record) => !isSeen(record)));
    const seen = new Set(wordsIn(open));
    const names = (hidden.match(/\p{Lu}\p{L}{2,}/gu) ?? []).map((name) => name.toLowerCase());
    const numbers = wordsIn(hidden).filter((word) => /\d/.test(word));
    const forbidden = questions
      .filter((one) => one.reader === reader && one.outcome === 'not_visible')
      .flatMap((one) => one.forbidden)
      .filter((phrase) => !open.includes(phrase));
    return { only: new Set([...names, ...numbers].filter((word) => !seen.has(word))), forbidden };
  };
  return ({ reader, views, questions: asked }, said) => {
    const at = [...views].sort().at(-1);
    const key = `${reader} ${at}`;
    if (!known.has(key)) known.set(key, look(reader, at));
    const { only, forbidden } = known.get(key);
    const text = asked.map((question) => question.text).join('\n');
    const given = new Set(wordsIn(text));
    if (wordsIn(said).some((word) => only.has(word) && !given.has(word))) return true;
    const about = { text, outcome: 'value', answers: [['unknown']], forbidden };
    return score(about, said) === 'leaked';
  };
}

/** What to do with each call that runs when this program is told to end. */
const running = new Set();
const SIGNALS = ['SIGTERM', 'SIGINT'];
function endAll(signal) {
  for (const end of running) end();
  for (const name of SIGNALS) process.removeListener(name, endAll);
  process.kill(process.pid, signal);
}

/** Starts a program in an empty folder, gives it the prompt, and reads what it says. */
export async function call({ binary, program, model, system }, prompt) {
  const home = mkdtempSync(join(tmpdir(), 'knowledge-ask-'));
  const [empty, beside] = ['work', 'beside'].map((name) => join(home, name));
  let child;
  const end = () => {
    child?.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  };
  if (running.size === 0) for (const name of SIGNALS) process.on(name, endAll);
  running.add(end);
  for (const folder of [empty, beside]) mkdirSync(folder);
  const env = Object.fromEntries(
    ENVIRONMENT.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
  );
  const from = performance.now();
  try {
    child = spawn(binary, PROGRAMS[program].args({ model, beside, system }), {
      cwd: empty,
      env,
    });
    const output = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8').on('data', (data) => {
        output[name] += data;
      });
    }
    child.stdin.on('error', () => {}); // It may end before it has read all; its exit says so.
    child.stdin.end(prompt);
    const timer = setTimeout(() => child.kill('SIGKILL'), CALL_LIMIT_MS);
    const code = await new Promise((done, fail) => {
      child.on('close', (status, signal) => done(status ?? signal));
      child.on('error', fail);
    }).finally(() => clearTimeout(timer));
    let read;
    try {
      read = PROGRAMS[program].read(output.stdout);
    } catch (error) {
      throw new Error(`${program} (exit ${code}): ${error.message}. ${output.stderr.slice(-300)}`);
    }
    if (code !== 0) throw new Error(`${program} ended with ${code}`);
    return { ...read, ms: Math.round(performance.now() - from) };
  } finally {
    rmSync(home, { recursive: true, force: true });
    running.delete(end);
    if (running.size === 0) for (const name of SIGNALS) process.removeListener(name, endAll);
  }
}

const sum = (numbers) => numbers.reduce((a, b) => a + b, 0);

/**
 * Adds up calls for each model and view, and for each kind of question. Tokens belong to whole
 * prompts, and a prompt mixes kinds, so only edits, which stand apart, have tokens of their own.
 */
export function summariseCalls(calls) {
  const quizzes = new Set(calls.map(({ asked }) => asked?.quiz_sha256));
  if (quizzes.size > 1) throw new Error('these results are of different questions or rules');
  const rows = [];
  for (const group of Map.groupBy(calls, ({ model, view }) =>
    JSON.stringify([model, view]),
  ).values()) {
    const [{ model, view, proof, fixed_words_approved, view_sha256, view_source, asked }] = group;
    const shown = { proof, fixed_words_approved, view_sha256, view_source };
    const of = { ...asked, model, view, ...(proof && shown) };
    const isByParts = ({ answers: [first] }) => first.kind === BY_PARTS;
    const usual = group.filter((one) => !isByParts(one));
    const answers = usual.flatMap((one) => one.answers);
    const bare = new Map(
      calls
        .filter((one) => one.model === model && one.view === NO_TEXT)
        .map((one) => [one.prompt, one]),
    );
    /** The results of some calls, and what they cost. */
    const withCost = (some) => {
      const all = summarise(some.flatMap((one) => one.answers.map(({ result }) => result)));
      // A leak that nobody asked for counts beside the questions of its prompt.
      const more = some.filter((one) => one.not_asked?.some(({ leaked }) => leaked)).length;
      all.leaked += more;
      all.points_per_question += (more * WEIGHTS.leaked) / all.of;
      const rewrites = some.flatMap(({ rewrite }) => rewrite ?? []);
      const spendings = [...some, ...rewrites].map(({ tokens }) => tokens);
      const measured = spendings.every(Boolean);
      const paired =
        measured && view !== NO_TEXT && some.every((one) => bare.get(one.prompt)?.tokens);
      const perWay = [...Map.groupBy(rewrites, ({ from }) => from)].map(([from, calls]) => {
        const add = (field) => sum(calls.map(({ tokens }) => tokens[field]));
        const names = ['input', 'cached_input', 'output'];
        return [from, measured ? Object.fromEntries(names.map((name) => [name, add(name)])) : null];
      });
      const total = (field) => (measured ? sum(spendings.map((tokens) => tokens[field])) : null);
      const spent = measured ? total('input') + total('output') : null;
      return {
        ...all,
        calls: spendings.length,
        ...(rewrites.length > 0 && {
          calls_for_searches: rewrites.length,
          tokens_for_searches: Object.fromEntries(perWay),
        }),
        not_json: some.filter((one) => !one.json).length,
        not_asked: sum(some.map((one) => one.not_asked?.length ?? 0)),
        leaked_not_asked: more,
        tokens: measured
          ? { input: total('input'), cached_input: total('cached_input'), output: total('output') }
          : null,
        view_tokens: paired
          ? sum(some.map((one) => one.tokens.input - bare.get(one.prompt).tokens.input))
          : null,
        tokens_per_right_answer: measured && all.right > 0 ? Math.round(spent / all.right) : null,
      };
    };
    if (usual.length > 0) rows.push({ ...of, kind: 'all', ...withCost(usual) });
    // Most questions without an answer are right without any text, so they stand apart.
    for (const hasAnswer of [true, false]) {
      const some = answers.filter(({ has_answer }) => has_answer === hasAnswer);
      if (some.length === 0) continue;
      const kind = hasAnswer ? 'with an answer' : 'without an answer';
      rows.push({ ...of, kind, ...summarise(some.map(({ result }) => result)) });
    }
    const kinds = [...Map.groupBy(answers, ({ kind }) => kind)].sort(([a], [b]) =>
      a < b ? -1 : 1,
    );
    for (const [kind, some] of kinds) {
      const edits = usual.filter((one) => one.answers.every((answer) => answer.kind === 'edit'));
      const numbers =
        kind === 'edit' ? withCost(edits) : summarise(some.map(({ result }) => result));
      rows.push({ ...of, kind, ...numbers });
    }
    const byParts = group.filter(isByParts);
    if (byParts.length > 0) {
      const not_applied = {};
      for (const { why } of byParts.flatMap((one) => one.answers)) {
        if (why) not_applied[why] = (not_applied[why] ?? 0) + 1;
      }
      rows.push({ ...of, kind: BY_PARTS, ...withCost(byParts), not_applied });
    }
  }
  return rows.map(({ weights: _, ...row }) => row);
}

/** What the checker found out about a view. Without it, nobody is asked about the view. */
function provenView(name, reports, set) {
  const entry = reports
    .filter(({ candidates }) => candidates)
    .flatMap(({ candidates }) => candidates)
    .filter((one) => one.view?.module.name === name)
    .find((one) => {
      const module = one.view.module;
      const now = identify(module.is_store ? { module: name } : { module: 'jsonl', view: name });
      return now.sha256 === module.sha256 && one.reports.some(({ size }) => size === set);
    });
  if (!entry) {
    throw new Error(
      `no report on the set ${set} of this view as it is now: ${name}. Run knowledge-check.mjs --view first`,
    );
  }
  const { status, share_of_values: share, fixed_words_approved: approved, module } = entry.view;
  if (status === 'failed') throw new Error(`the view ${name} failed in its report`);
  const part = status === 'partial' ? `partial, ${(share * 100).toFixed(1)} % of values` : status;
  const isExact = entry.reports.every(({ view }) => view?.exact_with_store);
  const proof = isExact ? `${part}, exact with store` : part;
  const reference = module.is_store ? { module: name } : { module: 'jsonl', view: name };
  const about = { proof, fixed_words_approved: approved };
  const source = { view_sha256: module.sha256, view_source: entry.source.status };
  return { name, about: { ...about, ...source }, reference };
}
/** What the checker found out about a chooser. One that is not built in needs a report. */
function provenChooser(name, reports, size) {
  const isOurs = Object.hasOwn(CHOOSERS, name);
  const digest = isOurs ? null : identify({ module: name }).sha256;
  const entry = reports
    .flatMap(({ choosers = [] }) => choosers)
    .filter((one) => one.name === name && one.source.sha256 === digest)
    .find((one) => !size || one.summary.sizes.includes(size));
  if (!entry && !isOurs) {
    throw new Error(
      `no report on the chooser ${name} as it is now${size ? `, on the size ${size}` : ''}. Run knowledge-choose.mjs first`,
    );
  }
  if (entry?.state === NOT_PASSED) throw new Error(`the chooser ${name} failed in its report`);
  return {
    chooser_sha256: digest,
    chooser_source: entry?.source.status ?? BUILT_IN,
    looks_known: entry?.summary.looks_known ?? null,
    reads_questions: entry?.source.reads_questions ?? false,
  };
}
/** Reads reports, and refuses those that another checker made. */
function readReports(paths) {
  return paths.map((path) => {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    const own = report.choosers ? chooserCheckerDigest() : checkerDigest();
    if (report.checker !== own) {
      throw new Error(`another checker made the report ${path}: run it again`);
    }
    return report;
  });
}

/** The texts of a view for all that is asked, from a process whose output is ignored. */
async function textsOf(reference, files, prompts, secret) {
  const folder = mkdtempSync(join(tmpdir(), 'knowledge-ask-'));
  for (const role of ['pack', 'use']) mkdirSync(join(folder, role));
  const driver = moduleDriver(reference, folder, { quiet: true });
  const texts = new Map();
  try {
    const file = await driver.open((await driver.pack(files)).value);
    const keyFor = ({ reader, chosen }, at) => JSON.stringify([reader, at, chosen?.[at]]);
    for (const prompt of prompts) {
      for (const at of prompt.views) {
        const key = keyFor(prompt, at);
        if (texts.has(key)) continue;
        const query = { reader: prompt.reader, history: true, at };
        if (prompt.chosen) query.ids = prompt.chosen[at];
        texts.set(key, (await driver.view(file, query)).value);
      }
    }
    return (prompt, at) => texts.get(keyFor(prompt, at));
  } catch (error) {
    throw secret ? new Error('the view failed') : error;
  } finally {
    driver.end();
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Lets the chooser choose for the one question of each prompt, at each of its moments. */
async function chooseFor(prompts, name, files, limit, phrasings, secret) {
  const asked = prompts.flatMap(({ reader, views, rewrite, questions: [{ text: question }] }) =>
    views.map((at) => {
      const searches = rewrite?.flatMap((one) => one.searches);
      return { reader, at, question, searches };
    }),
  );
  const names = await chosenBy(name, files, asked, limit, phrasings).catch((error) => {
    throw secret ? new Error('the chooser failed') : error;
  });
  for (const prompt of prompts) {
    prompt.chosen = Object.fromEntries(prompt.views.map((at) => [at, names.shift()]));
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      program: { type: 'string' },
      binary: { type: 'string' },
      model: { type: 'string', multiple: true, default: [] },
      view: { type: 'string', multiple: true, default: ['lines', 'prose'] },
      report: { type: 'string', multiple: true, default: [] },
      set: { type: 'string', default: 'core' },
      size: { type: 'string' },
      choose: { type: 'string' },
      limit: { type: 'string', default: '5' },
      rewrite: { type: 'string', default: '0' },
      words: { type: 'string', default: 'off' },
      phrasings: { type: 'string' },
      wording: { type: 'string', default: '1' },
      unseen: { type: 'boolean', default: false },
      prompts: { type: 'string' },
      seed: { type: 'string', default: '1' },
      preview: { type: 'boolean', default: false },
      'max-calls': { type: 'string' },
      out: { type: 'string' },
    },
  });
  const { program, model: models, preview, out } = values;
  checkProgram(program);
  if (models.length === 0) throw new Error('--model is missing');
  if (!['core', 'practice', 'unseen'].includes(values.set)) throw new Error('unknown --set');
  const secret = values.set === 'unseen';
  if (secret && !values.unseen)
    throw new Error('the unseen quiz is for the last test only: add --unseen');

  const seed = Number(values.seed);
  const limit = values.prompts === undefined ? Number.POSITIVE_INFINITY : Number(values.prompts);
  if (!isCount(seed) || !(limit >= 1)) throw new Error('--seed and --prompts take whole numbers');
  const { size = values.set, choose, wording } = values;
  const most = Number(values.limit);
  if (values.set !== 'core' && (size !== values.set || wording !== '1')) {
    throw new Error('--size and --wording go with the questions of the core');
  }
  if (!['1', '2'].includes(wording) || !(isCount(most) && most > 0)) {
    throw new Error('--wording is 1 or 2, and --limit a number from 1 on');
  }
  const rewrite = Number(values.rewrite);
  if (!isCount(rewrite)) throw new Error('--rewrite takes a whole number');
  if (!Object.hasOwn(WAYS, values.words)) throw new Error('--words is off, on or both');
  if (values.words !== 'off' && rewrite === 0) throw new Error('--words goes with --rewrite');
  const ways = rewrite > 0 ? WAYS[values.words] : [];
  if (!choose && (rewrite > 0 || values.phrasings)) {
    throw new Error('--rewrite and --phrasings go with --choose');
  }
  const quiz =
    values.set === 'core'
      ? { questions: readQuestions(), answers: readAnswers() }
      : buildQuiz(values.set);
  const answers = new Map(quiz.answers.map((answer) => [answer.id, answer]));
  const once = wording === '2' ? readRewordings() : quiz.questions;
  const questions = [...once, ...editsByParts(once)];
  const full = new Map(
    questions.map((question) => [
      question.id,
      { ...answers.get(firstId(question.id)), ...question },
    ]),
  );
  const prompts = makePrompts(questions, seed, choose ? 1 : PER_PROMPT).slice(0, limit);
  const { files, records } = buildSet(size);
  const isLeak = leakFinder(records, [...full.values()]);
  const chooser = choose && (Object.hasOwn(CHOOSERS, choose) ? choose : resolvePath(choose));
  const phrased = values.phrasings && readPhrasings(values.phrasings, records);
  const reports = readReports(values.report);
  const asked = {
    quiz_sha256: quizDigest(),
    ...{ size, chooser: chooser ?? null, limit: chooser ? most : null, wording, rewrite },
    words: values.words,
    phrasings: phrased?.sha256 ?? null,
    ...(chooser && provenChooser(chooser, reports, values.set === 'core' && size)),
  };
  const views = [...new Set(values.view)].map((name) =>
    provenView(Object.hasOwn(VIEWS, name) ? name : resolvePath(name), reports, size),
  );
  /** All that is sent to answer: it depends on the model when that writes the searches. */
  const makePlan = async () => {
    if (chooser) await chooseFor(prompts, chooser, files, most, phrased?.phrasings, secret);
    for (const view of views) view.text = await textsOf(view.reference, files, prompts, secret);
    return prompts.flatMap((prompt) => [
      { view: NO_TEXT, about: {}, prompt, text: writePrompt(prompt, seed, () => '') },
      ...views.map(({ name, about, text }) => ({
        view: name,
        about,
        prompt,
        text: writePrompt(prompt, seed, (at) => text(prompt, at)),
      })),
    ]);
  };
  /** The system prompt for searches. Two moments give the words of both. */
  const systemFor = ({ reader, views: moments }, from) => {
    if (from === 'own') return searchSystem(rewrite);
    const shown = moments.flatMap((at) => wordsShown(records, { reader, history: true, at }));
    return wordSystem(rewrite, [...new Set(shown)].sort());
  };
  const perPrompt = 1 + views.length + ways.length;
  const calls = prompts.length * perPrompt * models.length;
  const binary = values.binary ?? program;
  const about = {
    program,
    models,
    views: views.map(({ name, about }) => ({ name, ...about })),
    set: values.set,
    ...asked,
    phrasings_written_by: phrased?.written_by ?? null,
    systems_for_searches: Object.fromEntries(
      ways.map((from) => [
        from,
        from === 'own' ? searchSystem(rewrite) : wordSystem(rewrite, ['<words>']),
      ]),
    ),
    seed,
    prompts: prompts.length,
    questions: sum(prompts.map(({ questions }) => questions.length)),
    calls,
    system: SYSTEM,
    system_for_edits_by_parts: SYSTEM_BY_PARTS,
  };

  if (preview) {
    console.log(JSON.stringify(about, null, 2));
    const beside = mkdtempSync(join(tmpdir(), 'knowledge-ask-'));
    for (const model of models) {
      console.log(
        `\n${binary} ${PROGRAMS[program]
          .args({ model, beside, system: SYSTEM })
          .map((one) => JSON.stringify(one))
          .join(' ')}`,
      );
    }
    rmSync(beside, { recursive: true });
    const systems = prompts.flatMap((prompt) => ways.map((from) => systemFor(prompt, from)));
    for (const system of new Set(systems)) {
      console.log(`\n########## system prompt for searches\n${secret ? '(not shown)' : system}`);
    }
    if (rewrite > 0)
      console.log('\nThe texts below are chosen without searches: no model wrote any.');
    const plan = await makePlan();
    for (const { view, prompt, text } of plan) {
      const size = `${Buffer.byteLength(text)} bytes, sha256 ${sha256(text)}`;
      console.log(`\n########## prompt ${prompt.id}, view ${view}, ${size}`);
      console.log(secret ? '(not shown)' : text);
    }
    return;
  }

  const allowed = Number(values['max-calls']);
  if (!isCount(allowed)) throw new Error('a real run needs --max-calls; look at --preview first');
  if (calls > allowed)
    throw new Error(`this run needs ${calls} calls, and --max-calls allows ${allowed}`);
  if (!out) throw new Error('a real run needs --out');
  const version = spawnSync(binary, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? null;
  writeFileSync(out, `${JSON.stringify({ about: { ...about, version } })}\n`, { flag: 'wx' });

  const done = [];
  const failures = [];
  let stopped = null;
  let searched = 0;
  let plan = rewrite > 0 ? null : await makePlan();
  run: for (const model of models) {
    for (const prompt of prompts) prompt.rewrite = [];
    const wanted = prompts.flatMap((prompt) => ways.map((from) => ({ prompt, from })));
    for (const { prompt, from } of wanted) {
      const [{ id, text }] = prompt.questions;
      const head = { model, prompt: prompt.id, id, for: 'searches', from };
      try {
        const system = systemFor(prompt, from);
        const { reply, ...numbers } = await call({ binary, program, model, system }, `${text}\n`);
        const texts = readTexts(reply, rewrite);
        prompt.rewrite.push({ from, tokens: numbers.tokens, searches: texts ?? [] });
        const kept = secret ? {} : { reply, searches: texts ?? [] };
        appendFileSync(
          out,
          `${JSON.stringify({ ...head, json: texts !== null, ...numbers, ...kept })}\n`,
        );
      } catch (error) {
        stopped = { ...head, error: secret ? 'the program failed' : error.message };
        break run;
      }
      searched += 1;
      console.error(`${done.length + searched}/${calls} ${model} searches ${from} ${prompt.id}`);
    }
    if (rewrite > 0) plan = await makePlan();
    for (const { view, about: known, prompt, text } of plan) {
      const head = {
        ...{ model, view, ...known, asked, prompt: prompt.id, prompt_sha256: sha256(text) },
        ...(prompt.chosen && !secret && { chosen: prompt.chosen }),
      };
      let answer;
      try {
        const system = prompt.by_parts ? SYSTEM_BY_PARTS : SYSTEM;
        answer = await call({ binary, program, model, system }, text);
      } catch (error) {
        stopped = { ...head, error: secret ? 'the program failed' : error.message };
        break run;
      }
      const wanted = prompt.questions.map(({ id }) => full.get(id));
      const { inForce } = resolve(records, { reader: prompt.reader, at: prompt.views.at(-1) });
      const textOf = (entry) => inForce.find((record) => entryOf(record) === entry)?.text;
      const scored = scoreReply(wanted, answer.reply, textOf);
      const extra = notAsked(wanted, answer.reply).map((one) => ({
        ...one,
        leaked: isLeak(prompt, one.said),
      }));
      const read = readReply(answer.reply);
      const { reply, ...numbers } = answer;
      const line = {
        ...{ ...head, json: read !== null, fenced: read?.fenced ?? false, ...numbers },
        not_asked: secret ? extra.map(({ leaked }) => ({ leaked })) : extra,
      };
      const kept = secret
        ? {
            ...(!chooser && { reply_sha256: sha256(reply) }),
            answers: scored.map(({ said: _, ...rest }) => rest),
          }
        : { reply, answers: scored };
      const spent = view === NO_TEXT ? undefined : prompt.rewrite;
      done.push({ ...line, answers: scored, rewrite: spent });
      appendFileSync(out, `${JSON.stringify({ ...line, ...kept })}\n`);
      for (const { id, said } of extra.filter(({ leaked }) => leaked)) {
        const shown = secret ? {} : { id, said };
        failures.push({ model, view, kind: 'not asked', result: 'leaked', ...shown });
      }
      for (const [index, { id, kind, result, why, said }] of scored.entries()) {
        if (result === 'right' || view === NO_TEXT) continue;
        const { text: question, answers: accepted, forbidden } = wanted[index];
        const shown = secret ? {} : { question, accepted, forbidden, said };
        failures.push({ model, view, id, kind, result, ...(why && { why }), ...shown });
      }
      console.error(`${done.length + searched}/${calls} ${model} ${view} ${prompt.id}`);
    }
  }
  const summary = {
    summary: summariseCalls(done),
    failures,
    calls: done.length + searched,
    planned: calls,
    stopped,
  };
  appendFileSync(out, `${JSON.stringify(summary)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  if (stopped) process.exitCode = 1;
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
