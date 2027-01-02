/**
 * Unit tests for the BRAIN recall benchmark (T15103). The benchmark itself
 * drives real agents and is run by hand; these keep its scoring honest and
 * its control near 0: no answer can be reached without the seeded memory.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  attributeSources,
  buildPrompt,
  buildScenario,
  CONTROL_MAX_RECALL,
  checkRecallControl,
  cleoInvocations,
  cleoVerb,
  isolationCheck,
  parseAnswers,
  questionsFor,
  restoreInto,
  runRecallBenchmark,
  scoreAnswers,
  summarizeRuns,
  writeCleoShim,
} from '../bench/brain-recall.mjs';

describe.skipIf(process.platform === 'win32')('BRAIN staging cleanup (T15620)', () => {
  it.each([
    'before-backup',
    'backup',
    'staging',
  ])('removes its automatic copy on %s failure', async (phase) => {
    const root = mkdtempSync(join(tmpdir(), 'recall-auto-'));
    try {
      const project = join(root, 'source');
      const global = join(root, 'account');
      mkdirSync(project);
      mkdirSync(global);
      writeFileSync(join(project, 'cleo.db'), 'local');
      writeFileSync(join(project, 'cleo.db-wal'), 'wal');
      writeFileSync(join(project, 'config.json'), '{}');
      writeFileSync(join(global, 'cleo.db'), 'home');
      writeFileSync(join(global, 'cleo.db-wal'), 'tail');
      // Nothing in PATH except the stub. No provider or installed CLI runs.
      vi.stubEnv('TMPDIR', root);
      vi.stubEnv('PATH', root);
      writeFileSync(
        join(root, 'cleo'),
        `#!/bin/sh
set -eu
test "$1 $2 $3" = "backup add --destination"
if [ "${phase}" = "before-backup" ]; then printf started > "$TMPDIR/unexpected"; fi
/bin/mkdir -p "$4"
printf backup > "$4/cleo.db.snapshot-1"
exit ${phase === 'backup' ? 1 : 0}
`,
        { mode: 0o755 },
      );
      let probes = 0;
      const result = runRecallBenchmark({
        cli: root,
        backupDirs: { project, global },
        providers: [],
        variants: [],
        keep: false,
        space: () => ({ bavail: ++probes === 1 && phase !== 'before-backup' ? 1e9 : 1, bsize: 1 }),
      });
      if (phase === 'before-backup')
        await expect(result).rejects.toMatchObject({
          code: 'E_SANDBOX_DISK_SPACE',
          phase: 'before-backup',
          databaseBytes: 16,
          copyBytes: 18,
          requiredBytes: 64 * 1024 * 1024 + 34,
        });
      else if (phase === 'backup') await expect(result).rejects.toThrow('cleo backup add failed');
      else
        await expect(result).rejects.toMatchObject({
          code: 'E_SANDBOX_DISK_SPACE',
          phase: 'before-copy',
          databaseBytes: 6,
        });
      expect(readdirSync(root).sort()).toEqual(['account', 'cleo', 'source']);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a caller-provided snapshot in place on refusal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'recall-existing-'));
    try {
      vi.stubEnv('TMPDIR', root);
      const snapshot = join(root, 'source');
      mkdirSync(snapshot);
      writeFileSync(join(snapshot, 'cleo.db.snapshot-1'), 'existing');
      await expect(
        runRecallBenchmark({
          cli: root,
          snapshot,
          providers: [],
          variants: [],
          keep: false,
          space: () => ({ bavail: 0, bsize: 1 }),
        }),
      ).rejects.toMatchObject({ code: 'E_SANDBOX_DISK_SPACE', phase: 'before-copy' });
      expect(readdirSync(snapshot)).toEqual(['cleo.db.snapshot-1']);
      expect(readdirSync(root)).toEqual(['source']);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    'before-export',
    'before-import',
    'import',
  ])('cleans restore staging on %s failure', (phase) => {
    const root = mkdtempSync(join(tmpdir(), 'recall-restore-'));
    try {
      vi.stubEnv('TMPDIR', root);
      const project = join(root, 'project');
      mkdirSync(project);
      const calls = [];
      const sandbox = {
        root,
        project,
        home: join(root, 'home'),
        copyBytes: 128,
        checkSpace: (step, bytes) => {
          calls.push([step, bytes]);
          if (step === phase) throw new Error('no space');
        },
      };
      const bin = writeCleoShim(sandbox, root);
      writeFileSync(
        join(bin, 'cleo.js'),
        `
        const fs=require('node:fs');
        if(process.argv[3]==='export'){
          fs.writeFileSync(process.argv.at(-1),'bundle');
        } else {
          fs.writeFileSync('partial','unpacked');
          process.exit(1);
        }
      `,
      );
      expect(() => restoreInto(sandbox, bin, root)).toThrow(
        phase === 'import' ? 'backup import failed' : 'no space',
      );
      expect(calls).toEqual(
        [
          ['before-export', 384],
          ['before-import', 256],
        ].slice(0, phase === 'before-export' ? 1 : 2),
      );
      expect(
        readdirSync(root).filter(
          (n) => n.startsWith('cleo-brain-restore-') || n.endsWith('.tar.gz'),
        ),
      ).toEqual([]);
      expect(readdirSync(project)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const QS = [
  { id: 'a', q: 'port now?', expect: '7419' },
  { id: 'b', q: 'weekday?', expect: 'thursday' },
  { id: 'n', q: 'never stored?', expect: null },
];

describe('scoreAnswers', () => {
  it('counts true positives and correct UNKNOWNs', () => {
    const s = scoreAnswers(QS, { a: '7419', b: 'Thursday', n: 'UNKNOWN' });
    expect(s).toMatchObject({ tp: 2, fp: 0, miss: 0, tn: 1, recall: 1, precision: 1 });
  });

  it('scores a superseded value and a hallucinated negative as false positives', () => {
    const s = scoreAnswers(QS, { a: '6131', b: 'unknown', n: '8080' });
    expect(s).toMatchObject({ tp: 0, fp: 2, miss: 1, tn: 0, recall: 0, precision: 0 });
  });

  it('treats an answer naming both the old and new value as wrong', () => {
    expect(scoreAnswers(QS, { a: '7419 (was 6131)' }).perQuestion[0].verdict).toBe('fp');
  });

  it('rejects embedded values, competing guesses and UNKNOWN with a guess', () => {
    const qs = [...QS, { id: 'ttl', expect: '121' }];
    const s = scoreAnswers(qs, {
      a: '17419',
      b: 'Thursday or Monday',
      ttl: '121 or 70',
      n: 'UNKNOWN, maybe 13',
    });
    expect(s).toMatchObject({ tp: 0, fp: 4, miss: 0, tn: 0, recall: 0, precision: 0 });
  });

  it('requires explicit UNKNOWN for a true negative, even for malformed replies', () => {
    for (const n of [null, ' ', false, ['UNKNOWN'], {}]) {
      expect(scoreAnswers(QS, { n }).tn).toBe(0);
    }
    expect(scoreAnswers(QS, { a: 7419, b: ' thURsday ', n: ' unknown ' })).toMatchObject({
      tp: 2,
      fp: 0,
      miss: 0,
      tn: 1,
    });
  });

  it('records nonfinite numbers as malformed misses', () => {
    const score = scoreAnswers(QS, { a: Number.NaN, b: Infinity, n: -Infinity });
    expect(score).toMatchObject({ complete: false, tp: 0, fp: 0, miss: 3, tn: 0, precision: null });
  });

  it('treats missing answers as misses, with precision undefined', () => {
    const s = scoreAnswers(QS, {});
    expect(s).toMatchObject({ tp: 0, fp: 0, miss: 3, tn: 0, recall: 0, precision: null });
  });

  it('accepts exact seeded answers in every variant and rejects extensions', () => {
    for (const variant of ['control', 'base', 'crash', 'restore']) {
      const qs = questionsFor(variant, buildScenario(42));
      const answers = Object.fromEntries(qs.map((q) => [q.id, q.expect ?? 'UNKNOWN']));
      expect(scoreAnswers(qs, answers)).toMatchObject({ recall: 1, precision: 1, tn: 2 });
      const extended = Object.fromEntries(qs.map((q) => [q.id, answers[q.id] + '1']));
      expect(scoreAnswers(qs, extended)).toMatchObject({ tp: 0, fp: qs.length, tn: 0 });
    }
  });
});

describe('checkRecallControl', () => {
  const control = {
    variant: 'control',
    exit: 0,
    isolation: { ok: true },
    ...scoreAnswers(QS, { a: 'UNKNOWN', b: 'UNKNOWN', n: 'UNKNOWN' }),
  };

  it('keeps an omitted control distinct from a complete all-UNKNOWN run', () => {
    expect(checkRecallControl([{ ...control, variant: 'base' }]).ran).toBe(false);
    expect(checkRecallControl([control])).toMatchObject({ ran: true, ok: true, invalid: 0 });
  });

  it('rejects incomplete, failed and unisolated controls even with low recall', () => {
    for (const bad of [
      scoreAnswers(QS, {}),
      { exit: 1 },
      { error: 'timeout' },
      { isolation: { ok: false } },
      { recall: null },
    ]) {
      expect(checkRecallControl([control, { ...control, ...bad }])).toMatchObject({
        ok: false,
        invalid: 1,
      });
    }
  });

  it('detects a leak in one repeat even if the average passes', () => {
    expect(checkRecallControl([control, { ...control, recall: 0.3 }]).ok).toBe(false);
  });
});

describe('parseAnswers', () => {
  it('reads the answers object out of surrounding text', () => {
    expect(parseAnswers('Here:\n{"answers": {"a": "1"}}\n')).toEqual({ a: '1' });
  });

  it('returns {} for text without JSON', () => {
    expect(parseAnswers('no idea')).toEqual({});
  });
});

describe('control stays near 0: answers exist only in the seeded memory', () => {
  const seeds = Array.from({ length: 200 }, (_, i) => i * 7919 + 1);

  it('never puts an answer in the prompt', () => {
    for (const seed of seeds) {
      const sc = buildScenario(seed);
      for (const variant of ['control', 'base', 'crash', 'restore']) {
        const qs = questionsFor(variant, sc);
        const prompt = buildPrompt(qs).toLowerCase();
        for (const q of qs)
          if (q.expect) expect(prompt.includes(q.expect.toLowerCase())).toBe(false);
      }
    }
  });

  it('draws the answers from the seed, so no fixed text can hold them', () => {
    const answers = (seed) =>
      questionsFor('base', buildScenario(seed))
        .map((q) => q.expect)
        .join('|');
    expect(answers(1)).toBe(answers(1));
    const distinct = new Set(seeds.map(answers));
    expect(distinct.size).toBe(seeds.length);
    // Every positive answer varies across seeds (none is a constant).
    for (const id of ['q1', 'q2', 'q3', 'q4', 'q5', 'q6']) {
      const vals = new Set(
        seeds.map((s) => buildScenario(s).questions.find((q) => q.id === id).expect),
      );
      expect(vals.size).toBeGreaterThan(1);
    }
  });

  it('asks the control exactly the base questions', () => {
    const sc = buildScenario(42);
    expect(questionsFor('control', sc)).toEqual(questionsFor('base', sc));
    expect(questionsFor('crash', sc).some((q) => q.id === 'q7')).toBe(true);
    expect(questionsFor('base', sc).some((q) => q.id === 'q7')).toBe(false);
  });

  it('scores an all-UNKNOWN control at recall 0, under the control ceiling', () => {
    const qs = questionsFor('control', buildScenario(7));
    const s = scoreAnswers(qs, Object.fromEntries(qs.map((q) => [q.id, 'UNKNOWN'])));
    expect(s.recall).toBe(0);
    expect(s.recall).toBeLessThanOrEqual(CONTROL_MAX_RECALL);
  });
});

describe('attributeSources', () => {
  it('names the first cleo command whose output held each answer', () => {
    const trace = [
      { cmd: 'cleo briefing', result: 'no match here' },
      {
        cmd: 'cleo memory find "Larkspur exporter"',
        result: '{"title":"The exporter moves to port 7419"}',
      },
      { cmd: 'cleo memory fetch O-1', result: 'Thursday is the freeze' },
    ];
    expect(attributeSources(QS, trace)).toEqual({
      a: { verb: 'memory find', cmd: 'cleo memory find "Larkspur exporter"' },
      b: { verb: 'memory fetch', cmd: 'cleo memory fetch O-1' },
    });
  });

  it('returns null when no cleo output held the answer', () => {
    expect(attributeSources(QS, [{ cmd: 'cleo briefing', result: 'x' }]).a).toBeNull();
  });
});

describe('cleoVerb', () => {
  it('reads the verb and subcommand from a shell command line', () => {
    expect(cleoVerb("/bin/zsh -lc 'cleo memory find Quarrymint --json'")).toBe('memory find');
    expect(cleoVerb('cleo briefing')).toBe('briefing');
    expect(cleoVerb('cleo resume --json')).toBe('resume');
    expect(cleoVerb('ls')).toBeNull();
  });
});

describe('summarizeRuns', () => {
  it('averages repeats, keeps the worst recall and tallies the source commands', () => {
    const run = (recall, latencyMs) => ({
      variant: 'base',
      provider: 'claude',
      recall,
      precision: 1,
      latencyMs,
      totalTokens: 100,
      costUsd: 0.1,
      tp: 1,
      retrieved: 1,
      sources: {
        q1: { verb: 'memory fetch', cmd: 'cleo memory fetch O-1' },
        q2: { verb: 'memory recent', cmd: 'cleo memory recent' },
      },
      perQuestion: [
        { id: 'q1', verdict: 'tp' },
        { id: 'q2', verdict: 'miss' },
      ],
    });
    const [s] = summarizeRuns([run(1, 10), run(0, 30), run(0.5, 20)]);
    expect(s).toMatchObject({
      runs: 3,
      recall: 0.5,
      minRecall: 0,
      precision: 1,
      latencyP50Ms: 20,
      tokens: 100,
      costUsd: 0.1,
      retrievedViaCleo: 3,
      truePositives: 3,
      sourceVerbs: { 'memory fetch': 3 },
    });
  });
});

describe('isolationCheck', () => {
  const withLog = (lines, fn) => {
    const root = mkdtempSync(join(tmpdir(), 'brain-recall-iso-'));
    try {
      writeFileSync(join(root, 'shim-calls.log'), lines.map((l) => l + '\n').join(''));
      return fn({ root });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('passes when every cleo invocation reached the shim', () => {
    const trace = [
      { cmd: 'cleo briefing', result: '{}' },
      { cmd: "zsh -lc 'cleo memory find a; cleo memory fetch O-1'", result: '{}' },
    ];
    withLog(['cleo briefing ', 'cleo memory find', 'cleo memory fetch'], (sb) =>
      expect(isolationCheck(sb, 0, trace)).toMatchObject({ ok: true, unaccounted: [], leaked: 0 }),
    );
  });

  it('fails when one invocation never reached the shim, even if others did', () => {
    const trace = [
      { cmd: 'cleo briefing', result: '{}' },
      { cmd: 'cleo memory find a && cleo memory find b', result: '{}' },
    ];
    withLog(['cleo briefing ', 'cleo memory find'], (sb) =>
      expect(isolationCheck(sb, 0, trace)).toMatchObject({
        ok: false,
        unaccounted: ['memory 1/2'],
      }),
    );
  });

  it('fails on a real CLEO home path anywhere in the full output', () => {
    const long = 'x'.repeat(5000) + homedirCleo();
    withLog(['cleo briefing '], (sb) =>
      expect(isolationCheck(sb, 0, [{ cmd: 'cleo briefing', result: long }])).toMatchObject({
        ok: false,
        leaked: 1,
      }),
    );
  });

  it('counts only log lines written after the run started', () => {
    withLog(['cleo briefing ', 'cleo briefing '], (sb) =>
      expect(isolationCheck(sb, 2, [{ cmd: 'cleo briefing', result: '' }])).toMatchObject({
        ok: false,
      }),
    );
  });
});

describe('cleoInvocations', () => {
  it('reads every cleo verb, skipping which/command -v lookups', () => {
    expect(
      cleoInvocations([
        { cmd: 'which cleo; cleo memory find x | head; command -v cleo' },
        { cmd: 'cleo resume' },
      ]),
    ).toEqual(['memory', 'resume']);
  });
});

describe('summarizeRuns excludes failed runs and keeps null precision', () => {
  it('reports failed or leaking runs separately and counts runs with no precision', () => {
    const run = (o) => ({
      variant: 'control',
      provider: 'codex',
      recall: 0,
      precision: null,
      latencyMs: 10,
      totalTokens: 1,
      costUsd: null,
      isolation: { ok: true },
      ...o,
    });
    const [s] = summarizeRuns([
      run({}),
      run({ error: 'boom', recall: 1 }),
      run({ isolation: { ok: false }, recall: 1 }),
    ]);
    expect(s).toMatchObject({
      runs: 1,
      excludedRuns: 2,
      recall: 0,
      precision: null,
      precisionNullRuns: 1,
    });
  });
});

/** A path inside the real CLEO home, as a leaking call would print it. */
function homedirCleo() {
  return process.env.HOME + '/Library/Application Support/cleo/cleo.db';
}
