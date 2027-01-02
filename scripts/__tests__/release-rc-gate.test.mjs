/**
 * The release candidate gate in release.yml (T13181).
 *
 * A stable tag publishes `<version>-rc.ci.<run number>` to `candidate` through OIDC,
 * proves it installable from npm, soaks it in a sandbox, and only then
 * publishes `<version>` to `latest`. The Publish step's shell is run here for
 * real (`bash -eo pipefail`, as GitHub Actions runs it) with fake `pnpm`,
 * `npm`, version sync, post-deploy check and soak, so the ORDER and the
 * blocking are tested, not just described. Each "blocks" case is paired with
 * the passing case it differs from.
 *
 * The workflow guards hold the owner's decision: no npm token, no approval
 * environment, no dist-tag move anywhere.
 *
 * @task T13181
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { checkDistTag } from '../execute-payload.mjs';
import { soakWorstCaseMs } from '../release-canary-soak.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOWS = path.join(REPO_ROOT, '.github/workflows');
const releaseYaml = parseYaml(readFileSync(path.join(WORKFLOWS, 'release.yml'), 'utf8'));
const publishStep = releaseYaml.jobs.publish.steps.find(
  (s) => s.name === 'Publish packages to npm',
);
const PACKAGES = [...publishStep.run.matchAll(/^\s*publish_pkg ([a-z0-9-]+)\s*$/gm)].map(
  (m) => m[1],
);
const VERSION = '2026.10.5';

/**
 * GitHub Actions runs steps with bash 5; macOS ships bash 3.2, which lacks
 * `mapfile`. A local run gets a minimal `mapfile -t` so the real step text still
 * runs unmodified; CI's bash never defines it.
 */
const BASH3_SHIM = `if ((BASH_VERSINFO[0] < 4)); then mapfile() { [[ "$1" == -t ]] && shift; local __n="$1" __l; eval "$__n=()"; while IFS= read -r __l; do eval "$__n+=(\\"\\$__l\\")"; done; }; fi\n`;
const RC = `${VERSION}-rc.ci.77`;

let dir;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rc-gate-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Run the Publish step's shell against fakes.
 *
 * @param {object} opts
 * @param {string} opts.rc - RC_VERSION ('' for a prerelease).
 * @param {string} [opts.tag] - TAG.
 * @param {number} [opts.payloadExit] - Exit code of the post-deploy check.
 * @param {number} [opts.stablePayloadExit] - Exit code of the stable dependency check.
 * @param {number} [opts.stableGateMs] - How long the stable dependency check takes.
 * @param {string} [opts.payloadVerdict] - Verdict the check writes to its deploy summary (T14192).
 * @param {number} [opts.soakExit] - Exit code of the soak.
 * @param {string[]} [opts.published] - `pkg@version` already on npm.
 * @param {string} [opts.provenCanary] - PROVEN_CANARY, a canary that proved this commit (T16253).
 * @param {string} [opts.step] - Step text to run instead of the workflow's.
 * @returns {{ status: number, stdout: string, log: string[] }}
 */
function runPublish({
  rc,
  tag = 'latest',
  payloadExit = 0,
  stablePayloadExit = 0,
  stableGateMs = 0,
  payloadVerdict,
  soakExit = 0,
  published = [],
  provenCanary = '',
  step = publishStep.run,
}) {
  const log = path.join(dir, 'log');
  writeFileSync(log, '');
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  copyFileSync(
    path.join(REPO_ROOT, 'scripts/release-publish-waves.sh'),
    path.join(dir, 'scripts/release-publish-waves.sh'),
  );
  const script = (name, body) => {
    const p = path.join(dir, 'scripts', name);
    writeFileSync(p, body);
    chmodSync(p, 0o755);
  };
  script(
    'release-sync-versions.sh',
    `#!/usr/bin/env bash\necho "sync $1" >> ${JSON.stringify(log)}\n`,
  );
  script(
    'execute-payload.mjs',
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';\nconst a = process.argv.slice(2);\nappendFileSync(${JSON.stringify(log)}, 'payload ' + a.join(' ') + '\\n');\nappendFileSync(${JSON.stringify(log)}, 'budget ' + ['POSTDEPLOY_TIMEOUT_MS', 'POSTDEPLOY_INTERVAL_MS'].map((k) => k + '=' + (process.env[k] ?? '')).join(' ') + '\\n');\nconst out = a[a.indexOf('--output-dir') + 1];\nconst v = a[a.indexOf('--version') + 1];\nif (${JSON.stringify(payloadVerdict ?? '')}) { mkdirSync(out, { recursive: true }); writeFileSync(out + '/deploy-summary-' + v + '.json', JSON.stringify({ verdict: ${JSON.stringify(payloadVerdict ?? '')} })); }\nif (a.includes('--before-package')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${stableGateMs});\nprocess.exit(a.includes('--before-package') ? ${stablePayloadExit} : ${payloadExit});\n`,
  );
  script(
    'release-canary-soak.mjs',
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, 'soak ' + process.argv.slice(2).join(' ') + '\\n');\nprocess.exit(${soakExit});\n`,
  );
  script(
    'hook-pilot-evidence.mjs',
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, 'digest ' + process.argv.slice(2).join(' ') + '\\n');\nprocess.stdout.write('{"digest":"fixture"}\\n');\n`,
  );
  for (const pkg of PACKAGES)
    mkdirSync(path.join(dir, 'packages', pkg, 'dist'), { recursive: true });
  const bin = path.join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const fake = (name, body) => {
    const p = path.join(bin, name);
    writeFileSync(p, body);
    chmodSync(p, 0o755);
  };
  // pnpm publish: record the package directory and the arguments.
  fake(
    'pnpm',
    `#!/usr/bin/env bash\necho "publish $(basename "$PWD") $*" >> ${JSON.stringify(log)}\n`,
  );
  // npm view @cleocode/<pkg>@<v> version: print <v> only when it is "published".
  fake(
    'npm',
    `#!/usr/bin/env bash\nspec="\${2#@cleocode/}"\nfor p in ${published.map((p) => JSON.stringify(p)).join(' ')}; do [[ "$p" == "$spec" ]] && { echo "\${spec##*@}"; exit 0; }; done\nexit 1\n`,
  );
  // timeout(1) is not on every macOS runner: record the bound, then run the command.
  fake(
    'timeout',
    `#!/usr/bin/env bash\n[[ "$1" == -k ]] && shift 2\necho "$1 $2 $3" >> ${JSON.stringify(path.join(dir, 'timeouts'))}\nshift\nexec "$@"\n`,
  );
  const summary = path.join(dir, 'summary.md');
  const r = spawnSync('bash', ['-eo', 'pipefail', '-c', BASH3_SHIM + step], {
    cwd: dir,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      VERSION,
      TAG: tag,
      RC_VERSION: rc,
      PROVEN_CANARY: provenCanary,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_WORKSPACE: dir,
    },
    encoding: 'utf8',
  });
  return {
    status: r.status ?? -1,
    stdout: r.stdout,
    log: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
  };
}

const publishes = (log, tag) =>
  log.filter((l) => l.startsWith('publish ') && l.includes(`--tag ${tag} `));

describe('the Publish step runs the release candidate gate (T13181)', () => {
  it('publishes the candidate to its own tag, checks and soaks it, then publishes the release to latest', () => {
    const { status, log } = runPublish({ rc: RC });
    expect(status, log.join('\n')).toBe(0);
    expect(PACKAGES.length).toBe(18);
    expect(publishes(log, 'candidate')).toHaveLength(18);
    // A canary run may be publishing now; sharing its tag would fail the gate (T16071).
    expect(log.join('\n')).not.toMatch(/tag canary\b/);
    expect(publishes(log, 'latest')).toHaveLength(18);
    const at = (pred) => log.findIndex(pred);
    const order = [
      at((l) => l === `sync ${RC}`),
      at((l) => l.includes('--tag candidate ')),
      at(
        (l) => l === `payload --version ${RC} --dist-tag candidate --output-dir /tmp/rc-postdeploy`,
      ),
      at((l) => l.startsWith(`soak --version ${RC}`)),
      at((l) => l === `sync ${VERSION}`),
      at((l) => l.includes('--tag latest ')),
    ];
    expect(
      order.every((i) => i >= 0),
      log.join('\n'),
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Every phase publishes through OIDC provenance; no token flag anywhere.
    expect(
      log.filter((l) => l.startsWith('publish ')).every((l) => l.includes('--provenance')),
    ).toBe(true);
  });

  it('uploads the candidate at once and the release in dependency waves, never rebuilding (T16287)', () => {
    const { log, stdout } = runPublish({ rc: RC });
    const waves = [...stdout.matchAll(/^=== wave (\d): (.*) ===$/gm)].map((m) => [
      Number(m[1]),
      m[2].split(' ').length,
    ]);
    expect(waves).toEqual([
      [5, 17],
      [6, 1],
      [1, 4],
      [2, 1],
      [3, 4],
      [4, 4],
      [5, 4],
      [6, 1],
    ]);
    expect(
      log.filter((l) => l.startsWith('publish ')).every((l) => l.includes('--ignore-scripts')),
    ).toBe(true);
  });

  it('a candidate that does not install from npm never reaches latest', () => {
    const { status, log } = runPublish({ rc: RC, payloadExit: 1 });
    expect(status).not.toBe(0);
    expect(publishes(log, 'candidate')).toHaveLength(18);
    expect(publishes(log, 'latest')).toHaveLength(0);
    expect(log.some((l) => l.startsWith('soak '))).toBe(false);
  });

  it('a candidate that fails the soak never reaches latest', () => {
    const { status, log } = runPublish({ rc: RC, soakExit: 1 });
    expect(status).not.toBe(0);
    expect(publishes(log, 'latest')).toHaveLength(0);
    expect(log).not.toContain(`sync ${VERSION}`);
  });

  it('a proven canary of the same commit replaces the candidate, not the stable gate (T16253)', () => {
    const { status, stdout, log } = runPublish({ rc: RC, provenCanary: '2026.10.5-canary.2' });
    expect(status, log.join('\n')).toBe(0);
    expect(stdout).toContain('Release candidate skipped: 2026.10.5-canary.2 is this commit');
    expect(publishes(log, 'candidate')).toHaveLength(0);
    expect(log.some((l) => l.startsWith('soak '))).toBe(false);
    expect(publishes(log, 'latest')).toHaveLength(18);
    expect(log.filter((l) => l.startsWith('payload '))).toEqual([
      `payload --version ${VERSION} --dist-tag latest --before-package cleo --output-dir /tmp/stable-dependencies`,
    ]);
  });

  it('a canary keeps the soak receipt a stable release looks for (T16253)', () => {
    const step = (name) => releaseYaml.jobs.publish.steps.find((s) => s.name === name);
    const { log } = runPublish({ rc: '', tag: 'canary' });
    const receipt = step('Upload canary soak receipt');
    expect(log.find((l) => l.startsWith('soak '))).toContain(`--out ${receipt.with.path}`);
    expect(receipt.with.name).toBe(`canary-soak-\${{ needs.build-verify.outputs.version }}`);
    expect(receipt.if).toBe(
      `contains(fromJSON('["canary", "candidate"]'), needs.build-verify.outputs.dist_tag)`,
    );
    const build = releaseYaml.jobs['build-verify'];
    expect(publishStep.env.PROVEN_CANARY).toBe(`\${{ needs.build-verify.outputs.proven_canary }}`);
    expect(build.outputs.proven_canary).toBe(`\${{ steps.canary_proof.outputs.version }}`);
    expect(build.steps.find((s) => s.id === 'canary_proof').if).toBe(
      "steps.version.outputs.rc_version != ''",
    );
  });

  it('a re-run after the release published skips the candidate (and every publish)', () => {
    const { status, log } = runPublish({
      rc: RC,
      published: PACKAGES.map((p) => `${p}@${VERSION}`),
    });
    expect(status, log.join('\n')).toBe(0);
    expect(log.filter((l) => l.startsWith('publish ') || l.startsWith('soak '))).toEqual([]);
    expect(log.filter((l) => l.startsWith('payload '))).toEqual([
      `payload --version ${VERSION} --dist-tag latest --before-package cleo --output-dir /tmp/stable-dependencies`,
    ]);
  });

  it('a re-run with the candidate already on npm skips its publishes but still gates', () => {
    const { status, log } = runPublish({ rc: RC, published: PACKAGES.map((p) => `${p}@${RC}`) });
    expect(status, log.join('\n')).toBe(0);
    expect(publishes(log, 'candidate')).toHaveLength(0);
    expect(log.some((l) => l.startsWith('payload '))).toBe(true);
    expect(publishes(log, 'latest')).toHaveLength(18);
  });

  it('a canary that finishes last leaves the stable run able to finish and to be re-run (T16071)', async () => {
    /** npm's dist-tags per package, moved by every publish in a run's log. */
    const tags = {};
    const apply = (log, version) => {
      for (const line of log) {
        if (line.startsWith('sync ')) version = line.slice(5);
        const [, pkg, tag] = /^publish (\S+) .*--tag (\S+) /.exec(line) ?? [];
        if (pkg) tags[pkg] = { ...tags[pkg], [tag]: version };
      }
    };
    /** The real check, for the version and tag the stable run's gate was given. */
    const gate = async (log) => {
      const call = log.find((l) => l.startsWith(`payload --version ${RC} `));
      const tag = / --dist-tag (\S+) /.exec(call)[1];
      const states = await Promise.all(
        PACKAGES.map((p) => checkDistTag(p, RC, tag, async () => Response.json(tags[p]))),
      );
      return states.filter(({ state }) => state !== 'ok');
    };

    const stable = runPublish({ rc: RC });
    apply(stable.log);
    const canary = runPublish({ rc: '', tag: 'canary' });
    expect(publishes(canary.log, 'canary')).toHaveLength(18);
    apply(canary.log, '2026.10.6-canary.1');
    expect(await gate(stable.log)).toEqual([]);

    // Re-run after a failure behind the gate: the candidate is not published again.
    const rerun = runPublish({ rc: RC, published: PACKAGES.map((p) => `${p}@${RC}`) });
    expect(rerun.status, rerun.log.join('\n')).toBe(0);
    expect(publishes(rerun.log, 'candidate')).toHaveLength(0);
    expect(await gate(rerun.log)).toEqual([]);
  });
  it('a prerelease (no candidate) publishes straight to its own tag', () => {
    const { status, log } = runPublish({ rc: '', tag: 'beta' });
    expect(status, log.join('\n')).toBe(0);
    expect(publishes(log, 'beta')).toHaveLength(18);
    expect(publishes(log, 'candidate')).toHaveLength(0);
    expect(log.some((l) => l.startsWith('payload ') || l.startsWith('soak '))).toBe(false);
  });
  it('an independent canary publishes only canary and runs both blocking gates', () => {
    const { status, log } = runPublish({ rc: '', tag: 'canary' });
    expect(status, log.join('\n')).toBe(0);
    expect(publishes(log, 'canary')).toHaveLength(18);
    expect(publishes(log, 'latest')).toHaveLength(0);
    expect(log).toContain(`digest digest --root ${dir}`);
    expect(log.some((line) => line.startsWith('payload '))).toBe(true);
    expect(log.some((line) => line.startsWith('soak '))).toBe(true);
  });
  it('an independent canary whose check only timed out on the registry hands off instead of failing (T14192)', () => {
    const { status, log } = runPublish({
      rc: '',
      tag: 'canary',
      payloadExit: 1,
      payloadVerdict: 'pending',
    });
    expect(status, log.join('\n')).toBe(0);
    expect(publishes(log, 'canary')).toHaveLength(18);
    expect(log.some((line) => line.startsWith('soak '))).toBe(false);
  });
  it('an independent canary whose check found a defect still fails (T14192)', () => {
    const { status } = runPublish({
      rc: '',
      tag: 'canary',
      payloadExit: 1,
      payloadVerdict: 'defect',
    });
    expect(status).not.toBe(0);
  });
  it('an independent canary whose check left no verdict still fails (T14192)', () => {
    const { status } = runPublish({ rc: '', tag: 'canary', payloadExit: 1 });
    expect(status).not.toBe(0);
  });
  it('a release candidate that only timed out on the registry still never reaches latest', () => {
    const { status, log } = runPublish({ rc: RC, payloadExit: 1, payloadVerdict: 'pending' });
    expect(status).not.toBe(0);
    expect(publishes(log, 'latest')).toHaveLength(0);
  });
  it('an independent canary with failed soak cannot publish latest', () => {
    const { status, log } = runPublish({ rc: '', tag: 'canary', soakExit: 1 });
    expect(status).not.toBe(0);
    expect(publishes(log, 'latest')).toHaveLength(0);
  });
});

describe('a candidate of a main commit, beside its CI (T16253)', () => {
  const steps = releaseYaml.jobs.publish.steps;

  it('publishes only to candidate and leaves the receipt a stable release looks for', () => {
    const { status, log } = runPublish({ rc: '', tag: 'candidate' });
    expect(status, log.join('\n')).toBe(0);
    expect(publishes(log, 'candidate')).toHaveLength(18);
    expect(log.filter((l) => l.startsWith('publish '))).toHaveLength(18);
    const receipt = steps.find((s) => s.name === 'Upload canary soak receipt');
    expect(log.slice(-3)).toEqual([
      `payload --version ${VERSION} --dist-tag candidate --output-dir /tmp/canary-postdeploy`,
      'budget POSTDEPLOY_TIMEOUT_MS=1800000 POSTDEPLOY_INTERVAL_MS=15000',
      `soak --version ${VERSION} --out ${receipt.with.path}`,
    ]);
  });

  it.each([
    ['does not install in time', { payloadExit: 1, payloadVerdict: 'pending' }],
    ['fails the soak', { soakExit: 1 }],
  ])('fails when it %s', (_name, fault) => {
    expect(runPublish({ rc: '', tag: 'candidate', ...fault }).status).not.toBe(0);
  });

  it('gets no GitHub Release', () => {
    expect(steps.find((s) => s.id === 'gh_release').if).toBe(
      "needs.build-verify.outputs.dist_tag != 'candidate'",
    );
  });

  it('needs its place on main; every other release needs green CI too', () => {
    const verify = steps.find((s) => s.name.includes('(cleo release verify-tag)'));
    const repo = path.join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();
    const commit = (text) => git('commit', '-q', '--allow-empty', '-m', text);
    git('init', '-q', '-b', 'main');
    commit('one');
    git('switch', '-q', '-c', 'side');
    commit('two');
    const side = git('rev-parse', 'HEAD');
    git('switch', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
    git('tag', `v${VERSION}`);
    git('remote', 'add', 'origin', repo);
    // Stands in for the built CLI: verify-tag finds the commit's CI red.
    mkdirSync(path.join(dir, 'red'));
    writeFileSync(path.join(dir, 'red/node'), '#!/bin/bash\nexit 6\n', { mode: 0o755 });
    const run = (distTag) =>
      spawnSync('bash', ['-e', '-c', verify.run], {
        cwd: repo,
        env: {
          PATH: `${path.join(dir, 'red')}:${process.env.PATH}`,
          VERSION,
          DIST_TAG: distTag,
        },
      }).status;
    expect(verify.env.DIST_TAG).toBe(`\${{ needs.build-verify.outputs.dist_tag }}`);
    expect(run('candidate')).toBe(0);
    expect(run('latest')).toBe(6);
    // The checked-out commit is not the tagged one: refused before any other check.
    git('checkout', '-q', '--detach', 'main~1');
    expect(run('candidate')).toBe(1);
    expect(run('latest')).toBe(1);
    // Tagged and checked out, but not on main's first-parent line.
    git('checkout', '-q', '--detach', side);
    git('tag', '-f', `v${VERSION}`, side);
    expect(run('candidate')).toBe(1);
  });
});

describe('T14516 — stable dependencies are installable before the CLI reaches latest', () => {
  it.each([RC, ''])('checks all earlier waves before publishing the CLI (candidate %j)', (rc) => {
    const { status, log } = runPublish({ rc });
    expect(status, log.join('\n')).toBe(0);
    const gate = log.indexOf(
      `payload --version ${VERSION} --dist-tag latest --before-package cleo --output-dir /tmp/stable-dependencies`,
    );
    expect(gate).toBeGreaterThan(-1);
    const latest = publishes(log, 'latest');
    expect(latest).toHaveLength(PACKAGES.length);
    for (const pkg of PACKAGES.filter((p) => p !== 'cleo')) {
      expect(
        log.findIndex((l) => l.startsWith(`publish ${pkg} `) && l.includes('--tag latest ')),
      ).toBeLessThan(gate);
    }
    expect(log.indexOf(latest.find((l) => l.startsWith('publish cleo ')))).toBeGreaterThan(gate);
  });

  it.each([1, 2])('retains the timeline and skips the CLI on exit %i', (stablePayloadExit) => {
    const { status, log } = runPublish({ rc: RC, stablePayloadExit });
    expect(status).toBe(stablePayloadExit);
    expect(publishes(log, 'latest')).toHaveLength(PACKAGES.length - 1);
    expect(publishes(log, 'latest').some((l) => l.startsWith('publish cleo '))).toBe(false);
    const summary = readFileSync(path.join(dir, 'summary.md'), 'utf8');
    expect(summary).toContain(`### npm publish timeline — v${VERSION}\n`);
    expect(summary).toContain('| `runtime` | PUBLISHED |');
    expect(summary).toContain('| `cleo` | NOT-ATTEMPTED |');
  });

  it('retains dependency timings even when the gate fails', () => {
    const upload = releaseYaml.jobs.publish.steps.find(
      (s) => s.name === 'Upload publish timeline and dependency verification',
    );
    expect(upload.if).toBe('always()');
    expect(upload.with.path).toContain('/tmp/stable-dependencies/');
    expect(publishStep.run).toContain(
      'POSTDEPLOY_TIMEOUT_MS=900000 node scripts/execute-payload.mjs',
    );
  });

  it('waits out registry propagation, looking every 15 s, before halting the CLI wave (T14615)', () => {
    // v2026.11.12: core's tarball 404'd ~20 min after publish; 15 min halted wave 6.
    expect(publishStep.run).toContain(
      'BLOCKING_GATE_BUDGET=(POSTDEPLOY_TIMEOUT_MS=1800000 POSTDEPLOY_INTERVAL_MS=15000)',
    );
    expect(releaseYaml.jobs.publish['timeout-minutes']).toBeGreaterThanOrEqual(210);
  });

  it('the release candidate gate runs with the same budget as the stable gate, from one definition (T14630)', () => {
    const { status, log } = runPublish({ rc: RC });
    expect(status, log.join('\n')).toBe(0);
    const budgetOf = (call) => log[log.indexOf(call) + 1];
    const rcBudget = budgetOf(
      `payload --version ${RC} --dist-tag candidate --output-dir /tmp/rc-postdeploy`,
    );
    const stableBudget = budgetOf(
      `payload --version ${VERSION} --dist-tag latest --before-package cleo --output-dir /tmp/stable-dependencies`,
    );
    expect(rcBudget).toBe('budget POSTDEPLOY_TIMEOUT_MS=1800000 POSTDEPLOY_INTERVAL_MS=15000');
    expect(stableBudget).toBe(rcBudget);
    // Shared, not copied: the literal budget appears exactly once in the step.
    expect(publishStep.run.split('POSTDEPLOY_TIMEOUT_MS=1800000')).toHaveLength(2);
  });
});

describe('T14646 — every wait in the Publish job is bounded below the job timeout', () => {
  const setting = (name) => {
    const m = publishStep.run.match(new RegExp(`^\\s*${name}=(\\d+)\\s*$`, 'm'));
    expect(m, `${name} is defined once as a literal`).not.toBeNull();
    return Number(m[1]);
  };

  /** `<seconds> <command…>` lines the fake timeout(1) recorded. */
  const recordedBounds = () => readFileSync(path.join(dir, 'timeouts'), 'utf8').trim().split('\n');
  const secsOf = (b) => Number(b.split(' ')[0]);

  it('every pnpm publish and npm view runs under timeout(1), within its wave budget', () => {
    const { status, log } = runPublish({ rc: RC });
    expect(status, log.join('\n')).toBe(0);
    const small = setting('SMALL_WAVES_BUDGET_S');
    const cli = setting('CLI_WAVE_BUDGET_S');
    const view = setting('NPM_VIEW_TIMEOUT_S');
    const bounds = recordedBounds();
    const publishBounds = bounds.filter((b) => b.includes(' pnpm publish'));
    const viewBounds = bounds.filter((b) => b.includes(' npm view'));
    // Every publish the fake pnpm saw went through timeout(1), and so did every view.
    expect(publishBounds).toHaveLength(log.filter((l) => l.startsWith('publish ')).length);
    expect(viewBounds.length).toBeGreaterThan(0);
    // Publishes run in PACKAGES order; each release's last one is the CLI wave.
    const publishDirs = log.filter((l) => l.startsWith('publish ')).map((l) => l.split(' ')[1]);
    publishBounds.forEach((b, i) => {
      const limit = publishDirs[i] === 'cleo' ? cli : small;
      expect(secsOf(b), `${publishDirs[i]} bound`).toBeGreaterThan(0);
      expect(secsOf(b), `${publishDirs[i]} bound`).toBeLessThanOrEqual(limit);
    });
    for (const b of viewBounds) expect(secsOf(b)).toBe(view);
    expect(publishStep.run).not.toMatch(/\$\((?:pnpm publish|npm view)/);
  });

  it('the CLI wave gets its whole budget, however long the dependency gate took', () => {
    const { status, log } = runPublish({ rc: '', stableGateMs: 3_000 });
    expect(status, log.join('\n')).toBe(0);
    const cli = setting('CLI_WAVE_BUDGET_S');
    const cleo = recordedBounds().filter((b) => b.includes(' pnpm publish'));
    const publishDirs = log.filter((l) => l.startsWith('publish ')).map((l) => l.split(' ')[1]);
    expect(publishDirs.at(-1)).toBe('cleo');
    // Counted from before the 3s gate, the window would be at most cli - 3.
    expect(secsOf(cleo.at(-1))).toBeGreaterThanOrEqual(cli - 1);
    expect(cli, 'headroom above gh#1479 (55m33s)').toBeGreaterThan(55 * 60 + 33);
  });

  it('a spent publish budget fails the package with its own message, not the job timeout', () => {
    const step = publishStep.run.replace(
      /^(\s*)SMALL_WAVES_BUDGET_S=\d+$/m,
      '$1SMALL_WAVES_BUDGET_S=0',
    );
    expect(step).not.toBe(publishStep.run);
    const { status, stdout, log } = runPublish({ rc: '', tag: 'beta', step });
    expect(status).toBe(1);
    expect(stdout).toContain('was not published within the 0s publish budget');
    expect(stdout, 'the diagnosis says how to publish the rest').toContain('gh run rerun');
    expect(
      log.filter((l) => l.startsWith('publish ')),
      'nothing publishes past the deadline',
    ).toEqual([]);
  });

  it('the documented worst case of a stable release is below timeout-minutes', () => {
    const view = setting('NPM_VIEW_TIMEOUT_S');
    // Past each deadline: the pre-publish view, then the post-failure view, each
    // with its 10s kill grace; the running publish's 30s grace is shorter.
    const overrunS = 2 * (view + 10);
    const publishMin =
      (setting('SMALL_WAVES_BUDGET_S') + setting('CLI_WAVE_BUDGET_S') + 2 * overrunS) / 60;
    const gate = publishStep.run.match(/BLOCKING_GATE_BUDGET=\(POSTDEPLOY_TIMEOUT_MS=(\d+) /);
    const gateMin = Number(gate[1]) / 60_000;
    const soakMin = soakWorstCaseMs() / 60_000;
    const { steps } = releaseYaml.jobs.publish;
    const bounded = steps.filter(
      (st) => st.name === 'Install dependencies' || /^Download /.test(st.name),
    );
    expect(bounded).toHaveLength(6);
    const boundedMin = bounded.reduce((sum, st) => sum + st['timeout-minutes'], 0);
    // Checkout, setup, verify, stage and the GitHub Release: the reserve the job comment names.
    const otherStepsMin = 10;
    const stable = 2 * publishMin + 2 * gateMin + soakMin + boundedMin + otherStepsMin;
    const canary = publishMin + 900_000 / 60_000 + soakMin + boundedMin + otherStepsMin;
    const cap = releaseYaml.jobs.publish['timeout-minutes'];
    expect(Math.ceil(stable)).toBe(347);
    expect(stable).toBeLessThan(cap);
    expect(canary).toBeLessThan(cap);
    expect(cap).toBeLessThanOrEqual(360);
    expect(publishStep.run).toContain(
      'POSTDEPLOY_TIMEOUT_MS=900000 node scripts/execute-payload.mjs',
    );
  });
});

describe('supervisor-attach follows the GitHub Release, not the whole publish job (T14192)', () => {
  it('runs whenever publish created the release', () => {
    const attach = releaseYaml.jobs['supervisor-attach'];
    expect(attach.needs).toEqual(['build-verify', 'publish', 'supervisor-prebuild']);
    expect(attach.if).toContain('always()');
    expect(attach.if).toContain("needs.publish.outputs.release_created == 'true'");
    expect(releaseYaml.jobs.publish.outputs.release_created).toContain(
      'steps.gh_release.outputs.release_created',
    );
    const create = releaseYaml.jobs.publish.steps.find((s) => s.id === 'gh_release');
    expect(create.run).toContain('echo "release_created=true" >> "$GITHUB_OUTPUT"');
  });
});

describe('installed warm client benchmark (T15232)', () => {
  const ci = parseYaml(readFileSync(path.join(WORKFLOWS, 'ci.yml'), 'utf8'));
  const clients = parseYaml(readFileSync(path.join(WORKFLOWS, 'cleo-warm-prebuild.yml'), 'utf8'));

  it('packs the same five builds as release and checks the installation on both hosts', () => {
    const workflow = './.github/workflows/cleo-warm-prebuild.yml';
    expect(releaseYaml.jobs['warm-prebuild'].uses).toBe(workflow);
    expect(ci.jobs['warm-prebuild'].uses).toBe(workflow);
    expect(clients.jobs.build.strategy.matrix.include.map((row) => row.platform).sort()).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-x64',
    ]);
    expect(ci.jobs['warm-pack'].needs).toContain('warm-prebuild');
    const bench = ci.jobs['warm-benchmark'];
    expect(bench.needs).toContain('warm-pack');
    expect(bench.strategy.matrix.os).toEqual(['ubuntu-latest', 'macos-latest']);
    expect(
      bench.steps.some((step) => step.run?.startsWith('node scripts/bench/installed-warm.mjs ')),
    ).toBe(true);
    expect(
      bench.steps.some(
        (step) =>
          step.uses?.startsWith('actions/upload-artifact@') && step.with.path.endsWith('/warm.md'),
      ),
    ).toBe(true);
  });
});

describe('a release with unchanged Rust source needs no Mac (T16450)', () => {
  const load = (name) => parseYaml(readFileSync(path.join(WORKFLOWS, name), 'utf8'));
  const macJobs = (workflow) =>
    Object.entries(workflow.jobs).filter(([, job]) => {
      const rows = job.strategy?.matrix?.include ?? [];
      return /macos/.test(job['runs-on']) || rows.some((row) => /macos/.test(row.runner));
    });

  it.each([
    ['cleo-warm-prebuild.yml', 'needs.source.outputs.hit'],
    ['cleo-supervisor-prebuild.yml', 'needs.source.outputs.hit'],
    ['worktree-napi-prebuild.yml', 'needs.source-hash.outputs.hit'],
  ])('%s starts its Mac jobs only when no verified build exists', (name, hit) => {
    const macs = macJobs(load(name));
    expect(macs).toHaveLength(1);
    expect(macs[0][1].if).toBe(`${hit} != 'true'`);
  });

  it.each([
    'cleo-warm-prebuild.yml',
    'cleo-supervisor-prebuild.yml',
  ])('%s keeps builds only from a run that is not a pull request', (name) => {
    const saves = Object.values(load(name).jobs).flatMap((job) =>
      job.steps.filter((s) => s.uses?.startsWith('actions/cache/save@')).map((s) => s.if ?? job.if),
    );
    expect(saves).toHaveLength(1);
    expect(saves[0]).toContain("github.event_name != 'pull_request'");
  });

  it('reuses the warm clients under the names the release downloads', () => {
    const { build, reuse } = load('cleo-warm-prebuild.yml').jobs;
    expect([...reuse.strategy.matrix.platform].sort()).toEqual(
      build.strategy.matrix.include.map((row) => row.platform).sort(),
    );
    const name = (job) =>
      job.steps.find((s) => s.uses?.startsWith('actions/upload-artifact@')).with.name;
    expect(name(reuse)).toBe(name(build));
  });
});

describe('macOS supervisor release binaries (T14436)', () => {
  const prebuild = parseYaml(
    readFileSync(path.join(WORKFLOWS, 'cleo-supervisor-prebuild.yml'), 'utf8'),
  );

  it.each([
    ['darwin-x64', 'x86_64-apple-darwin', 'macos-15-intel'],
    ['darwin-arm64', 'aarch64-apple-darwin', 'macos-15'],
  ])('builds and smokes %s on a supported native runner', (triple, target, runner) => {
    expect(prebuild.jobs.build.strategy.matrix.include).toContainEqual({
      target,
      runner,
      triple,
      cross: false,
      ext: '',
    });
    const smoke = prebuild.jobs.build.steps.find(
      (s) => s.name === 'Smoke test --version (native targets only)',
    );
    expect(smoke.if).toBe('matrix.cross == false');
  });

  it.each(['failure', 'cancelled'])('rejects a %s prebuild', (result) => {
    const gate = prebuild.jobs.publish;
    const verify = gate.steps.find((s) => s.name === 'Verify all 5 platform builds passed');
    const run = spawnSync(
      'bash',
      ['-eo', 'pipefail', '-c', verify.run.replaceAll(`\${{ needs.build.result }}`, result)],
      { encoding: 'utf8' },
    );
    expect(gate.if).toBe('always()');
    expect(run.status).toBe(1);
    expect(run.stdout).toContain(`result: ${result}`);
  });

  it.each([
    ['success', 'success'],
    ['failure', 'skipped'],
    ['cancelled', 'skipped'],
    ['success', 'failure'],
  ])('reports prebuild %s and attachment %s in the release summary', (prebuild, attach) => {
    const verdict = releaseYaml.jobs['release-verdict'];
    expect(verdict.needs).toContain('supervisor-prebuild');
    expect(verdict.needs).toContain('supervisor-attach');
    expect(verdict.if).toBe('always()');
    const step = verdict.steps.find((s) => s.name === 'Summarize cleo-supervisor binaries');
    expect(step.env.PREBUILD_RESULT).toBe(`\${{ needs.supervisor-prebuild.result }}`);
    expect(step.env.ATTACH_RESULT).toBe(`\${{ needs.supervisor-attach.result }}`);
    const summary = path.join(dir, 'supervisor-summary.md');
    const run = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      env: {
        PATH: process.env.PATH,
        PREBUILD_RESULT: prebuild,
        ATTACH_RESULT: attach,
        GITHUB_STEP_SUMMARY: summary,
      },
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    const text = readFileSync(summary, 'utf8');
    expect(text).toContain(`| Prebuild gate (5 targets) | ${prebuild} |`);
    expect(text).toContain(`| Attach binaries and manifest | ${attach} |`);
    if (prebuild !== 'success' || attach !== 'success') {
      expect(run.stdout).toContain('::warning title=SUPERVISOR BINARIES MISSING::');
    } else {
      expect(run.stdout).not.toContain('::warning');
    }
  });
});

describe('the version step derives the tag and the candidate', () => {
  const step = releaseYaml.jobs['build-verify'].steps.find((s) => s.id === 'version');
  const run = (version) => {
    const out = path.join(dir, `out-${version}`);
    execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      env: { PATH: process.env.PATH, INPUT_VERSION: version, RUN_NUMBER: '77', GITHUB_OUTPUT: out },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const text = readFileSync(out, 'utf8');
    const get = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(text)?.[1];
    return { tag: get('dist_tag'), rc: get('rc_version') };
  };

  it('a stable version goes to latest behind the candidate <version>-rc.ci.<run number>', () => {
    expect(run(VERSION)).toEqual({ tag: 'latest', rc: RC });
  });

  it('prereleases keep their own tags and have no candidate', () => {
    expect(run(`${VERSION}-beta.1`)).toEqual({ tag: 'beta', rc: '' });
    expect(run(`${VERSION}-alpha.1`)).toEqual({ tag: 'dev', rc: '' });
    expect(run(`${VERSION}-canary.1`)).toEqual({ tag: 'canary', rc: '' });
  });

  it('a numbered candidate goes to candidate, and a misspelt one never to latest (T16253)', () => {
    expect(run(`${VERSION}-rc.candidate.1`)).toEqual({ tag: 'candidate', rc: '' });
    expect(run(`${VERSION}-rc.candidate`)).toEqual({ tag: 'beta', rc: '' });
    expect(() => run(`${VERSION}-candidate.1`)).toThrow();
    expect(() => run(`${VERSION}-hotfix.1`)).toThrow();
  });
  it('an unnumbered canary cannot fall through to latest', () => {
    expect(() => run(`${VERSION}-canary`)).toThrow();
  });
});

describe('release-sync-versions.sh', () => {
  it('sets every listed manifest that exists, root included, and refuses a non-CalVer version', () => {
    for (const p of ['packages/core', 'packages/cleo']) {
      mkdirSync(path.join(dir, p), { recursive: true });
      writeFileSync(path.join(dir, p, 'package.json'), '{"name":"x","version":"0.0.0"}');
    }
    writeFileSync(path.join(dir, 'package.json'), '{"name":"root","version":"0.0.0"}');
    const sync = path.join(REPO_ROOT, 'scripts/release-sync-versions.sh');
    execFileSync('bash', [sync, RC], { cwd: dir, stdio: 'ignore' });
    for (const p of ['package.json', 'packages/core/package.json', 'packages/cleo/package.json'])
      expect(JSON.parse(readFileSync(path.join(dir, p), 'utf8')).version).toBe(RC);
    expect(spawnSync('bash', [sync, '2026.10.5; rm -rf /'], { cwd: dir }).status).not.toBe(0);
  });
});

describe('workflow guards (owner decision: OIDC only)', () => {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

  it('no workflow references an npm token, an approval environment for npm, or moves a dist-tag', () => {
    const offenders = files.filter((f) => {
      // Parsed, so comments that explain the absence of a token do not count.
      const code = JSON.stringify(parseYaml(readFileSync(path.join(WORKFLOWS, f), 'utf8')));
      return /NPM_TOKEN|NODE_AUTH_TOKEN|npm-promote|npm dist-tag (?:add|rm|set)/.test(code);
    });
    expect(offenders).toEqual([]);
  });

  it('the token-based promote workflow is gone', () => {
    expect(existsSync(path.join(WORKFLOWS, 'release-promote.yml'))).toBe(false);
  });

  it('Build & Verify syncs versions through the same script Publish uses', () => {
    const sync = releaseYaml.jobs['build-verify'].steps.find(
      (s) => s.name === 'Sync package versions from tag',
    );
    expect(sync.run).toContain('scripts/release-sync-versions.sh');
    expect(publishStep.run).toContain('scripts/release-sync-versions.sh "$RC_VERSION"');
  });
});

describe('a stable release reuses the build of its proven canary (T16253)', () => {
  const steps = releaseYaml.jobs['build-verify'].steps;
  const step = steps.find((s) => s.id === 'canary_build');
  const CANARY = '2026.10.5-canary.2';

  /** Run the step in a repository of one commit; `change` spoils the canary's build. */
  const reuse = (change = () => {}) => {
    const repo = path.join(dir, 'repo');
    const built = path.join(dir, 'built');
    const put = (root, file, text) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    };
    const env = {
      PATH: `${path.join(dir, 'fake')}:${process.env.PATH}`,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    put(repo, 'packages/core/package.json', '{"version":"main"}');
    put(repo, 'CHANGELOG.md', 'main');
    put(repo, '.gitignore', 'dist\nstudio-dist\n');
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
    const gitHead = git('rev-parse', 'HEAD').trim();
    const stamp = (s) => put(built, 'packages/core/dist/build-provenance.json', JSON.stringify(s));
    stamp({ release: true, gitHead });
    put(built, 'packages/core/dist/index.js', 'built');
    put(built, 'packages/cleo/studio-dist/client/app.js', 'built');
    put(built, 'packages/core/package.json', `{"version":"${CANARY}"}`);
    put(built, 'CHANGELOG.md', CANARY);
    change({ built, stamp, put, gitHead });
    // Stand-ins: gh hands over the canary's artifact; macOS has no `timeout`.
    put(
      dir,
      'fake/gh',
      `#!/bin/bash\n[[ "$*" == *"run download 9 --name release-build-output"* ]] || exit 1\nmkdir -p "\${!#}"\ntar -czf "\${!#}/build-output.tgz" -C '${built}' .\n`,
    );
    put(dir, 'fake/timeout', '#!/bin/bash\nshift\nexec "$@"\n');
    for (const bin of ['gh', 'timeout']) chmodSync(path.join(dir, 'fake', bin), 0o755);
    const out = path.join(dir, 'reuse-out');
    writeFileSync(out, '');
    execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      cwd: repo,
      env: { ...env, CANARY, RUN_ID: '9', RUNNER_TEMP: dir, GITHUB_OUTPUT: out },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      reused: readFileSync(out, 'utf8').includes('reused=true'),
      dist: existsSync(path.join(repo, 'packages/core/dist/index.js')),
      changed: git('status', '--porcelain').trim(),
    };
  };

  it("takes the build and none of the canary's versions or CHANGELOG", () => {
    expect(reuse()).toEqual({ reused: true, dist: true, changed: '' });
  });

  it.each([
    ['of another commit', ({ stamp }) => stamp({ release: true, gitHead: 'b'.repeat(40) })],
    ['that is not a release build', ({ stamp, gitHead }) => stamp({ release: false, gitHead })],
    [
      'that carries the canary version',
      ({ built, put }) => put(built, 'packages/core/dist/v.js', `"${CANARY}"`),
    ],
    [
      'without the Studio',
      ({ built }) => rmSync(path.join(built, 'packages/cleo/studio-dist'), { recursive: true }),
    ],
  ])('builds again after a build %s, from a clean tree', (_name, change) => {
    expect(reuse(change)).toEqual({ reused: false, dist: false, changed: '' });
  });

  it('skips only the build steps, before the versions are written', () => {
    const skipped = steps.filter((s) => s.if === "steps.canary_build.outputs.reused != 'true'");
    expect(skipped.map((s) => s.name)).toEqual([
      'Clean dist + tsbuildinfo (prevent stale cache)',
      'Build',
      'Build Studio bundle and stage into packages/cleo',
    ]);
    expect(steps.indexOf(step)).toBeLessThan(
      steps.findIndex((s) => s.name === 'Sync package versions from tag'),
    );
  });
});

describe('unified hooks stable promotion gate (T13350)', () => {
  const steps = releaseYaml.jobs.publish.steps;
  const gate = steps.find(
    (step) => step.name === 'Validate unified-hooks stable promotion evidence',
  );

  it('requires scoped pilot evidence before GitHub and npm publication', () => {
    expect(gate).toBeDefined();
    expect(steps.indexOf(gate)).toBeLessThan(steps.indexOf(publishStep));
    expect(steps.indexOf(gate)).toBeLessThan(
      steps.findIndex((step) => step.name === 'Create GitHub Release (idempotent)'),
    );
    expect(gate.run).toContain('promotion-required');
    expect(gate.if).toBe("needs.build-verify.outputs.dist_tag == 'latest'");
    expect(gate['continue-on-error'] ?? false).toBe(false);
    expect(releaseYaml.jobs.publish['continue-on-error'] ?? false).toBe(false);
    expect(publishStep.if ?? '').not.toMatch(/always\(|failure\(/);
    expect(gate.env.STABLE_VERSION).toBe(`\${{ needs.build-verify.outputs.version }}`);
    expect(gate.env.GH_TOKEN).toBe(`\${{ secrets.HOOK_PILOT_ACTIONS_READ_TOKEN || github.token }}`);
  });

  it.each([0, 1])('executes the real evidence shell with no failure bypass (exit %i)', (exit) => {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const log = path.join(dir, 'gate-arguments');
    const node = path.join(bin, 'node');
    writeFileSync(
      node,
      '#!/usr/bin/env bash\nif [[ "$2" == promotion-required ]]; then echo true; exit 0; fi\nprintf "%s\\n" "$@" > "$GATE_LOG"\nexit "$GATE_EXIT"\n',
    );
    chmodSync(node, 0o755);
    const sentinel = path.join(dir, 'publish-reached');
    const result = spawnSync(
      'bash',
      ['-eo', 'pipefail', '-c', `${gate.run}\nprintf publish > "$PUBLISH_SENTINEL"`],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_WORKSPACE: dir,
          STABLE_VERSION: VERSION,
          GATE_LOG: log,
          GATE_EXIT: String(exit),
          PUBLISH_SENTINEL: sentinel,
        },
      },
    );
    expect(result.status).toBe(exit);
    expect(existsSync(sentinel)).toBe(exit === 0);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'scripts/hook-pilot-evidence.mjs',
      'validate',
      '--root',
      dir,
      '--evidence',
      path.join(dir, 'release-evidence/hooks-v1/evidence.json'),
      '--stable-version',
      VERSION,
      '--vida-repository',
      'kryptobaseddev/VidaPeps',
    ]);
  });
});
