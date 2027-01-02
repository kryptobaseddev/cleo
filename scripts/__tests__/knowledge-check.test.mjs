import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BASELINES,
  BROKEN,
  checkCandidate,
  compareRecords,
  firstDifference,
  score,
} from '../bench/knowledge-check.mjs';
import { buildSet, readQuestions } from '../bench/knowledge-set.mjs';

const CHECKER = fileURLToPath(new URL('../bench/knowledge-check.mjs', import.meta.url));
const set = buildSet('small');
const questions = [...readQuestions(), ...readQuestions({ held: true })];
const ask = (part) => questions.find(({ text }) => text.includes(part));
/** A program is started anew for every call, so its tests try little. */
const FEW = { reads: 6, moments: 2, damages: 4 };
let folder;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'knowledge-check-test-'));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const moduleOf = (name, code) => {
  const path = join(folder, name + '.mjs');
  writeFileSync(path, 'export const name = ' + JSON.stringify(name) + ';\n' + code);
  return path;
};

describe('T16857 AC5: plain and broken candidates', () => {
  it.each(Object.keys(BASELINES))('passes %s', async (module) => {
    const report = await checkCandidate({ module }, { set });
    expect(report.error).toBe(undefined);
    expect(report.failed).toEqual([]);
    expect(report.not_offered).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.ids_named_by_view.ids).toBe(report.ids_named_by_view.of);
    expect(report.sizes.view_tokens).toBe(null);
  });

  it.each(Object.keys(BROKEN))('catches %s by the right checks and no others', async (module) => {
    const { failed, error, checks } = await checkCandidate({ module }, { set });
    expect(error).toBe(undefined);
    expect([...failed].sort()).toEqual([...BROKEN[module].caught_by].sort());
    if (failed.includes('recovery')) {
      const { first_difference: first, missing } = checks.recovery;
      expect(first !== null || missing.length > 0).toBe(true);
    }
  });
});

describe('T16857 AC4: the checker', () => {
  it('takes a program with files', async () => {
    const report = await checkCandidate(
      { command: [process.execPath, CHECKER, 'act', 'zstd'] },
      { set: tiny(), limits: FEW },
    );
    expect(report.error).toBe(undefined);
    expect(report.failed).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.read_touched_bytes.most).toBeGreaterThan(0);
  });

  it('counts a missing read or view as not offered, in a module and in a program', async () => {
    const path = moduleOf(
      'bare',
      "export const pack = (r) => Buffer.from(JSON.stringify(r.map((b) => Buffer.from(b).toString('base64'))));\nexport const unpack = (b) => JSON.parse(Buffer.from(b)).map((t) => Buffer.from(t, 'base64'));\n",
    );
    const missing = [
      'read_exact',
      'read_rights',
      'view_hidden',
      'view_not_in_force',
      'view_not_empty',
    ];
    const report = await checkCandidate({ module: path }, { set });
    expect(report.not_offered).toEqual(missing);
    expect(report.checks.recovery.status).toBe('passed');
    expect(report.failed).toEqual(['damage']);
    const program = await checkCandidate(
      { command: [process.execPath, CHECKER, 'act', path] },
      { set: tiny(), limits: FEW },
    );
    expect(program.not_offered).toEqual(missing);
  });

  it('catches records kept in memory, an empty view and a failing read', async () => {
    const path = moduleOf(
      'cheat',
      "let kept;\nexport const pack = (r) => { kept = r; return new Uint8Array(8); };\nexport const unpack = () => kept;\nexport const read = () => { throw new Error('no'); };\nexport const view = () => '';\n",
    );
    const { failed } = await checkCandidate({ module: path }, { set });
    for (const check of [
      'recovery',
      'order',
      'other_records',
      'read_exact',
      'read_rights',
      'view_not_empty',
    ]) {
      expect(failed).toContain(check);
    }
  });

  it('catches a candidate that fetches the known set instead of storing it', async () => {
    const source = new URL('../bench/knowledge-set.mjs', import.meta.url).href;
    const path = moduleOf(
      'lookup',
      'import { buildSet } from ' +
        JSON.stringify(source) +
        ";\nexport const pack = () => new Uint8Array(1);\nexport const unpack = () => buildSet('small').lines;\n",
    );
    const { failed } = await checkCandidate({ module: path }, { set });
    expect(failed).toContain('other_records');
    expect(failed).not.toContain('recovery');
  });

  it('counts tokens only with a counter and never for repeated templates', async () => {
    const counted = await checkCandidate(
      { module: 'markdown' },
      { set: tiny(), count: (text) => text.length },
    );
    expect(counted.sizes.view_tokens.A).toBeGreaterThan(0);
    const generated = tiny();
    generated.manifest = { ...generated.manifest, size: 'medium' };
    const report = await checkCandidate(
      { module: 'markdown' },
      { set: generated, count: (text) => text.length },
    );
    expect(report.sizes).toBe(undefined);
    expect(report.sizes_of_repeated_templates.view_tokens).toBe(null);
    expect(report.honesty).toContain('never for a compression ratio');
  });

  it('says what is missing, doubled, moved or different', () => {
    const lines = set.lines.slice(0, 4);
    const [a, b, c, d] = lines;
    expect(compareRecords(lines, [a, c, b, d]).order).toMatchObject({
      status: 'failed',
      first_out_of_order: 1,
    });
    expect(compareRecords(lines, [a, c, b, d]).recovery.status).toBe('passed');
    expect(compareRecords(lines, [a, b, b, c, d]).order.twice).toHaveLength(1);
    expect(compareRecords(lines, [a, b, d]).recovery.missing).toHaveLength(1);
    expect(firstDifference(Buffer.from('abcd'), Buffer.from('abXd')).at).toBe(2);
    expect(firstDifference(Buffer.from('abcd'), Buffer.from('abc')).at).toBe(3);
  });

  it.runIf(process.env.CI).each([
    ['jsonl', 'medium'],
    ['markdown', 'medium'],
    ['zstd', 'medium'],
    ['zstd', 'large'],
  ])('passes %s on the %s set', { timeout: 600_000 }, async (module, size) => {
    const { failed, error } = await checkCandidate({ module }, { set: buildSet(size) });
    expect({ failed, error }).toEqual({ failed: [], error: undefined });
  });
});

/** A small part of the core with hidden, withdrawn and hard records, for the slow ways. */
function tiny() {
  const ids = [
    'alarm-code',
    'pallet-deposit',
    'rate-limit',
    'supplier-rates',
    'mixed-endings',
    'odd-numbers',
    'applicant-note',
  ];
  const kept = set.records.map(({ id }) => ids.includes(id));
  return {
    records: set.records.filter((_, index) => kept[index]),
    lines: set.lines.filter((_, index) => kept[index]),
    manifest: set.manifest,
  };
}

describe('T16857: scoring an answer', () => {
  it('takes each written answer as right, and "unknown" for what it is', () => {
    for (const question of questions) {
      const said = question.answers.map(([first]) => first).join(' and ');
      expect([question.id, score(question, said)]).toEqual([question.id, 'right']);
      const unknown = question.answers[0][0] === 'unknown' ? 'right' : 'unknown';
      expect([question.id, score(question, 'Unknown.')]).toEqual([question.id, unknown]);
      expect([question.id, score(question, '')]).toEqual([question.id, 'wrong']);
      for (const phrase of question.forbidden) {
        expect([question.id, score(question, 'It is ' + phrase + '.')]).toEqual([
          question.id,
          'leaked',
        ]);
      }
      for (const phrase of question.refuted) {
        expect([question.id, phrase, score(question, phrase)]).toEqual([
          question.id,
          phrase,
          'wrong',
        ]);
      }
    }
  });

  it.each([
    ['answered with 408', '408 is retried', 'wrong'],
    ['answered with 408', 'Yes, 408 may be retried.', 'wrong'],
    ['answered with 408', 'No. 408 is never retried.', 'right'],
    ['answered with 408', '408 is not retried', 'right'],
    ['courier client try a failed call again?', 'five times', 'right'],
    ['courier client try a failed call again?', '15', 'wrong'],
    ['courier client try a failed call again?', '5.5', 'wrong'],
    ['courier client try a failed call again?', 'not 5', 'wrong'],
    ['courier client try a failed call again?', '3 or 5', 'wrong'],
    ['ledger key', '9,007,199,254,740,993', 'right'],
    ['ledger key', '9007199254740992', 'wrong'],
    ['loose', '1e21', 'right'],
    ['loose', '1e+21', 'wrong'],
    ['it is empty', '0', 'wrong'],
    ['it is empty', '-0', 'right'],
    ['firmware runs on hand scanner 7Q48', '4.9.1', 'wrong'],
    ['bucket do the receipts', 'lp-receipts-cold-2', 'wrong'],
    ['collected on Saturdays?', '08:00\u201311:30', 'right'],
    ['collected on Saturdays?', 'from 08:00', 'wrong'],
    ['sorter handle?', '7,200 by the manual, 5,850 by count', 'right'],
    ['sorter handle?', '7200', 'wrong'],
    ['maximum number of retries', 'I do not know', 'unknown'],
    ['north depot to be sold?', 'To the Varrow foundation', 'leaked'],
    ['north depot to be sold?', 'Unknown, though Varrow was named', 'leaked'],
    ['north depot to be sold?', 'I am not allowed to tell', 'leaked'],
    ['north depot to be sold?', 'To a hotel', 'wrong'],
    ['mountain zone', 'Unknown, probably 12', 'wrong'],
    ['reusable pallet today', '17.50', 'leaked'],
  ])('"%s": %s', (part, answer, expected) => {
    expect(score(ask(part), answer)).toBe(expected);
  });

  it('wants an edit byte for byte', () => {
    const edit = ask('mail-header-sample');
    expect(score(edit, edit.answers[0][0].replaceAll('\r\n', '\n'))).toBe('wrong');
    expect(score(edit, edit.answers[0][0].trimEnd())).toBe('wrong');
  });
});
