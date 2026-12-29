/**
 * T16152: a release that needs macOS runners cancels the scheduled macOS run,
 * and a scheduled run ends when such a release is going. Neither happens when
 * every native bundle is already in main's cache.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { NATIVE_SOURCE_SETS } from '../native-source-hash.mjs';
import {
  BUNDLE_KEYS,
  endIfStale,
  makeRoom,
  releaseUsingMacos,
  trainRunning,
} from '../release-macos-priority.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const text = (name) => readFileSync(path.join(REPO_ROOT, '.github/workflows', name), 'utf8');
const REPO = 'o/r';
const ALL_CACHED = Object.values(BUNDLE_KEYS).map((prefix) => `${prefix}h`);

/** A fake `gh`: main's cache keys, runs per workflow, jobs per run id. */
function fakeGh({ cached = [], runs = {}, jobs = {}, fail = [] }) {
  const calls = [];
  const gh = (args) => {
    const line = args.join(' ');
    calls.push(line);
    if (fail.some((part) => line.includes(part))) throw new Error('gh: HTTP 502\nmore');
    if (args[0] === 'run') return '';
    const key = /actions\/caches\?ref=refs\/heads\/main&key=(.*)$/.exec(line)?.[1];
    if (key)
      return JSON.stringify({
        actions_caches: cached.filter((k) => k.startsWith(key)).map((k) => ({ key: k })),
      });
    const workflow = /workflows\/([^/]+)\/runs/.exec(line)?.[1];
    if (workflow) return JSON.stringify({ workflow_runs: runs[workflow] ?? [] });
    const run = /actions\/runs\/(\d+)\/jobs/.exec(line)?.[1];
    if (run) return JSON.stringify({ jobs: jobs[run] ?? [] });
    if (line.endsWith('/commits/main')) return JSON.stringify({ sha: 'new' });
    throw new Error(`unexpected: ${line}`);
  };
  return { gh, cancelled: () => calls.filter((c) => c.startsWith('run cancel')), calls };
}

const MACOS_RUNS = {
  'macos-main.yml': [
    { id: 3, status: 'queued' },
    { id: 2, status: 'in_progress' },
    { id: 1, status: 'completed' },
  ],
};

describe('a release makes room (T16152)', () => {
  const room = (facts) => {
    const fake = fakeGh({ runs: MACOS_RUNS, ...facts });
    return { ...fake, lines: makeRoom({ repo: REPO, gh: fake.gh, hash: () => 'h' }) };
  };

  it('cancels nothing when every native bundle is in the cache of main', () => {
    expect(room({ cached: ALL_CACHED }).cancelled()).toEqual([]);
  });

  it('cancels every unfinished scheduled run, and no other, when one bundle is missing', () => {
    for (const gone of ALL_CACHED) {
      const { cancelled, calls } = room({ cached: ALL_CACHED.filter((k) => k !== gone) });
      expect(cancelled()).toEqual(['run cancel 3 --repo o/r', 'run cancel 2 --repo o/r']);
      expect(calls.find((c) => c.includes('macos-main.yml'))).toContain('event=schedule');
    }
  });

  it('a longer key is another bundle, and an unreadable cache counts as missing', () => {
    expect(room({ cached: ALL_CACHED.map((k) => `${k}x`) }).cancelled()).toHaveLength(2);
    expect(room({ cached: ALL_CACHED, fail: ['caches?'] }).cancelled()).toHaveLength(2);
  });

  it('goes on when one run cannot be cancelled', () => {
    const { cancelled, lines } = room({ fail: ['run cancel 3'] });
    expect(cancelled()).toHaveLength(2);
    expect(lines.join('\n')).toContain('Could not cancel the scheduled macOS run 3: gh: HTTP 502');
  });
});

describe('a scheduled run lets a release go first (T16152)', () => {
  const job = (status, label) => ({ status, labels: [label] });
  const using = (status, jobs) =>
    releaseUsingMacos({
      repo: REPO,
      gh: fakeGh({ runs: { 'release.yml': [{ id: 9, status }] }, jobs: { 9: jobs } }).gh,
    });

  it('names the release run whose macOS job is queued or running', () => {
    expect(using('in_progress', [job('queued', 'macos-15-intel')])).toBe(9);
    expect(using('in_progress', [job('in_progress', 'macos-15')])).toBe(9);
  });

  it('starts when no release needs a macOS runner any more', () => {
    expect(
      using('in_progress', [job('completed', 'macos-15'), job('queued', 'ubuntu-latest')]),
    ).toBeNull();
    expect(using('completed', [job('queued', 'macos-15')])).toBeNull();
  });
});

describe('a scheduled run and the joint branches (T16425)', () => {
  const running = (...runs) =>
    trainRunning({ repo: REPO, gh: fakeGh({ runs: { 'ci.yml': runs } }).gh });

  it('waits for an unfinished CI run of a joint or release branch, and for no other', () => {
    expect(running({ id: 7, status: 'queued', head_branch: 'train/v1-a' })).toBe(7);
    expect(running({ id: 8, status: 'in_progress', head_branch: 'release/v1' })).toBe(8);
    expect(running({ id: 9, status: 'completed', head_branch: 'train/v1-a' })).toBeNull();
    expect(running({ id: 9, status: 'queued', head_branch: 'task/T1-train/x' })).toBeNull();
  });

  it('ends itself when main has left its commit, and only then', () => {
    const fake = fakeGh({});
    expect(endIfStale({ repo: REPO, sha: 'new', run: '5', gh: fake.gh })).toBeNull();
    expect(fake.cancelled()).toEqual([]);
    expect(endIfStale({ repo: REPO, sha: 'old', run: '5', gh: fake.gh })).toBe('new');
    expect(fake.cancelled()).toEqual(['run cancel 5 --repo o/r']);
  });

  it.each(['scheduled', 'tip'])('goes on when GitHub does not answer (%s)', (caller) => {
    const run = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/release-macos-priority.mjs'), caller],
      { encoding: 'utf8', env: { PATH: '', GITHUB_REPOSITORY: REPO } },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('::warning::macOS priority not checked');
    expect(run.stdout).not.toContain('::notice::');
  });
});

describe('workflow contract (T16152)', () => {
  const release = parseYaml(text('release.yml'));
  const macos = parseYaml(text('macos-main.yml'));

  it('the release makes room at its start and nothing waits for it', () => {
    const job = release.jobs['macos-priority'];
    expect(job.needs).toBeUndefined();
    expect(job.if).toBeUndefined();
    expect(job.permissions).toEqual({ contents: 'read', actions: 'write' });
    expect(job.steps.at(-1).run).toBe('node scripts/release-macos-priority.mjs release');
    for (const { needs = [] } of Object.values(release.jobs))
      expect([needs].flat()).not.toContain('macos-priority');
  });

  it('the scheduled run asks first, and a run started by hand does not', () => {
    const first = macos.jobs['release-first'];
    // A skipped job would also skip the shards behind `build`; only the step is conditional.
    expect(first.if).toBeUndefined();
    expect(first['continue-on-error']).toBe(true);
    const check = first.steps.find((s) => s.id === 'check');
    expect(check.if).toBe("github.event_name == 'schedule'");
    expect(check.run).toBe('node scripts/release-macos-priority.mjs scheduled');
    expect(macos.jobs.build.needs).toEqual(['release-first']);
    expect(macos.jobs.build.if).toBe("needs.release-first.outputs.wait != 'true'");
    // Before anything is installed; a cancelled run files no regression issue (T16425).
    const tip = macos.jobs.build.steps[1];
    expect(tip.run).toBe('node scripts/release-macos-priority.mjs tip');
    expect(tip.if).toBe("github.event_name == 'schedule'");
    expect(macos.jobs.build.permissions.actions).toBe('write');
    expect(macos.jobs['file-regression'].if).toMatch(/^failure\(\)/);
  });

  it('knows the cache key of every native bundle the release uses', () => {
    expect(Object.keys(BUNDLE_KEYS).sort()).toEqual(Object.keys(NATIVE_SOURCE_SETS).sort());
    const workflows = Object.values(release.jobs)
      .filter((job) => job.uses)
      .map((job) => text(path.basename(job.uses)));
    expect(workflows).toHaveLength(4);
    for (const prefix of Object.values(BUNDLE_KEYS)) {
      const uses = workflows.filter((w) => w.includes(`key: ${prefix}\${{ `));
      expect(uses, prefix).toHaveLength(1);
      // Looked up, restored and saved under one key; saved outside pull requests.
      expect(uses[0].split(`key: ${prefix}`)).toHaveLength(4);
      expect(uses[0]).toContain("github.event_name != 'pull_request'");
    }
  });

  it('a cached supervisor bundle starts no build', () => {
    const { jobs } = parseYaml(text('cleo-supervisor-prebuild.yml'));
    expect(jobs.build.if).toBe("needs.source-hash.outputs.hit != 'true'");
    expect(jobs.publish.if).toBe('always()');
    const upload = jobs.publish.steps.find((s) => s.with?.name === 'cleo-supervisor-bundle');
    expect(upload.if).toBe("env.HIT == 'true'");
  });
});
