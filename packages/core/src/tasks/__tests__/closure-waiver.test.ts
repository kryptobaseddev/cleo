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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
            { taskId: id, gate, approvedBy: 'owner', reason: REASON },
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
          { taskId: id, gate: 'pr-unverified', approvedBy: '  ', reason: REASON },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ details: { field: 'approvedBy' } });
      await expect(
        recordClosureWaiver(
          { taskId: id, gate: 'pr-unverified', approvedBy: 'owner', reason: 'too short' },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ details: { field: 'reason' } });
      expect(await jsonl(join(env.tempDir, '.cleo', 'audit', 'closure-waiver.jsonl'))).toEqual([]);
    });

    it('refuses a missing task and a task that is already done', async () => {
      await expect(
        recordClosureWaiver(
          { taskId: 'T99999', gate: 'pr-unverified', approvedBy: 'owner', reason: REASON },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ code: ExitCode.NOT_FOUND });
      const id = await seed('done already');
      await completeTask({ taskId: id }, env.tempDir, accessor);
      await expect(
        recordClosureWaiver(
          { taskId: id, gate: 'pr-unverified', approvedBy: 'owner', reason: REASON },
          env.tempDir,
          accessor,
        ),
      ).rejects.toMatchObject({ details: { field: 'taskId' } });
    });

    it('records who, why and when in the task, the audit file, the audit log and a note', async () => {
      const id = await seed('records everything');
      const at = new Date('2026-12-10T21:00:00.000Z');
      const { waiver, alreadyRecorded } = await recordClosureWaiver(
        { taskId: id, gate: 'pr-unverified', approvedBy: 'Keaton', reason: REASON, now: () => at },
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
        { taskId: id, gate: 'ac-mapping-needed', approvedBy: 'a', reason: REASON },
        env.tempDir,
        accessor,
      );
      const again = await recordClosureWaiver(
        { taskId: id, gate: 'ac-mapping-needed', approvedBy: 'b', reason: REASON + ' (again)' },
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
        { taskId: id, gate: 'pr-unverified', approvedBy: 'owner', reason: REASON },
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
        { taskId: id, gate: 'pr-unverified', approvedBy: 'Keaton', reason: REASON },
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
        { taskId: id, gate: 'ac-mapping-needed', approvedBy: 'Keaton', reason: REASON },
        env.tempDir,
        accessor,
      );
      await expect(completeTask({ taskId: id }, env.tempDir, accessor)).rejects.toMatchObject({
        message: expect.stringContaining('failed verification gates'),
      });
    });
  });

  describe('ac-mapping-needed (merged head with no recordable verdict, cancelled task)', () => {
    it('criteria with no evidence link block complete until the waiver; the AC audit row names the approver', async () => {
      const id = await seed('merged head, no verdict', ['First criterion', 'Second criterion']);
      await expect(completeTask({ taskId: id }, env.tempDir, accessor)).rejects.toMatchObject({
        code: ExitCode.AC_COVERAGE_INCOMPLETE,
      });
      const { waiver } = await recordClosureWaiver(
        { taskId: id, gate: 'ac-mapping-needed', approvedBy: 'Keaton', reason: REASON },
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
        { taskId: id, gate: 'ac-mapping-needed', approvedBy: 'Keaton', reason: REASON },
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
