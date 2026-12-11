/**
 * Closure waivers (T14812): an approved, audited waiver for the two blockers no
 * evidence can clear (`pr-unverified`, `ac-mapping-needed`), shaped after the
 * stuck tasks of a downstream project (pre-Actions merges; cancelled tasks;
 * a merged head with no recordable review verdict).
 *
 * @task T14812
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts';
import {
  GATE_EVIDENCE_REQUIREMENTS,
  parseEvidenceString,
} from '@cleocode/contracts/evidence-atom-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { resetDbState } from '../../store/sqlite.js';
import { addTask } from '../add.js';
import {
  blockerCodesClearedBy,
  CLOSURE_WAIVER_ACTION,
  closureWaiversOf,
  recordClosureWaiver,
  waivedGatesOf,
} from '../closure-waiver.js';
import { completeTask } from '../complete.js';

const ci = vi.hoisted(() => ({
  mode: 'real' as
    | 'real'
    | 'red'
    | 'wait'
    | 'missing'
    | 'missing-text-only'
    | 'head-missing-merge-failed'
    | 'head-missing-merge-pending',
}));
vi.mock('../complete-ci.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../complete-ci.js')>();
  return {
    ...actual,
    satisfyGatesFromMergedCi: async (
      ...args: Parameters<typeof actual.satisfyGatesFromMergedCi>
    ) =>
      ci.mode === 'red'
        ? { kind: 'ci-red' as const, reason: 'required check CI failed on the merge commit' }
        : ci.mode === 'wait'
          ? { kind: 'wait-for-ci' as const, reason: 'CI is still running' }
          : ci.mode === 'missing'
            ? {
                kind: 'ci-red' as const,
                requiredChecksMissing: true,
                reason:
                  'ci:41 does not hold: Cannot accept pr atom for PR #41 — required gates were not found on this PR.',
              }
            : ci.mode === 'missing-text-only'
              ? {
                  kind: 'ci-red' as const,
                  reason:
                    'ci:41 does not hold: Cannot accept pr atom for PR #41 — required gates were not found on this PR.',
                }
              : ci.mode === 'head-missing-merge-failed' || ci.mode === 'head-missing-merge-pending'
                ? {
                    kind: 'ci-red' as const,
                    // The real joined wording from pr-evidence (T13611): the head's
                    // not-found reason, then the merge commit's failed or pending one.
                    reason:
                      'ci:41 does not hold: Cannot accept pr atom for PR #41 — required gates were not found on this PR. ' +
                      (ci.mode === 'head-missing-merge-failed'
                        ? 'The merge commit aaaaaaaaaaaa does not prove it either: Required PR checks failed: CI (FAILURE).'
                        : 'The merge commit aaaaaaaaaaaa does not prove it either: Required PR checks are still pending: CI (IN_PROGRESS).'),
                  }
                : actual.satisfyGatesFromMergedCi(...args),
  };
});

const allBlockers = async (): Promise<string[]> => ['pr-unverified', 'ac-mapping-needed'];
const REASON = 'merged before CI existed; the owner confirmed the change shipped';

async function jsonl(path: string): Promise<Record<string, unknown>[]> {
  try {
    return (await readFile(path, 'utf8'))
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

describe('closure waivers (T14812)', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;

  async function seed(title: string, acceptance: string[] = []): Promise<string> {
    const result = await addTask(
      {
        title,
        description: `${title} — fixture for the closure waiver`,
        acceptance,
        forceDuplicate: true,
        skipContainmentInvariant: true,
      },
      env.tempDir,
      accessor,
    );
    return result.task.id;
  }

  async function verificationOn(): Promise<void> {
    await writeFile(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
        lifecycle: { mode: 'off' },
        verification: { enabled: true },
      }),
    );
  }

  beforeEach(async () => {
    env = await createTestDb();
    accessor = env.accessor;
    process.env['CLEO_DIR'] = env.cleoDir;
    process.env['CLEO_AGENT_ID'] = 'recorder-agent';
    ci.mode = 'real';
  });

  afterEach(async () => {
    delete process.env['CLEO_DIR'];
    delete process.env['CLEO_AGENT_ID'];
    resetDbState();
    await env.cleanup();
  });

  describe('recording', () => {
    it('refuses every gate but pr-unverified and ac-mapping-needed', async () => {
      const id = await seed('gate scope');
      for (const gate of ['testsPassed', 'implemented', 'dirty-tree', 'ci-red', '']) {
        await expect(
          recordClosureWaiver(
            { blockerCodes: allBlockers, taskId: id, gate, approvedBy: 'owner', reason: REASON },
            env.tempDir,
            accessor,
          ),
        ).rejects.toMatchObject({ code: ExitCode.VALIDATION_ERROR, details: { field: 'waive' } });
      }
      expect(closureWaiversOf((await accessor.loadSingleTask(id))!)).toEqual([]);
    });

    it('requires an approver and a reason of at least 20 characters', async () => {
      const id = await seed('required fields');
      await expect(
        recordClosureWaiver(
          {
            blockerCodes: allBlockers,
            taskId: id,
            gate: 'pr-unverified',
            approvedBy: '  ',
            reason: REASON,
          },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ details: { field: 'approvedBy' } });
      await expect(
        recordClosureWaiver(
          {
            blockerCodes: allBlockers,
            taskId: id,
            gate: 'pr-unverified',
            approvedBy: 'owner',
            reason: 'too short',
          },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ details: { field: 'reason' } });
      expect(await jsonl(join(env.tempDir, '.cleo', 'audit', 'closure-waiver.jsonl'))).toEqual([]);
    });

    it('refuses a missing task and a task that is already done', async () => {
      await expect(
        recordClosureWaiver(
          {
            blockerCodes: allBlockers,
            taskId: 'T99999',
            gate: 'pr-unverified',
            approvedBy: 'owner',
            reason: REASON,
          },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ code: ExitCode.NOT_FOUND });
      const id = await seed('done already');
      await completeTask({ taskId: id }, env.tempDir, accessor);
      await expect(
        recordClosureWaiver(
          {
            blockerCodes: allBlockers,
            taskId: id,
            gate: 'pr-unverified',
            approvedBy: 'owner',
            reason: REASON,
          },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ details: { field: 'taskId' } });
    });

    it('records who, why and when in the task, the audit file, the audit log and a note', async () => {
      const id = await seed('records everything');
      const at = new Date('2026-12-10T21:00:00.000Z');
      const { waiver, alreadyRecorded } = await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'Keaton',
          reason: REASON,
          now: () => at,
        },
        env.tempDir,
        accessor,
      );
      expect(alreadyRecorded).toBe(false);
      expect(waiver).toMatchObject({
        gate: 'pr-unverified',
        approvedBy: 'Keaton',
        reason: REASON,
        recordedBy: 'recorder-agent',
        recordedAt: '2026-12-10T21:00:00.000Z',
      });
      expect(waiver.id).toMatch(/^W-[a-z0-9]{12}$/);
      // the id is a valid waiver atom, and no gate counts that atom
      expect(parseEvidenceString(`waiver:${waiver.id}`)).toEqual([
        { kind: 'waiver', id: waiver.id },
      ]);
      expect(JSON.stringify(GATE_EVIDENCE_REQUIREMENTS)).not.toContain('waiver');

      const task = (await accessor.loadSingleTask(id))!;
      expect(closureWaiversOf(task)).toEqual([waiver]);
      expect(task.notes?.at(-1)).toMatch(
        new RegExp(`Closed by waiver ${waiver.id}: pr-unverified waived; approved by Keaton`),
      );
      expect(task.notes?.at(-1)).toContain(REASON);
      const [row] = await jsonl(join(env.tempDir, '.cleo', 'audit', 'closure-waiver.jsonl'));
      expect(row).toMatchObject({
        id: waiver.id,
        taskId: id,
        approvedBy: 'Keaton',
        gate: 'pr-unverified',
      });
      const logged = await accessor.queryAuditLog({
        taskIds: [id],
        actions: [CLOSURE_WAIVER_ACTION],
      });
      expect(logged).toHaveLength(1);
    });

    it('recording the same gate twice returns the first waiver and writes nothing', async () => {
      const id = await seed('idempotent');
      const first = await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'ac-mapping-needed',
          approvedBy: 'a',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      const again = await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'ac-mapping-needed',
          approvedBy: 'b',
          reason: REASON + ' (again)',
        },
        env.tempDir,
        accessor,
      );
      expect(again).toEqual({ waiver: first.waiver, alreadyRecorded: true });
      expect(await jsonl(join(env.tempDir, '.cleo', 'audit', 'closure-waiver.jsonl'))).toHaveLength(
        1,
      );
    });

    it('never touches project-context.json and sets no project-wide switch', async () => {
      const ctx = join(env.cleoDir, 'project-context.json');
      await writeFile(ctx, '{"testing":{"framework":"vitest"}}');
      const config = await readFile(join(env.cleoDir, 'config.json'), 'utf8');
      const id = await seed('no global switch');
      await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'owner',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      expect(await readFile(ctx, 'utf8')).toBe('{"testing":{"framework":"vitest"}}');
      expect(await readFile(join(env.cleoDir, 'config.json'), 'utf8')).toBe(config);
      // another task gets nothing from it
      const other = await seed('another task');
      expect(waivedGatesOf((await accessor.loadSingleTask(other))!).size).toBe(0);
    });

    it('a waiver clears only its own blocker codes', () => {
      expect([...blockerCodesClearedBy(new Set(['pr-unverified']))].sort()).toEqual([
        'gate-not-derivable',
        'pr-unverified',
      ]);
      expect([...blockerCodesClearedBy(new Set(['ac-mapping-needed']))]).toEqual([
        'ac-mapping-needed',
      ]);
      expect(blockerCodesClearedBy(new Set()).size).toBe(0);
    });
  });

  describe('pre-Actions task stuck at pr-unverified', () => {
    it('completes only after the waiver; the task says closed-by-waiver and implemented stays unproven', async () => {
      await verificationOn();
      const id = await seed('merged before Actions existed');
      // no CI, no verifiable PR: every evidence gate is missing
      await expect(completeTask({ taskId: id }, env.tempDir, accessor)).rejects.toMatchObject({
        message: expect.stringContaining('failed verification gates'),
      });

      const { waiver } = await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      const result = await completeTask({ taskId: id }, env.tempDir, accessor);
      expect(result.task.status).toBe('done');
      expect(result.task.verification?.closedByWaiver).toEqual([waiver]);
      // never counted as implemented
      expect(result.task.verification?.gates?.implemented).not.toBe(true);
      expect(result.task.verification?.passed).toBe(false);
      expect(
        result.task.notes?.some((n) => n.startsWith('Closed by waiver (not by evidence):')),
      ).toBe(true);
    });

    it('a waiver on another gate does not let the task complete', async () => {
      await verificationOn();
      const id = await seed('wrong gate waived');
      await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'ac-mapping-needed',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      await expect(completeTask({ taskId: id }, env.tempDir, accessor)).rejects.toMatchObject({
        message: expect.stringContaining('failed verification gates'),
      });
    });
  });

  describe('a waiver replaces only the PR evidence (T14812 review)', () => {
    it('red merged CI still refuses, waiver or not', async () => {
      await verificationOn();
      const id = await seed('red CI with a waiver');
      await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      ci.mode = 'red';
      await expect(completeTask({ taskId: id }, env.tempDir, accessor)).rejects.toMatchObject({
        message: expect.stringContaining('failed verification gates: testsPassed/qaPassed'),
      });
      ci.mode = 'wait';
      await expect(completeTask({ taskId: id }, env.tempDir, accessor)).rejects.toMatchObject({
        message: expect.stringContaining('waits for merged CI'),
      });
      expect((await accessor.loadSingleTask(id))!.status).not.toBe('done');
    });

    it('cleo done --pr closes through a pr-unverified waiver when the PR checks were never found (T14831)', async () => {
      await verificationOn();
      const id = await seed('pre-CI task closed with --pr');
      await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      ci.mode = 'missing';
      const result = await completeTask({ taskId: id, prNumber: 41 }, env.tempDir, accessor);
      expect(result.task.status).toBe('done');
    });

    it('without a waiver, checks that were never found still refuse (T14831)', async () => {
      await verificationOn();
      const id = await seed('pre-CI task without a waiver');
      ci.mode = 'missing';
      await expect(
        completeTask({ taskId: id, prNumber: 41 }, env.tempDir, accessor),
      ).rejects.toMatchObject({ message: expect.stringContaining('failed verification gates') });
    });

    it.each([
      'head-missing-merge-failed',
      'head-missing-merge-pending',
    ] as const)('a waiver does not cover a PR whose head checks were never found but whose merge commit is %s (T14831 review)', async (mode) => {
      await verificationOn();
      const id = await seed('head missing, merge commit not missing: ' + mode);
      await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      ci.mode = mode;
      await expect(
        completeTask({ taskId: id, prNumber: 41 }, env.tempDir, accessor),
      ).rejects.toMatchObject({ message: expect.stringContaining('failed verification gates') });
      expect((await accessor.loadSingleTask(id))!.status).not.toBe('done');
    });

    it('a reason that says the checks were never found is not enough without the structured flag (T14831 review)', async () => {
      await verificationOn();
      const id = await seed('not-found wording without the flag');
      await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      ci.mode = 'missing-text-only';
      await expect(
        completeTask({ taskId: id, prNumber: 41 }, env.tempDir, accessor),
      ).rejects.toMatchObject({ message: expect.stringContaining('failed verification gates') });
    });

    it('a waiver recorded for PR 41 does not close the task through --pr 42 (T14831 review)', async () => {
      await verificationOn();
      const id = await seed('waiver bound to PR 41');
      await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'Keaton',
          reason: REASON,
          prNumber: 41,
        },
        env.tempDir,
        accessor,
      );
      ci.mode = 'missing';
      await expect(
        completeTask({ taskId: id, prNumber: 42 }, env.tempDir, accessor),
      ).rejects.toMatchObject({ message: expect.stringContaining('failed verification gates') });
      expect((await accessor.loadSingleTask(id))!.status).not.toBe('done');
      const result = await completeTask({ taskId: id, prNumber: 41 }, env.tempDir, accessor);
      expect(result.task.status).toBe('done');
    });

    it('a required gate recorded as failed still refuses, waiver or not', async () => {
      await verificationOn();
      const id = await seed('failed gate with a waiver');
      const task = (await accessor.loadSingleTask(id))!;
      await accessor.updateTaskFields(id, {
        verificationJson: JSON.stringify({
          passed: false,
          round: 1,
          gates: { implemented: false },
          evidence: {},
          lastAgent: 'x',
          lastUpdated: null,
          failureLog: [
            {
              round: 1,
              agent: 'x',
              reason: 'Gate implemented set to false',
              timestamp: '2026-12-10T00:00:00.000Z',
            },
          ],
        }),
        updatedAt: new Date(Date.parse(task.updatedAt ?? task.createdAt) + 5).toISOString(),
      });
      await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      await expect(completeTask({ taskId: id }, env.tempDir, accessor)).rejects.toMatchObject({
        message: expect.stringContaining('failed verification gates: implemented'),
      });
      expect((await accessor.loadSingleTask(id))!.status).not.toBe('done');
    });

    it('refuses a waiver for a blocker the task does not have, and writes nothing', async () => {
      const id = await seed('no such blocker');
      await expect(
        recordClosureWaiver(
          {
            blockerCodes: async () => ['dirty-tree'],
            taskId: id,
            gate: 'pr-unverified',
            approvedBy: 'Keaton',
            reason: REASON,
          },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({
        code: ExitCode.VALIDATION_ERROR,
        details: { field: 'waive' },
        message: expect.stringContaining('has no pr-unverified blocker'),
      });
      expect(closureWaiversOf((await accessor.loadSingleTask(id))!)).toEqual([]);
      expect(await jsonl(join(env.tempDir, '.cleo', 'audit', 'closure-waiver.jsonl'))).toEqual([]);
    });

    it("reads the task's own done plan when no blockers are injected", async () => {
      const withCriteria = await seed('has unmapped criteria', [
        'First criterion',
        'Second criterion',
      ]);
      const bare = await seed('nothing to waive');
      const take = (taskId: string, gate: string) =>
        recordClosureWaiver(
          { taskId, gate, approvedBy: 'Keaton', reason: REASON },
          env.tempDir,
          accessor,
        );
      await expect(take(bare, 'pr-unverified')).rejects.toMatchObject({
        details: { field: 'waive' },
        message: expect.stringContaining('has no pr-unverified blocker'),
      });
      const { waiver } = await take(withCriteria, 'ac-mapping-needed');
      expect(waiver.gate).toBe('ac-mapping-needed');
    });

    it('refuses an approver who is the recording agent', async () => {
      const id = await seed('self-approval');
      await expect(
        recordClosureWaiver(
          {
            blockerCodes: allBlockers,
            taskId: id,
            gate: 'pr-unverified',
            approvedBy: ' Recorder-Agent ',
            reason: REASON,
          },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ details: { field: 'approvedBy' } });
      expect(closureWaiversOf((await accessor.loadSingleTask(id))!)).toEqual([]);
    });

    it('two concurrent recordings of one gate leave one waiver and one audit row', async () => {
      const id = await seed('racing waivers');
      const call = (who: string) =>
        recordClosureWaiver(
          {
            blockerCodes: allBlockers,
            taskId: id,
            gate: 'pr-unverified',
            approvedBy: who,
            reason: REASON,
          },
          env.tempDir,
          accessor,
        );
      const [a, b] = await Promise.all([call('Keaton'), call('Other')]);
      expect([a.alreadyRecorded, b.alreadyRecorded].sort()).toEqual([false, true]);
      expect(closureWaiversOf((await accessor.loadSingleTask(id))!)).toHaveLength(1);
      expect(await jsonl(join(env.tempDir, '.cleo', 'audit', 'closure-waiver.jsonl'))).toHaveLength(
        1,
      );
    });

    it('a failed task update leaves no audit row', async () => {
      const id = await seed('update fails');
      const failing = Object.create(accessor) as DataAccessor;
      failing.updateTaskFields = async () => {
        throw new Error('disk full');
      };
      await expect(
        recordClosureWaiver(
          {
            blockerCodes: allBlockers,
            taskId: id,
            gate: 'pr-unverified',
            approvedBy: 'Keaton',
            reason: REASON,
          },
          env.tempDir,
          failing,
        ),
      ).rejects.toThrow('disk full');
      expect(await jsonl(join(env.tempDir, '.cleo', 'audit', 'closure-waiver.jsonl'))).toEqual([]);
      expect(
        await accessor.queryAuditLog({ taskIds: [id], actions: [CLOSURE_WAIVER_ACTION] }),
      ).toHaveLength(0);
    });
  });

  describe('ac-mapping-needed (merged head with no recordable verdict, cancelled task)', () => {
    it('criteria with no evidence link block complete until the waiver; the AC audit row names the approver', async () => {
      const id = await seed('merged head, no verdict', ['First criterion', 'Second criterion']);
      await expect(completeTask({ taskId: id }, env.tempDir, accessor)).rejects.toMatchObject({
        code: ExitCode.AC_COVERAGE_INCOMPLETE,
      });
      const { waiver } = await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'ac-mapping-needed',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      const result = await completeTask({ taskId: id }, env.tempDir, accessor);
      expect(result.task.status).toBe('done');
      const [row] = await jsonl(join(env.tempDir, '.cleo', 'audit', 'ac-waiver.jsonl'));
      expect(row).toMatchObject({
        taskId: id,
        approvedBy: 'Keaton',
        closureWaiverId: waiver.id,
        waivedAliases: ['AC1', 'AC2'],
      });
    });

    it('a cancelled task keeps its cancellation kind and carries the waiver', async () => {
      const id = await seed('cancelled with unmapped criteria', ['Never built']);
      await accessor.updateTaskFields(id, {
        status: 'cancelled',
        cancellationKind: 'abandoned',
        cancellationReason: 'dropped',
        pipelineStage: 'cancelled',
      });
      const { waiver } = await recordClosureWaiver(
        {
          blockerCodes: allBlockers,
          taskId: id,
          gate: 'ac-mapping-needed',
          approvedBy: 'Keaton',
          reason: REASON,
        },
        env.tempDir,
        accessor,
      );
      const task = (await accessor.loadSingleTask(id))!;
      expect(task.status).toBe('cancelled');
      expect(closureWaiversOf(task)).toEqual([waiver]);
    });
  });

  describe('--approved-by on the existing --waive-ac', () => {
    it('is recorded in ac-waiver.jsonl and stays optional', async () => {
      const a = await seed('waive-ac with approver', ['Only criterion']);
      const [rowA] = await accessor.getAcRows(a);
      await completeTask(
        {
          taskId: a,
          waiveAc: rowA!.id,
          waiveReason: 'unverifiable here',
          waiveApprovedBy: ' Keaton ',
        },
        env.tempDir,
        accessor,
      );
      const b = await seed('waive-ac without approver', ['Only criterion']);
      const [rowB] = await accessor.getAcRows(b);
      await completeTask(
        { taskId: b, waiveAc: rowB!.id, waiveReason: 'unverifiable here' },
        env.tempDir,
        accessor,
      );
      const rows = await jsonl(join(env.tempDir, '.cleo', 'audit', 'ac-waiver.jsonl'));
      expect(rows[0]).toMatchObject({ taskId: a, approvedBy: 'Keaton' });
      expect(rows[1]?.['approvedBy']).toBeUndefined();
    });
  });
});
