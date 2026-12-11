/**
 * Tests for {@link releaseOpen} — SPEC-T9345 §4.3 release open verb.
 *
 * Covers:
 *  - Happy path: workflow dispatched, releases row UPDATEd to `pr-opened`,
 *    `workflow_run_url` persisted, LAFS envelope returned.
 *  - `E_PLAN_NOT_FOUND` when `.cleo/release/<version>.plan.json` is absent (R-050).
 *  - `E_INVALID_STATE` when the releases row status is not `planned` (R-051).
 *  - `E_GH_NOT_AUTHENTICATED` when `gh auth status` exits non-zero (R-052).
 *  - `E_WORKFLOW_NOT_FOUND` when `.github/workflows/release-prepare.yml` is missing (R-053).
 *  - Idempotency — re-running on a row already at `pr-opened` is a no-op.
 *
 * @task T9530
 * @epic T9494
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  E_GH_NOT_AUTHENTICATED,
  E_INVALID_STATE,
  E_PLAN_NOT_FOUND,
  E_WORKFLOW_NOT_FOUND,
  type ReleasePlan,
} from '@cleocode/contracts';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, getDb, getNativeDb, resetDbState } from '../../store/sqlite.js';
import * as schema from '../../store/tasks-schema.js';
import {
  DEFAULT_OPEN_WORKFLOW,
  RELEASE_WATCH_TIMEOUT_MS,
  type ReleaseOpenRunner,
  releaseOpen,
} from '../open.js';

// Explicit project roots belong to each synthetic fixture, not the setup pin.
beforeEach(() => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

let testDir: string;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * Construct a minimum-valid {@link ReleasePlan} for a given version. All
 * required fields per the canonical schema are populated; downstream verbs
 * never need to touch the structural details of the plan.
 */
function makePlan(version: string, epicId = 'T9999'): ReleasePlan {
  const nowIso = new Date().toISOString();
  return {
    $schema: 'https://cleocode.io/schemas/release-plan/v1.json',
    version,
    resolvedVersion: version,
    suffixApplied: false,
    scheme: 'calver',
    channel: 'latest',
    epicId,
    releaseKind: 'regular',
    createdAt: nowIso,
    createdBy: 'test',
    previousVersion: null,
    previousTag: null,
    previousShippedAt: null,
    tasks: [
      {
        id: 'T10001',
        kind: 'feat',
        impact: 'minor',
        userFacingSummary: 'Test feature',
        evidenceAtoms: ['commit:abc1234567'],
        epicAncestor: epicId,
      },
    ],
    changelog: { features: ['T10001'], fixes: [], chores: [], breaking: [] },
    gates: [
      { name: 'test', atom: 'tool:test', status: 'passed', lastVerifiedAt: nowIso },
      { name: 'build', atom: 'tool:build', status: 'passed', lastVerifiedAt: nowIso },
      { name: 'lint', atom: 'tool:lint', status: 'passed', lastVerifiedAt: nowIso },
      { name: 'typecheck', atom: 'tool:typecheck', status: 'passed', lastVerifiedAt: nowIso },
      { name: 'audit', atom: 'tool:audit', status: 'skipped', lastVerifiedAt: nowIso },
      {
        name: 'security-scan',
        atom: 'tool:security-scan',
        status: 'skipped',
        lastVerifiedAt: nowIso,
      },
    ],
    platformMatrix: [{ platform: 'any', publisher: 'npm', package: '@cleocode/cleo' }],
    preflightSummary: {
      esbuildExternalsDrift: false,
      lockfileDrift: false,
      epicCompletenessClean: true,
      doubleListingClean: true,
      preflightWarnings: [],
    },
    workflowRunUrl: null,
    prUrl: null,
    mergeCommitSha: null,
    status: 'planned',
    meta: { firstEverRelease: true, archetype: 'node' },
  };
}

/** Write `.cleo/release/<version>.plan.json` with the given plan body. */
function writePlanFile(version: string, plan: ReleasePlan): string {
  const releaseDir = join(testDir, '.cleo', 'release');
  mkdirSync(releaseDir, { recursive: true });
  const planPath = join(releaseDir, `${version}.plan.json`);
  writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, { encoding: 'utf-8' });
  return planPath;
}

/** Stage a placeholder `release-prepare.yml` workflow file. */
function writeWorkflowFile(name: string = DEFAULT_OPEN_WORKFLOW): string {
  const workflowDir = join(testDir, '.github', 'workflows');
  mkdirSync(workflowDir, { recursive: true });
  const path = join(workflowDir, name);
  writeFileSync(path, 'name: release-prepare\non: workflow_dispatch\njobs: {}\n', {
    encoding: 'utf-8',
  });
  return path;
}

/** Seed a `releases` row at the given status. */
async function seedReleaseRow(version: string, status: schema.ReleaseStatus): Promise<void> {
  const db = await getDb(testDir);
  await db
    .insert(schema.releases)
    .values({
      id: `testhash:${version}`,
      version,
      scheme: 'calver',
      channel: 'latest',
      epicId: null,
      releaseKind: 'regular',
      status,
      plannedAt: new Date().toISOString(),
      projectHash: 'testhash',
    })
    .run();
}

/** The dispatch branch head the stub reports (T14250). */
const SMOKE_HEAD = 'a'.repeat(40);

/** Write the receipt the release smoke (`release-mac-smoke`) leaves for `sha` (T14250). */
function writeSmokeReceipt(sha: string, passed: boolean): void {
  const dir = join(testDir, '.cleo', 'release-smoke', sha.slice(0, 12));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'results.json'), JSON.stringify({ sha, cliVersion: 'test', passed }));
}

/** Construct a {@link ReleaseOpenRunner} that records calls. */
function makeStubRunner(opts?: {
  authOk?: boolean;
  runListResponse?: string;
  workflowRunThrows?: Error;
  defaultBranch?: string;
  /** `gh run view <id> --json status,conclusion` output (T14077). */
  runViewResponse?: string;
  /** Thrown by `gh run watch`, as when the bound kills a hung watch (T14684). */
  watchThrows?: Error;
}): ReleaseOpenRunner & {
  calls: Array<{ cmd: string; args: readonly string[] }>;
  /** The `timeoutMs` each `gh run watch` call was given (T14684). */
  watchTimeouts: Array<number | undefined>;
} {
  const calls: Array<{ cmd: string; args: readonly string[] }> = [];
  const watchTimeouts: Array<number | undefined> = [];
  const authOk = opts?.authOk !== false;
  return {
    calls,
    watchTimeouts,
    checkGhAuth: () => {
      calls.push({ cmd: 'gh', args: ['auth', 'status'] });
      return authOk;
    },
    runGh: (args, _cwd, timeoutMs) => {
      calls.push({ cmd: 'gh', args });
      if (args[0] === 'workflow' && args[1] === 'run') {
        if (opts?.workflowRunThrows) throw opts.workflowRunThrows;
        return '';
      }
      if (args[0] === 'run' && args[1] === 'list') {
        return (
          opts?.runListResponse ??
          JSON.stringify([
            {
              url: 'https://github.com/cleocode/cleo/actions/runs/12345',
              databaseId: 12345,
              status: 'in_progress',
            },
          ])
        );
      }
      if (args[0] === 'run' && args[1] === 'watch') {
        watchTimeouts.push(timeoutMs);
        if (opts?.watchThrows) throw opts.watchThrows;
        return '';
      }
      if (args[0] === 'run' && args[1] === 'view') {
        return opts?.runViewResponse ?? '';
      }
      // T14250: the head a stable release's smoke receipt must match.
      if (args[0] === 'api' && String(args[1]).includes('/git/ref/heads/')) return SMOKE_HEAD;
      // gh#1375: the guard asks GitHub which branch workflow_dispatch checks out.
      if (args[0] === 'repo' && args[1] === 'view') {
        return `${opts?.defaultBranch ?? 'main'}\n`;
      }
      return '';
    },
  };
}

/** Give `testDir` an `origin` bare remote with one commit on `main`. */
function attachRemote(): string {
  const remote = join(
    testDir,
    '..',
    `remote-${Date.now()}-${Math.random().toString(16).slice(2)}.git`,
  );
  execFileSync('git', ['init', '--bare', '--quiet', '--initial-branch=main', remote]);
  execFileSync('git', ['-C', testDir, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', testDir, 'checkout', '-q', '-B', 'main']);
  writeFileSync(join(testDir, 'README.md'), 'seed\n', { encoding: 'utf-8' });
  execFileSync('git', ['-C', testDir, 'add', 'README.md']);
  execFileSync('git', ['-C', testDir, 'commit', '-q', '-m', 'seed']);
  execFileSync('git', ['-C', testDir, 'push', '-q', '-u', 'origin', 'main']);
  return remote;
}

/** Put the plan file's exact bytes on origin/main, as a merged release-plan PR does. */
function pushPlan(planPath: string): void {
  execFileSync('git', ['-C', testDir, 'add', '-f', planPath]);
  execFileSync('git', ['-C', testDir, 'commit', '-q', '-m', 'chore(release): plan']);
  execFileSync('git', ['-C', testDir, 'push', '-q', 'origin', 'main']);
}

/** {@link attachRemote}, then {@link pushPlan}. */
function pushPlanAfterRemote(planPath: string): void {
  attachRemote();
  pushPlan(planPath);
}

/** The `gh workflow run` call, if one was made. */
function dispatchOf(runner: { calls: Array<{ args: readonly string[] }> }) {
  return runner.calls.find((c) => c.args[0] === 'workflow' && c.args[1] === 'run');
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

beforeEach(async () => {
  testDir = await mkdtemp(join(tmpdir(), 'cleo-release-open-'));
  await mkdir(join(testDir, '.cleo'), { recursive: true });
  writeFileSync(
    join(testDir, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  writeFileSync(
    join(testDir, '.cleo', 'project-info.json'),
    JSON.stringify({
      projectHash: 'testhash',
      projectId: 'test-project-id',
      projectRoot: testDir,
      projectName: 'test',
    }),
  );
  execFileSync('git', ['init', '--quiet', testDir], { encoding: 'utf-8' });
  execFileSync('git', ['-C', testDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', testDir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', testDir, 'config', 'commit.gpgsign', 'false']);
  writeSmokeReceipt(SMOKE_HEAD, true);
  resetDbState();
});

afterEach(async () => {
  try {
    closeDb();
  } catch {
    // best-effort
  }
  await rm(testDir, { recursive: true, force: true });
});

// =============================================================================
// Happy path
// =============================================================================

describe('releaseOpen — happy path', () => {
  it('dispatches the workflow, UPDATEs releases.status to pr-opened, and persists workflow_run_url', async () => {
    const version = 'v2026.6.0';
    const planPath = writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();
    pushPlan(planPath);

    const runner = makeStubRunner();

    const result = await releaseOpen({ version, projectRoot: testDir, commitPlan: false }, runner);

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('unreachable');
    expect(result.data.version).toBe(version);
    expect(result.data.workflowRunUrl).toContain('actions/runs/');
    expect(result.data.watching).toBe(false);
    expect(result.data.planBlobSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.data.idempotent).toBeUndefined();

    // gh workflow run was invoked with the expected fields
    const dispatched = runner.calls.find((c) => c.args[0] === 'workflow' && c.args[1] === 'run');
    expect(dispatched).toBeDefined();
    expect(dispatched?.args).toContain(`version=${version}`);
    // T13050: the plan merged on the dispatch branch rides along by hash, so
    // the workflow verifies it instead of regenerating it on the runner.
    expect(dispatched?.args).toContain(`plan-blob-sha256=${result.data.planBlobSha256}`);

    // releases row updated
    const db = await getDb(testDir);
    const rows = await db
      .select()
      .from(schema.releases)
      .where(eq(schema.releases.version, version))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('pr-opened');
    expect(rows[0]?.workflowRunUrl).toMatch(/^https:\/\/github.com\//);
    expect(rows[0]?.prOpenedAt).toBeTruthy();
  });
});

describe('releaseOpen — a shipped row is never moved back (T13619)', () => {
  it('a row that ships while the workflow dispatches keeps its shipped status', async () => {
    const version = 'v2026.6.0';
    const planPath = writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();
    pushPlan(planPath);
    const base = makeStubRunner();
    // A synced peer's 'published' lands between the planned check and the UPDATE.
    const runner: typeof base = {
      ...base,
      runGh: (args) => {
        if (args[0] === 'workflow' && args[1] === 'run') {
          getNativeDb(testDir)
            ?.prepare("UPDATE tasks_releases SET status = 'published' WHERE version = ?")
            .run(version);
        }
        return base.runGh(args);
      },
    };
    const result = await releaseOpen({ version, projectRoot: testDir, commitPlan: false }, runner);
    expect(result.success).toBe(true);
    const rows = await (await getDb(testDir))
      .select()
      .from(schema.releases)
      .where(eq(schema.releases.version, version))
      .all();
    // The origin agrees with the peers: still published, never pr-opened.
    expect(rows[0]?.status).toBe('published');
  });
});

// =============================================================================
// Error envelopes (R-050 .. R-053)
// =============================================================================

describe('releaseOpen — error envelopes', () => {
  it('returns E_PLAN_NOT_FOUND when the plan file is missing (R-050)', async () => {
    // No plan file; releases row seeded so we pass R-051 even if it ran.
    writeWorkflowFile();
    await seedReleaseRow('v2026.6.0', 'planned');

    const result = await releaseOpen(
      { version: 'v2026.6.0', projectRoot: testDir },
      makeStubRunner(),
    );

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_PLAN_NOT_FOUND);
    expect(result.error.fix).toContain('cleo release plan');
  });

  it('returns E_INVALID_STATE when the releases row is at a non-planned status (R-051)', async () => {
    const version = 'v2026.6.0';
    writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'pr-merged');

    const result = await releaseOpen(
      { version, projectRoot: testDir, commitPlan: false },
      makeStubRunner(),
    );

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_INVALID_STATE);
    expect(result.error.details).toMatchObject({
      currentStatus: 'pr-merged',
      expectedStatus: ['planned'],
    });
  });

  it('returns E_INVALID_STATE when no releases row exists (R-051)', async () => {
    const version = 'v2026.6.0';
    writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    // intentionally NO seedReleaseRow

    const result = await releaseOpen(
      { version, projectRoot: testDir, commitPlan: false },
      makeStubRunner(),
    );

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_INVALID_STATE);
    expect(result.error.fix).toContain('cleo release plan');
  });

  it('returns E_GH_NOT_AUTHENTICATED when gh auth status exits non-zero (R-052)', async () => {
    const version = 'v2026.6.0';
    writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');

    const result = await releaseOpen(
      { version, projectRoot: testDir },
      makeStubRunner({ authOk: false }),
    );

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_GH_NOT_AUTHENTICATED);
    expect(result.error.fix).toContain('gh auth login');
  });

  it('returns E_WORKFLOW_NOT_FOUND when the workflow yml is missing (R-053)', async () => {
    const version = 'v2026.6.0';
    writePlanFile(version, makePlan(version));
    // intentionally NO writeWorkflowFile()
    await seedReleaseRow(version, 'planned');

    const result = await releaseOpen(
      { version, projectRoot: testDir, commitPlan: false },
      makeStubRunner(),
    );

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_WORKFLOW_NOT_FOUND);
  });
});

// =============================================================================
// Idempotency (re-run on already pr-opened row)
// =============================================================================

describe('releaseOpen — idempotency', () => {
  it('returns idempotent=true without re-dispatching when status is already pr-opened', async () => {
    const version = 'v2026.6.0';
    pushPlanAfterRemote(writePlanFile(version, makePlan(version)));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');

    const runner = makeStubRunner();
    const first = await releaseOpen({ version, projectRoot: testDir, commitPlan: false }, runner);
    expect(first.success).toBe(true);

    const dispatchCallsAfterFirst = runner.calls.filter(
      (c) => c.args[0] === 'workflow' && c.args[1] === 'run',
    ).length;
    expect(dispatchCallsAfterFirst).toBe(1);

    const second = await releaseOpen({ version, projectRoot: testDir, commitPlan: false }, runner);
    expect(second.success).toBe(true);
    if (!second.success) throw new Error('unreachable');
    expect(second.data.idempotent).toBe(true);
    expect(second.data.workflowRunUrl).toBeTruthy();

    // No additional `gh workflow run` invocation on the second call.
    const dispatchCallsAfterSecond = runner.calls.filter(
      (c) => c.args[0] === 'workflow' && c.args[1] === 'run',
    ).length;
    expect(dispatchCallsAfterSecond).toBe(1);
  });
});

// =============================================================================
// gh#1375 — --commit-plan must reach the ref the workflow checks out
// =============================================================================

/**
 * `--commit-plan` runs `git add -f` + `git commit` and nothing else; there is
 * no push anywhere in `open.ts`. The dispatched workflow checks out the remote
 * default branch, so a purely local commit leaves it reporting
 * `Plan file … not found — cannot verify sha256` — AFTER lint, typecheck, both
 * test shards and build have run. The whole cost is paid before the mistake is
 * visible, which is why these tests assert that NO dispatch happened.
 */
describe('releaseOpen — gh#1375: the plan must be on the dispatch branch', () => {
  it('commits the plan by DEFAULT, because the branch it opts out of cannot work (T12309)', async () => {
    // The workflow's regenerate branch runs `cleo release plan --tasks|--epic`
    // ON THE RUNNER, and `.cleo/cleo.db` is untracked by design (ADR-013 §9),
    // so a fresh checkout has no tasks and the command exits E_NOT_FOUND — at
    // "Prepare bump-PR", after a full green preflight. A default that can only
    // fail is not a default. Opting OUT is now the explicit act.
    const version = 'v2026.6.0';
    writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();

    const runner = makeStubRunner();
    // No `commitPlan` key at all — this is the bare invocation an operator makes.
    const result = await releaseOpen({ version, projectRoot: testDir }, runner);

    // It takes the committed-plan path, so it reaches the push guard rather
    // than dispatching a run that would die 20 minutes later.
    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_INVALID_STATE);
    expect(dispatchOf(runner)).toBeUndefined();
  });

  it('REFUSES when the plan is committed locally but never pushed, and does not dispatch', async () => {
    const version = 'v2026.6.0';
    writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();

    const runner = makeStubRunner();
    const result = await releaseOpen({ version, projectRoot: testDir, commitPlan: true }, runner);

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_INVALID_STATE);
    expect(result.error.message).toContain('absent from origin/main');
    expect(result.error.fix).toContain('open a PR');
    // The point of the guard: the preflight is never paid for.
    expect(dispatchOf(runner)).toBeUndefined();
  });

  it('DISPATCHES with the hash when the plan is already on the dispatch branch', async () => {
    const version = 'v2026.6.0';
    const planPath = writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();
    // Put the exact bytes on origin/main before opening.
    execFileSync('git', ['-C', testDir, 'add', '-f', planPath]);
    execFileSync('git', ['-C', testDir, 'commit', '-q', '-m', 'chore(release): attach plan']);
    execFileSync('git', ['-C', testDir, 'push', '-q', 'origin', 'main']);

    const runner = makeStubRunner();
    const result = await releaseOpen({ version, projectRoot: testDir, commitPlan: true }, runner);

    expect(result.success).toBe(true);
    const dispatched = dispatchOf(runner);
    expect(dispatched).toBeDefined();
    expect(dispatched?.args.some((a) => a.startsWith('plan-blob-sha256='))).toBe(true);
  });

  it('T13825: --ref dispatches on the plan branch, verified there, with no local commit', async () => {
    const version = 'v2026.6.0';
    const planPath = writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();
    const planBranch = `release/plan-${version}`;
    execFileSync('git', ['-C', testDir, 'checkout', '-q', '-b', planBranch]);
    execFileSync('git', ['-C', testDir, 'add', '-f', planPath]);
    execFileSync('git', ['-C', testDir, 'commit', '-q', '-m', 'release: plan']);
    execFileSync('git', ['-C', testDir, 'push', '-q', 'origin', planBranch]);
    execFileSync('git', ['-C', testDir, 'checkout', '-q', 'main']);
    const mainHead = execFileSync('git', ['-C', testDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf-8',
    });

    const runner = makeStubRunner();
    const result = await releaseOpen({ version, projectRoot: testDir, ref: planBranch }, runner);

    expect(result.success).toBe(true);
    const dispatched = dispatchOf(runner);
    expect(dispatched?.args.slice(0, 5)).toEqual([
      'workflow',
      'run',
      'release-prepare.yml',
      '--ref',
      planBranch,
    ]);
    expect(dispatched?.args.some((a) => a.startsWith('plan-blob-sha256='))).toBe(true);
    // No local plan commit on the operator's branch.
    expect(execFileSync('git', ['-C', testDir, 'rev-parse', 'HEAD'], { encoding: 'utf-8' })).toBe(
      mainHead,
    );
  });

  it('REFUSES when origin holds a DIFFERENT plan, naming both hashes, and does not dispatch', async () => {
    const version = 'v2026.6.0';
    const planPath = writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();
    // Push a plan, then change the local copy so the two disagree.
    execFileSync('git', ['-C', testDir, 'add', '-f', planPath]);
    execFileSync('git', ['-C', testDir, 'commit', '-q', '-m', 'chore(release): attach plan']);
    execFileSync('git', ['-C', testDir, 'push', '-q', 'origin', 'main']);
    const drifted = makePlan(version);
    drifted.tasks[0].userFacingSummary = 'Drifted after the push';
    writePlanFile(version, drifted);

    const runner = makeStubRunner();
    const result = await releaseOpen({ version, projectRoot: testDir, commitPlan: true }, runner);

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_INVALID_STATE);
    expect(result.error.message).toContain('does not match the local plan');
    expect(result.error.message).toMatch(/remote sha256 [0-9a-f]{64}, local [0-9a-f]{64}/);
    expect(dispatchOf(runner)).toBeUndefined();
  });
});

// =============================================================================
// T13050 — --no-commit-plan dispatches the plan merged on the dispatch branch
// =============================================================================

describe('releaseOpen — T13050: --no-commit-plan verifies and forwards the merged plan', () => {
  it('reads the plan from origin/main when this checkout never pulled it, and dispatches its hash', async () => {
    const version = 'v2026.6.0';
    const planPath = writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    pushPlanAfterRemote(planPath);
    const merged = execFileSync('git', [
      '-C',
      testDir,
      'show',
      `origin/main:.cleo/release/${version}.plan.json`,
    ]);
    // The plan reached main through a PR; this checkout is behind it.
    execFileSync('git', ['-C', testDir, 'reset', '-q', '--hard', 'HEAD~1']);
    rmSync(planPath, { force: true });

    const runner = makeStubRunner();
    const result = await releaseOpen({ version, projectRoot: testDir, commitPlan: false }, runner);

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('unreachable');
    const sha = createHash('sha256').update(merged).digest('hex');
    expect(result.data.planBlobSha256).toBe(sha);
    expect(dispatchOf(runner)?.args).toContain(`plan-blob-sha256=${sha}`);
  });

  it('REFUSES when the plan is not on origin/main yet, and does not dispatch', async () => {
    const version = 'v2026.6.0';
    writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();

    const runner = makeStubRunner();
    const result = await releaseOpen({ version, projectRoot: testDir, commitPlan: false }, runner);

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_INVALID_STATE);
    expect(result.error.message).toContain(
      '--no-commit-plan dispatches the plan already on origin/main',
    );
    expect(result.error.fix).toContain('Merge the release-plan PR');
    expect(dispatchOf(runner)).toBeUndefined();
  });

  it('still refuses E_PLAN_NOT_FOUND when neither this checkout nor origin/main has the plan', async () => {
    writeWorkflowFile();
    await seedReleaseRow('v2026.6.0', 'planned');
    attachRemote();

    const runner = makeStubRunner();
    const result = await releaseOpen(
      { version: 'v2026.6.0', projectRoot: testDir, commitPlan: false },
      runner,
    );

    expect(result.success).toBe(false);
    if (result.success) throw new Error('unreachable');
    expect(result.error.code).toBe(E_PLAN_NOT_FOUND);
    expect(dispatchOf(runner)).toBeUndefined();
  });
});

// =============================================================================
// T14077 — a failed or cancelled recorded run is dispatched again
// =============================================================================

describe('releaseOpen — re-invocation over a recorded run (T14077)', () => {
  const dispatches = (runner: ReturnType<typeof makeStubRunner>): number =>
    runner.calls.filter((c) => c.args[0] === 'workflow' && c.args[1] === 'run').length;

  /** Open once (recording run 12345), then re-open while GitHub reports `state`. */
  async function reopen(state: { status: string; conclusion: string }) {
    const version = 'v2026.6.0';
    pushPlanAfterRemote(writePlanFile(version, makePlan(version)));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    const first = await releaseOpen(
      { version, projectRoot: testDir, commitPlan: false },
      makeStubRunner(),
    );
    expect(first.success).toBe(true);
    const runner = makeStubRunner({
      runViewResponse: JSON.stringify(state),
      runListResponse: JSON.stringify([
        { url: 'https://github.com/cleocode/cleo/actions/runs/67890', databaseId: 67890 },
      ]),
    });
    const second = await releaseOpen({ version, projectRoot: testDir, commitPlan: false }, runner);
    if (!second.success) throw new Error(`unexpected failure: ${second.error.message}`);
    expect(runner.calls).toContainEqual({
      cmd: 'gh',
      args: ['run', 'view', '12345', '--json', 'status,conclusion'],
    });
    return { data: second.data, dispatched: dispatches(runner) };
  }

  it.each([
    'failure',
    'cancelled',
  ])('a run that concluded %s is dispatched again, and says so', async (conclusion) => {
    const { data, dispatched } = await reopen({ status: 'completed', conclusion });
    expect(dispatched).toBe(1);
    expect(data.idempotent).toBeUndefined();
    expect(data.workflowRunUrl).toBe('https://github.com/cleocode/cleo/actions/runs/67890');
    expect(data.priorRun).toEqual({
      url: 'https://github.com/cleocode/cleo/actions/runs/12345',
      status: 'completed',
      conclusion,
      redispatched: true,
    });
  });

  it.each([
    { status: 'in_progress', conclusion: '' },
    { status: 'completed', conclusion: 'success' },
  ])('a run that is $status ($conclusion) stays idempotent and reports its state', async (state) => {
    const { data, dispatched } = await reopen(state);
    expect(dispatched).toBe(0);
    expect(data.idempotent).toBe(true);
    expect(data.workflowRunUrl).toBe('https://github.com/cleocode/cleo/actions/runs/12345');
    expect(data.priorRun).toEqual({
      url: 'https://github.com/cleocode/cleo/actions/runs/12345',
      status: state.status,
      conclusion: state.conclusion === '' ? null : state.conclusion,
      redispatched: false,
    });
  });
});

// =============================================================================
// T14250: a stable release needs a passing smoke of the dispatch head
// =============================================================================

describe('releaseOpen — release smoke gate (T14250)', () => {
  it('refuses a stable version without a passing smoke of the head, before dispatching', async () => {
    const version = 'v2026.6.0';
    const planPath = writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    pushPlanAfterRemote(planPath);
    const smokeDir = join(testDir, '.cleo', 'release-smoke');

    rmSync(smokeDir, { recursive: true, force: true });
    const missingRunner = makeStubRunner();
    const missing = await releaseOpen(
      { version, projectRoot: testDir, commitPlan: false },
      missingRunner,
    );
    expect(!missing.success && missing.error.code).toBe('E_RELEASE_SMOKE_MISSING');
    expect(!missing.success && missing.error.fix).toContain(`--sha ${SMOKE_HEAD}`);
    expect(dispatchOf(missingRunner)).toBeUndefined();

    writeSmokeReceipt(SMOKE_HEAD, false);
    const failedRunner = makeStubRunner();
    const failed = await releaseOpen(
      { version, projectRoot: testDir, commitPlan: false },
      failedRunner,
    );
    expect(!failed.success && failed.error.message).toContain('FAILED');
    expect(dispatchOf(failedRunner)).toBeUndefined();

    writeSmokeReceipt(SMOKE_HEAD, true);
    const passedRunner = makeStubRunner();
    const passed = await releaseOpen(
      { version, projectRoot: testDir, commitPlan: false },
      passedRunner,
    );
    expect(passed.success).toBe(true);
    expect(dispatchOf(passedRunner)).toBeDefined();
  });
});

// =============================================================================
// --watch bound (T14684)
// =============================================================================

describe('releaseOpen — --watch bound (T14684)', () => {
  async function openWithWatch(
    runner: ReturnType<typeof makeStubRunner>,
    watchTimeoutMs?: number,
  ): Promise<Awaited<ReturnType<typeof releaseOpen>>> {
    const version = 'v2026.6.0';
    const planPath = writePlanFile(version, makePlan(version));
    writeWorkflowFile();
    await seedReleaseRow(version, 'planned');
    attachRemote();
    pushPlan(planPath);
    return releaseOpen(
      { version, projectRoot: testDir, commitPlan: false, watch: true, watchTimeoutMs },
      runner,
    );
  }

  it('waits past 60s: the watch bound covers the release workflow, not the 60s default', async () => {
    const runner = makeStubRunner();
    const result = await openWithWatch(runner);

    expect(result.success).toBe(true);
    expect(runner.watchTimeouts).toEqual([RELEASE_WATCH_TIMEOUT_MS]);
    // release-prepare.yml's longest job chain is 93 minutes of job timeouts.
    expect(RELEASE_WATCH_TIMEOUT_MS).toBeGreaterThanOrEqual(93 * 60_000);
  });

  it('honours a caller-sized bound', async () => {
    const runner = makeStubRunner();
    await openWithWatch(runner, 5 * 60_000);
    expect(runner.watchTimeouts).toEqual([5 * 60_000]);
  });

  it('a hung watch is still bounded: the bound is finite and its kill does not fail the open', async () => {
    const runner = makeStubRunner({ watchThrows: new Error('spawnSync gh ETIMEDOUT') });
    const result = await openWithWatch(runner);

    expect(runner.watchTimeouts).toHaveLength(1);
    expect(Number.isFinite(runner.watchTimeouts[0])).toBe(true);
    expect(result.success).toBe(true);
    if (!result.success) throw new Error('unreachable');
    expect(result.data.watching).toBe(true);
    expect(result.data.workflowRunUrl).toContain('actions/runs/');
  });
});
