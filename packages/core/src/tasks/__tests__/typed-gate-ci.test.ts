import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcceptanceGate } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommitCheck } from '../../release/ci-evidence.js';
import { advisoryTypedNote } from '../merge-close.js';
import { passingCountInLog, proveTypedGatesByCi, typedGateTestTarget } from '../typed-gate-ci.js';

const SHA = 'a'.repeat(40);

function gate(file: string, extra: Partial<AcceptanceGate> = {}): AcceptanceGate {
  return {
    kind: 'test',
    description: 'd',
    command: 'pnpm',
    args: ['exec', 'vitest', 'run', file, '--reporter=json'],
    expect: 'pass',
    ...extra,
  } as AcceptanceGate;
}

function job(id: number, name: string, conclusion = 'success'): CommitCheck {
  return { id, name, source: 'check-run', status: 'completed', conclusion, headSha: SHA, runId: 1 };
}

const line = (label: string, path: string, counts: string): string =>
  `2026-12-23T19:20:32.2074932Z \u001b[32m ✓ \u001b[39m ${label}  ${path} (${counts}) 18ms`;

/** vitest's run summary, which every real job log ends its test output with. */
const SUMMARY = '2026-12-23T19:34:20.6933292Z  Test Files  336 passed (336)';

/** A job log: the per-file lines, then the summary. */
const run = (...lines: string[]): string => [...lines, SUMMARY].join('\n');

describe('typed test gate proven by merged CI (T14484)', () => {
  let root: string;
  let store: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'typed-gate-ci-')); // scratch-allowed: test fixture
    store = join(root, 'store');
    mkdirSync(join(store, '.cleo'), { recursive: true });
    writeFileSync(
      join(store, '.cleo', 'project-context.json'),
      JSON.stringify({
        evidence: { ciSatisfies: true, ciChecks: { jobs: { tests: ['Unit Tests*'] } } },
      }),
    );
    mkdirSync(join(root, 'packages', 'core'), { recursive: true });
    writeFileSync(
      join(root, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@cleocode/core' }),
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('names the test files and the pnpm filter a gate runs', () => {
    expect(typedGateTestTarget(gate('packages/core/src/a.test.ts'))).toEqual({
      files: ['packages/core/src/a.test.ts'],
    });
    expect(
      typedGateTestTarget(
        gate('src/a.test.ts', {
          command: 'pnpm --filter @cleocode/core exec vitest run',
          args: ['src/a.test.ts'],
        }),
      ),
    ).toEqual({ files: ['src/a.test.ts'], filter: '@cleocode/core' });
    expect(typedGateTestTarget(gate('x', { args: ['test'] }))).toBeNull();
  });

  it('refuses a gate whose command may narrow the run (-t, --config, --project)', () => {
    for (const extra of [
      ['-t', 'only this'],
      ['--testNamePattern=x'],
      ['--config', 'other.ts'],
      ['--project', 'core'],
    ])
      expect(
        typedGateTestTarget(
          gate('a.test.ts', { args: ['exec', 'vitest', 'run', 'a.test.ts', ...extra] }),
        ),
        extra.join(' '),
      ).toBeNull();
  });

  it('ignores pass lines a test printed: in its captured output, after the summary, or with no summary', () => {
    const target = { files: ['packages/cleo/src/a.test.ts'] };
    const pass = line('@cleocode/cleo', 'packages/cleo/src/a.test.ts', '9 tests');
    const at = (log: string) => passingCountInLog(log, target, target.files[0]!, root);
    expect(at(run(pass))).toBe(9);
    expect(at(pass)).toBeNull();
    expect(
      at(
        run(
          '2026-12-23T19:20:31Z stdout | packages/cleo/src/z.test.ts > prints',
          pass,
          '2026-12-23T19:20:33Z',
        ),
      ),
    ).toBeNull();
    expect(at([SUMMARY, pass].join('\n'))).toBeNull();
    // Not vitest's exact format (single spaces, no duration).
    expect(at(run('2026-12-23T19:20:32Z ✓ packages/cleo/src/a.test.ts (9 tests)'))).toBeNull();
  });

  it('reads a passing line under a package label, net of skipped tests', () => {
    const target = { files: ['packages/core/src/hygiene/__tests__/census.test.ts'] };
    const log = run(
      line('@cleocode/core', 'src/hygiene/__tests__/census.test.ts', '27 tests | 2 skipped'),
    );
    expect(passingCountInLog(log, target, target.files[0]!, root)).toBe(25);
    // Another package's file with the same tail is not this one.
    expect(
      passingCountInLog(
        run(line('@cleocode/cleo', 'src/hygiene/__tests__/census.test.ts', '27 tests')),
        target,
        target.files[0]!,
        root,
      ),
    ).toBeNull();
  });

  it('proves a gate whose file passed in a green test job, and refuses one it did not run', async () => {
    const acceptance: (string | AcceptanceGate)[] = [
      'text criterion',
      gate('packages/cleo/src/a.test.ts', { minCount: 5, req: 'A-1' }),
      gate('packages/cleo/src/b.test.ts'),
      gate('packages/cleo/src/c.test.ts', { advisory: true }),
      gate('packages/cleo/src/d.test.ts', { minCount: 10 }),
    ];
    const logs: Record<number, string> = {
      1: run(
        line('@cleocode/cleo', 'packages/cleo/src/a.test.ts', '6 tests'),
        line('@cleocode/cleo', 'packages/cleo/src/d.test.ts', '6 tests'),
      ),
      2: run(line('@cleocode/cleo', 'packages/cleo/src/b.test.ts', '3 tests')),
    };
    const proven = await proveTypedGatesByCi({ id: 'T1', acceptance }, store, root, SHA, {
      fetchChecks: async () => ({
        ok: true,
        checks: [
          job(1, 'Unit Tests (ubuntu-latest, shard 1)'),
          job(2, 'Unit Tests (ubuntu-latest, shard 2)', 'failure'),
          job(3, 'Lint'),
        ],
      }),
      fetchJobLog: async (id) => logs[id] ?? null,
    });
    // b ran only in a failed job, c is advisory, d has too few passing tests.
    // Keyed by task and requirement, so no other task's gate can read it.
    expect([...proven.keys()]).toEqual(['T1#A-1']);
    expect(proven.get('T1#A-1')).toContain('6 passing in "Unit Tests (ubuntu-latest, shard 1)"');
  });

  it('proves nothing when the project declares no test jobs', async () => {
    writeFileSync(
      join(store, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { ciSatisfies: true } }),
    );
    const proven = await proveTypedGatesByCi(
      { id: 'T1', acceptance: [gate('a.test.ts')] },
      store,
      root,
      SHA,
      {
        fetchChecks: async () => {
          throw new Error('must not query GitHub');
        },
      },
    );
    expect(proven.size).toBe(0);
  });

  it('a closed sweep outcome reports advisory gates left without a pass', () => {
    const acceptance = [gate('a.test.ts', { req: 'ADV-1', advisory: true }), gate('b.test.ts')];
    expect(advisoryTypedNote({ acceptance })).toBe(
      'advisory typed gate ADV-1 had no current pass and did not block',
    );
    expect(
      advisoryTypedNote({
        acceptance,
        verification: { gateResults: [{ index: 0, result: 'pass' }] } as never,
      }),
    ).toBeNull();
  });
});
