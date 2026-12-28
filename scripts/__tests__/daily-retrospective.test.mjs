/**
 * T16066: fixed finding keys, and an unread source is never shown as zero.
 * Pure functions only: no GitHub or CLEO call.
 */

import { describe, expect, it } from 'vitest';
import { countFailedSteps, findings, parseDate, render, slug } from '../daily-retrospective.mjs';

const unit = (shard) => ({
  name: `Unit Tests (ubuntu-latest, shard ${shard})`,
  step: `Run unit tests (shard ${shard}/8)`,
});
const run = (event, ...jobs) => ({ event, jobs: [...jobs, { name: 'CI', step: 'Aggregate' }] });
const RUNS = [
  run('pull_request', unit(2), unit(5)),
  run('pull_request', unit(7), { name: 'CI (draft, lint only)', step: 'Aggregate' }),
  run('push', unit(1), { name: 'Type Check', step: 'Type check with project references' }),
];
const facts = (runs) => ({
  github: {
    merged: 2,
    medianHours: 1.5,
    releases: [],
    latestRelease: { tag: 'v1', publishedAt: '2026-12-23T00:00:00Z' },
    mergedSinceRelease: 9,
    openIssues: 3,
    newIssues: [12],
  },
  ci: {
    total: 10,
    success: 3,
    failure: 3,
    cancelled: 4,
    readRuns: 3,
    steps: countFailedSteps(runs),
  },
  tasks: { created: 5, completed: 2, pending: 90 },
  reports: [
    { id: 'T1', open: 2, total: 3 },
    { id: 'T2', open: 0, total: 4 },
  ],
  doctor: { warnings: ['store_size'] },
});

describe('daily retrospective (T16066)', () => {
  it('drops shard numbers and task ids from a key', () => {
    expect(slug('Flaky Quarantine Budget (T14257)')).toBe('flaky-quarantine-budget');
    expect(slug('Run unit tests (shard 2/8)')).toBe('run-unit-tests');
    expect(slug('Docs Rot Check T15169 2/3')).toBe('docs-rot-check');
  });

  it('counts a step once per run and leaves out the CI aggregate', () => {
    expect(countFailedSteps(RUNS)).toEqual([
      { key: 'ci:unit-tests:run-unit-tests', job: 'unit-tests', runs: 3, main: 1 },
      {
        key: 'ci:type-check:type-check-with-project-references',
        job: 'type-check',
        runs: 1,
        main: 1,
      },
    ]);
  });

  it('gives the same keys for the same day, whatever the order of the runs', () => {
    const keys = findings(facts(RUNS)).map((f) => f.key);
    expect(keys).toEqual([
      'release:unreleased',
      'ci:cancelled',
      'ci:unit-tests:run-unit-tests',
      'doctor:store_size',
      'report:T1',
      'board:growth',
      'issue:12',
    ]);
    expect(findings(facts([...RUNS].reverse())).map((f) => f.key)).toEqual(keys);
  });

  it('names a source that was not read and never shows it as zero', () => {
    const text = render('2026-12-27', {
      github: null,
      ci: null,
      tasks: null,
      reports: null,
      doctor: null,
    });
    expect(text.match(/: not read$/gm)).toHaveLength(7);
    expect(text).not.toMatch(/: 0\b/);
  });

  it('defaults to the last complete UTC day and refuses anything else it does not know', () => {
    const now = Date.parse('2026-12-28T03:00:00Z');
    expect(parseDate([], now)).toBe('2026-12-27');
    expect(parseDate(['--date', '2026-12-01'], now)).toBe('2026-12-01');
    for (const bad of ['status', '--date', '--date 2026-02-30', '--date 2026-12-01 x']) {
      expect(() => parseDate(bad.split(' '), now)).toThrow('usage');
    }
  });
});
