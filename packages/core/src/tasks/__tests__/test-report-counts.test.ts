/**
 * T14124 — one count reader for `test-run:` evidence and typed gates' minCount.
 *
 * Every format `test-run:` reads must count the same through a typed gate:
 * each fixture below is read by {@link readTestReport}, recorded as a
 * `test-run:` atom, and replayed on a gate's stdout with `minCount` set to its
 * pass count (passes) and one more (fails, naming the same count).
 *
 * @task T14124
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestGate } from '@cleocode/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateAtom } from '../evidence.js';
import { runGates } from '../gate-runner.js';
import { readTestReport, TEST_REPORT_FORMATS } from '../test-report-counts.js';
import { coveredTestFiles } from '../test-run-binding.js';

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cleo-report-counts-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'report-counts-fixture' }));
  await mkdir(join(root, '.cleo'));
  await writeFile(
    join(root, '.cleo/project-info.json'),
    JSON.stringify({ projectId: 'report-counts', projectHash: 'report-counts-path' }),
  );
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const startTime = Date.now();
const passing = (n: number) => Array.from({ length: n }, () => ({ status: 'passed' }));

/**
 * VidaPeps T2373, the real report shape (`node-test-events-v1`, redacted
 * keys and values from their receipt of a report whose sha256 is 074a695c…):
 * node-style counters (`tests`/`pass`/`fail`/`cancelled`/`skipped`/`todo`),
 * no `numTotalTests`, and one file whose 7 assertions all `passed`. Only the
 * `passed` status was observed, so no other spelling is invented here.
 */
const t2373 = {
  format: 'node-test-events-v1',
  root: '/work/T2373',
  runtime: { name: 'node' },
  startTime,
  endTime: startTime + 7962,
  complete: true,
  success: true,
  tests: 7,
  suites: 0,
  pass: 7,
  fail: 0,
  cancelled: 0,
  skipped: 0,
  todo: 0,
  suiteFailed: false,
  testResults: [
    {
      name: '/work/T2373/test/self-check.test.mjs',
      status: 'passed',
      assertionResults: Array.from({ length: 7 }, (_, i) => ({
        title: `case ${i + 1}`,
        status: 'passed',
        nesting: 0,
        entryFile: '/work/T2373/test/self-check.test.mjs',
        testId: `t${i + 1}`,
        parentId: null,
        testNumber: i + 1,
        line: 10 + i,
        column: 1,
      })),
    },
  ],
  validationErrors: [],
  rawEvents: [],
};

const vitest = {
  numTotalTests: 3,
  numPassedTests: 3,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
  success: true,
  startTime,
  testResults: [{ name: '/app/src/a.test.ts', status: 'passed', assertionResults: passing(3) }],
};

const playwright = {
  config: { rootDir: '/app/e2e' },
  suites: [
    {
      file: 'home.spec.ts',
      specs: [{ tests: [{ status: 'expected' }] }, { tests: [{ status: 'flaky' }] }],
    },
  ],
  stats: { expected: 1, skipped: 0, unexpected: 0, flaky: 1, startTime: new Date().toISOString() },
  errors: [],
};

const junit =
  '<?xml version="1.0"?>\n<testsuites><testsuite name="pkg" tests="2" failures="0" errors="0" skipped="0">' +
  '<testcase name="a" file="tests/test_a.py"/><testcase name="b" file="tests/test_a.py"/>' +
  '</testsuite></testsuites>\n';

const libtest = [
  { type: 'suite', event: 'started', test_count: 2 },
  { type: 'test', event: 'ok', name: 'crate::a' },
  { type: 'test', event: 'ok', name: 'crate::b' },
  { type: 'suite', event: 'ok', passed: 2, failed: 0, ignored: 0 },
]
  .map((line) => JSON.stringify(line))
  .join('\n');

const tapFixture = fileURLToPath(new URL('./fixtures/node24-tap/pass.tap', import.meta.url));

/** Each format, its text, and the counts both paths must agree on. */
const cases = async (): Promise<
  Array<{
    format: (typeof TEST_REPORT_FORMATS)[number];
    text: string;
    passed: number;
    total: number;
  }>
> => [
  { format: 'vitest/jest JSON', text: JSON.stringify(vitest), passed: 3, total: 3 },
  { format: 'node --test summary JSON', text: JSON.stringify(t2373), passed: 7, total: 7 },
  {
    format: 'runner summary JSON',
    text: JSON.stringify({ total: 4, passed: 3, failed: 0, skipped: 1 }),
    passed: 3,
    total: 4,
  },
  {
    format: 'node --test summary JSON',
    text: JSON.stringify({ tests: 2, pass: 2, fail: 0 }),
    passed: 2,
    total: 2,
  },
  { format: 'Playwright JSON', text: JSON.stringify(playwright), passed: 2, total: 2 },
  { format: 'JUnit XML', text: junit, passed: 2, total: 2 },
  { format: 'libtest JSON lines', text: libtest, passed: 2, total: 2 },
  // The fixture: # tests 3, # pass 2, # skipped 1.
  { format: 'node:test TAP', text: await readFile(tapFixture, 'utf-8'), passed: 2, total: 3 },
];

/** A typed gate replaying `text` on stdout. */
const replay = (text: string, minCount: number): TestGate => ({
  kind: 'test',
  description: 'report replay',
  command: process.execPath,
  args: ['-e', `process.stdout.write(${JSON.stringify(text)});`],
  expect: 'pass',
  minCount,
});

const runGate = async (gate: TestGate) => (await runGates([gate], { projectRoot: root }))[0];

describe('one count reader for test-run: and typed gates (T14124)', () => {
  it('AC2: every format reads as itself with its counts', async () => {
    for (const c of await cases()) {
      const read = readTestReport(c.text);
      expect(read?.ok, `${c.format}: ${JSON.stringify(read)}`).toBe(true);
      if (!read?.ok) continue;
      expect(read.format).toBe(c.format);
      expect([read.counts.passed, read.counts.total]).toEqual([c.passed, c.total]);
    }
  });

  it('AC1/AC2: a test-run: atom records the same pass count the reader reads', async () => {
    for (const [i, c] of (await cases()).entries()) {
      const file = `report-${i}.txt`;
      await writeFile(join(root, file), c.text);
      const r = await validateAtom({ kind: 'test-run', path: file }, root);
      expect(r.ok, `${c.format}: ${JSON.stringify(r)}`).toBe(true);
      expect(r.ok && r.atom.kind === 'test-run' && r.atom.passCount).toBe(c.passed);
    }
  });

  it('AC1/AC2: a typed gate counts the same: minCount = pass count passes, one more fails', async () => {
    for (const c of await cases()) {
      const met = await runGate(replay(c.text, c.passed));
      expect(met?.result, `${c.format}: ${met?.errorMessage}`).toBe('pass');
      const short = await runGate(replay(c.text, c.passed + 1));
      expect(short?.result, c.format).toBe('fail');
      expect(short?.errorMessage, c.format).toContain(`counts ${c.passed} passing tests`);
    }
  });

  it('AC3: the VidaPeps T2373 node:test event report passes a minCount 7 gate, its counters agreeing with its assertions', async () => {
    const read = readTestReport(JSON.stringify(t2373));
    expect(read?.ok, JSON.stringify(read)).toBe(true);
    expect(read?.ok && [read.format, read.counts.passed, read.counts.total]).toEqual([
      'node --test summary JSON',
      7,
      7,
    ]);
    const result = await runGate(replay(JSON.stringify(t2373), 7));
    expect(result?.result, result?.errorMessage).toBe('pass');
  });

  it('AC4: with no parsable report, the minCount refusal names every format tried', async () => {
    const result = await runGate(replay('7 tests passed\n', 1));
    expect(result?.result).toBe('error');
    expect(result?.errorMessage).toContain(`Formats tried: ${TEST_REPORT_FORMATS.join(', ')}`);
  });

  it('counters that contradict the report’s own test results are refused on both paths', async () => {
    const lying = { ...vitest, numTotalTests: 5, numPassedTests: 5 };
    const read = readTestReport(JSON.stringify(lying));
    expect(read?.ok).toBe(false);
    expect(read !== null && !read.ok && read.reason).toMatch(/contradict its own test results/);
    await writeFile(join(root, 'lying.json'), JSON.stringify(lying));
    const atom = await validateAtom({ kind: 'test-run', path: 'lying.json' }, root);
    expect(!atom.ok && atom.reason).toMatch(/contradict its own test results/);
    const gate = await runGate(replay(JSON.stringify(lying), 1));
    expect(gate?.result).toBe('error');
    expect(gate?.errorMessage).toMatch(/contradict its own test results/);
  });

  it('a failing report still counts for a gate (and fails it), while test-run: refuses it', async () => {
    const failing = {
      ...vitest,
      numPassedTests: 2,
      numFailedTests: 1,
      success: false,
      testResults: [
        {
          name: '/app/src/a.test.ts',
          status: 'failed',
          assertionResults: [...passing(2), { status: 'failed' }],
        },
      ],
    };
    const gate = await runGate(replay(JSON.stringify(failing), 1));
    expect(gate?.result).toBe('fail');
    expect(gate?.errorMessage).toMatch(/counts 1 failing/);
    await writeFile(join(root, 'failing.json'), JSON.stringify(failing));
    const atom = await validateAtom({ kind: 'test-run', path: 'failing.json' }, root);
    expect(!atom.ok && atom.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
  });
});

/**
 * T14161: `node --test --test-reporter=tap` reports a file with no tests as
 * one passing top-level test named after the file (`ok 1 - smoke/empty.test.mjs`,
 * `# tests 1`), so a `minCount: 1` gate passed on it. Fixtures are real Node
 * 26.12 output; Node 22.23 and 24.21 print the same lines but `duration_ms`.
 * Nothing in the TAP marks the file entry, so its name must be a file under
 * the run's cwd.
 */
describe('a node:test file with no tests counts zero (T14161)', () => {
  const tap = (name: string) =>
    readFile(fileURLToPath(new URL(`./fixtures/node26-tap/${name}.tap`, import.meta.url)), 'utf-8');

  beforeAll(async () => {
    await mkdir(join(root, 'smoke'), { recursive: true });
    await writeFile(join(root, 'smoke/empty.test.mjs'), '');
  });

  it('AC1: an empty file counts 0 and is refused on every path', async () => {
    const text = await tap('empty-file');
    const read = readTestReport(text, { cwd: root });
    expect(read?.ok).toBe(false);
    expect(read !== null && !read.ok && read.reason).toBe(
      'its TAP output reports zero tests (test files with no tests: smoke/empty.test.mjs)',
    );
    const gate = await runGate(replay(text, 1));
    expect(gate?.result).toBe('error');
    expect(gate?.errorMessage).toContain('test files with no tests: smoke/empty.test.mjs');
    await writeFile(join(root, 'empty.tap'), text);
    const atom = await validateAtom({ kind: 'test-run', path: 'empty.tap' }, root);
    expect(!atom.ok && atom.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
  });

  it.each([
    ['two top-level tests', 'two-tests'],
    ['a describe holding two tests', 'describe-two'],
    ['an empty file run beside two tests', 'empty-and-two'],
  ])('AC2: %s count 2', async (_label, name) => {
    const read = readTestReport(await tap(name), { cwd: root });
    expect(read?.ok, JSON.stringify(read)).toBe(true);
    expect(read?.ok && [read.counts.passed, read.counts.total]).toEqual([2, 2]);
  });

  it('without a cwd, or for a name escaping it, the entry still counts as a test', async () => {
    const text = await tap('empty-file');
    const unknown = readTestReport(text);
    expect(unknown?.ok && unknown.counts.passed).toBe(1);
    const outside = join(root, 'inner');
    await mkdir(outside, { recursive: true });
    const escaped = text.replaceAll('smoke/empty.test.mjs', '../smoke/empty.test.mjs');
    const read = readTestReport(escaped, { cwd: outside });
    expect(read?.ok && read.counts.passed).toBe(1);
  });

  it('AC1: a live node --test run of an empty file fails a minCount 1 gate', async () => {
    const result = await runGate({
      ...replay('', 1),
      args: ['--test', '--test-reporter=tap', 'smoke/empty.test.mjs'],
    });
    expect(result?.result).toBe('error');
    expect(result?.errorMessage).toContain('zero tests');
  });
});

/**
 * T14927: node:test's TAP names no test files, so its report covered none of
 * a change's packages. Its JUnit reporter names each test's file; the
 * fixture is real Node 26.12 `--test-reporter=junit` output with the run's
 * directory replaced by the test root.
 */
describe('node:test JUnit output maps to its test files (T14927)', () => {
  const nodeJunit = (dir: string, extra = '', summary = { tests: 5, pass: 4, fail: 0 }) =>
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuites>',
      `\t<testcase name="top a" time="0.000476" classname="test" file="${dir}/a.test.mjs"/>`,
      '\t<testsuite name="grp" time="0.001011" disabled="0" errors="0" tests="2" failures="0" skipped="0" timestamp="2026-12-15T04:17:17.348Z" hostname="h">',
      `\t\t<testcase name="inner" time="0.000092" classname="grp" file="${dir}/a.test.mjs"/>`,
      '\t\t<testsuite name="deep" time="0.000710" disabled="0" errors="0" tests="1" failures="0" skipped="0" timestamp="2026-12-15T04:17:17.348Z" hostname="h">',
      `\t\t\t<testcase name="x" time="0.000591" classname="grp.deep" file="${dir}/a.test.mjs"/>`,
      '\t\t</testsuite>',
      '\t</testsuite>',
      `\t<testcase name="top b" time="0.000372" classname="test" file="${dir}/sub/b.test.mjs"/>`,
      `\t<testcase name="fails b" time="0.000094" classname="test" file="${dir}/sub/b.test.mjs">`,
      '\t\t<skipped type="skipped" message="true"/>',
      '\t</testcase>',
      extra,
      `\t<!-- tests ${summary.tests} -->`,
      '\t<!-- suites 2 -->',
      `\t<!-- pass ${summary.pass} -->`,
      `\t<!-- fail ${summary.fail} -->`,
      '\t<!-- cancelled 0 -->',
      '\t<!-- skipped 1 -->',
      '\t<!-- todo 0 -->',
      '\t<!-- duration_ms 139.471292 -->',
      '</testsuites>',
      '',
    ].join('\n');

  it('AC3: nested describes and top-level tests count, each under its file', async () => {
    const read = readTestReport(nodeJunit(root));
    expect(read?.ok, JSON.stringify(read)).toBe(true);
    if (!read?.ok) return;
    expect([read.format, read.counts.passed, read.counts.total]).toEqual(['JUnit XML', 4, 5]);
    expect(coveredTestFiles(read.report, root)).toEqual(['a.test.mjs', 'sub/b.test.mjs']);
    await writeFile(join(root, 'node-junit.xml'), nodeJunit(root));
    const atom = await validateAtom({ kind: 'test-run', path: 'node-junit.xml' }, root);
    expect(atom.ok, JSON.stringify(atom)).toBe(true);
    expect(atom.ok && atom.atom.kind === 'test-run' && atom.atom.testFiles).toEqual([
      'a.test.mjs',
      'sub/b.test.mjs',
    ]);
  });

  it('a file with no tests counts zero, as in TAP (T14161)', () => {
    const empty = `\t<testcase name="empty.test.mjs" time="0.07" classname="test" file="${root}/empty.test.mjs"/>`;
    const read = readTestReport(nodeJunit(root, empty, { tests: 6, pass: 5, fail: 0 }));
    expect(read?.ok && [read.counts.passed, read.counts.total]).toEqual([4, 5]);
    expect(read?.ok && coveredTestFiles(read.report, root)).not.toContain('empty.test.mjs');
  });

  it('a failing test fails the report; a summary its testcases contradict is refused', () => {
    const failing = `\t<testcase name="bad" classname="test" file="${root}/c.test.mjs"><failure type="testCodeFailure" message="x"/></testcase>`;
    const read = readTestReport(nodeJunit(root, failing, { tests: 6, pass: 4, fail: 1 }));
    expect(read?.ok && read.counts.failed).toBe(1);
    const lying = readTestReport(nodeJunit(root, '', { tests: 9, pass: 8, fail: 0 }));
    expect(lying !== null && !lying.ok && lying.reason).toMatch(
      /node:test JUnit summary states 9 tests/,
    );
  });

  it('a failing vitest JSON report quoting node JUnit in a failure message reads as failed JSON', () => {
    // The reviewer's reproduction: one failing test whose failure message holds
    // a passing node:test JUnit document, summary comments and all.
    const vitest = {
      numTotalTests: 1,
      numPassedTests: 0,
      numFailedTests: 1,
      numPendingTests: 0,
      numTodoTests: 0,
      startTime,
      testResults: [
        {
          name: join(root, 'a.test.ts'),
          status: 'failed',
          assertionResults: [
            {
              status: 'failed',
              failureMessages: [nodeJunit(root, '', { tests: 1, pass: 1, fail: 0 })],
            },
          ],
        },
      ],
    };
    const read = readTestReport(JSON.stringify(vitest));
    expect(read?.format, JSON.stringify(read)).toBe('vitest/jest JSON');
    expect(read?.ok && [read.counts.passed, read.counts.failed]).toEqual([0, 1]);
  });

  it('a JUnit document inside a JSON string field is never read as JUnit', () => {
    const read = readTestReport(
      JSON.stringify({ total: 2, passed: 1, failed: 1, log: nodeJunit(root) }),
    );
    expect(read?.format, JSON.stringify(read)).toBe('runner summary JSON');
    expect(read?.ok && read.counts.failed).toBe(1);
    // A JUnit document quoted in a CDATA failure message supplies no node summary.
    const quoted = [
      '<?xml version="1.0"?>',
      '<testsuites><testsuite name="s" tests="1" failures="1">',
      `<testcase name="t" classname="c" file="${root}/a.test.mjs"><failure><![CDATA[`,
      '<testsuites><!-- tests 1 --><!-- pass 1 --><!-- fail 0 --></testsuites>',
      ']]></failure></testcase>',
      '</testsuite></testsuites>',
    ].join('\n');
    const xml = readTestReport(quoted);
    expect(xml?.ok && xml.counts.failed, JSON.stringify(xml)).toBe(1);
  });
});

/** T14927: a migration dry-run receipt reads as one passing test per migration. */
describe('a migration dry-run receipt (T14927)', () => {
  const receipt = {
    kind: 'migration-dry-run',
    command: ['pnpm', 'drizzle-kit', 'migrate', '--dry-run'],
    exitCode: 0,
    migrations: [
      { path: 'db/migrations/0001_a.sql', sha256: 'a'.repeat(64) },
      { path: 'db/migrations/0002_b.sql', sha256: 'b'.repeat(64) },
    ],
    startTime,
  };

  it('refuses "migrations" on any report that is not a validated receipt', () => {
    // A plain runner summary naming migrations: no kind, command or exit code.
    const summary = readTestReport(
      JSON.stringify({
        total: 1,
        passed: 1,
        failed: 0,
        migrations: [{ path: 'db/migrations/0001_a.sql', sha256: 'a'.repeat(64) }],
      }),
    );
    expect(summary?.ok).toBe(false);
    expect(!summary?.ok && summary?.reason).toMatch(/carries "migrations" but is not a migration/);
    // Malformed migrations on a receipt: refused, never thrown.
    for (const migrations of ['x', [{ path: 'a.sql' }], [], null]) {
      const read = readTestReport(JSON.stringify({ ...receipt, migrations }));
      expect(read?.ok, JSON.stringify(migrations)).toBe(false);
      expect(!read?.ok && read?.codeName).toBe('E_EVIDENCE_INVALID');
    }
  });

  it('AC1: reads as its own format, lists no test files, and carries its migrations', () => {
    const read = readTestReport(JSON.stringify(receipt));
    expect(read?.ok, JSON.stringify(read)).toBe(true);
    if (!read?.ok) return;
    expect([read.format, read.counts.passed, read.counts.total]).toEqual([
      'migration dry-run receipt',
      2,
      2,
    ]);
    expect(coveredTestFiles(read.report, root)).toEqual([]);
    expect(read.report.migrations).toEqual(receipt.migrations);
  });

  it('refuses a malformed or failed receipt', () => {
    const failed = readTestReport(JSON.stringify({ ...receipt, exitCode: 2 }));
    expect(failed !== null && !failed.ok && failed.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
    const empty = readTestReport(JSON.stringify({ ...receipt, migrations: [] }));
    expect(empty !== null && !empty.ok && empty.reason).toMatch(/needs "migrations"/);
    const unhashed = readTestReport(
      JSON.stringify({ ...receipt, migrations: ['db/migrations/0001_a.sql'] }),
    );
    expect(unhashed !== null && !unhashed.ok && unhashed.reason).toMatch(/"sha256"/);
    // M1: a receipt of a command that is not a migration dry-run is not evidence.
    // A word match is not enough: the program run must be the migrator.
    for (const command of [
      ['true'],
      ['pnpm', 'drizzle-kit', 'migrate'],
      ['echo', 'migrate', '--dry-run'],
      ['pnpm', 'exec', 'echo', 'prisma', 'migrate', '--dry-run'],
    ]) {
      const read = readTestReport(JSON.stringify({ ...receipt, command }));
      expect(read !== null && !read.ok && read.reason, command.join(' ')).toMatch(
        /is not a migration dry-run/,
      );
    }
  });
});
