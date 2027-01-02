/**
 * A plain `cleo update --note` never touches the saved lead handoff (T15639).
 * Real commands, dispatcher, store and readers with a stubbed GitHub runner.
 *
 * @task T15639
 */
import { hash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ResumeLeadView, ResumeProjectAnchors } from '@cleocode/contracts/resume.js';
import * as mergeTrain from '@cleocode/core/tasks/merge-train.js';
import { formatProjectManifest } from '@cleocode/paths';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { callTool } from '@cleocode/runtime/gateway/mcp';
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readProjectResumeAnchors } from '../../../../../core/src/project-info.js';
import { readResumeLead } from '../../../../../core/src/sessions/resume-board.js';
import {
  parseLeadCheckpointNote,
  readLeadHandoff,
} from '../../../../../core/src/sessions/resume-lead.js';
import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { linkTaskPr } from '../../../../../core/src/tasks/pr-link.js';
import { taskShowOperation } from '../../../../../core/src/tasks/show.js';
import { updateTask } from '../../../../../core/src/tasks/update.js';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { SessionHandler } from '../../../dispatch/domains/session.js';
import { cliOutput } from '../../renderers/index.js';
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

const action = 'Merge the linked PR once the review is recorded';
const blockers = ['Keep release on hold', 'Await legal review'];
let env: TestDbEnv;

/** Run one command and return the data it printed. */
async function cli(command: Parameters<typeof runCommand>[0], ...rawArgs: string[]) {
  vi.mocked(cliOutput).mockClear();
  await runCommand(command, { rawArgs });
  return vi.mocked(cliOutput).mock.calls.at(-1)?.[0];
}
const update = (...args: string[]) => cli(updateCommand, 'T001', ...args);
const lead = () => cli(sessionCommand, 'board', '--lead', '--no-mbx');
const resume = () => cli(resumeCommand, '--board', '--no-mbx', '--no-prs', '--no-git-page');
/** What a bare `cleo resume` leads with. */
const view = () => cli(resumeCommand, '--no-mbx', '--no-prs');
const link = (headSha: string) =>
  linkTaskPr(
    env.tempDir,
    { taskId: 'T002', prNumber: 317 },
    { readPr: async () => ({ headSha, state: 'OPEN', ciState: 'success' }) },
  );
const handoff = {
  success: true,
  data: { prNumber: 317, savedNextAction: action, blockers },
};

function livePr(number: number, headRefOid: string) {
  const nodes = [{ number, headRefOid }];
  const pullRequests = { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes };
  return JSON.stringify({ data: { repository: { id: 'repo', pullRequests } } });
}

function writeManifest(...extraRoots: string[]) {
  const projectId = 'handoff-note-project';
  writeFileSync(
    join(env.cleoDir, 'project.json'),
    formatProjectManifest({
      schemaVersion: 1,
      id: projectId,
      name: 'Handoff fixture',
      resumeAnchors: {
        schemaVersion: 1,
        projectId,
        rootTaskIds: ['T001', 'T002', ...extraRoots],
        continuation: { kind: 'task', id: 'T001' },
        source: { kind: 'task', id: 'T002' },
      },
    }),
  );
  writeFileSync(join(env.cleoDir, 'project-info.json'), JSON.stringify({ projectId }));
}

beforeEach(async () => {
  vi.clearAllMocks();
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_PROJECT_ROOT', env.tempDir);
  vi.stubEnv('CLEO_ROOT', env.tempDir);
  vi.stubEnv('CLEO_IDENTITY_SEED', 'ab'.repeat(32));
  vi.stubEnv('CLEO_SESSION_GRADE', 'true');
  const head = 'a3'.repeat(20);
  const gh = vi.spyOn(mergeTrain, 'runMergeTrainGh').mockResolvedValue(livePr(317, head));
  resetCliDispatcher();
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
  writeManifest();
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Continuation' },
    { id: 'T002', title: 'Queue root' },
  ]);
  await link(head);
  expect(
    await update(
      '--checkpoint-pr',
      '317',
      '--note',
      action,
      ...blockers.flatMap((hold) => ['--blocker', hold]),
    ),
  ).toMatchObject({ handoff: 'saved' });
  expect(gh).toHaveBeenCalledTimes(1);
  expect(await lead()).toMatchObject({ handoff });
});
afterEach(async () => {
  vi.useRealTimers();
  resetCliDispatcher();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

const latest = {
  board: async () =>
    ((await resume()) as BoardReply).summary.projectAnchors.continuation?.latestNote,
  briefing: async () =>
    ((await cli(briefingCommand)) as { resume: BoardReply['summary'] }).resume.projectAnchors
      .continuation?.latestNote,
};
type BoardReply = { summary: { projectAnchors: ResumeProjectAnchors } };

const immediate =
  'NEXT ACTION: merge #3372 when every shard is green and the lane records the T4594 AC1 verdict.';
const queueText =
  '#3366 at cd5598b4 (delta SAFE, T4534 AC1 pending), #3373 (fix eb7ce374 held unpushed), #3374 (CI rerun owed).';
const constraints = 'Keep the release paused until the owner confirms. No deploy.';
const withQueue = `${immediate} Queue after it: ${queueText} Holds: ${constraints}`;

async function seedLegacyDirection(savedNextAction: string) {
  const note = JSON.stringify({
    leadHandoff: {
      ...handoff.data,
      sourceTaskIds: ['T001', 'T002'],
      receiptId: 'Ref-0001',
      revisionSha: 'a3'.repeat(20),
      savedNextAction,
    },
  });
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Continuation', notes: [note, 'Later progress'] },
  ]);
  return note;
}

it.each([
  'reader',
  'CLI',
  'MCP',
])('T15816 hides confirmation from a live lead observer on the %s board', async (surface) => {
  const text = 'Review #431.';
  await seedLegacyDirection(text);
  const mbx = await import('../../../../../core/src/orchestrate/agentmbx.js');
  vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
  vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
    missing: false,
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify({
      key: 'handoff-note-project',
      state: 'live',
      epoch: 1,
      evidence: null,
      head: {
        agent: 'lead',
        host: 'box',
        exp: '2099-01-01T00:00:00Z',
        kind: 'owner',
        authority: 'owner',
      },
      liveness: {
        state: 'active',
        authoritative: true,
        scope: 'native',
        heartbeat_age_s: 1,
        stale_after_s: 600,
        session: { session_id: 'incumbent-session' },
      },
    }),
  }));
  const board =
    surface === 'reader'
      ? await readResumeLead(env.tempDir)
      : surface === 'CLI'
        ? await cli(sessionCommand, 'board', '--lead', '--mbx')
        : await viaMcp('lead', true, false);
  expect(board).toMatchObject({
    incumbent: { state: 'live' },
    leadTransfer: { authorized: false },
    status: 'unconfirmed',
    ambiguousDirection: { text, boundPr: 317, namedPrs: [431] },
  });
  expect(board).not.toHaveProperty('ambiguousDirection.confirmCommand');
  expect(JSON.stringify(board)).not.toContain('--confirm-direction');
  if (surface === 'reader') {
    const { TERMINAL_KEY_SOURCES } = await import(
      '../../../../../core/src/sessions/terminal-identity.js'
    );
    for (const { kind, envVar } of TERMINAL_KEY_SOURCES)
      if (kind === 'provider') vi.stubEnv(envVar, undefined);
    vi.stubEnv('CODEX_THREAD_ID', 'incumbent-session');
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    vi.stubEnv('CLEO_AGENT_ID', 'lead');
    expect((await readResumeLead(env.tempDir)).ambiguousDirection?.confirmCommand).toContain(
      '--confirm-direction',
    );
  }
});

it('T15816 pages a 9 KB legacy direction on both boards and both resume surfaces', async () => {
  const text = 'Review #431. ' + 'Δ'.repeat(4500);
  const note = await seedLegacyDirection(text);
  const read = 'cleo show T001 --recent-notes 1 --before-note 1 --field /data/task/notePage';
  const current = (await view()) as ResumeLeadView;
  for (const result of [
    current,
    await lead(),
    await viaMcp('lead', false, false),
    await viaMcp('resume', false, false),
  ]) {
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
    expect(result).toMatchObject({
      status: 'unconfirmed',
      ambiguousDirection: {
        text: expect.stringMatching(/^Review #431\. Δ+…$/u),
        clipped: true,
        read,
        boundPr: 317,
        namedPrs: [431],
      },
    });
    expect(result).not.toHaveProperty('savedNextAction');
    expect(result).not.toHaveProperty('handoff.data');
    expect(JSON.stringify(result)).not.toContain(text);
  }
  expect(current.budget.bytes).toBeLessThanOrEqual(current.budget.limitBytes);
  expect(
    await taskShowOperation(env.tempDir, { taskId: 'T001', recentNotes: 1, beforeNote: 1 }),
  ).toMatchObject({
    data: { task: { notePage: { items: [note] } } },
  });
  await expect(
    updateTask(
      { taskId: 'T001', checkpointPr: 317, confirmDirection: hash('sha256', note, 'hex') },
      env.tempDir,
    ),
  ).rejects.toMatchObject({
    codeName: 'E_CHECKPOINT_TOO_LARGE',
    fix: expect.stringContaining(read),
  });
});

async function mcp(tool: string, params: Record<string, unknown>) {
  const gateway = createGatewayHandler({ handlers: new Map([['session', new SessionHandler()]]) });
  const reply = await callTool(gateway, tool, params);
  return JSON.parse(reply.content[0]!.text).data;
}

const viaMcp = (mode: 'lead' | 'resume', mbx = false, prs = true) =>
  mcp('cleo_session_board', { [mode]: true, mbx, prs });

it('T15816 separates the action, ordered queue and constraints before validating and binding the note', async () => {
  const headSha = 'ab'.repeat(20);
  vi.mocked(mergeTrain.runMergeTrainGh).mockResolvedValue(livePr(3372, headSha));
  await linkTaskPr(
    env.tempDir,
    { taskId: 'T002', prNumber: 3372 },
    {
      readPr: async () => ({ headSha, state: 'OPEN', ciState: 'success' }),
    },
  );
  const save = (note: string) =>
    update('--checkpoint-pr', '3372', '--note', note, '--blocker', 'Review pending');
  expect(await save(withQueue)).toMatchObject({ handoff: 'replaced' });
  const fields = {
    savedNextAction: immediate,
    nextQueue: [
      {
        prNumber: 3366,
        head: 'cd5598b4',
        text: '#3366 at cd5598b4 (delta SAFE, T4534 AC1 pending), ',
      },
      { prNumber: 3373, head: 'eb7ce374', text: '#3373 (fix eb7ce374 held unpushed), ' },
      { prNumber: 3374, text: '#3374 (CI rerun owed).' },
    ],
    blockers: ['Review pending', constraints],
  };
  expect(await lead()).toMatchObject({ handoff: { success: true, data: fields } });
  expect(await view()).toMatchObject({ status: 'checked', ...fields });
  await expect(save(withQueue.replace('#3372', '#3373'))).rejects.toThrow('process.exit(6)');
  expect(await view()).toMatchObject(fields);
  const task = await env.accessor.loadSingleTask('T001');
  if (!task?.notes) throw new Error('Missing fixture checkpoint');
  await env.accessor.upsertSingleTask({
    ...task,
    notes: task.notes.map((s) => s.replace('delta SAFE', 'changed')),
  });
  expect(await lead()).toMatchObject({
    handoff: { success: false, error: { message: 'Checkpoint source changed.' } },
  });
});

// Redacted Axiom token shapes. The old receipt covered the unsplit direction, including whitespace.
it.each([
  {
    index: 128,
    boundPr: 3366,
    namedPrs: [],
    text:
      'Run 12345678901. NEXT ACTION: when that run is green (watch foo/bar-ambiguity and v1/items partner-variants) deploy b7ebed51'.padEnd(
        1900,
        ' ',
      ) + 'Δ\n',
  },
  {
    index: 130,
    boundPr: 3366,
    namedPrs: [3373, 3372, 3366, 3374, 3375],
    text: 'NEXT ACTION: merge #3373 at e6e427b4 first when every shard is green. Then #3372 (head 6b0dece3, held), #3366, #3374, #3375'.padEnd(
      736,
      ' ',
    ),
  },
  {
    index: 134,
    boundPr: 3372,
    namedPrs: [3372, 3366, 3373, 3374],
    text: withQueue.padEnd(788, ' '),
  },
  { index: 135, boundPr: 3372, namedPrs: [3372], text: immediate },
  { index: 204, boundPr: 3366, namedPrs: [3373], text: 'Review PR #3373 next.' },
])('T15816 restores /$index through the CLI, MCP and the receipt reader', async ({
  index,
  boundPr,
  namedPrs,
  text,
}) => {
  const heads = [3366, 3372, 3373, 3374, 3375].map((number, i) => ({
    number,
    headRefOid: String(i + 1).repeat(40),
  }));
  const head = heads.find((row) => row.number === boundPr)!.headRefOid;
  const queue = JSON.stringify({
    openPRs: heads.map(({ number, headRefOid }) => ({ number, head: headRefOid })),
  });
  const receipt = await linkTaskPr(
    env.tempDir,
    { taskId: 'T002', prNumber: boundPr },
    {
      readPr: async () => ({ headSha: head, state: 'OPEN', ciState: 'success' }),
    },
  );
  const later = '2026-12-20 10:00:00 UTC: Verify PR #3373 first. ' + 'x'.repeat(8600);
  if (index === 204) {
    writeManifest('T003');
    await seedTasks(env.accessor, [{ id: 'T003', title: 'Project', notes: ['Earlier', later] }]);
  }
  const manifest = readProjectResumeAnchors(env.tempDir, 'handoff-note-project').sha256!;
  const sourceTaskIds = ['T001', 'T002'];
  const leadHandoff = {
    sourceTaskIds,
    prNumber: boundPr,
    revisionSha: head,
    receiptId: receipt.id,
    blockers,
    savedNextAction: text,
  };
  const queueDigest = hash(
    'sha256',
    JSON.stringify([
      manifest,
      sourceTaskIds,
      queue,
      receipt.id,
      head,
      receipt.ciState,
      text,
      blockers,
    ]),
    'hex',
  );
  const note = '2026-12-19 15:56:00 UTC: ' + JSON.stringify({ leadHandoff, queueDigest });
  const stop = 'STOP: no release';
  const hold = 'HOLD: no takeover';
  await seedTasks(env.accessor, [
    {
      id: 'T002',
      title: 'Queue root',
      notes: ['2026-12-18 10:00:00 UTC: ' + stop, '2026-12-18 11:00:00 UTC: ' + hold, queue],
    },
    {
      id: 'T001',
      title: 'Continuation',
      notes: [...Array.from({ length: index - 1 }, () => 'Progress'), note],
    },
  ]);
  const repository = {
    id: 'fixture',
    ['p' + boundPr]: { number: boundPr, state: 'OPEN' },
    pullRequests: { totalCount: heads.length, pageInfo: { hasNextPage: false }, nodes: heads },
  };
  vi.mocked(mergeTrain.runMergeTrainGh).mockResolvedValue(JSON.stringify({ data: { repository } }));
  const checked = await readLeadHandoff(
    'T001',
    new Map([
      ['T001', note],
      ['T002', queue],
    ]),
    env.tempDir,
    manifest,
  );
  const current = (await cli(resumeCommand, '--no-mbx')) as ResumeLeadView;
  const resumed = await viaMcp('resume');
  for (const result of [current, resumed]) {
    expect(result).toMatchObject({
      holds: [{ text: hold }, { text: stop }],
      blockers,
      prs: { heads },
      transferAuthorized: false,
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(result.budget.limitBytes);
  }
  if (index === 135) {
    expect(checked).toMatchObject({ success: true, data: leadHandoff });
    // An older hold stands on T002, so the action is never called checked (T15717 AC2).
    for (const result of [current, resumed])
      expect(result).toMatchObject({ status: 'partial', savedNextAction: text });
    return;
  }
  const ambiguousDirection = {
    text,
    boundPr,
    boundHead: head,
    namedPrs,
    confirmCommand: expect.stringMatching(
      /^cleo update T001 --checkpoint-pr \d+ --confirm-direction [a-f0-9]{64}$/,
    ),
  };
  expect(checked).toMatchObject({
    success: false,
    status: 'unconfirmed',
    historicalBlockers: blockers,
    ambiguousDirection,
  });
  const boards = [
    await cli(sessionCommand, 'board', '--lead', '--prs', '--no-mbx'),
    await viaMcp('lead'),
  ];
  for (const result of boards) {
    expect(result).toMatchObject({
      historicalBlockers: blockers,
      openPrHeads: heads,
      holds: { notes: [{ text: hold }, { text: stop }] },
      recheckCursor: null,
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
  }
  if (index === 204) {
    // T16283: both PRs remain open. The newer note is evidence, never an automatic action.
    const next = 'cleo show T003 --recent-notes 1 --before-note 2 --field /data/task/notePage';
    for (const result of [current, resumed, ...boards]) {
      expect(result).toMatchObject({
        status: 'unconfirmed',
        ambiguousDirection: { text, boundPr },
      });
      expect(result).not.toHaveProperty('ambiguousDirection.confirmCommand');
      expect(result).not.toHaveProperty('savedNextAction');
      expect(JSON.stringify(result)).not.toContain('Name only PR #3366');
      expect(JSON.stringify(result)).toContain(next);
    }
    expect(
      await taskShowOperation(env.tempDir, { taskId: 'T003', recentNotes: 1, beforeNote: 2 }),
    ).toMatchObject({ data: { task: { notePage: { items: [later] } } } });
    return;
  }
  for (const result of [current, resumed, ...boards]) {
    expect(result).toMatchObject({ status: 'unconfirmed', ambiguousDirection });
    expect(result).not.toHaveProperty('savedNextAction');
    expect(result).not.toHaveProperty('handoff.data');
  }
  if (index === 130) {
    expect(current.ambiguousDirection?.queue).toMatchObject([
      { prNumber: 3373, head: 'e6e427b4' },
      { prNumber: 3372, head: '6b0dece3' },
      { prNumber: 3366 },
      { prNumber: 3374 },
      { prNumber: 3375 },
    ]);
  }
  if (index === 134)
    expect(current.ambiguousDirection).toMatchObject({
      actionText: immediate,
      queue: [
        { prNumber: 3366, head: 'cd5598b4' },
        { prNumber: 3373, head: 'eb7ce374' },
        { prNumber: 3374 },
      ],
      constraints: [constraints],
    });
  const confirm = current.ambiguousDirection?.confirmCommand?.split(' ').slice(3);
  if (!confirm) throw new Error('Missing confirmation command');
  expect(await update(...confirm)).toMatchObject({ handoff: 'replaced' });
  expect(await view()).toMatchObject({
    savedNextAction: `Review PR #${boundPr} against the saved direction and all holds.`,
    blockers: expect.arrayContaining([...blockers, hold, stop, text]),
    checkpoint: { pr: { number: boundPr } },
  });
  await expect(update(...confirm)).rejects.toThrow('process.exit(6)');
});

it('refuses a handoff saved offline until its PR head is checked (T15814)', async () => {
  vi.mocked(mergeTrain.runMergeTrainGh).mockRejectedValue(new Error('offline'));
  expect(await update('--checkpoint-pr', '317', '--note', action)).toMatchObject({
    handoff: 'replaced',
  });
  expect(await lead()).toMatchObject({
    handoff: {
      success: false,
      error: {
        message: 'PR heads were unverified at save time.',
        fix: expect.stringContaining('cleo session board --lead --prs'),
      },
    },
  });
  expect(await view()).toMatchObject({ status: 'unconfirmed', savedNextAction: action });
});

const boardReads: [string, () => Promise<unknown>][] = [
  ['board', lead],
  ['board --prs', () => cli(sessionCommand, 'board', '--lead', '--no-mbx', '--prs')],
  ['resume', () => cli(resumeCommand, '--no-mbx')],
  ['resume --no-prs', view],
  ['MCP board', () => viaMcp('lead', false, false)],
  ['MCP board prs', () => viaMcp('lead')],
  ['MCP resume', () => viaMcp('resume')],
  ['MCP resume no prs', () => viaMcp('resume', false, false)],
];
const full = ['--board', '--no-mbx', '--no-prs', '--no-git-page'];
const noteReads: [string, () => Promise<unknown>][] = [
  ['briefing', () => cli(briefingCommand)],
  ['briefing --full', () => cli(briefingCommand, '--full')],
  ['resume --board', resume],
  ['resume --compact', () => cli(resumeCommand, ...full, '--compact')],
  ['MCP briefing', () => mcp('cleo_session_briefing_show', {})],
  ['MCP full board', () => mcp('cleo_session_board', { mbx: false, prs: false })],
];
type Board = Partial<{
  handoff: { success: boolean; error?: { message: string; fix?: string } };
  statusReason: string;
  handoffState: string;
  status: string;
  recheckCursor: string | null;
  cursor: string | null;
  holds: { text: string }[] | { notes: { text: string }[] };
}>;
type NoteReply = Partial<Record<'resume' | 'summary', BoardReply['summary']>>;
const noteOf = (reply: unknown) => {
  const { resume: brief, summary } = reply as NoteReply;
  return (brief ?? summary)?.projectAnchors.continuation?.latestNote;
};

type OldHandoff = {
  name: string;
  text: string;
  /** GitHub at the read. #317 is the bound PR, every other PR in the text has merged. */
  own?: 'OPEN' | 'MERGED' | 'CLOSED' | 'moved' | 'unreadable';
  kind?: 'task';
  queueNote?: true;
  digest?: false;
  /** What a live read names. */
  says?: string;
};
const merge = (target: string) => `Merge ${target} after its review.`;
const openText = 'PR #317 is open; the rest of this older handoff is not checked.';

it.each<OldHandoff>([
  { name: 'its open PR', text: merge('PR #317'), says: openText },
  { name: 'its merged PR', text: merge('PR #317'), own: 'MERGED', says: 'matches #317' },
  { name: 'its closed PR', text: merge('PR #317'), own: 'CLOSED', says: 'matches #317' },
  { name: 'its moved PR', text: merge('PR #317'), own: 'moved', says: 'PR head moved.' },
  { name: 'a PR GitHub cannot show', text: merge('PR #317'), own: 'unreadable' },
  { name: 'no PR', text: 'Continue the review', says: openText },
  { name: 'another merged PR', text: merge('PR #301'), says: 'matches #301' },
  { name: 'two merged PRs', text: merge('PR #301, then PR #302'), says: 'matches #301, #302' },
  { name: 'its open PR, a merged one and a done task', text: merge('PR #317 and #301 for T004') },
  { name: 'PRs without a sign', text: merge('PRs 301 and 302') },
  { name: 'a repository', text: merge('owner/repo#301') },
  { name: 'a URL', text: merge('https://github.com/owner/repo/pull/301') },
  { name: 'a quoted PR', text: 'The owner said "merge 301 first". Continue.' },
  { name: 'two merged PRs beside a queue note', text: merge('PR #301 and #302'), queueNote: true },
  {
    name: 'its merged PR beside a queue note',
    text: merge('PR #317'),
    own: 'MERGED',
    queueNote: true,
  },
  { name: 'a merged PR for a task', text: merge('PR #301'), kind: 'task' },
  {
    name: 'no PR for a task',
    text: 'Continue the audit',
    kind: 'task',
    says: 'older handoff is not',
  },
  { name: 'merged PRs, without a digest', text: merge('PR #301 and #302'), digest: false },
])('T15980 never calls a .19 handoff naming $name current, on any surface', async ({
  text,
  own = 'OPEN',
  kind,
  queueNote,
  digest = true,
  says,
}) => {
  const headSha = 'a3'.repeat(20);
  const heads = [
    { number: 317, headRefOid: headSha },
    { number: 318, headRefOid: 'b4'.repeat(20) },
  ];
  const github = (state: typeof own) => {
    const gh = vi.mocked(mergeTrain.runMergeTrainGh);
    if (state === 'unreadable') return gh.mockRejectedValue(new Error('offline'));
    const closed = state === 'MERGED' || state === 'CLOSED';
    const nodes = heads
      .filter(({ number }) => !kind && !(closed && number === 317))
      .map((row, i) => (i || state !== 'moved' ? row : { ...row, headRefOid: 'c5'.repeat(20) }));
    const repository = {
      id: 'repo',
      p317: { number: 317, state: closed ? state : 'OPEN' },
      p301: { number: 301, state: 'MERGED' },
      p302: { number: 302, state: 'MERGED' },
      pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
    };
    return gh.mockResolvedValue(JSON.stringify({ data: { repository } }));
  };
  github('OPEN');
  const openPRs = heads.map(({ number, headRefOid }) => ({ number, head: headRefOid }));
  const queue = queueNote ? JSON.stringify({ openPRs }) : 'Queue progress';
  await seedTasks(env.accessor, [
    { id: 'T002', title: 'Queue root', notes: [queue] },
    { id: 'T003', title: 'Audit', updatedAt: '2026-12-19T10:00:00.000Z' },
    { id: 'T004', title: 'Finished', status: 'done' },
  ]);
  const target = kind ? ['--checkpoint-task', 'T003'] : ['--checkpoint-pr', '317'];
  const first = kind ? 'Continue the audit' : action;
  expect(await update(...target, '--note', first)).toMatchObject({ handoff: 'replaced' });
  // The counter-check: a handoff saved by this version stays current.
  for (const [name, read] of boardReads) {
    const board = (await read()) as Board;
    expect([name, board.handoff?.success ?? board.status === 'checked']).toEqual([name, true]);
  }
  for (const [name, read] of noteReads)
    expect([name, noteOf(await read())?.handoffState]).toEqual([name, 'current']);

  const task = await env.accessor.loadSingleTask('T001');
  const saved = parseLeadCheckpointNote(task?.notes?.at(-1) ?? '')?.leadHandoff;
  if (!saved) throw new Error('Missing fixture checkpoint');
  const { savedNextAction: _action, blockers: _blockers, ...current } = saved;
  const { savedPrQueue: _queue, ...identity } = { savedPrQueue: undefined, ...current };
  const receipt = await link(headSha);
  const manifest = readProjectResumeAnchors(env.tempDir, 'handoff-note-project').sha256;
  const evidence =
    'kind' in saved
      ? ['task', saved.sourceTaskIds, saved.taskStatus, saved.taskUpdatedAt, null, null]
      : [saved.sourceTaskIds, queue, receipt.id, headSha, receipt.ciState];
  if (!('kind' in saved)) Object.assign(identity, { receiptId: receipt.id });
  github(own);
  const holds = ['STOP: no release', 'HOLD: no takeover'];
  for (const blockers of [['Review pending'], holds]) {
    const leadHandoff = { ...identity, blockers, savedNextAction: text };
    const queueDigest = hash(
      'sha256',
      JSON.stringify([manifest, ...evidence, text, blockers]),
      'hex',
    );
    // 2026.12.19 wrote these two fields and nothing else.
    const note = JSON.stringify({ leadHandoff, ...(digest && { queueDigest }) });
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Continuation', notes: ['2026-12-19 15:56:00 UTC: ' + note] },
    ]);
    const held = blockers === holds;
    for (const [name, read] of boardReads) {
      const board = (await read()) as Board;
      const accepted = board.handoff?.success === true || board.status === 'checked';
      expect([name, accepted, board.handoffState]).not.toContain('current');
      expect([name, accepted]).toEqual([name, false]);
      const reason =
        board.statusReason ?? `${board.handoff?.error?.message} ${board.handoff?.error?.fix}`;
      if (held) {
        const shown = Array.isArray(board.holds) ? board.holds : board.holds?.notes;
        expect([name, shown?.map((hold) => hold.text).sort()]).toEqual([name, [...holds].sort()]);
        continue;
      }
      if (digest) expect([name, board.recheckCursor ?? board.cursor ?? null]).toEqual([name, null]);
      const live = /--prs|board prs|^(MCP )?resume$/.test(name);
      if (live && says) expect([name, reason]).toEqual([name, expect.stringContaining(says)]);
      if (live && says?.includes('older'))
        expect(reason).toContain(
          `reading the root notes: cleo update T001 ${target.join(' ')} --note "<action>"`,
        );
      // Without a live read, the reason is true and names the one command that checks it.
      if (!live && /#317|^Continue/.test(text) && !text.includes('301'))
        expect([name, reason]).toEqual([
          name,
          'Saved by an older version, PR heads not checked. ' +
            'Run cleo session board --lead --prs to check the saved heads.',
        ]);
    }
    for (const [name, read] of noteReads) {
      const latestNote = noteOf(await read());
      const state = held ? 'held' : digest ? undefined : 'drifted';
      expect([name, latestNote?.handoffState]).toEqual([name, state]);
      expect(latestNote?.text).toMatch(
        held
          ? /^Held by /
          : digest
            ? /^Saved by an older version, PR heads not checked: /
            : /^Drifted, verify /,
      );
      expect(latestNote?.reportedBlockers).toEqual(blockers);
      expect(latestNote?.lead).toEqual({
        cli: `cleo session board --lead${digest ? ' --prs' : ''}`,
        mcp: 'cleo_session_board',
        params: { lead: true, ...(digest && { prs: true }) },
      });
      if (held)
        expect(latestNote?.holds?.notes.map((hold) => hold.text).sort()).toEqual([...holds].sort());
    }
  }
}, 60_000);

it('keeps the handoff on every surface after plain notes', async () => {
  const before = (await lead()) as { handoff: unknown };
  for (const note of ['Waiting for the second reviewer', 'Rebased, tests rerun']) {
    expect(await update('--note', note)).toMatchObject({ changes: ['notes'], handoff: 'kept' });
    const board = (await lead()) as { handoff: unknown };
    expect(board.handoff).toEqual(before.handoff);
    expect(board).toMatchObject({
      handoffState: 'current',
      leadTransfer: { authorized: false, reviewHoldsOn: expect.arrayContaining(['T001']) },
    });
    // Later notes are shown beside the handoff, never dropped.
    expect(JSON.stringify(board)).toContain('Waiting for the second reviewer');
  }
  expect(await view()).toMatchObject({ savedNextAction: action, status: 'checked', blockers });
  await update('--note', 'x'.repeat(20000));
  expect(await lead()).toMatchObject({ handoff });

  await update('--note', 'Newest status');
  for (const read of [latest.board, latest.briefing]) {
    expect(await read()).toMatchObject({
      text: expect.stringContaining(action),
      handoffState: 'current',
      reportedBlockers: blockers,
      laterNote: { count: 4, text: 'Newest status' },
    });
  }
});

it.each([
  ['HOLD', 'HOLD: wait for legal, do not merge 317'],
  ['STOP', '**STOP** do not merge 317'],
])(
  'a later %s outranks the saved action on every surface until the lead retires it',
  async (_, hold) => {
    await update('--note', hold);
    const plain = ['Rebased, tests rerun', ...Array.from({ length: 25 }, (_, i) => `Status ${i}`)];
    for (const [index, note] of [undefined, ...plain].entries()) {
      if (note !== undefined) await update('--note', note);
      // The first notes and the last one cover every page shape.
      if (index > 2 && index < plain.length) continue;
      const board = (await lead()) as object;
      expect(board).toMatchObject({
        holds: { total: 1, notes: [{ taskId: 'T001', beforeNote: 2, text: hold }] },
        handoffState: 'held',
        handoff: { success: false, error: { message: 'Held by a STOP or HOLD note.' } },
        leadTransfer: { authorized: false, next: expect.stringMatching(/^Held\. /) },
      });
      expect(Object.keys(board)[0]).toBe('holds');
      expect(JSON.stringify(board)).not.toContain('Quote action');
      for (const read of [latest.board, latest.briefing]) {
        const note = await read();
        expect(note).toMatchObject({ handoffState: 'held', holds: { total: 1 } });
        expect(note?.text.startsWith(`Held by T001: ${hold} `)).toBe(true);
        expect(note?.text).toContain('Do not follow: PR #317');
        expect(note?.text).not.toMatch(/Drifted|Unverified/);
      }
    }
    // This caller is not a verified lead, so its new handoff retires nothing (T15717).
    // task-note-holds.test.ts covers the lead's own save and the retire command.
    expect(await update('--checkpoint-pr', '317', '--note', action)).toMatchObject({
      handoff: 'replaced',
    });
    const board = await lead();
    expect(board).toMatchObject({ handoffState: 'held', holds: { total: 1 } });
  },
  60_000,
);

it.each([
  ['blocker', 'HOLD: do not merge', ['--note', action, '--blocker', 'HOLD: do not merge']],
  ['own note', 'HOLD: do not merge', ['--note', 'HOLD: do not merge']],
  ['numbered blocker', '1) HOLD', ['--note', action, '--blocker', '1) HOLD']],
  ['keycap blocker', '1️⃣ HOLD', ['--note', action, '--blocker', '1️⃣ HOLD']],
])('a hold in the checkpoint %s holds it on every surface', async (_, text, flags) => {
  await update('--checkpoint-pr', '317', ...flags);
  expect(await lead()).toMatchObject({
    handoffState: 'held',
    holds: { total: 1, notes: [{ taskId: 'T001', beforeNote: 2, text }] },
    handoff: { success: false },
    leadTransfer: { authorized: false, next: expect.stringMatching(/^Held\. /) },
  });
  const resumed = (await view()) as { status: string; holds: { text: string }[] };
  expect(resumed.status).not.toBe('checked');
  expect(resumed.holds.map((hold) => hold.text)).toEqual([text]);
  for (const read of [latest.board, latest.briefing]) {
    const note = await read();
    expect(note).toMatchObject({ handoffState: 'held', holds: { total: 1 } });
    expect(note?.text.startsWith(`Held by T001: ${text} `)).toBe(true);
  }
});

it('leaves ordinary blockers and notes that mention a hold or stop current', async () => {
  await update('--checkpoint-pr', '317', '--note', action, '--blocker', 'Hold music fixed');
  await update('--note', 'Stop-gap applied');
  expect(await lead()).toMatchObject({ handoffState: 'current', handoff: { success: true } });
});

it('orders a STOP on another root by its position, not by the second it was written', async () => {
  // Every write below carries the same stamp.
  vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
  const stop = (text: string) => cli(updateCommand, 'T002', '--note', text);
  await stop('STOP: old, already settled');
  await update('--checkpoint-pr', '317', '--note', action);
  // The older one still stands beside the action, but does not refuse it (T15717).
  expect(await lead()).toMatchObject({
    handoffState: 'partial',
    standingHolds: { total: 1, notes: [{ taskId: 'T002', beforeNote: 1 }] },
    handoff: { success: true },
  });

  await stop('STOP: do not merge');
  const holds = {
    total: 1,
    notes: [{ taskId: 'T002', beforeNote: 2, text: 'STOP: do not merge' }],
  };
  expect(await lead()).toMatchObject({ handoffState: 'held', holds, handoff: { success: false } });
  for (const read of [latest.board, latest.briefing])
    expect(await read()).toMatchObject({ handoffState: 'held', holds });
});

it('reports a retired handoff when the same update starts the task', async () => {
  expect(await update('--status', 'active', '--retire-handoff', '--reason', 'Done')).toMatchObject({
    changes: ['notes', 'status'],
    handoff: 'retired',
  });
  expect(await lead()).toMatchObject({
    handoff: { success: false, error: { message: 'No typed handoff.' } },
  });
});

it('replaces or retires the handoff only with an explicit flag and says so', async () => {
  for (const forged of ['{"leadHandoff":null}', '{"leadHandoff":{"prNumber":1}}']) {
    await expect(update('--note', forged)).rejects.toThrow('process.exit(6)');
  }
  expect(await lead()).toMatchObject({ handoff });

  expect(await update('--checkpoint-pr', '317', '--note', 'Wait')).toMatchObject({
    handoff: 'replaced',
  });
  await update('--note', 'Plain');
  expect(await lead()).toMatchObject({
    handoff: { success: true, data: { savedNextAction: 'Wait', blockers: [] } },
  });

  expect(await update('--retire-handoff', '--reason', 'Done', '--note', 'Merged')).toMatchObject({
    handoff: 'retired',
  });
  expect(await lead()).toMatchObject({
    handoff: { success: false, error: { message: 'No typed handoff.' } },
  });
  await update('--note', 'Plain after retiring');
  expect(await lead()).toMatchObject({ handoff: { success: false } });
  await expect(update('--retire-handoff', '--reason', 'Done')).rejects.toThrow('process.exit(6)');
});

it.each([
  ['PR head', () => link('b4'.repeat(20))],
  ['other root note', () => cli(updateCommand, 'T002', '--note', 'New queue order')],
])('shows a handoff as drifted, never hidden, after a changed %s', async (_label, change) => {
  await update('--note', 'Later note');
  await change();
  const board = await lead();
  expect(board).toMatchObject({ handoffState: 'drifted', handoff: { success: false } });
  expect(JSON.stringify(board)).toContain(action);
  expect(await resume()).toMatchObject({
    summary: {
      projectAnchors: {
        continuation: {
          latestNote: {
            handoffState: 'drifted',
            text: expect.stringMatching(/^Drifted, verify before acting: PR #317/),
            reportedBlockers: blockers,
            laterNote: { count: 1, text: 'Later note' },
          },
        },
      },
    },
  });
  await update('--note', 'STOP the release');
  for (const read of [latest.board, latest.briefing]) {
    expect(await read()).toMatchObject({
      handoffState: 'held',
      text: expect.stringContaining('Drifted, do not follow: PR #317'),
    });
  }
});
