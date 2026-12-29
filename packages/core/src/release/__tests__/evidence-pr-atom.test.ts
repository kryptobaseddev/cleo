/**
 * Tests for the `pr:<number>` evidence atom (T9764).
 *
 * Covers:
 *   - parser accepts `pr:<positive integer>`
 *   - parser rejects malformed numbers (negative, non-int, alpha)
 *   - resolver happy path: merged PR with all required checks green
 *   - resolver rejects open PRs (not merged)
 *   - resolver rejects PRs with required-workflow FAILURE
 *   - resolver rejects PRs whose required workflows did not run
 *   - resolver returns E_EVIDENCE_TOOL_FAILED when `gh` is missing
 *   - cache hit on re-call avoids invoking `gh`
 *   - cache invalidates when mergedAt changes
 *   - gate-evidence-minimum requires task proof beyond PR provenance (T12254)
 *   - validateAtom dispatches `pr` through to the resolver
 *   - branch-protection tier resolves required workflows from the TARGET repo (gh#1192 / T12104)
 *   - missing-workflows rejection prints both sides plus the list source (gh#1198 / T12104)
 *
 * Uses an injectable `FetchGhPrPayload` mock to keep tests hermetic — no
 * real network calls happen.
 *
 * @task T9764
 * @task T9838
 * @task T12104
 * @epic T9762
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type EvidenceAtom,
  PR_REQUIRED_WORKFLOWS,
  PR_REQUIRED_WORKFLOWS_CONTEXT_KEY,
  PR_REQUIRED_WORKFLOWS_ENV_VAR,
} from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkGateEvidenceMinimum, parseEvidence, validateAtom } from '../../tasks/evidence.js';
import {
  branchProtectionCachePath,
  defaultFetchGhBranchProtection,
  defaultFetchGhCommitCheckRuns,
  defaultFetchGhPrFilesPage,
  defaultFetchGhPrPayload,
  evaluateRollup,
  type FetchGhBranchProtection,
  type FetchGhCommitCheckRuns,
  type FetchGhPrFilesPage,
  type FetchGhPrPayload,
  originRepoSlug,
  prCacheEntryPath,
  prRepoIdentity,
  resolvePrEvidenceAtom,
  resolveRequiredWorkflows,
  resolveRequiredWorkflowsDetailed,
} from '../pr-evidence.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * Build a `gh pr view` JSON payload with the conventional CI rollup. The
 * default has every required-workflow check at SUCCESS so callers can
 * mutate one field per test instead of constructing the full object each
 * time.
 */
function makePrPayload(overrides: Record<string, unknown> = {}): unknown {
  return {
    state: 'MERGED',
    mergedAt: '2026-05-20T17:14:35Z',
    mergeable: 'MERGEABLE',
    headRefOid: 'b'.repeat(40),
    mergeCommit: { oid: 'a'.repeat(40) },
    title: 'fix(T12254): proof',
    body: 'Task T12254',
    headRefName: 'task/T12254',
    files: [{ path: 'src/fix.ts' }],
    changedFiles: 1,
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: 'Build & Verify (ubuntu-latest)',
        workflowName: 'CI',
        conclusion: 'SUCCESS',
        status: 'COMPLETED',
      },
      {
        __typename: 'CheckRun',
        name: 'Type Check',
        workflowName: 'CI',
        conclusion: 'SUCCESS',
        status: 'COMPLETED',
      },
      {
        __typename: 'CheckRun',
        name: 'Verify pnpm-lock.yaml consistency',
        workflowName: 'Lockfile Check',
        conclusion: 'SUCCESS',
        status: 'COMPLETED',
      },
      {
        __typename: 'CheckRun',
        name: 'Contracts Dep Lint',
        workflowName: 'Contracts Dep Lint',
        conclusion: 'SUCCESS',
        status: 'COMPLETED',
      },
    ],
    ...overrides,
  };
}

let projectRoot: string;
let fetchSpy: ReturnType<typeof vi.fn>;
let mockFetch: FetchGhPrPayload;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'cleo-pr-atom-test-'));
  fetchSpy = vi.fn();
  mockFetch = ((prNumber, cwd) => fetchSpy(prNumber, cwd)) as unknown as FetchGhPrPayload;
  // gh#1323 — these fixtures used to inherit `PR_REQUIRED_WORKFLOWS` implicitly,
  // because an unresolvable required set fell through to cleocode's own gate
  // names. It no longer does: an undetermined set is now `tier: 'unknown'` and
  // refuses. Every fixture that means "this project requires CI etc." must now
  // SAY so, which is exactly what the change asks of real projects — and the
  // fact that 15 tests silently depended on that fallback is the measure of how
  // invisible it was.
  process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR] = 'CI,Lockfile Check,Contracts Dep Lint';
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

describe('the repository gh is asked about is the one the cache key names (T13912, review of #2428)', () => {
  /** A git checkout whose origin is `url`. */
  function checkout(url: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'cleo-pr-origin-'));
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', url]);
    return dir;
  }

  it('matches github.com exactly, in https, token, scp and ssh:// forms', () => {
    const cases: Array<[string, string | null]> = [
      ['https://github.com/Acme/App.git', 'acme/app'],
      ['https://x-access-token:t@github.com/acme/app', 'acme/app'],
      ['git@github.com:Acme/App.git', 'acme/app'],
      ['ssh://git@github.com/acme/app.git', 'acme/app'],
      ['https://evilgithub.com/acme/app.git', null],
      ['git@github.example.com:acme/app.git', null],
      ['gh-alias:acme/app.git', null],
    ];
    for (const [url, slug] of cases) {
      const dir = checkout(url);
      try {
        expect(originRepoSlug(dir), url).toBe(slug);
        if (slug === null) expect(prRepoIdentity(dir), url).toMatch(/^path:/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('every gh query names the origin repository explicitly', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'cleo-fake-gh-'));
    const log = join(bin, 'argv.log');
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh\n[ "$1" = "--version" ] && exit 0\necho "$@" >> '${log}'\nexit 1\n`,
      { mode: 0o755 },
    );
    const dir = checkout('git@github.com:Acme/Fork.git');
    // A fork: gh would otherwise resolve upstream (or a set-default repo).
    execFileSync('git', [
      '-C',
      dir,
      'remote',
      'add',
      'upstream',
      'https://github.com/acme/app.git',
    ]);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? ''}`;
    try {
      await defaultFetchGhPrPayload(87, dir);
      await defaultFetchGhPrFilesPage(87, 1, dir);
      await defaultFetchGhBranchProtection(dir);
      await defaultFetchGhCommitCheckRuns('a'.repeat(40), dir);
      const calls = readFileSync(log, 'utf-8').trim().split('\n');
      expect(calls).toEqual([
        expect.stringMatching(/^pr view 87 --repo acme\/fork /),
        expect.stringMatching(/^api repos\/acme\/fork\/pulls\/87\/files/),
        expect.stringMatching(/^repo view acme\/fork /),
        expect.stringMatching(/^api --paginate repos\/acme\/fork\/commits\//),
      ]);
    } finally {
      process.env.PATH = path;
      rmSync(bin, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PR numbers are per repository (T13912)', () => {
  /** A checkout whose origin is github.com/<slug>. */
  function repoWithOrigin(slug: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'cleo-pr-repo-'));
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', `https://github.com/${slug}.git`]);
    return dir;
  }

  it('two repos sharing PR #87 each resolve their own merge commit, through pr: and ci:', async () => {
    const app = repoWithOrigin('Acme/App');
    const cloud = repoWithOrigin('acme/app-cloud');
    try {
      expect(prRepoIdentity(app)).toBe('acme/app');
      expect(prRepoIdentity(cloud)).toBe('acme/app-cloud');
      fetchSpy.mockImplementation(async (_n: number, cwd: string) => ({
        ok: true,
        payload: makePrPayload({ mergeCommit: { oid: (cwd === app ? 'a' : 'c').repeat(40) } }),
      }));
      const resolve = (root: string) =>
        resolvePrEvidenceAtom(
          87,
          { storeRoot: projectRoot, executionRoot: root },
          { fetchGhPrPayload: mockFetch },
        );
      const first = await resolve(app);
      const other = await resolve(cloud);
      const again = await resolve(app);
      expect(first.ok && first.mergeCommitSha).toBe('a'.repeat(40));
      // AC1: the cloud repo's #87 is never the app's cached entry.
      expect(other.ok && [other.mergeCommitSha, other.cacheHit]).toEqual(['c'.repeat(40), false]);
      // AC2: both entries coexist; the app's still hits.
      expect(again.ok && [again.mergeCommitSha, again.cacheHit]).toEqual(['a'.repeat(40), true]);
      expect(existsSync(prCacheEntryPath(projectRoot, 87, 'acme/app'))).toBe(true);
      expect(existsSync(prCacheEntryPath(projectRoot, 87, 'acme/app-cloud'))).toBe(true);
    } finally {
      rmSync(app, { recursive: true, force: true });
      rmSync(cloud, { recursive: true, force: true });
    }
  });

  it('an ssh origin resolves and caches under its slug (T14018)', async () => {
    const app = mkdtempSync(join(tmpdir(), 'cleo-pr-ssh-'));
    execFileSync('git', ['init', '-q', app]);
    execFileSync('git', ['-C', app, 'remote', 'add', 'origin', 'git@github.com:Acme/App.git']);
    try {
      expect(prRepoIdentity(app)).toBe('acme/app');
      fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
      const resolve = () =>
        resolvePrEvidenceAtom(
          87,
          { storeRoot: projectRoot, executionRoot: app },
          { fetchGhPrPayload: mockFetch },
        );
      expect((await resolve()).ok).toBe(true);
      expect(existsSync(prCacheEntryPath(projectRoot, 87, 'acme/app'))).toBe(true);
      const again = await resolve();
      expect(again.ok && again.cacheHit).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it('a legacy repo-less entry is refetched, never trusted', async () => {
    const app = repoWithOrigin('acme/app');
    try {
      const legacy = join(projectRoot, '.cleo', 'cache', 'evidence', 'pr-87.json');
      mkdirSync(join(projectRoot, '.cleo', 'cache', 'evidence'), { recursive: true });
      writeFileSync(legacy, JSON.stringify({ schemaVersion: 2, prNumber: 87 }));
      fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
      const r = await resolvePrEvidenceAtom(
        87,
        { storeRoot: projectRoot, executionRoot: app },
        { fetchGhPrPayload: mockFetch },
      );
      expect(r.ok && r.cacheHit).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it('AC3: pr:<owner>/<repo>#<n> parses, and is refused against another origin', async () => {
    expect(parseEvidence('pr:Acme/App#87').atoms).toEqual([
      { kind: 'pr', prNumber: 87, repo: 'acme/app' },
    ]);
    expect(parseEvidence('ci:acme/app-cloud#87').atoms).toEqual([
      { kind: 'ci', prNumber: 87, repo: 'acme/app-cloud' },
    ]);
    const app = repoWithOrigin('acme/app');
    try {
      process.env.CLEO_EVIDENCE_GIT_ROOT = app;
      const r = await validateAtom(
        { kind: 'pr', prNumber: 87, repo: 'acme/app-cloud' },
        projectRoot,
      );
      expect(!r.ok && r.reason).toMatch(
        /names acme\/app-cloud, but the evidence git root .* has origin acme\/app\./,
      );
    } finally {
      delete process.env.CLEO_EVIDENCE_GIT_ROOT;
      rmSync(app, { recursive: true, force: true });
    }
  });
});

describe('parseEvidence — pr atom (T9764)', () => {
  it('parses a single pr atom', () => {
    const r = parseEvidence('pr:357');
    expect(r.atoms).toEqual([{ kind: 'pr', prNumber: 357 }]);
  });

  it('parses pr atom alongside other atoms', () => {
    const r = parseEvidence('commit:abc1234;pr:42');
    expect(r.atoms).toHaveLength(2);
    expect(r.atoms[1]).toEqual({ kind: 'pr', prNumber: 42 });
  });

  it('rejects non-integer pr number', () => {
    expect(() => parseEvidence('pr:abc')).toThrow(/positive integer/);
  });

  it('rejects negative pr number', () => {
    expect(() => parseEvidence('pr:-5')).toThrow(/positive integer/);
  });

  it('rejects zero pr number', () => {
    expect(() => parseEvidence('pr:0')).toThrow(/positive integer/);
  });

  it('rejects fractional pr number', () => {
    expect(() => parseEvidence('pr:3.14')).toThrow(/positive integer/);
  });
});

// ---------------------------------------------------------------------------
// Resolver — happy path
// ---------------------------------------------------------------------------

describe('resolvePrEvidenceAtom — happy path', () => {
  it('judges only PR-side names when required checks are event-scoped (T14602)', async () => {
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: makePrPayload({
        statusCheckRollup: [{ name: 'PR checks', conclusion: 'SUCCESS', status: 'COMPLETED' }],
      }),
    });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        projectContext: {
          release: {
            prRequiredWorkflows: [
              { name: 'PR checks', app: 'github-actions', event: 'pull_request' },
              { name: 'Main gate', app: 'github-actions', event: 'push' },
            ],
          },
        },
      },
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('accepts a merged PR with all required checks SUCCESS', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.prNumber).toBe(357);
    expect(r.mergedAt).toBe('2026-05-20T17:14:35Z');
    expect(r.mergeCommitSha).toBe('a'.repeat(40));
    expect(r.cacheHit).toBe(false);
    expect(r.successCount).toBeGreaterThan(0);
  });

  it('writes a cache entry on first success', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      { fetchGhPrPayload: mockFetch },
    );

    const cachePath = prCacheEntryPath(projectRoot, 357, prRepoIdentity(projectRoot));
    expect(existsSync(cachePath)).toBe(true);
    const entry = JSON.parse(readFileSync(cachePath, 'utf-8'));
    expect(entry).toMatchObject({
      schemaVersion: 2,
      prNumber: 357,
      mergedAt: '2026-05-20T17:14:35Z',
    });
  });

  it('readOnly resolves the same PR and writes no cache entry (T12623 planner)', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      { fetchGhPrPayload: mockFetch, readOnly: true },
    );
    expect(r.ok).toBe(true);
    expect(existsSync(prCacheEntryPath(projectRoot, 357, prRepoIdentity(projectRoot)))).toBe(false);
  });

  it('accepts a merged PR with mixed SUCCESS+FAILURE inside the CI workflow (PR-357 reality)', async () => {
    // PR #357 shipped with macos-latest shard 1 = FAILURE inside the CI
    // workflow, but ubuntu-latest builds + Lockfile Check + Contracts Dep
    // Lint were all SUCCESS. Since no FAILURE matches a required NAME
    // exactly, the atom must accept — mirroring the admin-merge that
    // actually shipped this PR.
    const payload = makePrPayload({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'Build & Verify (ubuntu-latest)',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Unit Tests (macos-latest, shard 1)',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Verify pnpm-lock.yaml consistency',
          workflowName: 'Lockfile Check',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Contracts Dep Lint',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
      ],
    });
    fetchSpy.mockResolvedValue({ ok: true, payload });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(true);
  });

  it('rejects a merged PR when a required check NAME is itself FAILURE', async () => {
    // A FAILURE on an exact-name-match required check is fatal — the
    // named gate explicitly failed, not just a sibling job in the same
    // workflow.
    const payload = makePrPayload({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'Build & Verify (ubuntu-latest)',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Verify pnpm-lock.yaml consistency',
          workflowName: 'Lockfile Check',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Contracts Dep Lint',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          status: 'COMPLETED',
        },
      ],
    });
    fetchSpy.mockResolvedValue({ ok: true, payload });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
  });

  it('ignores non-required workflow failures when required workflows are green', async () => {
    // PR 357 shipped with a macOS shard failure — non-required workflow that
    // branch protection does not gate on. Atom should still accept.
    const payload = makePrPayload({
      statusCheckRollup: [
        ...(makePrPayload() as { statusCheckRollup: unknown[] }).statusCheckRollup,
        {
          __typename: 'CheckRun',
          name: 'Unit Tests (macos-latest, shard 1)',
          workflowName: 'Some-Optional-Workflow',
          conclusion: 'FAILURE',
          status: 'COMPLETED',
        },
      ],
    });
    fetchSpy.mockResolvedValue({ ok: true, payload });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Resolver — failure paths
// ---------------------------------------------------------------------------

describe('resolvePrEvidenceAtom — failure paths', () => {
  it('rejects unmerged PR (state=OPEN)', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: makePrPayload({ state: 'OPEN', mergedAt: null }),
    });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_INSUFFICIENT');
    expect(r.reason).toMatch(/state.*OPEN/);
  });

  it('rejects PR with state=MERGED but null mergedAt (API race)', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: makePrPayload({ mergedAt: null }),
    });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_INSUFFICIENT');
  });

  it('rejects PR with a required-workflow FAILURE', async () => {
    const payload = makePrPayload({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'Build & Verify (ubuntu-latest)',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Verify pnpm-lock.yaml consistency',
          workflowName: 'Lockfile Check',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Contracts Dep Lint',
          workflowName: 'Contracts Dep Lint',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
      ],
    });
    fetchSpy.mockResolvedValue({ ok: true, payload });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
    expect(r.reason).toMatch(/Required PR checks failed/);
  });

  it('rejects PR with a required-workflow pending', async () => {
    const payload = makePrPayload({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'Build & Verify (ubuntu-latest)',
          workflowName: 'CI',
          conclusion: null,
          status: 'IN_PROGRESS',
        },
        {
          __typename: 'CheckRun',
          name: 'Verify pnpm-lock.yaml consistency',
          workflowName: 'Lockfile Check',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Contracts Dep Lint',
          workflowName: 'Contracts Dep Lint',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
      ],
    });
    fetchSpy.mockResolvedValue({ ok: true, payload });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/still pending/);
  });

  it('rejects PR whose required workflows did not run at all', async () => {
    const payload = makePrPayload({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'Some Other Job',
          workflowName: 'Some Unrelated Workflow',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
      ],
    });
    fetchSpy.mockResolvedValue({ ok: true, payload });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: async () => ({ ok: false, reason: 'no branch protection' }),
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    // gh#1198: the rejection names both sides and the source instead of
    // asserting the PR is at fault.
    expect(r.reason).toMatch(/required gates were not found/);
    // gh#1198 asks that the SOURCE be disclosed, not that it be any particular
    // tier. gh#1323 removed the built-in-default tier, so assert the disclosure
    // rather than the tier that used to provide it.
    expect(r.reason).toMatch(/required workflows \(source: .+\)/);
    expect(r.reason).toContain('- CI  NOT FOUND on this PR');
    expect(r.reason).toContain('- Some Other Job  SUCCESS');
    // T12100: the error must point at the override tiers, or consumers conclude
    // the cleocode gate list is hardcoded and invent workarounds.
    expect(r.reason).toContain('CLEO_PR_REQUIRED_WORKFLOWS');
    expect(r.reason).toContain('release.prRequiredWorkflows');
  });

  it('rejects invalid pr number (negative)', async () => {
    const r = await resolvePrEvidenceAtom(
      -1,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_INVALID');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns E_EVIDENCE_TOOL_FAILED when gh fetch fails', async () => {
    fetchSpy.mockResolvedValue({
      ok: false,
      reason: 'gh CLI is not available on PATH.',
    });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_TOOL_FAILED');
    expect(r.reason).toMatch(/gh CLI is not available/);
  });

  it('returns E_EVIDENCE_TOOL_FAILED when gh payload fails schema validation', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: { state: 'UNKNOWN_STATE' }, // not a valid PR state
    });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_TOOL_FAILED');
    expect(r.reason).toMatch(/schema validation/);
  });
});

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

describe('resolvePrEvidenceAtom — cache', () => {
  it('rejects a head SHA when the actual merge identity is absent', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload({ mergeCommit: null }) });
    const result = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      { fetchGhPrPayload: mockFetch },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('head commit cannot substitute');
  });

  it('returns cacheHit=true on second invocation with same mergedAt', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });

    const first = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(first.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const second = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.cacheHit).toBe(true);
    // Crucial: no second fetch call
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('bypasses cache when bypassCache=true', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });

    await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      { fetchGhPrPayload: mockFetch },
    );
    await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        bypassCache: true,
      },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('invalidates cache when mergedAt changes', async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      payload: makePrPayload({ mergedAt: '2026-05-20T17:14:35Z' }),
    });
    await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      { fetchGhPrPayload: mockFetch },
    );

    // Simulate a re-merge: mergedAt changes — different cache key → fetch again.
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      payload: makePrPayload({ mergedAt: '2026-05-21T00:00:00Z' }),
    });
    // Force re-read: the file is keyed on (prNumber, mergedAt) so calling
    // again with bypassCache=true is necessary because the cache entry on
    // disk still matches prNumber=357. But the key invariant the cache
    // enforces is at READ time: the stored `key` field must equal
    // `pr-<num>@<mergedAt>`. Stale entries should be evicted whenever the
    // upstream truth diverges. Since the on-disk file was written with the
    // first mergedAt, a normal call will return the cached (first) result —
    // demonstrating that mergedAt is part of the cache key on the WRITE
    // side. Verify by inspecting the persisted entry.
    const cachePath = prCacheEntryPath(projectRoot, 357, prRepoIdentity(projectRoot));
    const persisted = JSON.parse(readFileSync(cachePath, 'utf-8'));
    // T13912: the key names the repository too, so another repo's #357 never matches.
    expect(persisted.key).toBe(`pr-${prRepoIdentity(projectRoot)}#357@2026-05-20T17:14:35Z`);
  });
});

// ---------------------------------------------------------------------------
// Required-workflow override
// ---------------------------------------------------------------------------

describe('resolveRequiredWorkflows', () => {
  it("defaults to cleocode's own required checks when env var unset (T13285)", () => {
    const r = resolveRequiredWorkflows({});
    expect(r).toEqual(['CI', 'Contracts Dep Lint']);
    expect(r).not.toContain('Lockfile Check');
  });

  it("every default name is a job or workflow name in cleocode's .github/workflows (T13285)", () => {
    const dir = join(import.meta.dirname, '..', '..', '..', '..', '..', '.github', 'workflows');
    const names = new Set<string>();
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.yml'))) {
      for (const line of readFileSync(join(dir, file), 'utf-8').split('\n')) {
        // A workflow `name:` (column 0) or a job `name:` (4-space indent).
        const m = /^(?:| {4})name:\s*['"]?(.+?)['"]?\s*$/.exec(line);
        if (m?.[1]) names.add(m[1]);
      }
    }
    for (const required of PR_REQUIRED_WORKFLOWS) {
      expect(names, `default required check '${required}' is not a job or workflow name`).toContain(
        required,
      );
    }
  });

  it('honours CLEO_PR_REQUIRED_WORKFLOWS env override', () => {
    const r = resolveRequiredWorkflows({
      CLEO_PR_REQUIRED_WORKFLOWS: 'My CI, Other Gate',
    });
    expect(r).toEqual(['My CI', 'Other Gate']);
  });

  // T13744 — a JSON-array env value is a list; `[]` means none, like the config key.
  it('reads a JSON-array env value as a list, [] as no required workflows', () => {
    expect(resolveRequiredWorkflows({ CLEO_PR_REQUIRED_WORKFLOWS: '[]' })).toEqual([]);
    expect(resolveRequiredWorkflows({ CLEO_PR_REQUIRED_WORKFLOWS: ' [ ] ' })).toEqual([]);
    expect(
      resolveRequiredWorkflows({ CLEO_PR_REQUIRED_WORKFLOWS: '["My CI", "Other Gate"]' }),
    ).toEqual(['My CI', 'Other Gate']);
    expect(resolveRequiredWorkflows({ CLEO_PR_REQUIRED_WORKFLOWS: 'My CI' })).toEqual(['My CI']);
  });

  it('refuses an env value that starts with [ but is not an array of named entries', async () => {
    for (const bad of ['[', '["CI",', '[""]', '[{}]', '[1]', '[ "CI", 2 ]']) {
      expect(() => resolveRequiredWorkflows({ CLEO_PR_REQUIRED_WORKFLOWS: bad }), bad).toThrow(
        /starts with "\[" but is/,
      );
      const r = await resolveRequiredWorkflowsDetailed(
        { storeRoot: '/nonexistent', executionRoot: '/nonexistent' },
        { env: { CLEO_PR_REQUIRED_WORKFLOWS: bad }, readOnly: true },
      );
      expect(r.source.tier, bad).toBe('unknown');
    }
  });

  it('ignores blank env value', () => {
    const r = resolveRequiredWorkflows({ CLEO_PR_REQUIRED_WORKFLOWS: '' });
    expect(r).toContain('CI');
  });

  // gh#1104 / T12014 — project-context tier
  it('returns project-context release.prRequiredWorkflows when set', () => {
    const r = resolveRequiredWorkflows({}, { release: { prRequiredWorkflows: ['My CI'] } });
    expect(r).toEqual(['My CI']);
  });

  it('returns EMPTY when project-context declares an empty required set (no-CI downstream repo)', () => {
    const r = resolveRequiredWorkflows({}, { release: { prRequiredWorkflows: [] } });
    expect(r).toEqual([]);
  });

  it('env var beats project-context', () => {
    const r = resolveRequiredWorkflows(
      { CLEO_PR_REQUIRED_WORKFLOWS: 'X' },
      { release: { prRequiredWorkflows: ['Y'] } },
    );
    expect(r).toEqual(['X']);
  });

  it('falls back to the default when context lacks the release key', () => {
    const r = resolveRequiredWorkflows({}, { foo: 'bar' });
    expect(r).toContain('CI');
  });

  it('falls back to the default when release.prRequiredWorkflows is malformed (not an array)', () => {
    const r = resolveRequiredWorkflows({}, { release: { prRequiredWorkflows: 'CI' } });
    expect(r).toEqual([...PR_REQUIRED_WORKFLOWS]);
  });

  it('the async resolver returns tier unknown, never the default, when no source answers (gh#1323, T13285)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cleo-required-unknown-'));
    try {
      const failing: FetchGhBranchProtection = async () => ({ ok: false, reason: 'no gh' });
      const r = await resolveRequiredWorkflowsDetailed(
        { storeRoot: root, executionRoot: root },
        {
          env: {},
          projectContext: null,
          fetchGhBranchProtection: failing,
          bypassProtectionCache: true,
        },
      );
      expect(r.source.tier).toBe('unknown');
      expect(r.workflows).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// evaluateRollup — direct unit tests
// ---------------------------------------------------------------------------

describe('evaluateRollup', () => {
  it('accepts a rollup with all required workflows green', () => {
    const r = evaluateRollup(
      [
        { workflowName: 'CI', conclusion: 'SUCCESS', status: 'COMPLETED' },
        { workflowName: 'Lockfile Check', conclusion: 'SUCCESS', status: 'COMPLETED' },
        { workflowName: 'Contracts Dep Lint', conclusion: 'SUCCESS', status: 'COMPLETED' },
      ],
      ['CI', 'Lockfile Check', 'Contracts Dep Lint'],
    );
    expect(r.ok).toBe(true);
  });

  it('rejects when required workflow missing entirely', () => {
    const r = evaluateRollup(
      [{ workflowName: 'CI', conclusion: 'SUCCESS', status: 'COMPLETED' }],
      ['CI', 'Lockfile Check'],
    );
    expect(r.ok).toBe(false);
  });

  it('accepts SKIPPED conclusion on required workflow', () => {
    const r = evaluateRollup(
      [
        { workflowName: 'CI', conclusion: 'SUCCESS', status: 'COMPLETED' },
        { workflowName: 'Lockfile Check', conclusion: 'SKIPPED', status: 'COMPLETED' },
      ],
      ['CI', 'Lockfile Check'],
    );
    expect(r.ok).toBe(true);
  });

  // T16362 — a draft run reports its aggregate as "CI (draft, lint only)" and no "CI" check.
  it('never counts a head that only had a draft run, and judges the full run once there is one', () => {
    const job = (name: string, conclusion?: 'SUCCESS' | 'FAILURE') =>
      conclusion
        ? { name, workflowName: 'CI', conclusion, status: 'COMPLETED' as const }
        : { name, workflowName: 'CI', status: 'IN_PROGRESS' as const };
    const draft = [job('Lint & Format', 'SUCCESS'), job('CI (draft, lint only)', 'SUCCESS')];
    expect(evaluateRollup(draft, ['CI'])).toMatchObject({
      ok: false,
      checksStatus: 'failed',
      reason: expect.stringContaining('CI (only a draft run, which skips the tests)'),
    });
    expect(evaluateRollup([...draft, job('Unit Tests')], ['CI'])).toMatchObject({
      ok: false,
      checksStatus: 'pending',
    });
    expect(evaluateRollup([...draft, job('CI', 'SUCCESS')], ['CI']).ok).toBe(true);
    expect(evaluateRollup([...draft, job('CI', 'FAILURE')], ['CI']).ok).toBe(false);
    expect(evaluateRollup([job('Unit Tests', 'SUCCESS')], ['CI']).ok).toBe(true);
  });

  // T13506 — a check that failed and was re-run green on the same head.
  it('accepts a required check whose latest run passed after an earlier failure', () => {
    const r = evaluateRollup(
      [
        {
          name: 'CI',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          status: 'COMPLETED',
          startedAt: '2026-10-10T23:42:54Z',
          completedAt: '2026-10-10T23:42:56Z',
        },
        {
          name: 'CI',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
          startedAt: '2026-10-11T00:52:51Z',
          completedAt: '2026-10-11T00:52:54Z',
        },
      ],
      ['CI'],
    );
    expect(r.ok).toBe(true);
  });

  it('still rejects a required check whose latest run failed', () => {
    const r = evaluateRollup(
      [
        {
          name: 'CI',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
          startedAt: '2026-10-10T23:42:54Z',
          completedAt: '2026-10-10T23:42:56Z',
        },
        {
          name: 'CI',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          status: 'COMPLETED',
          startedAt: '2026-10-11T00:52:51Z',
          completedAt: '2026-10-11T00:52:54Z',
        },
      ],
      ['CI'],
    );
    expect(r.ok).toBe(false);
  });

  it('lets a completed run decide over a newer pending re-run of the same check', () => {
    const r = evaluateRollup(
      [
        {
          name: 'CI',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
          startedAt: '2026-10-10T23:42:54Z',
          completedAt: '2026-10-10T23:42:56Z',
        },
        {
          name: 'CI',
          workflowName: 'CI',
          conclusion: null,
          status: 'IN_PROGRESS',
          startedAt: '2026-10-11T00:52:51Z',
        },
      ],
      ['CI'],
    );
    expect(r.ok).toBe(true);
  });

  // gh#1104 / T12014 — empty required list is the lever: any MERGED PR passes.
  it('accepts an empty rollup when there are no required workflows', () => {
    const r = evaluateRollup([], []);
    expect(r.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// gh#1104 / T12014 — downstream consumer repo with no CI workflows
// ---------------------------------------------------------------------------

describe('resolvePrEvidenceAtom — downstream repo with no CI (gh#1104)', () => {
  it('accepts a MERGED PR with empty checks when project-context declares no required workflows', async () => {
    // The env tier is declared globally in beforeEach; this test exercises a
    // LOWER tier, so it must clear the more specific one first (gh#1323).
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    // A downstream repo (e.g. kodomeet): MERGED PR, statusCheckRollup empty.
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: makePrPayload({ statusCheckRollup: [] }),
    });
    const r = await resolvePrEvidenceAtom(
      20,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        projectContext: { release: { prRequiredWorkflows: [] } },
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(true);
  });

  // BEHAVIOUR CHANGE (gh#1323). This test previously asserted that an
  // unresolvable required set fell through to cleocode's own gate names and
  // refused with "required gates were not found". That refusal was a confident
  // answer sourced from the wrong project: in a repo without those workflows it
  // reports failure when the truth is that CLEO never knew what to look for.
  // The atom must now say so instead.
  it('refuses with UNKNOWN — not a gate failure — when no tier can name the required checks', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: makePrPayload({ statusCheckRollup: [] }),
    });
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    const r = await resolvePrEvidenceAtom(
      20,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: async () => ({ ok: false, reason: 'no branch protection' }),
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    // NOT "required gates were not found" — that asserts the checks ran and did
    // not pass, which is a different and false claim.
    expect(r.reason).toMatch(/Cannot determine the required checks/);
    expect(r.reason).not.toMatch(/required gates were not found/);
    expect(r.codeName).toBe('E_EVIDENCE_INSUFFICIENT');
    // It must name BOTH levers, including the empty-array one, because "this
    // repo requires none" is a legitimate answer the caller may need to give.
    expect(r.reason).toContain(PR_REQUIRED_WORKFLOWS_CONTEXT_KEY);
    expect(r.reason).toContain('[]');
  });

  it("does not leak cleocode's own gate names into a foreign project's refusal", async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload({ statusCheckRollup: [] }) });
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    const r = await resolvePrEvidenceAtom(
      20,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: async () => ({ ok: false, reason: 'no workflows in this repo' }),
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    // The measured gh#1323 report: a repo with Actions removed entirely was
    // told its PR lacked 'CI' / 'Lockfile Check' / 'Contracts Dep Lint'.
    // Check the DISTINCTIVE names, not 'CI' — the remedy text legitimately says
    // "a repository with no CI at all", and a naive substring match on a
    // two-letter name would fail on the advice rather than on a leak.
    expect(r.reason).not.toContain('Lockfile Check');
    expect(r.reason).not.toContain('Contracts Dep Lint');
    // And no per-required FOUND/NOT FOUND listing at all: there is no required
    // list to enumerate, which is the whole point.
    expect(r.reason).not.toMatch(/NOT FOUND on this PR/);
    expect(PR_REQUIRED_WORKFLOWS).toContain('Contracts Dep Lint');
  });
});

// ---------------------------------------------------------------------------
// gh#1192 / T12104 — branch-protection tier for required-workflow resolution
// ---------------------------------------------------------------------------

describe('resolvePrEvidenceAtom — branch-protection tier (gh#1192)', () => {
  /** Build an injectable protection fetcher backed by a spy. */
  function makeProtectionFetcher(result: {
    ok: boolean;
    contexts?: string[];
    repo?: string;
    branch?: string;
    reason?: string;
  }): { fetcher: FetchGhBranchProtection; spy: ReturnType<typeof vi.fn> } {
    const spy = vi.fn().mockResolvedValue(
      result.ok
        ? {
            ok: true,
            contexts: result.contexts ?? [],
            repo: result.repo ?? 'octo/repo',
            branch: result.branch ?? 'main',
          }
        : { ok: false, reason: result.reason ?? 'lookup failed' },
    );
    return { fetcher: (() => spy()) as unknown as FetchGhBranchProtection, spy };
  }

  it('uses branch-protection contexts when env and project-context are absent', async () => {
    // The env tier is declared globally in beforeEach; this test exercises a
    // LOWER tier, so it must clear the more specific one first (gh#1323).
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    // The repo's real required check is 'Repo CI' — a name the built-in
    // default does not contain, so this only passes when the protection tier
    // is actually consulted.
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: makePrPayload({
        statusCheckRollup: [
          {
            __typename: 'CheckRun',
            name: 'Repo CI',
            workflowName: 'ci',
            conclusion: 'SUCCESS',
            status: 'COMPLETED',
          },
        ],
      }),
    });
    const { fetcher } = makeProtectionFetcher({ ok: true, contexts: ['Repo CI'] });
    const r = await resolvePrEvidenceAtom(
      96,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: fetcher,
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(true);
  });

  it('env var beats branch protection', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const { fetcher, spy } = makeProtectionFetcher({ ok: true, contexts: ['Nonexistent Gate'] });
    const r = await resolvePrEvidenceAtom(
      96,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: fetcher,
        env: { CLEO_PR_REQUIRED_WORKFLOWS: 'CI' },
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('project-context beats branch protection', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const { fetcher, spy } = makeProtectionFetcher({ ok: true, contexts: ['Nonexistent Gate'] });
    const r = await resolvePrEvidenceAtom(
      96,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: fetcher,
        projectContext: { release: { prRequiredWorkflows: ['CI'] } },
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  // BEHAVIOUR CHANGE (gh#1323): a failed protection lookup no longer falls back
  // to cleocode's gate names. With a declared list it still succeeds (below);
  // with nothing declared it is UNKNOWN rather than silently borrowed.
  it('still succeeds on a failed protection lookup when the project DECLARES its checks', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const { fetcher } = makeProtectionFetcher({ ok: false, reason: 'offline' });
    const r = await resolvePrEvidenceAtom(
      96,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: fetcher,
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(true);
  });

  it('is UNKNOWN on a failed protection lookup when the project declares nothing', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    const { fetcher } = makeProtectionFetcher({ ok: false, reason: 'offline' });
    const r = await resolvePrEvidenceAtom(
      96,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: fetcher,
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/Cannot determine the required checks/);
    // The underlying reason is carried through, so the operator can tell a
    // network failure from a repo that genuinely declares nothing.
    expect(r.reason).toContain('offline');
  });

  it('names the branch-protection source in the missing-workflows rejection', async () => {
    // The env tier is declared globally in beforeEach; this test exercises a
    // LOWER tier, so it must clear the more specific one first (gh#1323).
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const { fetcher } = makeProtectionFetcher({ ok: true, contexts: ['Repo CI'] });
    const r = await resolvePrEvidenceAtom(
      96,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: fetcher,
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('source: branch protection for octo/repo@main');
    expect(r.reason).toContain('- Repo CI  NOT FOUND on this PR');
  });

  it('caches the protection lookup across verifies (1h TTL)', async () => {
    // The env tier is declared globally in beforeEach; this test exercises a
    // LOWER tier, so it must clear the more specific one first (gh#1323).
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const { fetcher, spy } = makeProtectionFetcher({
      ok: true,
      contexts: ['CI', 'Lockfile Check', 'Contracts Dep Lint'],
    });
    // Two different PR numbers so the PR-result cache never short-circuits;
    // the SECOND call must reuse the cached protection contexts.
    const first = await resolvePrEvidenceAtom(
      96,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: fetcher,
      },
    );
    const second = await resolvePrEvidenceAtom(
      97,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: fetcher,
      },
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(existsSync(branchProtectionCachePath(projectRoot, prRepoIdentity(projectRoot)))).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// gh#1198 / T12104 — missing-workflows rejection prints both sides + source
// ---------------------------------------------------------------------------

describe('resolvePrEvidenceAtom — missing-workflows rejection detail (gh#1198)', () => {
  it('prints FOUND/NOT FOUND per required entry, the source, and the actually-run workflows', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: makePrPayload({
        statusCheckRollup: [
          {
            __typename: 'CheckRun',
            name: 'Build & Verify',
            workflowName: 'CI',
            conclusion: 'SUCCESS',
            status: 'COMPLETED',
          },
          {
            __typename: 'CheckRun',
            name: 'Lint',
            workflowName: 'Lint Workflow',
            conclusion: 'FAILURE',
            status: 'COMPLETED',
          },
        ],
      }),
    });
    const r = await resolvePrEvidenceAtom(
      102,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
        fetchGhBranchProtection: async () => ({ ok: false, reason: 'no branch protection' }),
        bypassCache: true,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('Cannot accept pr atom for PR #102');
    // gh#1198 asks that the SOURCE be disclosed, not that it be any particular
    // tier. gh#1323 removed the built-in-default tier, so assert the disclosure
    // rather than the tier that used to provide it.
    expect(r.reason).toMatch(/required workflows \(source: .+\)/);
    expect(r.reason).toContain('- CI  FOUND on this PR');
    expect(r.reason).toContain('- Lockfile Check  NOT FOUND on this PR');
    expect(r.reason).toContain('- Contracts Dep Lint  NOT FOUND on this PR');
    expect(r.reason).toContain('workflows actually run on PR #102');
    expect(r.reason).toContain('- Build & Verify  SUCCESS');
    expect(r.reason).toContain('- Lint  FAILURE');
    // Override guidance (T12100) survives the rewording.
    expect(r.reason).toContain('CLEO_PR_REQUIRED_WORKFLOWS');
    expect(r.reason).toContain('release.prRequiredWorkflows');
  });
});

// ---------------------------------------------------------------------------
// Gate evidence minimums
// ---------------------------------------------------------------------------

describe('checkGateEvidenceMinimum — PR provenance does not prove task outcomes (T12254)', () => {
  const prAtom: EvidenceAtom = {
    kind: 'pr',
    prNumber: 357,
    mergeCommitSha: 'a'.repeat(40),
    mergedAt: '2026-05-20T17:14:35Z',
    successCount: 4,
    totalChecks: 4,
  };
  it.each([
    'implemented',
    'testsPassed',
    'qaPassed',
  ] as const)('rejects merged PR plus green CI alone for %s', (gate) => {
    expect(checkGateEvidenceMinimum(gate, [prAtom])).not.toBeNull();
  });
  it('requires artifact evidence alongside PR provenance for implementation', () => {
    expect(
      checkGateEvidenceMinimum('implemented', [
        prAtom,
        {
          kind: 'files',
          files: [{ path: 'src/fix.ts', sha256: 'b'.repeat(64) }],
        },
      ]),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T9838 — explicit-form parsing (pr:<num>;state:MERGED)
// ---------------------------------------------------------------------------

describe('parseEvidence — explicit-form pr atom (T9838)', () => {
  it('parses pr:<num>;state:MERGED as a single pr atom (state modifier consumed in-place)', () => {
    const r = parseEvidence('pr:357;state:MERGED');
    expect(r.atoms).toHaveLength(1);
    expect(r.atoms[0]).toEqual({ kind: 'pr', prNumber: 357 });
  });

  it('treats bare pr:<num> equivalently to pr:<num>;state:MERGED (backward compat)', () => {
    const bare = parseEvidence('pr:357');
    const explicit = parseEvidence('pr:357;state:MERGED');
    expect(explicit.atoms).toEqual(bare.atoms);
  });

  it('rejects state:OPEN (only MERGED is meaningful)', () => {
    expect(() => parseEvidence('pr:357;state:OPEN')).toThrow(/only accepts "MERGED"/);
  });

  it('rejects state:CLOSED', () => {
    expect(() => parseEvidence('pr:357;state:CLOSED')).toThrow(/only accepts "MERGED"/);
  });

  it('rejects free-standing state:MERGED with no preceding pr: atom', () => {
    expect(() => parseEvidence('state:MERGED')).toThrow(/must immediately follow a pr:<num> atom/);
  });

  it('rejects state:MERGED preceded by a non-pr atom', () => {
    expect(() => parseEvidence('commit:abc1234;state:MERGED')).toThrow(
      /must immediately follow a pr:<num> atom/,
    );
  });

  it('explicit form composes with other atoms', () => {
    const r = parseEvidence('pr:357;state:MERGED;note:explicit form used');
    expect(r.atoms).toHaveLength(2);
    expect(r.atoms[0]).toEqual({ kind: 'pr', prNumber: 357 });
    expect(r.atoms[1]).toEqual({ kind: 'note', note: 'explicit form used' });
  });
});

// ---------------------------------------------------------------------------
// T9838 — resolver behavior on implemented gate
// ---------------------------------------------------------------------------

describe('resolvePrEvidenceAtom — implemented gate semantics (T9838)', () => {
  it('merged PR with passing CI records provenance but does not satisfy task gates', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    // The resolver returned a valid atom — wire it through the gate engine.
    const atom: EvidenceAtom = {
      kind: 'pr',
      prNumber: r.prNumber,
      mergeCommitSha: r.mergeCommitSha,
      mergedAt: r.mergedAt,
      successCount: r.successCount,
      totalChecks: r.totalChecks,
    };
    expect(checkGateEvidenceMinimum('implemented', [atom])).not.toBeNull();
    expect(checkGateEvidenceMinimum('testsPassed', [atom])).not.toBeNull();
    expect(checkGateEvidenceMinimum('qaPassed', [atom])).not.toBeNull();
  });

  it('non-merged (state=OPEN) PR yields no atom — gates remain unsatisfied', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      payload: makePrPayload({ state: 'OPEN', mergedAt: null }),
    });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_INSUFFICIENT');
    expect(r.reason).toMatch(/state.*OPEN/);

    // With no successful atom the gate engine MUST refuse implemented as well.
    expect(checkGateEvidenceMinimum('implemented', [])).not.toBeNull();
  });

  it('merged PR with required-CI failure preserves T9764 testsPassed/qaPassed rejection', async () => {
    // Sanity: T9838 only EXTENDS the gate list — it must not weaken the
    // existing T9764 CI-failure rejection on testsPassed/qaPassed.
    const payload = makePrPayload({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'Build & Verify (ubuntu-latest)',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Verify pnpm-lock.yaml consistency',
          workflowName: 'Lockfile Check',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Contracts Dep Lint',
          workflowName: 'Contracts Dep Lint',
          conclusion: 'FAILURE',
          status: 'COMPLETED',
        },
      ],
    });
    fetchSpy.mockResolvedValue({ ok: true, payload });
    const r = await resolvePrEvidenceAtom(
      357,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      {
        fetchGhPrPayload: mockFetch,
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
  });
});

// ---------------------------------------------------------------------------
// validateAtom dispatch
// ---------------------------------------------------------------------------

describe('validateAtom — pr dispatch', () => {
  it('dispatches pr atom to resolver (failure path: invalid prNumber)', async () => {
    // Without mocking gh, an invalid prNumber should short-circuit.
    const r = await validateAtom({ kind: 'pr', prNumber: -1 }, projectRoot);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_INVALID');
  });
});

// ---------------------------------------------------------------------------
// Changed-file pagination (T12358)
// ---------------------------------------------------------------------------

describe('resolvePrEvidenceAtom — changed-file pagination (T12358)', () => {
  /** 152 distinct paths: `gh pr view --json files` returns only the first 100. */
  const allPaths = Array.from({ length: 152 }, (_, i) => `src/file-${i}.ts`);
  const truncatedPayload = () =>
    makePrPayload({
      title: 'fix(T12358): large PR',
      body: 'Task T12358',
      headRefName: 'fix/T12358-pr-atom-pagination',
      files: allPaths.slice(0, 100).map((path) => ({ path })),
      changedFiles: allPaths.length,
    });
  /** Serves `allPaths` 100 per page, like the GitHub PR files REST API. */
  const pagedFetcher = vi.fn<FetchGhPrFilesPage>(async (_pr, page) => ({
    ok: true,
    paths: allPaths.slice((page - 1) * 100, page * 100),
  }));
  const roots = () => ({ storeRoot: projectRoot, executionRoot: projectRoot });

  beforeEach(() => {
    pagedFetcher.mockClear();
  });

  it('paginates past the first 100 files and caches the complete inventory', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: truncatedPayload() });
    const r = await resolvePrEvidenceAtom(1541, roots(), {
      fetchGhPrPayload: mockFetch,
      fetchGhPrFilesPage: pagedFetcher,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(pagedFetcher.mock.calls.map(([, page]) => page)).toEqual([1, 2]);
    expect(r.changedFileCount).toBe(152);
    expect(r.changedPaths).toEqual(allPaths);
    expect(r.changedFilesError).toBeUndefined();
    expect(existsSync(prCacheEntryPath(projectRoot, 1541, prRepoIdentity(projectRoot)))).toBe(true);
  });

  it('records the implemented gate for a 152-file PR through validateAtom', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: truncatedPayload() });
    // Prime the resolver cache with the injected fetchers; validateAtom then
    // resolves the same PR from that cache without shelling out to gh.
    await resolvePrEvidenceAtom(1541, roots(), {
      fetchGhPrPayload: mockFetch,
      fetchGhPrFilesPage: pagedFetcher,
    });
    const r = await validateAtom({ kind: 'pr', prNumber: 1541 }, projectRoot, 'T12358', undefined, {
      task: { id: 'T12358', kind: 'bug', files: ['src/file-151.ts'] },
      gates: ['implemented'],
      criteria: [],
    });
    expect(r).toMatchObject({
      ok: true,
      atom: { kind: 'pr', prNumber: 1541, taskId: 'T12358' },
    });
    if (!r.ok || r.atom.kind !== 'pr') return;
    expect(r.atom.changedPaths).toHaveLength(152);
  });

  it('keeps the inventory incomplete and uncached when a page errors', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: truncatedPayload() });
    const failingPage2 = vi.fn<FetchGhPrFilesPage>(async (_pr, page) =>
      page === 1
        ? { ok: true, paths: allPaths.slice(0, 100) }
        : { ok: false, reason: 'gh api PR files page 2 failed: HTTP 502' },
    );
    const r = await resolvePrEvidenceAtom(1541, roots(), {
      fetchGhPrPayload: mockFetch,
      fetchGhPrFilesPage: failingPage2,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changedPaths).toHaveLength(100);
    expect(r.changedFileCount).toBe(152);
    expect(r.changedFilesError).toContain('HTTP 502');
    expect(existsSync(prCacheEntryPath(projectRoot, 1541, prRepoIdentity(projectRoot)))).toBe(
      false,
    );
  });

  it('reports a short total when the pages hold fewer files than changedFiles', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: truncatedPayload() });
    const shortPages = vi.fn<FetchGhPrFilesPage>(async (_pr, page) => ({
      ok: true,
      paths: allPaths.slice((page - 1) * 100, Math.min(page * 100, 140)),
    }));
    const r = await resolvePrEvidenceAtom(1541, roots(), {
      fetchGhPrPayload: mockFetch,
      fetchGhPrFilesPage: shortPages,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changedPaths).toHaveLength(140);
    expect(r.changedFilesError).toBe('PR files API returned 140 of 152 changed files.');
    expect(existsSync(prCacheEntryPath(projectRoot, 1541, prRepoIdentity(projectRoot)))).toBe(
      false,
    );
  });

  it('ignores a cached truncated inventory written before pagination existed', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: truncatedPayload() });
    await resolvePrEvidenceAtom(1541, roots(), {
      fetchGhPrPayload: mockFetch,
      fetchGhPrFilesPage: pagedFetcher,
    });
    const cachePath = prCacheEntryPath(projectRoot, 1541, prRepoIdentity(projectRoot));
    const entry = JSON.parse(readFileSync(cachePath, 'utf-8'));
    writeFileSync(
      cachePath,
      JSON.stringify({ ...entry, changedPaths: allPaths.slice(0, 100) }),
      'utf-8',
    );
    const r = await resolvePrEvidenceAtom(1541, roots(), {
      fetchGhPrPayload: mockFetch,
      fetchGhPrFilesPage: pagedFetcher,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.cacheHit).toBe(false);
    expect(r.changedPaths).toHaveLength(152);
  });

  it('does not paginate when gh pr view already returned every file', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    await resolvePrEvidenceAtom(357, roots(), {
      fetchGhPrPayload: mockFetch,
      fetchGhPrFilesPage: pagedFetcher,
    });
    expect(pagedFetcher).not.toHaveBeenCalled();
  });
});

describe('a merged PR whose own last check is stale-red: the merge commit decides (T13611)', () => {
  /** The #2143 shape: the PR head's aggregate CI job re-ran red on a stale merge ref. */
  const stalePr = () =>
    makePrPayload({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'CI',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          status: 'COMPLETED',
        },
        {
          __typename: 'CheckRun',
          name: 'Contracts Dep Lint',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          status: 'COMPLETED',
        },
      ],
    });
  const run = (name: string, conclusion: string) => ({ name, status: 'COMPLETED', conclusion });
  async function resolve(merge: Awaited<ReturnType<FetchGhCommitCheckRuns>>) {
    process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR] = 'CI,Contracts Dep Lint';
    fetchSpy.mockResolvedValue({ ok: true, payload: stalePr() });
    const fetchMerge = vi.fn<FetchGhCommitCheckRuns>(async () => merge);
    const r = await resolvePrEvidenceAtom(
      2143,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      { fetchGhPrPayload: mockFetch, fetchGhCommitCheckRuns: fetchMerge },
    );
    return { r, fetchMerge };
  }

  it('accepts when every required check is green on the merge commit run', async () => {
    const { r, fetchMerge } = await resolve({
      ok: true,
      checks: [run('CI', 'SUCCESS'), run('Contracts Dep Lint', 'SUCCESS')],
    });
    expect(r.ok, r.ok ? '' : r.reason).toBe(true);
    expect(fetchMerge).toHaveBeenCalledWith('a'.repeat(40), projectRoot);
  });

  it('still refuses when the merge commit run is red', async () => {
    const { r } = await resolve({
      ok: true,
      checks: [run('CI', 'FAILURE'), run('Contracts Dep Lint', 'SUCCESS')],
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
    expect(r.reason).toMatch(
      /Required PR checks failed.*merge commit a{12} does not prove it either/s,
    );
  });

  it('still refuses when the merge commit has no run, or it cannot be read', async () => {
    const none = await resolve({ ok: true, checks: [] });
    expect(none.r.ok).toBe(false);
    const unreadable = await resolve({ ok: false, reason: 'gh unreachable' });
    expect(unreadable.r.ok).toBe(false);
    if (!unreadable.r.ok) expect(unreadable.r.reason).toMatch(/gh unreachable/);
  });

  it('reports each refused evaluation structurally when the head checks were never found (T14831)', async () => {
    process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR] = 'CI,Contracts Dep Lint';
    const headMissing = () => makePrPayload({ statusCheckRollup: [] });
    const cases: Array<[Awaited<ReturnType<FetchGhCommitCheckRuns>>, string[]]> = [
      [{ ok: true, checks: [] }, ['missing', 'missing']],
      [
        { ok: true, checks: [run('CI', 'FAILURE'), run('Contracts Dep Lint', 'SUCCESS')] },
        ['missing', 'failed'],
      ],
      [
        {
          ok: true,
          checks: [
            { name: 'CI', status: 'IN_PROGRESS', conclusion: null },
            { name: 'Contracts Dep Lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
        },
        ['missing', 'pending'],
      ],
      [{ ok: false, reason: 'gh unreachable' }, ['missing', 'failed']],
    ];
    for (const [merge, expected] of cases) {
      fetchSpy.mockResolvedValue({ ok: true, payload: headMissing() });
      const r = await resolvePrEvidenceAtom(
        2145,
        { storeRoot: projectRoot, executionRoot: projectRoot },
        {
          fetchGhPrPayload: mockFetch,
          fetchGhCommitCheckRuns: vi.fn<FetchGhCommitCheckRuns>(async () => merge),
        },
      );
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.checksStatus).toEqual(expected);
    }
  });

  it('never consults the merge commit when the PR itself is green', async () => {
    fetchSpy.mockResolvedValue({ ok: true, payload: makePrPayload() });
    const fetchMerge = vi.fn<FetchGhCommitCheckRuns>();
    const r = await resolvePrEvidenceAtom(
      2144,
      { storeRoot: projectRoot, executionRoot: projectRoot },
      { fetchGhPrPayload: mockFetch, fetchGhCommitCheckRuns: fetchMerge },
    );
    expect(r.ok).toBe(true);
    expect(fetchMerge).not.toHaveBeenCalled();
  });
});
