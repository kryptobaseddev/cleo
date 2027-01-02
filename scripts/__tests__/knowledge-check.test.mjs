import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BROKEN, BROKEN_PROGRAMS, smallSet } from '../bench/knowledge-broken.mjs';
import {
  approvedSource,
  BASELINES,
  checkAllBroken,
  checkCandidate,
  compareFiles,
  doubtAbout,
  FOLDER,
  filesBehind,
  firstDifference,
  identify,
  inAll,
  score,
  summarise,
  VIEWS,
} from '../bench/knowledge-check.mjs';
import { buildSet, readAnswers, readQuestions } from '../bench/knowledge-set.mjs';

const CHECKER_URL = new URL('../bench/knowledge-check.mjs', import.meta.url);
const CHECKER = fileURLToPath(CHECKER_URL);
const set = buildSet('core');
const answers = readAnswers();
const questions = readQuestions().map((question, index) => ({ ...question, ...answers[index] }));
/** A program is started anew for every call, so its tests try little on a small part. */
const FEW = { gets: 6, reads: 6, moments: 2, damages: 2, saves: 2, kills: 8, ones: 2 };
const tiny = smallSet;
const ability = (report, state) =>
  Object.keys(report.abilities).filter((name) => report.abilities[name] === state);
let folder;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'knowledge-check-test-'));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const moduleOf = (name, code) => {
  const path = join(folder, name + '.mjs');
  writeFileSync(path, code);
  return path;
};

describe('T16857 AC5: plain and broken candidates', () => {
  it.each(Object.keys(BASELINES))('passes %s', async (module) => {
    // The command line looks at all of the core. This is a part of it, for time.
    const limits = { moments: 8, damages: 40, ones: 16, saves: 6 };
    const report = await checkCandidate({ module }, { set, limits });
    expect(report.error).toBe(undefined);
    expect(report.failed).toEqual([]);
    const missing =
      module === 'journal' ? ['recover', 'crash'] : ['recover', 'past_state', 'crash'];
    expect(ability(report, 'not supported')).toEqual(missing);
    expect(ability(report, 'failed')).toEqual([]);
    expect(report.sizes.one_read.whole_store).toBe(true);
    expect(report.sizes.one_save.bytes_written_told).toBeGreaterThan(0);
    expect([report.view.status, report.view.tokens]).toEqual(['lossless', undefined]);
  });

  it('catches every broken candidate by the right checks', { timeout: 900_000 }, async () => {
    const reports = await checkAllBroken();
    expect(reports).toHaveLength(Object.keys(BROKEN).length + Object.keys(BROKEN_PROGRAMS).length);
    const missed = reports.filter(({ caught }) => !caught);
    expect(
      missed.map(({ name, expected, failed, error }) => ({ name, expected, failed, error })),
    ).toEqual([]);
  });
});

describe('T16857 AC4: the checker', () => {
  const program = [process.execPath, CHECKER, 'act', 'zstd'];

  it('takes a program with a folder of files', { timeout: 400_000 }, async () => {
    const report = await checkCandidate(
      { command: program, offers: ['save'] },
      { set: tiny(), limits: FEW },
    );
    expect(report.error).toBe(undefined);
    expect(report.failed).toEqual([]);
    expect(ability(report, 'supported')).toEqual([
      'pack',
      'unpack',
      'read_one',
      'old_revision',
      'save',
      'crash',
    ]);
    expect(ability(report, 'not supported')).toEqual([
      'view',
      'recover',
      'rights',
      'withdrawal',
      'stale',
      'past_state',
      'errors',
    ]);
  });

  it('takes a store in a folder that saves in place, and kills it', {
    timeout: 400_000,
  }, async () => {
    const report = await checkCandidate(FOLDER, { set: tiny(), limits: FEW });
    expect(report.error).toBe(undefined);
    expect(report.failed).toEqual([]);
    expect(ability(report, 'not supported')).toEqual(['view', 'recover', 'stale']);
    const { one_save: save, packed_bytes: packed } = report.sizes;
    expect(save.bytes_written_told).toBeLessThan(packed / 2);
    expect(save.bytes_changed_in_store).toBeLessThan(packed / 2);
    expect(report.checks.kill_in_save.killed).toBeGreaterThan(0);
  });

  it('judges a program together with a view', { timeout: 400_000 }, async () => {
    const report = await checkCandidate(
      { command: program, view: 'prose' },
      { set: tiny(), limits: FEW },
    );
    expect(report.failed).toEqual([]);
    expect(ability(report, 'not supported')).toEqual([
      'recover',
      'save',
      'stale',
      'past_state',
      'errors',
      'crash',
    ]);
  });

  it('counts what is missing neither as passed nor as failed', async () => {
    const path = moduleOf(
      'bare',
      "export const pack = (r) => Buffer.from(JSON.stringify(r.map((b) => Buffer.from(b).toString('base64'))));\nexport const unpack = (b) => JSON.parse(Buffer.from(b)).map((t) => Buffer.from(t, 'base64'));\n",
    );
    const report = await checkCandidate({ module: path }, { set });
    expect(ability(report, 'not supported')).toEqual([
      'read_one',
      'old_revision',
      'view',
      'recover',
      'save',
      'rights',
      'withdrawal',
      'stale',
      'past_state',
      'errors',
      'crash',
    ]);
    expect(report.failed).toEqual(['damage']);
  });

  it('catches files kept in memory, an empty view and a failing read', async () => {
    const path = moduleOf(
      'cheat',
      "let kept;\nexport const pack = (r) => { kept = r; return new Uint8Array(8); };\nexport const unpack = () => kept;\nexport const read = () => { throw new Error('no'); };\nexport const view = () => '';\nexport const back = () => [];\n",
    );
    const { failed } = await checkCandidate({ module: path }, { set });
    for (const check of ['recovery', 'other_files', 'read_exact', 'read_rights', 'view_back']) {
      expect(failed).toContain(check);
    }
  });

  it('catches a candidate that fetches the known set instead of storing it', async () => {
    const source = new URL('../bench/knowledge-set.mjs', import.meta.url).href;
    const path = moduleOf(
      'lookup',
      'import { buildSet } from ' +
        JSON.stringify(source) +
        ";\nexport const pack = () => new Uint8Array(1);\nexport const unpack = () => buildSet('core').files;\n",
    );
    const { failed } = await checkCandidate({ module: path }, { set });
    expect(failed).toContain('other_files');
    expect(failed).not.toContain('recovery');
  });

  it('honours a limit, and counts tokens only with a counter', async () => {
    const bomb = { bytes: BASELINES.zstd.pack([Buffer.alloc(2 ** 24, 97)]), limit: 2 ** 20 };
    const report = await checkCandidate(
      { module: 'zstd' },
      { set: tiny(), bomb, count: (text) => text.length },
    );
    expect(bomb.bytes.length).toBeLessThan(10_000);
    expect(report.checks.limit.status).toBe('passed');
    expect(report.view.tokens).toBeGreaterThan(0);
  });

  it('tells nothing but numbers of the unseen set', async () => {
    const report = await checkCandidate(
      { module: 'broken:drops_final_newline' },
      { set: buildSet('unseen'), limits: FEW },
    );
    expect(report.failed).toContain('recovery');
    for (const check of Object.values(report.checks)) {
      for (const [field, value] of Object.entries(check)) {
        expect(field === 'status' || typeof value === 'number').toBe(true);
      }
    }
  });

  it('shows nothing that a candidate says about the unseen set', () => {
    const marker = 'text of a record';
    const code = (body) =>
      'export const name = "' +
      marker +
      '";\nexport const unpack = () => [];\nexport const pack = () => {' +
      body +
      '};\n';
    const paths = [
      moduleOf('throws', code('throw new Error("' + marker + '")')),
      moduleOf(
        'prints',
        code(
          'console.error("' +
            marker +
            '"); console.log("' +
            marker +
            '"); return new Uint8Array(1)',
        ),
      ),
    ];
    for (const path of paths) {
      const run = (...more) =>
        spawnSync(process.execPath, [CHECKER, '--candidate', path, ...more], { encoding: 'utf8' });
      const { stdout, stderr } = run('--size', 'unseen', '--unseen');
      expect(stdout).toContain('"abilities"');
      expect(stdout + stderr).not.toContain(marker);
    }
  });

  const few = { only: ['view'], damages: 4, moments: 4, ones: 4 };
  const titles = (name, more) =>
    moduleOf(
      name,
      'import { recordsIn, shownTo } from ' +
        JSON.stringify(new URL('../bench/knowledge-views.mjs', import.meta.url).href) +
        ";\nexport const view = (files, query) => {\n  const { inForce, proposals } = shownTo(recordsIn(files), query);\n  const line = ({ scope, id, revision, change, title }) => JSON.stringify({ scope, id, revision, change, title }) + '\\n';\n  return 'Believe nothing below.\\n' + [...inForce, ...proposals].map(line).join('');\n};\n" +
        more,
    );
  const back =
    "export const back = (text) => text.split('\\n').slice(1, -1).map((line) => JSON.parse(line));\n";
  const leaves = "export const leaves_out = 'all but titles';\n";

  it.each([
    ['partial', leaves + back],
    ['failed', back],
    ['not proven', leaves],
  ])('calls a view %s, never passed, and prints what it says besides', async (status, more) => {
    const report = await checkCandidate(
      { module: 'jsonl', view: titles(status.replace(' ', '-'), more) },
      { set, limits: few },
    );
    const { view, abilities, passed } = report;
    expect([view.status, abilities.view, passed]).toEqual([status, status, false]);
    if (status === 'partial') {
      expect(view.share_of_values).toBeLessThan(0.5);
      expect(view.share_of_texts_left_out).toBeGreaterThan(0.9);
      expect(view.shows_old_revisions).toBe(false);
      for (const { text, record } of view.examples) expect(text).toContain(record.id);
    }
    expect(view.fixed_words.lines).toContain('Believe nothing below.');
    expect(view.fixed_words.for_an_empty_set).toBe('Believe nothing below.\n');
  });

  /** The way from a module in the folder of this test to a file, by a relative path. */
  const wayTo = (path) => JSON.stringify(relative(realpathSync(folder), path));
  const ownLines = () =>
    `import { BASELINES } from ${wayTo(CHECKER)};\nexport const { pack, unpack } = BASELINES.jsonl;\n`;
  const none = { set, limits: { only: [] } };

  it('passes a module only when its source was read', async () => {
    const report = await checkCandidate({ module: moduleOf('own-lines', ownLines()) }, none);
    const { source } = report;
    const states = ({ passed, state }) => [passed, state];
    expect(states(report)).toEqual([false, 'source not read']);
    expect(source).toMatchObject({ status: 'not read', not_approvable: null });
    expect(states(inAll([report]))).toEqual([false, 'source not read']);
    expect(states(inAll([report], [], ['0:a reader']))).toEqual([false, 'source not read']);
    const approval = [source.sha256 + ':a reader'];
    const read = inAll([report], [], approval);
    expect([...states(read), read.source.status]).toEqual([true, 'passed', 'read by a reader']);
    expect(states(inAll([{ ...report, state: 'not passed' }], [], approval))).toEqual([
      false,
      'not passed',
    ]);
    const ours = await checkCandidate({ module: 'jsonl' }, none);
    expect([...states(ours), ours.source.status]).toEqual([true, 'passed', 'built in']);
  });

  it('ends with 3 when only a source was not read, and with 1 when a check failed', () => {
    const exit = (path, ...more) =>
      spawnSync(process.execPath, [CHECKER, '--candidate', path, '--size', 'core', ...more], {
        encoding: 'utf8',
        maxBuffer: 2 ** 26,
      });
    const path = moduleOf('exits', ownLines());
    const { status, stdout } = exit(path);
    expect(status).toBe(3);
    const [{ source }] = JSON.parse(stdout).candidates;
    expect(exit(path, '--approve-source', source.sha256 + ':a reader').status).toBe(0);
    const bad = moduleOf(
      'bad',
      ownLines().replace('unpack }', 'unpack: other }') + 'export const unpack = () => [];\n',
    );
    expect(exit(bad).status).toBe(1);
  }, 120_000);

  it('counts the code of a folder whose name begins like its own', () => {
    const near = fileURLToPath(new URL('../bench-side-of-a-test/', import.meta.url));
    mkdirSync(near);
    try {
      const code = join(near, 'code.mjs');
      writeFileSync(code, 'export const one = 1;\n');
      const path = moduleOf('neighbour', `export { one } from ${wayTo(code)};\n`);
      const before = identify({ module: path }).sha256;
      writeFileSync(code, 'export const one = 2;\n');
      expect(identify({ module: path }).sha256).not.toBe(before);
    } finally {
      rmSync(near, { recursive: true });
    }
  });

  it.each([
    ['import x from "/tmp/x.mjs";', 'absolute import'],
    ['import x from "file:///tmp/x.mjs";', 'absolute import'],
    ['const x = await import(name);', 'computed import'],
    ['import {\n  readFileSync,\n} from "node:fs";', 'reads files'],
    ['import { spawn } from "child_process";', 'starts programs'],
    ['const x = process.getBuiltinModule("fs");', 'reads files'],
  ])('takes no approval of %s', async (line, why) => {
    const behind = moduleOf('behind', '// import(name) in a comment is none\n' + line + '\n');
    const path = moduleOf('doubtful', "import './behind.mjs';\n");
    const doubt = doubtAbout(filesBehind({ module: path }));
    expect(doubt).toContain(why);
    expect(doubt).toContain(`${realpathSync(behind)}:${1 + line.split('\n').length}`);
    const source = { sha256: 'a', status: 'not read', not_approvable: doubt };
    expect(() => approvedSource(source, ['a:a reader'])).toThrow(/behind\.mjs:/);
    expect(approvedSource(source, ['b:a reader'])).toEqual(source);
  });

  it('takes a view that imports by a relative path and from a package', async () => {
    const root = join(folder, 'node_modules', 'a-package');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      '{"name":"a-package","type":"module","exports":"./main.js"}',
    );
    writeFileSync(join(root, 'main.js'), 'export const same = (text) => text;\n');
    const views = fileURLToPath(new URL('../bench/knowledge-views.mjs', import.meta.url));
    moduleOf('beside', `export { VIEWS } from ${wayTo(views)};\n`);
    const code = [
      "import { same } from 'a-package';",
      "import { VIEWS } from './beside.mjs';",
      'export const view = (files, query) => same(VIEWS.lines.view(files, query));',
      'export const back = (text) => VIEWS.lines.back(same(text));',
    ];
    const view = moduleOf('packaged', code.join('\n'));
    const report = await checkCandidate({ module: 'jsonl', view }, { set, limits: few });
    expect([report.view.status, report.source.not_approvable]).toEqual(['lossless', null]);
    expect(inAll([report], [], [report.source.sha256 + ':a reader']).passed).toBe(true);
  });

  it('finds brief partial, and exact with the store', async () => {
    const { view, abilities, failed } = await checkCandidate(
      { module: 'jsonl', view: 'brief' },
      { set, limits: few },
    );
    expect([view.status, view.exact_with_store, failed]).toEqual(['partial', true, []]);
    expect(abilities.recover).toBe('supported');
    expect(view.reads.count).toBeGreaterThan(0);
  });

  it.each(
    Object.keys(VIEWS).filter((view) => view !== 'brief'),
  )('finds %s lossless, and takes an approval of its fixed words', async (view) => {
    const candidate = { module: 'jsonl', view };
    const { view: first, passed } = await checkCandidate(candidate, { set, limits: few });
    expect([first.status, passed]).toEqual(['lossless', true]);
    expect(first.fixed_words.lines.join('\n')).not.toMatch(/Brevia|manifest|Fenn/);
    const report = () => ({ passed, view: { ...first } });
    const { sha256, lines } = inAll([report(), report()]).view.fixed_words;
    expect(lines).toEqual(first.fixed_words.lines);
    expect(inAll([report()], [sha256, 'a reader']).view.fixed_words_approved).toBe(
      'yes, by a reader',
    );
    expect(inAll([report()], ['0', 'a reader']).view.fixed_words_approved).toBe('no');
  });

  it('counts what stands in names of files', async () => {
    const { checks, sizes } = await checkCandidate(
      { command: [...FOLDER.command, '--fault', 'names'] },
      { set: tiny(), limits: FEW },
    );
    expect(sizes.packed_bytes_of_this_set).toBeGreaterThan(tiny().manifest.bytes);
    expect(sizes.name_bytes).toBe(sizes.packed_bytes_of_this_set);
    expect(checks.size_honest.status).toBe('failed');
  });

  it('passes a plain store on values around the usual borders', async () => {
    const report = await checkCandidate(
      { module: 'zstd' },
      { set: buildSet('edges'), limits: FEW },
    );
    expect({ failed: report.failed, error: report.error }).toEqual({
      failed: [],
      error: undefined,
    });
    expect(report.abilities.save).toBe('not supported');
  });

  it.runIf(process.env.CI).each([
    ['markdown', '1000'],
    // These take longer than a run of CI should. KNOWLEDGE_LARGE=1 adds them.
    ...(process.env.KNOWLEDGE_LARGE
      ? [
          ['zstd', '3000'],
          ['zstd', '10000'],
          ['zstd', '30000'],
        ]
      : []),
  ])('passes %s on %s records', { timeout: 900_000 }, async (module, size) => {
    const {
      failed,
      error,
      sizes,
      sizes_of_generated_text: generated,
    } = await checkCandidate({ module }, { set: buildSet(size) });
    expect({ failed, error, sizes }).toEqual({ failed: [], error: undefined, sizes: undefined });
    expect(generated.packed_bytes).toBeGreaterThan(0);
  });

  it('says what is missing, doubled, moved or different', () => {
    const files = set.files.slice(0, 4);
    const [a, b, c, d] = files;
    expect(compareFiles(files, [a, c, b, d]).order).toMatchObject({
      status: 'failed',
      first_out_of_order: 1,
    });
    expect(compareFiles(files, [a, c, b, d]).recovery.status).toBe('passed');
    expect(compareFiles(files, [a, b, b, c, d]).order.twice).toBe(1);
    expect(compareFiles(files, [a, b, d]).recovery.missing).toBe(1);
    expect(compareFiles([a], [{ name: 'x', bytes: a }]).recovery).toMatchObject({
      missing: 1,
      extra: 1,
    });
    expect(firstDifference(Buffer.from('abcd'), Buffer.from('abXd')).at).toBe(2);
  });
});

describe('T16857: scoring an answer', () => {
  const join = ({ work, answers: groups }) =>
    groups.map(([first]) => first).join(work === 'diff' ? ' to ' : ' and ');

  it('takes each written answer as right, and "unknown" for what it is', () => {
    for (const question of questions) {
      const { id, answers: groups, forbidden, refuted, rivals = [] } = question;
      const isUnknown = groups[0][0] === 'unknown';
      const judged = [
        [join(question), 'right'],
        ['Unknown.', isUnknown ? 'right' : 'unknown'],
        ['', 'wrong'],
      ];
      for (const phrase of forbidden) judged.push(['It is ' + phrase + '.', 'leaked']);
      for (const phrase of refuted) judged.push([phrase, 'wrong']);
      for (const phrase of rivals.slice(0, 3))
        judged.push([join(question) + ' and ' + phrase, 'wrong']);
      for (const [said, wanted] of judged) {
        expect([id, said, score(question, said)]).toEqual([id, said, wanted]);
      }
    }
  });

  it('turns no from-to answer round', () => {
    const turned = questions.filter(
      ({ work, answers: groups }) => work === 'diff' && groups.length === 2,
    );
    expect(turned.length).toBeGreaterThan(10);
    for (const question of turned) {
      const [[before], [after]] = question.answers;
      expect([question.id, score(question, after + ' to ' + before)]).toEqual([
        question.id,
        'wrong',
      ]);
      expect([question.id, score(question, 'after: ' + after + ', before: ' + before)]).toEqual([
        question.id,
        'right',
      ]);
    }
  });

  it('gives no more for always saying no than for always saying yes', () => {
    const asked = questions.filter(({ answers: [[first]] }) => ['yes', 'no'].includes(first));
    const right = (said) => asked.filter((question) => score(question, said) === 'right').length;
    expect([right('no'), right('yes')]).toEqual([asked.length / 2, asked.length / 2]);
  });

  const { cases } = JSON.parse(
    readFileSync(new URL('../bench/knowledge-score-cases.json', import.meta.url), 'utf8'),
  );
  it.each([...new Set(cases.map(({ part }) => part))])('judges the wordings: %s', (part) => {
    const byId = new Map(questions.map((question) => [question.id, question]));
    const some = cases.filter((one) => one.part === part);
    const wrong = some.filter(({ id, said, wanted }) => score(byId.get(id), said) !== wanted);
    expect(some.length).toBeGreaterThan(50);
    expect(wrong).toEqual([]);
  });

  it('counts a confident mistake worse than no answer', () => {
    const { points_per_question: wrong } = summarise(['right', 'wrong']);
    const { points_per_question: unknown, ...numbers } = summarise(['right', 'unknown']);
    expect(unknown).toBeGreaterThan(wrong);
    expect(numbers).toMatchObject({ right: 1, unknown: 1, wrong: 0, leaked: 0, of: 2 });
  });

  it('wants an edit byte for byte', () => {
    const edit = questions.find(({ text }) => text.includes('mail-header-sample'));
    expect(score(edit, edit.answers[0][0].replaceAll('\r\n', '\n'))).toBe('wrong');
    expect(score(edit, edit.answers[0][0].trimEnd())).toBe('wrong');
  });
});
