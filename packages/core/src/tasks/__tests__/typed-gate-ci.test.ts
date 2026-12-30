import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcceptanceGate } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommitCheck } from '../../release/ci-evidence.js';
import { advisoryTypedNote } from '../merge-close.js';
import {
  type CiTestResults,
  type CiTestResultsArtifact,
  proveTypedGatesByCi,
  type ReviewedLaterTest,
  readTestResultsArtifacts,
  typedGateCiObstacle,
  typedGateTestTarget,
} from '../typed-gate-ci.js';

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
    for (const dir of [['--dir', 'apps/api'], ['-C', 'apps/api'], ['--dir=apps/api']])
      expect(
        typedGateTestTarget(
          gate('x', { args: [...dir, 'exec', 'vitest', 'run', 'test/a.test.ts'] }),
        ),
      ).toEqual({ files: ['apps/api/test/a.test.ts'] });
  });

  it('names the argument that keeps CI from proving a gate, and the form that works (T16394)', () => {
    const run = (...args: string[]) => typedGateCiObstacle(gate('x', { args }));
    const vitest = ['exec', 'vitest', 'run'];
    expect(run(...vitest, 'a.test.ts')).toBeNull();
    expect(run(...vitest, 'a.test.ts', '-t', 'one')).toBe(
      'its argument "-t" may narrow or change the run; CI can prove ' +
        '"pnpm [--filter <package> | --dir <dir>] exec vitest run <test files>"',
    );
    expect(run(...vitest, 'a.test.ts:12')).toContain('its argument "a.test.ts:12"');
    expect(run(...vitest)).toContain('it names no test file');
    expect(run('test')).toContain('not a vitest run of named test files');
    expect(run('--dir', '/abs', ...vitest, 'a.test.ts')).toContain('its --dir is absolute');
    expect(run('--dir', 'x', '--filter', 'y', ...vitest, 'a.test.ts')).toContain(
      '--dir with --filter',
    );
    expect(typedGateCiObstacle(gate('a.test.ts', { env: { FOO: 'bar' } }))).toContain('"env"');
    // Never judged by this repository's CI, so nothing to report.
    expect(typedGateCiObstacle(gate('a.test.ts:1', { advisory: true }))).toBeNull();
    expect(typedGateCiObstacle(gate('a.test.ts:1', { repo: 'other' }))).toBeNull();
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

  it('proves a gate from the artifact of a shard whose own job succeeded, and nothing else', async () => {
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
      gate('packages/cleo/src/g.test.ts', { req: 'G-1' }),
      // Another evidence repository, or env overrides: not what this repo's CI ran.
      gate('packages/cleo/src/a.test.ts', { req: 'REPO-1', repo: 'other' }),
      gate('packages/cleo/src/a.test.ts', { req: 'ENV-1', env: { FOO: 'bar' } }),
    ];
    const artifacts: CiTestResultsArtifact[] = [
      {
        name: 'test-timings-ubuntu-latest-24.16.0-1',
        results: {
          'packages/cleo/src/a.test.ts': pass(6),
          'packages/cleo/src/c.test.ts': pass(6),
          'packages/cleo/src/d.test.ts': pass(6),
          'packages/cleo/src/e.test.ts': { status: 'failed', passed: 4, failed: 1 },
        },
      },
      {
        name: 'test-timings-ubuntu-latest-24.16.0-3',
        results: { 'packages/core/src/f.test.ts': pass(2) },
      },
      // Shard 2's job failed: its artifact's pass of g proves nothing.
      {
        name: 'test-timings-ubuntu-latest-24.16.0-2',
        results: { 'packages/cleo/src/g.test.ts': pass(4) },
      },
      // No job uploaded this name.
      {
        name: 'test-timings-ubuntu-latest-24.16.0-9',
        results: { 'packages/cleo/src/b.test.ts': pass(4) },
      },
    ];
    const asked: number[] = [];
    const { proven, problems } = await proveTypedGatesByCi(
      { id: 'T1', acceptance },
      store,
      root,
      SHA,
      {
        fetchChecks: async () => ({
          ok: true,
          checks: [
            job(1, 'Unit Tests (ubuntu-latest, shard 1)'),
            job(2, 'Unit Tests (ubuntu-latest, shard 2)', 'failure'),
            job(4, 'Unit Tests (ubuntu-latest, shard 3)'),
            job(3, 'Lint'),
          ],
        }),
        fetchTestResults: async (runId) => {
          asked.push(runId);
          return { ok: true, artifacts };
        },
      },
    );
    // b has no record from a real job, c is advisory, d has too few passing tests,
    // e failed, g passed only in a failed shard. Keyed by task and requirement.
    expect(asked).toEqual([1]);
    const missing = (file: string, min = '1 passing test') =>
      `typed gates not proven by CI: no green test job recorded packages/cleo/src/${file}.test.ts as passed with at least ${min}`;
    expect(problems).toEqual([
      expect.stringContaining('"ENV-1": it sets "env"; CI can prove'),
      missing('b'),
      missing('d', '10 passing tests'),
      missing('e'),
      missing('g'),
    ]);
    expect([...proven.keys()]).toEqual(['T1#A-1', 'T1#F-1']);
    expect(proven.get('T1#A-1')).toBe(
      'packages/cleo/src/a.test.ts: 6 passing in "Unit Tests (ubuntu-latest, shard 1)" on aaaaaaaaaaaa',
    );
  });

  it('proves nothing when the run has no results artifact, names the CI step, and reports a failed download', async () => {
    const checks = async () => ({
      ok: true as const,
      checks: [job(1, 'Unit Tests (ubuntu-latest, shard 1)')],
    });
    const none = await proveTypedGatesByCi(
      { id: 'T1', acceptance: [gate('a.test.ts')] },
      store,
      root,
      SHA,
      {
        fetchChecks: checks,
        fetchTestResults: async () => ({ ok: true, artifacts: [] }),
        laterCommits: () => [],
      },
    );
    expect(none.proven.size).toBe(0);
    expect(none.problems).toEqual([
      expect.stringMatching(
        /run 1 has no per-file test results; add the CI step that uploads them to the test job \(https:.*merge-runbook\.md#let-ci-prove-typed-test-gates\)$/,
      ),
    ]);
    // gh fails the download when nothing matches; that is the same missing step, not a read failure.
    const unmatched = await proveTypedGatesByCi(
      { id: 'T1', acceptance: [gate('a.test.ts')] },
      store,
      root,
      SHA,
      {
        fetchChecks: checks,
        fetchTestResults: async () => ({
          ok: false,
          reason: 'no artifact matches any of the names or patterns provided',
        }),
        laterCommits: () => [],
      },
    );
    expect(unmatched).toEqual(none);
    // Neither the artifact's name nor its file says that this job ran the tests.
    const misnamed = await proveTypedGatesByCi(
      { id: 'T1', acceptance: [gate('a.test.ts')] },
      store,
      root,
      SHA,
      {
        fetchChecks: async () => ({ ok: true, checks: [job(1, 'Unit Tests')] }),
        fetchTestResults: async () => ({
          ok: true,
          artifacts: [
            { name: 'test-timings-ubuntu-latest-24-1', results: { 'a.test.ts': pass(1) } },
          ],
        }),
      },
    );
    expect(misnamed.proven.size).toBe(0);
    expect(misnamed.problems).toEqual([
      expect.stringContaining('belongs to no green test job; set "job" in its test-timings.json'),
    ]);
    const failed = await proveTypedGatesByCi(
      { id: 'T1', acceptance: [gate('a.test.ts')] },
      store,
      root,
      SHA,
      {
        fetchChecks: checks,
        fetchTestResults: async () => ({ ok: false, reason: 'HTTP 410: artifact expired' }),
      },
    );
    expect(failed.proven.size).toBe(0);
    expect(failed.problems).toEqual([
      "typed gates not proven by CI: downloading run 1's test results failed (HTTP 410: artifact expired)",
    ]);
  });

  it('takes the artifact of the job its file names, only while that job is green (T16394)', async () => {
    const named = (jobName: string, conclusion = 'success') =>
      proveTypedGatesByCi(
        { id: 'T1', acceptance: [gate('a.test.ts', { req: 'A-1' })] },
        store,
        root,
        SHA,
        {
          fetchChecks: async () => ({
            ok: true,
            checks: [job(1, 'Unit Tests and build', conclusion), job(2, 'Unit Tests lint')],
          }),
          fetchTestResults: async () => ({
            ok: true,
            artifacts: [
              { name: 'test-timings-unit', job: jobName, results: { 'a.test.ts': pass(2) } },
            ],
          }),
        },
      );
    expect((await named('Unit Tests and build')).proven.get('T1#A-1')).toBe(
      'a.test.ts: 2 passing in "Unit Tests and build" on aaaaaaaaaaaa',
    );
    expect((await named('Unit Tests and build', 'failure')).proven.size).toBe(0);
    expect((await named('Unit Tests')).proven.size).toBe(0);
  });

  describe('a merge commit whose run kept no results (T16394)', () => {
    const [OLD, NEW, HEAD] = ['b', 'c', 'd'].map((c) => c.repeat(40)) as [string, string, string];
    const prove = async (
      byCommit: Record<string, CiTestResults | undefined>,
      extra: {
        touched?: null | string;
        event?: string;
        own?: 'results' | 'unreadable';
        /** Conclusion of the only test job on HEAD. */
        head?: string;
        /** HEAD's results cannot be downloaded. */
        headUnread?: boolean;
        reviewed?: ReviewedLaterTest[];
      } = {},
    ) => {
      const shas = [SHA, OLD, NEW, HEAD];
      const asked: string[] = [];
      const out = await proveTypedGatesByCi(
        { id: 'T1', acceptance: [gate('a.test.ts', { req: 'A-1' })] },
        store,
        root,
        SHA,
        {
          fetchChecks: async (sha) => {
            asked.push(sha);
            return {
              ok: true,
              checks: [
                {
                  ...job(
                    1,
                    'Unit Tests (ubuntu-latest, shard 1)',
                    sha === HEAD ? (extra.head ?? 'success') : 'success',
                    shas.indexOf(sha),
                  ),
                  headSha: sha,
                  event: sha === SHA ? 'push' : (extra.event ?? 'push'),
                },
              ],
            };
          },
          fetchTestResults: async (runId) => {
            const results = byCommit[shas[runId]!];
            if (runId === 0 && extra.own === 'unreadable') return { ok: false, reason: 'HTTP 502' };
            if (runId === 3 && extra.headUnread) return { ok: false, reason: 'HTTP 502' };
            return results
              ? { ok: true, artifacts: [{ name: 'test-timings-ubuntu-latest-24-1', results }] }
              : { ok: false, reason: 'no valid artifacts found to download' };
          },
          laterCommits: () => [HEAD, NEW, OLD],
          touchingCommits: (from, to) => {
            if (extra.touched === null) return null;
            const at = extra.touched ? shas.indexOf(extra.touched) : -1;
            return at > shas.indexOf(from) && at <= shas.indexOf(to)
              ? [{ sha: shas[at]!, parents: 2 }]
              : [];
          },
        },
        extra.reviewed,
      );
      return { ...out, asked };
    };

    it('is proven by the newest later main commit with results, which the proof names', async () => {
      const out = await prove({ [NEW]: { 'a.test.ts': pass(3) }, [OLD]: { 'a.test.ts': pass(9) } });
      expect(out.proven.get('T1#A-1')).toBe(
        'a.test.ts: 3 passing in "Unit Tests (ubuntu-latest, shard 1)" on cccccccccccc, a later main commit that contains merge aaaaaaaaaaaa',
      );
      expect(out.problems).toEqual([]);
      expect(out.asked).toEqual([SHA, HEAD, NEW]);
    });

    it('never looks past a red, skipped or missing file for an older green run', async () => {
      for (const newest of [
        { 'a.test.ts': { status: 'failed', passed: 2, failed: 1 } },
        { 'a.test.ts': { status: 'skipped', passed: 0, failed: 0 } },
        { 'b.test.ts': pass(1) },
      ] satisfies CiTestResults[]) {
        const out = await prove({ [HEAD]: newest, [NEW]: { 'a.test.ts': pass(3) } });
        expect(out.proven.size).toBe(0);
        expect(out.problems).toEqual([
          expect.stringContaining(
            'recorded a.test.ts as passed with at least 1 passing test on ddd',
          ),
        ]);
      }
    });

    it('never looks past a red test job or unreadable results for an older green run', async () => {
      const older = { [NEW]: { 'a.test.ts': pass(3) } };
      const failed = { 'a.test.ts': { status: 'failed', passed: 2, failed: 1 } };
      for (const [out, why] of [
        [await prove({ ...older, [HEAD]: failed }, { head: 'failure' }), 'shard 1): failure'],
        [await prove(older, { head: 'timed_out' }), 'shard 1): timed_out'],
        [await prove(older, { headUnread: true }), 'test results failed (HTTP 502)'],
      ] as const) {
        expect(out.proven.size).toBe(0);
        expect(out.problems).toEqual([expect.stringContaining(why)]);
        expect(out.problems[0]).toContain('later main commit dddddddddddd does not prove');
        expect(out.asked).toEqual([SHA, HEAD]);
      }
      // A cancelled job says nothing about the tests, so the next commit decides.
      expect((await prove(older, { head: 'cancelled' })).proven.size).toBe(1);
    });

    it('proves nothing once the test file changed, or without a push run on main', async () => {
      const green = { [HEAD]: { 'a.test.ts': pass(3) } };
      const changed = await prove(green, { touched: OLD });
      expect(changed.proven.size).toBe(0);
      expect(changed.problems).toEqual([
        expect.stringContaining('a.test.ts changed before the later'),
      ]);
      expect((await prove(green, { touched: null })).proven.size).toBe(0);
      expect((await prove(green, { event: 'pull_request' })).proven.size).toBe(0);
    });

    it('takes the newer result of a changed test only for a reviewed criterion, file and commit (T15622)', async () => {
      const green = { [HEAD]: { 'a.test.ts': pass(3) } };
      const review = { ac: 'AC1', commit: NEW, files: ['a.test.ts'], verdictId: 'v1' };
      const prove1 = (change: Partial<ReviewedLaterTest>, touched = OLD, results = green) =>
        prove(results, { touched, reviewed: [{ ...review, ...change }] });

      for (const out of [await prove1({}), await prove1({ commit: HEAD })]) {
        expect(out.proven.get('T1#A-1')).toContain('accepted for AC1 on ');
        expect(out.proven.get('T1#A-1')).toContain('by verdict v1');
        expect([out.problems, out.changed]).toEqual([[], []]);
      }
      const refused = {
        'another criterion': await prove1({ ac: 'AC2' }),
        'another file': await prove1({ files: ['b.test.ts'] }),
        'a commit that is not on main': await prove1({ commit: 'e'.repeat(40) }),
        'a version before the last change': await prove1({}, HEAD),
      };
      for (const [what, out] of Object.entries(refused)) {
        expect(out.proven.size, what).toBe(0);
        expect(out.problems, what).toEqual([expect.stringContaining('changed before the later')]);
        expect(out.changed, what).toEqual([
          { label: 'A-1', ac: 'AC1', commit: HEAD, files: ['a.test.ts'] },
        ]);
      }
      // A review cannot help while the newer test does not pass, so none is asked for.
      const red = { [HEAD]: { 'a.test.ts': { status: 'failed', passed: 2, failed: 1 } } };
      expect((await prove1({}, OLD, red)).proven.size).toBe(0);
      const unreviewed = await prove(red, { touched: OLD });
      expect([unreviewed.proven.size, unreviewed.changed]).toEqual([0, []]);
    });

    it('stays with the merge commit when its own run kept results or could not be read', async () => {
      const later = { [HEAD]: { 'a.test.ts': pass(3) } };
      const own = await prove({ ...later, [SHA]: { 'b.test.ts': pass(1) } });
      expect([own.proven.size, own.asked]).toEqual([0, [SHA]]);
      const unread = await prove(later, { own: 'unreadable' });
      expect([unread.proven.size, unread.asked]).toEqual([0, [SHA]]);
    });
  });

  it('reads one results artifact per downloaded directory, skipping one without results', () => {
    const dir = join(root, 'download');
    for (const [name, body] of [
      ['test-timings-ubuntu-latest-24.16.0-1', { files: {}, results: { 'a.test.ts': pass(1) } }],
      ['test-timings-ubuntu-latest-24.16.0-2', { files: {} }],
      ['test-timings-unit', { job: 'Tests', results: { 'b.test.ts': pass(1) } }],
    ] as const) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'test-timings.json'), JSON.stringify(body));
    }
    expect(readTestResultsArtifacts(dir).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'test-timings-ubuntu-latest-24.16.0-1', results: { 'a.test.ts': pass(1) } },
      { name: 'test-timings-unit', job: 'Tests', results: { 'b.test.ts': pass(1) } },
    ]);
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
    expect(proven.proven.size).toBe(0);
    expect(proven.problems).toEqual([
      expect.stringContaining(
        'evidence.ciChecks.jobs.tests in .cleo/project-context.json names no',
      ),
    ]);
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
