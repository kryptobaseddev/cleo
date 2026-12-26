/**
 * T15912: a crashed worker's unfinished tasks stay visible after the lead ended
 * normally. `cleo resume` and `cleo briefing` name them in a fresh shell, and
 * neither read adopts, ends or claims anything.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResumeCrashedSessions, ResumeLeadView, Session, Task } from '@cleocode/contracts';
import { capEnvelopeData } from '@cleocode/core/dispatch/mvi-projection';
import { sessionBriefing, sessionEnd } from '@cleocode/core/session/engine-ops';
import { computeBriefingRecoverySection } from '@cleocode/core/sessions/briefing';
import * as recovery from '@cleocode/core/sessions/orphan-recovery';
import {
  isBindingProcessLive,
  readProcessEntry,
  type TerminalKey,
} from '@cleocode/core/sessions/terminal-identity';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { captureSessionHolds } from '@cleocode/core/store/lead-directives';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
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
function seat(state: 'none' | 'live') {
  const live = state === 'live';
  const body = {
    key: PROJECT,
    epoch: live ? 1 : 0,
    state,
    evidence: null,
    head: live
      ? {
          agent: 'the-lead',
          host: 'box',
          kind: 'owner',
          authority: 'owner',
          exp: '2099-01-01T00:00:00.000Z',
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
  writeFileSync(join(root, 'agentmbx'), `#!/bin/sh\necho '${JSON.stringify(body)}'\n`, {
    mode: 0o700,
  });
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
  await addSession('ses_20261226100009_fresh1', [], []);
  vi.stubEnv('CLEO_SESSION_ID', 'ses_20261226100009_fresh1');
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
  await addSession('ses_20261226100009_fresh1', [], []);
  vi.stubEnv('CLEO_SESSION_ID', 'ses_20261226100009_fresh1');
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
  // This live process runs under the pid the crashed session recorded, seconds ago.
  const reused = 'ses_20261226100011_reuse1';
  await addSession(
    reused,
    [provider('old'), harness('old', process.pid, 'Thu Jan 1 00:00:00 1970')],
    ['T5011'],
  );
  await (await getTaskAccessor(root)).upsertSingleSession({
    ...(await (await getTaskAccessor(root)).loadSessions({ id: reused }))[0]!,
    lastActivity: new Date().toISOString(),
  });
  // The old session is offered at once. The session of the process now on that pid never is.
  const { crashedSessions } = (await resume()) as ResumeLeadView;
  expect(crashedSessions?.sessions.map((s) => s.sessionId).sort()).toEqual([CRASHED, reused]);
  await addSession('ses_20261226100009_fresh1', [], []);
  vi.stubEnv('CLEO_SESSION_ID', 'ses_20261226100009_fresh1');
  expect(await recovery.adoptSessionClaims(root, reused)).toMatchObject({ adopted: ['T5011'] });
  expect(await recovery.adoptSessionClaims(root, LIVE)).toMatchObject({
    adopted: [],
    skipped: [{ taskId: LIVE, reason: expect.stringContaining('live') }],
  });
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

it('still names a crash that CLEO already closed, and never the caller itself', async () => {
  await recovery.closeOrphanedSessions(root);
  expect((await resume()).crashedSessions).toMatchObject({ count: 1, sessions: [row] });
  const again = 'ses_20261226100010_crash2';
  await crash(again, ['T5010']);
  vi.stubEnv('CLEO_SESSION_ID', again);
  expect((await resume()).crashedSessions).toMatchObject({ count: 1, sessions: [row] });
});

it('agrees on both commands while another lead is live: shows adopt, and that the lead decides', async () => {
  seat('live');
  const before = ownership();
  const leadDecides = 'the-lead@box is the live lead and decides who runs these adopt commands.';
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

it('reports an unknown count, never none, when the check fails', async () => {
  const failed = await recovery.readCrashedSessions(root, {
    isHarnessLive: () => {
      throw new Error('process table unreadable');
    },
  });
  expect(failed).toMatchObject({ count: null, sessions: [] });
});
