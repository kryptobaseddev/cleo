#!/usr/bin/env node
/**
 * Writes other wordings for the entries of a set, for choosers (T16857).
 *
 * A model gets one entry at a time and nothing else: its title, its text and the quotes of its
 * proofs. It writes three questions in everyday words that the entry answers. It never sees
 * the questions of this set, nor another entry. knowledge-choose.mjs says how a chooser uses
 * them, and that those of a hidden entry must not help.
 *
 * Asked about is the revision in force, or the newest one of an entry that is not. An erased entry
 * and one without title and text are left out. A reply that is no list gives no wordings.
 *
 * Usage: node scripts/bench/knowledge-phrase.mjs --program claude|kimi --model <name>
 *   [--size core|1000|3000|practice]   default: core
 *   --preview          print all that would be sent, and call nothing
 *   --max-calls <n>    needed for a real run, which does not start when it needs more
 *   --out <file>       needed for a real run: {"scope/id": ["..."]}. It is written at the end and
 *                      never over another file. What there is when the program fails stands in
 *                      <file>.part, and the same command goes on from there
 *   [--binary <path>]  the program itself, when it is not on PATH
 * Prints the digest of the file, and the calls and tokens of this run.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isMain } from '../lib/is-main.mjs';
import { call, checkProgram, readTexts } from './knowledge-ask.mjs';
import { buildSet, entryOf, LATEST, resolve, sha256 } from './knowledge-set.mjs';

const COUNT = 3;
const SYSTEM = `You get one note. Write ${COUNT} questions that it answers, as somebody would ask who has never seen it. Use everyday words and not those of the note. Do not answer them. Reply with one JSON list of ${COUNT} strings and nothing else.`;

/** What the model gets, for each entry by its name. */
export function notesOf(records) {
  const { inForce, old } = resolve(records, { reader: 'admin', at: LATEST });
  const newest = old.toSorted((a, b) => a.revision - b.revision);
  const erased = new Set(records.filter(({ change }) => change === 'erase').map(entryOf));
  const shown = new Map([...newest, ...inForce].map((record) => [entryOf(record), record]));
  return [...shown]
    .filter(([name, { title, text }]) => !erased.has(name) && (title || text))
    .map(([name, { title, text, evidence = [] }]) => {
      const quotes = evidence.map(({ source, quote }) => `${source}: ${quote}`);
      return { name, note: `${[title, text, ...quotes].filter(Boolean).join('\n\n')}\n` };
    });
}

async function main() {
  const { values } = parseArgs({
    options: {
      program: { type: 'string' },
      binary: { type: 'string' },
      model: { type: 'string' },
      size: { type: 'string', default: 'core' },
      preview: { type: 'boolean', default: false },
      'max-calls': { type: 'string' },
      out: { type: 'string' },
    },
  });
  const { program, model, size, out } = values;
  checkProgram(program);
  if (!model) throw new Error('--model is missing');
  if (size === 'unseen') throw new Error('nobody writes about the unseen set');
  const about = { program, model, size, system: SYSTEM };
  const notes = notesOf(buildSet(size).records);
  if (values.preview) {
    console.log(JSON.stringify({ ...about, calls: notes.length }, null, 2));
    for (const { name, note } of notes) console.log(`\n########## ${name}\n${note}`);
    return;
  }
  if (!out) throw new Error('a real run needs --out');
  if (existsSync(out)) throw new Error(`${out} is there already`);
  const part = `${out}.part`;
  const before = existsSync(part)
    ? JSON.parse(readFileSync(part, 'utf8'))
    : { about, phrasings: {} };
  if (JSON.stringify(before.about) !== JSON.stringify(about)) {
    throw new Error(`${part} is of another run`);
  }
  const { phrasings } = before;
  const open = notes.filter(({ name }) => !Object.hasOwn(phrasings, name));
  const allowed = Number(values['max-calls'] ?? Number.NaN);
  if (!(open.length <= allowed)) {
    throw new Error(`this run needs ${open.length} calls: say so with --max-calls`);
  }
  const spent = [];
  let notJson = 0;
  for (const { name, note } of open) {
    try {
      const { reply, tokens } = await call(
        { binary: values.binary ?? program, program, model, system: SYSTEM },
        note,
      );
      const texts = readTexts(reply, COUNT);
      if (texts === null) notJson += 1;
      phrasings[name] = texts ?? [];
      spent.push(tokens);
    } catch (error) {
      writeFileSync(part, JSON.stringify(before));
      throw new Error(`stopped at ${name}, the rest is in ${part}: ${error.message}`);
    }
    console.error(`${spent.length}/${open.length} ${name}`);
  }
  const content = `${JSON.stringify(phrasings, null, 2)}\n`;
  writeFileSync(out, content, { flag: 'wx' });
  rmSync(part, { force: true });
  const total = (field) =>
    spent.every(Boolean) ? spent.reduce((sum, tokens) => sum + tokens[field], 0) : null;
  const tokens = { input: total('input'), output: total('output') };
  const entries = notes.length;
  const digest = sha256(Buffer.from(content));
  console.log(
    JSON.stringify({
      ...about,
      sha256: digest,
      entries,
      calls: spent.length,
      not_json: notJson,
      tokens,
    }),
  );
}

if (isMain(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
