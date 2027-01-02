/**
 * T14149 — repeat-run.yml and scripts/ci-repeat-run.mjs.
 *
 * The workflow repeats one test file N times on a branch so a criterion that needs
 * a heavy or repeated run is proven in CI. Its inputs are user-supplied, so
 * none may reach a shell: they pass through `env:` and are validated before
 * anything runs.
 *
 * @task T14149
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  failureLines,
  MAX_REPEAT_RUNS,
  outputTail,
  runCounts,
  validateRepeatInputs,
} from '../ci-repeat-run.mjs';

const WORKFLOW = '.github/workflows/repeat-run.yml';
const doc = () => parseYaml(readFileSync(WORKFLOW, 'utf8'));
const tracked = () => true;

describe('repeat-run.yml structure (T14149)', () => {
  it('no run: block interpolates a dispatch input', () => {
    for (const [name, job] of Object.entries(doc().jobs)) {
      for (const step of job.steps ?? []) {
        if (typeof step.run !== 'string') continue;
        expect(step.run, `${name}: ${step.name ?? step.run}`).not.toMatch(/\$\{\{\s*inputs\./);
        expect(step.run).not.toMatch(/\$\{\{\s*github\.event\.inputs\./);
      }
    }
  });

  it('runs only on branches, under a bounded timeout, and only on workflow_dispatch', () => {
    const d = doc();
    expect(Object.keys(d.on)).toEqual(['workflow_dispatch']);
    expect(d.jobs.repeat.if).toBe("startsWith(github.ref, 'refs/heads/') && inputs.commit == ''");
    expect(d.jobs.repeat['timeout-minutes']).toBeLessThanOrEqual(90);
    expect(d.permissions).toEqual({ contents: 'read' });
  });

  it('keeps repeats out of the live main CI concurrency group', () => {
    expect(doc().concurrency.group).toMatch(/^repeat-run-/);
  });

  it('runs at most three changed-tests runs at once, three more with extra, and drops none (T16451)', () => {
    const { group, queue } = doc().concurrency;
    const expressions = [...group.matchAll(/\$\{\{(.*?)\}\}/gs)].map((m) => m[1]);
    const line = (runNumber, commit, test = '', extra = false) =>
      expressions
        .map((expression) =>
          new Function('inputs', 'github', 'format', 'endsWith', `return ${expression}`)(
            { commit, test, extra },
            { sha: 'sha', run_number: String(runNumber) },
            (_, a, b) => `${a}-${b}`,
            (text, end) => text.endsWith(end),
          ),
        )
        .join('');
    const lines = (extra) =>
      new Set(Array.from({ length: 30 }, (_, n) => line(n + 100, `commit${n}`, '', extra)));
    expect([...lines(false)].sort()).toEqual(['commit-1', 'commit-2', 'commit-3']);
    expect([...lines(true)].sort()).toEqual(['extra-commit-1', 'extra-commit-2', 'extra-commit-3']);
    expect(queue).toBe('max');
    // A repeated test keeps its own line.
    expect(line(7, '', 'x.test.ts')).toBe('sha-x.test.ts');
  });

  it('hands main to the selection, so that files only main changed never count (T16451)', () => {
    const select = doc().jobs['changed-tests'].steps.find((s) => s.id === 'select');
    expect(select.run).toMatch(/ci-changed-tests\.mjs" FETCH_HEAD HEAD origin\/main$/m);
  });

  it('names the test and count in the run title, which cleo cross-checks with the report', () => {
    // A run of the changed tests has another title, so it never reads as a repeat (T16448).
    expect(doc()['run-name']).toMatch(
      /^\$\{\{ inputs\.commit && format\('changed-tests .*\) \|\| format\('repeat-run \{0\} x\{1\}', inputs\.test, inputs\.runs\) \}\}$/,
    );
  });
});

describe('validateRepeatInputs (T14149)', () => {
  it.each([
    ['refs/heads/main', 0],
    ['refs/heads/task/T14620', 0],
    ['refs/tags/v2026.11.1', 1],
    ['refs/pull/1/merge', 1],
  ])('validates a dispatch on %s with exit %i', (ref, status) => {
    const child = spawnSync(process.execPath, ['scripts/ci-repeat-run.mjs', 'validate'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_REF: ref,
        REPEAT_TEST: 'scripts/__tests__/ci-repeat-run.test.mjs',
        REPEAT_RUNS: '50',
        REPEAT_TEST_NAME: '',
      },
    });
    expect(child.status, child.stderr).toBe(status);
  });

  it.each([
    ['refs/heads/main', 1],
    ['refs/heads/task/T14620', 0],
  ])('limits named-test repeats on %s with exit %i', (ref, status) => {
    const child = spawnSync(process.execPath, ['scripts/ci-repeat-run.mjs', 'validate'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_REF: ref,
        REPEAT_TEST: 'scripts/__tests__/ci-repeat-run.test.mjs',
        REPEAT_RUNS: '50',
        REPEAT_TEST_NAME: 'waits for a preceding CLEO command',
      },
    });
    expect(child.status, child.stderr).toBe(status);
  });

  it('accepts a tracked repo-relative test file and a count of 1-200', () => {
    expect(
      validateRepeatInputs(
        { test: 'packages/core/src/a/__tests__/b.test.ts', runs: '50' },
        tracked,
      ),
    ).toEqual({ ok: true, test: 'packages/core/src/a/__tests__/b.test.ts', runs: 50 });
    expect(
      validateRepeatInputs({ test: 'scripts/__tests__/x.test.mjs', runs: '200' }, tracked).ok,
    ).toBe(true);
  });

  it('refuses a path with .., an absolute path, a non-test file or shell syntax', () => {
    for (const test of [
      '../etc/passwd.test.ts',
      'packages/../../x.test.ts',
      '/abs/x.test.ts',
      'packages/core/src/a.ts',
      'x.test.ts; rm -rf /',
      '$(id).test.ts',
      'a b.test.ts',
    ]) {
      expect(validateRepeatInputs({ test, runs: '5' }, tracked).ok, test).toBe(false);
    }
  });

  it('refuses an untracked file', () => {
    expect(validateRepeatInputs({ test: 'a.test.ts', runs: '5' }, () => false)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('not a tracked file'),
    });
  });

  it('refuses a count that is not an integer from 1 to 200', () => {
    for (const runs of ['0', '201', '-1', '1.5', '5; id', '', 'fifty']) {
      expect(validateRepeatInputs({ test: 'a.test.ts', runs }, tracked).ok, runs).toBe(false);
    }
    expect(MAX_REPEAT_RUNS).toBe(200);
  });
});

describe('runCounts (T14149)', () => {
  it("reads a vitest JSON report's counts and files", () => {
    expect(
      runCounts({
        numTotalTests: 3,
        numPassedTests: 3,
        numFailedTests: 0,
        testResults: [{ name: '/w/a.test.ts' }],
      }),
    ).toEqual({ numTotalTests: 3, numPassedTests: 3, numFailedTests: 0, files: ['/w/a.test.ts'] });
    expect(runCounts(null)).toEqual({
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      files: [],
    });
  });
});

describe('failed tests by name (T16753)', () => {
  const failed = (fullName, message) => ({
    status: 'failed',
    fullName,
    failureMessages: [message],
  });
  const suite = (assertionResults, message = '') => ({
    name: '/w/scripts/a.test.ts',
    status: 'failed',
    message,
    assertionResults,
  });
  const lines = (...testResults) => failureLines({ testResults }, '/w');

  const MIXED = {
    numTotalTests: 2,
    numPassedTests: 1,
    numFailedTests: 1,
    testResults: [
      {
        name: join(process.cwd(), 'scripts/a.test.ts'),
        status: 'failed',
        message: '',
        assertionResults: [
          { status: 'passed', fullName: 'adds', failureMessages: [] },
          failed('subtracts', 'AssertionError: expected 1 to be 2\n    at a.test.ts:3:1'),
        ],
      },
    ],
  };
  const LINE = '- `subtracts` in `scripts/a.test.ts`: `AssertionError: expected 1 to be 2`';

  it('names only the failed test, with its file and the first line of its message', () => {
    expect(failureLines(MIXED)).toEqual([LINE]);
    expect(lines({ ...suite([{ status: 'passed', fullName: 'adds' }]), status: 'passed' })).toEqual(
      [],
    );
    expect(failureLines(null)).toEqual([]);
  });

  it('names a file that failed before any test ran, with its message', () => {
    expect(lines(suite([], "Cannot find module './gone.js'\nmore"))).toEqual([
      "- `scripts/a.test.ts` failed as a file: `Cannot find module './gone.js'`",
    ]);
    expect(lines(suite([]))).toEqual([
      '- `scripts/a.test.ts` failed as a file: `no message in the report, see the log`',
    ]);
  });

  it('masks secret values in names and messages before it shortens them', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const [line] = lines(
      suite([failed(`reads ${token}`, `Error: ${'x '.repeat(140)}${token} password: hunter2`)]),
    );
    expect(line).toContain('reads [REDACTED]');
    expect(line).not.toContain('ghp_');
    expect(lines(suite([failed('b', 'Error: password: hunter2')]))[0]).not.toContain('hunter2');
  });

  it('masks a token that the limit on long text would cut (T16753 review)', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const [line] = lines(suite([failed('b', `Error:${' '.repeat(9964)}${token}`)]));
    expect(line).toBe('- `b` in `scripts/a.test.ts`: `Error: [REDACTED]`');
    // Without blanks to shrink, the word at the cut goes.
    const [tail] = outputTail(`Error:${' '.repeat(9964)}${token}`);
    expect(tail).not.toContain('ghp_');
  });

  it('says that a line is too long when it has no blank to cut at', () => {
    const long = 'x'.repeat(10_001);
    expect(lines(suite([failed('b', long)]))[0]).toMatch(/: `\(line too long\)`$/);
    expect(outputTail(long)).toEqual(['| (line too long)']);
  });

  it('names at most 50 failed tests and counts the others', () => {
    const many = (n) => lines(suite(Array.from({ length: n }, (_, i) => failed(`t${i}`, 'E'))));
    expect(many(50)).toHaveLength(50);
    expect(many(53)).toHaveLength(51);
    expect(many(53).at(-1)).toBe('- … and 3 more');
  });

  it('prints the last 200 lines of the output, masked and without workflow commands', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const out = outputTail(
      `first\n${'x\n'.repeat(197)}\u001b[31mError: ${token}\u001b[0m\r::error::a\n  ##[error]b\n`,
    );
    expect(out).toHaveLength(200);
    expect(out.slice(-3)).toEqual(['| Error: [REDACTED]', '| ::error::a', '|   ## [error]b']);
  });

  it('shortens a long message', () => {
    const [line] = lines(suite([failed('b', `Error: ${'x '.repeat(5000)}`)]));
    expect(line).toMatch(/…`$/);
    expect(line.length).toBeLessThan(400);
  });

  it('gives GitHub no workflow command and keeps the Markdown whole', () => {
    const out = lines(
      suite([
        failed('::error::a\n::add-mask::b', '::stop-commands::x'),
        failed('##[error]c', 'Error: `</code>\r::d'),
      ]),
    );
    expect(out).toHaveLength(2);
    for (const line of out) {
      expect(line).toMatch(/^- `[^`]+` in `[^`]+`: `[^`]+`$/);
      expect(line).not.toMatch(/[\r\n]|##\[/);
    }
  });

  describe('as a command', () => {
    let dir;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'repeat-run-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    /** Run the script with a `pnpm` that prints, writes `report` and exits with `exit`. */
    const run = (args, report, exit = 0, testName = '', limitMs = '') => {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(dir, 'in.json'), JSON.stringify(report));
      writeFileSync(
        join(bin, 'pnpm'),
        `#!/bin/sh\necho from-stdout\necho ::error::from-stderr >&2\nfor a in "$@"; do case "$a" in --outputFile=*) cp "$FAKE_REPORT" "\${a#--outputFile=}";; esac; done\nexit ${exit}\n`,
        { mode: 0o755 },
      );
      const child = spawnSync(process.execPath, ['scripts/ci-repeat-run.mjs', ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          FAKE_REPORT: join(dir, 'in.json'),
          GITHUB_REF: 'refs/heads/task/T16753',
          GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
          REPEAT_OUT: join(dir, 'out'),
          REPEAT_TEST: 'scripts/__tests__/ci-repeat-run.test.mjs',
          REPEAT_RUNS: '2',
          REPEAT_TEST_NAME: testName,
          REPEAT_LIMIT_MS: limitMs,
        },
      });
      const summary = join(dir, 'summary.md');
      return { ...child, summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' };
    };

    it('a failed repeat names the test in the log and the summary, and still exits 1', () => {
      const r = run(['run'], MIXED, 1);
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).toContain(LINE);
      expect(r.stdout).toContain('| from-stdout\n| ::error::from-stderr\n');
      expect(r.stderr).not.toContain('from-stderr');
      expect(r.summary).toBe(`### Failed tests\n\n${LINE}\n`);
      expect(r.stderr).toContain('run 1 of 2 failed (exit 1, 1 failed, 1 passed)');
      const saved = JSON.parse(readFileSync(join(dir, 'out/repeat-report.json'), 'utf8'));
      expect(saved.iterations).toEqual([
        {
          run: 1,
          exitCode: 1,
          numTotalTests: 2,
          numPassedTests: 1,
          numFailedTests: 1,
          files: [MIXED.testResults[0].name],
        },
      ]);
    });

    it('a passing repeat prints only its counts', () => {
      const r = run(['run'], { numTotalTests: 1, numPassedTests: 1, numFailedTests: 0 });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(
        'repeat-run: run 1/2 passed (1 tests)\nrepeat-run: run 2/2 passed (1 tests)\n' +
          'repeat-run: all 2 runs of scripts/__tests__/ci-repeat-run.test.mjs passed\n',
      );
      expect(r.stderr).not.toContain('from-stderr');
      expect(r.summary).toBe('');
    });

    it.each([
      [['run'], '$(kill -9 $$)', null, '(signal SIGKILL) and left no readable test report'],
      [['run'], 1, { numPassedTests: 1 }, '(exit 1) but its report names no failed test'],
      [['failures', 'gone.json'], 0, null, 'The run failed and left no readable test report'],
    ])('says so when no failed test is named: %j, exit %s', (args, exit, report, text) => {
      const r = run(args, report, exit);
      expect(r.status, r.stderr).toBe(args[0] === 'run' ? 1 : 0);
      expect(r.stdout).toContain(text);
      expect(r.summary).toContain(text);
    });

    it('stops a hung run with its workers when the time is over, and prints its output', async () => {
      const hang = '$(sleep 60 & echo $! > "$FAKE_REPORT.pid"; wait)';
      const r = run(['run'], null, hang, '', '3000');
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).toContain('| from-stdout\n');
      expect(r.stdout).toContain('the time ran out');
      expect(r.summary).toContain('the time ran out');
      expect(r.stderr).toContain('run 1 of 2 failed (stopped: the time ran out');
      const worker = Number(readFileSync(join(dir, 'in.json.pid'), 'utf8'));
      await expect
        .poll(() => {
          try {
            return process.kill(worker, 0);
          } catch (error) {
            return error.code;
          }
        })
        .toBe('ESRCH');
    });

    it('says that no test ran when the name pattern matches none', () => {
      const report = { numTotalTests: 3, numPassedTests: 0, numFailedTests: 0, testResults: [] };
      const r = run(['run'], report, 0, 'no such test');
      expect(r.status, r.stderr).toBe(1);
      expect(r.summary).toContain('No test ran with the name pattern `no such test`.');
      expect(r.stdout).not.toContain('unhandled error');
    });

    it('names the failures of the report it is given, as the changed-tests mode does', () => {
      const r = run(['failures', join(dir, 'in.json')], MIXED);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(LINE);
      expect(r.summary).toContain(LINE);
    });
  });

  it('the changed-tests mode writes the report that its next step reads', () => {
    const { steps } = doc().jobs['changed-tests'];
    const at = steps.findIndex((s) => s.id === 'tests');
    expect(steps[at].run).toContain('--outputFile.json="$RUNNER_TEMP/changed-tests.json"');
    expect(steps[at + 1].if).toContain("steps.tests.outcome == 'failure'");
    expect(steps[at + 1].run).toBe(
      'node "$RUNNER_TEMP/selection/scripts/ci-repeat-run.mjs" failures "$RUNNER_TEMP/changed-tests.json"',
    );
    // The script runs from the partial checkout, so what it imports must be in there.
    const selection = steps.find((s) => s.with?.path === '.selection');
    expect(selection.with['sparse-checkout'].split('\n')).toContain('packages/utils/src');
  });
});
