/**
 * Regression tests for scripts/execute-payload.mjs (gh#1377).
 *
 * The load-bearing case is `metadata 200 + tarball 404`. That is the exact
 * state four packages were in for 177-217 seconds during the v2026.9.2
 * release, and the pre-fix implementation — `npm view <pkg>@<ver> version` —
 * reported every one of them as "confirmed" while an install would 404.
 *
 * A test that only stubbed the metadata endpoint would pass against the old
 * code too, so it would not be a regression test at all. Every case below
 * distinguishes the two endpoints.
 *
 * @task gh#1377
 */

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  checkMetadata,
  checkPackage,
  checkTarball,
  converge,
  main,
  parseArgs,
  readCreatedAt,
  readPollSetting,
  readPublishedPackages,
  verifyAll,
} from '../execute-payload.mjs';

/**
 * Build a fetch stub that answers the metadata and tarball URLs independently.
 * @param {{ metadata?: number; tarball?: number; servedVersion?: string }} opts
 * @returns {typeof fetch}
 */
function stubFetch({ metadata = 200, tarball = 200, servedVersion = '2026.9.2' }) {
  // @ts-expect-error - minimal Response shape, only what the checks read
  return async (url, init) => {
    const isTarball = String(url).includes('/-/');
    const status = isTarball ? tarball : metadata;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({ version: servedVersion }),
      _method: init?.method,
    };
  };
}

describe('gh#1377 — the tarball is the fact, metadata is only a precondition', () => {
  it('REGRESSION: metadata 200 + tarball 404 is NOT installable', async () => {
    // The pre-fix check read metadata only and called this "confirmed".
    const meta = await checkMetadata(
      'cleo-os',
      '2026.9.2',
      stubFetch({ metadata: 200, tarball: 404 }),
    );
    expect(meta.state, 'metadata alone looks fine — this is why the old check passed').toBe('ok');

    const verdict = await checkPackage(
      'cleo-os',
      '2026.9.2',
      stubFetch({ metadata: 200, tarball: 404 }),
    );
    expect(verdict.state).toBe('pending');
    expect(verdict.detail).toContain('tarball');
  });

  it('metadata 200 + tarball 200 is installable', async () => {
    const verdict = await checkPackage('core', '2026.9.2', stubFetch({}));
    expect(verdict.state).toBe('ok');
  });

  it('requests the tarball with HEAD, at the URL npm resolves to', async () => {
    /** @type {{ url: string; method?: string }[]} */
    const calls = [];
    // @ts-expect-error - minimal Response shape
    const spy = async (url, init) => {
      calls.push({ url: String(url), method: init?.method });
      return { ok: true, status: 200, json: async () => ({ version: '2026.9.2' }) };
    };
    await checkTarball('git-shim', '2026.9.2', spy);
    expect(calls[0].method).toBe('HEAD');
    expect(calls[0].url).toBe(
      'https://registry.npmjs.org/@cleocode/git-shim/-/git-shim-2026.9.2.tgz',
    );
  });
});

describe('gh#1377 — three states, not two', () => {
  it('a WRONG version is a hard mismatch, never a propagation delay', async () => {
    const verdict = await checkPackage(
      'core',
      '2026.9.2',
      stubFetch({ servedVersion: '2026.9.1' }),
    );
    expect(verdict.state).toBe('mismatch');
    expect(verdict.detail).toContain('registry served version');
  });

  it('a mismatch is terminal — it is not retried until the deadline', async () => {
    let polls = 0;
    // @ts-expect-error - minimal Response shape
    const counting = async (url) => {
      if (!String(url).includes('/-/')) polls++;
      return { ok: true, status: 200, json: async () => ({ version: '1.0.0' }) };
    };
    const results = await verifyAll(['core'], '2026.9.2', {
      fetchImpl: counting,
      timeoutMs: 60_000,
      intervalMs: 1,
      sleepImpl: async () => {},
    });
    expect(results[0].ok).toBe(false);
    expect(results[0].reason).toContain('registry served version');
    expect(polls, 'a wrong answer must not be polled again').toBe(1);
  });

  it('a 404 is soft and is retried, then reported at the deadline', async () => {
    let attempts = 0;
    // @ts-expect-error - minimal Response shape
    const flaky = async (url) => {
      const isTarball = String(url).includes('/-/');
      if (isTarball) {
        attempts++;
        // converge on the third attempt
        const status = attempts >= 3 ? 200 : 404;
        return { ok: status === 200, status };
      }
      return { ok: true, status: 200, json: async () => ({ version: '2026.9.2' }) };
    };
    const results = await verifyAll(['brain'], '2026.9.2', {
      fetchImpl: flaky,
      timeoutMs: 60_000,
      intervalMs: 1,
      sleepImpl: async () => {},
    });
    expect(results[0].ok, 'a soft 404 must be waited out, not failed immediately').toBe(true);
    expect(attempts).toBeGreaterThanOrEqual(3);
  });

  it('asks for the tarball only one round after a missing version appears (T16474)', async () => {
    let round = 1;
    const asked = [];
    // @ts-expect-error - minimal Response shape
    const late = async (url) => {
      if (String(url).includes('/-/')) {
        asked.push(round);
        return { ok: true, status: 200 };
      }
      const status = round >= 3 ? 200 : 404;
      return { ok: status === 200, status, json: async () => ({ version: '2026.9.2' }) };
    };
    const results = await verifyAll(['core'], '2026.9.2', {
      fetchImpl: late,
      timeoutMs: 60_000,
      intervalMs: 1,
      sleepImpl: async () => {
        round++;
      },
    });
    expect(results[0].ok).toBe(true);
    expect(asked, 'listed in round 3, so the first tarball request is in round 4').toEqual([4]);
  });

  it('gives up with a failure — never a pass — when the budget expires', async () => {
    const results = await verifyAll(['cleo'], '2026.9.2', {
      fetchImpl: stubFetch({ metadata: 200, tarball: 404 }),
      timeoutMs: 0,
      intervalMs: 1,
      sleepImpl: async () => {},
    });
    expect(results[0].ok).toBe(false);
    expect(results[0].reason).toContain('tarball');
  });
});

describe('converge — the shared propagation loop (T13328)', () => {
  /** A fake clock that each sleep advances. */
  function fakeClock() {
    let t = 0;
    const waits = [];
    return {
      now: () => t,
      sleepImpl: async (ms) => {
        waits.push(ms);
        t += ms;
      },
      waits,
    };
  }

  it('retries a pending attempt and returns the settled value', async () => {
    const clock = fakeClock();
    let n = 0;
    const out = await converge(async () => ({ settled: ++n === 3, value: n }), {
      timeoutMs: 60_000,
      intervalMs: 10,
      ...clock,
    });
    expect(out).toMatchObject({ settled: true, timedOut: false, attempts: 3, value: 3 });
    expect(clock.waits).toEqual([10, 10]);
  });

  it('backs off geometrically up to the cap, and never waits past the deadline', async () => {
    const clock = fakeClock();
    const out = await converge(async () => ({ settled: false, value: 'still 404' }), {
      timeoutMs: 1_000,
      intervalMs: 100,
      backoff: 2,
      maxIntervalMs: 300,
      ...clock,
    });
    expect(clock.waits).toEqual([100, 200, 300, 300, 100]);
    expect(out).toMatchObject({
      settled: false,
      timedOut: true,
      value: 'still 404',
      elapsedMs: 1_000,
    });
  });

  it('stops at its deadline even when an attempt never returns (T14646)', async () => {
    let calls = 0;
    const started = Date.now();
    const out = await converge(
      async () => (++calls === 1 ? { settled: false, value: 'first' } : new Promise(() => {})),
      { timeoutMs: 200, intervalMs: 10 },
    );
    expect(out).toMatchObject({ settled: false, timedOut: true, attempts: 2, value: 'first' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('a registry fetch that hangs cannot hold verifyAll past its budget (T14646)', async () => {
    const started = Date.now();
    /** @type {Array<AbortSignal | undefined>} */
    const signals = [];
    const results = await verifyAll(['core'], '2026.9.2', {
      // Ignores its abort signal too: the deadline holds without the fetch's help.
      fetchImpl: (_url, init) => {
        signals.push(init?.signal);
        return new Promise(() => {});
      },
      timeoutMs: 200,
      intervalMs: 10,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(results[0]).toMatchObject({
      ok: false,
      reason: 'no registry answer before the deadline',
    });
    expect(signals[0], 'every registry fetch carries its own timeout').toBeInstanceOf(AbortSignal);
  });

  it('a settled first attempt never waits', async () => {
    const clock = fakeClock();
    const out = await converge(async () => ({ settled: true, value: 'ok' }), clock);
    expect(out.attempts).toBe(1);
    expect(clock.waits).toEqual([]);
  });
});

describe('gh#1377 — the package list comes from the SSoT, and an empty scan fails closed', () => {
  it('reads publish_pkg entries from release.yml', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ep-ssot-'));
    await mkdir(path.join(root, '.github/workflows'), { recursive: true });
    await writeFile(
      path.join(root, '.github/workflows/release.yml'),
      ['    publish_pkg contracts', '    publish_pkg paths', '    publish_pkg core'].join('\n'),
      'utf8',
    );
    expect(await readPublishedPackages(root)).toEqual(['contracts', 'paths', 'core']);
  });

  it('throws rather than returning [] when release.yml is unreadable', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ep-missing-'));
    // An empty array here would be indistinguishable from "nothing to verify",
    // which is exactly how a lost input becomes a green run.
    await expect(readPublishedPackages(root)).rejects.toThrow();
  });

  it('verifying an empty list returns an empty result set, not a pass', async () => {
    const results = await verifyAll([], '2026.9.2', { fetchImpl: stubFetch({}) });
    expect(results).toEqual([]);
    // main() turns this into exit 2; the guarantee here is that nothing in the
    // verification layer manufactures a success from an empty input.
  });

  it('the real repo SSoT parses to a non-empty list', async () => {
    const pkgs = await readPublishedPackages();
    expect(pkgs.length).toBeGreaterThan(0);
    expect(pkgs).toContain('cleo');
  });

  it('the pre-CLI gate checks every earlier package from the same SSoT', async () => {
    const all = await readPublishedPackages();
    expect(await readPublishedPackages(undefined, 'cleo')).toEqual(
      all.slice(0, all.indexOf('cleo')),
    );
  });

  it.each(['missing-package', 'paths'])('refuses an empty or unknown boundary: %s', async (pkg) => {
    await expect(readPublishedPackages(undefined, pkg)).rejects.toThrow(
      'No publish packages precede',
    );
  });
});

describe('arg parsing', () => {
  it('reads --version, --output-dir and --dist-tag', () => {
    expect(
      parseArgs(['--version', '2026.9.2', '--output-dir', '/tmp/x', '--dist-tag', 'beta']),
    ).toEqual({
      version: '2026.9.2',
      outputDir: '/tmp/x',
      distTag: 'beta',
    });
  });

  it('defaults the output dir', () => {
    expect(parseArgs(['--version', '2026.9.2']).outputDir).toBe('/tmp/postdeploy-artifacts');
  });

  // `--dist-tag` has NO default on purpose. The release job owns the
  // version -> tag derivation; a default here would silently reinstate the
  // second copy that let this job verify `latest` during a `beta` release.
  it('leaves --dist-tag empty rather than guessing it', () => {
    expect(parseArgs(['--version', '2026.9.2-beta.1']).distTag).toBe('');
  });

  it('reads --before-package for the pre-publish gate', () => {
    expect(parseArgs(['--before-package', 'cleo']).beforePackage).toBe('cleo');
  });

  it.each([
    ['--before-package'],
    ['--before-package', '--version', '2026.11.3'],
  ])('reports a missing pre-publish package name as a usage error: %j', (...args) => {
    expect(() => parseArgs(args)).toThrow('--before-package needs a package name');
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../execute-payload.mjs', import.meta.url)), ...args],
      { encoding: 'utf8' },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toBe('ERROR: --before-package needs a package name\n');
    expect(result.stdout).toBe('');
  });
});

// ---------------------------------------------------------------------------
// gh#1474 — the dist-tag rung, resolved tarball URLs, and the verdict split
// ---------------------------------------------------------------------------

/**
 * Build a fetch stub answering FOUR endpoints independently: per-version
 * metadata, tarball, and the dist-tags document.
 *
 * Four, not two, on purpose. A stub that conflates any of them would pass
 * against the pre-fix code and therefore would not be a regression test —
 * which is the discipline the gh#1377 harness above already established.
 *
 * @param {{ metadata?: number; tarball?: number; servedVersion?: string;
 *   distTags?: Record<string, string>; tarballUrl?: string }} opts
 * @returns {typeof fetch}
 */
function stubFetch4({
  metadata = 200,
  tarball = 200,
  servedVersion = '2026.9.8',
  distTags = { latest: '2026.9.8' },
  tarballUrl,
} = {}) {
  // @ts-expect-error - minimal Response shape
  return async (url, init) => {
    const u = String(url);
    if (u.includes('/-/package/')) {
      return { ok: true, status: 200, json: async () => distTags };
    }
    if (u.includes('/-/') || u.endsWith('.tgz')) {
      return { ok: tarball >= 200 && tarball < 300, status: tarball };
    }
    return {
      ok: metadata >= 200 && metadata < 300,
      status: metadata,
      json: async () => ({
        version: servedVersion,
        dist: {
          ...(tarballUrl ? { tarball: tarballUrl } : {}),
          fileCount: 728,
          unpackedSize: 32054520,
        },
      }),
    };
  };
}

describe('T14516 — the stable dependency gate retains per-package convergence times', () => {
  it('writes and logs every earlier package, without waiting for the unpublished CLI', async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), 'ep-before-cli-'));
    const argv = process.argv;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(stubFetch4());
    process.argv = [
      process.execPath,
      'execute-payload.mjs',
      '--version',
      '2026.9.8',
      '--dist-tag',
      'latest',
      '--before-package',
      'cleo',
      '--output-dir',
      outputDir,
    ];
    try {
      expect(await main()).toBe(0);
      const summary = JSON.parse(
        await readFile(path.join(outputDir, 'deploy-summary-2026.9.8.json'), 'utf8'),
      );
      const packages = await readPublishedPackages(undefined, 'cleo');
      expect(summary.verdict).toBe('installable');
      expect(summary.packages.map((p) => p.name)).toEqual(packages.map((p) => `@cleocode/${p}`));
      expect(summary.packages.every((p) => p.verified && p.convergedAfterMs >= 0)).toBe(true);
      expect(log.mock.calls.filter(([line]) => line.includes('installable at +'))).toHaveLength(
        packages.length,
      );
    } finally {
      process.argv = argv;
      vi.restoreAllMocks();
      await rm(outputDir, { recursive: true, force: true });
    }
  });
});

describe('T14615 — the stable dependency gate waits out a transient tarball 404', () => {
  /**
   * Run the wave gate (`--before-package cleo`) against a fake registry whose
   * `core` tarball answers 404 for its first `failures` HEAD requests.
   * @param {number} failures - 404s before the tarball is served (Infinity = never).
   * @param {'stable' | 'candidate'} [gate] - The stable wave gate, or the
   *   release candidate gate (every package, `canary` dist-tag; T14630).
   * @returns {Promise<{ exit: number, lines: string[], coreHeads: number }>}
   */
  async function runGate(failures, gate = 'stable') {
    const distTag = gate === 'stable' ? 'latest' : 'canary';
    const outputDir = await mkdtemp(path.join(tmpdir(), 'ep-t14615-'));
    const argv = process.argv;
    const env = { ...process.env };
    const lines = [];
    const sink = (/** @type {unknown[]} */ ...a) => lines.push(a.join(' '));
    vi.spyOn(console, 'log').mockImplementation(sink);
    vi.spyOn(console, 'error').mockImplementation(sink);
    const served = stubFetch4({ distTags: { [distTag]: '2026.9.8' } });
    let coreHeads = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/core-2026.9.8.tgz') && ++coreHeads <= failures) {
        return /** @type {Response} */ ({ ok: false, status: 404 });
      }
      return served(url, init);
    });
    process.env.POSTDEPLOY_TIMEOUT_MS = '200';
    process.env.POSTDEPLOY_INTERVAL_MS = '1';
    process.env.POSTDEPLOY_BACKOFF = '2';
    process.env.POSTDEPLOY_MAX_INTERVAL_MS = '20';
    process.argv = [
      process.execPath,
      'execute-payload.mjs',
      '--version',
      '2026.9.8',
      '--dist-tag',
      distTag,
      ...(gate === 'stable' ? ['--before-package', 'cleo'] : []),
      '--output-dir',
      outputDir,
    ];
    try {
      return { exit: await main(), lines, coreHeads };
    } finally {
      process.argv = argv;
      process.env = env;
      vi.restoreAllMocks();
      await rm(outputDir, { recursive: true, force: true });
    }
  }

  it('passes the wave when the tarball 404s twice and then 200s, logging each attempt', async () => {
    const { exit, lines, coreHeads } = await runGate(2);
    expect(exit).toBe(0);
    expect(coreHeads).toBe(3);
    const attempts = lines.filter((l) => l.includes('not yet installable'));
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toContain('attempt 1:');
    expect(attempts[1]).toContain('attempt 2:');
    for (const line of attempts) expect(line).toContain('core (tarball HTTP 404)');
    expect(lines.some((l) => l.includes('[OK]   @cleocode/core@2026.9.8'))).toBe(true);
  });

  it('passes the release candidate gate when the tarball 404s twice and then 200s (T14630)', async () => {
    const { exit, lines, coreHeads } = await runGate(2, 'candidate');
    expect(exit).toBe(0);
    expect(coreHeads).toBe(3);
    expect(lines.filter((l) => l.includes('not yet installable'))).toHaveLength(2);
    expect(lines.some((l) => l.includes('[OK]   @cleocode/cleo@2026.9.8'))).toBe(true);
  });

  it('still fails the wave when the registry never serves the tarball', async () => {
    const { exit, lines, coreHeads } = await runGate(Number.POSITIVE_INFINITY);
    expect(exit).toBe(1);
    expect(coreHeads).toBeGreaterThan(3);
    expect(lines.some((l) => l.includes('[FAIL] @cleocode/core@2026.9.8  tarball HTTP 404'))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes('NOT INSTALLABLE after') && l.includes('core'))).toBe(true);
  });

  it('backs off between attempts up to the cap', async () => {
    /** @type {number[]} */
    const waits = [];
    const served = stubFetch4();
    const results = await verifyAll(['core'], '2026.9.8', {
      // The tarball is served once four waits have elapsed.
      fetchImpl: (url, init) =>
        waits.length < 4 && String(url).endsWith('.tgz')
          ? Promise.resolve(/** @type {Response} */ ({ ok: false, status: 404 }))
          : served(url, init),
      timeoutMs: 600_000,
      intervalMs: 15_000,
      backoff: 2,
      maxIntervalMs: 60_000,
      sleepImpl: async (ms) => {
        waits.push(ms);
      },
    });
    expect(results[0].ok).toBe(true);
    expect(waits).toEqual([15_000, 30_000, 60_000, 60_000]);
  });
});

describe('T14630 — a poll setting that would make the loop spin is refused', () => {
  const script = fileURLToPath(new URL('../execute-payload.mjs', import.meta.url));

  it.each([
    ['POSTDEPLOY_BACKOFF', ''],
    ['POSTDEPLOY_BACKOFF', '0'],
    ['POSTDEPLOY_BACKOFF', '-2'],
    ['POSTDEPLOY_BACKOFF', '0.5'],
    ['POSTDEPLOY_BACKOFF', 'two'],
    ['POSTDEPLOY_MAX_INTERVAL_MS', ''],
    ['POSTDEPLOY_MAX_INTERVAL_MS', '0'],
    ['POSTDEPLOY_MAX_INTERVAL_MS', '-1'],
    ['POSTDEPLOY_MAX_INTERVAL_MS', '60s'],
  ])('%s=%j exits 2 with a clear error before polling', (name, value) => {
    const result = spawnSync(
      process.execPath,
      [script, '--version', '2026.9.8', '--dist-tag', 'canary'],
      { encoding: 'utf8', env: { ...process.env, [name]: value } },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`ERROR: ${name} must be a number`);
    expect(result.stderr).toContain(JSON.stringify(value));
    expect(result.stdout).toBe('');
  });

  it('accepts valid values and falls back when unset', () => {
    expect(readPollSetting({ POSTDEPLOY_BACKOFF: '2' }, 'POSTDEPLOY_BACKOFF', 1, 1)).toBe(2);
    expect(readPollSetting({ POSTDEPLOY_BACKOFF: '1' }, 'POSTDEPLOY_BACKOFF', 1, 1)).toBe(1);
    expect(readPollSetting({}, 'POSTDEPLOY_BACKOFF', 1, 1)).toBe(1);
    expect(readPollSetting({ X: '60000' }, 'X', Number.POSITIVE_INFINITY)).toBe(60_000);
    expect(readPollSetting({}, 'X', Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('gh#1474 — dist-tags is a third document and nothing checked it', () => {
  it('REGRESSION: metadata 200 + tarball 200 + STALE dist-tag is NOT installable', async () => {
    // This is the state nothing in the pipeline could see before. `npm i -g
    // @cleocode/cleo` resolves through dist-tags, so both prior rungs can be
    // green while the command every user types still returns the old version.
    const v = await checkPackage(
      'cleo',
      '2026.9.8',
      stubFetch4({ distTags: { latest: '2026.9.7' } }),
      'latest',
    );
    expect(v.state).toBe('pending');
    expect(v.rung).toBe('dist-tag');
    expect(v.detail).toContain('2026.9.7');
  });

  it('a stale tag is PENDING, never mismatch — waiting can fix it', async () => {
    const v = await checkPackage(
      'cleo',
      '2026.9.8',
      stubFetch4({ distTags: { latest: '2026.9.7' } }),
      'latest',
    );
    expect(v.state).not.toBe('mismatch');
  });

  it('a --tag beta release does NOT require `latest` to move', async () => {
    // The false-alarm regression. On a prerelease, `latest` is SUPPOSED to
    // stay behind; demanding it would fail every beta.
    const v = await checkPackage(
      'cleo',
      '2026.9.8-beta.1',
      stubFetch4({
        servedVersion: '2026.9.8-beta.1',
        distTags: { latest: '2026.9.7', beta: '2026.9.8-beta.1' },
      }),
      'beta',
    );
    expect(v.state).toBe('ok');
    expect(v.rung).toBe('installable');
  });

  it('omitting distTag skips rung 3 entirely (back-compat)', async () => {
    const v = await checkPackage('cleo', '2026.9.8', stubFetch4({ distTags: { latest: 'old' } }));
    expect(v.state).toBe('ok');
  });
});

describe('gh#1474 — the tarball URL is resolved, not reconstructed', () => {
  it('uses dist.tarball even when it is not the conventional URL', async () => {
    /** @type {string[]} */
    const hit = [];
    const odd = 'https://registry.npmjs.org/@cleocode/cleo/-/RELOCATED-2026.9.8.tgz';
    // @ts-expect-error - minimal Response shape
    const spy = async (url, init) => {
      const u = String(url);
      hit.push(u);
      if (u.includes('/-/package/')) {
        return { ok: true, status: 200, json: async () => ({ latest: '2026.9.8' }) };
      }
      if (u.endsWith('.tgz')) return { ok: true, status: 200, _m: init?.method };
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: '2026.9.8', dist: { tarball: odd } }),
      };
    };
    const v = await checkPackage('cleo', '2026.9.8', spy, 'latest');
    expect(v.state).toBe('ok');
    // The conventional URL would be .../cleo-2026.9.8.tgz — prove we did not
    // build it ourselves.
    expect(hit).toContain(odd);
    expect(hit.some((u) => u.endsWith('/cleo-2026.9.8.tgz'))).toBe(false);
  });

  it('falls back to the conventional URL when dist carries no tarball', async () => {
    const v = await checkPackage(
      'cleo',
      '2026.9.8',
      stubFetch4({ tarballUrl: undefined }),
      'latest',
    );
    expect(v.state).toBe('ok');
  });

  it('carries fileCount and unpackedSize forward from rung 1', async () => {
    const v = await checkPackage('cleo', '2026.9.8', stubFetch4(), 'latest');
    expect(v.fileCount).toBe(728);
    expect(v.unpackedSize).toBe(32054520);
  });
});

describe('gh#1474 — pending and defect are different facts', () => {
  it('a timeout marks the package pending, NOT a defect', async () => {
    const results = await verifyAll(['cleo'], '2026.9.8', {
      timeoutMs: 0,
      intervalMs: 1,
      distTag: 'latest',
      fetchImpl: stubFetch4({ metadata: 404 }),
      sleepImpl: async () => {},
    });
    expect(results[0].ok).toBe(false);
    expect(results[0].defect).toBeUndefined();
    expect(results[0].rung).toBe('metadata');
  });

  it('a WRONG SERVED VERSION marks the package a defect', async () => {
    // Terminal on the first pass: waiting cannot turn a wrong answer right.
    const results = await verifyAll(['cleo'], '2026.9.8', {
      timeoutMs: 60_000,
      intervalMs: 1,
      distTag: 'latest',
      fetchImpl: stubFetch4({ servedVersion: '2026.9.7' }),
      sleepImpl: async () => {},
    });
    expect(results[0].ok).toBe(false);
    expect(results[0].defect).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// gh#1479 — npm's own creation time, recorded per package
// ---------------------------------------------------------------------------

/**
 * Serve the full PACKUMENT as well. `time[version]` lives only there — the
 * per-version document, the tarball and the dist-tags document all lack it —
 * so a stub that never answers the packument URL cannot distinguish code that
 * reads the timestamp from code that drops it.
 *
 * @param {{ createdAt?: string; packumentStatus?: number; metadata?: number;
 *   tarball?: number; distTags?: Record<string, string> }} [opts]
 * @returns {typeof fetch}
 */
function stubFetchWithPackument({
  createdAt,
  packumentStatus = 200,
  metadata = 200,
  tarball = 200,
  distTags = { latest: '2026.9.18' },
} = {}) {
  // @ts-expect-error - minimal Response shape, only what the checks read
  return async (url) => {
    const u = String(url);
    // The packument URL ends at the package name; the per-version document
    // carries another path segment.
    if (/\/@cleocode\/[^/]+$/.test(u)) {
      return {
        ok: packumentStatus >= 200 && packumentStatus < 300,
        status: packumentStatus,
        json: async () => ({ time: createdAt ? { '2026.9.18': createdAt } : {} }),
      };
    }
    if (u.includes('/-/package/')) return { ok: true, status: 200, json: async () => distTags };
    if (u.includes('/-/')) return { ok: tarball >= 200 && tarball < 300, status: tarball };
    return {
      ok: metadata >= 200 && metadata < 300,
      status: metadata,
      json: async () => ({ version: '2026.9.18' }),
    };
  };
}

describe("gh#1479 — the per-package record carries npm's creation time", () => {
  const CREATED = '2026-09-18T06:33:40.114Z';

  it('REGRESSION: records time[version] for a package that became installable', async () => {
    const results = await verifyAll(['cleo'], '2026.9.18', {
      timeoutMs: 60_000,
      intervalMs: 1,
      distTag: 'latest',
      fetchImpl: stubFetchWithPackument({ createdAt: CREATED }),
      sleepImpl: async () => {},
    });
    expect(results[0].ok).toBe(true);
    expect(results[0].createdAt).toBe(CREATED);
  });

  it('a package that never became installable records no creation time', async () => {
    // The boundary: a publish that did not land must not leave a success
    // timestamp behind for the delay table to read.
    const results = await verifyAll(['cleo'], '2026.9.18', {
      timeoutMs: 0,
      intervalMs: 1,
      distTag: 'latest',
      fetchImpl: stubFetchWithPackument({ createdAt: CREATED, tarball: 404 }),
      sleepImpl: async () => {},
    });
    expect(results[0].ok).toBe(false);
    expect(Object.hasOwn(results[0], 'createdAt')).toBe(false);
  });

  it('an unreadable packument still verifies — the timestamp is diagnostic', async () => {
    const results = await verifyAll(['cleo'], '2026.9.18', {
      timeoutMs: 60_000,
      intervalMs: 1,
      distTag: 'latest',
      fetchImpl: stubFetchWithPackument({ createdAt: CREATED, packumentStatus: 404 }),
      sleepImpl: async () => {},
    });
    expect(results[0].ok, 'a missing timestamp must not fail a good release').toBe(true);
    expect(results[0].createdAt).toBeUndefined();
  });

  it('reads the packument, not the per-version document', async () => {
    /** @type {string[]} */
    const hit = [];
    // @ts-expect-error - minimal Response shape
    const spy = async (url) => {
      hit.push(String(url));
      return { ok: true, status: 200, json: async () => ({ time: { '2026.9.18': CREATED } }) };
    };
    expect(await readCreatedAt('cleo-os', '2026.9.18', spy)).toBe(CREATED);
    expect(hit[0]).toBe('https://registry.npmjs.org/@cleocode/cleo-os');
  });
});
