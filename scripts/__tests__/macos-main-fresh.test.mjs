/** The full macOS suite a release rests on (T16445, T16450). */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { macosEvidence } from '../macos-main-fresh.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = Date.parse('2026-12-29T12:00:00Z');
const run = (conclusion, hoursAgo, headSha = 'same') => ({
  databaseId: hoursAgo,
  status: conclusion === null ? 'queued' : 'completed',
  conclusion,
  startedAt: new Date(NOW - hoursAgo * 3_600_000).toISOString(),
  headSha,
});
const evidence = (...runs) => {
  const found = macosEvidence(runs, NOW, (sha) => sha === 'same');
  return [found.state, found.run?.databaseId];
};

describe('macosEvidence', () => {
  it('is green after a green run of the last 24 hours, cancelled runs aside', () => {
    expect(evidence(run('success', 23))).toEqual(['green', 23]);
    expect(evidence(run('cancelled', 1), run('success', 23))).toEqual(['green', 23]);
  });

  it('is red after a red run on this source, also when an older one was green', () => {
    expect(evidence(run('failure', 2), run('success', 8))).toEqual(['red', 2]);
  });

  it('starts one after an old or no finished run', () => {
    for (const runs of [[run('success', 25)], [run('failure', 25)], [run('cancelled', 1)], []]) {
      expect(evidence(...runs)).toEqual(['start', undefined]);
    }
  });

  it('does not count a run that a Mac-relevant change follows', () => {
    expect(evidence(run('success', 2, 'older'))).toEqual(['start', undefined]);
    expect(evidence(run('failure', 2, 'older'), run('success', 3))).toEqual(['green', 3]);
    expect(evidence(run(null, 1, 'older'))).toEqual(['start', undefined]);
  });

  it('waits for a run on this source that waits or runs', () => {
    expect(evidence(run(null, 0), run('failure', 9))).toEqual(['wait', 0]);
  });
});

describe('release-prepare.yml', () => {
  const { jobs, permissions } = parseYaml(
    readFileSync(path.join(REPO_ROOT, '.github/workflows/release-prepare.yml'), 'utf8'),
  );

  it('asks first, with a token that may start a workflow, and stops when it cannot tell', () => {
    const step = jobs['dispatch-preconditions'].steps.find(
      (s) => s.run === 'node scripts/macos-main-fresh.mjs',
    );
    expect(step.env.GH_TOKEN).toContain('github.token');
    expect(step['continue-on-error']).toBeUndefined();
    expect(permissions.actions).toBe('write');
    expect(jobs['dispatch-preconditions'].outputs['macos-run']).toContain(
      `steps.${step.id}.outputs.run`,
    );
  });

  it('opens no release pull request before the run it waits for is green', () => {
    expect(jobs['macos-main'].if).toBe("needs.dispatch-preconditions.outputs.macos-run != ''");
    expect(jobs.prepare.needs).toContain('macos-main');
    const holds = (result, waited) =>
      new Function(
        'needs',
        'always',
        `return (${jobs.prepare.if.replace(/\.(dispatch-preconditions|preflight-[a-z-]+|macos-main|macos-run|test-nodes)/g, "['$1']")});`,
      )(
        {
          'dispatch-preconditions': {
            result: 'success',
            outputs: { 'macos-run': waited, 'test-nodes': '[]' },
          },
          'preflight-lint-typecheck': { result: 'success' },
          'preflight-test': { result: 'skipped' },
          'preflight-build': { result: 'success' },
          'macos-main': { result },
        },
        () => true,
      );
    expect(holds('success', '7')).toBe(true);
    expect(holds('skipped', '')).toBe(true);
    expect(holds('failure', '7')).toBe(false);
    expect(holds('cancelled', '7')).toBe(false);
    expect(holds('skipped', '7')).toBe(false);
  });
});
