/**
 * Tests for memory quality feedback loop (quality-feedback.ts).
 *
 * Covers: trackMemoryUsage, correlateOutcomes, getMemoryQualityReport.
 *
 * @task T555
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureProjectScope, worktreeScope } from '../../project-scope.js';
import { typedAll, typedGet } from '../../store/typed-query.js';
import type { UsageLogRow } from '../quality-feedback.js';

let tempDir: string;
let cleoDir: string;

describe('Memory Quality Feedback', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-quality-feedback-'));
    cleoDir = join(tempDir, '.cleo');
    await mkdir(cleoDir, { recursive: true });
    process.env['CLEO_DIR'] = cleoDir;
  });

  afterEach(async () => {
    // Close DB handles so temp dir can be removed on Windows
    try {
      const { closeBrainDb } = await import('../../store/memory-sqlite.js');
      closeBrainDb();
    } catch {
      /* may not be loaded */
    }
    delete process.env['CLEO_DIR'];
    await Promise.race([
      rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
    ]);
  });

  // ==========================================================================
  // trackMemoryUsage
  // ==========================================================================

  describe('reportMemoryUsage', () => {
    const projectId = 'b4dc1054-2283-40e9-9adf-534bb17791be';
    let db: DatabaseSync;

    async function seedContext(root: string, identity: string, memoryId: string, taskId: string) {
      await mkdir(join(root, '.cleo'), { recursive: true });
      await writeFile(join(root, '.cleo', 'project-id'), `${identity}\n`);
      return worktreeScope.run(captureProjectScope(root, undefined), async () => {
        const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
        const { getBrainAccessor } = await import('../../store/memory-accessor.js');
        await getBrainDb(root);
        const native = getBrainNativeDb(root)!;
        const now = new Date().toISOString();
        const task = native.prepare(
          `INSERT INTO main.tasks_tasks (id, title, status, priority, type, parent_id, created_at, updated_at)
           VALUES (?, ?, 'pending', 'medium', ?, ?, ?, ?)`,
        );
        task.run('T1', 'Report fixture epic', 'epic', null, now, now);
        task.run(taskId, 'Apply sourced memory', 'task', 'T1', now, now);
        const accessor = await getBrainAccessor(root);
        await accessor.addObservation({
          id: memoryId,
          type: 'discovery',
          title: 'Explicit report fixture',
          narrative: 'Only a deliberate report establishes whether this memory was applied.',
          contentHash: memoryId,
          sourceType: 'agent',
        });
        return native;
      });
    }

    function usageCount(native: DatabaseSync): number {
      if (!native.prepare("SELECT 1 FROM sqlite_master WHERE name = 'brain_usage_log'").get())
        return 0;
      return Number(native.prepare('SELECT COUNT(*) AS n FROM brain_usage_log').get()?.n);
    }

    beforeEach(async () => {
      db = await seedContext(tempDir, projectId, 'O-explicit', 'T100');
    });

    describe('global source-bound explicit use', () => {
      let global: DatabaseSync;
      let memoryId: string;
      const base = { scope: 'global', taskId: 'T100' } as const;
      const otherId = 'cbd4d431-9c90-4461-b607-7661f641f849';
      beforeEach(async () => {
        const { _resetDualScopeDbCache, openDualScopeDb, getDualScopeNativeDb } = await import(
          '../../store/dual-scope-db.js'
        );
        const { observeGlobalBrain } = await import('../global-brain.js');
        vi.stubEnv('CLEO_HOME', join(tempDir, 'home'));
        _resetDualScopeDbCache('global');
        global = getDualScopeNativeDb(await openDualScopeDb('global'));
        expect(global.prepare('PRAGMA database_list').get()?.file).toContain(
          join('home', 'cleo.db'),
        );
        memoryId = (
          await observeGlobalBrain({
            type: 'lesson',
            title: 'Use the portable identity',
            text: 'Recover the linked origin for project receipts.',
          })
        ).id;
      });
      afterEach(async () => {
        const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
        _resetDualScopeDbCache('global');
        vi.unstubAllEnvs();
      });

      it.each([
        true,
        false,
      ])('persists used=%s across reopen, separates equal task IDs and deduplicates retries', async (used) => {
        const { reportMemoryUsage, getGlobalMemoryUsage } = await import('../quality-feedback.js');
        const { _resetDualScopeDbCache, openDualScopeDb, getDualScopeNativeDb } = await import(
          '../../store/dual-scope-db.js'
        );
        const report = { ...base, memoryId, used };
        const receipt = await reportMemoryUsage(tempDir, report);
        expect(receipt).toMatchObject({
          ...report,
          projectId,
          projectRoot: tempDir,
          outcome: 'unknown',
        });
        _resetDualScopeDbCache('global');
        expect(global.isOpen).toBe(false);
        global = getDualScopeNativeDb(await openDualScopeDb('global'));
        expect(global.prepare('SELECT * FROM brain_usage_log').get()).toMatchObject({
          id: receipt.usageId,
          entry_id: memoryId,
          task_id: projectId + ':T100',
          used: Number(used),
          outcome: 'unknown',
          uid: expect.any(String),
        });
        expect(await reportMemoryUsage(tempDir, report)).toEqual(receipt);
        const other = join(tempDir, 'other');
        await seedContext(other, otherId, 'O-foreign', 'T100');
        expect(await reportMemoryUsage(other, report)).toMatchObject({ projectId: otherId });
        expect(usageCount(global)).toBe(2);
        expect(usageCount(db)).toBe(0);
        await reportMemoryUsage(tempDir, { ...report, used: !used });
        expect(usageCount(global)).toBe(3);
        expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({
          projectId,
          reports: 1,
          used: Number(!used),
          unused: Number(used),
          knownOutcomes: 0,
          successful: 0,
          recordedRetrievals: 0,
        });
        expect(await getGlobalMemoryUsage(other)).toMatchObject({
          projectId: otherId,
          reports: 1,
          used: Number(used),
        });
      });

      it('keeps missing reports, explicit unused, unknown outcomes and dropped telemetry distinct', async () => {
        const { memoryFind, memoryFetch } = await import('../engine-compat.js');
        const { reportMemoryUsage, getGlobalMemoryUsage } = await import('../quality-feedback.js');
        expect(
          await memoryFind({ query: 'portable identity', lessons: true, compact: true }, tempDir),
        ).toMatchObject({
          success: true,
          data: { results: [{ id: memoryId, scope: 'global' }], globalRetrieval: 'recorded' },
        });
        expect(await memoryFetch({ ids: [memoryId, 'O-absent'] }, tempDir)).toMatchObject({
          success: true,
          data: { globalRetrieval: 'recorded' },
        });
        expect(global.prepare('SELECT query FROM brain_retrieval_log').all()).toEqual(
          Array(2).fill({ query: 'project:' + projectId }),
        );
        expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({
          recordedRetrievals: 2,
          distinctRetrieved: 1,
          unreportedRetrieved: 1,
          reports: 0,
          used: 0,
          unused: 0,
        });
        await reportMemoryUsage(tempDir, { ...base, memoryId, used: false });
        global.exec(
          'CREATE TRIGGER drop_log BEFORE INSERT ON brain_retrieval_log BEGIN SELECT RAISE(IGNORE); END',
        );
        expect(await memoryFind({ query: 'portable identity' }, tempDir)).toMatchObject({
          success: true,
          data: { globalRetrieval: 'unrecorded' },
        });
        expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({
          recordedRetrievals: 2,
          unreportedRetrieved: 0,
          reports: 1,
          unused: 1,
          used: 0,
          knownOutcomes: 0,
          successful: 0,
        });
      });

      it('global source-bound explicit use', async () => {
        const { reportMemoryUsage, getGlobalMemoryUsage } = await import('../quality-feedback.js');
        const { resolveStoreOwnerRoot } = await import('../../project-scope.js');
        const { memoryFetch } = await import('../engine-compat.js');
        const checkout = join(tempDir, 'linked');
        await mkdir(join(checkout, '.cleo'), { recursive: true });
        await mkdir(join(tempDir, '.git', 'worktrees', 'linked'), { recursive: true });
        await writeFile(join(tempDir, '.cleo', 'project-info.json'), JSON.stringify({ projectId }));
        await writeFile(
          join(checkout, '.git'),
          'gitdir: ' + join(tempDir, '.git', 'worktrees', 'linked') + '\n',
        );
        await writeFile(join(checkout, '.cleo', 'project-id'), otherId + '\n');
        expect(resolveStoreOwnerRoot(checkout)).toBe(tempDir);
        const report = { ...base, memoryId, used: true };
        await expect(reportMemoryUsage(checkout, report)).rejects.toThrow(/identity/);
        await expect(getGlobalMemoryUsage(checkout)).rejects.toThrow(/identity/);
        expect(await memoryFetch({ ids: [memoryId] }, checkout)).toMatchObject({
          success: true,
          data: { globalRetrieval: 'unrecorded' },
        });
        expect(usageCount(global)).toBe(0);
        await writeFile(join(checkout, '.cleo', 'project-id'), projectId + '\n');
        const receipt = await reportMemoryUsage(checkout, report);
        expect(receipt).toMatchObject({
          ...report,
          projectRoot: tempDir,
          projectId,
          outcome: 'unknown',
        });
        expect(
          global.prepare('SELECT task_id FROM brain_usage_log WHERE id=?').get(receipt.usageId),
        ).toEqual({ task_id: projectId + ':T100' });
      });

      it('does not credit a report made later in the same second as completion', async () => {
        const { reportMemoryUsage, getGlobalMemoryUsage, trackTaskMemoryOutcome } = await import(
          '../quality-feedback.js'
        );
        const clock = new Date('2026-12-18T12:00:00.800Z');
        db.exec(
          "UPDATE tasks_tasks SET status='done',pipeline_stage='contribution',completed_at='2026-12-18T12:00:00.100Z' WHERE id='T100'",
        );
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(clock);
          await reportMemoryUsage(tempDir, { ...base, memoryId, used: true });
          await trackTaskMemoryOutcome(tempDir, 'T100', 'success');
          expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({ used: 1, successful: 0 });
        } finally {
          vi.useRealTimers();
        }
      });

      it('associates a real merge-close completion without the CLI dispatch handler', async () => {
        const { reportMemoryUsage, getGlobalMemoryUsage } = await import('../quality-feedback.js');
        const { defaultMergeCloseDeps } = await import('../../tasks/merge-close.js');
        const { awaitBackgroundOps } = await import('../../store/background-ops.js');
        db.prepare("UPDATE tasks_tasks SET acceptance_json=? WHERE id='T100'").run(
          JSON.stringify(['persist the report', 'close via merge', 'recover the outcome']),
        );
        await reportMemoryUsage(tempDir, { ...base, memoryId, used: true });
        expect(await defaultMergeCloseDeps.complete(tempDir, 'T100', 321)).toEqual({ ok: true });
        await awaitBackgroundOps();
        expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({ used: 1, successful: 1 });
        await reportMemoryUsage(tempDir, { ...base, memoryId, used: false });
        expect(await defaultMergeCloseDeps.complete(tempDir, 'T100', 321)).toEqual({ ok: true });
        await awaitBackgroundOps();
        expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({ unused: 1, successful: 0 });
      });

      it('correlates only a committed completion with the latest positive report, without changing verification', async () => {
        const { getGlobalMemoryUsage, reportMemoryUsage, trackTaskMemoryOutcome } = await import(
          '../quality-feedback.js'
        );
        const report = { ...base, memoryId, used: true };
        const receipt = await reportMemoryUsage(tempDir, report);
        await trackTaskMemoryOutcome(tempDir, 'T100', 'success');
        expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({
          knownOutcomes: 0,
          successful: 0,
        });
        db.exec(
          "UPDATE tasks_tasks SET status='done',pipeline_stage='contribution',completed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='T100'",
        );
        await trackTaskMemoryOutcome(tempDir, 'T100', 'verified');
        expect(usageCount(global)).toBe(1);
        await trackTaskMemoryOutcome(tempDir, 'T100', 'success');
        await trackTaskMemoryOutcome(tempDir, 'T100', 'success');
        expect(await reportMemoryUsage(tempDir, report)).toEqual(receipt);
        expect(usageCount(global)).toBe(2);
        expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({
          reports: 1,
          used: 1,
          knownOutcomes: 1,
          successful: 1,
        });
        await reportMemoryUsage(tempDir, { ...report, used: false });
        await trackTaskMemoryOutcome(tempDir, 'T100', 'success');
        expect(await getGlobalMemoryUsage(tempDir)).toMatchObject({
          reports: 1,
          used: 0,
          unused: 1,
          knownOutcomes: 0,
          successful: 0,
        });
        expect(
          global.prepare('SELECT verified FROM brain_observations WHERE id=?').get(memoryId)
            ?.verified,
        ).toBe(0);
      });

      it('rejects absent records, invalid scope, forged context and a dropped write without minting a receipt', async () => {
        const { reportMemoryUsage } = await import('../quality-feedback.js');
        const valid = { ...base, memoryId, used: true };
        const original = global
          .prepare('SELECT * FROM brain_observations WHERE id=?')
          .get(memoryId);
        for (const invalid of [
          { memoryId: 'O-explicit' },
          { memoryId: 'O-absent' },
          { memoryId: 'T100' },
          { taskId: 'T999' },
          { scope: 'other' },
          { projectId: otherId },
          { outcome: 'success' },
        ]) {
          await expect(
            reportMemoryUsage(tempDir, { ...valid, ...invalid } as typeof valid),
          ).rejects.toThrow();
        }
        db.exec('BEGIN');
        try {
          await expect(reportMemoryUsage(tempDir, valid)).rejects.toThrow(/commit/);
        } finally {
          db.exec('ROLLBACK');
        }
        global.exec(
          'CREATE TRIGGER ignore_usage BEFORE INSERT ON brain_usage_log BEGIN SELECT RAISE(IGNORE); END',
        );
        await expect(reportMemoryUsage(tempDir, valid)).rejects.toThrow(/persist/);
        expect(usageCount(global)).toBe(0);
        expect(usageCount(db)).toBe(0);
        expect(global.prepare('SELECT * FROM brain_observations WHERE id=?').get(memoryId)).toEqual(
          original,
        );
      });
    });

    it.each([
      true,
      false,
    ])('persists a first used=%s report with a committed receipt and reopen readback', async (used) => {
      const { reportMemoryUsage } = await import('../quality-feedback.js');
      const { closeBrainDb, getBrainDb, getBrainNativeDb } = await import(
        '../../store/memory-sqlite.js'
      );
      expect(usageCount(db)).toBe(0);
      const receipt = await reportMemoryUsage(tempDir, {
        memoryId: 'O-explicit',
        taskId: 'T100',
        used,
      });
      expect(receipt).toEqual({
        usageId: expect.any(Number),
        projectId,
        projectRoot: tempDir,
        memoryId: 'O-explicit',
        taskId: 'T100',
        used,
        outcome: 'unknown',
        createdAt: expect.any(String),
      });
      expect(db.isTransaction).toBe(false);
      const independent = new DatabaseSync(join(cleoDir, 'cleo.db'), { readOnly: true });
      try {
        expect(
          typedGet<UsageLogRow>(
            independent.prepare('SELECT * FROM brain_usage_log WHERE id = ?'),
            receipt.usageId,
          ),
        ).toMatchObject({
          entry_id: receipt.memoryId,
          task_id: receipt.taskId,
          used: used ? 1 : 0,
          outcome: 'unknown',
          created_at: receipt.createdAt,
        });
      } finally {
        independent.close();
      }
      closeBrainDb();
      await getBrainDb(tempDir);
      expect(
        typedGet<UsageLogRow>(
          getBrainNativeDb(tempDir)!.prepare('SELECT * FROM brain_usage_log WHERE id = ?'),
          receipt.usageId,
        ),
      ).toMatchObject({
        entry_id: 'O-explicit',
        task_id: 'T100',
        used: used ? 1 : 0,
        outcome: 'unknown',
      });
    });

    it('accepts existing decisions, patterns and learnings without a prior usage report', async () => {
      const { reportMemoryUsage } = await import('../quality-feedback.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      const accessor = await getBrainAccessor(tempDir);
      await accessor.addDecision({
        id: 'D-explicit',
        type: 'architecture',
        decision: 'Reuse the writer',
        rationale: 'Honest receipts',
        confidence: 'high',
      });
      await accessor.addPattern({
        id: 'P-explicit',
        type: 'workflow',
        pattern: 'Read before editing',
        context: 'Reports',
        frequency: 1,
      });
      await accessor.addLearning({
        id: 'L-explicit',
        insight: 'A report is not a successful outcome',
        source: 'T100',
        confidence: 0.8,
        actionable: true,
      });
      for (const memoryId of ['D-explicit', 'P-explicit', 'L-explicit']) {
        await expect(
          reportMemoryUsage(tempDir, { memoryId, taskId: 'T100', used: true }),
        ).resolves.toMatchObject({ projectId, memoryId, outcome: 'unknown' });
      }
      expect(usageCount(db)).toBe(3);
    });

    // Check public numeric classes independently of the enum used by the writer.
    it.each([
      'T100',
      'T123:AC1',
      'T123.1',
      'T123#AC1',
      'T123-verify',
      't123',
      '',
      ' O-explicit ',
    ])('refuses invalid memory ID %s without a usage write', async (memoryId) => {
      const { reportMemoryUsage } = await import('../quality-feedback.js');
      await expect(
        reportMemoryUsage(tempDir, { memoryId, taskId: 'T100', used: true }),
      ).rejects.toMatchObject({ name: 'CleoError', code: 6 });
      expect(usageCount(db)).toBe(0);
    });

    it.each([
      ['T999', 4],
      ['T100.1', 6],
      ['T100:AC1', 6],
      ['', 6],
      ['T100 ', 6],
    ] as const)('refuses missing or malformed task %s without a usage write', async (taskId, code) => {
      const { reportMemoryUsage } = await import('../quality-feedback.js');
      await expect(
        reportMemoryUsage(tempDir, { memoryId: 'O-explicit', taskId, used: true }),
      ).rejects.toMatchObject({ name: 'CleoError', code });
      expect(usageCount(db)).toBe(0);
    });

    it('refuses malformed reports and invented outcomes before a usage write', async () => {
      const { reportMemoryUsage } = await import('../quality-feedback.js');
      await expect(
        reportMemoryUsage(tempDir, {
          memoryId: 'O-explicit',
          taskId: 'T100',
          // @ts-expect-error - exercise the untyped provider boundary.
          used: 'true',
        }),
      ).rejects.toMatchObject({ name: 'CleoError', code: 6 });
      await expect(
        reportMemoryUsage(tempDir, {
          memoryId: 'O-explicit',
          taskId: 'T100',
          used: true,
          // @ts-expect-error - an explicit report cannot supply a successful outcome.
          outcome: 'success',
        }),
      ).rejects.toMatchObject({ name: 'CleoError', code: 6 });
      // @ts-expect-error - null is malformed external input.
      await expect(reportMemoryUsage(tempDir, null)).rejects.toMatchObject({
        name: 'CleoError',
        code: 6,
      });
      expect(usageCount(db)).toBe(0);
    });

    it('refuses nonexistent and foreign memory/task records despite conflicting ambient pins', async () => {
      const { reportMemoryUsage } = await import('../quality-feedback.js');
      const foreign = join(tempDir, 'foreign');
      const other = await seedContext(
        foreign,
        '5527a086-2b59-4866-b798-2acc3f9121c2',
        'O-foreign',
        'T200',
      );
      process.env['CLEO_DIR'] = join(foreign, '.cleo');
      try {
        for (const report of [
          { memoryId: 'O-missing', taskId: 'T100', used: true },
          { memoryId: 'O-foreign', taskId: 'T100', used: true },
          { memoryId: 'O-explicit', taskId: 'T200', used: false },
          { memoryId: 'O-foreign', taskId: 'T200', used: true },
        ])
          await expect(reportMemoryUsage(tempDir, report)).rejects.toMatchObject({
            name: 'CleoError',
            code: 4,
          });
        expect(usageCount(db)).toBe(0);
        expect(usageCount(other)).toBe(0);
        await expect(
          reportMemoryUsage(tempDir, { memoryId: 'O-explicit', taskId: 'T100', used: false }),
        ).resolves.toMatchObject({ projectId, projectRoot: tempDir, used: false });
        expect(usageCount(db)).toBe(1);
        expect(usageCount(other)).toBe(0);
      } finally {
        process.env['CLEO_DIR'] = cleoDir;
      }
    });

    it('persists the validated input snapshot despite caller mutation during async work', async () => {
      const { reportMemoryUsage } = await import('../quality-feedback.js');
      const report = { memoryId: 'O-explicit', taskId: 'T100', used: false };
      const pending = reportMemoryUsage(tempDir, report);
      report.memoryId = 'T123:AC1';
      report.taskId = 'T999';
      report.used = true;
      await expect(pending).resolves.toMatchObject({
        memoryId: 'O-explicit',
        taskId: 'T100',
        used: false,
      });
      expect(usageCount(db)).toBe(1);
    });

    it('refuses invalid project identity and caller-owned transactions without a usage write', async () => {
      const { reportMemoryUsage } = await import('../quality-feedback.js');
      db.exec('BEGIN IMMEDIATE');
      try {
        await expect(
          reportMemoryUsage(tempDir, { memoryId: 'O-explicit', taskId: 'T100', used: true }),
        ).rejects.toMatchObject({
          name: 'CleoError',
          code: 6,
          message: expect.stringContaining('own its commit'),
        });
        expect(usageCount(db)).toBe(0);
      } finally {
        db.exec('ROLLBACK');
      }
      await rm(join(cleoDir, 'project-id'), { force: true });
      await rm(join(cleoDir, 'project.json'), { force: true });
      await expect(
        reportMemoryUsage(tempDir, { memoryId: 'O-explicit', taskId: 'T100', used: true }),
      ).rejects.toMatchObject({
        name: 'CleoError',
        code: 6,
        message: expect.stringContaining('project identity'),
      });
      expect(usageCount(db)).toBe(0);
    });

    it('propagates an injected SQLite writer failure while the legacy writer stays best effort', async () => {
      const { reportMemoryUsage, trackMemoryUsage } = await import('../quality-feedback.js');
      await trackMemoryUsage(tempDir, 'O-explicit', false, 'T100');
      db.exec('DELETE FROM brain_usage_log');
      db.exec(
        "CREATE TRIGGER reject_usage BEFORE INSERT ON brain_usage_log BEGIN SELECT RAISE(ABORT, 'injected usage writer failure'); END",
      );
      await expect(
        reportMemoryUsage(tempDir, { memoryId: 'O-explicit', taskId: 'T100', used: true }),
      ).rejects.toThrow('injected usage writer failure');
      expect(db.isTransaction).toBe(false);
      expect(usageCount(db)).toBe(0);
      await expect(trackMemoryUsage(tempDir, 'O-explicit', true, 'T100')).resolves.toBeUndefined();
      expect(usageCount(db)).toBe(0);
    });

    it('keeps retrieval and links unreported and respects a later explicit unused correction', async () => {
      const { reportMemoryUsage, trackTaskMemoryOutcome } = await import('../quality-feedback.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      const { logRetrieval } = await import('../retrieval/log-retrieval.js');
      await (await getBrainAccessor(tempDir)).addLink({
        memoryType: 'observation',
        memoryId: 'O-explicit',
        taskId: 'T100',
        linkType: 'applies_to',
      });
      await logRetrieval(tempDir, 'explicit report', ['O-explicit'], 'find');
      await trackTaskMemoryOutcome(tempDir, 'T100', 'verified');
      expect(usageCount(db)).toBe(0);
      await reportMemoryUsage(tempDir, { memoryId: 'O-explicit', taskId: 'T100', used: true });
      await reportMemoryUsage(tempDir, { memoryId: 'O-explicit', taskId: 'T100', used: false });
      await trackTaskMemoryOutcome(tempDir, 'T100', 'success');
      expect(
        typedAll<UsageLogRow>(db.prepare('SELECT * FROM brain_usage_log')).map((r) => [
          r.used,
          r.outcome,
        ]),
      ).toEqual([
        [1, 'unknown'],
        [0, 'unknown'],
      ]);
    });
  });

  describe('trackMemoryUsage', () => {
    it('should insert a usage log row without throwing', async () => {
      const { trackMemoryUsage } = await import('../quality-feedback.js');
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');

      // Initialise brain DB
      await getBrainDb(tempDir);

      await expect(
        trackMemoryUsage(tempDir, 'O-test001', true, 'T100', 'success'),
      ).resolves.toBeUndefined();

      const nativeDb = getBrainNativeDb(tempDir);
      expect(nativeDb).toBeTruthy();

      const rows = nativeDb!
        .prepare('SELECT * FROM brain_usage_log WHERE entry_id = ?')
        .all('O-test001') as Array<{ entry_id: string; used: number; outcome: string }>;

      expect(rows).toHaveLength(1);
      expect(rows[0].used).toBe(1);
      expect(rows[0].outcome).toBe('success');
    });

    it('should handle used=false and default outcome', async () => {
      const { trackMemoryUsage } = await import('../quality-feedback.js');
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');

      await getBrainDb(tempDir);
      await trackMemoryUsage(tempDir, 'O-test002', false);

      const nativeDb = getBrainNativeDb(tempDir);
      const rows = nativeDb!
        .prepare('SELECT * FROM brain_usage_log WHERE entry_id = ?')
        .all('O-test002') as Array<{ used: number; outcome: string }>;

      expect(rows[0].used).toBe(0);
      expect(rows[0].outcome).toBe('unknown');
    });

    it('should silently ignore empty memoryId', async () => {
      const { trackMemoryUsage } = await import('../quality-feedback.js');
      const { getBrainDb } = await import('../../store/memory-sqlite.js');
      await getBrainDb(tempDir);
      await expect(trackMemoryUsage(tempDir, '', true)).resolves.toBeUndefined();
    });

    it.each([
      'T1',
      ' T14759 ',
      'T994-verify',
      'T14759#AC1',
      'T123:AC1',
      'T123.1',
      't123',
    ])('ignores task-shaped memory ID %s without creating feedback', async (entryId) => {
      const { trackMemoryUsage } = await import('../quality-feedback.js');
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      await getBrainDb(tempDir);
      await trackMemoryUsage(tempDir, 'O-real-receipt', false);
      await trackMemoryUsage(tempDir, entryId, true, 'T14759', 'success');
      const rows = typedAll<UsageLogRow>(
        getBrainNativeDb(tempDir)!.prepare('SELECT * FROM brain_usage_log'),
      );
      expect(rows.map((row) => row.entry_id)).toEqual(['O-real-receipt']);
    });
  });

  describe('trackTaskMemoryOutcome', () => {
    it.each([
      'success',
      'verified',
    ] as const)('%s only correlates reported use of existing task-linked memory; retries are idempotent', async (outcome) => {
      const { trackMemoryUsage, trackTaskMemoryOutcome } = await import('../quality-feedback.js');
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');
      await getBrainDb(tempDir);
      const accessor = await getBrainAccessor(tempDir);
      await accessor.addDecision({
        id: 'D-used',
        type: 'architecture',
        decision: 'Use the existing store',
        rationale: 'Preserve project boundaries',
        confidence: 'high',
      });
      await accessor.addPattern({
        id: 'P-used',
        type: 'workflow',
        pattern: 'Inspect source before editing',
        context: 'Project maintenance',
        frequency: 1,
      });
      await accessor.addLearning({
        id: 'L-used',
        insight: 'Retrieval is not application',
        source: 'T100',
        confidence: 0.8,
        actionable: true,
      });
      for (const id of ['O-used', 'O-retrieved', 'O-unlinked', 'O-corrected', 'O-other-task']) {
        await accessor.addObservation({
          id,
          type: 'discovery',
          title: id,
          narrative: 'A sourced observation used to test lifecycle outcome correlation.',
          contentHash: id,
          sourceType: 'agent',
        });
      }
      for (const id of ['O-used', 'O-retrieved', 'O-missing', 'O-corrected', 'O-other-task']) {
        await accessor.addLink({
          memoryType: 'observation',
          memoryId: id,
          taskId: 'T100',
          linkType: 'applies_to',
        });
      }
      await accessor.addLink({
        memoryType: 'observation',
        memoryId: 'O-used',
        taskId: 'T100',
        linkType: 'informed_by',
      });
      for (const [memoryType, memoryId] of [
        ['decision', 'D-used'],
        ['pattern', 'P-used'],
        ['learning', 'L-used'],
      ] as const) {
        await accessor.addLink({ memoryType, memoryId, taskId: 'T100', linkType: 'applies_to' });
        await trackMemoryUsage(tempDir, memoryId, true, 'T100');
      }
      for (const id of ['O-used', 'O-unlinked', 'O-missing', 'O-corrected']) {
        await trackMemoryUsage(tempDir, id, true, 'T100');
      }
      await trackMemoryUsage(tempDir, 'O-corrected', false, 'T100');
      await trackMemoryUsage(tempDir, 'O-other-task', true, 'T200');
      const { logRetrieval } = await import('../retrieval/log-retrieval.js');
      await logRetrieval(tempDir, 'lifecycle evidence', ['O-retrieved'], 'find');

      await trackTaskMemoryOutcome(tempDir, 'T100', outcome);
      await trackTaskMemoryOutcome(tempDir, 'T100', outcome);
      const rows = typedAll<UsageLogRow>(
        getBrainNativeDb(tempDir)!.prepare('SELECT * FROM brain_usage_log WHERE outcome = ?'),
        outcome,
      );
      expect(rows.map((row) => row.entry_id).sort()).toEqual([
        'D-used',
        'L-used',
        'O-used',
        'P-used',
      ]);
      expect(rows.every((row) => row.task_id === 'T100' && row.used === 1)).toBe(true);
    });
  });

  // ==========================================================================
  // correlateOutcomes
  // ==========================================================================

  describe('correlateOutcomes', () => {
    it('should return zero counts when DB is empty', async () => {
      const { correlateOutcomes } = await import('../quality-feedback.js');
      const { getBrainDb } = await import('../../store/memory-sqlite.js');
      await getBrainDb(tempDir);

      const result = await correlateOutcomes(tempDir);
      expect(result.boosted).toBe(0);
      expect(result.penalized).toBe(0);
      expect(result.flaggedForPruning).toBe(0);
      expect(result.ranAt).toBeTruthy();
    });

    it('should boost quality score for entries used in successful tasks', async () => {
      const { trackMemoryUsage, correlateOutcomes } = await import('../quality-feedback.js');
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');

      await getBrainDb(tempDir);
      const accessor = await getBrainAccessor(tempDir);

      const { computeObservationQuality } = await import('../quality-scoring.js');
      const base = computeObservationQuality({
        text: 'Some observation text for boost test',
        title: 'Test boost observation',
        sourceConfidence: 'agent',
        memoryTier: 'short',
      });

      // Insert an observation with known quality score
      await accessor.addObservation({
        id: 'O-boost001',
        type: 'discovery',
        title: 'Test boost observation',
        narrative: 'Some observation text for boost test',
        contentHash: 'aabb001',
        project: null,
        sourceSessionId: null,
        sourceType: 'agent',
        agent: null,
        // T13059: seeded at its derived content score, so the change is the feedback alone
        qualityScore: base,
        createdAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
        memoryTier: 'short',
        memoryType: 'episodic',
        sourceConfidence: 'agent',
        verified: false,
      });

      // Record usage with success outcome
      await trackMemoryUsage(tempDir, 'O-boost001', true, 'T200', 'success');

      const result = await correlateOutcomes(tempDir);
      expect(result.boosted).toBeGreaterThanOrEqual(1);

      // Quality score should have increased
      const nativeDb = getBrainNativeDb();
      const row = nativeDb!
        .prepare('SELECT quality_score FROM brain_observations WHERE id = ?')
        .get('O-boost001') as { quality_score: number };

      expect(row.quality_score).toBeCloseTo(base + 0.05, 4);

      // T13059: the feedback is derived, not added again on a second run
      expect((await correlateOutcomes(tempDir)).boosted).toBe(0);
      const again = nativeDb!
        .prepare('SELECT quality_score FROM brain_observations WHERE id = ?')
        .get('O-boost001') as { quality_score: number };
      expect(again.quality_score).toBe(row.quality_score);
    });

    it('should penalise quality score for entries used in failed tasks', async () => {
      const { trackMemoryUsage, correlateOutcomes } = await import('../quality-feedback.js');
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');

      await getBrainDb(tempDir);
      const accessor = await getBrainAccessor(tempDir);

      const { computeObservationQuality } = await import('../quality-scoring.js');
      const base = computeObservationQuality({
        text: 'Some observation for penalty test',
        title: 'Test penalty observation',
        sourceConfidence: 'agent',
        memoryTier: 'short',
      });

      await accessor.addObservation({
        id: 'O-penalise001',
        type: 'discovery',
        title: 'Test penalty observation',
        narrative: 'Some observation for penalty test',
        contentHash: 'aabb002',
        project: null,
        sourceSessionId: null,
        sourceType: 'agent',
        agent: null,
        qualityScore: base,
        createdAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
        memoryTier: 'short',
        memoryType: 'episodic',
        sourceConfidence: 'agent',
        verified: false,
      });

      await trackMemoryUsage(tempDir, 'O-penalise001', true, 'T201', 'failure');

      const result = await correlateOutcomes(tempDir);
      expect(result.penalized).toBeGreaterThanOrEqual(1);

      const nativeDb = getBrainNativeDb();
      const row = nativeDb!
        .prepare('SELECT quality_score FROM brain_observations WHERE id = ?')
        .get('O-penalise001') as { quality_score: number };

      expect(row.quality_score).toBeCloseTo(base - 0.05, 4);
    });

    it('should clamp quality score between 0.0 and 1.0', async () => {
      const { trackMemoryUsage, correlateOutcomes } = await import('../quality-feedback.js');
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');

      await getBrainDb(tempDir);
      const accessor = await getBrainAccessor(tempDir);

      await accessor.addObservation({
        id: 'O-clamp001',
        type: 'discovery',
        title: 'Clamp test near 1.0',
        narrative: 'High quality score clamp test',
        contentHash: 'aabb003',
        project: null,
        sourceSessionId: null,
        sourceType: 'agent',
        agent: null,
        qualityScore: 0.99,
        createdAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
        memoryTier: 'short',
        memoryType: 'episodic',
        sourceConfidence: 'agent',
        verified: false,
      });

      await trackMemoryUsage(tempDir, 'O-clamp001', true, 'T202', 'success');

      await correlateOutcomes(tempDir);

      const nativeDb = getBrainNativeDb();
      const row = nativeDb!
        .prepare('SELECT quality_score FROM brain_observations WHERE id = ?')
        .get('O-clamp001') as { quality_score: number };

      expect(row.quality_score).toBeLessThanOrEqual(1.0);
    });

    it('should flag old zero-citation entries as prune_candidates', async () => {
      const { correlateOutcomes } = await import('../quality-feedback.js');
      const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');

      await getBrainDb(tempDir);
      const nativeDb = getBrainNativeDb(tempDir);
      const accessor = await getBrainAccessor(tempDir);

      // Insert observation with a very old date (35 days ago)
      const oldDate = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000)
        .toISOString()
        .replace('T', ' ')
        .slice(0, 19);

      await accessor.addObservation({
        id: 'O-stale001',
        type: 'discovery',
        title: 'Stale observation for pruning',
        narrative: 'This observation should be flagged for pruning',
        contentHash: 'aabb004',
        project: null,
        sourceSessionId: null,
        sourceType: 'agent',
        agent: null,
        qualityScore: 0.4,
        createdAt: oldDate,
        memoryTier: 'short',
        memoryType: 'episodic',
        sourceConfidence: 'agent',
        verified: false,
      });

      // Force created_at to old value (addObservation may overwrite with NOW)
      nativeDb!
        .prepare('UPDATE brain_observations SET created_at = ?, citation_count = 0 WHERE id = ?')
        .run(oldDate, 'O-stale001');

      const result = await correlateOutcomes(tempDir);
      expect(result.flaggedForPruning).toBeGreaterThanOrEqual(1);

      const row = nativeDb!
        .prepare('SELECT prune_candidate FROM brain_observations WHERE id = ?')
        .get('O-stale001') as { prune_candidate: number };
      expect(row.prune_candidate).toBe(1);
    });
  });

  // ==========================================================================
  // getMemoryQualityReport
  // ==========================================================================

  describe('getMemoryQualityReport', () => {
    it('should return zeroed report when DB is empty', async () => {
      const { getMemoryQualityReport } = await import('../quality-feedback.js');
      const { getBrainDb } = await import('../../store/memory-sqlite.js');
      await getBrainDb(tempDir);

      const report = await getMemoryQualityReport(tempDir);

      expect(report.totalRetrievals).toBe(0);
      expect(report.uniqueEntriesRetrieved).toBe(0);
      expect(report.usageRate).toBe(0);
      expect(report.topRetrieved).toHaveLength(0);
      expect(report.neverRetrieved).toHaveLength(0);
      expect(report.noiseRatio).toBe(0);
    });

    it('should compute quality distribution from existing entries', async () => {
      const { getMemoryQualityReport } = await import('../quality-feedback.js');
      const { getBrainDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');

      await getBrainDb(tempDir);
      const accessor = await getBrainAccessor(tempDir);
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

      // Insert one entry per quality bucket
      await accessor.addObservation({
        id: 'O-low001',
        type: 'discovery',
        title: 'Low quality entry',
        narrative: 'Low',
        contentHash: 'qq001',
        project: null,
        sourceSessionId: null,
        sourceType: 'agent',
        agent: null,
        qualityScore: 0.2,
        createdAt: now,
        memoryTier: 'short',
        memoryType: 'episodic',
        sourceConfidence: 'agent',
        verified: false,
      });

      await accessor.addObservation({
        id: 'O-med001',
        type: 'discovery',
        title: 'Medium quality entry',
        narrative: 'Medium',
        contentHash: 'qq002',
        project: null,
        sourceSessionId: null,
        sourceType: 'agent',
        agent: null,
        qualityScore: 0.5,
        createdAt: now,
        memoryTier: 'medium',
        memoryType: 'semantic',
        sourceConfidence: 'agent',
        verified: false,
      });

      await accessor.addObservation({
        id: 'O-high001',
        type: 'discovery',
        title: 'High quality entry',
        narrative: 'High',
        contentHash: 'qq003',
        project: null,
        sourceSessionId: null,
        sourceType: 'agent',
        agent: null,
        qualityScore: 0.9,
        createdAt: now,
        memoryTier: 'long',
        memoryType: 'procedural',
        sourceConfidence: 'owner',
        verified: true,
      });

      const report = await getMemoryQualityReport(tempDir);

      expect(report.qualityDistribution.low).toBeGreaterThanOrEqual(1);
      expect(report.qualityDistribution.medium).toBeGreaterThanOrEqual(1);
      expect(report.qualityDistribution.high).toBeGreaterThanOrEqual(1);
      expect(report.noiseRatio).toBeGreaterThan(0);
      expect(report.noiseRatio).toBeLessThan(1);
    });

    it('should list entries with zero citation_count in neverRetrieved', async () => {
      const { getMemoryQualityReport } = await import('../quality-feedback.js');
      const { getBrainDb } = await import('../../store/memory-sqlite.js');
      const { getBrainAccessor } = await import('../../store/memory-accessor.js');

      await getBrainDb(tempDir);
      const accessor = await getBrainAccessor(tempDir);
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

      await accessor.addObservation({
        id: 'O-zero001',
        type: 'discovery',
        title: 'Never retrieved entry',
        narrative: 'This was never retrieved',
        contentHash: 'qq010',
        project: null,
        sourceSessionId: null,
        sourceType: 'agent',
        agent: null,
        qualityScore: 0.4,
        createdAt: now,
        memoryTier: 'short',
        memoryType: 'episodic',
        sourceConfidence: 'agent',
        verified: false,
      });

      const report = await getMemoryQualityReport(tempDir);
      const found = report.neverRetrieved.find((e) => e.id === 'O-zero001');
      expect(found).toBeDefined();
      expect(found?.qualityScore).toBeCloseTo(0.4, 2);
    });

    it('should compute usageRate from brain_usage_log', async () => {
      const { trackMemoryUsage, getMemoryQualityReport } = await import('../quality-feedback.js');
      const { getBrainDb } = await import('../../store/memory-sqlite.js');

      await getBrainDb(tempDir);

      // 3 used, 1 not used → rate = 0.75
      await trackMemoryUsage(tempDir, 'O-r001', true);
      await trackMemoryUsage(tempDir, 'O-r002', true);
      await trackMemoryUsage(tempDir, 'O-r003', true);
      await trackMemoryUsage(tempDir, 'O-r004', false);

      const report = await getMemoryQualityReport(tempDir);
      expect(report.usageRate).toBeCloseTo(0.75, 2);
    });
  });
});
