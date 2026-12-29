/**
 * T15912: a crashed worker's unfinished tasks stay visible after the lead ended
 * normally. `cleo resume` and `cleo briefing` name them in a fresh shell, and
 * neither read adopts, ends or claims anything.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ResumeCrashedSessions,
  ResumeLeadView,
  Session,
  SessionEndInputs,
  Task,
} from '@cleocode/contracts';
import { capEnvelopeData } from '@cleocode/core/dispatch/mvi-projection';
import { recordWorker } from '@cleocode/core/orchestrate/worker-records';
import { writeAgentLease } from '@cleocode/core/resources/agent-lease';
import { sessionBriefing, sessionEnd, sessionResume } from '@cleocode/core/session/engine-ops';
import { hostBackgroundJobProbe } from '@cleocode/core/sessions/background-jobs';
import { computeBriefingRecoverySection } from '@cleocode/core/sessions/briefing';
import * as recovery from '@cleocode/core/sessions/orphan-recovery';
import { liveLeadName } from '@cleocode/core/sessions/resume-board';
import {
  isBindingProcessLive,
  readProcessEntry,
  resolveTerminalKeys,
  type TerminalKey,
} from '@cleocode/core/sessions/terminal-identity';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { captureSessionHolds } from '@cleocode/core/store/lead-directives';
import {
  bindTerminalToSession,
  resolveBoundSession,
  savedSessionEndKey,
} from '@cleocode/core/store/session-store';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { taskClaim } from '@cleocode/core/tasks/engine-wrap-ops';
import { linkTaskPr } from '@cleocode/core/tasks/pr-link';
import { updateTask } from '@cleocode/core/tasks/update';
import { formatProjectManifest } from '@cleocode/paths';
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { claimCommand } from '../commands/claim.js';
import { resumeCommand } from '../commands/resume.js';

const output = vi.hoisted(() => vi.fn());
vi.mock('../renderers/index.js', () => ({ cliOutput: output, cliError: vi.fn() }));

const PROJECT = 'crashed-sessions-project';
const ACTION = 'Merge PR #334, then dispatch T5009.';
const LEAD = 'ses_20261226100000_lead01';
const CRASHED = 'ses_20261226100001_crash1';
const LIVE = 'ses_20261226100002_live01';
const UNKNOWN = 'ses_20261226100003_unkn01';
const SILENT = 'ses_20261226100004_slnt01';
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const row = {
  sessionId: CRASHED,
  tasks: ['T5001', 'T5002'],
  adopt: `cleo claim adopt ${CRASHED}`,
};
let root: string;

/** Report the lead seat through a real AgentMBX process. */
function seat(state: 'none' | 'live' | 'expired') {
  const live = state === 'live';
  const recorded = state !== 'none';
  const body = {
    key: PROJECT,
    epoch: recorded ? 1 : 0,
    state,
    evidence: null,
    head: recorded
      ? {
          agent: 'the-lead',
          host: 'box',
          kind: 'owner',
          authority: 'owner',
          exp: live ? '2099-01-01T00:00:00.000Z' : '2026-01-01T00:00:00.000Z',
        }
      : null,
    liveness: live
      ? {
          scope: 'native',
          state: 'active',
          authoritative: true,
          heartbeat_age_s: 1,
          stale_after_s: 600,
          session: { cli: 'claude', session_id: 'other-lead' },
        }
      : null,
  };
  const mailboxes = `[ "$1 $2" = 'identity list' ] && echo '{"identities":[]}' && exit`;
  writeFileSync(
    join(root, 'agentmbx'),
    `#!/bin/sh\n${mailboxes}\necho '${JSON.stringify(body)}'\n`,
    { mode: 0o700 },
  );
}

/** Add an active session last seen ten minutes ago, its bindings and its claims. */
async function addSession(id: string, keys: TerminalKey[], taskIds: string[]) {
  const accessor = await getTaskAccessor(root);
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  await accessor.upsertSingleSession({
    id,
    name: id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    lastActivity: at,
  } as Session);
  if (keys.length) await bindTerminalToSession(id, root, keys);
  for (const taskId of taskIds) {
    await accessor.upsertSingleTask({
      id: taskId,
      title: `Work ${taskId}`,
      description: 'Fixture',
      status: 'pending',
      type: 'task',
      priority: 'high',
      createdAt: at,
      updatedAt: at,
    } as Task);
    await accessor.claimTask(taskId, { sessionId: id, agentId: null, mode: 'acquire' });
  }
}

const provider = (id: string): TerminalKey => ({
  key: `env:CLAUDE_CODE_SESSION_ID=${id}`,
  source: 'CLAUDE_CODE_SESSION_ID',
  kind: 'provider',
});
const harness = (id: string, pid: number, started: string): TerminalKey => ({
  key: `harness:claude:${pid}@${started}|${provider(id).key}`,
  source: 'process',
  kind: 'harness',
});
const crash = (id: string, taskIds: string[]) =>
  addSession(id, [provider(id), harness(id, 900001, 'Thu Jan 1 00:00:00 1970')], taskIds);

/** Set when a session was last active. */
async function lastSeen(id: string, minutesAgo: number) {
  const accessor = await getTaskAccessor(root);
  const [session] = await accessor.loadSessions({ id });
  const lastActivity = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  await accessor.upsertSingleSession({ ...session!, lastActivity });
}

/** When the store says it was last active, epoch ms. */
function seenAt(id: string): number {
  const row = getNativeTasksDb(root)!
    .prepare('SELECT last_activity FROM tasks_sessions WHERE id = ?')
    .get(id);
  return Date.parse(String(row?.['last_activity']));
}

/** Act as a new session that holds nothing. */
async function freshCaller() {
  await addSession('ses_20261226100009_fresh1', [], []);
  vi.stubEnv('CLEO_SESSION_ID', 'ses_20261226100009_fresh1');
}

/** What an end of `id` killed before its commit leaves, given ten minutes ago. */
async function interruptEnd(id: string, inputs: SessionEndInputs) {
  await (await getTaskAccessor(root)).setMetaValue(savedSessionEndKey(id), {
    inputs,
    savedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
  });
}

function manifest(anchored: boolean) {
  writeFileSync(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({
      schemaVersion: 1,
      id: PROJECT,
      name: 'Crashed sessions fixture',
      ...(anchored && {
        resumeAnchors: {
          schemaVersion: 1,
          projectId: PROJECT,
          rootTaskIds: ['T4009', 'T4010'],
          continuation: { kind: 'task', id: 'T4009' },
          source: { kind: 'task', id: 'T4010' },
        },
      }),
    }),
  );
}

async function resume() {
  output.mockClear();
  await runCommand(resumeCommand, { rawArgs: ['--no-prs'] });
  expect(output).toHaveBeenCalledTimes(1);
  return output.mock.calls[0]![0];
}

async function briefing() {
  const result = await sessionBriefing(root);
  if (!result.success) throw new Error(result.error?.message);
  return result.data!;
}

/** Everything adopting, ending or claiming would change. */
function ownership() {
  const db = getNativeTasksDb(root)!;
  return [
    'SELECT id, status, ended_at, handoff_json, notes_json, previous_session_id FROM tasks_sessions ORDER BY id',
    'SELECT id, status, claimed_by_session, claimed_by_agent, claimed_at, lease_expires_at FROM tasks_tasks ORDER BY id',
    'SELECT binding_key, session_id FROM session_terminal_bindings ORDER BY binding_key',
    "SELECT key, value FROM tasks_schema_meta WHERE key LIKE 'session_end:%' ORDER BY key",
  ].map((sql) => db.prepare(sql).all());
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-crashed-')));
  expect(spawnSync('git', ['init', '--quiet'], { cwd: root }).status).toBe(0);
  mkdirSync(join(root, '.cleo'));
  for (const key of [
    'CLEO_SESSION_ID',
    'CLEO_AGENT_ID',
    'CLEO_AGENT_ROLE',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GEMINI_SESSION_ID',
    'CURSOR_CONVERSATION_ID',
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
  vi.stubEnv('CLEO_HOME', join(root, 'home'));
  vi.stubEnv('CLEO_AGENTMBX_BIN', join(root, 'agentmbx'));
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
  manifest(true);
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  writeFileSync(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  await addSession(LEAD, [], ['T4009', 'T4010', 'T5009']);
  await crash(CRASHED, ['T5001', 'T5002']);
  const started = readProcessEntry(process.pid)?.startedAt ?? 'unknown';
  await addSession(LIVE, [provider('live'), harness('live', process.pid, started)], ['T5003']);
  await addSession(UNKNOWN, [provider('unknown')], ['T5004']);
  await addSession(SILENT, [], ['T5005']);
  await linkTaskPr(
    root,
    { taskId: 'T4010', prNumber: 334 },
    { readPr: async () => ({ headSha: 'a3'.repeat(20), state: 'OPEN', ciState: 'success' }) },
  );
  await updateTask(
    { taskId: 'T4009', notes: ACTION, checkpointPr: 334, checkpointBlockers: [] },
    root,
  );
  // The lead ends normally: nobody holds the seat afterwards.
  expect((await sessionEnd(root, undefined, { sessionId: LEAD })).success).toBe(true);
  await awaitBackgroundOps();
  seat('none');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await awaitBackgroundOps();
  await closeAllDatabases();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('names the crashed session, its tasks and the adopt command after the lead ended normally', async () => {
  const before = ownership();
  for (let i = 0; i < 2; i++) {
    const view = (await resume()) as ResumeLeadView;
    expect(view).toMatchObject({ savedNextAction: ACTION, transferAuthorized: false });
    expect(view.crashedSessions).toMatchObject({ count: 1, sessions: [row] });
    expect((await briefing()).resume?.crashedSessions).toMatchObject({ count: 1, sessions: [row] });
    // The live session and the two nothing proves gone keep their work and are never offered.
    for (const id of [LIVE, UNKNOWN, SILENT])
      expect(JSON.stringify(view.crashedSessions)).not.toContain(id);
  }
  expect(ownership()).toEqual(before);
});

it('drops a finished task, and drops the session once the printed command adopted it', async () => {
  getNativeTasksDb(root)!.exec(
    "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE id = 'T5002'",
  );
  expect((await resume()).crashedSessions.sessions).toEqual([{ ...row, tasks: ['T5001'] }]);
  await freshCaller();
  expect(await recovery.adoptSessionClaims(root, CRASHED)).toMatchObject({ adopted: ['T5001'] });
  expect(await resume()).not.toHaveProperty('crashedSessions');
  expect((await briefing()).resume).not.toHaveProperty('crashedSessions');
});

it('adopts from a crashed session nothing ever closed, which reading left open', async () => {
  const status = async () =>
    (await (await getTaskAccessor(root)).loadSessions({ id: CRASHED }))[0]?.status;
  await resume();
  await briefing();
  expect(await status()).toBe('active');
  await freshCaller();
  output.mockClear();
  await runCommand(claimCommand, { rawArgs: ['adopt', CRASHED] });
  expect(output.mock.calls[0]![0]).toEqual({
    sessionId: CRASHED,
    adopted: ['T5001', 'T5002'],
    skipped: [],
  });
  expect(await status()).toBe('ended');
});

it('tells a reused pid from the crashed process by its start time', async () => {
  // This live process runs under the pid the crashed session recorded.
  const reused = 'ses_20261226100011_reuse1';
  await addSession(
    reused,
    [provider('old'), harness('old', process.pid, 'Thu Jan 1 00:00:00 1970')],
    ['T5011'],
  );
  await lastSeen(reused, 0);
  // Dead by start time, but active just now: named, not adoptable yet.
  const waiting = (await resume()).crashedSessions.sessions.find(
    (s: { sessionId: string }) => s.sessionId === reused,
  );
  expect(waiting).toEqual({
    sessionId: reused,
    tasks: ['T5011'],
    wait: expect.stringMatching(/^Active \d+s ago\. Can be adopted from \S+Z\.$/),
  });
  await lastSeen(reused, 10);
  const { crashedSessions } = (await resume()) as ResumeLeadView;
  expect(crashedSessions?.sessions.map((s) => [s.sessionId, s.adopt]).sort()).toEqual(
    [CRASHED, reused].map((id) => [id, `cleo claim adopt ${id}`]),
  );
  await freshCaller();
  expect(await recovery.adoptSessionClaims(root, reused)).toMatchObject({ adopted: ['T5011'] });
  // The session of the process now on that pid is live, so it is never offered or adopted.
  expect(await recovery.adoptSessionClaims(root, LIVE)).toMatchObject({
    adopted: [],
    skipped: [{ taskId: LIVE, reason: expect.stringContaining('live') }],
  });
});

it('names a session active seconds ago without offering it, and adopt refuses it until the grace ends', async () => {
  await lastSeen(CRASHED, 1);
  await freshCaller();
  const before = ownership();
  const from = new Date(seenAt(CRASHED) + recovery.ORPHAN_HARNESS_GRACE_MS).toISOString();
  const waiting = {
    sessionId: CRASHED,
    tasks: ['T5001', 'T5002'],
    wait: `Active 1m ago. Can be adopted from ${from}.`,
  };
  expect((await resume()).crashedSessions.sessions).toEqual([waiting]);
  expect((await briefing()).resume?.crashedSessions?.sessions).toEqual([waiting]);
  await expect(runCommand(claimCommand, { rawArgs: ['adopt', CRASHED] })).rejects.toMatchObject({
    fix: expect.stringContaining(from),
  });
  expect(ownership()).toEqual(before);
});

it('offers it at once when it was last active before this boot, and waits when boot time is unreadable', async () => {
  await lastSeen(CRASHED, 1);
  await freshCaller();
  const boot = vi.spyOn(hostBackgroundJobProbe, 'bootAtMs').mockImplementation(() => {
    throw new Error('uptime unavailable');
  });
  expect((await resume()).crashedSessions.sessions[0]).toHaveProperty('wait');
  boot.mockReturnValue(Number.NaN);
  expect((await resume()).crashedSessions.sessions[0]).toHaveProperty('wait');
  boot.mockReturnValue(Date.now() - 30_000);
  expect((await resume()).crashedSessions.sessions).toEqual([row]);
  expect(await recovery.adoptSessionClaims(root, CRASHED)).toMatchObject({
    adopted: ['T5001', 'T5002'],
  });
});

it('moves only the named session tasks when an unbound caller adopts', async () => {
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'new-conversation');
  // Two crashes with the caller's own harness signature.
  const { harness: program } = recovery.harnessSignature(resolveTerminalKeys());
  const [a, b] = ['ses_20261226100021_orpha1', 'ses_20261226100022_orphb1'] as const;
  for (const [id, task] of [
    [a, 'T5031'],
    [b, 'T5032'],
  ] as const) {
    const anchor = harness(id, 900002, 'Thu Jan 1 00:00:00 1970');
    const key = program?.startsWith('CLAUDE')
      ? anchor.key.replace('harness:claude', 'proc')
      : anchor.key.replace('claude', program ?? 'claude');
    await addSession(id, [provider(id), { ...anchor, key }], [task]);
  }
  expect(await recovery.adoptSessionClaims(root, b)).toEqual({
    sessionId: b,
    adopted: ['T5032'],
    skipped: [],
  });
  const accessor = await getTaskAccessor(root);
  expect((await accessor.loadSingleTask('T5031'))?.claim?.sessionId).toBe(a);
  expect((await accessor.loadSessions({ id: a }))[0]?.status).toBe('active');
});

it('lists holders of unknown liveness apart from crashes, with take-over only once the lease lapsed', async () => {
  const lapsed = '2026-01-01T00:00:00.000Z';
  const db = getNativeTasksDb(root)!;
  db.prepare('UPDATE tasks_tasks SET lease_expires_at = ? WHERE id = ?').run(lapsed, 'T5005');
  // An agent lease is a reservation, not proof that the worker runs.
  writeAgentLease({
    id: 'spawn-lease',
    taskId: 'T5005',
    projectRoot: root,
    sessionId: SILENT,
    takenAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
  });
  const before = ownership();
  const view = (await resume()) as ResumeLeadView;
  const until = (await (await getTaskAccessor(root)).loadSingleTask('T5004'))?.claim
    ?.leaseExpiresAt;
  expect(view.unknownHolders).toEqual({
    count: 2,
    lapsedTasks: 1,
    holders: [
      {
        sessionId: SILENT,
        lastActivity: new Date(seenAt(SILENT)).toISOString(),
        tasks: [
          {
            id: 'T5005',
            leaseExpired: lapsed,
            check: 'cleo claim show T5005',
            takeOver: 'cleo claim T5005 --take-over',
          },
        ],
      },
      {
        sessionId: UNKNOWN,
        lastActivity: new Date(seenAt(UNKNOWN)).toISOString(),
        tasks: [{ id: 'T5004', leaseUntil: until }],
      },
    ],
    read: 'cleo briefing inject --section resume --full',
  });
  expect((await briefing()).resume?.unknownHolders).toEqual(view.unknownHolders);
  expect(JSON.stringify(view.crashedSessions)).not.toMatch(/T5004|T5005/);
  expect(ownership()).toEqual(before);
  // The printed command works, and a lease still running refuses it.
  await freshCaller();
  expect((await taskClaim(root, { taskId: 'T5005', takeOver: true })).success).toBe(true);
  expect((await taskClaim(root, { taskId: 'T5004', takeOver: true })).success).toBe(false);
  // A worker whose recorded process runs is live: neither group lists it.
  await recordWorker(
    {
      taskId: 'T5004',
      instanceId: 'worker-1',
      agentId: 'worker-1',
      provider: 'claude-code',
      pid: process.pid,
      pgid: null,
      worktree: root,
      leadMailbox: null,
      sessionId: UNKNOWN,
    },
    root,
  );
  expect(await resume()).not.toHaveProperty('unknownHolders');
});

it('T16207: names a running worker whose lease lapsed, and never offers its task', async () => {
  const db = getNativeTasksDb(root)!;
  const lapsed = '2026-01-01T00:00:00.000Z';
  const expire = (id: string) =>
    db.prepare('UPDATE tasks_tasks SET lease_expires_at = ? WHERE id = ?').run(lapsed, id);
  await recordWorker(
    {
      taskId: 'T5004',
      instanceId: 'worker-1',
      agentId: 'worker-1',
      provider: 'claude-code',
      pid: process.pid,
      pgid: null,
      worktree: root,
      leadMailbox: null,
      sessionId: UNKNOWN,
    },
    root,
  );
  expect(JSON.stringify((await resume()).unknownHolders)).not.toContain(UNKNOWN);
  expire('T5004');
  expire('T5005');
  const { unknownHolders } = (await resume()) as ResumeLeadView;
  expect(unknownHolders).toMatchObject({
    count: 2,
    lapsedTasks: 2,
    holders: [
      {
        sessionId: UNKNOWN,
        running: true,
        tasks: [{ id: 'T5004', leaseExpired: lapsed, check: 'cleo claim show T5004' }],
      },
      { sessionId: SILENT, tasks: [{ id: 'T5005', takeOver: 'cleo claim T5005 --take-over' }] },
    ],
  });
  expect(JSON.stringify(unknownHolders)).not.toContain('claim T5004 --take-over');
  expect((await briefing()).resume?.unknownHolders).toEqual(unknownHolders);
  // Among more holders than are shown, the running one stays, and every lapsed task counts.
  const more = Array.from({ length: 9 }, (_, i) => `T${8000 + i}`);
  await addSession(UNKNOWN, [], more);
  for (const id of more) expire(id);
  for (let i = 0; i < 6; i++) {
    await addSession(`ses_20261226120000_quiet${i}`, [], [`T${7000 + i}`]);
    expire(`T${7000 + i}`);
  }
  const many = ((await resume()) as ResumeLeadView).unknownHolders;
  expect(many).toMatchObject({ count: 8, lapsedTasks: 17 });
  const [first] = many?.holders ?? [];
  expect(first).toMatchObject({ sessionId: UNKNOWN, running: true });
  expect((first?.tasks.length ?? 0) + (first?.moreTasks ?? 0)).toBe(10);
  // The named read lists every one of them.
  expect(many?.read).toBe('cleo briefing inject --section resume --full');
  const whole = await computeBriefingRecoverySection(root, 'resume');
  expect(JSON.stringify(whole).match(/"check":"cleo claim show T\d+"/g)).toHaveLength(17);
});

it('keeps the count of unknown holders when their rows are cut', async () => {
  for (let i = 0; i < 30; i++)
    await addSession(`ses_20261226120000_quiet${i}`, [], [`T${7000 + i}`]);
  const { unknownHolders } = (await resume()) as ResumeLeadView;
  expect(unknownHolders?.count).toBe(32);
  expect(unknownHolders?.holders.length).toBeLessThan(32);
  expect(unknownHolders?.read).toBe('cleo briefing inject --section resume --full');
  const whole = await computeBriefingRecoverySection(root, 'resume');
  expect(whole).toMatchObject({ unknownHolders: { count: 32 } });
  expect((whole as { unknownHolders: { holders: unknown[] } }).unknownHolders.holders).toHaveLength(
    32,
  );
});

it("shows a crash in its own tab's plain shell, with the command that continues it", async () => {
  const tab: TerminalKey = {
    key: 'env:TERM_SESSION_ID=tab-1',
    source: 'TERM_SESSION_ID',
    kind: 'terminal',
  };
  const mine = 'ses_20261226100031_mytab1';
  await addSession(
    mine,
    [provider(mine), harness(mine, 900003, 'Thu Jan 1 00:00:00 1970')],
    ['T5041'],
  );
  await bindTerminalToSession(mine, root, [provider(mine), tab]);
  for (const name of ['TERM_SESSION_ID', 'ITERM_SESSION_ID', 'TMUX_PANE', 'ORCA_TERMINAL_HANDLE'])
    vi.stubEnv(name, undefined);
  vi.stubEnv('TERM_SESSION_ID', 'tab-1');
  const bound = await resolveBoundSession(root, undefined, { readOnly: true, skipRestart: true });
  expect(bound?.session.id).toBe(mine);
  const offered = { sessionId: mine, tasks: ['T5041'], resume: `cleo session resume ${mine}` };
  expect((await resume()).crashedSessions.sessions).toContainEqual(offered);
  expect((await briefing()).resume?.crashedSessions?.sessions).toContainEqual(offered);
  // The command continues the session here, with its claims.
  expect((await sessionResume(root, mine)).success).toBe(true);
  expect(JSON.stringify((await resume()).crashedSessions)).not.toContain(mine);
  const task = await (await getTaskAccessor(root)).loadSingleTask('T5041');
  expect(task?.claim?.sessionId).toBe(mine);
});

it('counts a live pid whose start time cannot be read as alive, never as dead', async () => {
  const key = harness('x', process.pid, 'Thu Jan 1 00:00:00 1970').key;
  expect(
    isBindingProcessLive(
      key,
      () => true,
      () => null,
    ),
  ).toBe(true);
});

it('still names a crash that CLEO already closed', async () => {
  await recovery.closeOrphanedSessions(root);
  const view = await resume();
  expect(view.crashedSessions).toMatchObject({ count: 1, sessions: [row] });
  expect(JSON.stringify(view.unknownHolders)).not.toContain(CRASHED);
});

it('agrees on both commands while another lead is live: shows adopt, and that the lead decides', async () => {
  seat('live');
  const before = ownership();
  const leadDecides = 'the-lead@box is the live lead and decides who runs these commands.';
  for (let i = 0; i < 2; i++) {
    const view = (await resume()) as ResumeLeadView;
    expect(view.notice).toContain('read-only');
    expect(view.transferAuthorized).toBe(false);
    expect(view.crashedSessions).toMatchObject({ count: 1, sessions: [row], leadDecides });
    expect((await briefing()).resume?.crashedSessions).toEqual(view.crashedSessions);
  }
  expect(ownership()).toEqual(before);
  // No live lead, so nobody else decides.
  seat('none');
  expect((await resume()).crashedSessions).not.toHaveProperty('leadDecides');
  expect((await briefing()).resume?.crashedSessions).not.toHaveProperty('leadDecides');
});

it('names it on the board too when the project has no typed lead handoff', async () => {
  manifest(false);
  const before = ownership();
  const board = await resume();
  expect(board).toHaveProperty('tasks');
  expect(board.summary.crashedSessions).toMatchObject({ count: 1, sessions: [row] });
  expect(ownership()).toEqual(before);
});

it('keeps the count and one read of the rest when the budget cuts rows', async () => {
  for (let i = 0; i < 30; i++) {
    const ids = Array.from({ length: i ? 1 : 25 }, (_, n) => `T${6000 + i * 100 + n}`);
    await crash(`ses_20261226110000_many${String(i).padStart(2, '0')}`, ids);
  }
  const cut = (await resume()) as ResumeLeadView;
  expect(cut.crashedSessions?.count).toBe(31);
  expect(cut.crashedSessions?.sessions.length).toBeGreaterThan(0);
  expect(cut.crashedSessions?.sessions.length).toBeLessThan(31);
  const read = 'cleo briefing inject --section resume --full';
  expect(cut.crashedSessions?.read).toBe(read);
  const whole = await computeBriefingRecoverySection(root, 'resume');
  const all = (whole as { crashedSessions: ResumeCrashedSessions }).crashedSessions;
  expect(all.sessions).toHaveLength(31);
  expect(all.sessions.flatMap((s) => s.tasks)).toHaveLength(56);

  // The wire caps the briefing: other sections give way first.
  const data = { ...(await briefing()), filler: 'x'.repeat(40_000) };
  const capped = capEnvelopeData(data, { fullView: 'cleo briefing --full', capBytes: 8192 });
  expect(capped.capped).toBe(true);
  expect(capped.data).toMatchObject({
    resume: { crashedSessions: { count: 31, read, sessions: expect.any(Array) } },
  });

  // Holds outrank the rows, never the count.
  for (let i = 0; i < 30; i++)
    await captureSessionHolds(root, `ses_hold_${i}`, {
      note: `STOP ${i}. ${'Keep the hold. '.repeat(14)}`,
    });
  const full = (await resume()) as ResumeLeadView;
  expect(full.crashedSessions).toMatchObject({ count: 31, read });
  expect(full.holds.length).toBeGreaterThan(20);
  expect(bytes(full)).toBeLessThanOrEqual(8192);
});

it('T16480: shows the note of an interrupted end until a handoff carries it, and writes nothing', async () => {
  const idle = 'ses_20261226100041_idle01';
  await crash(idle, []);
  await interruptEnd(idle, { note: 'Only a note.' });
  await interruptEnd(CRASHED, {
    note: 'Built it. STOP merging #334.',
    nextAction: 'Ship it.',
    continuation: { nextActions: ['Ship it.'], blockers: ['Waits for review.'] },
  });
  const before = ownership();
  const mark = (id: string) => `[recovered from ${id}, end interrupted `;
  for (const crashed of [
    ((await resume()) as ResumeLeadView).crashedSessions,
    (await briefing()).resume?.crashedSessions,
  ]) {
    expect(crashed?.count).toBe(2);
    const shown = new Map(crashed?.sessions.map((s) => [s.sessionId, s]));
    expect(shown.get(idle)).toMatchObject({ tasks: [], adopt: `cleo claim adopt ${idle}` });
    expect(shown.get(idle)?.note).toMatch(/Z\] Only a note\.$/);
    expect(shown.get(idle)?.note?.startsWith(mark(idle))).toBe(true);
    expect(shown.get(CRASHED)).toMatchObject({ ...row, noteHolds: 1 });
    const note = shown.get(CRASHED)?.note ?? '';
    expect(note.startsWith(mark(CRASHED))).toBe(true);
    expect(note).toMatch(/STOP merging #334\.\nNext: Ship it\.\nBlocker: Waits for review\.$/);
  }
  expect(ownership()).toEqual(before);

  // The recovery moves both into handoffs: they are read there, and only there.
  await recovery.closeOrphanedSessions(root);
  expect((await resume()).crashedSessions).toMatchObject({ count: 1, sessions: [row] });
  const after = await briefing();
  expect(JSON.stringify(after.resume?.crashedSessions)).not.toContain('recovered from');
  const notes = after.projectHandoff?.workstreams.map((w) => w.note) ?? [];
  expect(notes.filter((note) => note?.includes('Only a note.'))).toHaveLength(1);
});

it('T16480: shows no note of a session that is live, may be live, or is the caller itself', async () => {
  for (const id of [LIVE, UNKNOWN, SILENT, CRASHED]) await interruptEnd(id, { note: 'Not over.' });
  const views = async () =>
    JSON.stringify([(await resume()).crashedSessions, (await briefing()).resume?.crashedSessions]);
  expect((await views()).match(/recovered from ses_\w+/g)).toEqual(
    Array(2).fill(`recovered from ${CRASHED}`),
  );
  // Active a minute ago: its work may still run.
  await lastSeen(CRASHED, 1);
  expect(await views()).not.toContain('Not over.');
  await lastSeen(CRASHED, 10);
  // A caller that names the session works in it.
  vi.stubEnv('CLEO_SESSION_ID', CRASHED);
  const bound = await resolveBoundSession(root, undefined, { readOnly: true, skipRestart: true });
  expect(bound).toMatchObject({ session: { id: CRASHED }, via: 'env' });
  expect(await views()).not.toContain('Not over.');
});

it('T16480: cuts a long note, never the lead action, and the named read prints it whole', async () => {
  const text = `${'Long note. '.repeat(400)}STOP the release.`;
  await interruptEnd(CRASHED, { note: text });
  const view = (await resume()) as ResumeLeadView;
  const [first] = view.crashedSessions?.sessions ?? [];
  expect(first).toMatchObject({ ...row, noteHolds: 1, note: expect.stringMatching(/…$/) });
  expect(first?.note?.length).toBeLessThan(500);
  expect(view.savedNextAction).toBe(ACTION);
  expect(bytes(view)).toBeLessThanOrEqual(8192);
  const whole = await computeBriefingRecoverySection(root, 'resume');
  expect(JSON.stringify(whole)).toContain('STOP the release.');
});

it('T16480: still names the crash when the saved note cannot be read', async () => {
  getNativeTasksDb(root)!
    .prepare('INSERT INTO tasks_schema_meta (key, value) VALUES (?, ?)')
    .run(savedSessionEndKey(CRASHED), '{broken');
  expect((await resume()).crashedSessions).toMatchObject({ count: 1, sessions: [row] });
});

it('reports an unknown count, never none, when the check fails', async () => {
  const failed = await recovery.readHeldWork(root, {
    isHarnessLive: () => {
      throw new Error('process table unreadable');
    },
  });
  expect(failed.crashedSessions).toMatchObject({ count: null, sessions: [] });
});

it('says a lead decides only while that lead is live', async () => {
  seat('expired');
  const view = (await resume()) as ResumeLeadView;
  // The recorded lead is known, but its seat has lapsed.
  expect(view.incumbent).toMatchObject({ state: 'expired', agent: 'the-lead' });
  const summary = (await briefing()).resume;
  for (const group of [
    view.crashedSessions,
    view.unknownHolders,
    summary?.crashedSessions,
    summary?.unknownHolders,
  ]) {
    expect(group?.count).toBeGreaterThan(0);
    expect(group).not.toHaveProperty('leadDecides');
  }
  const head = { agent: 'the-lead', host: 'box' };
  expect(liveLeadName({ state: 'live', head }, true)).toBe('the-lead@box');
  expect(liveLeadName({ state: 'live', head }, false)).toBeUndefined();
  for (const state of ['expired', 'stale', 'unknown'])
    expect(liveLeadName({ state, head }, true)).toBeUndefined();
});

it.each([
  25, 40,
])('keeps the count and a read of unknown holders beside %i STOPs', async (stops) => {
  for (let i = 0; i < stops; i++)
    await updateTask(
      { taskId: 'T4010', notes: `STOP ${i}. ${'Keep this rule. '.repeat(16)}` },
      root,
    );
  const view = (await resume()) as ResumeLeadView;
  expect(view.crashedSessions).toMatchObject({ count: 1, read: expect.any(String) });
  expect(view.unknownHolders).toMatchObject({
    count: 2,
    read: expect.stringMatching(/^cleo briefing/),
  });
  expect(bytes(view)).toBeLessThanOrEqual(8192);
  // They cost no STOP its place.
  getNativeTasksDb(root)!.exec(
    "UPDATE tasks_tasks SET claimed_by_session = NULL, claimed_at = NULL, lease_expires_at = NULL WHERE id IN ('T5004', 'T5005')",
  );
  const without = (await resume()) as ResumeLeadView;
  expect(without).not.toHaveProperty('unknownHolders');
  expect(view.holds).toEqual(without.holds);
  expect(view.holds.length).toBeGreaterThan(5);
});
