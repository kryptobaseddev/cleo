/**
 * `cleo release cut` / `write-changelog` / `verify-tag` (T14102): the newest
 * first-parent commit whose required checks are all green on its push run is
 * picked, the version is CalVer and above every release, the notes come from
 * the changesets since the previous tag, task status is reported (not gated),
 * and the tag is created only for real, after CI is judged again.
 *
 * @task T14102
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reconciled: string[] = [];
let releaseStatus: string | undefined;
vi.mock('../../store/sqlite.js', () => ({
  getDb: async () => ({
    select: () => ({
      from: () => ({
        where: () => ({ get: async () => (releaseStatus ? { status: releaseStatus } : undefined) }),
      }),
    }),
  }),
}));
vi.mock('../reconcile.js', () => ({
  releaseReconcileV2: async (version: string) => {
    reconciled.push(version);
    return { success: true, data: {} };
  },
}));
const emptySweep = {
  swept: false,
  dryRun: false,
  prs: [],
  closed: [] as string[],
  bound: [],
  refused: [],
  waiting: 0,
  reran: 0,
};
vi.mock('../../tasks/merge-close.js', () => ({
  sweepMergedClosures: async () => ({ ...emptySweep, skippedReason: 'test' }),
}));
let rotOrphans: Array<{ doc: string; reason: string }> = [];
vi.mock('../../docs/rot.js', () => ({
  scanDocsRot: () => ({
    scanned: 0,
    covering: 0,
    stale: [],
    duplicates: [],
    orphans: rotOrphans,
    flagged: [],
    durationMs: 0,
    summary: `${rotOrphans.length} orphan(s)`,
  }),
}));
const cleanups: Array<{ taskIds?: string[]; dryRun?: boolean }> = [];
vi.mock('../../worktree/merged-cleanup.js', () => ({
  cleanupMergedWork: async (opts: { taskIds?: string[]; dryRun?: boolean }) => {
    cleanups.push({ taskIds: opts.taskIds, dryRun: opts.dryRun });
    return {
      dryRun: opts.dryRun !== false,
      base: 'origin/main',
      worktrees: [],
      localBranches: [],
      remoteBranches: [],
      nestedCopies: [],
      bytesReclaimed: 0,
    };
  },
}));
let authorized = false;
vi.mock('../authorization.js', () => ({
  AUTHORIZED_BY_TRAILER: 'Authorized-by',
  releaseAuthorizationFor: async () => (authorized ? { id: 'auth-1' } : null),
}));
/** `release.agentCut` per config scope (D11221); unset when absent. */
let agentCut: { project?: string; global?: string } = {};
vi.mock('../../config/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/registry.js')>();
  return {
    ...actual,
    getConfigValue: async (key: string, opts: Parameters<typeof actual.getConfigValue>[1]) =>
      key === 'release.agentCut'
        ? agentCut[opts.scope === 'global' ? 'global' : 'project']
        : actual.getConfigValue(key, opts),
  };
});
/** What the person types on /dev/tty; null = no controlling terminal. */
let ttyAnswer: string | null = null;
vi.mock('../tty-confirm.js', () => ({ readTtyConfirmation: () => ttyAnswer }));
vi.mock('../../store/data-accessor.js', () => ({
  getTaskAccessor: async () => ({
    loadSingleTask: async (id: string) => (id === 'T1' ? { id, status: 'done' } : null),
    close: async () => {},
  }),
}));

import {
  RELEASE_CUT_AUDIT_FILE,
  type ReleaseCutRunner,
  releaseChangelog,
  releaseCut,
  releaseVerifyTag,
} from '../cut.js';
import { reconcileLatestRelease } from '../reconcile-latest.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function changeset(id: string, task: string, summary: string): string {
  return `---\nid: ${id}\ntasks: [${task}]\nkind: fix\nsummary: "${summary}"\n---\n\nBody.\n`;
}

// Versions follow release.yml's CalVer window, so the tests hold in any month.
const now = new Date();
const YM = `${now.getUTCFullYear()}.${now.getUTCMonth() + 1}`;
const PREV = `${YM}.1`;
const NEXT = `${YM}.2`;

let dirs: string[] = [];
let work = '';
const shas: { tagged: string; fix: string; head: string } = { tagged: '', fix: '', head: '' };

beforeEach(() => {
  const origin = mkdtempSync(join(tmpdir(), 'cut-origin-'));
  work = mkdtempSync(join(tmpdir(), 'cut-work-'));
  dirs = [origin, work];
  git(origin, 'init', '--quiet', '--bare', '-b', 'main');
  git(work, 'init', '--quiet', '-b', 'main');
  git(work, 'config', 'user.email', 't@example.com');
  git(work, 'config', 'user.name', 'T');
  git(work, 'remote', 'add', 'origin', origin);

  write(
    work,
    '.cleo/project-context.json',
    JSON.stringify({
      release: {
        prRequiredWorkflows: [
          { name: 'CI', app: 'github-actions', workflow: '.github/workflows/ci.yml' },
          {
            name: 'Contracts Dep Lint',
            app: 'github-actions',
            workflow: '.github/workflows/ci.yml',
          },
        ],
      },
    }),
  );
  write(work, '.github/workflows/release.yml', 'run: |\n  publish_pkg core\n');
  write(work, 'package.json', `{"name":"root","version":"${PREV}"}\n`);
  write(work, 'packages/core/package.json', '{"name":"@cleocode/core","version":"0.0.0"}\n');
  write(work, '.changeset/old-fix.md', changeset('old-fix', 'T0', 'shipped last time'));
  write(work, 'CHANGELOG.md', `# Changelog\n\n## [${PREV}] (2026-01-01)\n\n- old\n`);
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'one');
  git(work, 'tag', `v${PREV}`);
  shas.tagged = git(work, 'rev-parse', 'HEAD');

  write(work, '.changeset/new-fix.md', changeset('new-fix', 'T1', 'the new fix'));
  write(work, 'packages/core/migrations/drizzle-tasks/m1/migration.sql', 'SELECT 1;\n');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'two');
  shas.fix = git(work, 'rev-parse', 'HEAD');

  write(work, 'README.md', 'x\n');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'three');
  shas.head = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', '--quiet', 'origin', 'main', '--tags');
  // A stable cut needs a passing release smoke of its commit (T14250).
  for (const sha of [shas.fix, shas.head]) smokeReceipt(sha, true);
});

/** Write the receipt the release smoke (`release-mac-smoke`) leaves for `sha` (T14250). */
function smokeReceipt(sha: string, passed: boolean, receiptSha = sha): string {
  const path = `.cleo/release-smoke/${sha.slice(0, 12)}/results.json`;
  write(work, path, JSON.stringify({ sha: receiptSha, cliVersion: 'test', passed }));
  return join(work, path);
}

afterEach(() => {
  ttyAnswer = null;
  agentCut = {};
  cleanups.length = 0;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Per sha: one state for both required jobs, or a state per job name. */
type CiFixture = Record<string, string | Record<string, string>>;

function fakeRunner(
  ci: CiFixture,
  opts: {
    /** Commits `commits/<sha>/pulls` shows a merged PR for; absent = every commit (T14966). */
    mergedAt?: readonly string[];
    failRef?: boolean;
    /** GitHub Release state per tag; absent = published (T14173). */
    releases?: Record<string, 'missing' | 'unreadable'>;
    /** release.yml runs listed by the in-flight check (T14184). */
    releaseRuns?: Array<{ id: number; head_branch: string; status: string }>;
    /** macos-main.yml runs, newest first (T16450). */
    macosRuns?: Array<{ id: number; status: string; conclusion: string | null }>;
  } = {},
): { runner: ReleaseCutRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runIds: string[] = [];
  const jobState = (sha: string, name: string): string => {
    const entry = ci[sha] ?? 'none';
    return typeof entry === 'string' ? entry : (entry[name] ?? 'missing');
  };
  const runner: ReleaseCutRunner = {
    runGit: (args, cwd) => git(cwd, ...args),
    runGh: (args) => {
      calls.push([...args]);
      const path = args.find((a) => a.startsWith('repos/')) ?? '';
      const runs = /actions\/workflows\/ci\.yml\/runs\?head_sha=(\w+)&event=push/.exec(path);
      if (runs) {
        const sha = runs[1] ?? '';
        if (ci[sha] === undefined) return '{"workflow_runs":[]}';
        const pending = ['CI', 'Contracts Dep Lint'].some(
          (n) => jobState(sha, n) === 'in_progress',
        );
        runIds.push(sha);
        return JSON.stringify({
          workflow_runs: [
            {
              id: runIds.length,
              run_attempt: 1,
              status: pending ? 'in_progress' : 'completed',
              conclusion: null,
            },
          ],
        });
      }
      const jobs = /actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(path);
      if (jobs) {
        const sha = runIds[Number(jobs[1]) - 1] ?? '';
        return JSON.stringify({
          jobs: ['CI', 'Contracts Dep Lint'].map((name) => ({
            name,
            status: 'completed',
            conclusion: jobState(sha, name),
          })),
        });
      }
      const pulls = /commits\/(.*)\/pulls$/.exec(path);
      if (pulls) {
        // Real gh refuses an empty sha: `No commit found for SHA:  (HTTP 422)`.
        if (!pulls[1]) throw new Error('gh: No commit found for SHA:  (HTTP 422)');
        const merged = opts.mergedAt ? opts.mergedAt.includes(pulls[1]) : true;
        return merged ? '[{"merged_at":"2026-10-28T00:00:00Z"}]' : '[]';
      }
      if (path.includes('actions/workflows/release.yml/runs'))
        return JSON.stringify({ workflow_runs: opts.releaseRuns ?? [] });
      if (path.includes('actions/workflows/macos-main.yml/runs?branch=main'))
        return JSON.stringify({
          workflow_runs: (opts.macosRuns ?? []).map((r) => ({
            ...r,
            html_url: `https://github.com/o/r/actions/runs/${r.id}`,
            head_sha: 'abcdef0123456789',
            run_started_at: '2026-12-29T07:41:00Z',
          })),
        });
      const release = /releases\/tags\/(.+)$/.exec(path);
      if (release) {
        const state = opts.releases?.[release[1] ?? ''];
        if (state === 'missing') throw new Error('Command failed\ngh: Not Found (HTTP 404)');
        if (state === 'unreadable')
          throw new Error('Command failed\ngh: HTTP 401: Bad credentials');
        return '{"draft":false}';
      }
      if (path.endsWith('git/tags')) return '{"sha":"tagobject"}';
      if (path.endsWith('git/refs') && opts.failRef)
        throw new Error('HTTP 422: Reference update failed');
      return '{}';
    },
  };
  return { runner, calls };
}

/** A confirmed cut (D11212); the version typed on /dev/tty is `ttyAnswer`. */
const confirmed = { yes: true } as const;

function errorOf(result: {
  success: boolean;
  error?: { code: string; message: string; fix?: string };
}) {
  expect(result.success).toBe(false);
  return result.error ?? { code: '', message: '', fix: '' };
}

describe('releaseCut (T14102)', () => {
  it('selects main push checks without requiring the PR-only aggregate (T14602)', async () => {
    write(
      work,
      '.cleo/project-context.json',
      JSON.stringify({
        release: {
          prRequiredWorkflows: [
            {
              name: 'PR checks',
              app: 'github-actions',
              workflow: '.github/workflows/ci.yml',
              event: 'pull_request',
            },
            {
              name: 'CI',
              app: 'github-actions',
              workflow: '.github/workflows/ci.yml',
              event: 'push',
            },
            {
              name: 'Contracts Dep Lint',
              app: 'github-actions',
              workflow: '.github/workflows/ci.yml',
              event: 'push',
            },
          ],
        },
      }),
    );
    git(work, 'add', '.cleo/project-context.json');
    git(work, 'commit', '--quiet', '-m', 'require checks per event');
    const sha = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '--quiet', 'origin', 'main');
    smokeReceipt(sha, true);
    const { runner } = fakeRunner({ [sha]: 'success' });
    const result = await releaseCut({
      version: NEXT,
      projectRoot: work,
      dryRun: true,
      sha,
      runner,
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
  });

  it('dry run picks the newest green commit and reports notes, packages, migrations and tasks', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'in_progress', [shas.fix]: 'success' });
    const lead = join(work, 'lead.md');
    writeFileSync(lead, '> **Update now.**\n');
    const sweeps: Array<{ dryRun?: boolean; force?: boolean }> = [];
    const result = await releaseCut({
      version: NEXT,
      projectRoot: work,
      dryRun: true,
      leadFile: lead,
      runner,
      sweep: async (_root, opts) => {
        sweeps.push(opts);
        return { ...emptySweep, swept: true, dryRun: opts.dryRun === true, closed: ['T1'] };
      },
    });
    expect(sweeps).toEqual([{ dryRun: true, force: true }]);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const data = result.data;
    expect(data.sha).toBe(shas.fix);
    expect(data.candidates.map((c) => c.ci)).toEqual(['CI: in_progress', 'success']);
    expect(data.previousTag).toBe(`v${PREV}`);
    expect(data.changesets).toEqual(['.changeset/new-fix.md']);
    expect(data.notes.startsWith('> **Update now.**')).toBe(true);
    expect(data.notes).toContain('the new fix');
    expect(data.notes).not.toContain('shipped last time');
    expect(data.packages).toEqual([{ dir: 'core', name: '@cleocode/core', version: NEXT }]);
    expect(data.migrations).toEqual(['packages/core/migrations/drizzle-tasks/m1/migration.sql']);
    expect(data.tasks).toEqual([{ id: 'T1', status: 'done' }]);
    expect(data.sweep.closed).toEqual(['T1']);
    expect(data.cleanup?.dryRun).toBe(true);
    expect(cleanups).toEqual([{ taskIds: ['T1'], dryRun: true }]);
    expect(data.checkoutAtMain).toBe(true);
    expect(data.tagCreated).toBe(false);
    expect(calls.some((c) => c.includes('POST'))).toBe(false);
  });

  it('refuses when no recent commit has green CI', async () => {
    const { runner } = fakeRunner({ [shas.head]: 'failure' });
    const result = await releaseCut({ version: NEXT, projectRoot: work, dryRun: true, runner });
    expect(errorOf(result).code).toBe('E_RELEASE_NO_GREEN_COMMIT');
  });

  it('requires every required check: a red Contracts Dep Lint is not green', async () => {
    const { runner } = fakeRunner({
      [shas.head]: { CI: 'success', 'Contracts Dep Lint': 'failure' },
    });
    const result = await releaseCut({
      version: NEXT,
      projectRoot: work,
      dryRun: true,
      sha: shas.head,
      runner,
    });
    const error = errorOf(result);
    expect(error.code).toBe('E_RELEASE_NO_GREEN_COMMIT');
    expect(error.message).toContain('Contracts Dep Lint: failure');
  });

  it('refuses a --sha that is off main, not green, or not first-parent', async () => {
    git(work, 'switch', '--quiet', '-c', 'side');
    write(work, 'side.txt', 'side\n');
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', 'side');
    const side = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '--quiet', 'origin', 'side');
    const { runner } = fakeRunner({ [side]: 'success', [shas.head]: 'failure' });

    const offMain = await releaseCut({
      version: NEXT,
      projectRoot: work,
      dryRun: true,
      sha: side,
      runner,
    });
    expect(errorOf(offMain).message).toContain('not a first-parent commit');

    const notGreen = await releaseCut({
      version: NEXT,
      projectRoot: work,
      dryRun: true,
      sha: shas.head,
      runner,
    });
    expect(errorOf(notGreen).code).toBe('E_RELEASE_NO_GREEN_COMMIT');

    // Merged with --no-ff: on main, but only as a second parent.
    git(work, 'switch', '--quiet', 'main');
    git(work, 'merge', '--quiet', '--no-ff', '-m', 'merge side', 'side');
    git(work, 'push', '--quiet', 'origin', 'main');
    const secondParent = await releaseCut({
      version: NEXT,
      projectRoot: work,
      dryRun: true,
      sha: side,
      runner,
    });
    expect(errorOf(secondParent).message).toContain('not a first-parent commit');
  });

  it('refuses an existing tag, a non-CalVer version and one not above the newest release', async () => {
    const { runner } = fakeRunner({ [shas.head]: 'success' });
    const existing = await releaseCut({ version: PREV, projectRoot: work, dryRun: true, runner });
    expect(errorOf(existing).message).toContain('already exists');

    const notCalVer = await releaseCut({
      version: '1.2.3',
      projectRoot: work,
      dryRun: true,
      runner,
    });
    expect(errorOf(notCalVer).message).toMatch(/not CalVer|CalVer window/);

    const lower = await releaseCut({ version: `${YM}.0`, projectRoot: work, dryRun: true, runner });
    expect(errorOf(lower).message).toContain('not above the newest release tag');
  });

  it('refuses a real cut with docs rot, before creating the tag; a dry run reports it', async () => {
    rotOrphans = [{ doc: 'docs/x.md', reason: 'no inbound link' }];
    try {
      const { runner, calls } = fakeRunner({ [shas.head]: 'success' });
      const preview = await releaseCut({ version: NEXT, projectRoot: work, dryRun: true, runner });
      expect(preview.success && preview.data.docsRot.orphans.length).toBe(1);
      const real = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
      expect(errorOf(real).code).toBe('E_DOCS_ROT');
      expect(calls.some((c) => c.includes('POST'))).toBe(false);
    } finally {
      rotOrphans = [];
    }
  });

  it('refuses a stable cut without a passing release smoke of its commit (T14250)', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' });
    ttyAnswer = NEXT;
    const receipt = smokeReceipt(shas.head, true);

    rmSync(receipt);
    const missing = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
    expect(errorOf(missing).code).toBe('E_RELEASE_SMOKE_MISSING');
    expect(errorOf(missing).message).toContain('no release smoke receipt');

    smokeReceipt(shas.head, false);
    const failed = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
    expect(errorOf(failed).code).toBe('E_RELEASE_SMOKE_MISSING');
    expect(errorOf(failed).message).toContain('FAILED');

    smokeReceipt(shas.head, true, shas.fix);
    const other = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
    expect(errorOf(other).message).toContain(`is for ${shas.fix}`);
    expect(calls.some((c) => c.includes('POST'))).toBe(false);

    smokeReceipt(shas.head, true);
    const passed = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
    expect(passed.success && passed.data.tagCreated).toBe(true);
    expect(passed.success && passed.data.smoke).toEqual({ receipt, problem: null });
  });

  it('only reports a missing release smoke on a prerelease, and tags it', async () => {
    rmSync(join(work, '.cleo', 'release-smoke'), { recursive: true });
    const { runner } = fakeRunner({ [shas.head]: 'success' });
    ttyAnswer = `v${NEXT}-canary.1`;
    const canary = await releaseCut({
      ...confirmed,
      version: `${NEXT}-canary.1`,
      projectRoot: work,
      runner,
    });
    expect(canary.success && canary.data.tagCreated).toBe(true);
    expect(canary.success && canary.data.warnings[0]).toContain('does not block a prerelease');
  });

  it('only warns about docs rot on a prerelease, and tags it', async () => {
    rotOrphans = [{ doc: 'docs/x.md', reason: 'no inbound link' }];
    try {
      const { runner } = fakeRunner({ [shas.head]: 'success' });
      ttyAnswer = `v${NEXT}-canary.1`;
      const canary = await releaseCut({
        ...confirmed,
        version: `${NEXT}-canary.1`,
        projectRoot: work,
        runner,
      });
      expect(canary.success && canary.data.tagCreated).toBe(true);
      expect(canary.success && canary.data.warnings[0]).toContain('does not block a prerelease');
    } finally {
      rotOrphans = [];
    }
  });

  it('creates the annotated tag on the green sha for a real run, and audits it', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' });
    ttyAnswer = NEXT;
    const result = await releaseCut({
      ...confirmed,
      version: `v${NEXT}`,
      projectRoot: work,
      runner,
    });
    expect(result.success && result.data.tagCreated).toBe(true);
    const posts = calls.filter((c) => c.includes('POST'));
    expect(posts[0]).toContain(`object=${shas.head}`);
    expect(posts[1]).toContain(`ref=refs/tags/v${NEXT}`);
    expect(posts[1]).toContain('sha=tagobject');
    // T14142: the cleanup is applied only after the tag, for the release's tasks.
    expect(cleanups).toEqual([{ taskIds: ['T1'], dryRun: false }]);
    expect(result.success && result.data.cleanup?.dryRun).toBe(false);
    // CI is read for selection and again right before the tag.
    expect(calls.filter((c) => c.some((a) => a.includes('/runs?head_sha='))).length).toBe(2);
    const audit = readFileSync(join(work, RELEASE_CUT_AUDIT_FILE), 'utf-8').trim().split('\n');
    expect(JSON.parse(audit.at(-1) ?? '{}')).toMatchObject({
      outcome: 'tagged',
      sha: shas.head,
      allowedBy: 'tty-confirm',
    });
  });

  it('reports a ref POST that fails after the tag object was created', async () => {
    const { runner } = fakeRunner({ [shas.head]: 'success' }, { failRef: true });
    ttyAnswer = `v${NEXT}`;
    const result = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
    const error = errorOf(result);
    expect(error.code).toBe('E_RELEASE_TAG_FAILED');
    expect(error.message).toContain('Reference update failed');
    const audit = readFileSync(join(work, RELEASE_CUT_AUDIT_FILE), 'utf-8').trim().split('\n');
    expect(JSON.parse(audit.at(-1) ?? '{}')).toMatchObject({
      outcome: 'failed',
      tagObject: 'tagobject',
    });
  });
});

describe('releaseCut confirmation gate (D11212)', () => {
  it('without --yes only reports, with the exact confirm command pinned to the sha', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' });
    const result = await releaseCut({ version: NEXT, projectRoot: work, runner });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.dryRun).toBe(true);
    expect(result.data.tagCreated).toBe(false);
    expect(result.data.confirmCommand).toBe(`cleo release cut v${NEXT} --sha ${shas.head} --yes`);
    expect(calls.some((c) => c.includes('POST'))).toBe(false);
  });

  it('with --yes, refuses without a terminal or on a wrong typed version, and tags on a match', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' });
    const noTty = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
    expect(errorOf(noTty).code).toBe('E_RELEASE_NOT_AUTHORIZED');

    ttyAnswer = `v${PREV}`;
    const wrong = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
    expect(errorOf(wrong).message).toContain('does not match');
    expect(calls.some((c) => c.includes('POST'))).toBe(false);

    ttyAnswer = `v${NEXT}`;
    const typed = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
    expect(typed.success && typed.data.tagCreated).toBe(true);
  });

  it('a standing authorization allows --yes with no terminal, and the audit names it', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' });
    authorized = true;
    try {
      const tagged = await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner });
      expect(tagged.success && tagged.data.tagCreated).toBe(true);
      const audit = readFileSync(join(work, RELEASE_CUT_AUDIT_FILE), 'utf-8').trim().split('\n');
      expect(JSON.parse(audit.at(-1) ?? '{}')).toMatchObject({ allowedBy: 'authorization:auth-1' });
      // T14141: the tag message names the grant, so uses survive a deleted audit row.
      const tagPost = calls.find((c) => c.some((a) => a.endsWith('git/tags')));
      expect(tagPost?.find((a) => a.startsWith('message='))).toContain('Authorized-by: auth-1');
    } finally {
      authorized = false;
    }
  });

  it('release.agentCut lets --yes tag a covered version with no terminal, and audits the setting (D11221)', async () => {
    const { runner } = fakeRunner({ [shas.head]: 'success' });
    agentCut = { global: 'canary' };
    const tagged = await releaseCut({
      ...confirmed,
      version: `${NEXT}-canary.1`,
      projectRoot: work,
      runner,
    });
    expect(tagged.success).toBe(true);
    if (!tagged.success) return;
    expect(tagged.data.tagCreated).toBe(true);
    expect(tagged.data.allowedBy).toBe('setting:release.agentCut=canary@global');
    expect(tagged.data.warnings.join('\n')).toContain('release.agentCut=canary');
    const audit = readFileSync(join(work, RELEASE_CUT_AUDIT_FILE), 'utf-8').trim().split('\n');
    expect(JSON.parse(audit.at(-1) ?? '{}')).toMatchObject({
      version: `v${NEXT}-canary.1`,
      sha: shas.head,
      outcome: 'tagged',
      scope: 'canary',
      settingSource: 'global',
    });
  });

  it('release.agentCut refuses a version it does not cover, naming the config set command', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' });
    agentCut = { global: 'prerelease' };
    const stable = errorOf(
      await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner }),
    );
    expect(stable.code).toBe('E_RELEASE_NOT_AUTHORIZED');
    expect(stable.fix).toContain('cleo config set release.agentCut stable --scope global');
    // A project `off` shadows the global level.
    agentCut = { project: 'off', global: 'stable' };
    const off = errorOf(
      await releaseCut({ ...confirmed, version: `${NEXT}-canary.1`, projectRoot: work, runner }),
    );
    expect(off.message).toContain('release.agentCut is off');
    expect(off.fix).toContain('cleo config set release.agentCut canary --scope global');
    expect(calls.some((c) => c.includes('POST'))).toBe(false);
  });

  it('prints --lead as a normalized absolute path in the confirm command', async () => {
    const { runner } = fakeRunner({ [shas.head]: 'success' });
    writeFileSync(join(work, 'lead.md'), 'lead\n');
    mkdirSync(join(work, 'sub'));
    const result = await releaseCut({
      version: NEXT,
      projectRoot: work,
      leadFile: `${work}/sub/../lead.md`,
      runner,
    });
    expect(result.success && result.data.confirmCommand).toContain(
      `--lead ${join(work, 'lead.md')}`,
    );
  });
});

describe('releaseCut from another checkout (T14160)', () => {
  it('reads git only from the checkout it runs in and reports checkoutAtMain for that tree', async () => {
    // The project checkout sits on a stale branch; the cut runs in a worktree at origin/main.
    git(work, 'switch', '--quiet', '-c', 'stale', shas.tagged);
    const wt = mkdtempSync(join(tmpdir(), 'cut-wt-'));
    dirs.push(wt);
    rmSync(wt, { recursive: true, force: true });
    git(work, 'worktree', 'add', '--quiet', '--detach', wt, 'origin/main');
    const { runner } = fakeRunner({ [shas.head]: 'success' });
    const gitCwds: string[] = [];
    const recording: ReleaseCutRunner = {
      runGh: runner.runGh,
      runGit: (args, cwd) => {
        gitCwds.push(cwd);
        return runner.runGit(args, cwd);
      },
    };
    let swept = false;
    const result = await releaseCut({
      version: NEXT,
      projectRoot: work,
      gitRoot: wt,
      runner: recording,
      sweep: async () => {
        swept = true;
        return { ...emptySweep, swept: true };
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.checkoutAtMain).toBe(true);
    expect(result.data.sha).toBe(shas.head);
    expect(new Set(gitCwds)).toEqual(new Set([wt]));
    // The sweep and the cleanup work on the project checkout, so they are named, not run.
    expect(swept).toBe(false);
    expect(result.data.sweep.skippedReason).toContain('project checkout');
    expect(cleanups).toEqual([]);
    expect(result.data.cleanup?.skippedReason).toContain('project checkout');
  });
});

describe('changeset add commits (T14966)', () => {
  /** The commits whose `commits/<sha>/pulls` the cut asked gh for. */
  const pullsAsked = (calls: string[][]): string[] =>
    calls.flatMap((c) =>
      c.flatMap((a) => {
        const m = /commits\/(.*)\/pulls$/.exec(a);
        return m ? [m[1] ?? ''] : [];
      }),
    );

  it('finds a changeset added inside a merge commit and checks the PR that merged it', async () => {
    git(work, 'switch', '--quiet', '-c', 'feat');
    write(work, 'feat.txt', 'feat\n');
    git(work, 'add', 'feat.txt');
    git(work, 'commit', '--quiet', '-m', 'feat work');
    git(work, 'switch', '--quiet', 'main');
    write(work, 'main.txt', 'main\n');
    git(work, 'add', 'main.txt');
    git(work, 'commit', '--quiet', '-m', 'main moved');
    // The PR branch syncs main and adds its changeset in that merge commit.
    git(work, 'switch', '--quiet', 'feat');
    git(work, 'merge', '--quiet', '--no-ff', '--no-commit', 'main');
    write(work, '.changeset/merged-in.md', changeset('merged-in', 'T2', 'added in a merge'));
    git(work, 'add', '.changeset/merged-in.md');
    git(work, 'commit', '--quiet', '-m', 'Merge main into feat');
    git(work, 'switch', '--quiet', 'main');
    git(work, 'merge', '--quiet', '--no-ff', '-m', 'Merge pull request #7 from feat', 'feat');
    const prMerge = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '--quiet', 'origin', 'main');
    // Plain `git log --diff-filter=A` skips merge commits and finds nothing here.
    expect(
      git(
        work,
        'log',
        '--diff-filter=A',
        '--format=%H',
        `v${PREV}..${prMerge}`,
        '--',
        '.changeset/merged-in.md',
      ),
    ).toBe('');

    const { runner, calls } = fakeRunner(
      { [prMerge]: 'success' },
      { mergedAt: [shas.fix, prMerge] },
    );
    const result = await releaseCut({ version: NEXT, projectRoot: work, dryRun: true, runner });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.changesets).toEqual(['.changeset/merged-in.md', '.changeset/new-fix.md']);
    expect(result.data.notes).toContain('added in a merge');
    // The PR's merge commit on main, not the branch's own merge, is what gh is asked.
    expect(pullsAsked(calls).sort()).toEqual([prMerge, shas.fix].sort());
  });

  it('never counts a changeset that existed at the previous tag, even when edited since', async () => {
    write(work, '.changeset/old-fix.md', changeset('old-fix', 'T0', 'edited after release'));
    git(work, 'add', '.changeset/old-fix.md');
    git(work, 'commit', '--quiet', '-m', 'edit an old changeset');
    const edited = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '--quiet', 'origin', 'main');

    const { runner, calls } = fakeRunner({ [edited]: 'success' }, { mergedAt: [shas.fix] });
    const result = await releaseCut({ version: NEXT, projectRoot: work, dryRun: true, runner });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.previousTag).toBe(`v${PREV}`);
    expect(result.data.changesets).toEqual(['.changeset/new-fix.md']);
    expect(result.data.notes).not.toContain('edited after release');
    expect(result.data.notes).not.toContain('shipped last time');
    expect(pullsAsked(calls)).toEqual([shas.fix]);
  });

  it('refuses a changeset with no add commit by path, never sending an empty sha to gh', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' });
    const blind: ReleaseCutRunner = {
      runGh: runner.runGh,
      runGit: (args, cwd) =>
        args[0] === 'log' && args.includes('--diff-filter=A') ? '' : runner.runGit(args, cwd),
    };
    const result = await releaseCut({
      version: NEXT,
      projectRoot: work,
      dryRun: true,
      runner: blind,
    });
    const error = errorOf(result);
    expect(error.code).toBe('E_RELEASE_UNMERGED_CHANGESET');
    expect(error.message).toContain('.changeset/new-fix.md');
    expect(error.message).toContain(`v${PREV}..${shas.head}`);
    expect(error.fix).toContain('git log --first-parent --diff-merges=first-parent');
    expect(pullsAsked(calls)).toEqual([]);
  });
});

describe('releaseVerifyTag (T14102)', () => {
  it('accepts a tag on a green first-parent commit and refuses one off main or not green', async () => {
    git(work, 'tag', `v${NEXT}`, shas.head);
    const green = await releaseVerifyTag({
      version: NEXT,
      projectRoot: work,
      runner: fakeRunner({ [shas.head]: 'success' }).runner,
    });
    expect(green.success && green.data.sha).toBe(shas.head);

    const red = await releaseVerifyTag({
      version: NEXT,
      projectRoot: work,
      runner: fakeRunner({ [shas.head]: { CI: 'success', 'Contracts Dep Lint': 'failure' } })
        .runner,
    });
    expect(errorOf(red).code).toBe('E_RELEASE_NO_GREEN_COMMIT');

    git(work, 'switch', '--quiet', '-c', 'side');
    write(work, 'side.txt', 'side\n');
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', 'side');
    git(work, 'tag', `v${YM}.3`);
    const offMain = await releaseVerifyTag({
      version: `${YM}.3`,
      projectRoot: work,
      runner: fakeRunner({ [git(work, 'rev-parse', 'HEAD')]: 'success' }).runner,
    });
    expect(errorOf(offMain).message).toContain('not a first-parent commit');
  });
});

describe('previous tag skips an unpublished release (T14173)', () => {
  // canary.1 was tagged on the fix commit but its release.yml run failed.
  const canary1 = () => `v${NEXT}-canary.1`;
  const releases = () => ({ [canary1()]: 'missing' as const });

  it('a prerelease cut after a failed canary bases on the last published tag', async () => {
    git(work, 'tag', canary1(), shas.fix);
    const { runner } = fakeRunner({ [shas.head]: 'success' }, { releases: releases() });
    const result = await releaseCut({ version: `${NEXT}-canary.2`, projectRoot: work, runner });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.previousTag).toBe(`v${PREV}`);
    expect(result.data.changesets).toEqual(['.changeset/new-fix.md']);
  });

  it('a stable cut after canary.1 (failed) and canary.2 (published) bases on the last stable tag', async () => {
    git(work, 'tag', canary1(), shas.fix);
    git(work, 'tag', `v${NEXT}-canary.2`, shas.head);
    const { runner } = fakeRunner({ [shas.head]: 'success' }, { releases: releases() });
    const result = await releaseCut({ version: NEXT, projectRoot: work, runner });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.previousTag).toBe(`v${PREV}`);
    expect(result.data.changesets).toEqual(['.changeset/new-fix.md']);
  });

  it('write-changelog uses the same base, and refuses when gh cannot read a release', async () => {
    git(work, 'tag', canary1(), shas.fix);
    git(work, 'tag', '-a', `v${NEXT}-canary.2`, '-m', `Release v${NEXT}-canary.2`, shas.head);
    const { runner } = fakeRunner({}, { releases: releases() });
    const written = await releaseChangelog({
      version: `${NEXT}-canary.2`,
      projectRoot: work,
      runner,
    });
    expect(written.success && written.data.previousTag).toBe(`v${PREV}`);
    expect(written.success && written.data.changesetCount).toBe(1);

    const { runner: noAuth } = fakeRunner(
      { [shas.head]: 'success' },
      { releases: { [`v${NEXT}-canary.2`]: 'unreadable' } },
    );
    const refused = errorOf(
      await releaseCut({ version: `${NEXT}-canary.3`, projectRoot: work, runner: noAuth }),
    );
    expect(refused.message).toContain(`Could not read the GitHub Release of v${NEXT}-canary.2`);
  });
});

describe('the full macOS suite a stable release rests on (T16450)', () => {
  const macosRuns = [
    { id: 3, status: 'completed', conclusion: 'cancelled' },
    { id: 2, status: 'in_progress', conclusion: null },
    { id: 1, status: 'completed', conclusion: 'success' },
  ];

  it('names the newest run that was not cancelled, and its state', async () => {
    write(work, '.github/workflows/macos-main.yml', 'on: workflow_dispatch\n');
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', 'mac suite');
    const sha = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '--quiet', 'origin', 'main');
    const { runner } = fakeRunner({ [sha]: 'success' }, { macosRuns });
    const stable = await releaseCut({ version: NEXT, projectRoot: work, runner });
    expect(stable.success && stable.data.macosSuite).toMatchObject({
      runId: 2,
      state: 'in_progress',
    });
    expect(stable.success && stable.data.warnings.join('\n')).toContain(
      'run 2 is in_progress, on abcdef012345',
    );
    const canary = await releaseCut({ version: `${NEXT}-canary.1`, projectRoot: work, runner });
    expect(canary.success && canary.data.warnings.join('\n')).not.toContain('macOS suite');
  });

  it('asks nothing in a project without that workflow', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' }, { macosRuns });
    const cut = await releaseCut({ version: NEXT, projectRoot: work, runner });
    expect(cut.success && cut.data.macosSuite).toBeNull();
    expect(cut.success && cut.data.warnings.join('\n')).not.toContain('macOS suite');
    expect(calls.flat().join(' ')).not.toContain('macos-main');
  });
});

describe('release.yml runs in flight (T14184)', () => {
  const running = () => [{ id: 77, head_branch: `v${PREV}`, status: 'in_progress' }];

  it('the dry run reports a lower tag still releasing, and a real cut refuses naming the run', async () => {
    const { runner, calls } = fakeRunner({ [shas.head]: 'success' }, { releaseRuns: running() });
    const preview = await releaseCut({ version: NEXT, projectRoot: work, runner });
    expect(preview.success && preview.data.inFlight).toEqual([
      { tag: `v${PREV}`, runId: 77, status: 'in_progress' },
    ]);
    expect(preview.success && preview.data.warnings.join('\n')).toContain('run 77');

    ttyAnswer = `v${NEXT}`;
    const refused = errorOf(
      await releaseCut({ ...confirmed, version: NEXT, projectRoot: work, runner }),
    );
    expect(refused.code).toBe('E_RELEASE_IN_FLIGHT');
    expect(refused.message).toContain(`v${PREV} (run 77, in_progress)`);
    expect(calls.some((c) => c.includes('POST'))).toBe(false);
  });

  it('a running canary does not block a stable cut, only another prerelease (T16071)', async () => {
    const releaseRuns = [{ id: 5, head_branch: `v${NEXT}-canary.1`, status: 'in_progress' }];
    const { runner } = fakeRunner({ [shas.head]: 'success' }, { releaseRuns });
    const stable = await releaseCut({ version: NEXT, projectRoot: work, runner });
    expect(stable.success && stable.data.inFlight).toEqual([]);
    const canary = await releaseCut({ version: `${NEXT}-canary.2`, projectRoot: work, runner });
    expect(canary.success && canary.data.inFlight.map((r) => r.runId)).toEqual([5]);
  });

  it('a completed run, a higher tag or --allow-in-flight lets the cut tag', async () => {
    ttyAnswer = `v${NEXT}`;
    const { runner: done } = fakeRunner(
      { [shas.head]: 'success' },
      {
        releaseRuns: [
          { id: 1, head_branch: `v${PREV}`, status: 'completed' },
          { id: 2, head_branch: `v${YM}.9`, status: 'in_progress' },
          { id: 3, head_branch: 'main', status: 'in_progress' },
        ],
      },
    );
    const clear = await releaseCut({
      ...confirmed,
      version: NEXT,
      projectRoot: work,
      runner: done,
    });
    expect(clear.success && clear.data.inFlight).toEqual([]);
    expect(clear.success && clear.data.tagCreated).toBe(true);

    const { runner } = fakeRunner({ [shas.head]: 'success' }, { releaseRuns: running() });
    const forced = await releaseCut({
      ...confirmed,
      version: NEXT,
      projectRoot: work,
      runner,
      allowInFlight: true,
    });
    expect(forced.success && forced.data.tagCreated).toBe(true);
  });
});

describe('releaseChangelog (T14102)', () => {
  it('writes the section from the changesets since the previous tag, led by the tag annotation, once', async () => {
    git(work, 'tag', '-a', `v${NEXT}`, '-m', '> **Update now.**\n\nAuthorized-by: ra-1', shas.head);
    const { runner } = fakeRunner({});
    const first = await releaseChangelog({ version: NEXT, projectRoot: work, runner });
    expect(first.success && first.data.written).toBe(true);
    const text = readFileSync(join(work, 'CHANGELOG.md'), 'utf-8');
    const section = text.slice(text.indexOf(`## [${NEXT}]`), text.indexOf(`## [${PREV}]`));
    expect(section).toContain('> **Update now.**');
    expect(section).toContain('the new fix');
    expect(section).not.toContain('shipped last time');
    expect(section).not.toContain('Authorized-by');
    const second = await releaseChangelog({ version: NEXT, projectRoot: work, runner });
    expect(second.success && second.data.written).toBe(false);
  });

  it('dates the section by the UTC day of the tag, not the tagger zone (T14172)', async () => {
    // 18:30 at UTC-8 on Nov 1 is 02:30 UTC on Nov 2.
    vi.stubEnv('GIT_COMMITTER_DATE', '2026-11-01T18:30:00-08:00');
    try {
      git(work, 'tag', '-a', `v${NEXT}`, '-m', `Release v${NEXT}`, shas.head);
    } finally {
      vi.unstubAllEnvs();
    }
    const { runner } = fakeRunner({});
    await releaseChangelog({ version: NEXT, projectRoot: work, runner });
    expect(readFileSync(join(work, 'CHANGELOG.md'), 'utf-8')).toContain(
      `## [${NEXT}] (2026-11-02)`,
    );
  });
});

describe('reconcileLatestRelease (T14102)', () => {
  it('reconciles the newest published tag once, and skips one already reconciled', async () => {
    const { runner } = fakeRunner({});
    releaseStatus = undefined;
    const first = await reconcileLatestRelease(work, runner);
    expect(first).toEqual({ version: `v${PREV}`, action: 'reconciled' });
    expect(reconciled).toEqual([`v${PREV}`]);
    releaseStatus = 'reconciled';
    const second = await reconcileLatestRelease(work, runner);
    expect(second.action).toBe('already');
    expect(reconciled).toEqual([`v${PREV}`]);
  });
});
