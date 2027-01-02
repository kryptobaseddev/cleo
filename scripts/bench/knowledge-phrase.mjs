#!/usr/bin/env node
/**
 * Writes other wordings for the revisions of a set, for choosers (T16857).
 *
 * A model gets one revision at a time and nothing else: its title, its text and the quotes of its
 * proofs. It writes three questions in everyday words that it answers. It never sees the
 * questions of this set, nor another entry or revision. knowledge-choose.mjs says how a chooser
 * uses them: only those of a revision that the reader may see at that moment.
 *
 * Every revision is asked about, open proposals too, except withdrawals, those of an erased entry
 * and those without title and text. A reply that is no list gives no wordings.
 *
 * Usage: node scripts/bench/knowledge-phrase.mjs --program claude|kimi --model <name>
 *   [--size core|1000|3000|practice]   default: core
 *   --preview          print all that would be sent, and call nothing
 *   --max-calls <n>    needed for a real run, which does not start when it needs more
 *   --out <file>       needed for a real run: {"about": ..., "phrasings":
 *                      {"scope/id@revision": ["..."]}}. about says who wrote them, with
 *                      which prompt and at what cost. It is written at the end and never over another file. What there is when the program fails stands in
 *                      <file>.part, and the same command goes on from there
 *   [--binary <path>]  the program itself, when it is not on PATH
 * Prints the digest of the file, and the calls and tokens it took in all.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isMain } from '../lib/is-main.mjs';
import { call, checkProgram, readTexts } from './knowledge-ask.mjs';
import { buildSet, entryOf, keyOf, sha256 } from './knowledge-set.mjs';

const COUNT = 3;
const SYSTEM = `You get one note. Write ${COUNT} questions that it answers, as somebody would ask who has never seen it. Use everyday words and not those of the note. Do not answer them. Reply with one JSON list of ${COUNT} strings and nothing else.`;

/** What the model gets, for each revision by its name. */
export function notesOf(records) {
  const erased = new Set(records.filter(({ change }) => change === 'erase').map(entryOf));
  return records
    .filter((record) => record.change !== 'withdraw' && !erased.has(entryOf(record)))
    .filter(({ title, text }) => title || text)
    .map(({ title, text, evidence = [], ...record }) => {
      const quotes = evidence.map(({ source, quote }) => `${source}: ${quote}`);
      const note = `${[title, text, ...quotes].filter(Boolean).join('\n\n')}\n`;
      return { name: keyOf(record), note };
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
    : { about, phrasings: {}, spent: [], not_json: 0 };
  if (!before.spent || JSON.stringify(before.about) !== JSON.stringify(about)) {
    throw new Error(`${part} is of another run`);
  }
  const { phrasings } = before;
  const open = notes.filter(({ name }) => !Object.hasOwn(phrasings, name));
  const allowed = Number(values['max-calls'] ?? Number.NaN);
  if (!(open.length <= allowed)) {
    throw new Error(`this run needs ${open.length} calls: say so with --max-calls`);
  }
  const { spent } = before;
  let made = 0;
  for (const { name, note } of open) {
    try {
      const { reply, tokens } = await call(
        { binary: values.binary ?? program, program, model, system: SYSTEM },
        note,
      );
      const texts = readTexts(reply, COUNT);
      if (texts === null) before.not_json += 1;
      phrasings[name] = texts ?? [];
      spent.push(tokens);
    } catch (error) {
      writeFileSync(part, JSON.stringify(before));
      throw new Error(`stopped at ${name}, the rest is in ${part}: ${error.message}`);
    }
    made += 1;
    console.error(`${made}/${open.length} ${name}`);
  }
  const total = (field) =>
    spent.every(Boolean) ? spent.reduce((sum, tokens) => sum + tokens[field], 0) : null;
  const tokens = { input: total('input'), output: total('output') };
  const cost = { calls: spent.length, not_json: before.not_json, tokens };
  const content = `${JSON.stringify({ about: { ...about, ...cost }, phrasings }, null, 2)}\n`;
  writeFileSync(out, content, { flag: 'wx' });
  rmSync(part, { force: true });
  const revisions = notes.length;
  const digest = sha256(Buffer.from(content));
  console.log(
    JSON.stringify({
      ...about,
      sha256: digest,
      revisions,
      ...cost,
    }),
  );
}

if (isMain(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
