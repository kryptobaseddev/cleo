/** Executable regression: child flags validate before repair and emit one envelope. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { KnowledgeRepairLedgerEntry } from '@cleocode/contracts/knowledge-health';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../../../../../core/src/__tests__/test-cleanup.js';
import { generateProjectHash } from '../../../../../core/src/nexus/hash.js';
import { getBrainDb, getBrainNativeDb } from '../../../../../core/src/store/memory-sqlite.js';
import { getNexusDb } from '../../../../../core/src/store/nexus-sqlite.js';
import { closeAllDatabases, getDb } from '../../../../../core/src/store/sqlite.js';

const cli = resolve('packages/cleo/dist/cli/index.js');
let root: string;

beforeEach(async () => {
  expect(existsSync(cli), 'Build the CLI before running executable regressions').toBe(true);
  root = mkdtempSync(join(tmpdir(), 'cleo-doctor-cli-'));
  mkdirSync(join(root, '.cleo'));
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
  vi.stubEnv('CLEO_HOME', join(root, 'home'));
  writeFileSync(
    join(root, '.cleo/project-info.json'),
    JSON.stringify({
      projectId: 'repair-cli',
      projectHash: generateProjectHash(root),
      projectRoot: root,
    }),
  );
  await getBrainDb(root);
  await getNexusDb(root);
  await getDb(root);
  const db = getBrainNativeDb(root);
  if (!db) throw new Error('Missing fixture database');
  db.prepare(`INSERT INTO main.brain_observations (id, type, title, narrative)
    VALUES ('O-stub', 'discovery', 'Task complete: T448', 'Task T448 completed with status: undefined')`).run();
});

afterEach(async () => {
  await closeAllDatabases();
  vi.unstubAllEnvs();
  removeTempDirSync(root);
});

function run(args: string[]) {
  return spawnSync(process.execPath, ['--no-warnings', cli, ...args], {
    cwd: root,
    env: { ...process.env, CLEO_ROOT: root },
    encoding: 'utf8',
    timeout: 30000,
  });
}

function invoke(flags: string[]) {
  return run(['doctor', 'knowledge', '--json', '--budget-ms', '10000', ...flags]);
}

describe('doctor knowledge executable dispatch', () => {
  it('accepts a child-only --task flag and emits one successful envelope', () => {
    const result = invoke(['--dry-run', '--task', 'T448']);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const lines = result.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ success: true });
  });

  it('rejects an unknown child flag before --fix can quarantine a record', () => {
    const result = invoke(['--fix', '--task-id', 'T448']);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(6);
    const lines = result.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ success: false });
    expect(lines[0]).toContain('E_UNKNOWN_FLAG');
    expect(
      getBrainNativeDb(root)
        ?.prepare("SELECT invalid_at FROM main.brain_observations WHERE id = 'O-stub'")
        .get()?.invalid_at,
    ).toBeNull();
  });
  it('requires an explicit actor and rejects ambiguous lifecycle actions before mutation', () => {
    for (const flags of [
      ['--fix'],
      ['--fix', '--inspect', 'job', '--actor', 'cli-test'],
      ['--fix', '--actor', 'cli-test', '--proposal-id', 'unrelated-input'],
      ['--fix', '--actor', 'cli-test', '--budget-ms', '0'],
      ['--links', 'O-stub=end'],
      ['--links', 'O-stub=end', '--fix'],
      ['--links', 'O-stub=end', '--fix', '--actor', 'cli-test'],
      ['--links', 'O-stub=end', '--jobs', '--actor', 'cli-test'],
      ['--links', 'O-stub=end', '--scope', 'all'],
      ['--dry-run', '--scope', 'global'],
      ['--dry-run', '--confirm-missing'],
    ]) {
      const result = invoke(flags);
      expect(result.status, result.stderr + result.stdout).toBe(6);
      expect(JSON.parse(result.stdout)).toMatchObject({ success: false });
    }
    expect(
      getBrainNativeDb(root)
        ?.prepare("SELECT invalid_at FROM main.brain_observations WHERE id='O-stub'")
        .get()?.invalid_at,
    ).toBeNull();
  });

  it('previews, applies and takes back the repair of a hidden observation (T16390)', () => {
    const db = getBrainNativeDb(root)!;
    db.exec(`INSERT INTO main.brain_observations (id, type, title, narrative, superseded_by) VALUES
      ('O-lost', 'discovery', 'Lost', 'Content', 'O-gone'),
      ('O-self', 'discovery', 'Self', 'Content', 'O-self')`);
    const successors = () =>
      db
        .prepare(
          "SELECT superseded_by FROM main.brain_observations WHERE id IN ('O-lost', 'O-self') ORDER BY id",
        )
        .all()
        .map((row) => row.superseded_by);
    const succeed = (result: ReturnType<typeof run>) => {
      expect(result.status, result.stderr + result.stdout).toBe(0);
      return JSON.parse(result.stdout).data;
    };
    db.exec(`INSERT INTO main.brain_observations (id, type, title, narrative, superseded_by, created_at, valid_at) VALUES
      ('O-old', 'discovery', 'Old', 'Content', 'O-new', '2026-03-01 10:00:00', '2026-03-01 10:00:00'),
      ('O-new', 'discovery', 'New', 'Content', NULL, '2026-03-02 10:00:00', '2026-03-02 10:00:00')`);
    expect(succeed(invoke(['--links', 'all=end-date']))).toMatchObject({
      dryRun: true,
      changes: [{ id: 'O-old', after: { invalidAt: '2026-03-02T10:00:00.000Z' } }],
    });

    const links = ['--links', 'O-lost=restore,O-self=restore'];
    const apply = [...links, '--fix', '--actor', 'cli-test'];

    const preview = succeed(invoke(links));
    expect(preview).toMatchObject({ dryRun: true, changes: [{ id: 'O-lost' }, { id: 'O-self' }] });
    expect(preview.changes[0].warning).toContain('cleo cloud status');
    expect(successors()).toEqual(['O-gone', 'O-self']);

    const { receipt } = succeed(invoke(apply));
    expect(successors()).toEqual([null, null]);
    const undo = (path: string) => run(['memory', 'supersede-rollback', path, '--json']);
    expect(succeed(undo(receipt))).toMatchObject({ restored: 2, skipped: [] });
    expect(successors()).toEqual(['O-gone', 'O-self']);
    const again = undo(receipt);
    expect(again.status, again.stderr + again.stdout).toBe(6);
    expect(again.stdout).toContain('E_SUPERSEDE_ROLLBACK');

    // A row changed since keeps the undo from reading as a success.
    const second = succeed(invoke(apply)).receipt;
    db.exec("UPDATE main.brain_observations SET superseded_by = 'O-stub' WHERE id = 'O-lost'");
    const partly = undo(second);
    expect(partly.status, partly.stderr + partly.stdout).toBe(6);
    expect(JSON.parse(partly.stdout)).toMatchObject({
      success: false,
      data: { restored: 1, skipped: ['O-lost'] },
      error: { codeName: 'E_SUPERSEDE_PARTIAL', message: expect.stringContaining('O-lost') },
    });
    expect(successors()).toEqual(['O-stub', 'O-self']);
  });

  it('discovers all durable proposal identities through bounded standalone pages and exact inspection actions', () => {
    const report = invoke(['--dry-run']);
    expect(report.status, report.stderr + report.stdout).toBe(0);
    const proposal = JSON.parse(report.stdout).data.proposals[0];
    const file = join(root, 'inventory-proposal.json');
    writeFileSync(file, JSON.stringify(proposal));
    const prepared = invoke(['--prepare', file, '--actor', 'inventory-test']);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    const pending = JSON.parse(prepared.stdout).data;
    writeFileSync(file, JSON.stringify({ ...proposal, id: proposal.id + '-second' }));
    const secondPrepared = invoke(['--prepare', file, '--actor', 'inventory-test']);
    expect(secondPrepared.status, secondPrepared.stderr + secondPrepared.stdout).toBe(0);
    const secondPending = JSON.parse(secondPrepared.stdout).data;
    const listed = invoke(['--jobs', '--actor', 'inventory-test', '--limit', '1']);
    expect(listed.status, listed.stderr + listed.stdout).toBe(0);
    const page = JSON.parse(listed.stdout).data;
    expect(page).toMatchObject({
      status: 'current',
      scannedCount: 1,
      hasMoreCandidates: true,
      matchingTotal: null,
      entries: [
        {
          jobId: pending.jobId,
          proposalId: proposal.id,
          status: 'pending',
          actor: 'inventory-test',
          receiptVerification: 'inspection-required',
        },
      ],
    });
    expect(page.entries[0].inspectArgv.slice(0, 2)).toEqual(['doctor', 'knowledge']);
    const inspected = invoke(page.entries[0].inspectArgv.slice(2));
    expect(inspected.status, inspected.stderr + inspected.stdout).toBe(0);
    expect(JSON.parse(inspected.stdout).data).toMatchObject({
      jobId: pending.jobId,
      status: 'pending',
      attempts: 0,
      receipt: null,
    });
    const continued = invoke([
      '--jobs',
      '--actor',
      'inventory-test',
      '--limit',
      '1',
      '--cursor',
      JSON.stringify(page.nextCursor),
    ]);
    expect(continued.status, continued.stderr + continued.stdout).toBe(0);
    expect(JSON.parse(continued.stdout).data).toMatchObject({
      hasMoreCandidates: false,
      entries: [{ jobId: secondPending.jobId, proposalId: proposal.id + '-second' }],
    });
    const other = invoke(['--jobs', '--actor', 'different-actor']);
    expect(other.status, other.stderr + other.stdout).toBe(0);
    expect(JSON.parse(other.stdout).data).toMatchObject({
      entries: [],
      excludedActorCount: 2,
      scannedCount: 2,
    });
    for (const flags of [
      ['--jobs'],
      ['--jobs', '--actor', 'inventory-test', '--cursor', 'false'],
      ['--jobs', '--actor', 'inventory-test', '--cursor', 'not-json'],
      ['--jobs', '--actor', 'inventory-test', '--limit', '101'],
      ['--jobs', '--actor', 'inventory-test', '--offset', '1'],
    ]) {
      const result = invoke(flags);
      expect(result.status, result.stderr + result.stdout).toBe(6);
      expect(JSON.parse(result.stdout).success).toBe(false);
    }
    expect(
      getBrainNativeDb(root)
        ?.prepare('SELECT status,attempts FROM main.background_jobs WHERE id=?')
        .get(pending.jobId),
    ).toMatchObject({ status: 'pending', attempts: 0 });
    expect(
      getBrainNativeDb(root)
        ?.prepare("SELECT invalid_at FROM main.brain_observations WHERE id='O-stub'")
        .get()?.invalid_at,
    ).toBeNull();
  });

  it('retrieves, prepares, applies, inspects and rolls back through independent CLI processes', () => {
    const assessed = invoke(['--dry-run']);
    expect(assessed.status, assessed.stderr + assessed.stdout).toBe(0);
    const proposal = JSON.parse(assessed.stdout).data.proposals[0];
    expect(proposal).toMatchObject({ projectId: 'repair-cli' });
    const file = join(root, 'proposal.json');
    writeFileSync(file, JSON.stringify(proposal));
    const prepared = invoke(['--prepare', file, '--actor', 'cli-test']);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    const pending = JSON.parse(prepared.stdout).data;
    expect(pending.jobStatus).toBe('pending');
    const identity = ['--actor', 'cli-test', '--proposal-id', proposal.id];
    const applied = invoke(['--apply', pending.jobId, ...identity]);
    expect(applied.status, applied.stderr + applied.stdout).toBe(0);
    const receipt = JSON.parse(applied.stdout).data;
    expect(receipt).toMatchObject({ id: proposal.id, state: 'repaired' });
    const inspected = invoke(['--inspect', pending.jobId, ...identity, '--limit', '1']);
    expect(inspected.status, inspected.stderr + inspected.stdout).toBe(0);
    expect(JSON.parse(inspected.stdout).data).toMatchObject({
      status: 'complete',
      receipt,
      ledgerComplete: false,
    });
    const repeated = invoke(['--resume', pending.jobId, ...identity]);
    expect(repeated.status, repeated.stderr + repeated.stdout).toBe(0);
    expect(JSON.parse(repeated.stdout).data).toEqual(receipt);
    const rollbackFlags = [
      '--rollback',
      receipt.id,
      '--actor',
      'cli-test',
      '--proposal-id',
      'cli-recovery',
    ];
    const rollback = invoke(rollbackFlags);
    expect(rollback.status, rollback.stderr + rollback.stdout).toBe(0);
    expect(JSON.parse(rollback.stdout).data).toMatchObject({
      state: 'repaired',
      id: 'cli-recovery',
    });
    const repeatRollback = invoke(rollbackFlags);
    expect(repeatRollback.status, repeatRollback.stderr + repeatRollback.stdout).toBe(0);
    expect(JSON.parse(repeatRollback.stdout).data).toEqual(JSON.parse(rollback.stdout).data);
    const corrected = invoke(['--inspect', pending.jobId, ...identity]);
    expect(corrected.status, corrected.stderr + corrected.stdout).toBe(0);
    expect(JSON.parse(corrected.stdout).data).toMatchObject({
      receipt,
      rollbackReceipt: { id: 'cli-recovery' },
    });
    for (const operation of ['--apply', '--resume']) {
      const historical = invoke([operation, pending.jobId, ...identity]);
      expect(historical.status, historical.stderr + historical.stdout).toBe(6);
      expect(JSON.parse(historical.stdout)).toMatchObject({
        success: false,
        error: {
          codeName: 'E_REPAIR_ROLLED_BACK',
          details: {
            recoveryState: {
              state: 'rolled-back',
              originalReceipt: receipt,
              rollbackReceipt: JSON.parse(rollback.stdout).data,
            },
          },
        },
      });
    }

    expect(
      getBrainNativeDb(root)
        ?.prepare("SELECT invalid_at FROM main.brain_observations WHERE id='O-stub'")
        .get()?.invalid_at,
    ).toBeNull();
  }, 120000);

  it('rejects stale proposals without relabeling failed attempts or discarding intervening edits', () => {
    const assessed = invoke(['--dry-run']);
    expect(assessed.status, assessed.stderr + assessed.stdout).toBe(0);
    const proposal = JSON.parse(assessed.stdout).data.proposals[0];
    const file = join(root, 'proposal.json');
    writeFileSync(file, JSON.stringify(proposal));
    const prepared = invoke(['--prepare', file, '--actor', 'cli-test']);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    const pending = JSON.parse(prepared.stdout).data;
    getBrainNativeDb(root)
      ?.prepare(
        "UPDATE main.brain_observations SET title='Preserved real finding' WHERE id='O-stub'",
      )
      .run();
    const identity = ['--actor', 'cli-test', '--proposal-id', proposal.id];
    const stale = invoke(['--apply', pending.jobId, ...identity]);
    expect(stale.status, stale.stderr + stale.stdout).toBe(6);
    expect(JSON.parse(stale.stdout)).toMatchObject({ success: false });
    const cancel = invoke(['--cancel', pending.jobId, ...identity]);
    expect(cancel.status, cancel.stderr + cancel.stdout).toBe(0);
    const resume = invoke(['--resume', pending.jobId, ...identity]);
    expect(resume.status, resume.stderr + resume.stdout).toBe(6);
    const inspected = invoke(['--inspect', pending.jobId, ...identity]);
    expect(inspected.status, inspected.stderr + inspected.stdout).toBe(0);
    expect(JSON.parse(cancel.stdout).data.requested).toBe(false);
    expect(JSON.parse(inspected.stdout).data).toMatchObject({
      status: 'failed',
      attempts: 1,
      receipt: null,
    });
    expect(JSON.parse(stale.stdout).error.details.attemptFailure).toMatchObject({
      attempt: { status: 'failed', errorCode: 'E_REPAIR_STALE' },
    });
    expect(
      getBrainNativeDb(root)
        ?.prepare("SELECT title,invalid_at FROM main.brain_observations WHERE id='O-stub'")
        .get(),
    ).toMatchObject({ title: 'Preserved real finding', invalid_at: null });
  }, 120000);

  it('explicitly resumes a cancelled prepared job without discarding its prior outcome', () => {
    const assessed = invoke(['--dry-run']);
    expect(assessed.status, assessed.stderr + assessed.stdout).toBe(0);
    const proposal = JSON.parse(assessed.stdout).data.proposals[0];
    const file = join(root, 'proposal.json');
    writeFileSync(file, JSON.stringify(proposal));
    const prepared = invoke(['--prepare', file, '--actor', 'cli-test']);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    const pending = JSON.parse(prepared.stdout).data;
    const identity = ['--actor', 'cli-test', '--proposal-id', proposal.id];
    const cancelled = invoke(['--cancel', pending.jobId, ...identity]);
    expect(cancelled.status, cancelled.stderr + cancelled.stdout).toBe(0);
    expect(JSON.parse(cancelled.stdout).data).toMatchObject({
      requested: true,
      inspection: { status: 'cancelled' },
    });
    const wrongActor = invoke([
      '--resume',
      pending.jobId,
      '--actor',
      'other',
      '--proposal-id',
      proposal.id,
    ]);
    expect(wrongActor.status, wrongActor.stderr + wrongActor.stdout).toBe(6);
    const resumed = invoke(['--resume', pending.jobId, ...identity]);
    expect(resumed.status, resumed.stderr + resumed.stdout).toBe(0);
    const inspected = invoke(['--inspect', pending.jobId, ...identity]);
    expect(inspected.status, inspected.stderr + inspected.stdout).toBe(0);
    expect(JSON.parse(inspected.stdout).data).toMatchObject({
      status: 'complete',
      attempts: 1,
      ledgerComplete: true,
    });
    expect(
      JSON.parse(inspected.stdout).data.ledger.some((entry: KnowledgeRepairLedgerEntry) =>
        entry.key.startsWith('knowledge_repair_retry:'),
      ),
    ).toBe(true);
  }, 120000);
  it('refuses rollback after conflicting affected-row changes and preserves the committed receipt', () => {
    const repaired = invoke(['--fix', '--actor', 'cli-test']);
    expect(repaired.status, repaired.stderr + repaired.stdout).toBe(0);
    const { receipts } = JSON.parse(repaired.stdout).data;
    expect(receipts).toHaveLength(1);
    const [receipt] = receipts;
    expect(receipt.state).toBe('repaired');
    getBrainNativeDb(root)
      ?.prepare(
        "UPDATE main.brain_observations SET title='User correction after repair' WHERE id='O-stub'",
      )
      .run();
    const rollback = invoke([
      '--rollback',
      receipt.id,
      '--actor',
      'cli-test',
      '--proposal-id',
      'conflicting-recovery',
    ]);
    expect(rollback.status, rollback.stderr + rollback.stdout).toBe(6);
    const inspected = invoke([
      '--inspect',
      receipt.execution.jobId,
      '--actor',
      'cli-test',
      '--proposal-id',
      receipt.id,
    ]);
    expect(inspected.status, inspected.stderr + inspected.stdout).toBe(0);
    expect(JSON.parse(inspected.stdout).data).toMatchObject({
      status: 'complete',
      receipt,
      rollbackReceipt: null,
    });
    const row = getBrainNativeDb(root)
      ?.prepare("SELECT title,invalid_at FROM main.brain_observations WHERE id='O-stub'")
      .get();
    expect(row?.title).toBe('User correction after repair');
    expect(row?.invalid_at).not.toBeNull();
  }, 120000);
});
