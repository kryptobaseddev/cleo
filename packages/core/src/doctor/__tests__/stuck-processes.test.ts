/**
 * Tests for the `stuck_processes` doctor row (T14876): CLEO-owned processes
 * (admission-ledger runs, orchestrate workers, NEXUS lock holders) that
 * exceeded their expected runtime, stopped heartbeating, or were orphaned.
 * Every reader is injected: no real `ps`, store or network.
 *
 * @task T14876
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerRecord } from '../../orchestrate/worker-records.js';
import type { LedgerEntry } from '../../resources/admission-ledger.js';
import {
  assessStuckProcesses,
  type StuckProcessInput,
  type StuckProcessReaders,
  stuckProcessesDoctorCheck,
} from '../stuck-processes.js';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const MIN = 60_000;
const HOST = 'mini';

/** One `ps -A -o pid=,ppid=,pgid=,rss=,pcpu=,etime=,tty=,args=` line. */
function ps(pid: number, ppid: number, pgid: number, etime: string, args: string): string {
  return `${pid} ${ppid} ${pgid} 10240 1.0 ${etime} ?? ${args}`;
}

function entry(over: Partial<LedgerEntry> & Pick<LedgerEntry, 'pid'>): LedgerEntry {
  return {
    id: `${over.pid}-1-x`,
    nonce: 'n',
    host: HOST,
    startedAt: null,
    label: 'run:test-run',
    command: 'pnpm vitest run',
    cwd: null,
    footprintBytes: 1,
    state: 'admitted',
    enqueuedAtMs: NOW - 90 * MIN,
    admittedAtMs: NOW - 90 * MIN,
    heartbeatAtMs: NOW - 5_000,
    toolGroups: [],
    ...over,
  };
}

function worker(over: Partial<WorkerRecord> & Pick<WorkerRecord, 'pid'>): WorkerRecord {
  return {
    recordId: 'r1',
    taskId: 'T1',
    instanceId: 'claude-code-1',
    agentId: 'a1',
    provider: 'claude-code',
    pgid: null,
    worktree: '/wt/T1',
    leadMailbox: null,
    sessionId: 'ses_1',
    startedAt: new Date(NOW - 300 * MIN).toISOString(),
    stoppedAt: null,
    ...over,
  } as WorkerRecord;
}

function input(over: Partial<StuckProcessInput>): StuckProcessInput {
  return { nowMs: NOW, host: HOST, ps: '', ledger: [], workers: [], nexusLocks: [], ...over };
}

describe('assessStuckProcesses (T14876)', () => {
  it('reports an admitted run past its class runtime with pid, age, redacted command, task and stop command', () => {
    const r = assessStuckProcesses(
      input({
        ps: ps(100, 50, 100, '01:31:00', 'node cleo run -- pnpm vitest run'),
        ledger: [entry({ pid: 100, task: 'T42', command: 'GITHUB_TOKEN=s3cret pnpm vitest run' })],
      }),
    );
    expect(r.state).toBe('stuck');
    expect(r.stuck).toHaveLength(1);
    const p = r.stuck[0];
    expect(p).toMatchObject({ pid: 100, source: 'admission-run', task: 'T42', ageSec: 5460 });
    expect(p?.reasons.join()).toContain('past the 60 min expected for run:test-run');
    expect(p?.command).not.toContain('s3cret');
    expect(p?.stopCommand).toBe('kill -TERM 100');
  });

  it('reports a young run whose heartbeat stopped (no progress), and its parent gone', () => {
    const r = assessStuckProcesses(
      input({
        ps: ps(101, 1, 101, '10:00', 'node cleo run -- tsc -b'),
        ledger: [
          entry({
            pid: 101,
            label: 'run:scoped-build',
            enqueuedAtMs: NOW - 10 * MIN,
            admittedAtMs: NOW - 10 * MIN,
            heartbeatAtMs: NOW - 8 * MIN,
          }),
        ],
      }),
    );
    expect(r.stuck[0]?.reasons).toEqual([
      'no heartbeat for 8 min (no progress)',
      'parent gone (reparented to init)',
    ]);
  });

  it('leaves a healthy run, a waiting run and another host alone', () => {
    const r = assessStuckProcesses(
      input({
        ps: [ps(102, 50, 102, '05:00', 'a'), ps(103, 50, 103, '02:00:00', 'b')].join('\n'),
        ledger: [
          entry({ pid: 102, enqueuedAtMs: NOW - 5 * MIN, admittedAtMs: NOW - 5 * MIN }),
          entry({ pid: 103, state: 'waiting', enqueuedAtMs: NOW - 120 * MIN }),
          entry({ pid: 103, host: 'other' }),
        ],
      }),
    );
    expect(r).toEqual({ state: 'ok', stuck: [], unknown: [] });
  });

  it('reports the tool group a gone holder left running as orphaned, stopped by group', () => {
    const r = assessStuckProcesses(
      input({
        ps: [
          ps(5000, 1, 5000, '20:00', 'node vitest/vitest.mjs run'),
          ps(5001, 5000, 5000, '19:00', 'node vitest worker'),
        ].join('\n'),
        ledger: [
          entry({
            pid: 104,
            enqueuedAtMs: NOW - 21 * MIN,
            admittedAtMs: NOW - 21 * MIN,
            toolGroups: [5000],
          }),
        ],
      }),
    );
    expect(r.stuck).toHaveLength(1);
    expect(r.stuck[0]).toMatchObject({
      pid: 5000,
      source: 'orphaned-tool',
      stopCommand: 'kill -TERM -- -5000',
    });
    expect(r.stuck[0]?.reasons[0]).toContain('holder (pid 104) is gone');
  });

  it('never reports a recycled pid (process started after CLEO recorded it)', () => {
    const r = assessStuckProcesses(
      input({
        ps: ps(105, 50, 105, '01:00', 'unrelated'),
        ledger: [entry({ pid: 105 })],
      }),
    );
    expect(r.stuck).toEqual([]);
  });

  it('reports an open worker past the worker runtime with its task and session', () => {
    const r = assessStuckProcesses(
      input({
        ps: [ps(200, 1, 200, '05:00:00', 'claude -p'), ps(201, 1, 201, '01:00:00', 'claude')].join(
          '\n',
        ),
        workers: [
          worker({ pid: 200, pgid: 200 }),
          worker({ pid: 201, startedAt: new Date(NOW - 60 * MIN).toISOString() }),
        ],
      }),
    );
    expect(r.stuck).toHaveLength(1);
    expect(r.stuck[0]).toMatchObject({
      pid: 200,
      source: 'worker',
      task: 'T1',
      session: 'ses_1',
      stopCommand: 'kill -TERM -- -200',
    });
  });

  it('reports a NEXUS lock holder past its runtime', () => {
    const r = assessStuckProcesses(
      input({
        ps: ps(300, 50, 300, '31:00', 'node cleo nexus analyze'),
        nexusLocks: [{ lock: 'nexus-reindex.lock', pid: 300, writtenAtMs: NOW - 30 * MIN }],
      }),
    );
    expect(r.stuck[0]).toMatchObject({ pid: 300, source: 'nexus-lock' });
  });

  it('is unknown, never ok, when ps or a source cannot be read', () => {
    expect(assessStuckProcesses(input({ ps: null })).state).toBe('unknown');
    const r = assessStuckProcesses(input({ workers: null }));
    expect(r.state).toBe('unknown');
    expect(r.unknown).toEqual(['worker records unreadable']);
  });
});

describe('stuckProcessesDoctorCheck (T14876)', () => {
  afterEach(() => vi.restoreAllMocks());

  const base: StuckProcessReaders = {
    now: () => NOW,
    host: () => HOST,
    workers: async () => [],
    lock: () => null,
  };

  it('warns with each stuck process and a stop command, and never signals anything', async () => {
    const kill = vi.spyOn(process, 'kill');
    const check = await stuckProcessesDoctorCheck('/nonexistent-project', {
      ...base,
      ps: async () => ps(100, 50, 100, '01:31:00', 'node cleo run'),
      ledger: () => [entry({ pid: 100, task: 'T42' })],
    });
    expect(kill).not.toHaveBeenCalled();
    expect(check.check).toBe('stuck_processes');
    expect(check.status).toBe('warning');
    expect(check.message).toContain('pid 100 run:test-run (T42)');
    expect(check.fix).toContain('kill -TERM 100');
    expect(check.fix).toContain('never stops these itself');
  });

  it('is ok when nothing looks stuck', async () => {
    const check = await stuckProcessesDoctorCheck('/nonexistent-project', {
      ...base,
      ps: async () => '',
      ledger: () => [],
    });
    expect(check.status).toBe('ok');
  });

  it('reports unknown with the reason when ps fails or a reader throws', async () => {
    const check = await stuckProcessesDoctorCheck('/nonexistent-project', {
      ...base,
      ps: async () => null,
      ledger: () => [],
    });
    expect(check.status).toBe('warning');
    expect(check.message).toBe('unknown: ps failed: process ages are unknown');

    const partial = await stuckProcessesDoctorCheck('/nonexistent-project', {
      ...base,
      ps: async () => '',
      ledger: () => {
        throw new Error('corrupt');
      },
    });
    expect(partial.details.state).toBe('unknown');
    expect(partial.message).toContain('admission ledger unreadable');
  });
});

describe('NEXUS lock names (T14876)', () => {
  it('match the modules that own the locks', async () => {
    const own = await import('../stuck-processes.js');
    const { INLINE_REFRESH_LOCK_FILE } = await import('../../nexus/freshness.js');
    const { REINDEX_ON_MERGE_LOCK_FILE } = await import('../../nexus/reindex-on-merge.js');
    expect(own.INLINE_REFRESH_LOCK_FILE).toBe(INLINE_REFRESH_LOCK_FILE);
    expect(own.REINDEX_ON_MERGE_LOCK_FILE).toBe(REINDEX_ON_MERGE_LOCK_FILE);
  });
});
