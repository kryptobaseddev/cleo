/**
 * `cleo worktree preserve-reports` (T14694) end to end with real git, the
 * real attachment store and the real disposal proof: a worktree whose only
 * extra content is an un-ingested `temp/cleo-worker-report.txt` is kept until
 * the report is preserved, then disposable; a report changed after preserve,
 * or a `temp/` holding anything else, still keeps it.
 *
 * @task T14694
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { disposeWorktree } from '@cleocode/worktree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { ingestedWorkerReports } from '../in-use-probe.js';
import * as ownProject from '../own-project.js';
import { preserveWorkerReports } from '../preserve-reports.js';

const REPORT = 'Implementation complete. manifest:m1\nconclusion: done\nblocker: none\nproof: x\n';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

let env: TestDbEnv;
let project: string;
let wt: string;

/** A finished worktree named for `taskId`, detached at main, holding `report`. */
function reportWorktree(taskId: string, report: string): string {
  const path = join(project, '.cleo-home', 'worktrees', taskId);
  git(project, 'worktree', 'add', '-q', '--detach', path, 'main');
  mkdirSync(join(path, 'temp'));
  writeFileSync(join(path, 'temp', 'cleo-worker-report.txt'), report);
  return path;
}

/** The disposal proof as prune runs it, with the digests CLEO holds for `path`. */
async function prove(path: string = wt): Promise<ReturnType<typeof disposeWorktree>> {
  const lookup = await ingestedWorkerReports(project, [path]);
  return disposeWorktree({
    worktreePath: path,
    projectRoot: project,
    taskId: null,
    reason: 'test',
    exemptRegenerable: true,
    ingestedReportDigests: lookup(path),
    dryRun: true,
  });
}

beforeEach(async () => {
  env = await createTestDb();
  project = realpathSync(env.tempDir);
  vi.spyOn(ownProject, 'isOwnProjectStore').mockReturnValue(true);
  git(project, 'init', '-q', '-b', 'main');
  git(project, 'config', 'user.name', 'T');
  git(project, 'config', 'user.email', 't@e.x');
  writeFileSync(join(project, '.gitignore'), '.cleo/\n.cleo-home/\ntemp/\n');
  writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
  git(project, 'add', '.gitignore', 'a.ts');
  git(project, 'commit', '-q', '-m', 'init');
  // Done tasks are valid owners; T099 is never created.
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Worker task', status: 'done', priority: 'medium' },
    { id: 'T002', title: 'Twin task', status: 'done', priority: 'medium' },
  ]);
  wt = reportWorktree('T001', REPORT);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await env.cleanup();
});

describe('cleo worktree preserve-reports (T14694)', () => {
  it('preserves the report idempotently, then the proof treats the worktree as disposable', async () => {
    const digest = createHash('sha256').update(REPORT).digest('hex');
    expect((await prove()).keptReason).toBe(
      'not proven preserved: worker report not ingested by CLEO: temp',
    );

    // Dry run: reports what it would store, writes nothing.
    const dry = await preserveWorkerReports({ projectRoot: project, dryRun: true });
    expect(dry.success && dry.data).toMatchObject({ preservedCount: 1, dryRun: true });
    expect(await createAttachmentStore().listByOwner('task', 'T001', project)).toEqual([]);

    // Limited to other worktrees, it leaves this one alone.
    const other = await preserveWorkerReports({ projectRoot: project, paths: [] });
    expect(other.success && other.data.reports).toEqual([]);

    const run = await preserveWorkerReports({ projectRoot: project });
    expect(run.success && run.data.reports).toEqual([
      expect.objectContaining({
        worktreePath: wt,
        taskId: 'T001',
        status: 'preserved',
        sha256: digest,
        size: Buffer.byteLength(REPORT),
        attachmentId: expect.any(String),
      }),
    ]);
    // Idempotent: a second run stores nothing and adds no ref.
    const again = await preserveWorkerReports({ projectRoot: project });
    expect(again.success && again.data).toMatchObject({
      preservedCount: 0,
      alreadyPreservedCount: 1,
    });
    const held = await createAttachmentStore().listByOwner('task', 'T001', project);
    expect(held).toHaveLength(1);
    expect(held[0]?.refCount).toBe(1);

    const proof = await prove();
    expect(proof.keptReason).toBeUndefined();
    expect(proof.unpreserved).toBeUndefined();
    // Preserving never removed anything itself.
    expect(existsSync(join(wt, 'temp', 'cleo-worker-report.txt'))).toBe(true);
  });

  it('keeps the worktree when the report changed after it was preserved', async () => {
    await preserveWorkerReports({ projectRoot: project });
    writeFileSync(join(wt, 'temp', 'cleo-worker-report.txt'), `${REPORT}edited later\n`);
    expect((await prove()).keptReason).toBe(
      'not proven preserved: worker report not ingested by CLEO: temp',
    );
  });

  it('keeps the worktree when temp/ holds anything besides the preserved report', async () => {
    await preserveWorkerReports({ projectRoot: project });
    writeFileSync(join(wt, 'temp', 'notes.md'), 'only here\n');
    expect((await prove()).keptReason).toBe(
      'not proven preserved: ignored content not in the main checkout: temp',
    );
    rmSync(join(wt, 'temp', 'notes.md'));
    expect((await prove()).keptReason).toBeUndefined();
  });

  it('skips a worktree named for an unknown task and keeps it', async () => {
    const ghost = reportWorktree('T099', 'Implementation blocked.\n');
    const run = await preserveWorkerReports({ projectRoot: project });
    expect(run.success && run.data.reports.find((r) => r.worktreePath === ghost)).toMatchObject({
      taskId: 'T099',
      status: 'skipped',
      reason: 'unknown task',
    });
    expect(await createAttachmentStore().listByOwner('task', 'T099', project)).toEqual([]);
    expect((await prove(ghost)).keptReason).toBe(
      'not proven preserved: worker report not ingested by CLEO: temp',
    );
  });

  it('notes when identical bytes from another worktree already hold the shared row', async () => {
    const twin = reportWorktree('T002', REPORT);
    const run = await preserveWorkerReports({ projectRoot: project });
    const entries = run.success ? run.data.reports : [];
    const notes = entries.map((r) => r.note);
    expect(entries.map((r) => r.status)).toEqual(['preserved', 'preserved']);
    expect(notes.filter((n) => n !== undefined)).toHaveLength(1);
    expect(notes.find((n) => n !== undefined)).toContain('does not name this worktree');
    expect((await prove(twin)).keptReason).toBeUndefined();
    expect((await prove(wt)).keptReason).toBeUndefined();
  });
});
