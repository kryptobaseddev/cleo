/** When release preparation starts the full macOS suite on main (T16445). */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { macosRunNeeded } from '../macos-main-fresh.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = Date.parse('2026-12-29T12:00:00Z');
const run = (conclusion, hoursAgo, status = 'completed') => ({
  status,
  conclusion,
  createdAt: new Date(NOW - hoursAgo * 3_600_000).toISOString(),
});

describe('macosRunNeeded', () => {
  it('is not needed after a green run of the last 24 hours, cancelled runs aside', () => {
    expect(macosRunNeeded([run('success', 23)], NOW).needed).toBe(false);
    expect(macosRunNeeded([run('cancelled', 1), run('success', 23)], NOW).needed).toBe(false);
  });

  it('is needed after a red, an old or no finished run', () => {
    expect(macosRunNeeded([run('failure', 2), run('success', 8)], NOW).needed).toBe(true);
    expect(macosRunNeeded([run('success', 25)], NOW).needed).toBe(true);
    expect(macosRunNeeded([run('cancelled', 1)], NOW).needed).toBe(true);
    expect(macosRunNeeded([], NOW).needed).toBe(true);
  });

  it('is not needed while a run waits or runs', () => {
    expect(macosRunNeeded([run(null, 0, 'queued'), run('failure', 9)], NOW).needed).toBe(false);
  });
});

describe('release-prepare.yml', () => {
  it('asks once, before the preflight, with a token that may start a workflow', () => {
    const wf = parseYaml(
      readFileSync(path.join(REPO_ROOT, '.github/workflows/release-prepare.yml'), 'utf8'),
    );
    const steps = wf.jobs['dispatch-preconditions'].steps;
    const step = steps.find((s) => s.run === 'node scripts/macos-main-fresh.mjs');
    expect(step.env.GH_TOKEN).toContain('github.token');
    expect(step['continue-on-error']).toBe(true);
    expect(wf.permissions.actions).toBe('write');
  });
});
