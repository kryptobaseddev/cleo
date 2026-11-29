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
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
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

/** The disposal proof as prune runs it, with the digests CLEO holds for `wt`. */
async function prove(): Promise<ReturnType<typeof disposeWorktree>> {
  const lookup = await ingestedWorkerReports(project, [wt]);
  return disposeWorktree({
    worktreePath: wt,
    projectRoot: project,
    taskId: null,
    reason: 'test',
    exemptRegenerable: true,
    ingestedReportDigests: lookup(wt),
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
  // A finished worktree named for its task, detached at main's commit.
  wt = join(project, '.cleo-home', 'worktrees', 'T001');
  git(project, 'worktree', 'add', '-q', '--detach', wt, 'main');
  mkdirSync(join(wt, 'temp'));
  writeFileSync(join(wt, 'temp', 'cleo-worker-report.txt'), REPORT);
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
});
