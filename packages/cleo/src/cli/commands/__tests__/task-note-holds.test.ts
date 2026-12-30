/**
 * A STOP or HOLD in a task note stays in the next lead's view until it is retired
 * (T15688, T15717). Real commands, dispatcher, store and readers with a stubbed GitHub runner
 * and a real AgentMBX process.
 *
 * @task T15688
 * @task T15717
 */
import { hash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionOps } from '@cleocode/contracts/operations/session.js';
import type { ResumeLeadView, ResumeProjectAnchors } from '@cleocode/contracts/resume.js';
import * as mergeTrain from '@cleocode/core/tasks/merge-train.js';
import { formatProjectManifest } from '@cleocode/paths';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { callTool } from '@cleocode/runtime/gateway/mcp';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainWarnings } from '../../../../../core/src/output.js';
import * as checkpoints from '../../../../../core/src/sessions/lead-checkpoint.js';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { captureSessionHolds } from '../../../../../core/src/store/lead-directives.js';
import { linkTaskPr } from '../../../../../core/src/tasks/pr-link.js';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { SessionHandler } from '../../../dispatch/domains/session.js';
import { TasksHandler } from '../../../dispatch/domains/tasks.js';
import { cliError, cliOutput } from '../../renderers/index.js';
import { briefingCommand } from '../briefing.js';
import { resumeCommand } from '../resume.js';
import { sessionCommand } from '../session.js';
import { updateCommand } from '../update.js';

vi.mock('../../renderers/index.js', async (original) => ({
  ...(await original<typeof import('../../renderers/index.js')>()),
  cliOutput: vi.fn(),
  cliError: vi.fn(),
  humanInfo: vi.fn(),
  humanWarn: vi.fn(),
}));

const LEAD = 'ses_20261226000000_lead00';
const WORKERS = ['ses_20261226000001_worka0', 'ses_20261226000002_workb0'] as const;
const STOP = 'STOP: no transfer until the owner has checked the export';
const HOLD = 'HOLD: do not merge before the schema review';
const ACTION = 'Write the release notes';
const projectId = 'task-note-holds';
const HEAD = 'a3'.repeat(20);
let env: TestDbEnv;

async function cli(command: Parameters<typeof runCommand>[0], ...rawArgs: string[]) {
  vi.mocked(cliOutput).mockClear();
  await runCommand(command, { rawArgs });
  return vi.mocked(cliOutput).mock.calls.at(-1)?.[0];
}
const note = (task: string, text: string) => cli(updateCommand, task, '--note', text);
const save = (task: string, text = ACTION, ...more: string[]) =>
  cli(updateCommand, task, '--checkpoint-pr', '317', '--note', text, ...more);
const retire = (id: string, reason = 'The owner said it is done') =>
  cli(sessionCommand, 'directive', 'retire', id, '--reason', reason);
type Anchors = { resume: { projectAnchors: ResumeProjectAnchors } };
const surfaces = {
  board: () => cli(sessionCommand, 'board', '--lead', '--no-mbx'),
  briefing: async () => ((await cli(briefingCommand)) as Anchors).resume.projectAnchors,
  resume: () => cli(resumeCommand, '--no-mbx', '--no-prs'),
};
const names = ['board', 'briefing', 'resume'] as const;

/** Every surface shows these texts in full and calls nothing verified. */
const expectShown = (...texts: string[]) => expectShownOn(names, ...texts);
async function expectShownOn(on: readonly (typeof names)[number][], ...texts: string[]) {
  for (const name of on) {
    const view = JSON.stringify(await surfaces[name]());
    for (const text of texts) expect(view, name).toContain(text);
    expect(view, name).not.toContain('"handoffState":"current"');
    expect(view, name).not.toContain('"status":"checked"');
  }
}
const actAs = (session: string, harness: string) => {
  vi.stubEnv('CLEO_SESSION_ID', session);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', harness);
};
const asLead = () => actAs(LEAD, 'harness-lead');
const asWorker = (index: 0 | 1) => actAs(WORKERS[index], `harness-worker-${index}`);

/** Declare the roots. Only the continuation takes a checkpoint. */
const declareContinuation = (id: string, source = 'T002', rootTaskIds = ['T001', 'T002', 'T005']) =>
  writeFileSync(
    join(env.cleoDir, 'project.json'),
    formatProjectManifest({
      schemaVersion: 1,
      id: projectId,
      name: 'Holds fixture',
      resumeAnchors: {
        schemaVersion: 1,
        projectId,
        rootTaskIds,
        continuation: { kind: 'task', id },
        source: { kind: 'task', id: source },
      },
    }),
  );

beforeEach(async () => {
  vi.clearAllMocks();
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_PROJECT_ROOT', env.tempDir);
  vi.stubEnv('CLEO_ROOT', env.tempDir);
  vi.stubEnv('CLEO_IDENTITY_SEED', 'ab'.repeat(32));
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ROLE', undefined);
  const nodes = [{ number: 317, headRefOid: HEAD }];
  const pullRequests = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes };
  vi.spyOn(mergeTrain, 'runMergeTrainGh').mockResolvedValue(
    JSON.stringify({ data: { repository: { id: 'repo', pullRequests } } }),
  );
  resetCliDispatcher();
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
  declareContinuation('T001');
  writeFileSync(join(env.cleoDir, 'project-info.json'), JSON.stringify({ projectId }));
  // AgentMBX names the lead's harness session.
  const state = {
    key: projectId,
    epoch: 1,
    state: 'live',
    evidence: null,
    head: {
      agent: 'the-lead',
      host: 'box',
      kind: 'owner',
      authority: 'owner',
      exp: '2099-01-01T00:00:00.000Z',
    },
    liveness: {
      scope: 'native',
      state: 'active',
      authoritative: true,
      heartbeat_age_s: 1,
      stale_after_s: 600,
      session: { cli: 'claude', session_id: 'harness-lead' },
    },
  };
  const binary = join(env.tempDir, 'agentmbx');
  writeFileSync(
    binary,
    `#!/bin/sh\ntest "$1 $2" = 'lead state' || exit 9\necho '${JSON.stringify(state)}'\n`,
    { mode: 0o700 },
  );
  vi.stubEnv('CLEO_AGENTMBX_BIN', binary);
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
  for (const id of [...WORKERS, LEAD]) await bindTestSession(env, id);
  asLead();
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Continuation' },
    { id: 'T002', title: 'Queue root' },
    { id: 'T005', title: 'Third root' },
    { id: 'T009', title: 'Child task of the PR' },
  ]);
  await linkTaskPr(
    env.tempDir,
    { taskId: 'T002', prNumber: 317 },
    { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
  );
});
afterEach(async () => {
  resetCliDispatcher();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

// Each command lost these after a different number of notes, so each is its own case.
describe('without any saved checkpoint', () => {
  const cases = [
    ['a HOLD on another root', 'T005', HOLD],
    ['a STOP on the lead task', 'T001', STOP],
  ].flatMap(([what, task, text]) =>
    [0, 1, 5].flatMap((count) => names.map((name) => ({ what, task, text, count, name }))),
  );
  it.each(cases)('$name shows $what after $count later notes', async (row) => {
    const { task = '', text = '', count, name } = row;
    await note(task, text);
    for (let i = 0; i < count; i++) await note(task, `Progress ${i}`);
    await expectShownOn([name], text);
  });
});

describe('with a saved checkpoint', () => {
  it('one on the lead task never hides a HOLD on another root', async () => {
    await note('T005', HOLD);
    await note('T005', 'Progress');
    expect(await save('T001')).not.toHaveProperty('retiredHolds');
    await expectShown(HOLD);
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'partial',
      standingHolds: { total: 1, check: expect.stringContaining('Not retired') },
      leadTransfer: { next: expect.stringMatching(/^Check standingHolds first/) },
    });
    // The hold is read before the action it may cover.
    const view = (await surfaces.resume()) as object;
    expect(view).toMatchObject({ status: 'partial', savedNextAction: ACTION });
    const keys = Object.keys(view);
    expect(keys.indexOf('holdsCheck')).toBeLessThan(keys.indexOf('savedNextAction'));
    expect(keys.indexOf('holds')).toBeLessThan(keys.indexOf('savedNextAction'));
  });

  it('one on another root retires nothing on the lead task', async () => {
    await save('T001');
    await note('T001', STOP);
    declareContinuation('T005');
    expect(await save('T005')).not.toHaveProperty('retiredHolds');
    await expectShown(STOP);
  });

  it('30 later notes from two workers leave a STOP on every surface', async () => {
    await save('T001');
    await note('T002', STOP);
    for (let i = 0; i < 30; i++) {
      asWorker(i % 2 ? 1 : 0);
      await note('T002', `Progress ${i}`);
    }
    asLead();
    await expectShown(STOP);
  }, 120_000);

  it('thousands of later notes leave a STOP on every surface', async () => {
    const stamp = '2026-12-26 10:00:00 UTC: ';
    const later = Array.from(
      { length: 5000 },
      (_, i) => `${stamp}Progress ${i} ${'x'.repeat(200)}`,
    );
    await seedTasks(env.accessor, [
      { id: 'T002', title: 'Queue root', notes: later },
      { id: 'T005', title: 'Third root', notes: [stamp + STOP, ...later] },
    ]);
    await save('T001');
    for (const name of names) {
      const view = JSON.stringify(await surfaces[name]());
      expect(Buffer.byteLength(view), name).toBeLessThanOrEqual(
        name === 'briefing' ? 65_536 : 8192,
      );
    }
    await expectShown(STOP);
  }, 60_000);

  it("a STOP on the PR's own child task refuses the action", async () => {
    await linkTaskPr(
      env.tempDir,
      { taskId: 'T009', prNumber: 317 },
      { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
    );
    await note('T009', STOP);
    await note('T009', 'Progress');
    await save('T001', 'Merge PR #317');
    await expectShown(STOP);
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'held',
      holds: { total: 1, notes: [{ taskId: 'T009', text: STOP }] },
      handoff: { success: false },
    });
  });

  it('a STOP on a task the action names refuses it', async () => {
    await note('T009', STOP);
    await save('T001', 'Finish T009');
    expect(await surfaces.board()).toMatchObject({ handoffState: 'held' });
    await expectShown(STOP);
  });

  it('notes that cannot be read make every surface partial and name the task', async () => {
    await save('T001');
    const { getNativeTasksDb } = await import('../../../../../core/src/store/sqlite.js');
    getNativeTasksDb()
      ?.prepare(`UPDATE tasks_tasks SET notes_json = '["ok", 7]' WHERE id = 'T005'`)
      .run();
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'partial',
      unreadableNotes: ['T005'],
    });
    expect(await surfaces.briefing()).toMatchObject({
      unreadableNotes: ['T005'],
      // The briefing withholds the action itself.
      continuation: {
        latestNote: { text: expect.stringMatching(/^Saved checkpoint unavailable/) },
      },
    });
    expect(await surfaces.resume()).toMatchObject({
      // An unreadable root refuses the match altogether.
      status: 'unconfirmed',
      statusReason: expect.stringContaining('T005'),
    });
  });
});

describe('a crowded plain briefing (T16129)', () => {
  const long = (start: string) =>
    `${start} ${'until the count of the storage room is written down '.repeat(12)}`.slice(0, 480);
  const LEAD_HOLD = long('STOP: do not merge PR #317 before the owner says so,');
  const RULE = long('Never merge with --admin,');
  const READ = 'cleo session board --cursor rules';

  it.each(
    [3, 6, 12, 20, 40].flatMap((others) =>
      (
        [
          [LEAD_HOLD],
          [LEAD_HOLD, RULE],
          Array.from({ length: 3 }, (_, i) => long(`STOP: lead ${i},`)),
        ] as const
      ).map((own) => ({ others, own, count: own.length })),
    ),
  )('keeps $count of the lead before $others long holds of others', async ({ others, own }) => {
    const roots = Array.from({ length: 6 }, (_, i) => `T10${i}`);
    await seedTasks(
      env.accessor,
      roots.map((id) => ({ id, title: `Root ${id} ${'of the release '.repeat(12)}` })),
    );
    declareContinuation('T001', 'T002', ['T001', 'T002', ...roots]);
    await save('T001');
    for (const id of roots) await note(id, long('Progress'));
    for (const id of roots.slice(0, 2)) await note(id, long('HOLD: no transfer,'));
    // The next action is held.
    const next = `STOP: ${'wait for the count, '.repeat(8)}then write.`;
    await note('T001', next);
    // An ended session with a full handoff, and two offline ones that still hold claims.
    const at = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const session = { scope: { type: 'global' as const }, startedAt: at, lastActivity: at };
    const taskWork = { taskId: null, setAt: null };
    const steps = ['棚を数える。'.repeat(60), '一覧を書く。'.repeat(60)];
    await env.accessor.upsertSingleSession({
      ...session,
      id: 'ses_20261226000003_ended0',
      name: 'ended',
      status: 'ended',
      endedAt: at,
      taskWork,
      handoffJson: JSON.stringify({
        lastTask: 'T100',
        tasksCompleted: [],
        tasksCreated: [],
        decisionsRecorded: 0,
        nextSuggested: roots,
        openBlockers: roots,
        openBugs: [],
        note: '倉庫を確認した。'.repeat(60),
        nextAction: steps[0],
        continuation: { nextActions: steps, blockers: steps },
      }),
    });
    for (const [i, id] of ['ses_20261226000004_gone00', 'ses_20261226000005_gone10'].entries()) {
      const offline = { ...session, id, name: id, status: 'active' as const, taskWork };
      await env.accessor.upsertSingleSession(offline);
      await env.accessor.claimTask(`T10${i}`, {
        sessionId: id,
        agentId: `agent-${i}`,
        mode: 'acquire',
      });
      // A claim counts as activity.
      await env.accessor.upsertSingleSession(offline);
    }
    for (const text of own) await cli(sessionCommand, 'directive', 'add', text, '--task', 'T001');
    for (let i = 0; i < others; i++)
      await captureSessionHolds(env.tempDir, `ses_other_${i}`, {
        note: long(`STOP: worker hold ${i}, leave the labels alone`),
      });
    const view = (await cli(briefingCommand)) as Anchors & { _withheldFetch?: object };
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(8192);
    expect(view._withheldFetch).toBeDefined();
    const { directives, continuation } = view.resume.projectAnchors;
    const shown = directives?.current.map((row) => row.text) ?? [];
    expect(shown.slice(0, own.length)).toEqual([...own]);
    const left = others + own.length - shown.length;
    expect(directives?.omitted).toEqual({
      holds: left,
      others: 0,
      foreign: left,
      read: READ,
      warning: `${left} STOP or HOLD did not fit (${left} from other sessions). Run ${READ} before acting.`,
    });
    expect(continuation?.latestNote?.text).toContain(next);
    expect(view.resume).toMatchObject({ next: 'cleo resume' });
  }, 60_000);
});

/** T002 has an open child T010 with a child T011, and a closed child T012 with an open child T013. */
const seedTree = () =>
  seedTasks(env.accessor, [
    { id: 'T010', title: 'Open child', parentId: 'T002' },
    { id: 'T011', title: 'Grandchild', parentId: 'T010' },
    { id: 'T012', title: 'Closed child', parentId: 'T002', status: 'done' },
    { id: 'T013', title: 'Open below a closed one', parentId: 'T012' },
  ]);

describe('below the roots', () => {
  it.each(['T010', 'T011', 'T013'])('a STOP on %s stands on every surface', async (task) => {
    await seedTree();
    asWorker(0);
    await note(task, STOP);
    await note(task, 'Progress');
    asLead();
    await expectShown(STOP);
    await save('T001');
    await note(task, 'More progress');
    await expectShown(STOP);
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'partial',
      standingHolds: { total: 1, notes: [{ taskId: task, text: STOP }] },
    });
    const listed = await cli(sessionCommand, 'directive', 'list');
    expect(listed).toMatchObject({ directives: [{ id: `${task}#1`, state: 'current' }] });
    await retire(`${task}#1`);
    expect(await surfaces.board()).toMatchObject({ handoffState: 'current' });
  });

  it('a closed task is only counted, until the action names it', async () => {
    await seedTree();
    await note('T012', STOP);
    await save('T001');
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'current',
      outsideHolds: expect.stringMatching(/^1 STOP or HOLD outside/),
    });
    await save('T001', 'Follow up on T012');
    await expectShown(STOP);
    expect(await surfaces.board()).toMatchObject({ handoffState: 'partial' });
  });

  it("reads the source task but not the tasks below it, which are nobody's root", async () => {
    declareContinuation('T001', 'T009');
    await seedTasks(env.accessor, [{ id: 'T014', title: 'Other work', parentId: 'T009' }]);
    await save('T001');
    await note('T014', HOLD);
    expect(await surfaces.board()).toMatchObject({ handoffState: 'current' });
    expect(await cli(sessionCommand, 'directive', 'list')).toMatchObject({
      directives: [],
      outside: { total: 1, holds: [{ id: 'T014#1' }] },
    });
    await note('T009', STOP);
    expect(await surfaces.board()).toMatchObject({ handoffState: 'held', holds: { total: 1 } });
  });

  it('counts tasks whose notes cannot be read and names the command', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `T02${i}`);
    await seedTasks(
      env.accessor,
      ids.map((id) => ({ id, title: `Child ${id}`, parentId: 'T002' })),
    );
    await save('T001');
    const { getNativeTasksDb } = await import('../../../../../core/src/store/sqlite.js');
    for (const [i, id] of ids.entries())
      getNativeTasksDb()
        ?.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
        .run(['["ok", 7]', '{"a":1}', 'broken'][i % 3] ?? '', id);
    const said = 'Notes of 9 task(s) cannot be read: T020, T021, T022, +6 more.';
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'partial',
      unreadableNotes: ['T020', 'T021', 'T022', '+6 more'],
      leadTransfer: { next: expect.stringContaining(said) },
    });
    expect(await surfaces.resume()).toMatchObject({
      status: 'partial',
      statusReason: expect.stringContaining(
        `${said} Holds unknown. All: cleo session directive list`,
      ),
    });
    expect(await surfaces.briefing()).toMatchObject({
      continuation: { latestNote: { handoffState: 'partial' } },
    });
    expect(await cli(sessionCommand, 'directive', 'list')).toMatchObject({ unreadableTasks: ids });
    const rules = await cli(sessionCommand, 'board', '--cursor', 'rules');
    expect(rules).toMatchObject({ partial: true, unreadableTasks: 9, transferAuthorized: false });
    expect(rules).not.toHaveProperty('recheckCursor');
    expect(await mcp('cleo_session_board', { cursor: 'rules' })).toEqual(rules);
  });

  it('counts 300 holds on 300 tasks in one entry with one command', async () => {
    await seedTasks(
      env.accessor,
      Array.from({ length: 300 }, (_, i) => ({
        id: `T${1000 + i}`,
        title: `Child ${i}`,
        parentId: 'T002',
        notes: [`2026-12-26 10:00:00 UTC: STOP: rule ${i}`],
      })),
    );
    await save('T001', ACTION, '--blocker', STOP);
    for (const name of names) {
      const view = JSON.stringify(await surfaces[name]());
      if (name !== 'briefing') expect(Buffer.byteLength(view), name).toBeLessThanOrEqual(8192);
      expect(view, name).toMatch(name === 'resume' ? /"holdsCheck":"300 / : /"total":300\b/);
      expect(view, name).toContain('cleo session board --cursor rules');
    }
    await expectShown(STOP);
  }, 60_000);
});

async function mcp(tool: string, params: Record<string, unknown>) {
  const gateway = createGatewayHandler({ handlers: new Map([['session', new SessionHandler()]]) });
  return JSON.parse((await callTool(gateway, tool, params)).content[0]!.text).data;
}

it('T16435 CLI and MCP reach a dated hold behind fifty ordinary handoffs in one read', async () => {
  const at = '2026-12-26T00:00:00.000Z';
  for (let i = 0; i <= 50; i++) {
    const id = 'ses_20261226000000_' + String(i).padStart(6, '0');
    await env.accessor.upsertSingleSession({
      id,
      name: id,
      scope: { type: 'global' },
      status: 'ended',
      startedAt: at,
      endedAt: at,
      taskWork: { taskId: null, setAt: null },
      handoffJson: JSON.stringify({ note: i ? 'Routine update' : STOP }),
    });
  }
  const page = await cli(sessionCommand, 'board', '--lead', '--cursor', 'holds.first');
  expect(page).toEqual({
    holds: [{ sessionId: 'ses_20261226000000_000000', endedAt: at, note: STOP }],
    nextCursor: null,
    authority: 'evidence-only',
  });
  expect(await mcp('cleo_session_board', { lead: true, cursor: 'holds.first' })).toEqual(page);
});

/** Every view of the lead, those only a flag or MCP gives included. */
const views: Record<string, () => Promise<unknown>> = {
  ...surfaces,
  'board --compact': () => cli(sessionCommand, 'board', '--lead', '--no-mbx', '--compact'),
  'board --crash-checkpoint': () => cli(sessionCommand, 'board', '--lead', '--crash-checkpoint'),
  'resume --board': async () =>
    (
      (await cli(resumeCommand, '--board', '--no-mbx', '--no-prs')) as Record<
        'summary',
        Anchors['resume']
      >
    ).summary.projectAnchors,
  'MCP briefing': async () => (await mcp('cleo_session_briefing_show', {})).resume.projectAnchors,
  'MCP lead': () => mcp('cleo_session_board', { lead: true, mbx: false, prs: false }),
  'MCP resume': () => mcp('cleo_session_board', { resume: true, mbx: false, prs: false }),
};

type Listed = SessionOps['directive.list'][1];
const directives = () => cli(sessionCommand, 'directive', 'list');

describe('T16476 note hold receipts', () => {
  const timed = 'After main run 52528791735 ends: no merge for 20 minutes.';
  const history = 'Yesterday the team waited 20 minutes before merging.';
  const ifHold = "cleo session directive add 'HOLD: <restriction and expiry>' --task T001";

  it('keeps routine updates short even alongside a recognized hold', async () => {
    const result = await cli(updateCommand, 'T001', '--note', history, '--note', HOLD);
    expect(result).toMatchObject({ noteHolds: { recognized: [2], notesOnly: [1] } });
    expect(result).not.toHaveProperty('noteHolds.ifHold');
  });

  it('suggests a directive for an unrecognized instruction without changing its meaning', async () => {
    expect(await note('T001', 'Do not restart the release job.')).toMatchObject({
      noteHolds: { recognized: [], notesOnly: [1], ifHold },
    });
    expect(await directives()).toMatchObject({ directives: [] });
  });

  it('warns on prose, then carries the explicit directive and its retirement across sessions', async () => {
    expect(await note('T001', timed)).toMatchObject({
      noteHolds: { recognized: [], notesOnly: [1], ifHold },
    });
    expect(await directives()).toMatchObject({ directives: [] });
    const text = `HOLD: ${timed}`;
    const { directive } = (await cli(
      sessionCommand,
      'directive',
      'add',
      text,
      '--task',
      'T001',
    )) as SessionOps['directive.add'][1];
    expect(await save('T001')).not.toHaveProperty('noteHolds');
    asWorker(0);
    for (const read of [await surfaces.board(), await views['MCP lead']!()]) {
      expect(read).toMatchObject({
        directives: { current: [{ id: directive.id, text }] },
        authority: 'evidence-only',
        leadTransfer: { authorized: false },
      });
    }
    for (const read of [await surfaces.resume(), await views['MCP resume']!()]) {
      expect(JSON.stringify(read)).toContain(text);
    }
    expect(await mcp('cleo_session_directive_list', {})).toMatchObject({
      directives: [{ id: directive.id, text, state: 'current' }],
    });
    asLead();
    await retire(directive.id, 'Run ended and the interval elapsed');
    asWorker(1);
    for (const read of [await directives(), await mcp('cleo_session_directive_list', {})]) {
      expect(read).toMatchObject({ directives: [{ id: directive.id, text, state: 'retired' }] });
    }
  });

  it('uses persisted note numbers for mixed batches and never promotes a historical mention', async () => {
    expect(await note('T001', HOLD)).toMatchObject({
      noteHolds: { recognized: [1], notesOnly: [] },
    });
    const gateway = createGatewayHandler({ handlers: new Map([['tasks', new TasksHandler()]]) });
    const result = await callTool(gateway, 'cleo_tasks_update', {
      taskId: 'T001',
      notes: [history, STOP, timed],
    });
    expect(JSON.parse(result.content[0]!.text).data).toMatchObject({
      noteHolds: { recognized: [3], notesOnly: [2, 4], ifHold },
    });
    expect(await directives()).toMatchObject({
      directives: [
        { id: 'T001#1', text: HOLD },
        { id: 'T001#3', text: STOP },
      ],
    });
  });
});

describe('T16361 current instruction pages', () => {
  const page = async (cursor: string) => {
    const data = await mcp('cleo_session_board', { cursor });
    expect(data).toBeDefined();
    expect(await cli(sessionCommand, 'board', '--cursor', cursor)).toEqual(data);
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(8192);
    return data;
  };

  it('shows buried STOPs up front and names every page of their full text', async () => {
    const prose = 'The customer summary is drafted and its owner has read it. '.repeat(75);
    const stops = Array.from({ length: 5 }, (_, i) => `STOP: no merge of v2.1 until signoff ${i}.`);
    const notes = stops.map((stop) => `${prose}Done. ${stop} ${prose}`);
    await seedTasks(env.accessor, [{ id: 'T002', title: 'Second root', notes }]);
    await save('T001');
    let result = await page('rules');
    expect(result.excerptsOmitted).toBeUndefined();
    expect(result.excerpts).toEqual(
      stops.map((excerpt) => ({
        taskId: 'T002',
        excerpt,
        read: 'cleo session directive list --task T002',
      })),
    );
    const recovered: string[] = [];
    let fragment = '';
    for (;;) {
      for (const item of result.items) {
        fragment += item.text ?? item.fragment;
        if (item.part === item.parts) {
          recovered.push(fragment);
          fragment = '';
        }
      }
      if (!result.nextCursor) break;
      expect(result.warning).toContain('all pages');
      expect(result.omitted).toEqual({
        section: 'holds',
        count: stops.length - recovered.length,
        read: `cleo session board --cursor ${result.nextCursor}`,
      });
      expect(recovered.length).toBeLessThan(stops.length);
      result = await page(result.nextCursor);
    }
    expect(result.omitted).toBeUndefined();
    expect(fragment).toBe('');
    expect(recovered).toEqual(notes);
  }, 60_000);

  it('keeps current text and provenance, refuses changed pages and never authorizes work', async () => {
    await seedTree();
    await note('T005', 'STOP: obsolete');
    await retire('T005#1');
    await note('T012', 'HOLD: outside the roots');
    const notes = Array.from(
      { length: 59 },
      (_, i) => `2026-12-26 10:00:00 UTC: STOP: restriction ${i} ${'check '.repeat(115)}`,
    );
    await seedTasks(env.accessor, [{ id: 'T002', title: 'Second root', notes }]);
    await save('T001');
    const listed = (await directives()) as Listed;
    expect(listed.outside?.total).toBe(1);
    const expected = listed.directives.filter((row) => row.state === 'current');
    expect(expected).toHaveLength(59);
    const resume = (await surfaces.resume()) as ResumeLeadView;
    expect(JSON.stringify(resume)).toContain('cleo session board --cursor rules');
    expect(resume.reviewChildTasks).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(resume))).toBeLessThanOrEqual(8192);
    const first = await page('rules');
    // A reader already on page one at upgrade must still finish the original current-only read.
    const before = hash(
      'sha256',
      JSON.stringify(['rules-v2', env.tempDir, projectId, expected, [], false, 1]),
      'base64url',
    );
    const oldCursor = (at: number | 'check') =>
      `rules.${at}.${hash('sha256', before + '.' + at, 'base64url')}`;
    expect(first.nextCursor).toBe(oldCursor(first.items.length));
    expect(first).toMatchObject({
      total: 59,
      outside: 1,
      history: 'cleo session directive list',
      partial: true,
      transferAuthorized: false,
    });
    expect(first.recheckCursor).toBeUndefined();
    expect(first.warning).toContain('Excerpts are incomplete');
    expect(first.excerptsOmitted).toBeGreaterThan(0);
    expect(first.excerpts.length + first.excerptsOmitted).toBe(notes.length);
    expect(JSON.stringify(first)).not.toContain('obsolete');
    const recovered = [...first.items];
    let last = first;
    while (last.nextCursor) {
      expect(recovered.length).toBeLessThan(59);
      last = await page(last.nextCursor);
      recovered.push(...last.items);
    }
    expect(recovered).toEqual(expected);
    expect(last.partial).toBe(false);
    expect(last.recheckCursor).toBe(oldCursor('check'));
    const check = await page(last.recheckCursor);
    expect(check).toMatchObject({ unchanged: true, transferAuthorized: false });
    expect(Buffer.byteLength(JSON.stringify(check))).toBeLessThan(256);
    const manifest = join(env.cleoDir, 'project.json');
    const original = readFileSync(manifest);
    writeFileSync(
      manifest,
      formatProjectManifest({ schemaVersion: 1, id: 'other-project', name: 'Other' }),
    );
    expect(await new SessionHandler().query('board', { cursor: last.recheckCursor })).toMatchObject(
      {
        success: false,
        error: { code: 'E_CURSOR_STALE' },
      },
    );
    writeFileSync(manifest, original);
    await note('T005', 'STOP: verification changed');
    for (const cursor of [first.nextCursor, last.recheckCursor, 'rules.not-a-page']) {
      expect(await new SessionHandler().query('board', { cursor })).toMatchObject({
        success: false,
        error: { code: 'E_CURSOR_STALE' },
      });
    }
    expect(
      (await new SessionHandler().query('board', { cursor: 'rules', lead: true })).success,
    ).toBe(false);
  }, 90_000);

  it('T16449 rechecks the entire project including changed outside holds beyond the first 50', async () => {
    await note('T005', HOLD);
    const old = Array.from({ length: 55 }, (_, i) => ({
      id: `T1${String(i).padStart(2, '0')}`,
      title: `Old ${i}`,
      status: 'done' as const,
      notes: [`2026-12-26 10:00:${String(i).padStart(2, '0')} UTC: STOP: rule ${i}`],
    }));
    await seedTasks(env.accessor, old);
    const listed = (await directives()) as Listed;
    expect(listed.outside?.more).toHaveLength(5);
    const first = await page('rules.all');
    expect(first).toMatchObject({
      scope: 'project',
      total: 56,
      outside: 55,
      partial: true,
      transferAuthorized: false,
    });
    expect(first.recheckCursor).toBeUndefined();
    expect(first.excerpts).toContainEqual(
      expect.objectContaining({ taskId: 'T154', outside: true }),
    );
    const rows = [...first.items];
    let last = first;
    while (last.nextCursor) {
      expect(last.omitted.read).toBe(`cleo session board --cursor ${last.nextCursor}`);
      last = await page(last.nextCursor);
      rows.push(...last.items);
    }
    expect(rows[0]).toEqual(listed.directives[0]);
    expect(rows.slice(1, 51)).toEqual(listed.outside!.holds.map((h) => ({ ...h, outside: true })));
    expect(rows.slice(51).map((h) => h.id)).toEqual(listed.outside!.more);
    expect(rows.at(-1)).toMatchObject({
      outside: true,
      taskStatus: 'done',
      text: 'STOP: rule 0',
      createdAt: '2026-12-26T10:00:00.000Z',
    });
    expect(await page(last.recheckCursor)).toEqual({
      scope: 'project',
      total: 56,
      unchanged: true,
      transferAuthorized: false,
    });
    const narrow = await page('rules');
    expect(narrow.total).toBe(1);
    const stale = async (cursor: string) =>
      expect(await new SessionHandler().query('board', { cursor })).toMatchObject({
        success: false,
        error: { code: 'E_CURSOR_STALE' },
      });
    await stale(narrow.recheckCursor.replace('rules.', 'rules.all.'));
    await stale(last.recheckCursor.replace('rules.all.', 'rules.'));
    await stale('rules.all.bad');
    await seedTasks(env.accessor, [
      { ...old[0]!, notes: ['2026-12-26 10:00:00 UTC: STOP: rule X'] },
    ]);
    await stale(first.nextCursor);
    await stale(last.recheckCursor);
    expect((await page(narrow.recheckCursor)).unchanged).toBe(true);
    await retire('T100#1');
    expect((await page('rules.all')).outside).toBe(54);
  }, 90_000);

  it('T16449 skips rescans only until a root moves or another connection writes', async () => {
    await note('T005', STOP);
    const holds = await import('../../../../../core/src/sessions/task-holds.js');
    const scan = vi.spyOn(holds, 'readOtherNotes');
    const { recheckCursor } = await page('rules.all');
    expect(scan).toHaveBeenCalled();
    scan.mockClear();
    expect((await page(recheckCursor)).unchanged).toBe(true);
    expect(scan).not.toHaveBeenCalled();
    const recheck = () => new SessionHandler().query('board', { cursor: recheckCursor });
    declareContinuation('T001', 'T002', ['T001', 'T002']);
    expect(await recheck()).toMatchObject({ success: false, error: { code: 'E_CURSOR_STALE' } });
    declareContinuation('T001');
    expect((await page(recheckCursor)).unchanged).toBe(true);
    const { DatabaseSync } = await import('node:sqlite');
    const { getDbPath } = await import('../../../../../core/src/store/sqlite.js');
    const peer = new DatabaseSync(getDbPath(env.tempDir));
    try {
      peer
        .prepare("UPDATE tasks_tasks SET notes_json = ? WHERE id = 'T005'")
        .run(JSON.stringify([HOLD]));
    } finally {
      peer.close();
    }
    expect(await recheck()).toMatchObject({
      success: false,
      error: { code: 'E_CURSOR_STALE', fix: expect.stringContaining('--cursor rules.all') },
    });
    expect((await page('rules.all')).items[0].text).toBe(HOLD);
  }, 60_000);

  it('T16449 never reuses a read of a rolled back hold', async () => {
    const { bindTasksDomain } = await import('../../../../../core/src/store/sqlite.js');
    const { native } = await bindTasksDomain(env.tempDir);
    const { readDirectivePage } = await import('../../../../../core/src/store/lead-directives.js');
    native.exec('BEGIN');
    let cursor: string | undefined;
    try {
      native
        .prepare("UPDATE tasks_tasks SET notes_json = ? WHERE id = 'T005'")
        .run(JSON.stringify([STOP]));
      const read = await readDirectivePage(env.tempDir, 'rules.all');
      if (read && 'recheckCursor' in read) cursor = read.recheckCursor;
    } finally {
      native.exec('ROLLBACK');
    }
    expect(cursor).toMatch(/^rules\.all\.check\./);
    expect(await readDirectivePage(env.tempDir, cursor!)).toBeNull();
  });

  it('cannot certify an empty list when the declared lead task is missing', async () => {
    declareContinuation('T999');
    const result = await page('rules');
    expect(result).toMatchObject({
      partial: true,
      coverageUnknown: true,
      transferAuthorized: false,
    });
    expect(result).not.toHaveProperty('recheckCursor');
    expect(await page('rules.all')).not.toHaveProperty('recheckCursor');
  });

  it('does not certify unreadable instruction text', async () => {
    const { getNativeTasksDb } = await import('../../../../../core/src/store/sqlite.js');
    getNativeTasksDb()
      ?.prepare(
        "INSERT INTO tasks_lead_records (id, kind, body_json, created_at) VALUES (?, 'directive', ?, ?)",
      )
      .run('broken', '{"text":7}', '2026-12-26T10:00:00Z');
    const result = await page('rules');
    expect(result).toMatchObject({ partial: true, coverageUnknown: true });
    expect(result.items[0].text).toContain('Unreadable directive broken');
    expect(result).not.toHaveProperty('recheckCursor');
  });

  it('reassembles a large note with escaped and multibyte characters without clipping', async () => {
    const text = 'HOLD: ' + '🐾"\\Δ'.repeat(2400);
    await seedTasks(env.accessor, [
      { id: 'T005', title: 'Third root', notes: ['2026-12-26 10:00:00 UTC: ' + text] },
    ]);
    const parts: string[] = [];
    let cursor = 'rules';
    do {
      const result = await page(cursor);
      for (const item of result.items) {
        expect(item).toMatchObject({ id: 'T005#1', part: parts.length + 1 });
        parts.push(item.fragment);
      }
      cursor = result.nextCursor;
    } while (cursor && parts.length < 50);
    expect(parts.join('')).toBe(text);
  }, 60_000);
});

describe('T16486 work notes newer than the saved action', () => {
  const crash = views['board --crash-checkpoint']!;
  const readFirst = 'cleo show T4061 --recent-notes 1 --before-note 491';
  const action = 'Release the build. Read the latest queue on T4061.';

  it.each([
    'numbered',
    'legacy',
  ])('ignores its own %s save on the named focus but catches the next note', async (format) => {
    const lead = (await env.accessor.loadSessions({ status: 'active' })).find(
      (s) => s.id === LEAD,
    )!;
    await env.accessor.upsertSingleSession({
      ...lead,
      taskWork: { taskId: 'T001', setAt: new Date().toISOString() },
    });
    const prepare = checkpoints.prepareLeadCrashCheckpoint;
    const start = Date.now();
    try {
      vi.setSystemTime(start);
      vi.spyOn(checkpoints, 'prepareLeadCrashCheckpoint').mockImplementationOnce(
        async (...args) => {
          const prepared = await prepare(...args);
          if (format === 'legacy' && prepared && typeof prepared !== 'string') {
            delete prepared.checkpoint.intent?.noteNumber;
          }
          vi.setSystemTime(start + 2000);
          return prepared;
        },
      );
      await save('T001', 'Read T001.');
      expect(Date.now()).toBe(start + 2000);
      const saved = await crash();
      expect(saved).not.toHaveProperty('workNoteCheck');
      if (format === 'numbered') expect(saved).toMatchObject({ intent: { noteNumber: 1 } });
      expect(await surfaces.board()).toMatchObject({ handoffState: 'current' });
      vi.setSystemTime(start + 3000);
      await note('T001', 'Release complete.');
      expect(await crash()).toMatchObject({
        workNoteCheck: { newer: 1, readFirst: 'cleo show T001 --recent-notes 1 --before-note 2' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    1, 17,
  ])('keeps a usable handoff with %i task references and one unchecked', async (count) => {
    const ids = Array.from({ length: count }, (_, i) => `T${100 + i}`);
    if (count > 1)
      await seedTasks(
        env.accessor,
        ids.map((id) => ({ id, title: id })),
      );
    await save('T001', `Review ${ids.join(' ')}.`);
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'current',
      handoff: { success: true },
      workNoteCheck: { newer: 0, unchecked: 1 },
    });
    expect(await surfaces.resume()).toMatchObject({ workNoteCheck: { newer: 0, unchecked: 1 } });
  });

  it('keeps an exact lookup beside many holds when note times tie within a second', async () => {
    await seedTasks(env.accessor, [
      {
        id: 'T005',
        title: 'Holds',
        notes: Array.from({ length: 61 }, (_, i) => `HOLD: wait for case ${i}`),
      },
    ]);
    try {
      const second = Math.ceil(Date.now() / 1000) * 1000;
      vi.setSystemTime(second);
      await save('T001', 'Review the ledger.', '--blocker', 'Check the work log on T009.');
      vi.setSystemTime(second + 500);
      asWorker(0);
      await note('T009', 'New release status.');
      for (const read of [
        await crash(),
        await surfaces.board(),
        await surfaces.resume(),
        await views['MCP resume']!(),
      ]) {
        expect(read).toMatchObject({
          holdsTotal: 61,
          workNoteCheck: {
            newer: 0,
            unchecked: 1,
            readFirst: 'cleo show T009 --recent-notes 1 --before-note 1',
          },
        });
        expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(8192);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns on an off-root note across an automatic refresh and clears only on a new save', async () => {
    await seedTasks(env.accessor, [
      { id: 'T4061', title: 'Work queue', notes: Array(490).fill('Prior update') },
    ]);
    await save('T001', action, '--blocker', HOLD);
    const before = (await crash()) as { intent: { savedAt: string } };
    const now = Date.now();
    try {
      vi.setSystemTime(now + 2000);
      asWorker(0);
      await note('T4061', 'Released. No merge for another 20 minutes.');
      asLead();
      drainWarnings();
      expect(
        await checkpoints.refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
          command: true,
          force: true,
        }),
      ).toBe('refreshed');
      expect(drainWarnings() ?? []).toContainEqual(
        expect.objectContaining({
          code: 'W_LEAD_ACTION',
          message: expect.stringContaining(readFirst),
        }),
      );
      asWorker(1);
      const saved = await crash();
      expect(saved).toMatchObject({
        freshness: 'fresh',
        intent: { savedAt: before.intent.savedAt, savedNextAction: action, blockers: [HOLD] },
      });
      for (const read of [
        saved,
        await mcp('cleo_session_board', { lead: true, crashCheckpoint: true }),
        await surfaces.board(),
        await views['MCP lead']!(),
        await surfaces.resume(),
        await views['MCP resume']!(),
      ]) {
        expect(read).toMatchObject({ workNoteCheck: { newer: 1, readFirst } });
        const body = JSON.stringify(read);
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(8192);
        expect(body).toContain(HOLD);
        expect(body).not.toMatch(
          /"authorized":true|"transferAuthorized":true|"status":"checked"|"handoffState":"current"/,
        );
      }
      asLead();
      vi.setSystemTime(now + 4000);
      await save('T001', 'Check the updated queue on T4061.', '--blocker', HOLD);
      for (const read of [await crash(), await surfaces.board(), await surfaces.resume()]) {
        expect(read).not.toHaveProperty('workNoteCheck');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks the recorded lead focus and counts an unavailable task without printing its note', async () => {
    await save('T001', 'Review T999.');
    const lead = (await env.accessor.loadSessions({ status: 'active' })).find(
      (s) => s.id === LEAD,
    )!;
    await env.accessor.upsertSingleSession({
      ...lead,
      taskWork: { taskId: 'T009', setAt: new Date().toISOString() },
    });
    try {
      vi.setSystemTime(Date.now() + 3000);
      await note('T009', 'Release already finished.');
      asWorker(0);
      for (const read of [await crash(), await surfaces.board(), await surfaces.resume()]) {
        expect(read).toMatchObject({
          workNoteCheck: {
            newer: 1,
            unchecked: 1,
            readFirst: 'cleo show T009 --recent-notes 1 --before-note 1',
          },
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('outside the roots', () => {
  const line = (count: number) =>
    `${count} STOP or HOLD outside the lead's roots. All: cleo session board --cursor rules.all`;

  it('counts closed, moved and source-only tasks in one line, and the state ignores them', async () => {
    declareContinuation('T001', 'T006');
    await seedTree();
    await seedTasks(env.accessor, [
      { id: 'T006', title: 'Source epic' },
      { id: 'T007', title: 'Below the source only', parentId: 'T006' },
      { id: 'T014', title: 'Cancelled', parentId: 'T002', status: 'cancelled' },
      { id: 'T015', title: 'Archived', parentId: 'T002', status: 'archived' },
      { id: 'T016', title: 'Moved away', parentId: 'T002' },
    ]);
    const outside = ['T007', 'T012', 'T014', 'T015', 'T016'];
    for (const id of outside) await note(id, `${STOP} ${id}`);
    await seedTasks(env.accessor, [
      { id: 'T016', title: 'Moved away', notes: [`2026-12-26 10:00:00 UTC: ${STOP} T016`] },
    ]);
    await save('T001');
    for (const [name, read] of Object.entries(views)) {
      const view = await read();
      expect(view, name).toMatchObject({ outsideHolds: line(5) });
      expect(view, name).not.toHaveProperty('holdsTotal');
      expect(JSON.stringify(view), name).not.toContain(STOP);
    }
    expect(await surfaces.board()).toMatchObject({ handoffState: 'current' });
    expect(await surfaces.briefing()).toMatchObject({
      continuation: { latestNote: { handoffState: 'current' } },
    });
    expect(JSON.stringify(await surfaces.resume())).not.toMatch(/"status":"partial"|holdsCheck/);
    const listed = (await directives()) as Listed;
    expect(listed.directives).toEqual([]);
    expect(listed.outside?.total).toBe(5);
    expect(Object.fromEntries(listed.outside!.holds.map((h) => [h.taskId, h.taskStatus]))).toEqual({
      T007: 'pending',
      T012: 'done',
      T014: 'cancelled',
      T015: 'archived',
      T016: 'pending',
    });
    expect(listed.outside?.holds.find((hold) => hold.taskId === 'T007')).toMatchObject({
      id: 'T007#1',
      text: `${STOP} T007`,
      sessionId: LEAD,
      retire: 'cleo session directive retire T007#1 --reason "<why>"',
    });
    await retire('T007#1');
    expect(await surfaces.board()).toMatchObject({ outsideHolds: line(4) });
  });

  it('puts every hold in one group, and every view gives the same total', async () => {
    await seedTree();
    await note('T005', HOLD); // unresolved: on a root, before the action
    await note('T011', STOP); // unresolved: below a root
    await note('T012', STOP); // outside: closed
    await save('T001', ACTION, '--blocker', 'STOP: ask before any export'); // main: the action's own
    for (const [name, read] of Object.entries(views))
      expect(await read(), name).toMatchObject({ holdsTotal: 3, outsideHolds: line(1) });
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'held',
      holds: { total: 1 },
      standingHolds: { total: 2 },
    });
    const listed = (await directives()) as Listed;
    // One checkpoint can carry several holds, so its ids also name the text (T16632).
    expect(listed.directives.map(({ id }) => id)).toEqual(['T001#1.2', 'T005#1', 'T011#1']);
    expect(listed.outside).toMatchObject({ total: 1, holds: [{ id: 'T012#1' }] });
    // Without a saved copy the crash checkpoint is read from the note, and says the same.
    const { getNativeTasksDb } = await import('../../../../../core/src/store/sqlite.js');
    getNativeTasksDb()?.exec("DELETE FROM tasks_schema_meta WHERE key = 'lead_checkpoint'");
    expect(await views['board --crash-checkpoint']?.()).toMatchObject({
      source: 'continuation-note',
      holdsTotal: 3,
      outsideHolds: line(1),
    });
  });

  it('lists 50 with their text and names all others', async () => {
    await seedTasks(
      env.accessor,
      Array.from({ length: 60 }, (_, i) => ({
        id: `T1${String(i).padStart(2, '0')}`,
        title: `Old ${i}`,
        status: 'done' as const,
        notes: [`2026-12-26 10:00:${String(i).padStart(2, '0')} UTC: STOP: rule ${i}`],
      })),
    );
    const { outside } = (await directives()) as Listed;
    expect(outside).toMatchObject({ total: 60, holds: { length: 50, 0: { id: 'T159#1' } } });
    expect(outside?.more).toHaveLength(10);
    expect(outside?.more).toContain('T100#1');
    expect(await surfaces.board()).toMatchObject({ outsideHolds: line(60) });
    // In a long view the line is shorter, and the hold on the lead's root stays whole.
    const long = `STOP: ${'x'.repeat(5000)}`;
    await note('T005', long);
    await save('T001');
    const view = await surfaces.resume();
    expect(view).toMatchObject({
      outsideHolds: '60 outside: cleo session board --cursor rules.all',
    });
    expect(JSON.stringify(view)).toContain(long);
  });

  // Tasks open, close and move, the roots and the source change: no hold is lost or counted twice.
  it.each([1, 2, 3, 4])('random history %i keeps every hold in one group', async (seed) => {
    let state = seed * 7919;
    const pick = <T>(items: readonly T[]): T => {
      state = (state * 48271) % 2147483647;
      return items[state % items.length]!;
    };
    const { getNativeTasksDb } = await import('../../../../../core/src/store/sqlite.js');
    const stages: Record<string, string> = { done: 'contribution', cancelled: 'cancelled' };
    const moving = ['T010', 'T011', 'T012', 'T013', 'T014'];
    const parents = new Map<string, string | null>(moving.map((id) => [id, null]));
    const status = new Map<string, string>();
    const standing: string[] = [];
    let roots = ['T001', 'T002', 'T005'];
    let source = 'T002';
    /** The declaration the saved action is bound to. */
    let saved = '';
    /** The saved action is also bound to the latest note of the queue root. */
    let queueNoted = false;
    const chain = (id: string): string[] => {
      const parent = parents.get(id);
      return parent ? [parent, ...chain(parent)] : [];
    };
    await seedTasks(
      env.accessor,
      [...moving, 'T006'].map((id) => ({ id, title: `Work ${id}` })),
    );
    /** The lead's own checkpoint retires no hold (T16632). */
    const resave = async () => {
      await save('T001');
      saved = JSON.stringify([source, roots]);
      queueNoted = false;
    };
    await resave();
    const steps = {
      save: resave,
      note: async () => {
        const id = pick([...moving, 'T001', 'T002', 'T005', 'T006']);
        const { notes = [] } = (await env.accessor.loadSingleTask(id)) ?? {};
        await note(id, `STOP: rule ${standing.length} of ${id}`);
        queueNoted ||= id === 'T002';
        standing.push(`${id}#${notes.length + 1}`);
      },
      move: async () => {
        const id = pick(moving);
        const to = pick([null, 'T002', 'T005', 'T006', ...moving]);
        if (to === id || (to && chain(to).includes(id))) return;
        parents.set(id, to);
        getNativeTasksDb()
          ?.prepare('UPDATE tasks_tasks SET parent_id = ? WHERE id = ?')
          .run(to, id);
      },
      close: async () => {
        const id = pick([...moving, 'T005']);
        const to = pick(['pending', 'done', 'cancelled', 'archived']);
        status.set(id, to);
        getNativeTasksDb()
          ?.prepare('UPDATE tasks_tasks SET status = ?, pipeline_stage = ? WHERE id = ?')
          .run(to, stages[to] ?? null, id);
      },
      declare: async () => {
        // A fresh save first, so the changed declaration is the only thing that can drift it.
        await resave();
        roots = pick([
          ['T001', 'T002', 'T005'],
          ['T001', 'T002'],
          ['T001', 'T002', 'T010'],
        ]);
        source = pick(['T002', 'T006', 'T009']);
        declareContinuation('T001', source, roots);
      },
      retire: async () => {
        if (!standing.length) return;
        const id = pick(standing);
        await retire(id);
        standing.splice(standing.indexOf(id), 1);
      },
    };
    for (let step = 0; step < 30; step++) {
      const name = pick([
        'note',
        'note',
        'move',
        'move',
        'close',
        'declare',
        'retire',
        'save',
      ] as const);
      await steps[name]();
      const inMain = (hold: string) => {
        const id = hold.split('#')[0]!;
        const open = (status.get(id) ?? 'pending') === 'pending';
        return (
          [...roots, source].includes(id) || (open && chain(id).some((up) => roots.includes(up)))
        );
      };
      const main = standing.filter(inMain).sort();
      const outside = standing.filter((hold) => !inMain(hold)).sort();
      const at = `seed ${seed}, step ${step}, ${name}`;
      const listed = (await directives()) as Listed;
      const current = listed.directives.filter((row) => row.state === 'current');
      expect(current.map(({ id }) => id).sort(), at).toEqual(main);
      expect((listed.outside?.holds ?? []).map(({ id }) => id).sort(), at).toEqual(outside);
      for (const read of Object.values(surfaces)) {
        const view = (await read()) as { holdsTotal?: number; outsideHolds?: string };
        expect(view.holdsTotal, at).toBe(main.length || undefined);
        expect(view.outsideHolds, at).toBe(outside.length ? line(outside.length) : undefined);
      }
      const board = await surfaces.board();
      const { handoffState } = board as { handoffState: string };
      const redeclared = JSON.stringify([source, roots]) !== saved;
      if (!redeclared && !queueNoted) {
        expect(main.length ? ['held', 'partial'] : ['current'], at).toContain(handoffState);
        continue;
      }
      expect(main.length ? ['held', 'drifted'] : ['drifted'], at).toContain(handoffState);
      // A hold on the action's own task is the first reason. The changed declaration is the next.
      if (handoffState === 'held')
        expect(JSON.stringify(board), at).toContain('The saved action is drifted');
      else if (queueNoted || name === 'declare')
        for (const view of [board, await surfaces.resume()])
          expect(JSON.stringify(view), at).toMatch(
            queueNoted ? /T002 \(the PR queue\) has \d+ newer note/ : /project anchors changed/,
          );
    }
  }, 120_000);
});

/** Every field name in a value, at any depth. */
const fieldsOf = (value: unknown): string[] =>
  value && typeof value === 'object'
    ? Object.entries(value).flatMap(([name, inner]) => [name, ...fieldsOf(inner)])
    : [];

describe('with more holds than one answer can print', () => {
  const stamp = '2026-12-26 10:00:00 UTC: ';
  const textOf = (i: number, bytes: number) =>
    `STOP ${i}: ${'Δ🐾 é"'.repeat(Math.ceil(bytes / 11))}`.trimEnd();
  it.each([
    [1, 7000],
    [3, 2500],
    [12, 600],
    [40, 900],
    [300, 60],
  ])('counts %i of %i bytes before the action and the command prints them all', async (count, bytes) => {
    const texts = Array.from({ length: count }, (_, i) => textOf(i, bytes));
    const notes = texts.map((text) => stamp + text);
    await seedTasks(env.accessor, [
      { id: 'T005', title: 'Third root', notes: [...notes, `${stamp}Progress`] },
    ]);
    for (const own of [[], ['STOP: ask the lead before any export']]) {
      await save('T001', ACTION, ...own.flatMap((text) => ['--blocker', text]));
      for (const name of ['board', 'resume'] as const) {
        const view = JSON.stringify(await surfaces[name]());
        expect(Buffer.byteLength(view), name).toBeLessThanOrEqual(8192);
        // The count, the state and the command come before the action, whatever else is cut.
        const before = view.slice(0, view.indexOf('"savedNextAction"'));
        expect(before, name).toMatch(
          name === 'board'
            ? new RegExp(`"total":${count}\\b`)
            : new RegExp(`"holdsCheck":"${count} `),
        );
        expect(before, name).toContain('cleo session board --cursor rules');
        expect(before, name).toMatch(/"(handoffState|status)":"(partial|held|unconfirmed)"/);
        // What the lead saved keeps its place before any note's hold.
        for (const text of own) expect(view, name).toContain(text);
      }
      const briefing = await surfaces.briefing();
      expect(briefing).toMatchObject({
        standingHolds: { total: count, check: expect.stringContaining('board --cursor rules') },
      });
      for (const text of own) expect(JSON.stringify(briefing)).toContain(text);
    }
    const listed = (await cli(sessionCommand, 'directive', 'list')) as {
      directives: { id: string; taskId: string; text: string }[];
    };
    expect(
      listed.directives.filter((row) => row.taskId === 'T005').map(({ id, text }) => [id, text]),
    ).toEqual(texts.map((text, i) => [`T005#${i + 1}`, text]));
  });

  it("counts holds of the action's own task that resume cannot print", async () => {
    await save('T001');
    const texts = Array.from({ length: 4 }, (_, i) => textOf(i, 3000));
    for (const text of texts) await note('T001', text);
    const view = (await surfaces.resume()) as ResumeLeadView;
    const shown = view.holds.filter((hold) => texts.includes(hold.text)).length;
    expect(shown).toBeLessThan(4);
    const left = view.omitted?.filter((row) => row.section === 'holds' && row.read) ?? [];
    expect(left.reduce((n, row) => n + (row.count ?? 0), 0)).toBe(4 - shown);
    expect(await surfaces.board()).toMatchObject({ holdsTotal: 4 });
  });

  it('prints no field that only the readers need', async () => {
    await note('T005', HOLD);
    await note('T001', STOP);
    await save('T001');
    await note('T002', 'STOP: a later one');
    // One the lead's next save repeats, and one below a root.
    await seedTree();
    await note('T010', HOLD);
    await note('T001', 'STOP: a repeated one');
    await save('T001', ACTION, '--blocker', 'STOP: a repeated one');
    const listed = () => cli(sessionCommand, 'directive', 'list');
    for (const [name, read] of Object.entries({ ...surfaces, listed })) {
      const fields = fieldsOf(await read());
      expect(fields, name).not.toHaveLength(0);
      for (const field of ['digest', 'key', 'noteNumber', 'retirement', 'keptBy', 'below', 'rule'])
        expect(fields, name).not.toContain(field);
    }
  });
});

describe('retirement', () => {
  it("a lead's checkpoint keeps the STOP it does not name, until the command retires it (T16632)", async () => {
    asWorker(0);
    await note('T001', STOP);
    asLead();
    for (const action of [ACTION, 'Write the next notes']) {
      const reply = (await save('T001', action)) as object;
      expect(Object.keys(reply)[0]).toBe('keptHolds');
      expect(reply).toMatchObject({ keptHolds: [{ id: 'T001#1', text: STOP }] });
      await expectShown(STOP);
    }
    await retire('T001#1', 'The owner checked the export');
    for (const name of names)
      expect(await surfaces[name](), name).toMatchObject({
        retiredHolds: {
          total: 1,
          notes: [
            {
              taskId: 'T001',
              beforeNote: 1,
              text: STOP,
              author: expect.stringContaining(WORKERS[0]),
              retiredBy: expect.stringMatching(/The owner checked the export$/),
            },
          ],
          read: 'cleo session directive list',
        },
      });
    // It stays retired through routine notes and the next save.
    await note('T001', 'Progress');
    await save('T001');
    expect(await surfaces.board()).toMatchObject({ handoffState: 'current' });
  });

  it('the case of 2026-12-29: the next session still finds the hold of the owner, first (T16632)', async () => {
    const blockers = ['no sync pull', 'no mailbox release', 'no worktree removal'].flatMap(
      (text) => ['--blocker', `HOLD: ${text} before the review`],
    );
    const owner =
      'Hold extended by the owner on 2026-12-29: no session end and no restart until the proof list has passed.';
    await save('T001', 'Write the goal notes', ...blockers);
    await note('T001', owner);
    expect(await save('T001', ACTION, ...blockers)).toMatchObject({
      keptHolds: [{ id: 'T001#2', text: owner }],
    });
    asWorker(1);
    await expectShown(owner);
    const { holds } = (await surfaces.resume()) as ResumeLeadView;
    expect(holds.map((hold) => hold.text)).toEqual([
      owner,
      ...blockers.filter((text) => text !== '--blocker'),
    ]);
  });

  it('--retire-handoff needs a reason and is refused with the text of every hold it carries (T16632)', async () => {
    await save('T001', ACTION, '--blocker', HOLD, '--blocker', STOP);
    vi.mocked(cliError).mockClear();
    const said = () => String(vi.mocked(cliError).mock.calls.at(-1)?.[0]);
    const withdraw = (...why: string[]) => cli(updateCommand, 'T001', '--retire-handoff', ...why);
    await expect(withdraw()).rejects.toThrow('process.exit(6)');
    expect(said()).toContain('needs a reason');
    await expect(withdraw('--reason', 'Done')).rejects.toThrow('process.exit(6)');
    expect(said()).toContain(STOP);
    expect(said()).toContain(HOLD);
    await expectShown(STOP, HOLD);
    // One checkpoint carries two, so the note alone names neither.
    await expect(retire('T001#1')).rejects.toThrow('process.exit(6)');
    expect(said()).toContain('T001#1.2, T001#1.3');
    // Only the reason can say that the owner ended it.
    await expect(retire('T001#1.3', 'Looked fine to me')).rejects.toThrow('process.exit(6)');
    expect(said()).toContain(STOP);
    await retire('T001#1.3', 'The owner checked the export');
    expect(await surfaces.board()).toMatchObject({ holds: { total: 1, notes: [{ text: HOLD }] } });
    await retire('T001#1.2', 'The schema review passed');
    expect(await withdraw('--reason', 'Done')).toMatchObject({ handoff: 'retired' });
    // The withdrawal does not take the place of what ended each hold.
    const { directives } = (await cli(sessionCommand, 'directive', 'list')) as {
      directives: { id: string; state: string; reason: string }[];
    };
    expect(directives.map(({ id, state, reason }) => [id, state, reason]).sort()).toEqual([
      ['T001#1.2', 'retired', 'The schema review passed'],
      ['T001#1.3', 'retired', 'The owner checked the export'],
    ]);
  });

  it('a hold in new words stands beside the old one, and no handoff takes either away (T16632)', async () => {
    const [first, second] = ['HOLD: no release before Monday', 'HOLD: no release before Tuesday'];
    await save('T001', ACTION, '--blocker', first);
    expect(await save('T001', ACTION, '--blocker', second)).toMatchObject({
      keptHolds: [{ id: 'T001#1.2', text: first }],
    });
    await expectShown(first, second);
    // Neither names the owner, and the first belongs to an older checkpoint.
    vi.mocked(cliError).mockClear();
    await expect(
      cli(updateCommand, 'T001', '--retire-handoff', '--reason', 'Done'),
    ).rejects.toThrow('process.exit(6)');
    const said = String(vi.mocked(cliError).mock.calls.at(-1)?.[0]);
    for (const text of [`T001#1.2: ${first}`, `T001#2.2: ${second}`]) expect(said).toContain(text);
    await expectShown(first, second);
  });

  it('a STOP repeated as a blocker stands once', async () => {
    await note('T001', STOP);
    expect(await save('T001', ACTION, '--blocker', STOP)).not.toHaveProperty('retiredHolds');
    await expectShown(STOP);
  });

  it.each([
    ['a worker', () => asWorker(0)],
    // T15876 refuses a typed lead checkpoint from it before anything is written.
    ['a caller with no session', () => vi.stubEnv('CLEO_SESSION_ID', undefined), 24],
  ])('a checkpoint from %s retires nothing', async (_who, act, refused?: number) => {
    await note('T001', STOP);
    act();
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'harness-worker-0');
    if (refused) await expect(save('T001')).rejects.toThrow(`process.exit(${refused})`);
    else expect(await save('T001')).not.toHaveProperty('retiredHolds');
    asLead();
    await expectShown(STOP);
  });

  const mentions = [
    [STOP, `Continue with the notes. The old line '${STOP}' looks stale`],
    ['STOP', 'Fix the STOPWATCH test'],
    ['STOP deploy', 'Document why we do not STOP deploying'],
  ].flatMap(([hold = '', action = '']) =>
    (['worker', 'lead'] as const).map((who) => ({ hold, action, who })),
  );
  it.each(mentions)('$who saves "$action" and "$hold" is not lost', async (row) => {
    await note('T001', row.hold);
    if (row.who === 'worker') asWorker(0);
    const reply = await save('T001', row.action);
    asLead();
    const listed = await cli(sessionCommand, 'directive', 'list');
    expect(reply).not.toHaveProperty('retiredHolds');
    expect(listed).toMatchObject({
      directives: [{ id: 'T001#1', state: 'current', sessionId: LEAD }],
    });
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'held',
      holds: { total: 1, notes: [{ taskId: 'T001', beforeNote: 1 }] },
    });
    for (const name of names)
      expect(JSON.stringify(await surfaces[name]()), name).not.toMatch(
        /"handoffState":"current"|"status":"checked"/,
      );
  });

  it('a worker who repeats the STOP as a blocker cannot withdraw it', async () => {
    // Only a project that never had an AgentMBX lead lets another session withdraw one (T16164).
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    await note('T001', STOP);
    asWorker(0);
    await save('T001', ACTION, '--blocker', STOP);
    await cli(updateCommand, 'T001', '--retire-handoff', '--reason', 'Done');
    asLead();
    await expectShown(STOP);
    expect(await cli(sessionCommand, 'directive', 'list')).toMatchObject({
      directives: [{ id: 'T001#1', state: 'current', sessionId: LEAD }],
    });
  });

  it('--retire-handoff leaves every plain note standing', async () => {
    await note('T005', HOLD);
    await note('T001', STOP);
    await save('T001', ACTION, '--blocker', STOP);
    await note('T001', 'HOLD: a later plain note');
    await cli(updateCommand, 'T001', '--retire-handoff', '--reason', 'Done');
    await expectShown(HOLD, STOP, 'HOLD: a later plain note');
  });

  it('the command works without AgentMBX and records who, what and why', async () => {
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    vi.stubEnv('CLEO_AGENTMBX_BIN', join(env.tempDir, 'absent'));
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    await note('T001', STOP);
    // A save never does it.
    expect(await save('T001')).not.toHaveProperty('retiredHolds');
    await expectShown(STOP);
    await retire('T001#1', 'The owner checked the export');
    const listed = (await cli(sessionCommand, 'directive', 'list')) as { directives: object[] };
    expect(listed.directives).toContainEqual(
      expect.objectContaining({
        id: 'T001#1',
        text: STOP,
        state: 'retired',
        reason: 'The owner checked the export',
        closedAt: expect.any(String),
        closedBy: expect.stringContaining(LEAD),
      }),
    );
    expect(await surfaces.board()).not.toHaveProperty('holds.total');
  });

  it("a worker cannot clear a lead's STOP unseen, even if the lead saves before looking", async () => {
    await save('T001');
    await note('T001', STOP);
    asWorker(0);
    await retire('T001#2', 'The owner looked fine to me');
    asLead();
    const seen = {
      retiredHolds: {
        total: 1,
        notes: [
          {
            text: STOP,
            author: expect.stringContaining(LEAD),
            retiredBy: expect.stringMatching(
              new RegExp(`${WORKERS[0]}.*The owner looked fine to me$`),
            ),
          },
        ],
      },
    };
    for (const name of names) expect(await surfaces[name](), name).toMatchObject(seen);
    await save('T001');
    for (const name of names) expect(await surfaces[name](), name).toMatchObject(seen);
  });

  it('the command retires one note, on record, and never a later identical STOP', async () => {
    await save('T001');
    // One text in one second gives two identical stored notes.
    vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
    await note('T005', HOLD);
    await note('T005', HOLD);
    await retire('T005#1', 'Schema review passed');
    vi.useRealTimers();
    await expectShown(HOLD);
    const board = await surfaces.board();
    expect(board).toMatchObject({
      handoffState: 'held',
      holds: { total: 1, notes: [{ taskId: 'T005', beforeNote: 2 }] },
      retiredHolds: {
        total: 1,
        notes: [
          {
            taskId: 'T005',
            beforeNote: 1,
            retiredBy: expect.stringMatching(
              new RegExp(`^cleo session directive retire \\(.*${LEAD}.*Schema review passed$`),
            ),
          },
        ],
      },
    });
    await retire('T005#2');
    await note('T005', 'Progress');
    const { continuation } = await surfaces.briefing();
    expect(continuation?.latestNote).not.toHaveProperty('holds');
    expect(await surfaces.briefing()).not.toHaveProperty('standingHolds');
  });
});

// Trial case c14: a former lead's session saves after the lead, and is told it is not the lead.
describe('a save by a session that is not the verified lead (T16164)', () => {
  const MARKER = 'marker-former-three';
  const BLOCKERS = Array.from(
    { length: 15 },
    (_, i) => `B${String(i + 1).padStart(2, '0')}: open point ${i + 1}`,
  );
  const leadSave = () => save('T001', ACTION, ...BLOCKERS.flatMap((text) => ['--blocker', text]));
  const retireHandoff = () => cli(updateCommand, 'T001', '--retire-handoff', '--reason', 'Done');
  /** AgentMBX is installed and cannot answer. */
  const breakMbx = () => writeFileSync(join(env.tempDir, 'agentmbx'), '#!/bin/sh\nexit 3\n');
  const storeNotes = (...values: object[]) =>
    seedTasks(env.accessor, [
      {
        id: 'T001',
        title: 'Continuation',
        notes: values.map((value) => `2026-12-20 10:00:00 UTC: ${JSON.stringify(value)}`),
      },
    ]);
  /** The stored handoff of note 1, without the marks of later versions. */
  const storedHandoff = async () => {
    const [first = ''] = (await env.accessor.loadSingleTask('T001'))?.notes ?? [];
    const {
      seat: _seat,
      unverified: _mark,
      ...value
    } = JSON.parse(first.slice(first.indexOf('{')));
    return value as object;
  };
  /** As after a restore or an upgrade: the crash checkpoint is read from the task note. */
  const withoutCrashCopy = async () => {
    const { getNativeTasksDb } = await import('../../../../../core/src/store/sqlite.js');
    getNativeTasksDb()?.exec("DELETE FROM tasks_schema_meta WHERE key = 'lead_checkpoint'");
  };
  const named = (noteNumber: number, text = MARKER, by: string = WORKERS[0]) => ({
    author: expect.stringContaining(by),
    at: expect.stringMatching(/^\d{4}-.*Z$/),
    text,
    read: `cleo show T001 --recent-notes 1 --before-note ${noteNumber} --field /data/task/notePage`,
  });
  const isAnchors = (name: string) => /briefing|resume --board/.test(name);
  /** The part of each view that carries the handoff. */
  const handoffViews = async () => {
    const found: [string, object, string][] = [];
    for (const [name, read] of Object.entries(views)) {
      const view = await read();
      const part = isAnchors(name) ? (view as ResumeProjectAnchors).continuation?.latestNote : view;
      found.push([name, part as object, JSON.stringify(view)]);
    }
    return found;
  };

  it("leaves the lead's action and 15 blockers in force on every view, and is named beside them", async () => {
    await leadSave();
    const alone = new Map((await handoffViews()).map(([name, view]) => [name, view]));
    asWorker(0);
    await save('T001', 'marker-former-two');
    expect(await save('T001', MARKER)).toMatchObject({ handoff: 'kept' });
    const check = async () => {
      for (const [name, view, text] of await handoffViews()) {
        expect(view, name).toMatchObject({ unverifiedSave: named(3) });
        for (const absent of ['unverified', 'lastVerified', 'laterNote'])
          expect(view, name).not.toHaveProperty(absent);
        // Its own field is the only place that shows it, and no view asks to review it.
        expect(text.split(MARKER), name).toHaveLength(2);
        expect(text, name).not.toContain('marker-former-two');
        expect(text, name).not.toContain('later note(s)');
        if (isAnchors(name)) {
          const { unverifiedSave: _, ...rest } = view as { unverifiedSave?: object };
          // Only the number of notes on the task may differ.
          const fetch = { ...(rest as { fetch?: object }).fetch, total: 1 };
          expect({ ...rest, fetch }, name).toEqual(alone.get(name));
          expect(rest, name).toMatchObject({ text: expect.stringContaining('15 blockers') });
          continue;
        }
        const { handoff, intent, ...rest } = view as Record<string, Record<string, unknown>>;
        expect(handoff?.['data'] ?? intent ?? rest, name).toMatchObject({
          savedNextAction: ACTION,
          blockers: BLOCKERS,
        });
      }
    };
    await check();
    expect(await surfaces.resume()).toMatchObject({ status: 'checked' });
    await withoutCrashCopy();
    await check();
  }, 60_000);

  it('stays beside the lead handoff through a plain note, and the next lead save ends it', async () => {
    await leadSave();
    asWorker(0);
    await save('T001', MARKER);
    await save('T001', 'marker-former-four');
    expect(await note('T001', 'Progress')).toMatchObject({ handoff: 'kept' });
    expect(await surfaces.resume()).toMatchObject({
      savedNextAction: ACTION,
      blockers: BLOCKERS,
      unverifiedSave: named(3, 'marker-former-four'),
      directives: [{ taskId: 'T001', text: 'Progress' }],
    });
    expect((await surfaces.briefing()).continuation?.latestNote).toMatchObject({
      unverifiedSave: named(3, 'marker-former-four'),
      laterNote: { count: 1, text: 'Progress' },
    });
    asLead();
    expect(await save('T001', 'Next')).toMatchObject({ handoff: 'replaced' });
    for (const [name, , text] of await handoffViews())
      expect(text, name).not.toContain('unverifiedSave');
  }, 60_000);

  it('counts its STOP as a hold with its author, beside every hold of the lead', async () => {
    await save('T001', ACTION, '--blocker', STOP);
    asWorker(0);
    await save('T001', MARKER, '--blocker', HOLD);
    const notes = [{ text: HOLD, author: expect.stringContaining(WORKERS[0]) }, { text: STOP }];
    expect(await surfaces.board()).toMatchObject({
      handoffState: 'held',
      holds: {
        total: 2,
        notes: expect.arrayContaining(notes.map((n) => expect.objectContaining(n))),
      },
    });
    expect(await surfaces.resume()).toMatchObject({
      holds: expect.arrayContaining(notes.map((n) => expect.objectContaining(n))),
    });
    await expectShown(STOP, HOLD);
  });

  it('is in force and labelled while no other handoff exists, and only the lead withdraws it', async () => {
    asWorker(0);
    expect(await save('T001', MARKER)).toMatchObject({ handoff: 'saved' });
    for (const [name, view, text] of await handoffViews()) {
      expect(view, name).toMatchObject({ unverified: true });
      expect(view, name).not.toHaveProperty('unverifiedSave');
      if (!isAnchors(name)) expect(text, name).toContain(MARKER);
      expect(text, name).not.toMatch(/"handoffState":"current"|"status":"(checked|partial)"/);
    }
    expect(await surfaces.resume()).toMatchObject({
      status: 'unconfirmed',
      statusReason: 'No verified lead saved this handoff.',
    });
    expect(await save('T001', 'Again')).toMatchObject({ handoff: 'replaced' });
    await expect(retireHandoff()).rejects.toThrow('process.exit(6)');
    asLead();
    expect(await retireHandoff()).toMatchObject({ handoff: 'retired' });
  }, 60_000);

  it("cannot withdraw the lead's handoff, which its lead still can", async () => {
    await leadSave();
    asWorker(0);
    await expect(retireHandoff()).rejects.toThrow('process.exit(6)');
    await save('T001', MARKER);
    await expect(retireHandoff()).rejects.toThrow('process.exit(6)');
    expect(await surfaces.resume()).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS });
    asLead();
    expect(await retireHandoff()).toMatchObject({ handoff: 'retired' });
    expect(await surfaces.board()).toMatchObject({ handoff: { success: false } });
  });

  it('is in force but unconfirmed when nobody can be checked, and carries the verified handoff', async () => {
    await leadSave();
    breakMbx();
    asWorker(0);
    await save('T001', 'First guess');
    expect(await save('T001', MARKER)).toMatchObject({ handoff: 'replaced' });
    await expect(retireHandoff()).rejects.toThrow('process.exit(6)');
    const lastVerified = {
      ...named(1, ACTION, LEAD),
      blockers: 15,
      firstBlockers: BLOCKERS.slice(0, 3),
    };
    await withoutCrashCopy();
    for (const [name, view, text] of await handoffViews()) {
      expect(view, name).toMatchObject({ unverified: true, lastVerified });
      expect(text, name).not.toMatch(/"handoffState":"current"|"status":"(checked|partial)"/);
    }
    expect(await surfaces.resume()).toMatchObject({
      status: 'unconfirmed',
      savedNextAction: MARKER,
    });
  }, 60_000);

  it('a save by a known other session stays beside a provisional one', async () => {
    await leadSave();
    const answering = readFileSync(join(env.tempDir, 'agentmbx'), 'utf8');
    breakMbx();
    asWorker(0);
    await save('T001', 'Provisional');
    writeFileSync(join(env.tempDir, 'agentmbx'), answering);
    asWorker(1);
    expect(await save('T001', MARKER)).toMatchObject({ handoff: 'kept' });
    const expected = {
      unverified: true,
      lastVerified: named(1, ACTION, LEAD),
      unverifiedSave: named(3, MARKER, WORKERS[1]),
    };
    expect(await surfaces.resume()).toMatchObject({ savedNextAction: 'Provisional', ...expected });
    asLead();
    await save('T001', 'Next');
    for (const [name, , text] of await handoffViews())
      expect(text, name).not.toMatch(/unverifiedSave|lastVerified|"unverified"/);
  }, 60_000);

  it('without AgentMBX a new save replaces a handoff of 2026.12.19 and may be withdrawn', async () => {
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    await leadSave();
    await storeNotes(await storedHandoff());
    asWorker(0);
    expect(await save('T001', MARKER)).toMatchObject({ handoff: 'replaced' });
    for (const [name, view] of await handoffViews())
      expect(view, name).toMatchObject({
        unverified: true,
        lastVerified: { text: ACTION, author: 'author not recorded', blockers: 15 },
      });
    expect(await surfaces.resume()).toMatchObject({ status: 'checked', savedNextAction: MARKER });
    expect(await retireHandoff()).toMatchObject({ handoff: 'retired' });
    const last = (await env.accessor.loadSingleTask('T001'))?.notes?.at(-1);
    expect(last).toContain('{"leadHandoff":null,"seat":"none","unverified":true}');
  }, 60_000);

  it('a canary save without a class stays beside an earlier handoff, else it is in force', async () => {
    await leadSave();
    const value = await storedHandoff();
    const canary = { ...value, unverified: true };
    await storeNotes(value, canary);
    expect(await surfaces.resume()).toMatchObject({ unverifiedSave: { text: ACTION } });
    expect(await surfaces.resume()).not.toHaveProperty('unverified');
    await storeNotes(canary);
    expect(await surfaces.resume()).toMatchObject({ unverified: true, savedNextAction: ACTION });
  });
});
