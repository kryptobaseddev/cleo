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

describe('the workflows', () => {
  const load = (name) =>
    parseYaml(readFileSync(path.join(REPO_ROOT, '.github/workflows', name), 'utf8'));
  const find = (job) => job.steps.find((s) => s.run === 'node scripts/macos-main-fresh.mjs');

  it('release.yml publishes only after the run it found or started is green', () => {
    const { publish, 'macos-main': job } = load('release.yml').jobs;
    expect(publish.needs).toContain('macos-main');
    // The default condition: a failed or cancelled job before it stops the publish.
    expect(publish.if).toBeUndefined();
    // A skipped job would skip the jobs after `publish`, so a canary skips the steps.
    expect(job.if).toBeUndefined();
    expect(job.permissions.actions).toBe('write');
    const first = find(job);
    expect(first.if).toBe("!contains(inputs.version || github.ref_name, '-')");
    const wait = job.steps.find((s) => s.run?.includes('--wait'));
    expect(wait.if).toBe(`steps.${first.id}.outputs.run != ''`);
    for (const step of job.steps) expect(step['continue-on-error']).toBeUndefined();
  });

  it('release-prepare.yml starts the run early and does not wait for it', () => {
    const { jobs, permissions } = load('release-prepare.yml');
    const step = find(jobs['dispatch-preconditions']);
    expect(step.env.GH_TOKEN).toContain('github.token');
    expect(step['continue-on-error']).toBe(true);
    expect(permissions.actions).toBe('write');
  });
});
