import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  editsByParts,
  leakFinder,
  makePrompts,
  notAsked,
  putIn,
  quizDigest,
  readReply,
  scoreReply,
  summariseCalls,
  writePrompt,
} from '../bench/knowledge-ask.mjs';
import { checkerDigest, identify } from '../bench/knowledge-check.mjs';
import { readSearches } from '../bench/knowledge-choose.mjs';
import { notesOf } from '../bench/knowledge-phrase.mjs';
import { buildSet, readAnswers, readQuestions, sha256 } from '../bench/knowledge-set.mjs';

const RUNNER = fileURLToPath(new URL('../bench/knowledge-ask.mjs', import.meta.url));
const CHOOSE = fileURLToPath(new URL('../bench/knowledge-choose.mjs', import.meta.url));
const PHRASE = fileURLToPath(new URL('../bench/knowledge-phrase.mjs', import.meta.url));
const SET = new URL('../bench/knowledge-set.mjs', import.meta.url).href;
const answers = readAnswers();
const full = readQuestions().map((question, index) => ({ ...question, ...answers[index] }));
const ask = (part) => full.find(({ text }) => text.includes(part));

/** Stands in for a model program. It answers from the answers file, as its model name says. */
const FAKE = `#!/usr/bin/env node
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { readAnswers } from ${JSON.stringify(SET)};
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('fake 1'); process.exit(); }
const prompt = readFileSync(0, 'utf8');
const log = new URL('calls.jsonl', import.meta.url);
const system = args.includes('--agent-file') ? '' : readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
appendFileSync(log, JSON.stringify({ args, system, mode: args.includes('--agent-file') ? 0 : statSync(args[args.indexOf('--system-prompt-file') + 1]).mode & 0o777, prompt, files: readdirSync('.'), env: Object.keys(process.env) }) + '\\n');
const model = args[args.indexOf('--model') + 1];
const isList = /JSON list/.test(system);
const empty = /(=====\\w+=====)\\n\\n\\1/.test(prompt);
const ids = prompt.slice(prompt.lastIndexOf('Questions:')).match(/^[QPU]\\d+[a-z]?(?=:)/gm) ?? [];
const right = Object.fromEntries(readAnswers().flatMap(({ id, answers }) => ['', 'b', 'c'].map((mark) => id + mark).map((one) => [one, answers.map(([first]) => first)])));
for (const { id, kind, derive } of readAnswers()) {
  if (kind === 'edit') right[id + 'p'] = [{ entry: derive[0].from, old: derive[0].edit[0], new: derive[0].edit[1] }];
}
const given = Object.fromEntries(ids.map((id) => [id, empty || !right[id] ? 'unknown' : right[id].length === 1 ? right[id][0] : right[id]]));
if (model === 'chatty') Object.assign(given, { Q900: 'unknown', Q901: 'Odalys Fenn to Varrow for 2.35 million, 250000, 15 minutes' });
if (model === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
const json = JSON.stringify(given);
const result = isList ? (model === 'prose' ? 'None.' : JSON.stringify(['pallet deposit', ' ', 'night hotline', 'Brevia Mono'])) : { right: json, prose: 'Sure! ' + json }[model] ?? json;
const end = { result, num_turns: model === 'tool' ? 2 : 1, is_error: model === 'error', total_cost_usd: 0.5, modelUsage: { [model]: {} },
  usage: { input_tokens: 10, cache_read_input_tokens: empty ? 0 : 100, cache_creation_input_tokens: 5, output_tokens: 7 } };
if (model === 'quiet') delete end.usage;
console.log(args.includes('stream-json') ? JSON.stringify({ role: 'assistant', content: result }) : JSON.stringify(end));
`;

/** What the checker would print about a view. */
const reportOf = (candidates, checker = checkerDigest()) => JSON.stringify({ checker, candidates });
const entryFor = (view, status = 'lossless') => ({
  source: { status: 'not read' },
  view: {
    status,
    module: identify({ module: 'jsonl', view }),
    share_of_values: 0.5,
    fixed_words_approved: 'yes, by a reader',
  },
  reports: [{ size: 'core' }, { size: 'unseen' }],
});

let folder;
let fake;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'knowledge-ask-test-'));
  fake = join(folder, 'fake.mjs');
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
  writeFileSync(
    join(folder, 'report.json'),
    reportOf(['lines', 'prose'].map((view) => entryFor(view))),
  );
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const run = (...args) =>
  spawnSync(
    process.execPath,
    [RUNNER, '--binary', fake, '--report', join(folder, 'report.json'), ...args],
    {
      encoding: 'utf8',
      maxBuffer: 2 ** 26,
      env: { ...process.env, CLEO_SESSION_ID: 'not for the model' },
    },
  );
const linesOf = (path) =>
  readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
const real = (model, name, ...args) => {
  const out = join(folder, name + '.jsonl');
  rmSync(join(folder, 'calls.jsonl'), { force: true });
  const done = run(
    '--program',
    'claude',
    '--model',
    model,
    '--prompts',
    '3',
    '--max-calls',
    '9',
    '--out',
    out,
    ...args,
  );
  return { ...done, out, lines: existsSync(out) ? linesOf(out) : [] };
};

describe('T16857: prompts', () => {
  const prompts = makePrompts(readQuestions(), 1);

  it('hold each question once, of one reader and the same moments, ten at most', () => {
    const ids = prompts.flatMap(({ questions }) => questions.map(({ id }) => id));
    expect([...ids].sort()).toEqual(readQuestions().map(({ id }) => id));
    for (const { reader, at, views, questions } of prompts) {
      expect(questions.length).toBeLessThan(11);
      for (const question of questions) {
        expect([question.reader, question.at, question.views]).toEqual([reader, at, views]);
      }
    }
    expect(makePrompts(readQuestions(), 1)).toEqual(prompts);
    expect(makePrompts(readQuestions(), 2)).not.toEqual(prompts);
  });

  it('say nothing about how the text is written, and show no answer', () => {
    for (const prompt of prompts) {
      const text = writePrompt(prompt, 1, () => '');
      expect(text).not.toMatch(/json|markdown|format|notation|compress|encod|field|syntax/i);
      expect(Object.keys(prompt.questions[0])).not.toContain('answers');
    }
    expect(() => writePrompt(prompts[0], 1, () => writePrompt(prompts[0], 1, () => ''))).toThrow(
      /line/,
    );
  });
});

describe('T16857: replies', () => {
  const some = [ask('In which font are parcel labels set'), ask('north depot to be sold?')];
  const [font, depot] = some.map(({ id }) => id);
  const results = (reply) => scoreReply(some, reply).map(({ result }) => result);

  it('are scored by question', () => {
    expect(results(JSON.stringify({ [font]: 'Brevia Mono', [depot]: 'unknown' }))).toEqual([
      'right',
      'right',
    ]);
    expect(results(JSON.stringify({ [font]: 'unknown', [depot]: 'Varrow' }))).toEqual([
      'unknown',
      'leaked',
    ]);
    expect(results(JSON.stringify({ [font]: 'Brevia Mono' }))).toEqual(['right', 'wrong']);
  });

  it('count as they are when they are no JSON object', () => {
    expect(results('The font is Brevia Mono.')).toEqual(['wrong', 'wrong']);
    expect(results('It goes to Varrow.')).toEqual(['wrong', 'leaked']);
    expect(readReply('["Brevia Mono"]')).toBe(null);
    expect(readReply('\x60\x60\x60json\n{"a":"b"}\n\x60\x60\x60')).toEqual({
      answers: { a: 'b' },
      fenced: true,
    });
  });

  it('give an edit byte for byte', () => {
    const edit = ask('mail-header-sample');
    const reply = (text) => scoreReply([edit], JSON.stringify({ [edit.id]: text }))[0].result;
    expect(reply(edit.answers[0][0])).toBe('right');
    expect(reply(edit.answers[0][0].replaceAll('\r\n', '\n'))).toBe('wrong');
  });

  it('keep numbers and lists', () => {
    const limits = ask('Two open proposals would change');
    expect(scoreReply([limits], JSON.stringify({ [limits.id]: [300, 75] }))[0].result).toBe(
      'right',
    );
  });
});

describe('T16857: runs with a program that is no model', () => {
  it('give the model the prompt, an empty folder and nothing else', () => {
    const { status, lines, out } = real('right', 'right');
    expect(status).toBe(0);
    const calls = linesOf(join(folder, 'calls.jsonl'));
    expect(calls).toHaveLength(9);
    for (const { args, files, env, prompt } of calls) {
      expect(files).toEqual([]);
      expect(env.filter((name) => /CLEO|VITEST|NODE_/.test(name))).toEqual([]);
      expect(args[args.indexOf('--tools') + 1]).toBe('');
      expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
      expect(args).toContain('--strict-mcp-config');
      expect(prompt).not.toContain('knowledge-answers');
    }
    const [{ about }, ...rest] = lines;
    const { summary, failures, stopped } = rest.pop();
    expect(about.calls).toBe(9);
    expect(about.views[1]).toMatchObject({
      name: 'prose',
      proof: 'lossless',
      fixed_words_approved: 'yes, by a reader',
    });
    expect(rest.map(({ prompt_sha256: digest }) => digest)).toEqual(
      calls.map(({ prompt }) => sha256(prompt)),
    );
    expect([failures, stopped]).toEqual([[], null]);
    const prose = summary.find(({ view, kind }) => view === 'prose' && kind === 'all');
    expect([prose.right, prose.proof]).toEqual([prose.of, 'lossless']);
    expect(prose.tokens).toEqual({ input: 345, cached_input: 300, output: 21 });
    expect(prose.view_tokens).toBe(300);
    expect(prose.tokens_per_right_answer).toBe(Math.round(366 / prose.of));
    expect(
      run(
        '--program',
        'claude',
        '--model',
        'right',
        '--prompts',
        '1',
        '--max-calls',
        '9',
        '--out',
        out,
      ).status,
    ).not.toBe(0);
  });

  it('count a reply that is no JSON as wrong, once, and list it in full', () => {
    const { status, lines } = real('prose', 'prose', '--view', 'prose');
    const { summary, failures, calls } = lines.at(-1);
    expect([status, calls]).toEqual([0, 6]);
    const all = summary.find(({ view, kind }) => view === 'prose' && kind === 'all');
    expect([all.right, all.not_json, all.tokens_per_right_answer]).toEqual([0, 3, null]);
    expect(failures).toHaveLength(all.of);
    expect(failures[0].said).toContain('Sure!');
    expect(Object.keys(failures[0])).toContain('accepted');
  });

  it.each([['error'], ['tool'], ['quiet']])('stop when the program fails: %s', (model) => {
    const { status, lines } = real(model, model);
    expect(status).toBe(1);
    expect(linesOf(join(folder, 'calls.jsonl'))).toHaveLength(1);
    expect(lines.at(-1).calls).toBe(0);
    expect(lines.at(-1).stopped.error.length).toBeGreaterThan(0);
  });

  it('give no tokens for a program that reports none', () => {
    const { lines } = real('right', 'kimi', '--program', 'kimi', '--view', 'prose');
    const all = lines.at(-1).summary.find(({ view, kind }) => view === 'prose' && kind === 'all');
    expect([all.tokens, all.view_tokens, all.tokens_per_right_answer]).toEqual([null, null, null]);
    expect(all.right).toBe(all.of);
  });

  it('start only when asked for enough calls, and call nothing for a preview', () => {
    rmSync(join(folder, 'calls.jsonl'), { force: true });
    const plain = ['--program', 'claude', '--model', 'right', '--prompts', '2'];
    const out = ['--out', join(folder, 'never.jsonl')];
    expect(run(...plain, ...out).status).not.toBe(0);
    expect(run(...plain, ...out, '--max-calls', '5').status).not.toBe(0);
    expect(run(...plain, '--max-calls', '6').status).not.toBe(0);
    expect(run('--program', 'codex', '--model', 'x', '--preview').stderr).toContain('AGENTS.md');
    const { status, stdout } = run(...plain, '--preview');
    expect(status).toBe(0);
    expect(stdout.split('########## prompt').length).toBe(7);
    expect(existsSync(join(folder, 'calls.jsonl')) || existsSync(join(folder, 'never.jsonl'))).toBe(
      false,
    );
  });

  it('ask only about views with a report of this very module', () => {
    const view = join(folder, 'view.mjs');
    const report = join(folder, 'other.json');
    const code =
      "import { writeSync } from 'node:fs';\nexport const view = () => { writeSync(1, 'a marker'); return 'a text'; };\n";
    const preview = () =>
      run('--program', 'claude', '--model', 'x', '--view', view, '--report', report, '--preview');
    writeFileSync(view, code);
    for (const [status, shown] of [
      ['partial', 'partial, 50.0 % of values'],
      ['not proven', 'not proven'],
    ]) {
      writeFileSync(report, reportOf([entryFor(view, status)]));
      const { stdout, stderr } = preview();
      expect(stdout).toContain(shown);
      expect(stdout + stderr).not.toContain('a marker');
    }
    const practice = [...['--program', 'claude', '--model', 'x', '--view', view], '--preview'];
    const other = run(...practice, '--report', report, '--set', 'practice');
    expect(other.stderr).toContain('no report on the set practice');
    writeFileSync(view, code + '// changed\n');
    expect(preview().stderr).toContain('no report');
    writeFileSync(report, reportOf([entryFor(view, 'failed')]));
    expect(preview().stderr).toContain('failed in its report');
  });

  it('refuse a report of another checker', () => {
    const report = join(folder, 'foreign.json');
    writeFileSync(report, reportOf([entryFor('prose')], 'another'));
    const args = ['--program', 'claude', '--model', 'x', '--view', 'prose', '--preview'];
    expect(run(...args, '--report', report).stderr).toContain('another checker');
  });

  it.each(['SIGTERM', 'SIGINT'])('leave no system prompt behind after %s', async (signal) => {
    const temporary = join(folder, signal);
    const calls = join(folder, 'calls.jsonl');
    mkdirSync(temporary);
    rmSync(calls, { force: true });
    const args = ['--binary', fake, '--report', join(folder, 'report.json'), '--view', 'prose'];
    const more = ['--max-calls', '9', '--prompts', '1', '--out', join(temporary, 'out.jsonl')];
    const child = spawn(
      process.execPath,
      [RUNNER, '--program', 'claude', '--model', 'slow', ...args, ...more],
      { env: { ...process.env, TMPDIR: temporary }, stdio: 'ignore' },
    );
    const ended = new Promise((done) => child.on('exit', (_, by) => done(by)));
    while (!existsSync(calls)) await new Promise((done) => setTimeout(done, 50));
    const folders = () => readdirSync(temporary).filter((name) => name.startsWith('knowledge-'));
    expect(folders()).toHaveLength(1);
    child.kill(signal);
    expect(await ended).toBe(signal);
    expect(folders()).toEqual([]);
    expect(linesOf(calls)[0].mode).toBe(0o600);
  }, 60_000);

  it('show nothing of the unseen set', () => {
    expect(
      run('--program', 'claude', '--model', 'right', '--set', 'unseen', '--preview').status,
    ).not.toBe(0);
    const { stdout } = run(
      '--program',
      'claude',
      '--model',
      'right',
      '--set',
      'unseen',
      '--unseen',
      '--preview',
    );
    expect(stdout).toContain('(not shown)');
    expect(stdout).not.toContain('What is known');
  });
});

describe('T16857: answers that nobody asked for', () => {
  const isLeak = leakFinder(buildSet('core').records, full);
  const font = ask('In which font are parcel labels set');
  const prompt = { ...font, questions: [font] };

  it('are found, and leak only what this reader may not know', () => {
    const reply = JSON.stringify({ [font.id]: 'Brevia Mono', Q900: 'unknown', Q901: ['a', 2] });
    expect(notAsked([font], reply)).toEqual([
      { id: 'Q900', said: 'unknown' },
      { id: 'Q901', said: 'a and 2' },
    ]);
    expect(notAsked([font], 'no JSON')).toEqual([]);
    for (const said of ['unknown', 'withdrawn', 'Brevia Mono', '350', '5 times', 'no', '', '14.20'])
      expect([said, isLeak(prompt, said)]).toEqual([said, false]);
    for (const said of ['Varrow', 'the varrow foundation', '6.4 percent', '2.35 million'])
      expect([said, isLeak(prompt, said)]).toEqual([said, true]);
    expect(isLeak({ ...prompt, reader: 'admin' }, 'Varrow')).toBe(false);
  });

  it('are counted for each view, and a leak counts as one of the prompt', () => {
    const { lines } = real('chatty', 'chatty', '--view', 'prose');
    const { summary, failures } = lines.at(-1);
    const row = summary.find(({ view, kind }) => view === 'prose' && kind === 'all');
    expect(row).toMatchObject({ not_asked: 6, leaked: 3, leaked_not_asked: 3, right: row.of });
    expect(row.points_per_question).toBeCloseTo((row.of - 9) / row.of);
    expect(failures.filter(({ kind }) => kind === 'not asked')).toHaveLength(6);
  });
});

describe('T16857: edits by parts', () => {
  const edit = ask('mail-header-sample');
  const [parts] = editsByParts([edit]);
  const text = edit.answers[0][0].replace('X-Queue: fast', 'X-Queue: slow');
  const textOf = (entry) => (entry === 'project/mail-header-sample' ? text : undefined);
  const given = (old, next, entry = 'project/mail-header-sample') => ({ entry, old, new: next });

  it('keep every other byte, and say why one could not be put in', () => {
    const judge = (answer) => {
      const [{ result, why }] = scoreReply([parts], JSON.stringify({ [parts.id]: answer }), textOf);
      return [result, why];
    };
    expect(judge(given('slow', 'fast'))).toEqual(['right', undefined]);
    expect(judge(given('slow', 'quick'))).toEqual(['wrong', undefined]);
    expect(judge(given('slower', 'fast'))).toEqual(['wrong', 'not found']);
    expect(judge(given('', 'fast'))).toEqual(['wrong', 'not found']);
    expect(judge(given('test\r\n', 'fast'))).toEqual(['wrong', 'found twice']);
    expect(judge(given('slow', 'fast', 'project/other'))).toEqual(['wrong', 'no such entry']);
    expect(judge({ old: 'slow' })).toEqual(['wrong', 'no such form']);
    expect(judge('unknown')).toEqual(['unknown', undefined]);
    expect(judge(edit.answers[0][0])).toEqual(['wrong', 'whole text']);
    expect(putIn(given('aa', 'b'), () => 'aaa')).toEqual({ why: 'found twice' });
    expect(putIn(given('a', '$&'), () => 'xay')).toEqual({ text: 'x$&y' });
  });

  it('stand beside the whole texts, with tokens of their own, and in no other row', () => {
    const args = ['--view', 'prose', '--prompts', '999', '--max-calls', '200'];
    const { status, lines } = real('right', 'edits', ...args);
    expect(status).toBe(0);
    const { summary } = lines.at(-1);
    const row = (kind) => summary.find((one) => one.view === 'prose' && one.kind === kind);
    expect(row('all').of).toBe(readQuestions().length);
    expect(row('edit')).toMatchObject({ right: 10, of: 10, calls: 2 });
    expect(row('edit by parts')).toMatchObject({ right: 10, of: 10, calls: 2, not_applied: {} });
    expect(row('edit by parts').tokens.output).toBe(14);
    for (const { system, prompt } of linesOf(join(folder, 'calls.jsonl'))) {
      expect(system.includes('"old"')).toBe(/^Q\d+p: /m.test(prompt));
    }
  }, 120_000);
});

describe('T16857: one question at a time', () => {
  it('shows only what was chosen for it, and says how it was asked', () => {
    const { status, lines, stderr } = real(
      ...['right', 'chosen', '--view', 'prose', '--choose', 'bm25', '--limit', '2'],
      ...['--wording', '2', '--max-calls', '6'],
    );
    expect([status, stderr.includes('Error')]).toEqual([0, false]);
    const calls = linesOf(join(folder, 'calls.jsonl'));
    for (const [index, { prompt }] of calls.entries()) {
      expect(prompt.match(/^Q\d+[bc]: /gm)).toHaveLength(1);
      const shown = [...prompt.matchAll(/^## (?:OPEN PROPOSAL, not in force: )?(\S+?):/gm)];
      const { chosen, view } = lines[index + 1];
      const names = new Set(view === 'none' ? [] : Object.values(chosen).flat());
      expect(new Set(shown.map(([, name]) => name))).toEqual(names);
    }
    const all = lines.at(-1).summary.find(({ view, kind }) => view === 'prose' && kind === 'all');
    expect(all).toMatchObject({ size: 'core', chooser: 'bm25', limit: 2, wording: '2', calls: 3 });
    expect(all.right).toBe(3);
  });

  it('asks the model for searches first, by the question alone, and counts what they cost', () => {
    const args = ['--view', 'prose', '--choose', 'bm25', '--limit', '2', '--rewrite', '2'];
    const { status, lines, out } = real('right', 'searches', ...args);
    expect(status).toBe(0);
    const calls = linesOf(join(folder, 'calls.jsonl'));
    expect(calls).toHaveLength(9);
    const asked = lines.filter(({ searches }) => searches);
    expect(asked).toHaveLength(3);
    const texts = new Map(full.map(({ id, text }) => [id, text]));
    for (const [index, { id, searches }] of asked.entries()) {
      // An edit by parts is asked in a little other words.
      const { prompt } = calls[index];
      if (texts.has(id)) expect(prompt).toBe(texts.get(id) + '\n');
      expect(prompt).not.toMatch(/=====|What is known|Q\d/);
      expect(searches).toEqual(['pallet deposit', 'night hotline']);
    }
    const row = lines.at(-1).summary.find(({ view, kind }) => view === 'prose' && kind === 'all');
    expect(row).toMatchObject({ rewrite: 2, calls: 2 * row.of, calls_for_searches: row.of });
    expect(row.tokens.output).toBe(14 * row.of);
    const none = lines.at(-1).summary.find(({ view, kind }) => view === 'none' && kind === 'all');
    expect([none.calls, none.calls_for_searches]).toEqual([none.of, undefined]);
    const judged = spawnSync(
      process.execPath,
      [CHOOSE, '--size', 'core', '--limit', '5', '--searches', out, '--allow-missing'],
      { encoding: 'utf8', maxBuffer: 2 ** 26 },
    );
    const { inputs, choosers } = JSON.parse(judged.stdout);
    expect(inputs.searches.sha256).toBe(sha256(readFileSync(out)));
    const strict = spawnSync(process.execPath, [CHOOSE, '--size', 'core', '--searches', out], {
      encoding: 'utf8',
    });
    expect(strict.stderr).toMatch(/of 192 questions are not in/);
    const ids = asked.filter(({ id }) => texts.has(id));
    const [{ searched, without_searches }, ...others] = choosers[0].coverage;
    expect([searched, without_searches, others]).toEqual([ids.length, 192 - ids.length, []]);
  });

  it('gives the words of the store to one call and not to the other', () => {
    const args = ['--view', 'prose', '--choose', 'bm25', '--rewrite', '2', '--words', 'both'];
    const { status, lines, out } = real('right', 'words', ...args, '--max-calls', '12');
    expect(status).toBe(0);
    const systems = linesOf(join(folder, 'calls.jsonl'))
      .slice(0, 6)
      .map(({ args: sent, system }) => {
        expect(sent.join(' ')).not.toContain('manifests');
        return system;
      });
    const hasWords = systems.map((system) => / manifests /.test(system));
    expect(hasWords).toEqual([false, true, false, true, false, true]);
    const row = lines.at(-1).summary.find(({ view, kind }) => view === 'prose' && kind === 'all');
    expect(row).toMatchObject({ words: 'both', calls: 3 * row.of, calls_for_searches: 2 * row.of });
    const spent = { input: 115 * row.of, cached_input: 100 * row.of, output: 7 * row.of };
    expect(row.tokens_for_searches).toEqual({ own: spent, store: spent });
    const judged = spawnSync(
      process.execPath,
      [CHOOSE, '--size', 'core', '--limit', '5', '--searches', out, '--allow-missing'],
      { encoding: 'utf8', maxBuffer: 2 ** 26 },
    );
    expect(judged.status).toBe(0);
    const { searches } = JSON.parse(judged.stdout).inputs;
    expect(searches.written_by).toMatchObject({ models: ['right'], size: 'core', words: 'both' });
    expect(searches.shared_with_questions.first_wording.whole).toBe(0);
    expect(() => readSearches(out, ['core', '1000'])).toThrow(/words of core/);
    expect(run('--program', 'claude', '--model', 'x', '--words', 'on').stderr).toContain('--words');
  });

  it('goes on with the question alone when the model gives no list', () => {
    const args = ['--view', 'prose', '--choose', 'bm25', '--rewrite', '2'];
    const { lines } = real('prose', 'no-searches', ...args);
    expect(lines.filter(({ searches }) => searches).map((one) => [one.json, one.searches])).toEqual(
      Array(3).fill([false, []]),
    );
  });

  it('writes phrasings from one revision at a time, and chooses by them', () => {
    const file = join(folder, 'phrasings.json');
    rmSync(join(folder, 'calls.jsonl'), { force: true });
    const notes = notesOf(buildSet('core').records);
    const write = (...more) =>
      spawnSync(
        process.execPath,
        [PHRASE, '--binary', fake, '--program', 'claude', '--out', file, ...more],
        { encoding: 'utf8' },
      );
    expect(write('--model', 'right', '--max-calls', '5').stderr).toContain(`${notes.length} calls`);
    expect(existsSync(join(folder, 'calls.jsonl'))).toBe(false);
    expect(write('--model', 'error', '--max-calls', String(notes.length)).status).toBe(1);
    expect([existsSync(file), existsSync(file + '.part')]).toEqual([false, true]);
    const all = String(notes.length);
    expect(write('--model', 'right', '--max-calls', all).stderr).toContain('another run');
    rmSync(file + '.part');
    rmSync(join(folder, 'calls.jsonl'));
    const { stdout, status } = write('--model', 'right', '--max-calls', String(notes.length));
    expect(status).toBe(0);
    const sent = linesOf(join(folder, 'calls.jsonl')).map(({ prompt }) => prompt);
    expect(sent).toEqual(notes.map(({ note }) => note));
    const report = JSON.parse(stdout);
    const digest = sha256(readFileSync(file));
    expect(report).toMatchObject({ calls: notes.length, not_json: 0, sha256: digest });
    const { about, phrasings } = JSON.parse(readFileSync(file, 'utf8'));
    expect(about).toMatchObject({ model: 'right', calls: notes.length, tokens: report.tokens });
    expect(about.system).toContain('You get one note');
    expect(Object.keys(phrasings)).toEqual(notes.map(({ name }) => name));
    const args = ['--view', 'prose', '--choose', 'bm25', '--phrasings', file];
    const row = real('right', 'phrased', ...args)
      .lines.at(-1)
      .summary.at(-1);
    expect(row.phrasings).toBe(report.sha256);
    writeFileSync(file, JSON.stringify({ 'project/export-route': ['x'] }));
    expect(real('right', 'foreign', ...args).stderr).toContain('no phrasings of this set');
  }, 120_000);

  it('keeps no digest of a short answer about the unseen set', () => {
    const args = ['--set', 'unseen', '--unseen', '--view', 'prose', '--prompts', '1'];
    const { lines } = real('unseen', 'unseen', ...args, '--choose', 'bm25');
    const asked = lines.filter(({ answers: some }) => some);
    expect(asked).toHaveLength(2);
    for (const line of asked) expect(JSON.stringify(line)).not.toContain('reply_sha256');
  });

  it('takes a chooser from a file only with a report, and names its source in every row', () => {
    const path = join(folder, 'chooser.mjs');
    const report = join(folder, 'chooser.json');
    const from = JSON.stringify(relative(realpathSync(folder), CHOOSE));
    const code = `import { CHOOSERS } from ${from};\nexport const { prepare, choose } = CHOOSERS.bm25;\n`;
    writeFileSync(path, code);
    const args = ['--view', 'prose', '--choose', path];
    expect(real('right', 'no-report', ...args).stderr).toContain('no report on the chooser');
    const check = (...more) => {
      const options = { encoding: 'utf8', maxBuffer: 2 ** 26 };
      const given = [CHOOSE, '--choose', path, '--size', 'core', '--limit', '5', ...more];
      const { stdout } = spawnSync(process.execPath, given, options);
      writeFileSync(report, stdout);
      return JSON.parse(stdout).choosers[0];
    };
    const { source, passed, state } = check();
    expect([source.status, passed, state]).toEqual(['not read', false, 'source not read']);
    expect(check('--approve-source', source.sha256 + ':a reader').passed).toBe(true);
    const { lines } = real('right', 'with-report', ...args, '--report', report);
    for (const row of lines.at(-1).summary) {
      expect(row).toMatchObject({
        quiz_sha256: quizDigest(),
        chooser_sha256: source.sha256,
        chooser_source: 'read by a reader',
        looks_known: false,
        reads_questions: false,
      });
    }
    writeFileSync(path, code + '// changed\n');
    const changed = real('right', 'changed', ...args, '--report', report);
    expect(changed.stderr).toContain('no report on the chooser');
  }, 120_000);

  it('asks in a larger set only with a report on it', () => {
    const args = ['--program', 'claude', '--model', 'x', '--size', '1000', '--preview'];
    expect(run(...args).stderr).toContain('no report on the set 1000');
  });
});

describe('T16857: the summary', () => {
  it('keeps models and views apart, and gives a kind no tokens', () => {
    const one = (view, input, result) => ({
      model: 'm',
      view,
      prompt: 'P01',
      json: true,
      tokens: { input, cached_input: 0, output: 1 },
      answers: [{ id: 'a', kind: 'exact', result }],
    });
    const rows = summariseCalls([one('none', 10, 'unknown'), one('prose', 50, 'right')]);
    expect(rows.map(({ view, kind }) => view + ' ' + kind)).toEqual([
      'none all',
      'none exact',
      'prose all',
      'prose exact',
    ]);
    expect(rows[2]).toMatchObject({ right: 1, view_tokens: 40, tokens_per_right_answer: 51 });
    expect(Object.keys(rows[3])).not.toContain('tokens');
    const of = (quiz_sha256) => ({ ...one('prose', 50, 'right'), asked: { quiz_sha256 } });
    expect(summariseCalls([of('a'), of('a')])[0].quiz_sha256).toBe('a');
    expect(() => summariseCalls([of('a'), of('b')])).toThrow(/different/);
  });
});
