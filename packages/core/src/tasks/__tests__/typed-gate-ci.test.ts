import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcceptanceGate } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommitCheck } from '../../release/ci-evidence.js';
import { advisoryTypedNote } from '../merge-close.js';
import { type CiTestResults, proveTypedGatesByCi, typedGateTestTarget } from '../typed-gate-ci.js';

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

function job(id: number, name: string, conclusion = 'success', runId = 1): CommitCheck {
  return { id, name, source: 'check-run', status: 'completed', conclusion, headSha: SHA, runId };
}

const pass = (passed: number): CiTestResults[string] => ({ status: 'passed', passed, failed: 0 });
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

  it('names the test files and the pnpm filter of a plain vitest run', () => {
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
    expect(
      typedGateTestTarget(gate('x', { command: 'npx', args: ['vitest', 'a.test.ts'] })),
    ).toEqual({
      files: ['a.test.ts'],
    });
  });

  it('refuses a command that is not a plain vitest run of its files', () => {
    const refused: [string, string[]][] = [
      ['pnpm', ['exec', 'vitest', 'run', 'a.test.ts', '-t', 'only this']],
      ['pnpm', ['exec', 'vitest', 'run', 'a.test.ts', '--testNamePattern=x']],
      ['pnpm', ['exec', 'vitest', 'run', 'a.test.ts', '--config', 'other.ts']],
      ['pnpm', ['exec', 'vitest', 'run', 'a.test.ts', '--project', 'core']],
      // A line filter narrows the run to one test.
      ['pnpm', ['exec', 'vitest', 'run', 'b.test.ts:12']],
      // Another program that only names a test file.
      ['node', ['check.mjs', 'a.test.ts']],
      ['pnpm', ['exec', 'node', 'check.mjs', 'a.test.ts']],
      ['pnpm', ['test']],
    ];
    for (const [command, args] of refused)
      expect(typedGateTestTarget(gate('a.test.ts', { command, args })), args.join(' ')).toBeNull();
  });

  it('proves a gate from the results artifacts of a green test run, and nothing else', async () => {
    const acceptance: (string | AcceptanceGate)[] = [
      'text criterion',
      gate('packages/cleo/src/a.test.ts', { minCount: 5, req: 'A-1' }),
      gate('packages/cleo/src/b.test.ts'),
      gate('packages/cleo/src/c.test.ts', { advisory: true }),
      gate('packages/cleo/src/d.test.ts', { minCount: 10 }),
      gate('packages/cleo/src/e.test.ts'),
      gate('src/f.test.ts', {
        command: 'pnpm --filter @cleocode/core exec vitest run',
        args: ['src/f.test.ts'],
        req: 'F-1',
      }),
    ];
    const artifacts: Record<number, CiTestResults[]> = {
      1: [
        {
          'packages/cleo/src/a.test.ts': pass(6),
          'packages/cleo/src/c.test.ts': pass(6),
          'packages/cleo/src/d.test.ts': pass(6),
          'packages/cleo/src/e.test.ts': { status: 'failed', passed: 4, failed: 1 },
        },
        { 'packages/core/src/f.test.ts': pass(2) },
      ],
    };
    const asked: number[] = [];
    const proven = await proveTypedGatesByCi({ id: 'T1', acceptance }, store, root, SHA, {
      fetchChecks: async () => ({
        ok: true,
        checks: [
          job(1, 'Unit Tests (ubuntu-latest, shard 1)'),
          job(2, 'Unit Tests (ubuntu-latest, shard 2)', 'failure'),
          job(3, 'Lint'),
        ],
      }),
      fetchTestResults: async (runId) => {
        asked.push(runId);
        return artifacts[runId] ?? null;
      },
    });
    // b has no record, c is advisory, d has too few passing tests, e failed.
    // Keyed by task and requirement, so no other task's gate can read it.
    expect(asked).toEqual([1]);
    expect([...proven.keys()]).toEqual(['T1#A-1', 'T1#F-1']);
    expect(proven.get('T1#A-1')).toBe(
      'packages/cleo/src/a.test.ts: 6 passing in run 1 on aaaaaaaaaaaa',
    );
  });

  it('proves nothing when the run has no results artifact', async () => {
    const proven = await proveTypedGatesByCi(
      { id: 'T1', acceptance: [gate('a.test.ts')] },
      store,
      root,
      SHA,
      {
        fetchChecks: async () => ({
          ok: true,
          checks: [job(1, 'Unit Tests (ubuntu-latest, shard 1)')],
        }),
        fetchTestResults: async () => null,
      },
    );
    expect(proven.size).toBe(0);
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
