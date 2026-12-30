/**
 * `cleo cloud status`: the per-store sync clause reports held writes
 * (journal spec §3.5 Rule 5, T13271).
 *
 * @task T13271
 */

import type { CloudStatusSyncStream, CloudSyncUnknown } from '@cleocode/contracts';
import { describe, expect, it } from 'vitest';
import { syncStreamClause } from '../nexus-cloud-cli.js';

const unknown: CloudSyncUnknown = { known: false, needs: 'S4', reason: 'not yet' };

const noUndo: CloudStatusSyncStream['undo'] = {
  bytes: 0,
  budget: 100,
  state: 'ok',
  exceededAt: null,
};

const noSeen: CloudStatusSyncStream['seenTxns'] = { rows: 0, bytes: 0, byStream: {} };

const stream = (
  held: CloudStatusSyncStream['held'],
  undo: CloudStatusSyncStream['undo'] = noUndo,
  seenTxns: CloudStatusSyncStream['seenTxns'] = noSeen,
): CloudStatusSyncStream => ({
  scope: 'project',
  stream: null,
  dbPath: 'cleo.db',
  journalInstalled: true,
  flags: { capture: true, seal: true, push: false, pull: false, strict: false },
  unsealedOps: 0,
  oldestUnsealedAtMs: null,
  lastSealedSeq: 4,
  genesisCut: null,
  genesisPending: false,
  quarantined: {},
  suspectTables: [],
  held,
  undo,
  seenTxns,
  unsentOps: { known: false, needs: 'T12343', reason: 'not yet' },
  lastPushedSeq: unknown,
  lastPulledSeq: unknown,
  serverHeadSeq: unknown,
  devices: unknown,
  openConflicts: unknown,
  lag: unknown,
});

describe('cloud status sync clause (T13271)', () => {
  it('names held writes, and how many are older than the warn age', () => {
    const row = {
      table: 'tasks_tasks',
      uid: 'k',
      txn: 'r:1',
      heldAt: '2026-09-01T00:00:00.000Z',
      reason: 'dangling-ref on tasks_tasks/k [parent_id]',
    };
    expect(
      syncStreamClause(stream({ count: 2, oldestAt: row.heldAt, long: [row], warnDays: 7 })),
    ).toContain('2 held by a rebase (1 older than 7 days)');
    expect(
      syncStreamClause(stream({ count: 1, oldestAt: row.heldAt, long: [], warnDays: 7 })),
    ).toContain('; 1 held by a rebase;');
  });

  it('names who turned sync off on purpose (T16333)', () => {
    const none = { count: 0, oldestAt: null, long: [], warnDays: 7 };
    const disabled = { at: '2026-12-28', by: 'agent-a', sessionId: 'ses-1', reason: 'backlog' };
    expect(syncStreamClause({ ...stream(none), disabled })).toContain(
      'turned off on purpose by agent-a (session ses-1) at 2026-12-28: backlog;',
    );
  });

  it('says nothing about holds when there are none', () => {
    expect(
      syncStreamClause(stream({ count: 0, oldestAt: null, long: [], warnDays: 7 })),
    ).not.toContain('held');
  });

  it('says from 80% of the undo budget what waits, why and what to run, never a new replica (T16418)', () => {
    const none = { count: 0, oldestAt: null, long: [], warnDays: 7 };
    const MIB = 1024 * 1024;
    expect(
      syncStreamClause(
        stream(none, { bytes: 85 * MIB, budget: 100 * MIB, state: 'warn', exceededAt: null }),
      ),
    ).toContain('undo takes 85.0 MiB of 100.0 MiB (85%)');
    const full = syncStreamClause(
      stream(none, {
        bytes: 120 * MIB,
        budget: 100 * MIB,
        state: 'exceeded',
        exceededAt: '2026-10-05T00:00:00.000Z',
        waiting: { changes: 7, reason: 'the push is refused', command: 'cleo cloud sync' },
      }),
    );
    expect(full).toContain(
      '7 local change(s) wait to be sent and their undo takes 120.0 MiB of 100.0 MiB (120%, full since 2026-10-05T00:00:00.000Z): the push is refused. Nothing is dropped and work here goes on; run `cleo cloud sync`',
    );
    expect(full).not.toMatch(/rebind|replica/);
    expect(syncStreamClause(stream(none))).not.toContain('undo');
  });
});

describe('cloud status sync clause: the seen-txn ledger (T13317)', () => {
  const none = { count: 0, oldestAt: null, long: [], warnDays: 7 };
  it('names the seen-txn rows and their size, and says nothing while empty', () => {
    expect(
      syncStreamClause(stream(none, noUndo, { rows: 1200, bytes: 30_720, byStream: { s: 1200 } })),
    ).toContain('1200 seen txn(s), about 30 KiB');
    expect(
      syncStreamClause(stream(none, noUndo, { rows: 3, bytes: 90, byStream: { s: 3 } })),
    ).toContain('3 seen txn(s), about 0.1 KiB');
    expect(syncStreamClause(stream(none))).not.toContain('seen txn');
  });
});

describe('cloud status sync clause: the stream position (T13370)', () => {
  const none = { count: 0, oldestAt: null, long: [], warnDays: 7 };
  it('names the home stream, its cut, unsent ops and pull position once the journal knows them', () => {
    const line = syncStreamClause({
      ...stream(none),
      scope: 'global',
      stream: 'home:u1',
      genesisCut: 12,
      genesisPending: false,
      unsealedOps: 1,
      unsentOps: { known: true, value: 3 },
      lastPulledSeq: { known: true, value: 40 },
    });
    expect(line).toContain('Sync (global home:u1)');
    expect(line).toContain('cut at 12');
    expect(line).toContain('3 unsent, 1 of them unsealed');
    expect(line).toContain('pulled to 40');
    expect(line).not.toContain('server fields unknown');
  });

  it('flags a cut whose checkpoint is not yet stored, and says nothing before a cut', () => {
    expect(syncStreamClause({ ...stream(none), genesisCut: 5, genesisPending: true })).toContain(
      'cut at 5 (checkpoint not yet stored)',
    );
    const before = syncStreamClause(stream(none));
    expect(before).not.toContain('cut at');
    // T13717: the real state, never a slice that shipped.
    expect(before).not.toMatch(/T12343|S4|server fields unknown/);
    // The fact's own reason is what is shown.
    expect(before).toContain('not yet');
  });
});

describe('cloud status sync clause: live server facts (T13717)', () => {
  const none = { count: 0, oldestAt: null, long: [], warnDays: 7 };
  it('shows last pushed, pulled, server head, lag and synced devices once known', () => {
    const line = syncStreamClause({
      ...stream(none),
      unsentOps: { known: true, value: 0 },
      lastPushedSeq: { known: true, value: 8 },
      lastPulledSeq: { known: true, value: 9 },
      serverHeadSeq: { known: true, value: 9 },
      lag: { known: true, value: { ops: 0, ms: 0 } },
      devices: { known: true, value: [{ deviceId: 'd1', lastSyncAt: null }] },
    });
    expect(line).toContain('pushed to 8');
    expect(line).toContain('pulled to 9');
    expect(line).toContain('server head 9');
    expect(line).toContain('lag 0 op(s)');
    expect(line).toContain('1 device(s) synced');
    expect(line).not.toMatch(/T12343|S4|server fields unknown|server head not read/);
  });

  it('names received changes that wait and the error of a failed apply (T16195)', () => {
    const line = syncStreamClause({
      ...stream(none),
      incoming: { waiting: 4, staged: 3, pending: 1, heldSkew: 0, refusedSchema: 0 },
      applyError: { at: '2026-12-28T00:00:00.000Z', message: 'boom' },
    });
    expect(line).toContain('4 received, not applied');
    expect(line).toContain('last apply FAILED at 2026-12-28T00:00:00.000Z: boom');
  });

  it('names the readable state, why it is blocked and the tables that differ (T15185)', () => {
    expect(syncStreamClause(stream(none))).not.toContain('readable');
    const line = syncStreamClause({
      ...stream(none),
      readable: [
        {
          stream: 'project:p1',
          state: 'trial',
          blocked: 'server update needed',
          comparison: {
            status: 'mismatch',
            maySwitch: false,
            closedAt: null,
            differences: [{ stream: 'project:p1', table: 'tasks_tasks', what: 'rows' }],
            missingFiles: [{ stream: 'project:p1', table: 'docs_attachments', count: 1 }],
          },
        },
      ],
    });
    expect(line).toContain(
      'readable sync of project:p1: trial (blocked: server update needed, last comparison mismatch in tasks_tasks, docs_attachments)',
    );
  });

  it('says the server head was not read when the journal is live but the server was not asked', () => {
    const line = syncStreamClause({ ...stream(none), unsentOps: { known: true, value: 2 } });
    expect(line).toContain('server head not read');
    expect(line).not.toMatch(/T12343|S4/);
  });
});
