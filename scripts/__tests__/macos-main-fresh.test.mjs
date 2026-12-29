/** The full macOS suite a release rests on (T16445, T16450). */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  afterRelease,
  find,
  giveWay,
  machineFailure,
  machines,
  macosEvidence,
  resume,
  SUITE_JOB,
  sameOrOlder,
  wait,
} from '../macos-main-fresh.mjs';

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
  const found = macosEvidence(runs, NOW, 'release', (sha) => sha === 'release' || sha === 'same');
  return [found.state, found.run?.databaseId];
};

describe('macosEvidence', () => {
  it('is green after a green run of the last 24 hours, cancelled runs aside', () => {
    expect(evidence(run('success', 23))).toEqual(['green', 23]);
    expect(evidence(run('cancelled', 1), run('success', 23))).toEqual(['green', 23]);
  });

  it('is red after a red run on this very commit, whatever another commit shows', () => {
    const red = run('failure', 2, 'release');
    expect(evidence(red, run('success', 8))).toEqual(['red', 2]);
    expect(evidence(run('success', 1), red)).toEqual(['red', 2]);
  });

  it('starts one after a red run on an older commit, which a later one may have fixed', () => {
    expect(evidence(run('failure', 2), run('success', 8))).toEqual(['start', undefined]);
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

  it('goes on with a run that gave way to this release when nothing else speaks for it', () => {
    const since = NOW - 3_600_000;
    const stopped = (minutesAgo, headSha = 'same') => ({
      ...run('cancelled', 2, headSha),
      updatedAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
    });
    const state = (...runs) => macosEvidence(runs, NOW, 'release', (sha) => sha === 'same', since);
    expect(state(stopped(30))).toEqual({ state: 'wait', run: stopped(30) });
    expect(state(stopped(30), run('success', 8)).state).toBe('green');
    // Cancelled before this release, or on a commit that does not count for it.
    expect(state(stopped(90)).state).toBe('start');
    expect(state(stopped(30, 'newer')).state).toBe('start');
  });
});

describe('sameOrOlder', () => {
  const says = (status) => sameOrOlder('run', 'release', () => status);

  it('counts the release commit and older ones only', () => {
    expect(sameOrOlder('release', 'release')).toBe(true);
    expect(says('ahead')).toBe(true);
    expect(says('behind')).toBe(false);
    expect(says('diverged')).toBe(false);
  });

  it('does not count a commit GitHub cannot compare', () => {
    expect(
      sameOrOlder('run', 'release', () => {
        throw new Error('HTTP 404');
      }),
    ).toBe(false);
  });
});

describe('find', () => {
  /** gh with runs per branch; `started` appears on the ref that is asked for, after the start. */
  async function found(ref, branches, started, speaksFor = (sha) => sha === 'release') {
    const starts = [];
    const code = await find(
      ref,
      'release',
      (...args) => {
        if (args[0] === 'workflow') {
          starts.push(args.at(-1));
          branches = { ...branches, [args.at(-1)]: [started, ...(branches[args.at(-1)] ?? [])] };
          return '';
        }
        const at = args.indexOf('--branch');
        const runs = at < 0 ? Object.values(branches).flat() : (branches[args[at + 1]] ?? []);
        return JSON.stringify(runs);
      },
      speaksFor,
      async () => {},
    );
    return { code, starts };
  }
  const at = (conclusion, headSha, databaseId, hoursAgo = 0) => ({
    databaseId,
    status: conclusion ? 'completed' : 'queued',
    conclusion,
    startedAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    headSha,
  });
  const tag = 'v2026.12.27';

  it('starts the suite on the release tag, not on what main gained since', async () => {
    const main = [at('success', 'newer', 1, 1)];
    expect(await found(tag, { main }, at(null, 'release', 2))).toEqual({ code: 0, starts: [tag] });
  });

  it('accepts a run on main, on that tag or on a joint branch', async () => {
    const run = at('success', 'release', 1, 1);
    expect(await found(tag, { 'train/a': [run] })).toEqual({ code: 0, starts: [] });
    expect(await found(tag, { main: [run] })).toEqual({ code: 0, starts: [] });
    expect(await found(tag, { [tag]: [run] })).toEqual({ code: 0, starts: [] });
  });

  it('does not publish a version whose own run is red, however green main is now', async () => {
    const branches = {
      [tag]: [at('failure', 'release', 1, 2)],
      main: [at('success', 'fixed', 2, 1)],
    };
    const output = path.join(mkdtempSync(path.join(tmpdir(), 'mac-suite-')), 'out');
    vi.stubEnv('GITHUB_OUTPUT', output);
    try {
      expect(await found(tag, branches)).toEqual({ code: 0, starts: [] });
      // The release waits for the red run, not for nothing.
      expect(readFileSync(output, 'utf8')).toBe('run=1\n');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('names a run that was stopped for the release and stays stopped', async () => {
    const running = at(null, 'release', 1);
    const stopped = { ...at('cancelled', 'newer', 2), updatedAt: new Date().toISOString() };
    const answer = () => JSON.stringify([running, stopped]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const look = (gh) =>
      find(tag, 'release', gh, (sha) => sha === 'release', undefined, Date.now() - 60_000);
    try {
      expect(await look(answer)).toBe(0);
      expect(log.mock.calls.flat().join('\n')).toContain('gh run rerun 2 --failed');
    } finally {
      log.mockRestore();
    }
  });

  it('does not take an old run of the branch for the one it started (T16537)', async () => {
    const old = at('success', 'release', 1, 30);
    const looks = [[old], [old], [at(null, 'release', 2), old]];
    // The newest runs of all branches do not reach back to the old one.
    const gh = (...args) =>
      args[0] === 'workflow' ? '' : JSON.stringify(args.includes('--branch') ? looks.shift() : []);
    const output = path.join(mkdtempSync(path.join(tmpdir(), 'mac-suite-')), 'out');
    vi.stubEnv('GITHUB_OUTPUT', output);
    try {
      const code = await find(
        'main',
        'release',
        gh,
        (sha) => sha === 'release',
        async () => {},
      );
      expect([code, readFileSync(output, 'utf8')]).toEqual([0, 'run=2\n']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stops when the run it started tests another source', async () => {
    expect(await found('main', {}, at(null, 'newer', 2))).toEqual({ code: 1, starts: ['main'] });
  });
});

describe('wait', () => {
  const job = (name, conclusion, step) => ({
    databaseId: name,
    name,
    status: 'completed',
    conclusion,
    steps: step ? [{ name: step, conclusion: 'failure' }] : [],
  });
  const view = (conclusion, attempt, ...jobs) => ({
    status: conclusion ? 'completed' : 'in_progress',
    conclusion,
    attempt,
    jobs,
  });
  /** gh with the looks a run shows one after the other, and annotations per job. */
  async function waited(looks, annotations = {}) {
    const calls = [];
    const code = await wait(
      '7',
      (...args) => {
        calls.push(args.join(' '));
        if (args[1] === 'view') {
          const seen = looks.shift();
          if (seen === 'offline') throw new Error('HTTP 502');
          return JSON.stringify(seen);
        }
        if (args[0] !== 'api') return '';
        const name = /check-runs\/(.+)\/annotations/.exec(args[1])[1];
        return JSON.stringify(
          (annotations[name] ?? []).map((message) => ({ annotation_level: 'failure', message })),
        );
      },
      async () => {},
    );
    return { code, reruns: calls.filter((c) => c === 'run rerun 7 --failed').length };
  }
  const lost = 'The hosted runner lost communication with the server. Anything in your workflow…';

  it('runs the jobs a machine or the network failed once more', async () => {
    const red = view(
      'failure',
      1,
      job('a', 'failure', 'Run actions/checkout@v4'),
      job('b', 'failure'),
    );
    // The second look still shows the first attempt.
    const looks = [
      view(null, 1),
      'offline',
      red,
      red,
      view(null, 2),
      view('success', 2, job('a', 'success')),
    ];
    expect(await waited(looks, { b: [lost] })).toEqual({ code: 0, reruns: 1 });
  });

  it('stops on a second failure', async () => {
    const red = (attempt) => view('failure', attempt, job('b', 'failure'));
    expect(await waited([red(1), red(2)], { b: [lost] })).toEqual({ code: 1, reruns: 1 });
  });

  it('continues a run that gave way, once, and still repairs a lost machine after it', async () => {
    const stopped = (attempt) => view('cancelled', attempt, job('a', 'cancelled'));
    const red = view('failure', 2, job('b', 'failure'));
    // GitHub may show the old attempt for a while after each rerun.
    const looks = [view(null, 1), stopped(1), stopped(1), view(null, 2), red, red];
    looks.push(view('success', 3, job('b', 'success')));
    expect(await waited(looks, { b: [lost] })).toEqual({ code: 0, reruns: 2 });
    expect(await waited([stopped(1), stopped(2)])).toEqual({ code: 1, reruns: 1 });
  });

  it('stops at once when one job failed on the code', async () => {
    const tests = job('a', 'failure', 'Run unit tests (shard 1/10)');
    const mixed = view('failure', 1, tests, job('b', 'failure'));
    expect(await waited([mixed], { b: [lost] })).toEqual({ code: 1, reruns: 0 });
  });

  it('knows a step that only fetches from one that tests or builds', () => {
    const failedAt = (step) => machineFailure(job('a', 'failure', step), []);
    expect(failedAt('Run pnpm install --frozen-lockfile')).toBe(true);
    expect(failedAt('Build packages (required for cross-package imports)')).toBe(false);
    const upload = { name: 'Upload macOS test timings', conclusion: 'failure' };
    const fetched = job('a', 'failure', 'Run actions/cache@v4');
    expect(machineFailure({ steps: [...fetched.steps, upload] }, [])).toBe(true);
    expect(machineFailure(job('a', 'failure'), ['Process completed with exit code 1.'])).toBe(
      false,
    );
  });
});

describe('a release and the full suite', () => {
  const mac = (status) => ({ name: 'warm-prebuild / darwin-arm64', status, labels: ['macos-15'] });
  const linux = { name: 'Build & Verify', status: 'queued', labels: ['ubuntu-latest'] };
  const suite = { name: SUITE_JOB, status: 'in_progress', labels: ['ubuntu-latest'] };

  /** gh whose jobs answer changes at every look at the release; writes are recorded. */
  const answers = (looks, macRuns = [], releases = [], macJobs = [mac('in_progress')]) => {
    const calls = [];
    const run = (...args) => {
      if (args[0] === 'api')
        return JSON.stringify({ jobs: args[1].includes('/runs/7/') ? macJobs : looks.shift() });
      if (args[1] === 'list')
        return JSON.stringify(args.includes('release.yml') ? releases : macRuns);
      calls.push(args.join(' '));
      return '';
    };
    return { run, calls };
  };

  it('stops the suite only when a Mac job of the release goes on waiting for a machine', async () => {
    const running = { databaseId: 7, status: 'in_progress', conclusion: '' };
    const cancels = async (looks, macJobs) => {
      const { run, calls } = answers([...looks, [suite]], [running], [], macJobs);
      expect(await giveWay('1', run, async () => {})).toBe(0);
      return calls;
    };
    const queued = [mac('queued'), linux];
    expect(await cancels([[], [mac('in_progress'), linux], [linux]])).toEqual([]);
    // Every job is queued for a moment.
    expect(await cancels([queued, [mac('in_progress')], queued])).toEqual([]);
    expect(await cancels([queued, queued, queued])).toEqual(['run cancel 7']);
    // A suite that holds no Mac is not in the way.
    expect(await cancels([queued, queued], [linux])).toEqual([]);
  });

  it('uses every Mac unless a job waits for one or GitHub cannot say (T16537)', () => {
    const active = [{ databaseId: 1, status: 'in_progress' }];
    const count = (...jobs) => machines(answers([jobs], active).run);
    expect(count(mac('in_progress'), linux)).toBe(5);
    expect(count(mac('queued'))).toBe(3);
    // A finished run is not read at all.
    expect(machines(answers([], [{ databaseId: 1, status: 'completed' }]).run)).toBe(5);
    const offline = () => {
      throw new Error('HTTP 502');
    };
    expect(machines(offline)).toBe(3);
  });

  it('continues every run that gave way, but none that a newer push replaced (T16537)', () => {
    const since = Date.parse('2026-12-29T13:00:00Z');
    const stopped = (databaseId, headBranch) => ({
      databaseId,
      headBranch,
      conclusion: 'cancelled',
      updatedAt: '2026-12-29T13:05:00Z',
    });
    const resumed = (...runs) => {
      const { run, calls } = answers([], runs);
      resume(since, run);
      return calls;
    };
    const newer = { databaseId: 8, headBranch: 'train/a', status: 'in_progress', conclusion: '' };
    // Running 7 again would cancel 8.
    expect(resumed(newer, stopped(7, 'train/a'))).toEqual([]);
    expect(resumed(stopped(9, 'train/b'), stopped(7, 'train/a'))).toEqual([
      'run rerun 9 --failed',
      'run rerun 7 --failed',
    ]);
    const start = (...runs) => macosEvidence(runs, Date.now(), 'release', () => true, since).state;
    expect(start(stopped(7, 'train/a'))).toBe('wait');
    expect(start({ ...stopped(8, 'train/a'), updatedAt: '' }, stopped(7, 'train/a'))).toBe('start');
  });

  it('continues the run that gave way, and no other cancelled run', () => {
    const since = Date.parse('2026-12-29T13:00:00Z');
    const resumed = (updatedAt) => {
      const { run, calls } = answers([], [{ databaseId: 7, conclusion: 'cancelled', updatedAt }]);
      expect(resume(since, run)).toBe(0);
      return calls;
    };
    expect(resumed('2026-12-29T13:05:00Z')).toEqual(['run rerun 7 --failed']);
    expect(resumed('2026-12-29T12:00:00Z')).toEqual([]);
  });

  it('holds a new run back while a release builds, not while the release waits for it', async () => {
    const releases = [{ databaseId: 1, status: 'queued' }];
    const looks = async (...jobs) => {
      let pauses = 0;
      await afterRelease(answers(jobs, [], releases).run, async () => pauses++);
      return pauses;
    };
    expect(await looks([mac('queued')], [mac('in_progress')], [suite])).toBe(2);
    expect(await looks([suite])).toBe(0);
    // A release behind another one has no job yet; waiting for it could last for ever.
    expect(await looks([])).toBe(0);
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
    // A skipped job would skip the jobs after `publish`, so a canary skips the steps, and a
    // failed build does not skip the job: it continues the suite that gave way.
    expect(job.if).toBe('!cancelled()');
    expect(job.permissions.actions).toBe('write');
    const first = find(job);
    expect(first.if).toBe(
      "!contains(inputs.version || github.ref_name, '-') && !contains(needs.*.result, 'failure') && !contains(needs.*.result, 'cancelled')",
    );
    const wait = job.steps.find((s) => s.run?.includes('--wait'));
    expect(wait.if).toBe(`steps.${first.id}.outputs.run != ''`);
    for (const step of [first, wait]) expect(step['continue-on-error']).toBeUndefined();
    // T16537: a candidate starts the suite and does not wait for it.
    const early = job.steps.find((s) => s.name === 'Start it early for a candidate');
    expect(early.if).toBe("contains(inputs.version || github.ref_name, '-rc.candidate.')");
    expect(early.run).toBe(first.run);
    expect([early.id, early['continue-on-error']]).toEqual([undefined, true]);
    expect(job.steps.at(-1).if).toBe(`steps.${first.id}.outputs.run == ''`);
  });

  it('a release comes before the full suite', () => {
    const release = load('release.yml').jobs;
    // Its name and its needs tell the script that the Mac builds are over.
    expect(release['macos-main'].name).toBe(SUITE_JOB);
    expect(release['macos-main'].needs).toEqual(['prebuild', 'cant-napi', 'warm-prebuild']);
    expect(release['macos-give-way'].permissions.actions).toBe('write');
    expect(release['macos-give-way']['continue-on-error']).toBe(true);
    for (const job of Object.values(release))
      expect([job.needs ?? []].flat()).not.toContain('macos-give-way');
    expect(load('macos-main.yml').jobs.build.needs).toEqual(['after-release']);
  });

  it('ci.yml starts the run of a joint branch once its Linux tests are green (T16537)', () => {
    const { 'macos-suite-start': job, ci } = load('ci.yml').jobs;
    // No status function: a failed or skipped unit-tests job skips this one.
    expect(job.needs).toEqual(['unit-tests']);
    expect(job.if).toMatch(
      /^github\.event_name == 'pull_request' && startsWith\(github\.head_ref, 'train\/'\) && /,
    );
    expect(job.if).not.toMatch(/always\(|cancelled\(|failure\(/);
    expect(job.permissions.actions).toBe('write');
    const start = job.steps.at(-1);
    expect(start.run).toBe('node scripts/macos-main-fresh.mjs --ref "$HEAD_REF"');
    expect(start['continue-on-error']).toBe(true);
    // The branch's own commit, not GitHub's merge of it with main.
    expect(job.steps[0].with.ref).toContain('github.event.pull_request.head.sha');
    expect(ci.needs).toContain('macos-suite-start');
    // A failed checkout or a job that ran out of time does not turn CI red either.
    const [, advisory] = /ADVISORY_JOBS='([^']+)'/.exec(ci.steps[0].run);
    expect(advisory.split(/\s+/)).toContain('macos-suite-start');
  });

  it('release-prepare.yml starts the run early and does not wait for it', () => {
    const { jobs, permissions } = load('release-prepare.yml');
    const step = find(jobs['dispatch-preconditions']);
    expect(step.env.GH_TOKEN).toContain('github.token');
    expect(step['continue-on-error']).toBe(true);
    expect(permissions.actions).toBe('write');
  });
});
