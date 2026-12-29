#!/usr/bin/env node

/**
 * execute-payload.mjs — Post-deploy step runner for the release pipeline.
 *
 * Invoked by `.github/workflows/release.yml` in the `execute-payload` job
 * AFTER all packages have been published to npm and the GitHub Release has
 * been created. Runs three classes of post-deploy work:
 *
 *   1. npm publish verification  — confirm every @cleocode/* package at
 *      <VERSION> is INSTALLABLE from the public npm registry.
 *   2. Deployment summary        — emit a structured JSON artifact that
 *      records which packages were verified, the timestamp, and the
 *      version. Used by downstream automation (registry announce, etc.).
 *   3. Post-deploy smoke         — records the verdict this run actually
 *      reached (captured as a CI artifact).
 *
 * What this verifies, and why it is not `npm view` (gh#1377)
 * ----------------------------------------------------------
 * Two facts propagate through npm's CDN INDEPENDENTLY: the per-version
 * METADATA document, and the TARBALL an install actually downloads. The old
 * implementation ran `npm view <pkg>@<ver> version`, which reads only the
 * metadata — so it could report a package "confirmed" while `npm i` on that
 * exact spec still 404'd on the tarball.
 *
 * Measured on the v2026.9.2 release (2026-09-14), polling both endpoints from
 * one host at the same instants:
 *
 *   package    metadata 200 at   tarball 200 at   window where the old
 *                                                 check passed and an
 *                                                 install would 404
 *   brain          +0s              +217s              217s
 *   cleo-os        +0s              +217s              217s
 *   git-shim       +0s              +200s              200s
 *   worktree      +23s              +200s              177s
 *   cleo       still 404 at +248s, and its tarball was still 404 at +5min
 *
 * The real job gave all of this ~13 seconds (2 attempts, one 3s gap) and
 * failed the release verification at 16/18. On v2026.9.1 the metadata check
 * went green across all 18 and `npm i -g` then failed on `cleo` and
 * `contracts`; full convergence took ~17 minutes.
 *
 * So this checks the tarball URL npm itself resolves to, and treats the
 * metadata document as a precondition rather than as the answer.
 *
 * Three states, not two (gh#1381's distinction, applied here)
 * -----------------------------------------------------------
 * "Not visible yet" and "the registry served the WRONG version" are different
 * facts and must not collapse into one failure class:
 *
 *   pending  — 404 / unreachable. A soft state. Retried until the deadline.
 *   mismatch — the registry answered with a different version. HARD, and not
 *              retried: waiting cannot turn a wrong answer into a right one,
 *              and retrying it would hide a genuine publish defect behind a
 *              propagation message.
 *   ok       — metadata present at the expected version AND tarball fetchable.
 *
 * Exit codes:
 *   0 — all steps passed
 *   1 — one or more packages never became installable, or served a wrong version
 *   2 — invalid arguments, or the check could not run (SSoT unreadable/empty)
 *
 * Usage:
 *   node scripts/execute-payload.mjs --version 2026.4.xxx --dist-tag latest [--output-dir /tmp]
 *   Add --before-package cleo to gate the CLI on the earlier publish waves.
 *
 * Environment:
 *   POSTDEPLOY_TIMEOUT_MS       total propagation budget (default 900000 = 15 min)
 *   POSTDEPLOY_INTERVAL_MS      first poll interval      (default 15000  = 15 s)
 *   POSTDEPLOY_BACKOFF          factor applied to the interval after each poll
 *                               (default 1 = fixed interval)
 *   POSTDEPLOY_MAX_INTERVAL_MS  cap on the backed-off interval (default: none)
 *
 * Worst case (T14646): POSTDEPLOY_TIMEOUT_MS. The budget is a hard bound, not a
 * check between rounds: a round still waiting on the registry at the deadline
 * is abandoned, and every request is bounded by FETCH_TIMEOUT_MS.
 *
 * @task gh#1377
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REGISTRY = 'https://registry.npmjs.org';

/**
 * Bound on each registry request, body included (T14646). Without it one
 * stalled socket holds a whole poll round, and the round holds the gate past
 * its deadline. A timed-out request is `pending`, like any unreachable one.
 */
export const FETCH_TIMEOUT_MS = 30_000;

/** Request options shared by every registry fetch: the per-request bound. */
const bounded = (init = {}) => ({ ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

// ---------------------------------------------------------------------------
// Published packages — read from the SSoT, never a second copy
// ---------------------------------------------------------------------------

/**
 * The npm publish SSoT is the `publish_pkg` list in `.github/workflows/release.yml`
 * (AGENTS.md architectural gate 9). This file used to carry its own hardcoded
 * copy under the comment "must match release.yml publish order" — an unenforced
 * convention between two lists that a verifier depends on being identical.
 *
 * The drift that matters is silent: a package added to release.yml but not here
 * is PUBLISHED AND NEVER VERIFIED, and the run still prints "18/18 confirmed".
 * Reading the SSoT removes the second list instead of documenting a rule about
 * keeping it in step.
 *
 * @param {string} [root] - Repo root to resolve release.yml against.
 * @param {string} [beforePackage] - Verify only entries before this package (pre-publish gate).
 * @returns {Promise<string[]>} Package short-names, in publish order.
 * @throws {Error} When release.yml cannot be read — callers must fail closed.
 */
export async function readPublishedPackages(root = REPO_ROOT, beforePackage = '') {
  const yml = await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const packages = [
    ...new Set([...yml.matchAll(/^\s*publish_pkg ([a-z0-9-]+)\s*$/gm)].map((m) => m[1])),
  ];
  if (!beforePackage) return packages;
  const boundary = packages.indexOf(beforePackage);
  if (boundary <= 0) throw new Error(`No publish packages precede ${beforePackage} in release.yml`);
  return packages.slice(0, boundary);
}

// ---------------------------------------------------------------------------
// Registry checks
// ---------------------------------------------------------------------------

/**
 * Ask the registry for the per-version metadata document.
 *
 * A PRECONDITION, not the answer: metadata can be present while the tarball is
 * still 404. It is checked first only because a version mismatch is visible
 * here and is a hard failure worth reporting without waiting out the budget.
 *
 * @param {string} pkg - Short package name (e.g. "core").
 * @param {string} ver - Full version string (e.g. "2026.9.2").
 * @param {typeof fetch} [fetchImpl] - Injected for tests.
 * @returns {Promise<{ state: 'ok' | 'pending' | 'mismatch'; detail?: string;
 *   tarball?: string; fileCount?: number; unpackedSize?: number }>}
 */
export async function checkMetadata(pkg, ver, fetchImpl = fetch) {
  const url = `${REGISTRY}/@cleocode/${encodeURIComponent(pkg)}/${encodeURIComponent(ver)}`;
  let res;
  try {
    res = await fetchImpl(url, bounded({ headers: { accept: 'application/json' } }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { state: 'pending', detail: `metadata unreachable: ${msg}` };
  }
  if (res.status === 404) return { state: 'pending', detail: 'metadata 404' };
  if (!res.ok) return { state: 'pending', detail: `metadata HTTP ${res.status}` };

  /** @type {{ version?: string; dist?: { tarball?: string; fileCount?: number; unpackedSize?: number } }} */
  let body;
  try {
    body = await res.json();
  } catch {
    return { state: 'pending', detail: 'metadata body not JSON' };
  }
  if (body.version !== ver) {
    return {
      state: 'mismatch',
      detail: `registry served version "${body.version}", expected "${ver}"`,
    };
  }
  // Carry `dist` forward. The tarball URL is RESOLVED here rather than
  // reconstructed by convention downstream, and fileCount/unpackedSize come
  // free — the size numbers this pipeline previously had to be told by hand.
  return {
    state: 'ok',
    ...(body.dist?.tarball ? { tarball: body.dist.tarball } : {}),
    ...(typeof body.dist?.fileCount === 'number' ? { fileCount: body.dist.fileCount } : {}),
    ...(typeof body.dist?.unpackedSize === 'number'
      ? { unpackedSize: body.dist.unpackedSize }
      : {}),
  };
}

/**
 * Read npm's own creation timestamp for a published version (gh#1479).
 *
 * `time` lives only on the packument. The per-version document that
 * `checkMetadata` reads does not carry it, and the abbreviated packument does
 * not either, so this is one full-packument GET per verified package — traded
 * for the number the pipeline previously reconstructed from a log ZIP: when
 * npm created the version, and therefore how long it took to become
 * installable once the publish call is subtracted.
 *
 * Diagnostic only, and deliberately so. Any failure returns `undefined` and
 * never touches the verdict: a missing timestamp must not turn a good release
 * red. It is recorded only for packages that reached `ok`, so a package that
 * never became installable carries no success timestamp.
 *
 * @param {string} pkg - Short package name (e.g. "core").
 * @param {string} ver - Full version string (e.g. "2026.9.8").
 * @param {typeof fetch} [fetchImpl] - Injected for tests.
 * @returns {Promise<string | undefined>} ISO-8601 creation time, when present.
 */
export async function readCreatedAt(pkg, ver, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(
      `${REGISTRY}/@cleocode/${encodeURIComponent(pkg)}`,
      bounded({ headers: { accept: 'application/json' } }),
    );
    if (!res.ok) return undefined;
    const body = await res.json();
    const at = body?.time?.[ver];
    return typeof at === 'string' ? at : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ask whether the dist-tag resolves to this version.
 *
 * `npm i -g @cleocode/cleo` — how every consumer installs — resolves through
 * the packument's `dist-tags`, a THIRD document that propagates independently
 * of the per-version metadata doc and of the tarball. Nothing checked it
 * before, so the pipeline's strongest signal could be fully green while the
 * command users actually type still resolved to the previous version.
 *
 * A stale tag is `pending`, NEVER `mismatch`: immediately after publish the tag
 * legitimately lags, and on a `--tag beta` release `latest` is *supposed* to
 * stay behind. Only `checkMetadata` can prove a wrong version, because only it
 * is addressed by version.
 *
 * Uses the dedicated dist-tags endpoint (47 bytes) rather than the abbreviated
 * packument (~553 KB for `cleo`) because this is on the poll path.
 *
 * @param {string} pkg - Short package name.
 * @param {string} ver - Full version string.
 * @param {string} distTag - The tag this release publishes under.
 * @param {typeof fetch} [fetchImpl] - Injected for tests.
 * @returns {Promise<{ state: 'ok' | 'pending'; detail?: string }>}
 */
export async function checkDistTag(pkg, ver, distTag, fetchImpl = fetch) {
  const url = `${REGISTRY}/-/package/@cleocode%2f${encodeURIComponent(pkg)}/dist-tags`;
  let res;
  try {
    res = await fetchImpl(url, bounded({ headers: { accept: 'application/json' } }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { state: 'pending', detail: `dist-tags unreachable: ${msg}` };
  }
  if (!res.ok) return { state: 'pending', detail: `dist-tags HTTP ${res.status}` };

  /** @type {Record<string, string>} */
  let tags;
  try {
    tags = await res.json();
  } catch {
    return { state: 'pending', detail: 'dist-tags body not JSON' };
  }
  if (tags[distTag] === ver) return { state: 'ok' };
  return {
    state: 'pending',
    detail: `dist-tag "${distTag}" resolves to "${tags[distTag] ?? '(absent)'}", not "${ver}"`,
  };
}

/**
 * Ask for the tarball an install would actually download.
 *
 * This is the load-bearing check: it is the exact URL npm resolves
 * `@cleocode/<pkg>@<ver>` to, so a 200 here is the fact "installable".
 *
 * @param {string} pkg - Short package name.
 * @param {string} ver - Full version string.
 * @param {typeof fetch} [fetchImpl] - Injected for tests.
 * @param {string} [tarballUrl] - `dist.tarball` as RESOLVED by checkMetadata.
 *   When absent the conventional URL is reconstructed and a warning is emitted:
 *   the docblock above claims this is the URL npm resolves to, and a guess is
 *   not a resolution. The convention also already depends on a hand-maintained
 *   directory/name mapping (`packages/cleo-git-shim` -> `@cleocode/git-shim`).
 * @returns {Promise<{ state: 'ok' | 'pending'; detail?: string }>}
 */
export async function checkTarball(pkg, ver, fetchImpl = fetch, tarballUrl) {
  const p = encodeURIComponent(pkg);
  let url = tarballUrl;
  if (!url) {
    url = `${REGISTRY}/@cleocode/${p}/-/${p}-${encodeURIComponent(ver)}.tgz`;
    console.warn(
      `::warning::@cleocode/${pkg}@${ver}: metadata carried no dist.tarball; ` +
        'falling back to the conventional URL.',
    );
  }
  try {
    const res = await fetchImpl(url, bounded({ method: 'HEAD' }));
    if (res.ok) return { state: 'ok' };
    return { state: 'pending', detail: `tarball HTTP ${res.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { state: 'pending', detail: `tarball unreachable: ${msg}` };
  }
}

/**
 * Resolve one package to a terminal state across three rungs, in order:
 *
 *   1. `metadata`  — the per-version document exists and names this version.
 *   2. `tarball`   — the bytes an install downloads are fetchable.
 *   3. `dist-tag`  — `npm i @cleocode/<pkg>` (no version) resolves here.
 *
 * Each rung is a DIFFERENT document on npm's side and they propagate
 * independently, so the rung a package stalls at is diagnostic and is recorded.
 *
 * @param {string} pkg - Short package name.
 * @param {string} ver - Full version string.
 * @param {typeof fetch} [fetchImpl] - Injected for tests.
 * @param {string} [distTag] - When given, rung 3 is checked.
 * @returns {Promise<{ state: 'ok' | 'pending' | 'mismatch'; detail?: string;
 *   rung?: string; fileCount?: number; unpackedSize?: number }>}
 */
export async function checkPackage(pkg, ver, fetchImpl = fetch, distTag) {
  const meta = await checkMetadata(pkg, ver, fetchImpl);
  if (meta.state !== 'ok') return { ...meta, rung: 'metadata' };

  const tar = await checkTarball(pkg, ver, fetchImpl, meta.tarball);
  if (tar.state !== 'ok') return { ...tar, rung: 'tarball' };

  if (distTag) {
    const tag = await checkDistTag(pkg, ver, distTag, fetchImpl);
    if (tag.state !== 'ok') return { ...tag, rung: 'dist-tag' };
  }

  return {
    state: 'ok',
    rung: 'installable',
    ...(typeof meta.fileCount === 'number' ? { fileCount: meta.fileCount } : {}),
    ...(typeof meta.unpackedSize === 'number' ? { unpackedSize: meta.unpackedSize } : {}),
  };
}

/** Default total propagation budget (POSTDEPLOY_TIMEOUT_MS). */
export const DEFAULT_TIMEOUT_MS = 900_000;

/** Default poll interval (POSTDEPLOY_INTERVAL_MS). */
export const DEFAULT_INTERVAL_MS = 15_000;

/**
 * Read a numeric poll setting from the environment, refusing a value that
 * would make the poll loop spin (T14630).
 *
 * An empty string, `0`, a negative number or a non-number all reach the loop
 * as a zero or `NaN` wait — `Math.min` with `NaN` is `NaN`, which `setTimeout`
 * treats as 0 — so the gate hammers the registry instead of waiting. Unset
 * falls back to `fallback`; set to anything else is a usage error.
 *
 * @param {Record<string, string | undefined>} env - Environment to read.
 * @param {string} name - Variable name.
 * @param {number} fallback - Value when the variable is unset.
 * @param {number} [min] - Smallest accepted value (exclusive when 0).
 * @returns {number} The validated value.
 * @throws {Error} When the variable is set to an unusable value.
 */
export function readPollSetting(env, name, fallback, min = 0) {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  const usable = raw.trim() !== '' && !Number.isNaN(value) && (min > 0 ? value >= min : value > 0);
  if (!usable) {
    throw new Error(
      `${name} must be a number ${min > 0 ? `>= ${min}` : '> 0'}, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/**
 * The convergence loop every wait on npm propagation shares (gh#1377, T13328).
 *
 * `attempt` is retried while it reports `settled: false` (the soft `pending`
 * state) until the budget is spent. A terminal answer, good or bad, ends the
 * loop at once: only the caller knows which failures are propagation and which
 * are defects, and it says so by settling the defects.
 *
 * The wait between attempts starts at `intervalMs` and is multiplied by
 * `backoff` after each one, capped at `maxIntervalMs`. The last wait is cut
 * short so the loop never sleeps past the deadline.
 *
 * The deadline is a bound, not a check between attempts (T14646): an attempt
 * still running when the budget runs out is abandoned and the loop returns
 * `timedOut` with the previous attempt's value. The abandoned attempt keeps
 * running in the background; a caller whose attempt mutates shared state must
 * ignore it once this returns. A synchronous attempt cannot be interrupted, so
 * it must carry its own bound; the loop's worst case is then the budget plus
 * one attempt.
 *
 * @template T
 * @param {() => Promise<{ settled: boolean, value: T }>} attempt - One try.
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] - Total budget, measured from the first attempt.
 * @param {number} [opts.intervalMs] - First wait between attempts.
 * @param {number} [opts.backoff] - Factor applied to the wait after each attempt (1 = fixed).
 * @param {number} [opts.maxIntervalMs] - Cap on the wait.
 * @param {(ms: number) => Promise<unknown>} [opts.sleepImpl] - Injected for tests.
 * @param {() => number} [opts.now] - Clock, injected for tests.
 * @param {(state: { elapsedMs: number, attempts: number, waitMs: number }) => void} [opts.onWait] -
 *   Called before each wait.
 * @returns {Promise<{ settled: boolean, value: T, timedOut: boolean, attempts: number, elapsedMs: number }>}
 */
export async function converge(attempt, opts = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    intervalMs = DEFAULT_INTERVAL_MS,
    backoff = 1,
    maxIntervalMs = Number.POSITIVE_INFINITY,
    sleepImpl = sleep,
    now = Date.now,
    onWait = () => {},
  } = opts;
  const started = now();
  const cut = Symbol('deadline');
  let waitMs = intervalMs;
  let attempts = 0;
  /** @type {T | undefined} */
  let last;
  for (;;) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs - (now() - started)), cut);
    });
    let r;
    try {
      r = await Promise.race([attempt(), deadline]);
    } finally {
      clearTimeout(timer);
    }
    attempts++;
    const elapsedMs = now() - started;
    if (r === cut) return { settled: false, value: last, timedOut: true, attempts, elapsedMs };
    if (r.settled) return { settled: true, value: r.value, timedOut: false, attempts, elapsedMs };
    last = r.value;
    if (elapsedMs >= timeoutMs)
      return { settled: false, value: r.value, timedOut: true, attempts, elapsedMs };
    const wait = Math.min(waitMs, maxIntervalMs, timeoutMs - elapsedMs);
    onWait({ elapsedMs, attempts, waitMs: wait });
    await sleepImpl(wait);
    waitMs = Math.min(waitMs * backoff, maxIntervalMs);
  }
}

/**
 * Poll every package until each reaches a terminal state or the budget expires.
 *
 * @param {string[]} packages - Package short-names to verify.
 * @param {string} ver - Full version string.
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] - Total propagation budget.
 * @param {number} [opts.intervalMs] - First poll interval.
 * @param {number} [opts.backoff] - Factor applied to the interval after each poll (1 = fixed).
 * @param {number} [opts.maxIntervalMs] - Cap on the backed-off interval.
 * @param {typeof fetch} [opts.fetchImpl] - Injected for tests.
 * @param {(msg: string) => void} [opts.log] - Progress sink.
 * @param {(ms: number) => Promise<unknown>} [opts.sleepImpl] - Injected for tests.
 * @returns {Promise<Array<{ pkg: string; ok: boolean; reason?: string; elapsedMs: number;
 *   createdAt?: string }>>}
 */
export async function verifyAll(packages, ver, opts = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    intervalMs = DEFAULT_INTERVAL_MS,
    backoff = 1,
    maxIntervalMs = Number.POSITIVE_INFINITY,
    fetchImpl = fetch,
    log = () => {},
    sleepImpl = sleep,
    distTag = undefined,
  } = opts;

  /** @type {Map<string, { state: string; detail?: string; elapsedMs: number; rung?: string; fileCount?: number; unpackedSize?: number; createdAt?: string }>} */
  const settled = new Map();
  const started = Date.now();
  let pending = [...packages];
  // T14615: why each pending package is still pending, from its latest
  // attempt, so every logged attempt names the rung and status it stalled at.
  /** @type {Map<string, { detail: string, rung?: string }>} */
  const pendingDetail = new Map();
  // T14646: set once `converge` returns. A round it abandoned at the deadline
  // may still finish later; it must not change the verdict already reported.
  let closed = false;

  // npm stores the tarball a few seconds after the version document appears,
  // and a 404 for the tarball came back for five minutes after one early
  // request (T16474). So a version that was missing until this round gets its
  // tarball asked for in the next one.
  const checkOnce = async (pkg) => {
    if (pendingDetail.get(pkg)?.rung === 'metadata') {
      const meta = await checkMetadata(pkg, ver, fetchImpl);
      return meta.state === 'ok'
        ? { state: 'pending', detail: 'version just listed, tarball next', rung: 'tarball' }
        : { ...meta, rung: 'metadata' };
    }
    return checkPackage(pkg, ver, fetchImpl, distTag);
  };

  const round = async () => {
    const results = await Promise.all(
      pending.map(async (pkg) => ({ pkg, ...(await checkOnce(pkg)) })),
    );
    if (closed) return { settled: false, value: undefined };

    /** @type {string[]} */
    const stillPending = [];
    for (const r of results) {
      if (r.state === 'pending') {
        stillPending.push(r.pkg);
        pendingDetail.set(r.pkg, { detail: r.detail ?? 'not installable', rung: r.rung });
        continue;
      }
      // ok and mismatch are both terminal — a wrong version never becomes right.
      const elapsedMs = Date.now() - started;
      // gh#1479: the registry's creation time is only attributable once the
      // package is installable, so it is read here and nowhere else. A package
      // that stalls at any rung keeps the record without it.
      const createdAt = r.state === 'ok' ? await readCreatedAt(r.pkg, ver, fetchImpl) : undefined;
      if (closed) return { settled: false, value: undefined };
      settled.set(r.pkg, {
        state: r.state,
        detail: r.detail,
        elapsedMs,
        rung: r.rung,
        fileCount: r.fileCount,
        unpackedSize: r.unpackedSize,
        ...(createdAt ? { createdAt } : {}),
      });
      const secs = Math.round(elapsedMs / 1000);
      log(
        r.state === 'ok'
          ? `  [OK]   @cleocode/${r.pkg}@${ver}  (installable at +${secs}s)`
          : `  [FAIL] @cleocode/${r.pkg}@${ver}  ${r.detail}`,
      );
    }

    pending = stillPending;
    return { settled: pending.length === 0, value: undefined };
  };

  const outcome = await converge(round, {
    timeoutMs,
    intervalMs,
    backoff,
    maxIntervalMs,
    sleepImpl,
    onWait: ({ elapsedMs, attempts, waitMs }) =>
      log(
        `  ... attempt ${attempts}: ${pending.length} not yet installable at +${Math.round(elapsedMs / 1000)}s ` +
          `(next in ${Math.round(waitMs / 1000)}s): ` +
          pending.map((pkg) => `${pkg} (${pendingDetail.get(pkg)?.detail})`).join(', '),
      ),
  });
  closed = true;

  // T14646: reported from each package's latest answer. Another registry round
  // here would be a wait past the deadline the budget exists to enforce.
  if (outcome.timedOut) {
    for (const pkg of pending) {
      const last = pendingDetail.get(pkg);
      const detail = last?.detail ?? 'no registry answer before the deadline';
      settled.set(pkg, {
        state: 'timeout',
        detail,
        elapsedMs: outcome.elapsedMs,
        ...(last?.rung ? { rung: last.rung } : {}),
      });
      log(`  [FAIL] @cleocode/${pkg}@${ver}  ${detail}`);
    }
  }

  return packages.map((pkg) => {
    const s = settled.get(pkg);
    return {
      pkg,
      ok: s?.state === 'ok',
      ...(s && s.state !== 'ok' ? { reason: s.detail } : {}),
      elapsedMs: s?.elapsedMs ?? 0,
      ...(s?.rung ? { rung: s.rung } : {}),
      ...(typeof s?.fileCount === 'number' ? { fileCount: s.fileCount } : {}),
      ...(typeof s?.unpackedSize === 'number' ? { unpackedSize: s.unpackedSize } : {}),
      ...(s?.createdAt ? { createdAt: s.createdAt } : {}),
      // `mismatch` is a DEFECT (a wrong version never becomes right); `timeout`
      // is PENDING (it may still arrive). The old shape collapsed both into
      // `ok: false` and the caller could not tell them apart.
      ...(s?.state === 'mismatch' ? { defect: true } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Parse CLI arguments into a flat key/value map.
 * @param {string[]} argv
 * @returns {{ version: string; outputDir: string; distTag: string; beforePackage?: string }}
 */
export function parseArgs(argv) {
  const result = { version: '', outputDir: '/tmp/postdeploy-artifacts', distTag: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version' && argv[i + 1]) {
      result.version = argv[++i];
    } else if (arg === '--output-dir' && argv[i + 1]) {
      result.outputDir = argv[++i];
    } else if (arg === '--dist-tag' && argv[i + 1]) {
      result.distTag = argv[++i];
    } else if (arg === '--before-package') {
      const pkg = argv[++i];
      if (!pkg || pkg.startsWith('--')) throw new Error('--before-package needs a package name');
      result.beforePackage = pkg;
    }
  }
  return result;
}

/**
 * Run the full post-deploy payload.
 * @returns {Promise<number>} Process exit code.
 */
export async function main() {
  /** @type {ReturnType<typeof parseArgs>} */
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const { version, outputDir, distTag, beforePackage } = args;
  if (!version) {
    console.error('ERROR: --version <VERSION> is required');
    return 1;
  }
  // Required, and deliberately NOT re-derived from the version string. The
  // release job already owns that derivation; a second copy here is how this
  // job previously came to disagree with the one that did the publishing.
  if (!distTag) {
    console.error('ERROR: --dist-tag <canary|beta|dev> is required');
    console.error('Pass needs.release.outputs.dist_tag — do not re-derive it from the version.');
    return 2;
  }

  let timeoutMs;
  let intervalMs;
  let backoff;
  let maxIntervalMs;
  try {
    timeoutMs = readPollSetting(process.env, 'POSTDEPLOY_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
    intervalMs = readPollSetting(process.env, 'POSTDEPLOY_INTERVAL_MS', DEFAULT_INTERVAL_MS);
    // Below 1 the wait shrinks toward zero and the loop spins (T14630).
    backoff = readPollSetting(process.env, 'POSTDEPLOY_BACKOFF', 1, 1);
    maxIntervalMs = readPollSetting(
      process.env,
      'POSTDEPLOY_MAX_INTERVAL_MS',
      Number.POSITIVE_INFINITY,
    );
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  /** @type {string[]} */
  let packages;
  try {
    packages = await readPublishedPackages(REPO_ROOT, beforePackage);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`::error::execute-payload could not read the publish SSoT: ${msg}`);
    console.error('Refusing to verify against an unknown package set (gh#1377).');
    return 2;
  }

  // Fail closed. Without this an empty list makes the loop run zero times,
  // `failures` is empty, and the script exits 0 having verified nothing —
  // the absence-reads-as-success shape this whole fix is about.
  if (packages.length === 0) {
    console.error(
      '::error::execute-payload found no publish_pkg entries in .github/workflows/release.yml.',
    );
    console.error(
      'Refusing to report success for a verification that examined zero packages (gh#1377).',
    );
    return 2;
  }

  console.log(`\n=== execute-payload: post-deploy steps for v${version} ===\n`);
  console.log(`Step 1: Verify npm registry — ${packages.length} packages from release.yml (SSoT)`);
  console.log(
    `        budget ${Math.round(timeoutMs / 1000)}s, polling every ${Math.round(intervalMs / 1000)}s` +
      (backoff > 1
        ? ` (x${backoff} per poll${Number.isFinite(maxIntervalMs) ? `, capped at ${Math.round(maxIntervalMs / 1000)}s` : ''})`
        : '') +
      '; checking the tarball an install fetches, not just metadata.\n',
  );

  const verifyResults = await verifyAll(packages, version, {
    timeoutMs,
    intervalMs,
    backoff,
    maxIntervalMs,
    distTag,
    log: (m) => console.log(m),
  });

  const failures = verifyResults.filter((r) => !r.ok);
  const passed = verifyResults.filter((r) => r.ok);
  const slowest = passed.reduce((max, r) => Math.max(max, r.elapsedMs), 0);

  console.log(
    `\nRegistry verification: ${passed.length}/${packages.length} packages installable` +
      (passed.length > 0 ? ` (slowest converged at +${Math.round(slowest / 1000)}s)` : ''),
  );

  // The denominator is part of the claim: a run that examined fewer packages
  // than it was given has not verified the release.
  if (verifyResults.length !== packages.length) {
    console.error('::error::verification produced fewer results than packages — refusing to pass.');
    return 2;
  }

  console.log('\nStep 2: Writing deployment summary artifact...');

  // THE VERDICT. Three states, not two — `pending` and `defect` are different
  // facts that previously shared one exit code and one `ok: false`:
  //   installable — every package cleared all three rungs.
  //   defect      — at least one package is WRONG (served another version).
  //                 A wrong version never becomes right; do not wait for it.
  //   pending     — published and accepted, not yet resolvable. May still land.
  const defects = failures.filter((f) => f.defect === true);
  const pendingPackages = failures.filter((f) => f.defect !== true).map((f) => f.pkg);
  const verdict = defects.length > 0 ? 'defect' : failures.length > 0 ? 'pending' : 'installable';

  const summary = {
    version,
    distTag,
    verdict,
    pendingPackages,
    timestamp: new Date().toISOString(),
    registry: REGISTRY,
    verifiedBy: 'per-version metadata + resolved dist.tarball HEAD + dist-tag (gh#1377, gh#1474)',
    budgetMs: timeoutMs,
    packages: verifyResults.map(
      ({ pkg, ok, reason, elapsedMs, rung, fileCount, unpackedSize, createdAt }) => ({
        name: `@cleocode/${pkg}`,
        version,
        verified: ok,
        convergedAfterMs: elapsedMs,
        ...(rung ? { rung } : {}),
        ...(typeof fileCount === 'number' ? { fileCount } : {}),
        ...(typeof unpackedSize === 'number' ? { unpackedSize } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(reason ? { reason } : {}),
      }),
    ),
    stats: {
      total: packages.length,
      verified: passed.length,
      failed: failures.length,
      slowestConvergenceMs: slowest,
    },
  };

  await mkdir(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, `deploy-summary-${version}.json`);
  await writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`  Summary written to: ${summaryPath}`);

  console.log('\nStep 3: Post-deploy smoke...');
  const smokeVerdict = failures.length === 0 ? 'PASS' : 'FAIL';
  const smokePath = path.join(outputDir, `smoke-${version}.txt`);
  await writeFile(
    smokePath,
    [
      'execute-payload ran end-to-end',
      `version: ${version}`,
      `timestamp: ${summary.timestamp}`,
      `packages_installable: ${passed.length}/${packages.length}`,
      ...(failures.length > 0 ? [`not_installable: ${failures.map((f) => f.pkg).join(', ')}`] : []),
      '',
      // The old version wrote "PASS" here unconditionally, above the failure
      // check — so the artifact of a failing run still read PASS.
      `${smokeVerdict}: execute-payload complete`,
    ].join('\n'),
    'utf8',
  );
  console.log(`  Smoke file written to: ${smokePath}`);

  if (failures.length > 0) {
    const mismatched = failures.filter((f) => (f.reason ?? '').includes('registry served version'));
    const missing = failures.filter((f) => !(f.reason ?? '').includes('registry served version'));

    console.error(`\n::error::Post-deploy verification failed for v${version}`);
    if (mismatched.length > 0) {
      console.error(
        `  WRONG VERSION (not a propagation delay — do not retry): ${mismatched.map((f) => f.pkg).join(', ')}`,
      );
      for (const f of mismatched) console.error(`    @cleocode/${f.pkg}: ${f.reason}`);
    }
    if (missing.length > 0) {
      console.error(
        `  NOT INSTALLABLE after ${Math.round(timeoutMs / 1000)}s: ${missing.map((f) => f.pkg).join(', ')}`,
      );
      console.error(
        '    Their tarballs were still unfetchable at the deadline. Raise POSTDEPLOY_TIMEOUT_MS',
      );
      console.error('    or re-run the job once npm serves them (propagation can exceed 20 min).');
    }
    return 1;
  }

  console.log(`\n=== execute-payload: all steps passed for v${version} ===\n`);
  return 0;
}

// Only run when invoked directly, so the checks above can be imported by tests.
const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  process.exit(await main());
}
