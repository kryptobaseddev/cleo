/**
 * Durable review records (T14925): a reviewer without a mailbox records a verdict with the head
 * it judged and the review file it wrote; the record and the file's bytes outlive the temp file
 * and the open store handle, and `checkPrReviews` lists the record without counting it.
 *
 * GitHub is a stub; the task store is a real temp store.
 *
 * @task T14925
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { closeDb } from '../../store/sqlite.js';
import { addReviewRecord, reviewRecordsFor } from '../review-record.js';
import { checkPrReviews, type ReviewDeps } from '../review-verdict.js';

const HEAD = 'c'.repeat(40);

let env: TestDbEnv;
let scratch: string;

beforeEach(async () => {
  vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
  env = await createTestDb();
  scratch = mkdtempSync(path.join(tmpdir(), 'review-record-'));
  await seedTasks(env.accessor, [
    {
      id: 'T001',
      title: 'list --limit',
      type: 'task',
      status: 'pending',
      priority: 'medium',
      createdAt: new Date().toISOString(),
    },
  ]);
});

afterEach(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await env.cleanup();
  vi.unstubAllEnvs();
});

describe('cleo review add (T14925)', () => {
  it('keeps the verdict, head and file after the temp file and the store handle are gone', async () => {
    await bindTestSession(env);
    const file = path.join(scratch, 'review.md');
    writeFileSync(file, 'AC1 met: list slices to the limit.\n');

    const record = await addReviewRecord(env.tempDir, {
      taskId: 'T001',
      prNumber: 7,
      verdict: 'met',
      headSha: HEAD.toUpperCase(),
      filePath: file,
    });
    expect(record).toMatchObject({
      taskId: 'T001',
      prNumber: 7,
      verdict: 'met',
      headSha: HEAD,
      reviewer: { agentId: 'agent-reviewer' },
    });

    // A reboot: the temp file is gone and the store is reopened from disk.
    rmSync(file);
    closeDb();

    const [stored] = await reviewRecordsFor(env.tempDir, 'T001', 7);
    expect(stored?.id).toBe(record.id);
    const held = await createAttachmentStore().get(record.file.sha256, env.tempDir);
    expect(held?.bytes.toString('utf8')).toBe('AC1 met: list slices to the limit.\n');

    const deps: ReviewDeps = {
      prHead: async () => HEAD,
      prDiff: async () => '',
      prMergeBase: async () => 'e'.repeat(40),
      prCommitMessages: async () => [],
    };
    const [check] = await checkPrReviews(env.tempDir, 7, ['T001'], { deps, record: false });
    expect(check?.records).toEqual([expect.objectContaining({ id: record.id, onHead: true })]);
    // Listed, never counted toward a merge.
    expect(check?.met).toEqual([]);
    expect(await reviewRecordsFor(env.tempDir, 'T001', 8)).toEqual([]);
  });

  it('refuses a head that is not a commit sha, an empty file, and a missing file', async () => {
    const file = path.join(scratch, 'empty.md');
    writeFileSync(file, '');
    const base = { taskId: 'T001', verdict: 'unmet' as const, filePath: file };
    await expect(addReviewRecord(env.tempDir, { ...base, headSha: 'main' })).rejects.toThrow(
      /not a commit sha/,
    );
    await expect(addReviewRecord(env.tempDir, { ...base, headSha: HEAD })).rejects.toThrow(
      /is empty/,
    );
    await expect(
      addReviewRecord(env.tempDir, { ...base, headSha: HEAD, filePath: `${file}.missing` }),
    ).rejects.toThrow(/could not be read/);
    expect(await reviewRecordsFor(env.tempDir, 'T001')).toEqual([]);
  });
});
