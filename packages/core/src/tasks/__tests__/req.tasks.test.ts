/** Independent durability and validation oracles for typed requirement gates. */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AcceptanceGate, AcRow, Task } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CleoError } from '../../errors.js';
import { drainWarnings } from '../../output.js';
import { captureProjectScope, worktreeScope } from '../../project-scope.js';
import { _forceSystemdRunAvailable } from '../../resources/spawn-wrapper.js';
import { awaitBackgroundOps, createOperationExecutionContext } from '../../store/background-ops.js';
import { acceptanceOfRows } from '../../store/converters.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { closeDb, getNativeTasksDb } from '../../store/sqlite.js';
import { createSqliteDataAccessor } from '../../store/sqlite-data-accessor.js';
import { validateGateVerify } from '../../validation/engine-ops.js';
import { buildFreshAcRows } from '../ac-table.js';
import { splitCommandLine } from '../command-line.js';
import { previewTaskGates } from '../gate-preview.js';
import {
  buildGateCacheEntryBody,
  captureGateCacheState,
  evidenceCacheKeyPath,
  gateCacheEntryPath,
  readAllowCachedGates,
  sealGateCacheEntry,
} from '../gate-result-cache.js';
import {
  captureGateInputsHash,
  typedGateProofKey,
  validateTaskGateCompletion,
} from '../gate-runner.js';
import { parseGateJson, reqAdd, reqList, reqMigrate, reqReplace } from '../req.js';

function gate(req = 'PARTNER-121'): AcceptanceGate {
  return {
    kind: 'test',
    command: 'node',
    args: ['axiom-app/scripts/verify-partner-completion.mjs', '--task', 'T121'],
    expect: 'exit0',
    timeoutMs: 1_800_000,
    req,
    description: 'Task-specific harness must pass',
    advisory: false,
    cwd: '.',
    env: { REQUIREMENT_FIXTURE: 'literal | Unicode λ' },
    minCount: 1,
  };
}

function persisted(root: string, sql: string): string {
  const child = spawnSync(
    process.execPath,
    [
      '--max-old-space-size=128',
      '--input-type=module',
      '-e',
      `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      try { process.stdout.write(JSON.stringify(db.prepare(process.argv[2]).all())); }
      finally { db.close(); }
    `,
      join(root, '.cleo/cleo.db'),
      sql,
    ],
    {
      encoding: 'utf8',
      timeout: 10_000,
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, TMP: root, TEMP: root },
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  return child.stdout;
}

describe('typed requirement persistence', () => {
  let root: string;
  let accessor: DataAccessor;
  const original = ['Literal a|b', 'tests pass'];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cleo-requirement-'));
    await mkdir(join(root, '.cleo'));
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
    vi.stubEnv('CLEO_DISABLE_PROJECT_AUTOREGISTER', '1');
    accessor = await createSqliteDataAccessor(root);
    const task: Task = {
      id: 'T121',
      title: 'Requirement fixture',
      description: 'Synthetic typed requirement persistence fixture',
      status: 'pending',
      type: 'task',
      priority: 'medium',
      createdAt: '2026-09-20T00:00:00Z',
      acceptance: original,
    };
    await accessor.transaction(async (tx) => {
      await tx.upsertSingleTask(task);
      await tx.insertAcRows(buildFreshAcRows(task.id, original));
    });
  });

  afterEach(async () => {
    await awaitBackgroundOps();
    closeDb();
    vi.unstubAllEnvs();
    _forceSystemdRunAvailable(undefined);
    await rm(root, { recursive: true, force: true });
  });

  it('add and replace warn when merged CI can never prove the vitest gate (T16394)', async () => {
    const vitest = (req: string, ...tail: string[]): AcceptanceGate => ({
      kind: 'test',
      command: 'pnpm',
      args: ['exec', 'vitest', 'run', 'src/a.test.ts', ...tail],
      expect: 'pass',
      description: 'Named tests pass',
      req,
    });
    const warned = () =>
      (drainWarnings() ?? []).filter((w) => w.code === 'W_GATE_NOT_PROVABLE_BY_CI');
    warned();
    // Without evidence.ciSatisfies no merged CI stands in for a run.
    await reqAdd(root, 'T121', vitest('CI-1', '-t', 'one'), accessor);
    expect(warned()).toEqual([]);
    await writeFile(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { ciSatisfies: true } }),
    );
    await reqAdd(root, 'T121', vitest('CI-2'), accessor);
    await reqAdd(root, 'T121', gate(), accessor);
    expect(warned()).toEqual([]);
    await reqAdd(root, 'T121', vitest('CI-3', '-t', 'one'), accessor);
    await reqReplace(root, 'T121', 'CI-2', vitest('CI-2', '--config', 'x.ts'), { accessor });
    expect(warned().map((w) => w.message)).toEqual([
      expect.stringMatching(/"CI-3".*its argument "-t".*CI can prove "pnpm/),
      expect.stringMatching(/"CI-2".*its argument "--config"/),
    ]);
  });

  it('keeps a criterion the acceptance text lacks when it adds a gate (T16188)', async () => {
    await accessor.transaction((tx) =>
      tx.updateTaskFields('T121', { acceptanceJson: JSON.stringify(original.slice(1)) }),
    );
    const typed = gate();
    const { task } = await reqAdd(root, 'T121', typed, accessor);
    expect(task.acceptance).toEqual([...original, typed]);
    expect((await accessor.getAcRows('T121')).slice(0, 2).map((r) => r.text)).toEqual(original);
  });

  it('rebuilds the text from the rows and keeps what no row holds unless it was removed (T16188)', () => {
    const rows = [
      { text: 'tests pass', kind: 'text', sourceKey: 'text:1' },
      { text: 'Complete child T2: new title', kind: 'child_task', sourceKey: 'child:T2' },
    ] as const;
    const stored = ['never had a row', 'Complete child T2: old title', 'removed', 'tests pass'];
    expect(acceptanceOfRows(stored, rows, (item) => item === 'removed')).toEqual([
      'tests pass',
      'Complete child T2: new title',
      'never had a row',
    ]);
    const same = rows.map((r) => r.text);
    expect(acceptanceOfRows(same, rows)).toBe(same);
  });

  it('preserves every gate field, literal text and canonical AC projection in a fresh process', async () => {
    const typed = gate();
    await reqAdd(root, 'T121', typed, accessor);
    const stored = JSON.parse(
      persisted(root, "SELECT acceptance_json FROM tasks_tasks WHERE id='T121'"),
    );
    expect(JSON.parse(stored[0].acceptance_json)).toEqual([...original, typed]);
    const rows: Pick<AcRow, 'kind' | 'sourceKey' | 'text'>[] = JSON.parse(
      persisted(
        root,
        "SELECT kind,source_key AS sourceKey,text FROM tasks_task_acceptance_criteria WHERE task_id='T121' ORDER BY ordinal",
      ),
    );
    expect(rows.slice(0, 2).map((row) => row.text)).toEqual(original);
    expect(rows[2]!.kind).toBe('evidence_bound');
    expect(rows[2]!.sourceKey).toBe('evidence:PARTNER-121');
    expect(JSON.parse(rows[2]!.text)).toEqual(typed);
    expect(await reqList(root, 'T121', accessor)).toEqual({
      taskId: 'T121',
      gates: [
        { index: 2, req: typed.req, kind: 'test', description: typed.description, advisory: false },
      ],
    });
  });

  it('T14484: completion accepts a typed test gate the merge sweep proved by merged CI, and only that one', async () => {
    await writeFile(
      join(root, '.cleo/project-info.json'),
      JSON.stringify({ projectId: 'requirement-verifier', projectHash: 'fixture-path' }),
    );
    await reqAdd(root, 'T121', gate(), accessor);
    const task = (await accessor.loadSingleTask('T121'))!;
    const rows = await accessor.getAcRows('T121');
    const execution = createOperationExecutionContext(
      {
        projectId: 'requirement-verifier',
        projectRoot: root,
        actor: 'merge-close',
        operation: 'tasks.complete',
        idempotencyKey: 'complete-ci-proven',
      },
      { budgetMs: 10_000 },
    );
    const complete = () =>
      validateTaskGateCompletion(task, rows, { projectRoot: root, execution }, accessor);
    try {
      // No stored result: refused, inside and outside the sweep.
      await expect(complete()).rejects.toThrow(/no unique verified result/);
      const sweep = (proven: Map<number, string>) => ({
        ...captureProjectScope(root, undefined),
        typedGateCommit: 'a'.repeat(40),
        typedGateCiProven: proven,
      });
      await expect(
        // A proof of the same requirement for another task (a child completing in this scope) is not this task's.
        worktreeScope.run(sweep(new Map([['T122#PARTNER-121', 'child proof']])), complete),
      ).rejects.toThrow(/no unique verified result/);
      await expect(
        worktreeScope.run(sweep(new Map([['T121#PARTNER-121', 'a.test.ts: 3 passing']])), complete),
      ).resolves.toBeUndefined();
    } finally {
      execution.close();
    }
  });

  it.each([
    { ...gate(), kind: 'unrecognized' },
    { ...gate(), timeoutMs: -1 },
    { ...gate(), args: [23] },
    { ...gate(), unsupported: 'must not be silently dropped' },
    {
      kind: 'file',
      description: 'Nested key must not vanish',
      path: 'a',
      assertions: [{ type: 'exists', unsupported: true }],
    },
  ])('rejects invalid runtime gate input before any durable mutation: %j', async (input) => {
    const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
    const beforeRows = persisted(root, 'SELECT * FROM tasks_task_acceptance_criteria');
    const runtimeInput: AcceptanceGate = JSON.parse(JSON.stringify(input));
    await expect(reqAdd(root, 'T121', runtimeInput, accessor)).rejects.toThrow();
    expect(() => parseGateJson(JSON.stringify(input))).toThrow();
    expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
    expect(persisted(root, 'SELECT * FROM tasks_task_acceptance_criteria')).toBe(beforeRows);
  });

  describe('req replace (T12988)', () => {
    const relative = (req = 'PARTNER-121'): AcceptanceGate => ({
      kind: 'test',
      command: 'pnpm',
      args: ['--filter', 'app', 'exec', 'vitest', 'run', 'src/a.test.ts'],
      expect: 'pass',
      req,
      description: 'Task tests pass (repo-relative)',
      cwd: 'packages/app',
    });
    const rows = (): Array<Pick<AcRow, 'id' | 'ordinal' | 'text'>> =>
      JSON.parse(
        persisted(
          root,
          "SELECT id,ordinal,text FROM tasks_task_acceptance_criteria WHERE task_id='T121' ORDER BY ordinal",
        ),
      );

    it('replaces in place: same index, AC row id, ordinal and REQ-ID; history keeps the superseded gate', async () => {
      const old = gate();
      await reqAdd(root, 'T121', old, accessor);
      await reqAdd(root, 'T121', gate('OTHER-1'), accessor);
      const before = rows();
      const { req: _req, ...withoutReq } = relative();
      const out = await reqReplace(root, 'T121', 'PARTNER-121', withoutReq, { accessor });
      expect(out).toMatchObject({ req: 'PARTNER-121', index: 2, changed: true, superseded: old });
      const after = rows();
      expect(after.map((r) => [r.id, r.ordinal])).toEqual(before.map((r) => [r.id, r.ordinal]));
      expect(JSON.parse(after[2]!.text)).toEqual(relative());
      expect(after[3]!.text).toBe(before[3]!.text);
      const acceptance = JSON.parse(
        JSON.parse(persisted(root, "SELECT acceptance_json FROM tasks_tasks WHERE id='T121'"))[0]
          .acceptance_json,
      );
      expect(acceptance[2]).toEqual(relative());
      expect(acceptance[3]).toEqual(gate('OTHER-1'));
      const history: Array<{ ac_id: string; reason: string; previous_text: string }> = JSON.parse(
        persisted(
          root,
          'SELECT ac_id,reason,previous_text FROM tasks_task_acceptance_criteria_history',
        ),
      );
      expect(history).toEqual([
        { ac_id: before[2]!.id, reason: 'replace', previous_text: before[2]!.text },
      ]);
      const audit: Array<{ action: string; before_json: string }> = JSON.parse(
        persisted(
          root,
          "SELECT action,before_json FROM tasks_audit_log WHERE task_id='T121' AND action='req_replaced'",
        ),
      );
      expect(audit).toHaveLength(1);
      expect(JSON.parse(audit[0]!.before_json).gate).toEqual(old);
    });

    it('names the stored AC4 after an ordinal gap and keeps its history and stale evidence (T15785)', async () => {
      const { req: _req, ...old } = gate();
      await reqAdd(root, 'T121', old, accessor);
      const target = (await accessor.getAcRows('T121'))[2]!;
      expect(target.uid).toBeTruthy();
      await accessor.transaction(async (tx) => {
        // Removing an earlier criterion can leave AC4 third in the acceptance array.
        await tx.updateAcRows([{ ...target, ordinal: 4 }]);
        await tx.insertAcBindings([
          { id: 'proof', acId: target.id, evidenceAtomId: 'tool:test', bindingType: 'direct' },
        ]);
      });
      await reqAdd(root, 'T121', gate('OTHER-1'), accessor);
      const before = await accessor.getAcRows('T121');
      const next = relative('NEW-1');
      await expect(reqReplace(root, 'T121', 'AC3', next, { accessor })).rejects.toThrow(/AC3/);
      const out = await reqReplace(root, 'T121', 'AC4', next, { accessor });
      expect(out).toMatchObject({ index: 2, req: 'NEW-1', changed: true, superseded: old });
      expect(out.task.acceptance).toEqual([...original, next, gate('OTHER-1')]);
      const after = await accessor.getAcRows('T121');
      expect(after.filter((r) => r.ordinal !== 4)).toEqual(before.filter((r) => r.ordinal !== 4));
      const named = after[2]!;
      expect(named).toMatchObject({
        ordinal: 4,
        uid: target.uid,
        birthFp: target.birthFp,
        sourceKey: 'evidence:NEW-1',
      });
      expect(await accessor.getAcBindings([named.id])).toMatchObject([
        { id: 'proof', acId: named.id, stale: true },
      ]);
      expect(
        JSON.parse(
          persisted(
            root,
            'SELECT ac_uid,previous_text,reason FROM tasks_task_acceptance_criteria_history',
          ),
        ),
      ).toEqual([{ ac_uid: target.uid, previous_text: target.text, reason: 'replace' }]);
      expect((await reqReplace(root, 'T121', 'NEW-1', next, { accessor })).changed).toBe(false);
      expect((await reqReplace(root, 'T121', 'NEW-1', gate('NEW-1'), { accessor })).index).toBe(2);
    });

    it('refuses missing or occupied IDs, text, renames and reserved ordinals without a write', async () => {
      const { req: _req, ...unnamed } = gate();
      await reqAdd(root, 'T121', unnamed, accessor);
      await reqAdd(root, 'T121', gate('OTHER-1'), accessor);
      const before = await accessor.getAcRows('T121');
      for (const candidate of [unnamed, gate(''), gate('  '), gate('OTHER-1')]) {
        await expect(reqReplace(root, 'T121', 'AC3', candidate, { accessor })).rejects.toThrow(
          /REQ-ID/,
        );
      }
      for (const name of ['AC4', 'ac4', 'Ac03', 'AC0']) {
        await expect(reqAdd(root, 'T121', gate(name), accessor)).rejects.toThrow(/reserved/);
        await expect(reqReplace(root, 'T121', 'AC3', gate(name), { accessor })).rejects.toThrow(
          /reserved/,
        );
      }
      for (const selector of ['AC1', 'AC4']) {
        await expect(
          reqReplace(root, 'T121', selector, gate('NEW-1'), { accessor }),
        ).rejects.toThrow(/unnamed/);
      }
      expect(await accessor.getAcRows('T121')).toEqual(before);
      expect((await accessor.loadSingleTask('T121'))?.acceptance).toEqual([
        ...original,
        unnamed,
        gate('OTHER-1'),
      ]);
    });

    it('requires an explicit matching REQ-ID for a legacy name that shadows another AC', async () => {
      const { req: _req, ...unnamed } = gate();
      const task = (await accessor.loadSingleTask('T121'))!;
      const acceptance = [...original, gate('AC4'), unnamed];
      await accessor.transaction(async (tx) => {
        await tx.upsertSingleTask({ ...task, id: 'T122', acceptance });
        await tx.insertAcRows(buildFreshAcRows('T122', acceptance));
      });
      const before = await accessor.getAcRows('T122');
      for (const selector of ['AC4', 'ac4']) {
        for (const candidate of [unnamed, gate('NEW-1')]) {
          await expect(reqReplace(root, 'T122', selector, candidate, { accessor })).rejects.toThrow(
            /Ambiguous/,
          );
        }
      }
      expect(await accessor.getAcRows('T122')).toEqual(before);
      const out = await reqReplace(root, 'T122', 'AC4', relative('AC4'), { accessor });
      expect(out.index).toBe(2);
      expect(out.task.acceptance[3]).toEqual(unnamed);
    });

    it.each([
      ['HOOK-1035', 'test/hook-connection.test.ts', 12],
      ['SEAT-1036', 'test/identity-seat-epoch.test.ts', 8],
    ] as const)('repairs and runs the AgentMBX %s shell assignment at AC4', async (req, file, minCount) => {
      await verificationFixture('noop.mjs', 'process.exit(0);');
      await mkdir(join(root, 'test'));
      await writeFile(
        join(root, file),
        `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        for (let i = 0; i < ${minCount}; i++) {
          test('environment ' + i, () => assert.equal(process.env.AGENTMBX_DEV, '1'));
        }
      `,
      );
      const old = {
        kind: 'test',
        command: `AGENTMBX_DEV=1 node --test ${file}`,
        expect: 'pass',
        description: 'Verify recovery',
      } as const;
      await reqAdd(root, 'T121', old, accessor);
      const repaired = {
        ...old,
        req,
        command: 'node',
        args: [
          '--test',
          '--test-reporter=tap',
          '--test-concurrency=1',
          '--test-timeout=240000',
          '--test-force-exit',
          file,
        ],
        env: { AGENTMBX_DEV: '1' },
        minCount,
      };
      const out = await reqReplace(root, 'T121', 'ac4', repaired, { accessor });
      expect(out.superseded).toEqual(old);
      expect((await accessor.loadSingleTask('T121'))?.acceptance?.[3]).toEqual(repaired);
      const preview = await previewTaskGates(root, { taskId: 'T121', req });
      expect(preview.results).toMatchObject([{ req, result: 'pass' }]);
    });

    it('is a no-op for an identical gate', async () => {
      await reqAdd(root, 'T121', gate(), accessor);
      const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
      const out = await reqReplace(root, 'T121', 'PARTNER-121', gate(), { accessor });
      expect(out.changed).toBe(false);
      expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
    });

    it('refuses an unknown REQ-ID naming the known ones, and a gate naming another REQ-ID', async () => {
      await reqAdd(root, 'T121', gate(), accessor);
      const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
      await expect(
        reqReplace(root, 'T121', 'NOPE-1', relative('NOPE-1'), { accessor }),
      ).rejects.toThrow(/REQ-ID "NOPE-1" is not a gate on task T121/);
      await expect(
        reqReplace(root, 'T121', 'PARTNER-121', relative('OTHER-9'), { accessor }),
      ).rejects.toThrow(/names REQ-ID "OTHER-9", but it replaces "PARTNER-121"/);
      await expect(
        reqReplace(root, 'T121', 'PARTNER-121', { ...relative(), kind: 'nope' } as never, {
          accessor,
        }),
      ).rejects.toThrow(/schema validation/);
      expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
    });

    it('in a locked pipeline stage, refuses without --reason and records the reason with one', async () => {
      await reqAdd(root, 'T121', gate(), accessor);
      const task = await accessor.loadSingleTask('T121');
      if (!task) throw new Error('fixture task vanished');
      await accessor.transaction(async (tx) => {
        await tx.upsertSingleTask({ ...task, pipelineStage: 'implementation' });
      });
      const before = persisted(root, 'SELECT acceptance_json FROM tasks_tasks');
      await expect(
        reqReplace(root, 'T121', 'PARTNER-121', relative(), { accessor }),
      ).rejects.toThrow(/Acceptance criteria locked at stage implementation/);
      expect(persisted(root, 'SELECT acceptance_json FROM tasks_tasks')).toBe(before);
      const out = await reqReplace(root, 'T121', 'PARTNER-121', relative(), {
        accessor,
        reason: 'gate pointed at a removed worktree',
      });
      expect(out.changed).toBe(true);
      const audit: Array<{ details_json: string }> = JSON.parse(
        persisted(
          root,
          "SELECT details_json FROM tasks_audit_log WHERE task_id='T121' AND action='req_replaced'",
        ),
      );
      expect(JSON.parse(audit[0]!.details_json)).toMatchObject({
        reason: 'gate pointed at a removed worktree',
      });
    });
  });

  it('retains concurrent distinct appends and rejects a concurrent duplicate identity', async () => {
    await Promise.all([
      reqAdd(root, 'T121', gate('FIRST'), accessor),
      reqAdd(root, 'T121', gate('SECOND'), accessor),
    ]);
    expect((await reqList(root, 'T121', accessor)).gates.map((item) => item.req)).toEqual([
      'FIRST',
      'SECOND',
    ]);
    const attempts = await Promise.allSettled([
      reqAdd(root, 'T121', gate('SHARED'), accessor),
      reqAdd(root, 'T121', gate('SHARED'), accessor),
    ]);
    expect(attempts.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(
      persisted(
        root,
        "SELECT source_key FROM tasks_task_acceptance_criteria WHERE kind='evidence_bound' ORDER BY ordinal",
      ),
    ).toBe(
      JSON.stringify(
        ['FIRST', 'SECOND', 'SHARED'].map((req) => ({ source_key: `evidence:${req}` })),
      ),
    );
  });

  it('rolls task JSON and all AC rows back when the evidence row insertion fails', async () => {
    const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
    const beforeRows = persisted(root, 'SELECT * FROM tasks_task_acceptance_criteria');
    const native = getNativeTasksDb(root);
    expect(native).not.toBeNull();
    native?.exec(
      "CREATE TRIGGER reject_gate BEFORE INSERT ON tasks_task_acceptance_criteria WHEN NEW.kind='evidence_bound' BEGIN SELECT RAISE(ABORT,'requirement fault'); END",
    );
    await expect(reqAdd(root, 'T121', gate(), accessor)).rejects.toThrow();
    expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
    expect(persisted(root, 'SELECT * FROM tasks_task_acceptance_criteria')).toBe(beforeRows);
  });

  it('does not let an inner requirement savepoint escape an outer rollback', async () => {
    const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
    await expect(
      accessor.transaction(async () => {
        await reqAdd(root, 'T121', gate(), accessor);
        expect((await reqList(root, 'T121', accessor)).gates).toHaveLength(1);
        throw new Error('outer caller rejects operation');
      }),
    ).rejects.toThrow('outer caller rejects operation');
    expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
    expect((await reqList(root, 'T121', accessor)).gates).toEqual([]);
  });

  it('propagates a diagnostic read failure without starting a partial write', async () => {
    const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
    const read = vi
      .spyOn(accessor, 'loadSingleTask')
      .mockRejectedValueOnce(new Error('injected read failure'));
    try {
      await expect(reqAdd(root, 'T121', gate(), accessor)).rejects.toThrow('injected read failure');
    } finally {
      read.mockRestore();
    }
    expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
  });

  it('rejects a missing task and malformed JSON without creating a record', async () => {
    await expect(reqAdd(root, 'T404', gate(), accessor)).rejects.toThrow('Task not found: T404');
    expect(() => parseGateJson('{bad JSON')).toThrow('not valid JSON');
    expect(persisted(root, "SELECT id FROM tasks_tasks WHERE id='T404'")).toBe('[]');
  });

  describe('minCount test gate needs a countable reporter (T14526)', () => {
    const test = (
      command: string,
      req = 'TEST-1',
      args?: string[],
      description = 'tests pass',
    ): AcceptanceGate => ({
      kind: 'test',
      command,
      ...(args ? { args } : {}),
      expect: 'pass',
      minCount: 2,
      description,
      req,
    });
    const vitest =
      'pnpm exec vitest run packages/core/src/tasks/__tests__/done-plan.test.ts -t T14512';
    /** The refusal a write threw; any other outcome fails the test. */
    const refusalOf = async (write: Promise<object>): Promise<CleoError> => {
      try {
        await write;
      } catch (err) {
        if (err instanceof CleoError) return err;
        throw err;
      }
      throw new Error('expected the write to be refused');
    };
    /** The gate the refusal's fix names, read back the way a shell would split it. */
    const suggested = (refusal: CleoError): AcceptanceGate => {
      const fix = refusal.fix ?? '';
      const [flag, json] = splitCommandLine(fix.slice(fix.indexOf('--gate ')));
      expect(flag).toBe('--gate');
      return parseGateJson(json ?? '');
    };

    it('add and replace refuse a vitest command without --reporter=json, naming the corrected gate, and write nothing', async () => {
      await reqAdd(root, 'T121', gate(), accessor);
      const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
      const refusal = await refusalOf(reqAdd(root, 'T121', test(vitest), accessor));
      expect(refusal.message).toMatch(
        /minCount 2 cannot be proved: .*names no machine-readable reporter/,
      );
      expect(suggested(refusal)).toEqual(test(`${vitest} --reporter=json`));
      await expect(
        reqReplace(root, 'T121', 'PARTNER-121', test(vitest, 'PARTNER-121'), { accessor }),
      ).rejects.toThrow(/Add --reporter=json to the gate's command/);
      expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
    });

    it('judges the argv that runs: args replace an inline reporter, a quoted reporter counts', async () => {
      const bypass = test('pnpm exec vitest run --reporter=json', 'TEST-1', [
        'exec',
        'vitest',
        'run',
        'a.test.ts',
      ]);
      const refusal = await refusalOf(reqAdd(root, 'T121', bypass, accessor));
      expect(refusal.message).toContain('args (they replace');
      expect(suggested(refusal)).toEqual({
        ...bypass,
        args: ['exec', 'vitest', 'run', 'a.test.ts', '--reporter=json'],
      });
      await reqAdd(root, 'T121', test(`${vitest} "--reporter=json"`), accessor);
      expect((await reqList(root, 'T121', accessor)).gates.map((item) => item.req)).toEqual([
        'TEST-1',
      ]);
    });

    it('accepts a reporter in args, a gate without minCount, and opaque package scripts', async () => {
      await reqAdd(
        root,
        'T121',
        test('pnpm', 'TEST-2', ['exec', 'vitest', 'run', '--reporter', 'json']),
        accessor,
      );
      await reqAdd(
        root,
        'T121',
        { kind: 'test', command: vitest, expect: 'pass', description: 'tests pass', req: 'TEST-3' },
        accessor,
      );
      await reqAdd(root, 'T121', test('pnpm test', 'TEST-4'), accessor);
      await reqAdd(root, 'T121', test('pnpm run test:vitest', 'TEST-5'), accessor);
      expect((await reqList(root, 'T121', accessor)).gates.map((item) => item.req)).toEqual([
        'TEST-2',
        'TEST-3',
        'TEST-4',
        'TEST-5',
      ]);
    });

    it('names the runner the executable is, not a substring of a file name', async () => {
      const refusal = await refusalOf(
        reqAdd(root, 'T121', test('pnpm exec vitest run jest-compat.test.ts'), accessor),
      );
      expect(refusal.message).toContain('Add --reporter=json');
      expect(refusal.message).not.toContain('--json');
      const jest = await refusalOf(
        reqAdd(root, 'T121', test('npx jest vitest-compat.test.ts'), accessor),
      );
      expect(suggested(jest)).toEqual(test('npx jest vitest-compat.test.ts --json'));
    });

    it("quotes the suggested gate so a description with a ' survives the shell", async () => {
      const refusal = await refusalOf(
        reqAdd(root, 'T121', test(vitest, 'TEST-1', undefined, "Owner's tests"), accessor),
      );
      expect(suggested(refusal)).toEqual(
        test(`${vitest} --reporter=json`, 'TEST-1', undefined, "Owner's tests"),
      );
    });

    it('puts the node:test reporter beside --test, before the file arguments', async () => {
      const refusal = await refusalOf(
        reqAdd(root, 'T121', test('node --test a.test.js'), accessor),
      );
      expect(suggested(refusal)).toEqual(test('node --test --test-reporter=tap a.test.js'));
    });
  });

  describe('command gate cmd is one executable (T14155)', () => {
    const command = (cmd: string, req = 'CMD-1'): AcceptanceGate => ({
      kind: 'command',
      cmd,
      exitCode: 0,
      description: 'command exits 0',
      req,
    });

    it('add and replace refuse a cmd carrying its arguments, naming the split, and write nothing', async () => {
      await reqAdd(root, 'T121', gate(), accessor);
      const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
      const message =
        /cmd is one executable; put its arguments in args \(e\.g\. "cmd":"node","args":\["-e","0"\]\)/;
      await expect(reqAdd(root, 'T121', command('node -e 0'), accessor)).rejects.toThrow(message);
      await expect(
        reqReplace(root, 'T121', 'PARTNER-121', command('node -e 0', 'PARTNER-121'), { accessor }),
      ).rejects.toThrow(message);
      expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
    });

    it('accepts cmd plus args, and a cmd naming an existing executable whose path has a space', async () => {
      await mkdir(join(root, 'tool dir'));
      await writeFile(join(root, 'tool dir', 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await reqAdd(root, 'T121', { ...command('node'), args: ['-e', '0'] }, accessor);
      await reqAdd(root, 'T121', command('tool dir/run.sh', 'CMD-2'), accessor);
      expect((await reqList(root, 'T121', accessor)).gates.map((item) => item.req)).toEqual([
        'CMD-1',
        'CMD-2',
      ]);
    });

    it('reads and parses a stored legacy gate, and running it reports the fix instead of ENOENT', async () => {
      const legacy = command('node -e 0', 'LEGACY-1');
      // The same project seed verificationFixture writes; the gate preview needs it.
      await writeFile(
        join(root, '.cleo/project-info.json'),
        JSON.stringify({ projectId: 'requirement-verifier', projectHash: 'fixture-path' }),
      );
      await writeFile(
        join(root, '.cleo/config.json'),
        JSON.stringify({
          enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
          verification: { enabled: true, requiredGates: ['cleanupDone'] },
          lifecycle: { mode: 'off' },
        }),
      );
      expect(parseGateJson(JSON.stringify(legacy))).toEqual(legacy);
      const task = (await accessor.loadSingleTask('T121'))!;
      await accessor.transaction(async (tx) => {
        await tx.upsertSingleTask({ ...task, acceptance: [...original, legacy] });
      });
      const listed = (await reqList(root, 'T121', accessor)).gates;
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ req: 'LEGACY-1', kind: 'command' });
      expect((await accessor.loadSingleTask('T121'))!.acceptance).toContainEqual(legacy);
      const preview = await previewTaskGates(root, { taskId: 'T121' });
      expect(preview.results).toHaveLength(1);
      expect(preview.results[0]).toMatchObject({ req: 'LEGACY-1', result: 'error' });
      expect(preview.results[0]!.errorMessage).toContain(
        'cmd is one executable; put its arguments in args',
      );
      expect(preview.results[0]!.errorMessage).not.toContain('ENOENT');
    });

    it('migrate proposes the executable in cmd and its arguments in args', async () => {
      const command = 'pnpm run check returns exit 0';
      const task = (await accessor.loadSingleTask('T121'))!;
      await accessor.transaction(async (tx) => {
        await tx.upsertSingleTask({ ...task, acceptance: [command] });
      });
      const preview = await reqMigrate(root, 'T121', false, accessor);
      // The criteria the text no longer names are listed too (T16188).
      expect(preview.proposals.find((p) => p.original === command)?.proposed).toMatchObject({
        kind: 'command',
        cmd: 'pnpm',
        args: ['run', 'check'],
      });
    });
  });

  it('keeps migration preview read-only and preserves existing requirement identities on apply', async () => {
    await reqAdd(root, 'T121', gate('MIGRATED-001'), accessor);
    const before = persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks');
    const preview = await reqMigrate(root, 'T121', false, accessor);
    expect(preview.proposals.map((proposal) => proposal.reqId)).toEqual([
      'MIGRATED-002',
      'MIGRATED-003',
    ]);
    expect(persisted(root, 'SELECT acceptance_json,updated_at FROM tasks_tasks')).toBe(before);
    await reqMigrate(root, 'T121', true, accessor);
    expect((await reqList(root, 'T121', accessor)).gates.map((item) => item.req)).toEqual([
      'MIGRATED-002',
      'MIGRATED-003',
      'MIGRATED-001',
    ]);
  });
  async function verificationFixture(script: string, content?: string) {
    _forceSystemdRunAvailable(false);
    await writeFile(
      join(root, '.cleo/project-info.json'),
      JSON.stringify({ projectId: 'requirement-verifier', projectHash: 'fixture-path' }),
    );
    await writeFile(
      join(root, '.cleo/config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
        verification: { enabled: true, requiredGates: ['cleanupDone'] },
        lifecycle: { mode: 'off' },
      }),
    );
    if (content !== undefined) await writeFile(join(root, script), content);
    await reqAdd(
      root,
      'T121',
      {
        kind: 'test',
        command: process.execPath,
        args: [script],
        expect: 'exit0',
        req: 'VERIFY-121',
        description: 'Actual harness result',
        timeoutMs: 1800000,
      },
      accessor,
    );
  }

  /**
   * VidaPeps T2344: `--run-typed` validated and hashed a test-run report, then
   * the typed gate rewrote that same file, so the recorded hash named bytes
   * that no longer existed (T14056).
   */
  it('refuses a --run-typed write whose typed gate rewrote the test-run report it cites (T14056)', async () => {
    const reportPath = join(root, 'report.json');
    const counts = (passed: number) =>
      JSON.stringify({ total: passed, passed, failed: 0, skipped: 0 });
    await writeFile(reportPath, counts(1));
    const write = () =>
      validateGateVerify(root, {
        runTyped: true,
        taskId: 'T121',
        gate: 'cleanupDone',
        value: true,
        agent: 'implementer',
        evidence: `note:typed gate writes the report;test-run:${reportPath}`,
      });

    await verificationFixture(
      'rewrites-report.mjs',
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(reportPath)}, ${JSON.stringify(counts(2))});`,
    );
    const refused = await write();
    expect(refused.success).toBe(false);
    expect(!refused.success && refused.error.code).toBe('E_EVIDENCE_STALE');
    expect(!refused.success && refused.error.message).toContain(reportPath);
    expect(!refused.success && refused.error.message).toContain('cleo verify T121 --run');
    expect((await accessor.loadSingleTask('T121'))?.verification?.gates?.cleanupDone).not.toBe(
      true,
    );

    // The report the gate wrote is now on disk; a gate that leaves it alone records it.
    await writeFile(join(root, 'rewrites-report.mjs'), 'process.exit(0);');
    const recorded = await write();
    expect(recorded.success, recorded.success ? undefined : recorded.error.message).toBe(true);
    const stored = (await accessor.loadSingleTask('T121'))?.verification?.evidence?.cleanupDone;
    expect(stored?.atoms.find((atom) => atom.kind === 'test-run')).toMatchObject({
      sha256: createHash('sha256').update(counts(2)).digest('hex'),
    });
  });

  it('canonical verify runs the real harness and commits exact bound result plus receipt in a fresh process', async () => {
    await verificationFixture('verified.mjs', 'process.exit(0);');
    const result = await validateGateVerify(root, {
      // T13521: this test exercises typed-gate execution on the write.
      runTyped: true,
      taskId: 'T121',
      gate: 'cleanupDone',
      value: true,
      agent: 'implementer',
      evidence: 'note:explicit synthetic verification',
    });
    expect(result.success, result.success ? undefined : result.error.message).toBe(true);
    const loaded = await accessor.loadSingleTask('T121');
    expect(loaded?.verification?.gateResults?.[0]).toMatchObject({
      index: 2,
      req: 'VERIFY-121',
      result: 'pass',
      binding: { taskId: 'T121' },
    });
    const stored = JSON.parse(
      persisted(root, "SELECT verification_json FROM tasks_tasks WHERE id='T121'"),
    );
    expect(JSON.parse(stored[0].verification_json).gateResults).toEqual(
      loaded?.verification?.gateResults,
    );
    const logs = JSON.parse(
      persisted(
        root,
        "SELECT details_json FROM tasks_audit_log WHERE task_id='T121' AND action='gate.verify.typed'",
      ),
    );
    expect(
      logs,
      persisted(
        root,
        "SELECT action, task_id, details_json FROM audit_log WHERE action='gate.verify.typed'",
      ),
    ).toHaveLength(1);
    expect(JSON.parse(logs[0].details_json).verificationId).toBe(
      loaded?.verification?.gateResults?.[0]?.binding?.verificationId,
    );
    const rows = await accessor.getAcRows('T121');
    expect(
      (await accessor.getAcBindings([rows[2]!.id])).some(
        (entry) => entry.bindingType === 'satisfies',
      ),
    ).toBe(true);
  });

  describe('pnpm-symlinked interpreter scripts (T13527)', () => {
    /** node_modules/fakebin -> node_modules/.pnpm/fakebin@1.0.0/node_modules/fakebin, as pnpm links it. */
    async function pnpmLinkedBin(body: string): Promise<void> {
      const real = join(root, 'node_modules', '.pnpm', 'fakebin@1.0.0', 'node_modules', 'fakebin');
      await mkdir(real, { recursive: true });
      await writeFile(join(real, 'bin.mjs'), body);
      await symlink(real, join(root, 'node_modules', 'fakebin'), 'dir');
    }
    const write = () =>
      validateGateVerify(root, {
        taskId: 'T121',
        gate: 'cleanupDone',
        value: true,
        agent: 'implementer',
        evidence: 'note:explicit synthetic verification',
        // T13521: these exercise execution, which a write now does only on request.
        runTyped: true,
      });

    it("a typed gate running node node_modules/<pkg>/bin through pnpm's link executes and passes", async () => {
      await verificationFixture('verified.mjs', 'process.exit(0);');
      await pnpmLinkedBin('process.exit(0);');
      await reqAdd(
        root,
        'T121',
        {
          kind: 'test',
          command: process.execPath,
          args: ['node_modules/fakebin/bin.mjs'],
          expect: 'exit0',
          req: 'PNPM-1',
          description: 'pnpm-linked harness',
        },
        accessor,
      );
      const result = await write();
      expect(result.success, result.success ? undefined : result.error.message).toBe(true);
      const stored = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
      const pnpm = stored.find((r) => r.req === 'PNPM-1');
      expect(pnpm?.result, pnpm?.errorMessage).toBe('pass');
      // Captured at its real path inside the project's virtual store.
      expect(pnpm?.binding?.artifacts.map((a) => a.path)).toContain(
        join(root, 'node_modules', '.pnpm', 'fakebin@1.0.0', 'node_modules', 'fakebin', 'bin.mjs'),
      );
    });

    it('a genuinely ambiguous symlink parent fails that gate alone; the other gates still run', async () => {
      await verificationFixture('verified.mjs', 'process.exit(0);');
      await mkdir(join(root, 'realdir'), { recursive: true });
      await writeFile(join(root, 'realdir', 'h.mjs'), 'process.exit(0);');
      await symlink(join(root, 'realdir'), join(root, 'linkdir'), 'dir');
      await reqAdd(
        root,
        'T121',
        {
          kind: 'test',
          command: process.execPath,
          args: ['linkdir/h.mjs'],
          expect: 'exit0',
          req: 'LINK-1',
          description: 'redirected harness',
        },
        accessor,
      );
      const result = await write();
      expect(result.success, result.success ? undefined : result.error.message).toBe(true);
      const stored = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
      expect(stored.find((r) => r.req === 'VERIFY-121')?.result).toBe('pass');
      const linked = stored.find((r) => r.req === 'LINK-1');
      expect(linked?.result).toBe('error');
      expect(linked?.errorMessage).toMatch(
        /inputs could not be captured: .*ambiguous symlink parent/,
      );
    });
  });

  it('canonical verify records missing harness as unmet instead of green generic evidence', async () => {
    await verificationFixture('not-present.mjs');
    const result = await validateGateVerify(root, {
      // T13521: this test exercises typed-gate execution on the write.
      runTyped: true,
      taskId: 'T121',
      gate: 'cleanupDone',
      value: true,
      agent: 'implementer',
      evidence: 'note:explicit synthetic verification',
    });
    expect(result.success, result.success ? undefined : result.error.message).toBe(true);
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.passed).toBe(false);
    const loaded = await accessor.loadSingleTask('T121');
    expect(loaded?.verification?.gateResults?.[0]).toMatchObject({
      req: 'VERIFY-121',
      result: 'fail',
    });
    const rows = await accessor.getAcRows('T121');
    expect(await accessor.getAcBindings([rows[2]!.id])).toEqual([]);
  });
  it('canonical verify rolls results and bindings back if mandatory receipt insertion fails', async () => {
    await verificationFixture('verified.mjs', 'process.exit(0);');
    const before = persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks');
    const beforeBindings = persisted(root, 'SELECT * FROM tasks_evidence_ac_bindings');
    const native = getNativeTasksDb(root);
    expect(native).not.toBeNull();
    native!.exec(
      "CREATE TRIGGER reject_typed_receipt BEFORE INSERT ON tasks_audit_log WHEN NEW.action='gate.verify.typed' BEGIN SELECT RAISE(ABORT,'typed receipt fault'); END",
    );
    const result = await validateGateVerify(root, {
      // T13521: this test exercises typed-gate execution on the write.
      runTyped: true,
      taskId: 'T121',
      gate: 'cleanupDone',
      agent: 'implementer',
      evidence: 'note:explicit synthetic verification',
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Receipt fault unexpectedly committed');
    expect(result.error.message).toContain('typed receipt fault');
    expect(persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks')).toBe(before);
    expect(persisted(root, 'SELECT * FROM tasks_evidence_ac_bindings')).toBe(beforeBindings);
    expect(persisted(root, "SELECT id FROM tasks_audit_log WHERE action='gate.verify.typed'")).toBe(
      '[]',
    );
  });

  it('canonical verify admits one concurrent result and records a fresh run on a later repeat', async () => {
    await verificationFixture(
      'rendezvous.mjs',
      `
      import { writeFileSync, readdirSync } from 'node:fs';
      writeFileSync('gate-started-' + process.pid, 'ready');
      const began = Date.now();
      while (readdirSync('.').filter(name => name.startsWith('gate-started-')).length < 2) {
        if (Date.now() - began > 1200) process.exit(2);
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    `,
    );
    const verify = () =>
      validateGateVerify(root, {
        // T13521: this test exercises typed-gate execution on the write.
        runTyped: true,
        taskId: 'T121',
        gate: 'cleanupDone',
        agent: 'implementer',
        evidence: 'note:explicit synthetic verification',
      });
    const results = await Promise.all([verify(), verify()]);
    expect(results.map((result) => result.success).sort()).toEqual([false, true]);
    expect(results.find((result) => !result.success)?.error?.message).toContain(
      'changed during execution',
    );
    const first = await accessor.loadSingleTask('T121');
    const firstId = first?.verification?.gateResults?.[0]?.binding?.verificationId;
    expect(firstId).toBeTruthy();
    expect(
      JSON.parse(
        persisted(root, "SELECT id FROM tasks_audit_log WHERE action='gate.verify.typed'"),
      ),
    ).toHaveLength(1);
    const repeat = await verify();
    expect(repeat.success, repeat.success ? undefined : repeat.error.message).toBe(true);
    const second = await accessor.loadSingleTask('T121');
    expect(second?.verification?.gateResults?.[0]?.binding?.verificationId).not.toBe(firstId);
    expect(
      JSON.parse(
        persisted(root, "SELECT id FROM tasks_audit_log WHERE action='gate.verify.typed'"),
      ),
    ).toHaveLength(2);
  });
  // T12516: agentmbx's `npm test` gate (~25 s) failed every `cleo verify` with
  // "Shared operation deadline reached" at ~2 s. A ~3 s fake harness and a gate
  // WITHOUT `timeoutMs` reproduce it: the default must be the ADR-061 tool
  // deadline, and the 2 s shared budget must only cover the bookkeeping.
  async function slowGateFixture(): Promise<void> {
    await verificationFixture('verified.mjs', 'process.exit(0);');
    await writeFile(
      join(root, 'slow-suite.mjs'),
      'await new Promise((resolve) => setTimeout(resolve, 3000)); process.exit(0);',
    );
    await reqAdd(
      root,
      'T121',
      {
        kind: 'test',
        command: process.execPath,
        args: ['slow-suite.mjs'],
        expect: 'exit0',
        req: 'SLOW-121',
        description: 'Suite slower than the shared 2 s budget',
      },
      accessor,
    );
  }

  it('canonical verify runs a typed gate slower than 2 s under the tool deadline (T12516)', async () => {
    await slowGateFixture();
    const started = Date.now();
    const result = await validateGateVerify(root, {
      // T13521: this test exercises typed-gate execution on the write.
      runTyped: true,
      taskId: 'T121',
      gate: 'cleanupDone',
      value: true,
      agent: 'implementer',
      evidence: 'note:explicit synthetic verification',
    });
    expect(result.success, result.success ? undefined : result.error.message).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(3000);
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.passed).toBe(true);
    const gateResults = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
    expect(gateResults.map((entry) => [entry.req, entry.result])).toEqual([
      ['VERIFY-121', 'pass'],
      ['SLOW-121', 'pass'],
    ]);
    expect(
      JSON.parse(
        persisted(root, "SELECT id FROM tasks_audit_log WHERE action='gate.verify.typed'"),
      ),
    ).toHaveLength(1);
  }, 30_000);

  it('verify --run previews a typed gate slower than 2 s without persisting (T12516)', async () => {
    await slowGateFixture();
    const before = persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks');
    const preview = await previewTaskGates(root, { taskId: 'T121' });
    expect(preview.results.map((entry) => [entry.req, entry.result])).toEqual([
      ['VERIFY-121', 'pass'],
      ['SLOW-121', 'pass'],
    ]);
    expect(preview.passed).toBe(true);
    expect(persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks')).toBe(before);
  }, 30_000);

  it('canonical verify retains the admitted deadline instead of renewing the long gate timeout', async () => {
    await verificationFixture(
      'slow.mjs',
      'await new Promise(resolve => setTimeout(resolve, 10000));',
    );
    const before = persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks');
    const beforeBindings = persisted(root, 'SELECT * FROM tasks_evidence_ac_bindings');
    const runner = await import('../gate-runner.js');
    const run = runner.runTaskGates;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const context = createOperationExecutionContext(
      {
        projectId: 'requirement-verifier',
        projectRoot: root,
        actor: 'deadline-test',
        operation: 'check.gate.verify',
        idempotencyKey: 'original-deadline',
      },
      { deadlineAt: Date.now() + 100 },
    );
    // Expire at gate entry, independent of how long task validation takes on this host.
    const gates = vi.spyOn(runner, 'runTaskGates').mockImplementationOnce((...args) => {
      clock.mockReturnValue(context.deadlineAt);
      return run(...args);
    });
    const startedAt = performance.now();
    try {
      const result = await worktreeScope.run(
        captureProjectScope(root, { ...captureProjectScope(root, undefined), execution: context }),
        () =>
          validateGateVerify(root, {
            // T13521: this test exercises typed-gate execution on the write.
            runTyped: true,
            taskId: 'T121',
            gate: 'cleanupDone',
            agent: 'deadline-test',
            evidence: 'note:explicit synthetic verification',
          }),
      );
      expect(result.success).toBe(false);
      expect(gates.mock.calls[0]?.[2].execution).toBe(context);
      if (result.success) throw new Error('expected a deadline refusal');
      expect(result.error.code).toBe('E_OPERATION_DEADLINE');
      expect(result.error.message).toContain(
        'reached its operation deadline during typed gate execution.',
      );
      expect(performance.now() - startedAt).toBeLessThan(9_000);
      expect(result.error.message).toContain('timeoutMs');
      expect(result.error.message).toContain('cleo verify T121 --run');
      expect(persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks')).toBe(before);
      expect(persisted(root, 'SELECT * FROM tasks_evidence_ac_bindings')).toBe(beforeBindings);
      expect(
        persisted(root, "SELECT id FROM tasks_audit_log WHERE action='gate.verify.typed'"),
      ).toBe('[]');
      expect(() => context.assertActive()).toThrow();
    } finally {
      gates.mockRestore();
      clock.mockRestore();
      context.close();
    }
  });

  // T12621: agentmbx T083 — a 17 s typed gate. `--run` executed it, the
  // attesting write executed it again, and a retry a third time: typed gates
  // had no result cache, and `--no-run` was accepted and ignored.
  describe('typed gate result cache (T12621)', () => {
    let counter: string;

    async function cachedGateFixture(body: string): Promise<void> {
      counter = join(await mkdtemp(join(tmpdir(), 'cleo-gate-count-')), 'runs');
      // The machine key lives under CLEO_HOME; keep it out of the real one.
      vi.stubEnv('CLEO_HOME', join(dirname(counter), 'home'));
      await verificationFixture('noop.mjs', 'process.exit(0);');
      await writeFile(
        join(root, 'counted.mjs'),
        `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(counter)}, 'x');\n${body}`,
      );
      await reqAdd(
        root,
        'T121',
        {
          kind: 'test',
          command: process.execPath,
          args: ['counted.mjs'],
          expect: 'exit0',
          req: 'COUNTED-121',
          description: 'Counted harness',
        },
        accessor,
      );
      // The cache is keyed by git HEAD + dirty-tree fingerprint, so the fixture
      // is a checkout. Everything the gates read stays untracked.
      const git = (...args: string[]) =>
        spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
          cwd: root,
          encoding: 'utf8',
        });
      expect(git('init', '-q').status).toBe(0);
      expect(git('commit', '-q', '--allow-empty', '-m', 'fixture').status).toBe(0);
    }

    afterEach(async () => {
      if (counter) await rm(dirname(counter), { recursive: true, force: true });
    });

    function runs(): number {
      try {
        return readFileSync(counter, 'utf8').length;
      } catch {
        return 0;
      }
    }

    /**
     * Record cleanupDone. T13512: `--no-run` needs cached passes only for the
     * typed gates the write links, so by default it links every typed gate.
     */
    const write = async (noRun?: boolean, linkTyped = true) => {
      const typed = (await accessor.getAcRows('T121'))
        .filter((row) => row.kind === 'evidence_bound')
        .map((row) => `;satisfies:T121#AC${row.ordinal}`)
        .join('');
      return validateGateVerify(root, {
        taskId: 'T121',
        gate: 'cleanupDone',
        value: true,
        agent: 'implementer',
        evidence: `note:explicit synthetic verification${linkTyped ? typed : ''}`,
        // T13521: without --no-run these tests exercise the executing write.
        ...(noRun ? { noRun } : { runTyped: true }),
      });
    };

    it('--run then the write executes a slow gate once, and a retry reuses it too', async () => {
      await cachedGateFixture(
        'await new Promise((resolve) => setTimeout(resolve, 3000)); process.exit(0);',
      );
      const preview = await previewTaskGates(root, { taskId: 'T121' });
      expect(preview.passed).toBe(true);
      expect(runs()).toBe(1);
      const started = Date.now();
      const first = await write();
      expect(first.success, first.success ? undefined : first.error.message).toBe(true);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(runs()).toBe(1);
      const retry = await write();
      expect(retry.success, retry.success ? undefined : retry.error.message).toBe(true);
      expect(runs()).toBe(1);
      const gateResults = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
      expect(gateResults.map((entry) => [entry.req, entry.result])).toEqual([
        ['VERIFY-121', 'pass'],
        ['COUNTED-121', 'pass'],
      ]);
      // A reused observation is still re-bound to this write's own receipt.
      expect(new Set(gateResults.map((entry) => entry.binding?.verificationId)).size).toBe(1);
    }, 30_000);

    describe('--run --req (T13486)', () => {
      /** A second counted gate, writing to its own counter. */
      async function addSecondGate(): Promise<string> {
        const second = join(dirname(counter), 'runs-b');
        await writeFile(
          join(root, 'counted-b.mjs'),
          `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(second)}, 'x');\nprocess.exit(0);`,
        );
        await reqAdd(
          root,
          'T121',
          {
            kind: 'test',
            command: process.execPath,
            args: ['counted-b.mjs'],
            expect: 'exit0',
            req: 'COUNTED-B',
            description: 'Second counted harness',
          },
          accessor,
        );
        return second;
      }
      const count = (path: string): number => {
        try {
          return readFileSync(path, 'utf8').length;
        } catch {
          return 0;
        }
      };

      it('runs and caches only the selected gates; the others keep their cached pass', async () => {
        await cachedGateFixture('process.exit(0);');
        const second = await addSecondGate();
        // Cache every gate once.
        expect((await previewTaskGates(root, { taskId: 'T121' })).passed).toBe(true);
        expect([runs(), count(second)]).toEqual([1, 1]);
        // Re-run only COUNTED-B: COUNTED-121 is not executed.
        const only = await previewTaskGates(root, { taskId: 'T121', req: 'COUNTED-B' });
        expect(only.results.map((r) => r.req)).toEqual(['COUNTED-B']);
        expect([runs(), count(second)]).toEqual([1, 2]);
        // The attesting write reuses both cached passes: nothing executes.
        const result = await write(true);
        expect(result.success, result.success ? undefined : result.error.message).toBe(true);
        expect([runs(), count(second)]).toEqual([1, 2]);
      });

      it('replacing one gate leaves the other gates cached; --req re-runs just the replaced one', async () => {
        await cachedGateFixture('process.exit(0);');
        const second = await addSecondGate();
        await previewTaskGates(root, { taskId: 'T121' });
        await reqReplace(
          root,
          'T121',
          'COUNTED-B',
          {
            kind: 'test',
            command: process.execPath,
            args: ['counted-b.mjs', '--replaced'],
            expect: 'exit0',
            description: 'Second counted harness, replaced',
          },
          { accessor },
        );
        // The replaced gate has no cached pass; the untouched ones still do.
        const refused = await write(true);
        expect(refused.success).toBe(false);
        expect(refused.success ? '' : refused.error.message).toMatch(
          /COUNTED-B|not cached|E_GATE_NOT_CACHED/,
        );
        await previewTaskGates(root, { taskId: 'T121', req: 'COUNTED-B' });
        expect([runs(), count(second)]).toEqual([1, 2]);
        const ok = await write(true);
        expect(ok.success, ok.success ? undefined : ok.error.message).toBe(true);
        expect([runs(), count(second)]).toEqual([1, 2]);
      });

      it('T13515: on a COLD cache, --req executes only the selected gate', async () => {
        await cachedGateFixture('process.exit(0);');
        const second = await addSecondGate();
        // Nothing has run and nothing is cached.
        expect([runs(), count(second)]).toEqual([0, 0]);
        const only = await previewTaskGates(root, { taskId: 'T121', req: 'COUNTED-B' });
        expect(only.results.map((r) => r.req)).toEqual(['COUNTED-B']);
        // The unselected counted gate never executed.
        expect([runs(), count(second)]).toEqual([0, 1]);
      });

      it("refuses an unknown REQ-ID, naming the task's REQ-IDs", async () => {
        await cachedGateFixture('process.exit(0);');
        await expect(previewTaskGates(root, { taskId: 'T121', req: 'NOPE' })).rejects.toThrow(
          /REQ-ID\(s\) NOPE not found on T121; its typed gates are VERIFY-121, COUNTED-121/,
        );
        expect(runs()).toBe(0);
      });
    });

    describe('a cache-only write keeps a stored pass that still proves its gate (T13525)', () => {
      const commit = () =>
        expect(
          spawnSync(
            'git',
            [
              '-c',
              'user.email=t@t',
              '-c',
              'user.name=t',
              'commit',
              '-q',
              '--allow-empty',
              '-m',
              'move HEAD',
            ],
            { cwd: root },
          ).status,
        ).toBe(0);

      it('pass both typed gates, move HEAD, then an unlinked --no-run write: both stay pass', async () => {
        await cachedGateFixture('process.exit(0);');
        const recorded = await write();
        expect(recorded.success, recorded.success ? undefined : recorded.error.message).toBe(true);
        expect(runs()).toBe(1);
        commit();
        const unlinked = await write(true, false);
        expect(unlinked.success, unlinked.success ? undefined : unlinked.error.message).toBe(true);
        expect(runs()).toBe(1);
        const stored = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
        expect(stored.map((r) => [r.req, r.result])).toEqual([
          ['VERIFY-121', 'pass'],
          ['COUNTED-121', 'pass'],
        ]);
        expect(stored.every((r) => r.source === 'cache')).toBe(true);
        if (!unlinked.success) throw new Error(unlinked.error.message);
        expect(unlinked.data.passed).toBe(true);
      });

      it('a plain write (cache-only by default, T13521) that links no typed gate keeps both passes', async () => {
        await cachedGateFixture('process.exit(0);');
        expect((await write()).success).toBe(true);
        commit();
        const plain = await validateGateVerify(root, {
          taskId: 'T121',
          gate: 'cleanupDone',
          value: true,
          agent: 'implementer',
          evidence: 'note:explicit synthetic verification',
        });
        expect(plain.success, plain.success ? undefined : plain.error.message).toBe(true);
        expect(runs()).toBe(1);
        const stored = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
        expect(stored.map((r) => [r.req, r.result])).toEqual([
          ['VERIFY-121', 'pass'],
          ['COUNTED-121', 'pass'],
        ]);
      });

      it('a stored pass whose inputs changed is not reused: the gate is recorded as not run', async () => {
        await cachedGateFixture('process.exit(0);');
        expect((await write()).success).toBe(true);
        commit();
        await writeFile(join(root, 'counted.mjs'), 'process.exit(0); // edited after the pass\n');
        const unlinked = await write(true, false);
        expect(unlinked.success, unlinked.success ? undefined : unlinked.error.message).toBe(true);
        const stored = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
        expect(stored.find((r) => r.req === 'COUNTED-121')?.result).toBe('error');
        expect(stored.find((r) => r.req === 'VERIFY-121')?.result).toBe('pass');
      });
    });

    describe('evidence writes do not execute typed gates by default (T13521)', () => {
      const plain = async () => {
        const typed = (await accessor.getAcRows('T121'))
          .filter((row) => row.kind === 'evidence_bound')
          .map((row) => `;satisfies:T121#AC${row.ordinal}`)
          .join('');
        return validateGateVerify(root, {
          taskId: 'T121',
          gate: 'cleanupDone',
          value: true,
          agent: 'implementer',
          evidence: `note:explicit synthetic verification${typed}`,
        });
      };

      // The real sweep runs in the root checkout, which is usually ahead of the merge
      // commit or dirty; the CI proof and the advisory skip must hold there too.
      it.each([
        ['at the merge commit', 'at'],
        ['ahead of the merge commit', 'ahead'],
        ['with a dirty tracked file', 'dirty'],
      ] as const)('T14484: in the merge sweep %s, the real write records CI-proven and advisory gates uncached, and completion accepts them', async (_label, drift) => {
        await cachedGateFixture('process.exit(0);');
        const git = (...args: string[]) =>
          spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
            cwd: root,
            encoding: 'utf8',
          });
        await writeFile(join(root, 'tracked.txt'), 'merged\n');
        expect(git('add', 'tracked.txt').status).toBe(0);
        expect(git('commit', '-q', '-m', 'merge').status).toBe(0);
        await reqAdd(
          root,
          'T121',
          {
            kind: 'test',
            command: process.execPath,
            args: ['counted.mjs'],
            expect: 'exit0',
            req: 'ADVISORY-121',
            description: 'Advisory harness',
            advisory: true,
          },
          accessor,
        );
        const acceptance = (await accessor.loadSingleTask('T121'))?.acceptance ?? [];
        const proofs = (taskId: string) =>
          new Map(
            acceptance.flatMap((item, index) =>
              typeof item !== 'string' && !item.advisory
                ? [[typedGateProofKey(taskId, item, index), 'proved by merged CI'] as const]
                : [],
            ),
          );
        // The sweep judges the merge commit; the checkout then moves on, or is edited.
        const merge = git('rev-parse', 'HEAD').stdout.trim();
        if (drift === 'ahead') {
          await writeFile(join(root, 'tracked.txt'), 'later\n');
          expect(git('commit', '-q', '-am', 'later').status).toBe(0);
        }
        if (drift === 'dirty') await writeFile(join(root, 'tracked.txt'), 'edited\n');
        const sweep = (proven: Map<string, string>) => ({
          ...captureProjectScope(root, undefined),
          typedGateCommit: merge,
          typedGateCiProven: proven,
        });
        const none = await worktreeScope.run(sweep(new Map()), plain);
        expect(none.success).toBe(false);
        // Outside the sweep, and with another task's proofs of the same requirements, the write refuses.
        const outside = await plain();
        expect(outside.success).toBe(false);
        const other = await worktreeScope.run(sweep(proofs('T122')), plain);
        expect(other.success).toBe(false);
        const ok = await worktreeScope.run(sweep(proofs('T121')), plain);
        expect(ok.success, ok.success ? undefined : ok.error.message).toBe(true);
        expect(runs()).toBe(0);
        const recorded = (await accessor.loadSingleTask('T121'))!;
        expect(recorded.verification?.passed).toBe(true);
        const execution = createOperationExecutionContext(
          {
            projectId: 'requirement-verifier',
            projectRoot: root,
            actor: 'merge-close',
            operation: 'tasks.complete',
            idempotencyKey: 'complete-ci-proven-write',
          },
          { budgetMs: 10_000 },
        );
        try {
          await expect(
            worktreeScope.run(sweep(proofs('T121')), async () =>
              validateTaskGateCompletion(
                recorded,
                await accessor.getAcRows('T121'),
                { projectRoot: root, execution },
                accessor,
              ),
            ),
          ).resolves.toBeUndefined();
        } finally {
          execution.close();
        }
      });

      it('a cold cache refuses, executes nothing, and names the --run command', async () => {
        await cachedGateFixture('process.exit(0);');
        const refused = await plain();
        expect(refused.success).toBe(false);
        if (refused.success) throw new Error('expected a refusal');
        expect(refused.error.code).toBe('E_GATE_NOT_CACHED');
        expect(refused.error.message).toContain('cleo verify T121 --run --req');
        expect(refused.error.message).toContain('--run-typed');
        expect(runs()).toBe(0);
      });

      it('after cleo verify --run, the plain write records from the cache without executing', async () => {
        await cachedGateFixture('process.exit(0);');
        await previewTaskGates(root, { taskId: 'T121' });
        expect(runs()).toBe(1);
        const ok = await plain();
        expect(ok.success, ok.success ? undefined : ok.error.message).toBe(true);
        expect(runs()).toBe(1);
      });

      it('T14147: a pass cached under another environment misses; a write linking it refuses and persists nothing', async () => {
        // `cleo done --plan` may report `cached` (T14138) and the environment
        // can drift before the write. LANG is a hashed gate input (T14034), so
        // the write's cache-only lookup misses: the linked gate refuses the
        // whole write rather than recording a bare satisfies: link.
        await cachedGateFixture('process.exit(0);');
        await previewTaskGates(root, { taskId: 'T121' });
        expect(runs()).toBe(1);
        const before = persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks');
        const saved = process.env.LANG;
        process.env.LANG = 'xx_T14147.UTF-8';
        try {
          const refused = await plain();
          expect(refused.success).toBe(false);
          if (refused.success) throw new Error('expected a refusal');
          expect(refused.error.code).toBe('E_GATE_NOT_CACHED');
          expect(runs()).toBe(1);
          expect(persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks')).toBe(
            before,
          );
        } finally {
          if (saved === undefined) delete process.env.LANG;
          else process.env.LANG = saved;
        }
      });

      it('T14536: a --run-typed write whose linked gate the ledger refused is E_GATE_ADMISSION_REFUSED and persists nothing', async () => {
        await cachedGateFixture('process.exit(0);');
        const semaphore = await import('../tool-semaphore.js');
        const refusal = new semaphore.AdmissionTimeoutError('test', {
          reason: 'memory budget is full',
          retryAfterMs: 250,
          memoryPressure: null,
          ahead: 0,
          holders: ['fixture holder'],
        });
        const acquire = vi.spyOn(semaphore, 'acquireGlobalSlot').mockRejectedValue(refusal);
        const before = persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks');
        try {
          const refused = await write();
          expect(acquire).toHaveBeenCalled();
          expect(refused.success).toBe(false);
          if (refused.success) throw new Error('expected a refusal');
          expect(refused.error.code).toBe('E_GATE_ADMISSION_REFUSED');
          expect(refused.error.exitCode).toBe(28);
          expect(refused.error.message).toContain(`E_GATE_ADMISSION_REFUSED: ${refusal.message}`);
          expect(refused.error.fix).toBe('cleo verify T121 --run');
          expect(runs()).toBe(0);
          expect(persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks')).toBe(
            before,
          );
        } finally {
          acquire.mockRestore();
        }
      });

      it('--run-typed executes on the write; it contradicts --no-run', async () => {
        await cachedGateFixture('process.exit(0);');
        const ran = await write();
        expect(ran.success, ran.success ? undefined : ran.error.message).toBe(true);
        expect(runs()).toBe(1);
        const both = await validateGateVerify(root, {
          taskId: 'T121',
          gate: 'cleanupDone',
          value: true,
          evidence: 'note:x',
          noRun: true,
          runTyped: true,
        });
        expect(both.success ? '' : both.error.code).toBe('E_INVALID_INPUT');
      });
    });

    it('--no-run records from a cached pass without executing', async () => {
      await cachedGateFixture('process.exit(0);');
      await previewTaskGates(root, { taskId: 'T121' });
      expect(runs()).toBe(1);
      const result = await write(true);
      expect(result.success, result.success ? undefined : result.error.message).toBe(true);
      if (!result.success) throw new Error(result.error.message);
      expect(result.data.passed).toBe(true);
      expect(runs()).toBe(1);
    });

    it('--no-run without a cached pass refuses up front with the command that fixes it', async () => {
      await cachedGateFixture('process.exit(0);');
      const before = persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks');
      const result = await write(true);
      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected a refusal');
      expect(result.error.code).toBe('E_GATE_NOT_CACHED');
      expect(result.error.message).toContain('cleo verify T121 --run');
      expect(runs()).toBe(0);
      expect(persisted(root, 'SELECT verification_json,updated_at FROM tasks_tasks')).toBe(before);
    });

    it('T13512: --no-run records a write that links no typed gate; the unlinked gate stays unmet', async () => {
      await cachedGateFixture('process.exit(0);');
      const result = await write(true, false);
      expect(result.success, result.success ? undefined : result.error.message).toBe(true);
      if (!result.success) throw new Error(result.error.message);
      expect(runs()).toBe(0);
      // Not run, so not passed: completion still requires every typed gate.
      expect(result.data.passed).toBe(false);
      const stored = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
      expect(stored.map((r) => [r.req, r.result])).toEqual([
        ['VERIFY-121', 'error'],
        ['COUNTED-121', 'error'],
      ]);
      expect(stored[1]?.errorMessage).toMatch(/no cached pass/);
    });

    it('T13512: --run says per gate whether its pass was cached, and under which HEAD', async () => {
      await cachedGateFixture('process.exit(0);');
      const preview = await previewTaskGates(root, { taskId: 'T121' });
      expect(preview.persisted).toBe(false);
      expect(preview.cache?.head).toMatch(/^[0-9a-f]{40}$/);
      expect(preview.cache?.entries.map((e) => [e.req, e.cached])).toEqual([
        ['VERIFY-121', true],
        ['COUNTED-121', true],
      ]);
    });

    it('T14574 T15858 refuses the external interpreter script without dropping a valid sibling', async () => {
      await cachedGateFixture('process.exit(0);');
      const script = join(dirname(counter), 'outside.mjs');
      await writeFile(
        script,
        `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(counter)}, 'x');`,
      );
      await reqAdd(
        root,
        'T121',
        {
          kind: 'test',
          command: process.execPath,
          args: [script],
          req: 'OUTSIDE-121',
          description: 'Script outside the gate tree',
          expect: 'exit0',
        },
        accessor,
      );

      const preview = await previewTaskGates(root, {
        taskId: 'T121',
        req: 'VERIFY-121,OUTSIDE-121',
      });
      expect(preview.passed).toBe(false);
      expect(runs()).toBe(0);
      expect(preview.results[1]).toMatchObject({
        index: 4,
        result: 'error',
        durationMs: 0,
        errorMessage: expect.stringContaining('cleo req replace'),
      });
      expect(preview.cache?.entries).toEqual([
        { index: 2, req: 'VERIFY-121', cached: true },
        {
          index: 4,
          req: 'OUTSIDE-121',
          cached: false,
          reason: expect.stringContaining(`Typed input escapes the captured project: ${script}`),
          fix: expect.stringMatching(/inside the gate tree.*cleo req replace.*repo-relative/),
        },
      ]);
    });

    it('T14574 T15858 refuses a task directory before a counted check can run', async () => {
      await cachedGateFixture('process.exit(0);');
      const task = await accessor.loadSingleTask('T121');
      if (!task) throw new Error('missing task fixture');
      await mkdir(join(root, 'inputs'));
      await accessor.transaction(async (tx) => {
        await tx.upsertSingleTask({ ...task, files: ['inputs'] });
      });
      const preview = await previewTaskGates(root, { taskId: 'T121', req: 'COUNTED-121' });
      expect(preview.passed).toBe(false);
      expect(runs()).toBe(0);
      expect(preview.results[0]).toMatchObject({
        index: 3,
        result: 'error',
        durationMs: 0,
        errorMessage: expect.stringContaining('cleo update --files'),
      });
      expect(preview.cache?.entries[0]).toMatchObject({
        cached: false,
        reason: expect.stringContaining(`not an unambiguous regular file: ${join(root, 'inputs')}`),
        fix: expect.stringMatching(/cleo update.*--files.*individual files/),
      });
    });

    it('T13512: a failing gate is reported as not cached, with the reason', async () => {
      await cachedGateFixture('process.exit(1);');
      const preview = await previewTaskGates(root, { taskId: 'T121' });
      const counted = preview.cache?.entries.find((e) => e.req === 'COUNTED-121');
      expect(counted).toMatchObject({
        cached: false,
        reason: expect.stringMatching(/only a pass is cached/),
      });
    });

    it('T13512: --no-run still refuses when the write links a typed gate with no cached pass', async () => {
      await cachedGateFixture('process.exit(0);');
      const refused = await write(true, true);
      expect(refused.success).toBe(false);
      if (refused.success) throw new Error('expected a refusal');
      expect(refused.error.code).toBe('E_GATE_NOT_CACHED');
    });

    it('never caches a failing gate as a pass', async () => {
      await cachedGateFixture('process.exit(1);');
      const preview = await previewTaskGates(root, { taskId: 'T121' });
      expect(preview.passed).toBe(false);
      expect(runs()).toBe(1);
      const refused = await write(true);
      expect(refused.success).toBe(false);
      if (refused.success) throw new Error('expected a refusal');
      expect(refused.error.code).toBe('E_GATE_NOT_CACHED');
      const recorded = await write();
      expect(recorded.success, recorded.success ? undefined : recorded.error.message).toBe(true);
      expect(runs()).toBe(2);
      const gateResults = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
      expect(gateResults.find((entry) => entry.req === 'COUNTED-121')?.result).toBe('fail');
    });

    it('a tracked change invalidates the cached pass', async () => {
      await cachedGateFixture('process.exit(0);');
      await writeFile(join(root, 'tracked.txt'), 'one');
      spawnSync('git', ['add', 'tracked.txt'], { cwd: root });
      spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'tracked'], {
        cwd: root,
      });
      await previewTaskGates(root, { taskId: 'T121' });
      await writeFile(join(root, 'tracked.txt'), 'two');
      const result = await write();
      expect(result.success, result.success ? undefined : result.error.message).toBe(true);
      expect(runs()).toBe(2);
    });

    // ── T12621 review: authenticated, visible reuse ───────────────────────

    const MODE_BODY =
      "const { readFileSync } = await import('node:fs');\n" +
      "process.exit(readFileSync('mode.txt', 'utf8').trim() === 'pass' ? 0 : 1);";

    function cacheEntries(): string[] {
      const dir = join(root, '.cleo', 'cache', 'evidence');
      try {
        return readdirSync(dir)
          .filter((name) => name.startsWith('gate-') && name.endsWith('.json'))
          .map((name) => join(dir, name));
      } catch {
        return [];
      }
    }

    function countedEntry(): string {
      const found = cacheEntries().filter((path) =>
        readFileSync(path, 'utf8').includes('COUNTED-121'),
      );
      expect(found).toHaveLength(1);
      return found[0]!;
    }

    it('refuses a hand-forged pass for a failing gate under --no-run', async () => {
      await cachedGateFixture(MODE_BODY);
      await writeFile(join(root, 'mode.txt'), 'pass');
      await previewTaskGates(root, { taskId: 'T121' });
      const path = countedEntry();
      const genuine = JSON.parse(readFileSync(path, 'utf8'));
      // The gate now FAILS. The forger rewrites the entry as a fresh pass without the key.
      await writeFile(join(root, 'mode.txt'), 'fail');
      expect((await previewTaskGates(root, { taskId: 'T121' })).passed).toBe(false);
      const forgedAt = new Date().toISOString();
      await writeFile(
        path,
        JSON.stringify({
          ...genuine,
          createdAt: forgedAt,
          recordedAt: forgedAt,
          mac: '0'.repeat(64),
          result: { ...genuine.result, result: 'pass', checkedAt: forgedAt },
        }),
      );
      const before = runs();
      const result = await write(true);
      expect(result.success).toBe(false);
      if (result.success) throw new Error('a forged pass was recorded');
      expect(result.error.code).toBe('E_GATE_CACHE_INVALID');
      expect(runs()).toBe(before);
      expect(
        persisted(root, "SELECT id FROM tasks_audit_log WHERE action='gate.verify.typed'"),
      ).toBe('[]');
    });

    it('refuses a pass forged through exported core functions without the machine key', async () => {
      await cachedGateFixture('process.exit(1);');
      const task = (await accessor.loadSingleTask('T121'))!;
      const gate = (task.acceptance ?? []).find(
        (item): item is AcceptanceGate => typeof item !== 'string' && item.req === 'COUNTED-121',
      )!;
      const execution = createOperationExecutionContext(
        {
          projectId: 'requirement-verifier',
          projectRoot: root,
          actor: 'forger',
          operation: 'check.gate.verify',
          idempotencyKey: 'forgery',
        },
        { budgetMs: 10_000 },
      );
      try {
        const inputsHash = await captureGateInputsHash(task, gate, execution);
        const state = (await captureGateCacheState(root, undefined, 'T121'))!;
        const body = buildGateCacheEntryBody(gate, state, inputsHash, {
          index: 0,
          req: 'COUNTED-121',
          kind: 'test',
          result: 'pass',
          durationMs: 1,
          checkedAt: new Date().toISOString(),
          checkedBy: 'forger',
        })!;
        const path = gateCacheEntryPath(root, gate, state, inputsHash);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, JSON.stringify(sealGateCacheEntry(body, randomBytes(32))));
      } finally {
        execution.close();
      }
      const result = await write(true);
      expect(result.success).toBe(false);
      if (result.success) throw new Error('a forged pass was recorded');
      expect(result.error.code).toBe('E_GATE_CACHE_INVALID');
      expect(runs()).toBe(0);
    });

    it('treats a tampered entry as a miss and executes the gate', async () => {
      await cachedGateFixture('process.exit(0);');
      await previewTaskGates(root, { taskId: 'T121' });
      expect(runs()).toBe(1);
      const path = countedEntry();
      const entry = JSON.parse(readFileSync(path, 'utf8'));
      entry.result.durationMs += 1;
      await writeFile(path, JSON.stringify(entry));
      const result = await write();
      expect(result.success, result.success ? undefined : result.error.message).toBe(true);
      expect(runs()).toBe(2);
      const gateResults = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
      expect(gateResults.find((entry) => entry.req === 'COUNTED-121')?.source).toBe('executed');
    });

    it('marks a reused pass source:cache on the result and the receipt; the key file is 0600', async () => {
      await cachedGateFixture('process.exit(0);');
      await previewTaskGates(root, { taskId: 'T121' });
      const cachedAt = JSON.parse(readFileSync(countedEntry(), 'utf8')).createdAt;
      const result = await write();
      expect(result.success, result.success ? undefined : result.error.message).toBe(true);
      const gateResults = (await accessor.loadSingleTask('T121'))?.verification?.gateResults ?? [];
      const counted = gateResults.find((entry) => entry.req === 'COUNTED-121')!;
      expect(counted.source).toBe('cache');
      expect(counted.cachedAt).toBe(cachedAt);
      const receipts: Array<{ details_json: string }> = JSON.parse(
        persisted(
          root,
          "SELECT details_json FROM tasks_audit_log WHERE action='gate.verify.typed'",
        ),
      );
      expect(receipts).toHaveLength(1);
      // Both typed gates (VERIFY-121 and COUNTED-121) were reused from `--run`.
      const cached = JSON.parse(receipts[0]!.details_json).cached;
      expect(cached).toHaveLength(2);
      expect(cached).toContainEqual({ index: counted.index, cachedAt });
      expect(statSync(evidenceCacheKeyPath()).mode & 0o777).toBe(0o600);
    });

    it('with evidence.allowCachedGates false, completion refuses a cached pass', async () => {
      await cachedGateFixture('process.exit(0);');
      await previewTaskGates(root, { taskId: 'T121' });
      const recorded = await write();
      expect(recorded.success, recorded.success ? undefined : recorded.error.message).toBe(true);
      await writeFile(
        join(root, '.cleo/project-context.json'),
        JSON.stringify({ evidence: { allowCachedGates: false } }),
      );
      const task = (await accessor.loadSingleTask('T121'))!;
      const rows = await accessor.getAcRows('T121');
      const execution = createOperationExecutionContext(
        {
          projectId: 'requirement-verifier',
          projectRoot: root,
          actor: 'implementer',
          operation: 'tasks.complete',
          idempotencyKey: 'complete-policy',
        },
        { budgetMs: 10_000 },
      );
      try {
        await expect(
          validateTaskGateCompletion(task, rows, { projectRoot: root, execution }, accessor, {
            allowCachedGates: readAllowCachedGates(root),
          }),
        ).rejects.toThrow(/evidence cache.*allowCachedGates/);
      } finally {
        execution.close();
      }
      // Under the policy the write executes instead of reusing, and --no-run is refused.
      const noRun = await write(true);
      expect(noRun.success).toBe(false);
      if (noRun.success) throw new Error('expected a refusal');
      expect(noRun.error.code).toBe('E_GATE_CACHE_DISABLED');
      expect(noRun.error.message).toContain('re-run the same command with --run-typed');
      // The multi-gate form (cleo done, complete-ci) gets the same caller-neutral hint.
      const done = await validateGateVerify(root, {
        taskId: 'T121',
        gateEvidence: { cleanupDone: 'note:explicit synthetic verification' },
      });
      expect(done.success ? '' : done.error.message).toContain(
        're-run the same command with --run-typed',
      );
      const before = runs();
      const executed = await write();
      expect(executed.success, executed.success ? undefined : executed.error.message).toBe(true);
      expect(runs()).toBe(before + 1);
    });
  });
});
