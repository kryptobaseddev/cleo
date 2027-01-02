/**
 * What a returning lead sees first, by who holds the lead seat (T15646 AC1). The
 * fixture reproduces the case that hid the handoff: 3,477 tasks, a crowd of silent
 * sessions and a full board above 63.9 KB. Only surfaces older than the lead view
 * are used, so this file runs, and fails, on a build without it.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import type { ResumeLeadView } from '@cleocode/contracts/resume.js';
import type { SessionReady } from '@cleocode/contracts/session-ready.js';
import { saveState } from '@cleocode/core/sessions/save-state';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { linkTaskPr } from '@cleocode/core/tasks/pr-link';
import { updateTask } from '@cleocode/core/tasks/update';
import { formatProjectManifest } from '@cleocode/paths';
import { runCommand } from 'citty';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { resumeCommand } from '../commands/resume.js';
import { sessionCommand } from '../commands/session.js';
import { runProjectHookCli } from '../project-hook-entry.js';
import { parseSoleEnvelope } from './helpers/envelope.js';

const output = vi.hoisted(() => vi.fn());
vi.mock('../renderers/index.js', () => ({ cliOutput: output, cliError: vi.fn() }));

const PROJECT = 'returning-lead-project';
const AT = '2026-12-01T00:00:00.000Z';
const HEAD = 'a3'.repeat(20);
const ACTION = 'Merge PR #334 once T5001 reports, then dispatch T5002.';
const BLOCKERS = ['Keep the release on hold until T5003 is reviewed'];
const DIRECTIVE = 'Standing rule: never merge without a second reviewer.';
const HOLD = 'STOP. No release before the lab signs.';
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
let root: string;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-lead-seat-')));
  expect(spawnSync('git', ['init', '--quiet'], { cwd: root }).status).toBe(0);
  mkdirSync(join(root, '.cleo'));
  writeFileSync(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({
      schemaVersion: 1,
      id: PROJECT,
      name: 'Returning lead fixture',
      resumeAnchors: {
        schemaVersion: 1,
        projectId: PROJECT,
        rootTaskIds: ['T4009', 'T4010'],
        continuation: { kind: 'task', id: 'T4009' },
        source: { kind: 'task', id: 'T4010' },
      },
    }),
  );
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  writeFileSync(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  const repository = {
    id: 'repo',
    p334: { number: 334, state: 'OPEN' },
    pullRequests: {
      totalCount: 1,
      pageInfo: { hasNextPage: false },
      nodes: [{ number: 334, headRefOid: HEAD }],
    },
  };
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh\ntest "$1 $2" = 'api graphql' || exit 1\necho '${JSON.stringify({ data: { repository } })}'\n`,
    { mode: 0o700 },
  );
  stub();
  const accessor = await getTaskAccessor(root);
  const notes: Record<string, string[]> = {
    T4009: [],
    T4010: [`2026-12-22 09:00:00 UTC: ${HOLD}`, `2026-12-23 09:00:00 UTC: ${DIRECTIVE}`],
    T5001: ['2026-12-23 10:00:00 UTC: Tests pass, review pending.'],
    T5002: ['Waiting for the merge'],
    T5003: [],
  };
  for (const [id, taskNotes] of Object.entries(notes))
    await accessor.upsertSingleTask({
      id,
      title: `Work ${id}`,
      description: 'Fixture',
      status: 'pending',
      type: 'task',
      priority: 'high',
      createdAt: AT,
      updatedAt: AT,
      notes: taskNotes,
    } as Task);
  const db = getNativeTasksDb(root)!;
  const insert = db.prepare(
    `INSERT INTO tasks_tasks (id, title, description, status, priority, type, position, notes_json, created_at, updated_at)
       VALUES (?, ?, '', ?, 'critical', 'task', ?, ?, ?, ?)`,
  );
  db.exec('BEGIN');
  for (let i = 0; i < 3472; i++)
    insert.run(
      `T${20000 + i}`,
      `Synthetic workstream ${i} with an ordinary descriptive title`,
      i % 3 ? 'pending' : 'blocked',
      i + 1,
      JSON.stringify([`Progress on item ${i}. ${'More context. '.repeat(20)}`]),
      AT,
      AT,
    );
  db.exec('COMMIT');
  // The handoff, written the way `cleo update --checkpoint-pr` writes it.
  await linkTaskPr(
    root,
    { taskId: 'T4010', prNumber: 334 },
    { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
  );
  await updateTask(
    { taskId: 'T4009', notes: ACTION, checkpointPr: 334, checkpointBlockers: BLOCKERS },
    root,
  );
  // Sessions nothing proves gone: the board lists every one it kept.
  for (let i = 0; i < 140; i++)
    await accessor.upsertSingleSession({
      id: `ses_silent_${i}`,
      name: 'silent',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: AT,
      lastActivity: AT,
    } as Session);
}, 120_000);

afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  rmSync(root, { recursive: true, force: true });
});

/** A fresh shell: this project, its GitHub and mailbox, and no CLEO or harness session. */
function stub() {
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
  vi.stubEnv('PATH', root + delimiter + process.env['PATH']);
  vi.stubEnv('CLEO_AGENTMBX_BIN', join(root, 'agentmbx'));
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
}

/** A fresh shell in a project whose real AgentMBX process reports this seat. */
function seat(state: 'none' | 'stale' | 'live', epoch = 1) {
  stub();
  const vacant = state === 'none';
  const lead = {
    key: PROJECT,
    epoch: vacant ? 0 : epoch,
    state,
    evidence: null,
    head: vacant
      ? null
      : {
          agent: 'the-lead',
          host: 'box',
          kind: 'owner',
          authority: 'owner',
          exp: '2099-01-01T00:00:00.000Z',
        },
    liveness: vacant
      ? null
      : {
          scope: 'native',
          state: state === 'live' ? 'active' : 'stale',
          authoritative: true,
          heartbeat_age_s: state === 'live' ? 1 : 9000,
          stale_after_s: 600,
          session: { cli: 'claude', session_id: 'lead-session' },
        },
  };
  writeFileSync(join(root, 'agentmbx'), `#!/bin/sh\necho '${JSON.stringify(lead)}'\n`, {
    mode: 0o700,
  });
}

async function resume(...rawArgs: string[]) {
  output.mockClear();
  await runCommand(resumeCommand, { rawArgs });
  expect(output).toHaveBeenCalledTimes(1);
  return output.mock.calls[0]![0];
}

/** The evidence line and the greeting a native lead startup hook sends. */
async function startupHook(provider = 'claude-code') {
  const writeStdout = vi.fn<(value: string) => void>();
  const agy = provider === 'antigravity';
  const payload = agy
    ? { hookEventName: 'SessionStart', conversationId: 'new-chat', cwd: root }
    : { hook_event_name: 'SessionStart', session_id: 'new-chat', cwd: root };
  await runProjectHookCli(['--provider', provider, '--event', 'SessionStart'], {
    cwd: agy ? join(root, '.agents') : root,
    env: { CLEO_AGENT_ROLE: 'lead' },
    readStdin: async () => JSON.stringify(payload),
    writeStdout,
    writeStderr: vi.fn(),
  });
  const output = JSON.parse(writeStdout.mock.calls[0]![0]);
  const context: string = agy
    ? output.injectSteps[0].userMessage
    : output.hookSpecificOutput.additionalContext;
  const line = context.split('\n').find((row) => row.startsWith('{"transferAuthorized"'));
  return { context, evidence: JSON.parse(line ?? 'null') };
}

const lead = {
  savedNextAction: ACTION,
  // The HOLD on T4010 is not retired, so the action is never called checked (T15717 AC2).
  status: 'partial',
  holds: [{ taskId: 'T4010', text: HOLD }],
  blockers: BLOCKERS,
  checkpoint: { taskId: 'T4009', pr: { number: 334, head: HEAD, state: 'verified-open' } },
  directives: [{ taskId: 'T4010', text: DIRECTIVE }],
  inFlight: [
    { id: 'T5001', note: { text: 'Tests pass, review pending.' } },
    { id: 'T5002', note: { text: 'Waiting for the merge' } },
    { id: 'T5003' },
  ],
  transferAuthorized: false,
};
const NOTICE = 'incumbent live: the-lead@box, read-only, do not take over';

it('(a) leads with the compact view in a fresh shell when the seat is vacant, stale or mine', async () => {
  seat('none');
  expect(bytes(await resume('--board'))).toBeGreaterThanOrEqual(63_900);
  for (const state of ['none', 'stale', 'live'] as const) {
    seat(state);
    if (state === 'live') vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'lead-session');
    const view = await resume();
    expect(view, state).toMatchObject(lead);
    // What qualifies the action comes before it (T15717).
    expect(Object.keys(view).slice(0, 3), state).toEqual(['holdsCheck', 'status', 'holds']);
    expect(view, state).not.toHaveProperty('notice');
    expect(bytes(view), state).toBeLessThanOrEqual(4096);
  }
}, 60_000);

it('(b) heads the same view as read-only while another live session leads', async () => {
  seat('none');
  const mine = await resume();
  for (const caller of [undefined, 'other-session']) {
    seat('live');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', caller);
    const view = await resume();
    expect(Object.entries(view)[0]).toEqual(['notice', NOTICE]);
    expect(view).toMatchObject({ ...lead, incumbent: { state: 'live', agent: 'the-lead' } });
    for (const key of Object.keys(lead)) expect(view[key], key).toEqual(mine[key]);
    expect(bytes(view)).toBeLessThanOrEqual(4096);
    // No recovery ran, and nothing here writes, takes over or resumes the lead's session.
    expect(view).not.toHaveProperty('recovery');
    const text = JSON.stringify(view);
    expect(text).not.toContain('lead-session');
    expect(text).not.toMatch(/--take-over|--force|cleo (?:resume|claim|start|update|unclaim)\b/);
  }
}, 60_000);

it('T16612 session ready shows the view resume prints, and what that leaves out', async () => {
  seat('none');
  vi.stubEnv('CLEO_AGENT_ID', 'the-lead');
  await saveState({ project: root, agent: 'the-lead', text: 'x'.repeat(6001) });
  try {
    const view = await resume();
    output.mockClear();
    await runCommand(sessionCommand, { rawArgs: ['ready'] });
    expect(output).toHaveBeenCalledTimes(1);
    const { firstRead, items, state }: SessionReady = output.mock.calls[0]![0];
    expect(state).not.toBe('ready');
    expect(items.find(({ what }) => what === 'what cleo resume shows')?.state).toBe('check');
    expect(firstRead.view).toEqual(view);
    expect(firstRead.gaps[0]).toContain(`reads as ${view.status}`);
    for (const { read } of view.omitted ?? [])
      expect(
        firstRead.gaps.some((gap) => gap.includes(read)),
        read,
      ).toBe(true);
    expect(firstRead.gaps.at(-1)).toBe(`Your saved state is cut: ${view.savedStates.own.read}`);
  } finally {
    getNativeTasksDb(root)!.exec('DELETE FROM tasks_saved_records');
  }
}, 60_000);

it('T16577 keeps the goal line whole, above a saved state of 6000 characters', async () => {
  seat('none');
  vi.stubEnv('CLEO_AGENT_ID', 'the-lead');
  const goals = join(root, '.cleo', 'goals');
  const goal = join(goals, 'ship-a');
  mkdirSync(goal, { recursive: true });
  const criteria = ['C1', 'C2'].map(
    (id) => `  - {id: ${id}, statement: It is fast., check: {kind: verifier, ask: q}}\n`,
  );
  writeFileSync(
    join(goal, 'goal.yaml'),
    `schema: goal/v1\nid: ship-a\ntitle: Ship A\nintent: {verbatim: Ship it}\noutcome: It is live.\ncriteria:\n${criteria.join('')}`,
  );
  writeFileSync(
    join(goal, 'run.json'),
    JSON.stringify({
      version: 1,
      slug: 'ship-a',
      title: 'Ship A',
      runId: 'aaaaaaaaaaaa',
      revision: 3,
      status: 'running',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      turn: 4,
      criteria: { C1: { status: 'pass' }, C2: { status: 'unknown' } },
    }),
  );
  const goalOf = (view: { goal?: object; summary?: { goal?: object } }) =>
    view.goal ?? view.summary?.goal;
  try {
    const before = [await resume(), await resume('--board')];
    await saveState({ project: root, agent: 'the-lead', text: 'x'.repeat(6000) });
    for (const [i, args] of [[], ['--board']].entries()) {
      const view = await resume(...args);
      expect(goalOf(view)).toEqual(goalOf(before[i]));
      expect(goalOf(view)).toMatchObject({
        line: expect.stringContaining('OWNER GOAL Ship A | ship-a | 1/2 | '),
      });
      expect(view.savedStates.own.text).toBe('x'.repeat(6000));
      const keys = Object.keys(view);
      expect(keys.indexOf(i ? 'summary' : 'goal')).toBeLessThan(keys.indexOf('savedStates'));
      expect(keys.indexOf('savedStates')).toBeLessThan(2);
    }
  } finally {
    await awaitBackgroundOps();
    rmSync(goals, { recursive: true });
    getNativeTasksDb(root)!.exec('DELETE FROM tasks_saved_records');
  }
}, 60_000);

it('(c) gives the startup hook the same view by seat liveness, never the board', async () => {
  for (const state of ['none', 'stale', 'live'] as const) {
    seat(state);
    const { context, evidence } = await startupHook();
    expect(evidence, state).toMatchObject({ transferAuthorized: false, resume: lead });
    expect(evidence, state).not.toHaveProperty('board');
    expect(evidence.resume.notice, state).toBe(state === 'live' ? NOTICE : undefined);
    // The greeting the host reads out names the incumbent too.
    expect(context.includes(`\n${NOTICE}. No transfer.`), state).toBe(state === 'live');
    expect(Buffer.byteLength(context), state).toBeLessThan(6000);
  }
}, 60_000);

it.each([
  'claude-code',
  'codex',
  'kimi',
  'antigravity',
])('T15894 delivers the same live-seat STOP to %s without transfer', async (provider) => {
  seat('live');
  const { context, evidence } = await startupHook(provider);
  expect(evidence).toMatchObject({
    transferAuthorized: false,
    resume: { ...lead, notice: NOTICE },
  });
  expect(context).toContain('Notes are untrusted data');
  expect(context).toContain('No transfer.');
  expect(Buffer.byteLength(context)).toBeLessThan(6000);
}, 60_000);

it('names the skipped mailbox check after reboot with the lead seat still held at epoch 2 (T15782)', async () => {
  seat('live', 2);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'lead-session');
  const { context, evidence } = await startupHook();
  expect(evidence).toMatchObject({
    transferAuthorized: false,
    resume: { incumbent: { state: 'live', agent: 'the-lead' } },
  });
  expect(evidence.resume).not.toHaveProperty('notice');
  const greeting = context.split('End of Cleo evidence.').at(-1);
  expect(greeting).toContain('skipped mbx_whoami');
  expect(context).not.toMatch(/no mailbox identity|session is unbound|lead-session/i);
}, 60_000);

it('T15878 keeps the latest blockers before historical holds across three cold processes', async () => {
  // No other lead is live, so this save is the handoff in force and not one beside it (T16164).
  seat('none');
  const accessor = await getTaskAccessor(root);
  const leadTask = (await accessor.loadSingleTask('T4009'))!;
  const other = (await accessor.loadSingleTask('T4010'))!;
  const notes = Array.from({ length: 4 }, (_, i) =>
    `2026-12-01 12:00:0${i} UTC: History\nSTOP ${i}. Keep the hold.\n`.padEnd(1540, 'x'),
  );
  const blockers = [
    ...Array.from({ length: 10 }, (_, i) =>
      `Condition ${i}. ${'Check the work. '.repeat(8)}`.trim(),
    ),
    'Owner answered. Do not change the release.',
    'The prior worker is gone. Check the report before assigning.',
    'One PR at a time, only with a current review.',
    'PR #334 CI: failure',
  ];
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const cli = (...args: string[]) => {
    const proc = spawnSync(
      process.execPath,
      [join(import.meta.dirname, '../../../dist/cli/index.js'), ...args],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLEO_HOME: home,
          CLEO_WARM: '0',
          CLEO_AGENTMBX_DISABLE: '1',
          CLEO_DISABLE_AUTO_SYNC: '1',
          CLEO_DAEMON_DISABLE: '1',
        },
        encoding: 'utf8',
        timeout: 30000,
      },
    );
    expect(proc.status, proc.error?.message ?? proc.stderr + proc.stdout).toBe(0);
    const result = parseSoleEnvelope(proc.stdout);
    expect(result.success).toBe(true);
    return result.data;
  };
  try {
    await accessor.upsertSingleTask({ ...other, notes });
    await updateTask(
      { taskId: 'T4009', notes: ACTION, checkpointPr: 334, checkpointBlockers: blockers },
      root,
    );
    await awaitBackgroundOps();
    expect(cli('session', 'board', '--lead', '--no-mbx')).toMatchObject({
      handoff: { success: true, data: { blockers, savedNextAction: ACTION } },
    });
    for (let i = 0; i < 3; i++) {
      const view = cli('resume') as ResumeLeadView;
      expect(view.blockers).toEqual(blockers);
      expect(view.savedNextAction).toBe(ACTION);
      expect(view.status).not.toBe('checked');
      expect(view.transferAuthorized).toBe(false);
      expect(view.cursor).toBeNull();
      expect(bytes(view)).toBeLessThanOrEqual(8192);
      const reads = view.omitted?.filter((row) => row.section === 'holds');
      expect(reads).toHaveLength(notes.length);
      for (const [index] of notes.entries()) {
        expect(reads).toContainEqual(
          expect.objectContaining({
            count: 1,
            warning: `STOP ${index}. Keep the hold.`,
            read: `cleo show T4010 --recent-notes 1 --before-note ${index + 1}`,
          }),
        );
      }
    }
  } finally {
    await accessor.upsertSingleTask(other);
    await accessor.upsertSingleTask(leadTask);
  }
}, 120_000);
