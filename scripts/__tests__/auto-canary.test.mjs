/** Tests for scripts/auto-canary.mjs (T16071). */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { main, nextCanaryVersion, unproven } from '../auto-canary.mjs';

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

describe('one tick', () => {
  const stable = 'v2026.12.20';

  /** A repository with one tested commit; `failDispatch` makes the next dispatch fail. */
  function world() {
    const w = {
      tags: [stable],
      runs: [],
      calls: [],
      failDispatch: false,
      active: [],
      prs: [],
      versionOnly: [],
      lastCanaryHours: 5,
    };
    w.run = (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      w.calls.push(line);
      if (line === 'git tag --list v*') return w.tags.join('\n');
      if (line.startsWith('git for-each-ref'))
        return w.tags.length > 1
          ? String(Date.now() / 1000)
          : String(Date.now() / 1000 - w.lastCanaryHours * 3600);
      if (line.startsWith('git rev-list'))
        return w.tags.length > 1 ? 'newer' : 'newer\ntested\nolder';
      if (line.startsWith('gh run list --workflow ci.yml')) return JSON.stringify(w.prs);
      if (line.startsWith('gh run list')) return JSON.stringify(w.active);
      if (line.startsWith('node scripts/ci-detect-version-only.mjs'))
        return `version_only=${w.versionOnly.includes(args[2]) && args[1] === `${args[2]}^1`} (reason)`;
      if (line.includes('/ci.yml/runs?')) {
        return JSON.stringify([
          { id: 3, head_sha: 'newer', status: 'completed', conclusion: 'cancelled' },
          { id: 2, head_sha: 'tested', status: 'completed', conclusion: 'success' },
        ]);
      }
      if (line.includes('/runs/2/jobs'))
        return green()
          .map((job) => JSON.stringify(job))
          .join('\n');
      const asked = /release\.yml\/runs\?branch=([^&]+)&/.exec(line);
      if (asked) return String(w.runs.filter((tag) => tag === asked[1]).length);
      if (line.includes('/git/tags')) return '{"sha":"object"}';
      if (line.includes('/git/refs')) {
        w.tags.push(/refs\/tags\/(\S+)/.exec(line)[1]);
        return '{}';
      }
      if (line.startsWith('gh workflow run release.yml')) {
        if (w.failDispatch) throw new Error('HTTP 502');
        w.runs.push(/--ref (\S+)/.exec(line)[1]);
        return '';
      }
      throw new Error(`unexpected: ${line}`);
    };
    return w;
  }
  const canary = () => {
    const now = new Date();
    return `v${nextCanaryVersion([stable], now)}`;
  };

  it('tags the newest tested commit and reads the CI runs in one call', () => {
    const w = world();
    main(false, w.run);
    expect(w.tags).toEqual([stable, canary()]);
    expect(w.runs).toEqual([canary()]);
    expect(w.calls.filter((c) => c.includes('object=tested'))).toHaveLength(1);
    expect(w.calls.filter((c) => c.includes('/ci.yml/runs?'))).toHaveLength(1);
    // A commit that only has a candidate tag (T16253) still counts as unreleased.
    expect(w.calls.find((c) => c.startsWith('git rev-list'))).toContain(
      '--not --exclude=v*-rc.candidate.* --tags=v[0-9]*',
    );
    // The cancelled run cannot pass, so its jobs are not read.
    expect(w.calls.filter((c) => c.includes('/jobs?'))).toHaveLength(1);
    // Started: the next tick starts nothing.
    main(false, w.run);
    expect(w.runs).toHaveLength(1);
    expect(w.tags).toHaveLength(2);
  });

  it('starts a tag whose dispatch failed on the next tick, with no second tag', () => {
    const w = world();
    w.failDispatch = true;
    expect(() => main(false, w.run)).toThrow('HTTP 502');
    expect(w.tags).toEqual([stable, canary()]);
    expect(w.runs).toEqual([]);
    main(true, w.run);
    w.failDispatch = false;
    expect(w.runs).toEqual([]);
    main(false, w.run);
    expect(w.runs).toEqual([canary()]);
    expect(w.tags).toHaveLength(2);
  });

  it('does nothing while a release runs or waits', () => {
    const w = world();
    w.active = [{ databaseId: 1, status: 'pending', headBranch: 'v2026.12.21' }];
    main(false, w.run);
    expect(w.calls).toHaveLength(1);
  });

  it('lets the run of a joint pull request go first, and no other one', () => {
    const w = world();
    w.prs = [
      { databaseId: 8, status: 'completed', headBranch: 'train/old' },
      { databaseId: 9, status: 'queued', headBranch: 'train/new' },
    ];
    main(false, w.run);
    expect(w.tags).toEqual([stable]);
    w.prs[1] = { databaseId: 9, status: 'in_progress', headBranch: 'task/T1' };
    main(false, w.run);
    expect(w.runs).toEqual([canary()]);
  });

  it('is held back for six hours at most', () => {
    const w = world();
    w.prs = [{ databaseId: 9, status: 'queued', headBranch: 'train/new' }];
    w.lastCanaryHours = 7;
    main(false, w.run);
    expect(w.runs).toEqual([canary()]);
  });

  it('does not release a commit that brings only the version files', () => {
    const w = world();
    w.versionOnly = ['tested'];
    main(false, w.run);
    expect(w.tags).toEqual([stable]);
    expect(w.runs).toEqual([]);
  });
});

describe('release.yml', () => {
  it('runs one release at a time and never drops a waiting one', () => {
    // Without `queue: max` a third run cancels the waiting one, which may be a stable cut.
    expect(workflow('release.yml').concurrency).toEqual({
      group: 'release',
      queue: 'max',
      'cancel-in-progress': false,
    });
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
