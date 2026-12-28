/** Tests for scripts/auto-canary.mjs (T16071). */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { nextCanaryVersion, unproven } from '../auto-canary.mjs';

const workflow = (name) =>
  parseYaml(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8'));

const green = () =>
  [
    'CI',
    'Contracts Dep Lint',
    'Continuity Gate',
    'Unit Tests (ubuntu-latest, shard 1)',
    'Unit Tests (ubuntu-latest, shard 2)',
  ].map((name) => ({ name, conclusion: 'success' }));

describe('unproven', () => {
  it('accepts a commit whose own run passed the required, recovery and unit jobs', () => {
    expect(unproven(green())).toBeNull();
  });

  it.each(green().map((job) => job.name))('refuses a red, skipped or missing %s', (name) => {
    for (const conclusion of ['failure', 'cancelled', 'skipped', null]) {
      expect(
        unproven(green().map((job) => (job.name === name ? { name, conclusion } : job))),
      ).not.toBeNull();
    }
  });

  it('refuses missing jobs', () => {
    for (const name of ['CI', 'Contracts Dep Lint', 'Continuity Gate']) {
      expect(unproven(green().filter((job) => job.name !== name))).toBe(`${name}: missing`);
    }
    expect(unproven(green().filter((job) => !job.name.startsWith('Unit')))).toBe(
      'Unit Tests: missing',
    );
  });

  it('names jobs that ci.yml has', () => {
    const { jobs } = workflow('ci.yml');
    const names = Object.entries(jobs).map(([id, job]) => job.name ?? id);
    expect(names).toEqual(expect.arrayContaining(['Contracts Dep Lint', 'Continuity Gate']));
    // Named `CI` except on a draft PR.
    expect(jobs.ci.name).toMatch(/\|\| 'CI' \}\}$/);
    expect(names.some((name) => name.startsWith('Unit Tests ('))).toBe(true);
  });
});

describe('nextCanaryVersion', () => {
  const now = new Date('2026-12-28T03:00:00Z');

  it('numbers canaries of the patch after the newest stable', () => {
    expect(nextCanaryVersion(['v2026.12.9', 'v2026.12.20', 'v2026.11.30'], now)).toBe(
      '2026.12.21-canary.1',
    );
    expect(
      nextCanaryVersion(['v2026.12.20', 'v2026.12.21-canary.9', 'v2026.12.21-canary.10'], now),
    ).toBe('2026.12.21-canary.11');
    expect(nextCanaryVersion(['v2026.12.21-canary.3', 'v2026.12.21'], now)).toBe(
      '2026.12.22-canary.1',
    );
  });

  it('starts a new month at patch 1', () => {
    expect(nextCanaryVersion(['v2026.12.20'], new Date('2027-01-01T00:00:00Z'))).toBe(
      '2027.1.1-canary.1',
    );
  });
});

describe('auto-canary.yml', () => {
  it('has the stop switch, one run at a time, and no secret but GITHUB_TOKEN', () => {
    const canary = workflow('auto-canary.yml');
    expect(canary.jobs.canary.if).toContain("vars.AUTO_CANARY != 'off'");
    expect(canary.concurrency).toEqual({ group: 'auto-canary', 'cancel-in-progress': false });
    expect(canary.permissions).toEqual({ contents: 'write', actions: 'write' });
    expect(JSON.stringify(canary).match(/secrets\.\w+/g)).toEqual(['secrets.GITHUB_TOKEN']);
  });
});
