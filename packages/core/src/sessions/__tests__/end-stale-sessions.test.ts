/**
 * Bulk-end stale sessions: `cleo session end --stale <age>` (T14708).
 *
 * - AC1: a dry run lists the stale sessions and writes nothing; `apply` marks
 *   them `ended` and keeps every record;
 * - AC2: the caller, a session active within the age, one holding a live claim,
 *   one a live agent runs, one with an unreleased Orca dispatch, one bound to a
 *   still-running harness (same pid and start time) and one bound by a provider
 *   session id (`CLAUDE_CODE_SESSION_ID`, through the real `resolveTerminalKeys`
 *   path: no process is recorded, so its liveness is unknown) are never
 *   selected; a recycled harness pid is not live, and a tab key whose scoped
 *   harness is dead is judged by that harness;
 * - T14741: a provider-bound session (`CLAUDE_CODE_SESSION_ID` through the
 *   real `resolveTerminalKeys`, under a `claude` harness) records that harness
 *   process beside its key, so it ends once the harness is gone and stays while
 *   it runs; the tab or pane key it bound beside it is judged by that harness;
 *   a harness resumed under the same id records itself and keeps the session;
 *   adopting a human's tab session still works and records no harness;
 * - AC3: one backup is requested for the whole batch, also when a write fails
 *   partway (the result names the sessions ended before it).
 *
 * Real task store under an isolated CLEO_HOME (worktree-lock release is the
 * shared `releaseSessionWorktreeLocks` path the gc tests cover).
 *
 * @task T14708
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fixtureAttempt,
  fixtureLaunch,
} from '../../../../adapters/src/__tests__/orca-execution-fixture.js';
import { recordWorker } from '../../orchestrate/worker-records.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  listSessionBindingKeys,
  resolveTerminalBinding,
} from '../../store/session-store.js';
import { endStaleSessions } from '../index.js';
import {
  type ProcessAncestor,
  readProcessEntry,
  resolveTerminalKeys,
  type TerminalKey,
} from '../terminal-identity.js';

const CALLER = 'ses_20261101000000_caller';
const STALE_A = 'ses_20261110000000_stale1';
const STALE_B = 'ses_20261110000000_stale2';
const RECENT = 'ses_20261205000000_recent';
const CLAIMING = 'ses_20261110000000_claim0';
const LIVE_AGENT = 'ses_20261110000000_agent0';
const HARNESS = 'ses_20261110000000_harnes';
const PROVIDER = 'ses_20261110000000_claude';
const PROVIDER_TAB = 'ses_20261110000000_cldtab';
const ORCA = 'ses_20261110000000_orca00';
const DEAD_TAB = 'ses_20261110000000_deadtb';
const RECYCLED = 'Thu Jan 1 00:00:00 1970';
const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_PID = 434343;

/** A harness binding key for this test process, with the given start time. */
function harnessKey(startedAt: string, under = ''): TerminalKey {
  return {
    key: `harness:claude:${process.pid}@${startedAt}${under ? `|${under}` : ''}`,
    source: 'process',
    kind: 'harness',
  };
}

/** A tab key with no process of its own. */
const TAB_KEY: TerminalKey = {
  key: 'env:TERM_SESSION_ID=w0t0p0:dead-tab',
  source: 'TERM_SESSION_ID',
  kind: 'terminal',
};

function session(id: string, lastSeenMs: number): Session {
  const at = new Date(lastSeenMs).toISOString();
  return {
    id,
    name: `session-${id}`,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    lastActivity: at,
  };
}

/** Start time of this test process, as `ps` reports it. */
function liveStart(): string {
  return String(readProcessEntry(process.pid)?.startedAt);
}

/**
 * Keys a Claude Code tool call resolves through the real resolver: `bash -c`
 * under a `claude` harness (this process's pid, with `harnessStart`).
 */
function claudeKeys(
  sessionId: string,
  harnessStart: string,
  extraEnv: Record<string, string> = {},
): TerminalKey[] {
  const table: Record<number, ProcessAncestor> = {
    900: { pid: 900, ppid: process.pid, startedAt: 'S', command: 'bash' },
    [process.pid]: { pid: process.pid, ppid: 1, startedAt: harnessStart, command: 'claude' },
  };
  return resolveTerminalKeys({
    env: { CLAUDE_CODE_SESSION_ID: sessionId, ...extraEnv },
    ppid: 900,
    lookupProcess: (pid) => table[pid] ?? null,
    lookupArgs: (pid) => (pid === 900 ? 'bash -c "cleo session start"' : 'claude'),
  });
}

const STALE_7D = { stale: '7d', staleAgeMs: 7 * DAY_MS };

describe('cleo session end --stale (T14708)', () => {
  let env: TestDbEnv;
  const now = Date.now();
  const old = now - 20 * DAY_MS;
  const staleOpts = {
    callerSessionId: CALLER,
    now,
    isAlive: (pid: number) => pid === LIVE_PID,
  };

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    vi.stubEnv('CLEO_SESSION_ID', '');
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Claimed', status: 'pending', priority: 'medium' },
    ]);
    for (const id of [
      CALLER,
      STALE_A,
      STALE_B,
      CLAIMING,
      LIVE_AGENT,
      HARNESS,
      PROVIDER,
      PROVIDER_TAB,
      ORCA,
    ]) {
      await env.accessor.upsertSingleSession(session(id, old));
    }
    await env.accessor.upsertSingleSession(session(RECENT, now - DAY_MS));
    // HARNESS: an idle lead/human tab whose harness (this process) still runs.
    // STALE_A: bound to the same pid under another start time (a recycled pid).
    const started = readProcessEntry(process.pid)?.startedAt;
    expect(started).toBeTruthy();
    await bindTerminalToSession(HARNESS, env.tempDir, [harnessKey(String(started))]);
    await bindTerminalToSession(STALE_A, env.tempDir, [harnessKey(RECYCLED)]);
    // PROVIDER: an idle Claude Code tab, bound with the keys the real resolver
    // gives there. The env is passed whole, so the host's own terminal or CI
    // variables (GITHUB_RUN_ID, TERM_SESSION_ID, TMUX_PANE...) never leak in.
    // No key records a process, so nothing can prove the tab gone.
    const providerKeys = resolveTerminalKeys({
      env: { CLAUDE_CODE_SESSION_ID: 'claude-tab-idle' },
    });
    expect(providerKeys.some((k) => k.kind === 'provider')).toBe(true);
    await bindTerminalToSession(PROVIDER, env.tempDir, providerKeys);
    // PROVIDER_TAB: the same inside a terminal tab (or a CI job): a provider
    // key AND a tab key, neither naming a process.
    const tabbedKeys = resolveTerminalKeys({
      env: {
        CLAUDE_CODE_SESSION_ID: 'claude-tab-in-terminal',
        TERM_SESSION_ID: 'w0t1p0:claude-terminal',
      },
    });
    expect(new Set(tabbedKeys.map((k) => k.kind))).toEqual(new Set(['provider', 'terminal']));
    expect(await bindTerminalToSession(PROVIDER_TAB, env.tempDir, tabbedKeys)).toHaveLength(2);
    // ORCA: a dispatch whose resources are not released; its pid is unknown.
    await recordWorker(
      {
        taskId: 'T4',
        instanceId: 'inst-t4',
        agentId: 'agent-t4',
        provider: 'codex',
        pid: null,
        pgid: null,
        worktree: join(env.tempDir, 'wt-T4'),
        leadMailbox: null,
        sessionId: ORCA,
        execution: fixtureAttempt({
          launch: {
            ...fixtureLaunch,
            taskId: 'T4',
            instanceId: 'inst-t4',
            agentId: 'agent-t4',
            workerSessionId: ORCA,
            harness: 'codex',
            worktreePath: join(env.tempDir, 'wt-T4'),
          },
        }),
      },
      env.tempDir,
    );
    await env.accessor.claimTask('T001', { sessionId: CLAIMING, agentId: null, mode: 'acquire' });
    await recordWorker(
      {
        taskId: 'T3',
        instanceId: 'inst-t3',
        agentId: 'spawn-agent-t3',
        provider: 'claude-code',
        pid: LIVE_PID,
        pgid: null,
        worktree: join(env.tempDir, 'wt-T3'),
        leadMailbox: null,
        sessionId: LIVE_AGENT,
      },
      env.tempDir,
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  it('dry-runs, then ends only unguarded stale sessions with one backup, keeping records', async () => {
    const requestBackup = vi.fn(async () => undefined);
    const opts = {
      callerSessionId: CALLER,
      now,
      isAlive: (pid: number) => pid === LIVE_PID,
      requestBackup,
    };
    const params = { stale: '7d', staleAgeMs: 7 * DAY_MS };
    const excluded = [
      { sessionId: CALLER, reason: 'caller' },
      { sessionId: CLAIMING, reason: 'live-claim' },
      { sessionId: LIVE_AGENT, reason: 'live-agent' },
      { sessionId: ORCA, reason: 'orca-custody' },
      { sessionId: HARNESS, reason: 'live-harness' },
      { sessionId: PROVIDER, reason: 'liveness-unknown' },
      { sessionId: PROVIDER_TAB, reason: 'liveness-unknown' },
    ];

    const preview = await endStaleSessions(env.tempDir, params, opts);
    expect(preview.ended.sort()).toEqual([STALE_A, STALE_B]);
    expect(preview.excluded).toEqual(expect.arrayContaining(excluded));
    expect(preview.excluded).toHaveLength(7);
    expect(preview).toMatchObject({ recent: 1, dryRun: true, backupRequested: false });
    expect((await getSession(STALE_A, env.tempDir))?.status).toBe('active');
    expect(requestBackup).not.toHaveBeenCalled();

    const applied = await endStaleSessions(env.tempDir, { ...params, apply: true }, opts);
    expect(applied.ended.sort()).toEqual([STALE_A, STALE_B]);
    expect(applied).toMatchObject({ dryRun: false, backupRequested: true });
    expect(requestBackup).toHaveBeenCalledTimes(1);
    for (const id of [STALE_A, STALE_B]) {
      const row = await getSession(id, env.tempDir);
      expect(row?.status).toBe('ended');
      expect(row?.endedAt).toBeTruthy();
    }
    for (const id of [
      CALLER,
      RECENT,
      CLAIMING,
      LIVE_AGENT,
      HARNESS,
      PROVIDER,
      PROVIDER_TAB,
      ORCA,
    ]) {
      expect((await getSession(id, env.tempDir))?.status).toBe('active');
    }
  });

  it('judges a tab key by the harness scoped to it, and keeps a tab key with none', async () => {
    await env.accessor.upsertSingleSession(session(DEAD_TAB, old));
    await bindTerminalToSession(DEAD_TAB, env.tempDir, [TAB_KEY]);
    const params = { stale: '7d', staleAgeMs: 7 * DAY_MS };
    const opts = { callerSessionId: CALLER, now, isAlive: (pid: number) => pid === LIVE_PID };
    const unknown = await endStaleSessions(env.tempDir, params, opts);
    expect(unknown.excluded).toContainEqual({ sessionId: DEAD_TAB, reason: 'liveness-unknown' });
    expect(unknown.ended).not.toContain(DEAD_TAB);
    // The harness that ran under that tab is recorded, and its pid was recycled.
    await bindTerminalToSession(DEAD_TAB, env.tempDir, [harnessKey(RECYCLED, TAB_KEY.key)]);
    const judged = await endStaleSessions(env.tempDir, params, opts);
    expect(judged.ended).toContain(DEAD_TAB);
  });

  it('judges a provider-bound session by the harness process recorded beside it (T14741)', async () => {
    const started = liveStart();
    const LIVE = 'ses_20261110000000_cldliv';
    const DEAD = 'ses_20261110000000_cldded';
    for (const [id, start] of [
      [LIVE, started],
      [DEAD, RECYCLED],
    ] as const) {
      await env.accessor.upsertSingleSession(session(id, old));
      const bound = await bindTerminalToSession(id, env.tempDir, claudeKeys(id, start));
      expect(bound.map((k) => k.key)).toEqual([
        `env:CLAUDE_CODE_SESSION_ID=${id}`,
        `harness:claude:${process.pid}@${start}|env:CLAUDE_CODE_SESSION_ID=${id}`,
      ]);
    }
    const result = await endStaleSessions(env.tempDir, STALE_7D, staleOpts);
    expect(result.ended).toContain(DEAD);
    expect(result.ended).not.toContain(LIVE);
    expect(result.excluded).toContainEqual({ sessionId: LIVE, reason: 'live-harness' });
  });

  it.each([
    ['a Terminal tab', { TERM_SESSION_ID: 'w0t0p0:claude-in-tab' }, 'terminal'],
    ['a tmux pane', { TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%7' }, 'multiplexer'],
  ])('judges the coarse key a provider bind wrote in %s by its harness (T14741)', async (_where, extra, kind) => {
    const DEAD = 'ses_20261110000000_cldcrs';
    await env.accessor.upsertSingleSession(session(DEAD, old));
    const keys = claudeKeys(DEAD, RECYCLED, extra);
    const bound = await bindTerminalToSession(DEAD, env.tempDir, keys);
    expect(bound.map((k) => k.kind)).toEqual(['provider', kind, 'harness']);
    const result = await endStaleSessions(env.tempDir, STALE_7D, staleOpts);
    expect(result.ended).toContain(DEAD);
  });

  it('keeps a worktree-bound session whose harness died as liveness-unknown (unchanged by T14996)', async () => {
    const TREE = 'ses_20261110000000_wtdead';
    await env.accessor.upsertSingleSession(session(TREE, old));
    await bindTerminalToSession(TREE, env.tempDir, [
      { key: 'worktree:/w/stale-tree', source: 'cwd', kind: 'worktree' },
      harnessKey('Fri Jan 2 00:00:00 1970'),
    ]);
    // The dead harness is recorded: only the worktree row keeps it.
    expect((await listSessionBindingKeys([TREE], env.tempDir)).get(TREE)).toHaveLength(2);
    const result = await endStaleSessions(env.tempDir, STALE_7D, staleOpts);
    expect(result.ended).not.toContain(TREE);
    expect(result.excluded).toContainEqual({ sessionId: TREE, reason: 'liveness-unknown' });
  });

  it('keeps a session resumed under the same provider id by a new harness process (T14741)', async () => {
    const RESUMED = 'ses_20261110000000_cldres';
    await env.accessor.upsertSingleSession(session(RESUMED, old));
    // The first harness bound the session and is gone.
    await bindTerminalToSession(RESUMED, env.tempDir, claudeKeys(RESUMED, RECYCLED));
    // `claude --resume` keeps the provider id under a new, live process; its
    // first cleo call resolves the session and records its own harness.
    const binding = await resolveTerminalBinding(env.tempDir, claudeKeys(RESUMED, liveStart()));
    expect(binding).toMatchObject({ session: { id: RESUMED }, adopted: false });
    const result = await endStaleSessions(env.tempDir, STALE_7D, staleOpts);
    expect(result.ended).not.toContain(RESUMED);
    expect(result.excluded).toContainEqual({ sessionId: RESUMED, reason: 'live-harness' });
  });

  it('an agent still adopts a human tab session with a harness record present (T14741)', async () => {
    const HUMAN = 'ses_20261110000000_human0';
    const tab = { TERM_SESSION_ID: 'w0t2p0:human-tab' };
    await env.accessor.upsertSingleSession(session(HUMAN, old));
    await bindTerminalToSession(HUMAN, env.tempDir, [
      {
        key: `env:TERM_SESSION_ID=${tab.TERM_SESSION_ID}`,
        source: 'TERM_SESSION_ID',
        kind: 'terminal',
      },
    ]);
    const agentKeys = claudeKeys('claude-in-human-tab', RECYCLED, tab);
    expect(agentKeys.some((k) => k.kind === 'harness')).toBe(true);
    const binding = await resolveTerminalBinding(env.tempDir, agentKeys);
    expect(binding).toMatchObject({ session: { id: HUMAN }, adopted: true });
    // Adoption records no harness: the human's session is never judged by it.
    const result = await endStaleSessions(env.tempDir, STALE_7D, staleOpts);
    expect(result.excluded).toContainEqual({ sessionId: HUMAN, reason: 'liveness-unknown' });
  });

  it('a write failing partway reports the sessions already ended and still takes the backup', async () => {
    const requestBackup = vi.fn(async () => undefined);
    let writes = 0;
    const result = await endStaleSessions(
      env.tempDir,
      { stale: '7d', staleAgeMs: 7 * DAY_MS, apply: true },
      {
        callerSessionId: CALLER,
        now,
        isAlive: (pid: number) => pid === LIVE_PID,
        requestBackup,
        writeSession: async (row) => {
          writes += 1;
          if (writes === 2) throw new Error('disk full');
          await env.accessor.upsertSingleSession(row);
        },
      },
    );
    expect(result.ended).toHaveLength(1);
    expect(result.failed).toMatchObject({ message: 'disk full' });
    expect([STALE_A, STALE_B]).toContain(result.failed?.sessionId);
    expect(result.backupRequested).toBe(true);
    expect(requestBackup).toHaveBeenCalledTimes(1);
    expect((await getSession(result.ended[0] ?? '', env.tempDir))?.status).toBe('ended');
    expect((await getSession(result.failed?.sessionId ?? '', env.tempDir))?.status).toBe('active');
  });

  it('never selects a session active within the last hour, whatever the age', async () => {
    const result = await endStaleSessions(
      env.tempDir,
      { stale: '1s', staleAgeMs: 1000, apply: true },
      { callerSessionId: CALLER, now: now - 20 * DAY_MS + 60_000, requestBackup: async () => {} },
    );
    expect(result.ended).toEqual([]);
    expect(result.backupRequested).toBe(false);
    expect(result.backup).toBeUndefined();
  });

  it('T15879: --apply returns the real batch backup path and byte size in the envelope', async () => {
    const result = await endStaleSessions(
      env.tempDir,
      { stale: '7d', staleAgeMs: 7 * DAY_MS, apply: true },
      { callerSessionId: CALLER, now, isAlive: (pid: number) => pid === LIVE_PID },
    );
    expect(result.ended.sort()).toEqual([STALE_A, STALE_B].sort());
    expect(result.backupRequested).toBe(true);
    expect(result.backup).toEqual({
      status: 'written',
      path: expect.stringContaining(join('.cleo', 'backups', 'sqlite', 'tasks-')),
      bytes: expect.any(Number),
    });
    const backupPath = result.backup?.path;
    expect(backupPath).toBeTruthy();
    if (backupPath) {
      expect(existsSync(backupPath)).toBe(true);
      expect(result.backup?.bytes).toBe(statSync(backupPath).size);
      expect(result.backup?.bytes).toBeGreaterThan(0);
    }
  });

  it('T15879: --apply returns a clear skipped reason when no snapshot file is written', async () => {
    const result = await endStaleSessions(
      env.tempDir,
      { stale: '7d', staleAgeMs: 7 * DAY_MS, apply: true },
      {
        callerSessionId: CALLER,
        now,
        isAlive: (pid: number) => pid === LIVE_PID,
        requestBackup: async () => ({ skipped: 'covered' }),
      },
    );
    expect(result.backupRequested).toBe(true);
    expect(result.backup).toEqual({
      status: 'skipped',
      reason: expect.stringContaining('covered'),
    });
  });
});
