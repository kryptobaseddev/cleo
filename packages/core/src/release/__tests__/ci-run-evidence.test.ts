/**
 * `ci-run:` evidence (T14149): a green repeat-run.yml run on the default
 * branch, cross-checked against its uploaded report, relevant to the task,
 * and containing the task's implemented commit. GitHub is injected; no network.
 *
 * @task T14149
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvidenceAtom, EvidenceValidationContext } from '@cleocode/contracts';
import { parseEvidenceString, validateEvidenceForGate } from '@cleocode/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  boundHeadGapReason,
  checkTaskEvidenceContext,
  implementedDiffPaths,
  pushRunDiffDriftReason,
} from '../../tasks/evidence.js';
import {
  type CiRunRecord,
  type RepeatReport,
  recheckCiRunAtom,
  resolveCiRunEvidenceAtom,
} from '../ci-run-evidence.js';

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
}

let repo: string;
let base: string;
let work: string;

beforeAll(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-ci-run-evidence-')));
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(repo, 'base.ts'), 'export const v = 0;\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
  base = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'work.ts'), 'export const v = 1;\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'T13047: work']);
  work = git(repo, ['rev-parse', 'HEAD']);
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

const roots = () => ({ storeRoot: repo, executionRoot: repo });

/** T13047 AC2's shape: 50 consecutive process-exit-no-hang runs. */
const TEST = 'packages/core/src/resources/__tests__/process-exit-no-hang.test.ts';
const RUN_ID = 40812345678;

const record = (over: Partial<CiRunRecord> = {}): CiRunRecord => ({
  path: '.github/workflows/repeat-run.yml',
  event: 'workflow_dispatch',
  headBranch: 'main',
  headSha: work,
  status: 'completed',
  conclusion: 'success',
  attempt: 1,
  displayTitle: `repeat-run ${TEST} x50`,
  defaultBranch: 'main',
  ...over,
});

const report = (over: Partial<RepeatReport> = {}): RepeatReport => ({
  test: TEST,
  runs: 50,
  sha: work,
  iterations: Array.from({ length: 50 }, (_, i) => ({
    run: i + 1,
    exitCode: 0,
    numPassedTests: 3,
    numFailedTests: 0,
  })),
  ...over,
});

const resolve = (
  run: CiRunRecord = record(),
  rep: RepeatReport | null = report(),
  opts: {
    changedPaths?: string[];
    committedPaths?: string[] | null;
    criteriaTexts?: string[];
    jobs?: Array<string | null>;
  } = {},
) =>
  resolveCiRunEvidenceAtom(RUN_ID, roots(), {
    taskId: 'T13047',
    changedPaths: opts.changedPaths ?? [TEST],
    // The implemented diff; the declared paths unless a test sets it apart.
    committedPaths:
      opts.committedPaths !== undefined ? opts.committedPaths : (opts.changedPaths ?? [TEST]),
    criteriaTexts: opts.criteriaTexts ?? [],
    fetchRun: () => run,
    fetchReport: () => rep,
    fetchJobConclusions: () => opts.jobs ?? ['success'],
  });

/** A code task whose change is `files`, with no criteria to link. */
const taskContext = (files: string[]): EvidenceValidationContext => ({
  task: { id: 'T13047', kind: 'work', labels: [], files, acceptance: [] },
  gates: ['testsPassed'],
  criteria: [],
});

describe('ci-run: atom parsing (T14149)', () => {
  it('parses ci-run:<runId> and refuses a non-integer id', () => {
    expect(parseEvidenceString(`ci-run:${RUN_ID}`)).toEqual([{ kind: 'ci-run', runId: RUN_ID }]);
    expect(() => parseEvidenceString('ci-run:abc')).toThrow(/positive integer run id/);
  });

  it('a repeat-run never satisfies testsPassed on its own (T14927: judged with the task)', () => {
    // The kind meets the gate's minimum since push runs of a workflow-only
    // change stand alone (T14927); a repeat-run alone is refused in context.
    const alone = validateEvidenceForGate('testsPassed', [{ kind: 'ci-run', runId: RUN_ID }]);
    expect(alone.ok).toBe(true);
    const repeat: EvidenceAtom = {
      kind: 'ci-run',
      runId: RUN_ID,
      headSha: work,
      test: TEST,
      runs: 50,
      attempt: 1,
      workflow: '.github/workflows/repeat-run.yml',
      taskId: 'T13047',
    };
    expect(checkTaskEvidenceContext(taskContext([TEST]), 'testsPassed', [repeat])).toMatch(
      /is a repeat-run: it links the criteria .* does not satisfy testsPassed on its own/,
    );
  });
});

describe('ci-run: validation (T14149)', () => {
  it("accepts T13047 AC2's shape: 50 green runs of the changed test on main", async () => {
    const r = await resolve();
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.ok && r.atom).toEqual({
      kind: 'ci-run',
      runId: RUN_ID,
      headSha: work,
      test: TEST,
      runs: 50,
      attempt: 1,
      workflow: '.github/workflows/repeat-run.yml',
      taskId: 'T13047',
    });
  });

  it('accepts a test file a linked criterion names, though the task did not change it', async () => {
    const r = await resolve(record(), report(), {
      changedPaths: ['packages/core/src/resources/exit.ts'],
      criteriaTexts: ['50 consecutive runs of process-exit-no-hang.test.ts pass'],
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('refuses a test the task did not change and no linked criterion names', async () => {
    const r = await resolve(record(), report(), {
      changedPaths: ['packages/core/src/resources/exit.ts'],
      criteriaTexts: ['the process exits without hanging'],
    });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.codeName).toBe('E_EVIDENCE_INSUFFICIENT');
    expect(!r.ok && r.reason).toMatch(/did not change and no criterion this write links/);
  });

  it('refuses a failed or cancelled run', async () => {
    for (const conclusion of ['failure', 'cancelled']) {
      const r = await resolve(record({ conclusion }));
      expect(r.ok, conclusion).toBe(false);
      expect(!r.ok && r.reason).toContain(`concluded ${conclusion}`);
    }
  });

  it('refuses a run dispatched on a branch other than the default branch', async () => {
    const r = await resolve(record({ headBranch: 'task/T13047' }));
    expect(!r.ok && r.reason).toMatch(/ran on task\/T13047, not the default branch main/);
  });

  it('refuses a run of another workflow, or one not started by workflow_dispatch', async () => {
    const other = await resolve(record({ path: '.github/workflows/ci.yml' }));
    expect(!other.ok && other.reason).toMatch(/is a run of \.github\/workflows\/ci\.yml/);
    const pushed = await resolve(record({ event: 'push' }));
    expect(!pushed.ok && pushed.reason).toMatch(/started by push/);
  });

  it('cross-checks the title against the uploaded report', async () => {
    const otherTest = await resolve(record(), report({ test: 'a.test.ts' }));
    expect(!otherTest.ok && otherTest.reason).toMatch(
      /report ran a\.test\.ts, but its title names/,
    );
    const fewer = await resolve(record(), report({ iterations: report().iterations.slice(0, 10) }));
    expect(!fewer.ok && fewer.reason).toMatch(/records 10 runs, not 50/);
    const otherSha = await resolve(record(), report({ sha: base }));
    expect(!otherSha.ok && otherSha.reason).toMatch(/not the run's commit/);
    const missing = await resolve(record(), null);
    expect(!missing.ok && missing.reason).toMatch(/no readable repeat-report artifact/);
  });

  it('refuses a report with a failing iteration', async () => {
    const iterations = report().iterations.map((i) =>
      i.run === 37 ? { ...i, exitCode: 1, numFailedTests: 1 } : i,
    );
    const r = await resolve(record(), report({ iterations }));
    expect(!r.ok && r.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
    expect(!r.ok && r.reason).toMatch(/run 37 of 50 did not pass/);
  });

  it("refuses a run whose commit does not contain the task's implemented commit", async () => {
    const task = {
      id: 'T13047',
      verification: {
        passed: false,
        round: 1,
        gates: {},
        lastAgent: null,
        lastUpdated: null,
        failureLog: [],
        evidence: {
          implemented: {
            atoms: [{ kind: 'commit' as const, sha: work }],
            capturedAt: '2026-10-29T00:00:00Z',
            capturedBy: 'test',
          },
        },
      },
    };
    const atom = (headSha: string): EvidenceAtom => ({
      kind: 'ci-run',
      runId: RUN_ID,
      headSha,
      test: TEST,
      runs: 50,
      attempt: 1,
      workflow: '.github/workflows/repeat-run.yml',
      taskId: 'T13047',
    });
    expect(await boundHeadGapReason(task, [atom(base)], repo)).toMatch(
      /does not contain T13047's implemented commit/,
    );
    expect(await boundHeadGapReason(task, [atom(work)], repo)).toBeNull();
  });
});

describe('ci-run: recheck at cleo complete (T14149)', () => {
  const recorded: Extract<EvidenceAtom, { kind: 'ci-run' }> = {
    kind: 'ci-run',
    runId: RUN_ID,
    headSha: 'f'.repeat(40),
    test: TEST,
    runs: 50,
    attempt: 1,
    workflow: '.github/workflows/repeat-run.yml',
    taskId: 'T13047',
  };

  it('stands while the latest attempt is still green on the same commit', () => {
    expect(recheckCiRunAtom(recorded, repo, () => record({ headSha: 'f'.repeat(40) }))).toEqual({
      ok: true,
    });
  });

  it('refuses a newer attempt that is not green', () => {
    const r = recheckCiRunAtom(recorded, repo, () =>
      record({ headSha: 'f'.repeat(40), attempt: 2, conclusion: 'failure' }),
    );
    expect(!r.ok && r.reason).toMatch(/attempt 2 concluded failure/);
  });
});

/**
 * T14927: a workflow-only change has no test to repeat; the changed
 * workflow's green push run on the default branch is its test.
 */
describe('ci-run: a green main push run of a changed workflow (T14927)', () => {
  const WORKFLOW = '.github/workflows/deploy.yml';
  const OTHER = '.github/workflows/nightly.yml';
  const push = (over: Partial<CiRunRecord> = {}): CiRunRecord =>
    record({ path: WORKFLOW, event: 'push', displayTitle: 'Merge pull request #9', ...over });
  const pushAtom = (workflow: string, changedPaths: string[] = [workflow]): EvidenceAtom => ({
    kind: 'ci-run',
    runId: RUN_ID,
    headSha: work,
    test: workflow,
    runs: 1,
    attempt: 1,
    workflow,
    event: 'push',
    changedPaths,
    taskId: 'T13047',
  });

  it('AC2: accepts it for a workflow-only change', async () => {
    const r = await resolve(push(), null, { changedPaths: [WORKFLOW] });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.ok && r.atom).toEqual(pushAtom(WORKFLOW));
  });

  it('refuses it when the change is not workflow-only', async () => {
    const r = await resolve(push(), null, { changedPaths: [WORKFLOW, 'src/deploy.ts'] });
    expect(!r.ok && r.codeName).toBe('E_EVIDENCE_INSUFFICIENT');
    expect(!r.ok && r.reason).toMatch(/stands only for a workflow-only change.*src\/deploy\.ts/);
  });

  it('refuses a push run of a workflow the task did not change', async () => {
    const r = await resolve(push(), null, { changedPaths: [OTHER] });
    expect(!r.ok && r.reason).toMatch(/deploy\.yml, which T13047 did not change/);
  });

  it('L1: refuses a push run whose every job was skipped, or that has no jobs', async () => {
    const skipped = await resolve(push(), null, {
      changedPaths: [WORKFLOW],
      jobs: ['skipped', 'skipped'],
    });
    expect(!skipped.ok && skipped.codeName).toBe('E_EVIDENCE_INSUFFICIENT');
    expect(!skipped.ok && skipped.reason).toMatch(/ran no job .*concluded skipped/);
    const none = await resolve(push(), null, { changedPaths: [WORKFLOW], jobs: [] });
    expect(!none.ok && none.reason).toMatch(/it has no jobs/);
  });

  it('refuses a red push run, or one off the default branch', async () => {
    const red = await resolve(push({ conclusion: 'failure' }), null, { changedPaths: [WORKFLOW] });
    expect(!red.ok && red.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
    const branch = await resolve(push({ headBranch: 'task/T13047' }), null, {
      changedPaths: [WORKFLOW],
    });
    expect(!branch.ok && branch.reason).toMatch(/not the default branch main/);
  });

  it('AC2: push runs of every changed workflow satisfy testsPassed on their own', () => {
    const atoms = parseEvidenceString(`ci-run:${RUN_ID}`);
    expect(validateEvidenceForGate('testsPassed', atoms).ok).toBe(true);
    const both = taskContext([WORKFLOW, OTHER]);
    const diff = [WORKFLOW, OTHER];
    expect(checkTaskEvidenceContext(both, 'testsPassed', [pushAtom(WORKFLOW, diff)])).toMatch(
      /none is recorded for \.github\/workflows\/nightly\.yml/,
    );
    expect(
      checkTaskEvidenceContext(both, 'testsPassed', [
        pushAtom(WORKFLOW, diff),
        pushAtom(OTHER, diff),
      ]),
    ).toBeNull();
    const { changedPaths: _unjudged, ...legacy } = pushAtom(WORKFLOW) as Extract<
      EvidenceAtom,
      { kind: 'ci-run' }
    >;
    expect(checkTaskEvidenceContext(both, 'testsPassed', [legacy])).toMatch(
      /recorded without the change's diff/,
    );
  });

  it('refuses a commit that also changed source but declared only its workflow (the diff decides)', async () => {
    // The bypass: src/x.ts and ci.yml in one commit, implemented recorded as
    // files:.github/workflows/ci.yml. The declared files are workflow-only;
    // the commit's diff is not.
    const CI = '.github/workflows/ci.yml';
    mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, CI), 'on: push\n');
    writeFileSync(join(repo, 'src', 'x.ts'), 'export const x = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'T13047: ci and source']);
    const sha = git(repo, ['rev-parse', 'HEAD']);
    const context: EvidenceValidationContext = {
      ...taskContext([CI]),
      task: {
        ...taskContext([CI]).task,
        verification: {
          passed: false,
          round: 1,
          gates: {},
          lastAgent: null,
          lastUpdated: null,
          failureLog: [],
          evidence: {
            implemented: {
              atoms: [{ kind: 'commit', sha, shortSha: sha.slice(0, 7) }],
              capturedAt: '2026-12-15T00:00:00Z',
              capturedBy: 'test',
            },
          },
        },
      },
    };
    const committed = await implementedDiffPaths(context, repo);
    expect(committed).toEqual([CI, 'src/x.ts']);
    const r = await resolve(push({ path: CI }), null, {
      changedPaths: [CI],
      committedPaths: committed,
    });
    expect(!r.ok && r.reason, JSON.stringify(r)).toMatch(
      /stands only for a workflow-only change.*also changes src\/x\.ts/,
    );
    // No implemented commit or PR recorded: nothing to judge, refused.
    expect(await implementedDiffPaths(taskContext([CI]), repo)).toBeNull();
    const none = await resolve(push({ path: CI }), null, {
      changedPaths: [CI],
      committedPaths: null,
    });
    expect(!none.ok && none.reason).toMatch(/record implemented with commit:<sha> or pr:<n> first/);
  });

  it('recheck holds the run to its workflow and event', () => {
    const atom = pushAtom(WORKFLOW) as Extract<EvidenceAtom, { kind: 'ci-run' }>;
    expect(recheckCiRunAtom(atom, repo, () => push())).toEqual({ ok: true });
    const r = recheckCiRunAtom(atom, repo, () => push({ attempt: 2, conclusion: 'failure' }));
    expect(!r.ok && r.reason).toMatch(/attempt 2 concluded failure/);
  });

  it('M2: at complete, a push run no longer stands once implemented gains a source commit', async () => {
    const DEPLOY = '.github/workflows/deploy.yml';
    mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(repo, DEPLOY), 'on: push # v2\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'T13047: deploy workflow']);
    const wf = git(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'src-late.ts'), 'export const late = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'T13047: later source']);
    const src = git(repo, ['rev-parse', 'HEAD']);
    const withCommits = (shas: string[]): EvidenceValidationContext => ({
      ...taskContext([DEPLOY]),
      task: {
        ...taskContext([DEPLOY]).task,
        verification: {
          passed: false,
          round: 1,
          gates: {},
          lastAgent: null,
          lastUpdated: null,
          failureLog: [],
          evidence: {
            implemented: {
              atoms: shas.map((sha) => ({
                kind: 'commit' as const,
                sha,
                shortSha: sha.slice(0, 7),
              })),
              capturedAt: '2026-12-15T00:00:00Z',
              capturedBy: 'test',
            },
          },
        },
      },
    });
    const run = pushAtom(DEPLOY, [DEPLOY]);
    // As verified: implemented was the workflow commit alone.
    expect(await pushRunDiffDriftReason(withCommits([wf]), [run], repo)).toBeNull();
    // implemented re-recorded later with a source commit: refused at complete.
    expect(await pushRunDiffDriftReason(withCommits([wf, src]), [run], repo)).toMatch(
      /now changes .*src-late\.ts.*not workflow-only\. Re-verify testsPassed/,
    );
  });
});
