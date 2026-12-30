/**
 * A dense project or a moved PR never takes the saved handoff away (T15916): size shortens
 * notes, stale evidence is marked, and only a missing or foreign record is refused.
 */
import { hash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ResumeLeadView, Session, Task } from '@cleocode/contracts';
import { formatProjectManifest, WORKTREE_AUTO_REMOVED_FILE } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readProjectResumeAnchors } from '../../project-info.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import {
  addLeadDirective,
  listLeadDirectives,
  listStandingInstructions,
  retireLeadDirective,
} from '../../store/lead-directives.js';
import { bindTerminalToSession, resolveBoundSessionId } from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import * as train from '../../tasks/merge-train.js';
import { latestPrLinks, linkTaskPr } from '../../tasks/pr-link.js';
import { taskShowOperation } from '../../tasks/show.js';
import { updateTask } from '../../tasks/update.js';
import { parseLeadCheckpointNote } from '../handoff-note.js';
import { computeLeadContinuity, computeResumeSummary, readResumeLead } from '../resume-board.js';

const PROJECT = 'dense-lead-project';
const AT = '2026-12-01T00:00:00.000Z';
const QUEUE = 'Queue root';
const ACTION = 'Merge PR #334 after its review, then dispatch T5.';
const STOP = 'STOP: keep the release tag unpushed until QA signs off.';
const ROOTS = Array.from({ length: 8 }, (_, i) => `T${i + 1}`);
const BLOCKERS = Array.from(
  { length: 15 },
  (_, i) => `Waiting for item ${i + 1} on T${(i % 8) + 1}: no approval for the current head yet Δ`,
);
const PRS = [334, 335, 336];
const HEADS = PRS.map((n) => String(n % 10).repeat(40));
const MOVED = PRS.map((n) => 'abc'[n - 334]!.repeat(40));
const CONFIG = {
  enforcement: { session: { requiredForMutate: false } },
  lifecycle: { mode: 'off' },
  verification: { enabled: false },
};
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

let root: string;

const note = (id: string, ...notes: string[]) =>
  getNativeTasksDb(root)!
    .prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
    .run(JSON.stringify(notes), id);

const github = (heads: readonly string[], states: Record<number, string> = {}) => {
  const nodes = heads.flatMap((headRefOid, i) =>
    states[334 + i] ? [] : [{ number: 334 + i, headRefOid }],
  );
  return vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
    JSON.stringify({
      data: {
        repository: {
          id: 'repo',
          p334: { number: 334, state: states[334] ?? 'OPEN' },
          pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
        },
      },
    }),
  );
};

const anchors = (rootTaskIds: string[]) =>
  writeFile(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({
      schemaVersion: 1,
      id: PROJECT,
      name: 'Dense fixture',
      resumeAnchors: {
        schemaVersion: 1,
        projectId: PROJECT,
        rootTaskIds,
        continuation: { kind: 'task', id: 'T1' },
        source: { kind: 'task', id: 'T2' },
      },
    }),
  );

const save = async (blockers = BLOCKERS, heads = HEADS) => {
  github(heads);
  note('T1');
  await updateTask(
    { taskId: 'T1', notes: ACTION, checkpointPr: 334, checkpointBlockers: blockers },
    root,
  );
};

/** `size` JSON bytes of prose on six roots, with a STOP in the middle of one. */
const fill = (size: number, char: string) => {
  const text = char.repeat(Math.ceil(size / 2 / (bytes(char) - 2)));
  for (const id of ROOTS.slice(2)) note(id, `Status of ${id}\n${text}\n${text}`);
  note('T5', `Status of T5\n${text}\n${STOP}\n${text}`);
};

const board = () => readResumeLead(root, false, true);
const resume = () => computeLeadContinuity(root, { mbx: false, prs: true });

beforeEach(async () => {
  for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CLEO_SESSION_ID', 'CLEO_AGENT_ID'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
  root = await mkdtemp(join(tmpdir(), 'cleo-t15916-'));
  await mkdir(join(root, '.cleo'), { recursive: true });
  await writeFile(join(root, '.cleo', 'config.json'), JSON.stringify(CONFIG));
  await anchors(ROOTS);
  await writeFile(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  const accessor = await getTaskAccessor(root);
  for (const id of ROOTS)
    await accessor.upsertSingleTask({
      id,
      title: `Work ${id}`,
      description: 'Fixture',
      status: 'pending',
      priority: 'high',
      type: 'epic',
      parentId: null,
      createdAt: AT,
      updatedAt: AT,
    } as Task);
  await linkTaskPr(
    root,
    { taskId: 'T2', prNumber: 334 },
    { readPr: async () => ({ headSha: HEADS[0]!, state: 'OPEN', ciState: 'success' }) },
  );
  note('T2', QUEUE);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

it.each([
  'sqlite',
  'akb',
] as const)('T16233: lead resume preserves SQLite evidence and the bound session with brain.backend=%s', async (backend) => {
  const { readMemoryBackendSetting } = await import('../../config.js');
  const { readInjectionSection } = await import('../../injection.js');
  const { storeDecision } = await import('../../memory/decisions.js');
  await anchors(['T1', 'T2']);
  const sessionId = 'ses_20261228100000_00000001';
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleSession({
    id: sessionId,
    name: 'fixture',
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: AT,
    lastActivity: AT,
  });
  vi.stubEnv('CLEO_SESSION_ID', sessionId);
  await accessor.updateTaskFields('T3', { status: 'blocked' });
  await accessor.claimTask('T5', { sessionId, agentId: 'fixture-agent', mode: 'acquire' });
  const blockers = ['T3 needs review.'];
  await save(blockers);
  const { directive } = await addLeadDirective(root, { text: STOP });
  const decision = await storeDecision(root, {
    type: 'technical',
    decision: 'Run the release checks locally.',
    rationale: 'Synthetic decision',
    confidence: 'high',
    contextTaskId: 'T1',
    confirmationState: 'accepted',
    _skipGate: true,
  });

  const db = getNativeTasksDb(root)!;
  const authority = async () => ({
    project: readProjectResumeAnchors(root, PROJECT),
    session: await resolveBoundSessionId(root, undefined, { readOnly: true }),
    directives: await listLeadDirectives(root),
    claims: db
      .prepare(`SELECT id, claimed_by_session, claimed_by_agent, claimed_at, lease_expires_at
        FROM main.tasks_tasks WHERE claimed_by_session IS NOT NULL ORDER BY id`)
      .all(),
    decisions: db.prepare('SELECT * FROM main.brain_decisions ORDER BY id').all(),
    sessions: db.prepare('SELECT id, status FROM main.tasks_sessions ORDER BY id').all(),
  });
  const before = await authority();
  expect(directive.id).toBeTruthy();
  expect(decision.id).toBeTruthy();
  expect(before).toMatchObject({
    project: { projectId: PROJECT },
    session: sessionId,
    directives: [{ id: directive.id, text: STOP }],
    claims: [{ id: 'T5', claimed_by_session: sessionId, claimed_by_agent: 'fixture-agent' }],
    decisions: [{ id: decision.id, confirmation_state: 'accepted' }],
    sessions: [{ id: sessionId, status: 'active' }],
  });
  const evidence = (view: ResumeLeadView) => ({
    holds: view.holds.map(({ directiveId }) => directiveId),
    blockers: view.blockers,
    blocked: view.inFlight.filter(({ state }) => state === 'blocked').map(({ id }) => id),
    decisions: view.decisions?.items.map(({ id }) => id),
    claims: view.inFlight
      .filter(({ state }) => state === 'active')
      .map(({ id, agent }) => [id, agent]),
  });
  const expected = {
    holds: [directive.id],
    blockers,
    blocked: ['T3'],
    decisions: [decision.id],
    claims: [['T5', 'fixture-agent']],
  };
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({ ...CONFIG, brain: { backend } }),
  );
  expect(await readMemoryBackendSetting(root)).toEqual({ backend });
  for (const reference of ['0', '1']) {
    vi.stubEnv('CLEO_AKB_REFERENCE', reference);
    const section = readInjectionSection('memory');
    expect(section.content).toBeTruthy();
    if (reference === '1') expect(['canonical', 'akb']).toContain(section.reference?.via);
    else expect(section.reference).toBeUndefined();
    const view = (await resume())!;
    expect(view).toMatchObject({
      savedNextAction: ACTION,
      decisions: { count: 1 },
      incumbent: { state: 'skipped' },
      transferAuthorized: false,
    });
    expect(evidence(view)).toEqual(expected);
    expect(await authority()).toEqual(before);
  }

  // Retire a real hold in the fixture. Only that ID must disappear from the same comparison.
  await retireLeadDirective(root, { id: directive.id, reason: 'Negative control' });
  const missing = evidence((await resume())!);
  expect(missing).not.toEqual(expected);
  expect(missing).toEqual({ ...expected, holds: [] });
});

describe('long notes (T15916)', () => {
  it.each([
    'x',
    'Δ',
    '🐾',
  ])('keeps the action and every hold at any note length (%s)', async (char) => {
    let whole = 0;
    let shortened = 0;
    // The size where the whole notes stop fitting, in small steps, then far beyond it.
    for (const size of [40, 100, 200, 260, 300, 340, 380, 420, 500, 800, 2000, 12_000]) {
      fill(size, char);
      await save();
      const page = await board();
      expect(page.handoff, String(size)).toMatchObject({
        success: true,
        data: { savedNextAction: ACTION, blockers: BLOCKERS, prNumber: 334, revisionSha: HEADS[0] },
      });
      expect(JSON.stringify(page)).not.toMatch(/incomplete evidence|\\ud[89ab]/i);
      expect(bytes(page)).toBeLessThanOrEqual(8192);
      const withheld = page.roots.filter((row) => row.withheld);
      for (const row of withheld)
        expect(row.read).toBe(`cleo show ${row.id} --recent-notes 1 --before-note 1`);
      // The STOP on T5 is older than the checkpoint and nobody retired it (T15717).
      expect(page.handoffState).toBe('partial');
      expect(page.standingHolds?.total).toBe(1);
      if (withheld.length) {
        shortened++;
        expect(page.recheckCursor).toBeNull();
        expect(page.leadTransfer.next).toContain(`${withheld.length} note(s) did not fit`);
      } else whole++;
      const row = page.roots.find(({ id }) => id === 'T5');
      expect(row?.note?.split('\n') ?? row?.holds).toContain(STOP);

      const view = await resume();
      expect(view).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS });
      expect(view?.status, String(size)).toMatch(/^(checked|partial)$/);
      expect(view?.holds.some(({ text }) => text.includes('STOP'))).toBe(true);
      expect(bytes(view)).toBeLessThanOrEqual(8192);
    }
    expect(whole).toBeGreaterThan(0);
    expect(shortened).toBeGreaterThan(0);
  });

  /** What no added row may change (T16207). */
  const kept = (view: ResumeLeadView) => {
    const { status, statusReason, savedNextAction, newCheckpoint, pendingQuestions } = view;
    const { holds, holdsTotal, blockers, directives, checkpoint } = view;
    const action = { status, statusReason, savedNextAction, newCheckpoint, pendingQuestions };
    return { ...action, holds, holdsTotal, blockers, directives, savedAt: checkpoint.savedAt };
  };

  it.each([
    'x',
    'Δ',
    '🐾',
  ])('T16207: decisions give way before anything else (%s)', async (char) => {
    const { storeDecision } = await import('../../memory/decisions.js');
    for (let i = 0; i < 24; i++)
      await storeDecision(root, {
        type: 'technical',
        decision: `Decision ${i} ${char.repeat(1500)}`,
        rationale: 'Fixture',
        confidence: 'high',
        contextTaskId: ROOTS[i % 8],
        confirmationState: 'accepted',
        _skipGate: true,
      });
    const inForce = (yes: boolean) =>
      getNativeTasksDb(root)!
        .prepare('UPDATE brain_decisions SET invalid_at = ?')
        .run(yes ? null : AT);
    const shown = new Set<number | undefined>();
    for (const size of [40, 200, 300, 380, 420, 500, 800, 2000, 12_000]) {
      fill(size, char);
      await save();
      inForce(false);
      const base = kept((await resume())!);
      inForce(true);
      const view = (await resume())!;
      expect(kept(view), String(size)).toEqual(base);
      expect(bytes(view)).toBeLessThanOrEqual(8192);
      expect(JSON.stringify(view)).not.toMatch(/\\ud[89ab]/i);
      expect(view.decisions).toMatchObject({
        count: 24,
        read: 'cleo session board --lead --cursor decisions.focus',
      });
      shown.add(view.decisions?.items.length);
    }
    expect(shown).toContain(3);
    expect(shown).toContain(0);
    // A STOP that needs the room keeps it, whatever happens to the count.
    for (const length of [5000, 5400, 5600, 5800, 6000, 6200]) {
      const stop = `STOP: ${'x'.repeat(length)}`;
      note('T5', stop);
      for (const id of ROOTS.slice(5)) note(id, 'Short');
      await save();
      inForce(false);
      const base = kept((await resume())!);
      inForce(true);
      const view = (await resume())!;
      expect(kept(view), String(length)).toEqual(base);
      expect(bytes(view)).toBeLessThanOrEqual(8192);
    }
  });

  it('T16207: counts the decisions beside many long holds', async () => {
    const { storeDecision } = await import('../../memory/decisions.js');
    for (let i = 0; i < 30; i++)
      await storeDecision(root, {
        type: 'technical',
        decision: `Decision ${i} ${'x'.repeat(600)}`,
        rationale: 'Fixture',
        confidence: 'high',
        contextTaskId: ROOTS[i % 8],
        confirmationState: 'accepted',
        _skipGate: true,
      });
    const inForce = (yes: boolean) =>
      getNativeTasksDb(root)!
        .prepare('UPDATE brain_decisions SET invalid_at = ?')
        .run(yes ? null : AT);
    let counted = 0;
    for (let size = 200; size < 1400; size += 50) {
      note('T3', ...Array.from({ length: 11 }, (_, i) => `HOLD ${i}: ${'y'.repeat(size)}`));
      await save();
      inForce(false);
      const base = kept((await resume())!);
      inForce(true);
      const view = (await resume())!;
      expect(kept(view), String(size)).toEqual(base);
      expect(bytes(view)).toBeLessThanOrEqual(8192);
      // Only a full answer may lack the count (T16215).
      if (view.decisions?.count === 30) counted++;
      else expect(bytes(view), String(size)).toBeGreaterThan(8192 - 48 - 120);
    }
    expect(counted).toBeGreaterThan(0);
  }, 120_000);

  it('gives each of many long holds a line, and counts the cut ones with their read', async () => {
    const line = (i: number) => `HOLD ${i}: ` + '界'.repeat(500);
    note('T3', ...Array.from({ length: 20 }, (_, i) => line(i)));
    await save();
    const view = await resume();
    expect(view).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS, status: 'partial' });
    expect(view?.holds).toHaveLength(20);
    for (let i = 0; i < 20; i++)
      expect(view?.holds.some(({ text }) => text.startsWith(`HOLD ${i}: `))).toBe(true);
    const cut = view!.holds.filter(({ text }) => text.endsWith('…')).length;
    expect(cut).toBeGreaterThan(0);
    expect(view?.omitted).toContainEqual(
      expect.objectContaining({
        section: 'holds',
        count: cut,
        read: expect.stringMatching(/^cleo show T3 --recent-notes \d+ --before-note \d+/),
      }),
    );
    expect(bytes(view)).toBeLessThanOrEqual(8192);
  });
});

describe('a STOP or HOLD inside a long note (T15916)', () => {
  const PROSE = 'Status is fine and the queue is moving along. '.repeat(100);
  const RULE = 'STOP: ZEBRA-RULE never merge #334.';
  const line = (...holds: string[]) => [PROSE, ...holds.flatMap((hold) => [hold, PROSE])].join('');

  /** Every surface that shows the action, with its warning and the holds it prints. */
  const surfaces = async () => {
    const page = await board();
    const view = await resume();
    const { holdsWarning, standingHolds } = (await computeResumeSummary(root)).projectAnchors;
    expect(page.handoff).toMatchObject({ success: true, data: { savedNextAction: ACTION } });
    expect(view).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS });
    for (const shown of [page, view]) expect(bytes(shown)).toBeLessThanOrEqual(8192);
    return {
      page,
      board: { warning: page.leadTransfer.next, holds: page.roots.flatMap((r) => r.holds ?? []) },
      resume: { warning: view?.statusReason, holds: view?.holds.map((hold) => hold.text) ?? [] },
      briefing: holdsWarning,
      // The board, then the briefing: what each quotes before the action (T15717).
      standing: [page.standingHolds, standingHolds].map(
        (holds) => holds?.notes.map((hold) => hold.text) ?? [],
      ),
    };
  };
  const cut = (count: number) => `${count} STOP or HOLD did not fit. Run `;

  it('starts at the STOP, past byte 240 of a one-line note, and counts the cut', async () => {
    note('T5', line(`Done. ${RULE} `));
    await save();
    const shown = await surfaces();
    for (const { holds } of [shown.board, shown.resume])
      expect(holds).toEqual([expect.stringMatching(/^STOP: ZEBRA-RULE never merge #334\..*…$/)]);
    expect(shown.board.warning).toMatch(
      /^1 STOP or HOLD did not fit\. Run cleo session board --cursor rules before acting\./,
    );
    expect(shown.page).toMatchObject({ handoffState: 'partial', recheckCursor: null });
    expect(shown.resume.warning).toContain(`${cut(1)}omitted[].read before acting.`);
    expect(shown.briefing).toBe(`${cut(1)}cleo session board --cursor rules before acting.`);
  });

  it('shows each of two STOPs in one note', async () => {
    note('T5', line(`${RULE} `, 'HOLD: YAK-RULE keep the tag. '));
    await save();
    const shown = await surfaces();
    for (const holds of [shown.board.holds, shown.resume.holds]) {
      expect(holds.join('\n')).toContain(RULE);
      expect(holds.join('\n')).toContain('HOLD: YAK-RULE keep the tag.');
    }
    // The first ends where the second starts, but its own prose is cut.
    expect(shown.board.warning).toContain(cut(2));
    expect(shown.resume.warning).toContain(cut(2));
    expect(shown.briefing).toContain(cut(2));
  });

  it('counts the STOPs of one note that cannot all be shown', async () => {
    note(
      'T5',
      Array.from({ length: 200 }, (_, i) => `STOP: rule ${i} ${'x'.repeat(60)}.`).join('\n'),
    );
    await save();
    const shown = await surfaces();
    expect(shown.board.holds.length).toBeGreaterThan(0);
    for (const { warning } of [shown.board, shown.resume])
      expect(Number(/(\d+) STOP or HOLD did not fit/.exec(warning ?? '')?.[1])).toBeGreaterThan(
        150,
      );
    expect(shown.resume.holds.join()).toContain('STOP: rule 0');
    // Those the briefing now quotes in full are not out of sight (T15717).
    const quoted = shown.standing[1]!.join('\n').match(/STOP: rule \d+ x{60}\./g) ?? [];
    expect(quoted.length).toBeGreaterThan(0);
    expect(shown.briefing).toContain(cut(200 - quoted.length));
  });

  it.each([
    'STOP:\n- never merge #334\n- never push the tag',
    '## STOP\n\n1. never merge #334\n2. never push the tag',
    'STOP: until QA signs off,\nnever merge #334 and never push the tag.',
  ])('shows the rules on the lines after the marker (%j)', async (rules) => {
    note('T5', `${PROSE}\n${rules}\n\n${PROSE}`);
    await save();
    const shown = await surfaces();
    for (const { holds } of [shown.board, shown.resume])
      expect(holds).toEqual([
        rules
          .split('\n')
          .filter((row) => row)
          .join('\n'),
      ]);
    expect(shown.board.warning).not.toContain('STOP or HOLD');
    // The briefing quotes it on one line instead of only counting it (T15717).
    expect(shown.briefing).toBeUndefined();
    expect(shown.standing[1]?.join()).toContain(rules.replace(/\s+/g, ' '));
  });

  it('shows the STOPs of six roots at once', async () => {
    for (const [i, id] of ROOTS.slice(2).entries()) note(id, line(`STOP: rule ${i} for ${id}. `));
    await save();
    const shown = await surfaces();
    for (const { holds } of [shown.board, shown.resume])
      for (const [i, id] of ROOTS.slice(2).entries())
        expect(holds.some((text) => text.startsWith(`STOP: rule ${i} for ${id}.`))).toBe(true);
    expect(shown.board.warning).toContain(`${cut(6)}cleo session board --cursor rules before`);
    expect(shown.resume.warning).toContain(cut(6));
    expect(shown.briefing).toContain(cut(6));
  });

  it.each([
    'stop: no merges.',
    '**hold:** the tag.',
    '[hold] the release.',
    'Stop all merges.',
    'Hold merging until QA signs off.',
    '🛑 STOP merging.',
  ])('finds %j after prose on the same line', async (hold) => {
    note('T5', line(`${hold} `));
    await save();
    const shown = await surfaces();
    for (const { holds } of [shown.board, shown.resume])
      expect(holds).toEqual([expect.stringContaining(hold)]);
    for (const { holds } of [shown.board, shown.resume])
      expect(holds[0]?.startsWith(hold)).toBe(true);
    for (const warning of [shown.board.warning, shown.resume.warning, shown.briefing])
      expect(warning).toContain(cut(1));
  });

  it.each(['T5', 'T1'])('is partial on both when a long note of %s is cut', async (id) => {
    if (id === 'T5') note(id, PROSE + PROSE);
    await save();
    if (id === 'T1')
      await updateTask({ taskId: id, notes: PROSE + PROSE }, root, await getTaskAccessor(root));
    const page = await board();
    const view = await resume();
    expect(page.handoffState).toBe('partial');
    expect(view).toMatchObject({ status: 'partial', savedNextAction: ACTION });
    expect(view?.statusReason).toContain('1 note(s) cut: run directives[].read.');
  });

  it('counts a STOP in an older note of a root', async () => {
    note('T5', RULE, 'Later progress.');
    await save();
    const shown = await surfaces();
    expect(shown.resume.holds).toEqual([RULE]);
    // Board and briefing quote it instead of only counting it (T15717).
    expect(shown.standing).toEqual([[RULE], [RULE]]);
    expect(shown.board.warning).toMatch(/^Check standingHolds first\./);
    expect(shown.briefing).toBeUndefined();
  });

  it('warns beside a saved action that is only shown as unverified', async () => {
    note('T5', line(`Done. ${RULE} `));
    await save();
    github([MOVED[0]!, HEADS[1]!, HEADS[2]!]);
    const page = await board();
    expect(page.savedHandoff).toMatchObject({ savedNextAction: ACTION });
    expect(page.leadTransfer.next).toContain(cut(1));
    const view = await resume();
    expect(view).toMatchObject({ status: 'unconfirmed', savedNextAction: ACTION });
    expect(view?.statusReason).toContain(cut(1));
  });

  it('adds no warning when every hold is shown', async () => {
    note('T5', RULE);
    await save();
    const shown = await surfaces();
    // Shown is not retired (T15717).
    expect(shown.page.handoffState).toBe('partial');
    expect(shown.standing).toEqual([[RULE], [RULE]]);
    for (const warning of [shown.board.warning, shown.resume.warning ?? ''])
      expect(warning).not.toContain('STOP or HOLD');
  });
});

it('counts the worktrees CLEO removed, however full the board is, and displaces no hold (T16412)', async () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const row = (n: number, at: string) => ({
    at,
    taskId: `T${n}`,
    path: `/fixture/worktrees/T${n}`,
    branch: `task/T${n}`,
    head: String(n % 10).repeat(40),
    reason: 'done',
  });
  const log = join(root, WORKTREE_AUTO_REMOVED_FILE);
  for (const size of [40, 380, 420, 500, 12_000]) {
    fill(size, 'Δ');
    await save();
    await rm(log, { force: true });
    const before = await board();
    expect(before).not.toHaveProperty('removedWorktrees');
    await mkdir(dirname(log), { recursive: true });
    const rows = [row(80, hoursAgo(48)), ...[3, 2, 1, 0].map((h) => row(85 - h, hoursAgo(h)))];
    await writeFile(log, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n{"torn`);
    const page = await board();
    // The one from two days ago is out of the window; the save above is minutes old.
    expect(page.removedWorktrees, `${size}: ${bytes(before)} bytes before`).toMatchObject({
      count: 4,
    });
    expect(page.removedWorktrees?.newest).toEqual(
      rows.slice(-3).reverse().slice(0, page.removedWorktrees?.newest.length),
    );
    expect(page.handoff).toEqual(before.handoff);
    expect(page.standingHolds).toEqual(before.standingHolds);
    expect(bytes(page)).toBeLessThanOrEqual(8192);
  }
});

it('names a merged PR whose tasks are still open and displaces no hold and no goal (T16543)', async () => {
  const goal = {
    goal: 'release',
    runId: 'dense',
    status: 'running',
    proven: 1,
    total: 2,
    counts: { pass: 1, fail: 1 },
    updatedAt: 123,
    read: 'cleo goal status',
  } as const;
  const runtime = await import('../../goal/runtime.js');
  vi.spyOn(runtime, 'readResumeGoal').mockResolvedValue(goal);
  await mkdir(join(root, '.cleo', 'goals'), { recursive: true });
  const file = join(root, '.cleo', 'merge-sweep.json');
  const firstAt = new Date(Date.now() - 20 * 60_000).toISOString();
  for (const size of [40, 12_000]) {
    fill(size, 'Δ');
    await save();
    await rm(file, { force: true });
    const before = await board();
    expect(before).not.toHaveProperty('unclosedMerges');
    await writeFile(
      file,
      JSON.stringify({ waiting: { 330: { firstAt, lines: [{ taskId: 'T8', acs: ['AC1'] }] } } }),
    );
    const page = await board();
    if (size === 40) {
      expect(page.unclosedMerges).toContain('#330 (T8). Run cleo done --from-merge 330');
      expect(page.goal).toEqual(goal);
    }
    expect(page.goal).toEqual(before.goal);
    expect(page.handoff).toEqual(before.handoff);
    expect(page.standingHolds).toEqual(before.standingHolds);
    expect(bytes(page)).toBeLessThanOrEqual(8192);
  }
});

it('shows the action, every hold and the crashed sessions of a dense project together (T15916, T15912)', async () => {
  const accessor = await getTaskAccessor(root);
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  const ids = ['T91', 'T92'].map((taskId) => ({
    taskId,
    sessionId: `ses_20261226100001_${taskId}`,
  }));
  for (const { taskId, sessionId } of ids) {
    const session: Session = {
      id: sessionId,
      name: sessionId,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: at,
      lastActivity: at,
    };
    await accessor.upsertSingleSession(session);
    const provider = `env:CLAUDE_CODE_SESSION_ID=${sessionId}`;
    // A process that no longer runs: this pid started long before the machine did.
    await bindTerminalToSession(sessionId, root, [
      { key: provider, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
      {
        key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${provider}`,
        source: 'process',
        kind: 'harness',
      },
    ]);
    const task: Task = {
      id: taskId,
      title: `Work ${taskId}`,
      description: 'Fixture',
      status: 'pending',
      type: 'task',
      priority: 'high',
      createdAt: at,
      updatedAt: at,
    };
    await accessor.upsertSingleTask(task);
    await accessor.claimTask(taskId, { sessionId, agentId: null, mode: 'acquire' });
  }
  for (const size of [40, 420, 12_000]) {
    fill(size, 'Δ');
    await save();
    for (const heads of [HEADS, [HEADS[0]!, MOVED[1]!, HEADS[2]!]]) {
      github(heads);
      const view = await resume();
      expect(view, String(size)).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS });
      expect(view?.holds.some(({ text }) => text.includes('STOP'))).toBe(true);
      expect(view?.crashedSessions?.count).toBe(2);
      const shown = view?.crashedSessions?.sessions ?? [];
      expect(shown.length).toBeGreaterThan(0);
      for (const { sessionId, adopt } of shown) expect(adopt).toBe(`cleo claim adopt ${sessionId}`);
      if (heads !== HEADS)
        expect(view?.statusReason).toContain('PR #335 moved since the checkpoint');
      expect(bytes(view)).toBeLessThanOrEqual(8192);
    }
  }
});

describe('PRs that changed after the checkpoint (T15916)', () => {
  const recheck = 'cleo session board --lead --prs';
  const cases = [
    ['the action PR moved', [MOVED[0]!, HEADS[1]!, HEADS[2]!], [334]],
    ['another PR moved', [HEADS[0]!, MOVED[1]!, HEADS[2]!], [335]],
    ['all moved', MOVED, PRS],
  ] as const;

  it.each(
    cases.flatMap(([name, heads, moved]) =>
      [40, 3000].map((size) => [name, size, heads, moved] as const),
    ),
  )('%s with %i byte notes: shown and marked, never verified', async (_, size, heads, moved) => {
    fill(size, 'Δ');
    await save();
    github(heads);
    const page = await board();
    expect(page.handoff.success).toBe(false);
    expect(page.recheckCursor === null || size === 40).toBe(true);
    expect(JSON.stringify(page)).not.toMatch(/incomplete evidence/i);
    const saved = page.savedHandoff;
    expect(saved).toMatchObject({ warning: 'Not verified. Recheck before acting.', recheck });
    if (saved?.shownAt) {
      const first = page.roots[0];
      const shown = first?.note ?? first?.history?.historicalCheckpoint;
      expect(shown).toContain(ACTION);
      for (const text of BLOCKERS) expect(shown).toContain(text);
    } else expect(saved).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS });
    expect(saved?.prs?.[0]).toMatchObject({
      number: 334,
      onGitHub: 'open',
      actionDependsOnIt: true,
    });
    expect(saved?.prs?.filter((pr) => pr.newSha)).toEqual(
      moved.map((number) =>
        expect.objectContaining({
          number,
          onGitHub: 'open',
          revision: 'moved since the checkpoint',
          oldSha: HEADS[number - 334],
          newSha: heads[number - 334],
        }),
      ),
    );
    const row = page.roots.find(({ id }) => id === 'T5');
    expect(row?.note?.split('\n') ?? row?.holds).toContain(STOP);
    expect(bytes(page)).toBeLessThanOrEqual(8192);

    const view = await resume();
    expect(view).toMatchObject({
      savedNextAction: ACTION,
      blockers: BLOCKERS,
      status: 'unconfirmed',
      checkpoint: {
        pr: {
          // Open at the saved head, or moved: never both facts in one word.
          state: heads[0] === HEADS[0] ? 'verified-open' : 'moved',
          head: HEADS[0],
          revision: heads[0] === HEADS[0] ? 'saved-head' : 'moved since the checkpoint',
        },
      },
    });
    expect(view?.checkpoint.pr?.currentHead).toBe(heads[0] === HEADS[0] ? undefined : heads[0]);
    expect(view?.statusReason).toContain(`Recheck with ${recheck} before acting.`);
    for (const n of moved)
      expect(view?.statusReason).toContain(
        `PR #${n} moved since the checkpoint: saved ${HEADS[n - 334]}, now ${heads[n - 334]}.`,
      );
    expect(view?.holds.some(({ text }) => text.includes('STOP'))).toBe(true);
  });

  it.each([
    40, 3000,
  ])('GitHub unreachable with %i byte notes: shown with unknown PRs', async (size) => {
    fill(size, 'x');
    await save();
    vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
    const page = await board();
    expect(page.handoff).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('GitHub could not be read') },
    });
    const { savedHandoff: saved, roots } = page;
    expect(saved?.savedNextAction ?? roots[0]?.note).toContain(ACTION);
    expect(saved?.prs).toEqual([
      {
        number: 334,
        onGitHub: 'unknown',
        revision: 'unknown',
        oldSha: HEADS[0],
        actionDependsOnIt: true,
      },
    ]);
    const row = roots.find(({ id }) => id === 'T5');
    expect(row?.note?.split('\n') ?? row?.holds).toContain(STOP);
    expect(await resume()).toMatchObject({
      savedNextAction: ACTION,
      blockers: BLOCKERS,
      status: 'unconfirmed',
      checkpoint: { pr: { state: 'unknown', revision: 'unknown' } },
    });
  });
});

/** Fixture process answering AgentMBX lead state. */
const incumbent = async (stateName: 'stale' | 'live' = 'live', epoch = 1, agent = 'the-lead') => {
  const binary = join(root, 'agentmbx');
  const state = {
    key: PROJECT,
    epoch,
    state: stateName,
    evidence: stateName === 'live' ? null : 'unknown',
    head: {
      agent,
      host: 'box',
      kind: 'owner',
      authority: 'owner',
      exp: '2099-01-01T00:00:00.000Z',
    },
    liveness: {
      scope: 'native',
      state: stateName === 'live' ? 'active' : 'released',
      authoritative: true,
      heartbeat_age_s: 1,
      stale_after_s: 600,
      session: { cli: 'claude', session_id: agent + '-session' },
    },
  };
  await writeFile(binary, `#!/bin/sh\necho '${JSON.stringify(state)}'\n`, { mode: 0o700 });
  vi.stubEnv('CLEO_AGENTMBX_BIN', binary);
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
};

describe('a passive reader after a lead restart (T15916, T15901)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // v2026.12.19 bound the receipt and queue note, before headsDigest, savedPrQueue and rootNotes.
  const legacySave = async (blockers: string[]) => {
    const [link] = await latestPrLinks(root, ['T2']);
    if (!link?.headSha) throw Error('Missing fixture receipt');
    const manifest = readProjectResumeAnchors(root, PROJECT).sha256;
    const sourceTaskIds = ['T1', 'T2'] as const;
    const leadHandoff = {
      sourceTaskIds,
      prNumber: link.prNumber,
      revisionSha: link.headSha,
      receiptId: link.id,
      blockers,
      savedNextAction: ACTION,
    };
    const queueDigest = hash(
      'sha256',
      JSON.stringify([
        manifest,
        sourceTaskIds,
        QUEUE,
        link.id,
        link.headSha,
        link.ciState,
        ACTION,
        blockers,
      ]),
      'hex',
    );
    const checkpoint = JSON.stringify({ leadHandoff, queueDigest });

    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    note('T1', stamp + ' UTC: ' + checkpoint);
  };

  it.each([
    ['unchanged listing', 'matches'],
    ['fifth PR', 'differs'],
    ['fifth PR after a v2026.12.19 save', 'unknown'],
  ])('keeps every hold and distinguishes the saved queue from live heads – %s', async (_, queue) => {
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    const initial = [...HEADS, '7'.repeat(40)];
    const blockers = BLOCKERS.map((text) => text.padEnd(210, 'x'));
    const stop =
      'STOP: after restart, keep the release paused until the new lead verifies ' +
      Array.from({ length: 24 }, (_, i) => 'review ' + (i + 1)).join(', ') +
      ' and the owner signs off.';
    const pinned = 'Progress. '.repeat(550) + '\n' + stop;
    for (const id of ROOTS.slice(2)) note(id, 'Progress. '.repeat(28));
    note('T7', 'Previous review', pinned);
    if (queue === 'unknown') {
      github(initial);
      await legacySave(blockers);
    } else await save(blockers, initial);

    await incumbent('stale', 4, 'old-lead');
    const old = await readResumeLead(root, true, true);
    expect(old).toMatchObject({
      incumbent: { state: 'stale', epoch: 4, liveness: { state: 'released' } },
      handoff: { success: false, error: { message: expect.stringMatching(/AgentMBX.*stale/) } },
      leadTransfer: { authorized: false },
      prCheck: { state: 'live', open: 4, savedQueue: queue === 'unknown' ? 'unknown' : 'matches' },
    });

    vi.setSystemTime(t0 + 3000);
    await incumbent('live', 5, 'replacement');
    const heads = queue === 'matches' ? initial : [...initial, '8'.repeat(40)];
    github(heads);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fresh-reader');
    const page = await readResumeLead(root, true, true);
    const view = await computeLeadContinuity(root, { prs: true });

    if (!view) throw Error('Missing passive resume');
    const read = 'cleo show T7 --recent-notes 1 --before-note 2';
    for (const shown of [old, page]) {
      expect(bytes(shown)).toBeLessThanOrEqual(8192);
      const text = JSON.stringify(shown);
      expect(shown.roots[6]).toMatchObject({ id: 'T7', withheld: true, beforeNote: 2, read });
      if (!text.includes(stop))
        // The board names the one command that lists every hold; the row above has the note's own.
        expect(shown.leadTransfer.next).toContain(
          '1 STOP or HOLD did not fit. Run cleo session board --cursor rules before acting.',
        );
      expect(text).toContain(ACTION);
      for (const blocker of blockers) expect(text).toContain(blocker);
      expect(text).toContain('STOP: after restart');
    }
    // The command the board names has the exact STOP.
    expect(JSON.stringify(await listStandingInstructions(root))).toContain(stop);
    for (const current of [page, view])
      expect(JSON.stringify(current)).not.toMatch(/incomplete evidence/i);
    const live = { state: 'live', open: heads.length, savedQueue: queue };
    expect(page.roots.map((row) => row.id)).toEqual(ROOTS);
    expect(page).toMatchObject({
      incumbent: { state: 'live', epoch: 5, head: { agent: 'replacement' } },
      authority: 'evidence-only',
      leadTransfer: { authorized: false },
      prCheck: live,
      recheckCursor: null,
    });
    expect(page.openPrHeads).toEqual(
      heads.map((headRefOid, i) => ({ number: 334 + i, headRefOid })),
    );
    expect(page.prCheck.headChanges).toBeUndefined();
    expect(bytes(view)).toBeLessThanOrEqual(8192);
    expect(view).toMatchObject({
      prs: live,
      savedNextAction: ACTION,
      transferAuthorized: false,
      status: queue === 'matches' ? 'partial' : 'unconfirmed',
    });
    if (queue === 'matches') {
      expect(page.handoff.success).toBe(true);
      expect(page.handoffState).toBe('partial');
    } else {
      expect(page.handoff).toMatchObject({
        success: false,
        error: {
          message:
            queue === 'differs'
              ? 'Saved PR queue changed.'
              : 'PR #334 is open; the rest of this older handoff is not checked.',
        },
      });
      expect(page.handoffState).not.toBe('current');
      if (queue === 'differs') expect(page.handoffState).toBe('drifted');
    }

    expect(view.holds.some(({ text }) => text.includes('STOP: after restart'))).toBe(true);
    if (!view.holds.some(({ text }) => text.includes(stop))) {
      expect(view.statusReason).toContain('STOP or HOLD did not fit');
      expect(view.omitted).toContainEqual(
        expect.objectContaining({ section: 'holds', read: expect.stringContaining(read) }),
      );
    }
    const exact = await taskShowOperation(root, { taskId: 'T7', recentNotes: 1, beforeNote: 2 });
    expect(exact).toMatchObject({
      success: true,
      data: { task: { notePage: { items: [pinned] } } },
    });

    // The full STOP may displace blockers on resume. Every missing blocker must be counted and pinned.
    const shown = view.blockers.length;
    expect(view.blockers).toEqual(blockers.slice(0, shown));
    const missing = view.omitted?.filter((item) => item.section === 'blockers') ?? [];
    if (shown === blockers.length) expect(missing).toEqual([]);
    else {
      expect(missing).toMatchObject([
        {
          count: blockers.length - shown,
          read: expect.stringMatching(
            /^cleo show T1 --recent-notes 1 --before-note 1(?: --field \/data\/task\/notePage)?$/,
          ),
        },
      ]);
      const source = await taskShowOperation(root, { taskId: 'T1', recentNotes: 1, beforeNote: 1 });
      if (!source.success) throw Error(source.error.message);
      const saved = source.data.task.notePage?.items[0];
      expect(saved && parseLeadCheckpointNote(saved)?.leadHandoff.blockers).toEqual(blockers);
    }
  });
});

describe('an old direction that names no verifiable target (T15916)', () => {
  const OLD = 'T4708 part 1 running';

  /** The note an old writer left: a bare number in the action, and the PR queue on its own root. */
  const legacy = async () => {
    await save();
    const row = getNativeTasksDb(root)!
      .prepare("SELECT notes_json FROM tasks_tasks WHERE id = 'T1'")
      .get();
    const text: string = JSON.parse(String(row?.['notes_json'])).at(-1);
    const { leadHandoff } = JSON.parse(text.slice(text.indexOf('{')));
    const { savedPrQueue: _queue, ...saved } = leadHandoff;
    note(
      'T1',
      `2026-12-01 00:00:00 UTC: ${JSON.stringify({ leadHandoff: { ...saved, savedNextAction: OLD } })}`,
    );
    const openPRs = PRS.map((number, i) => ({
      number,
      head: HEADS[i],
      ...(number === 334 && { receiptId: saved.receiptId }),
    }));
    note('T2', `2026-12-01 00:00:00 UTC: ${JSON.stringify({ openPRs })}`);
  };

  it('names the live lead and its next step to a passive reader, never a write', async () => {
    await legacy();
    await incumbent();
    for (const view of [
      await computeLeadContinuity(root, { prs: true }),
      await readResumeLead(root, true, true),
    ]) {
      expect(view).toMatchObject({ status: 'unconfirmed', ambiguousDirection: { text: OLD } });
      const direction = view?.ambiguousDirection;
      expect(direction).not.toHaveProperty('confirmCommand');
      expect(direction?.settledBy).toContain('the-lead@box');
      expect(direction?.settledBy).toContain('That lead runs cleo session board --lead');
      expect(bytes(view)).toBeLessThanOrEqual(8192);
    }
  });

  it('keeps the confirmation command when no lead is live', async () => {
    await legacy();
    for (const view of [await resume(), await board()]) {
      expect(view?.ambiguousDirection?.confirmCommand).toContain('--confirm-direction');
      expect(view?.ambiguousDirection).not.toHaveProperty('settledBy');
    }
  });

  it('names the one PR that moved, and nothing when no head moved', async () => {
    await legacy();
    for (const heads of [HEADS, [HEADS[0]!, MOVED[1]!, HEADS[2]!]]) {
      github(heads);
      const page = await board();
      const view = await resume();
      expect(page.handoff.success).toBe(false);
      const said = [page.handoff.success ? '' : page.handoff.error.message, view?.statusReason];
      for (const text of said) {
        if (heads === HEADS) expect(text).not.toMatch(/moved|drift/i);
        else {
          expect(text).toContain(
            `PR #335 moved since the checkpoint: saved ${HEADS[1]}, now ${MOVED[1]}.`,
          );
          expect(text).not.toMatch(/PR #33[46] moved/);
        }
      }
      expect(bytes(page)).toBeLessThanOrEqual(8192);
    }
  });
});

describe('drift that is not a moved head (T15916)', () => {
  const link = (ciState: 'success' | 'failure') =>
    linkTaskPr(
      root,
      { taskId: 'T2', prNumber: 334 },
      { readPr: async () => ({ headSha: HEADS[0]!, state: 'OPEN', ciState }) },
    );

  it.each([
    [
      'CI',
      () => link('failure'),
      'CI for PR #334 went from success to failure; its head is unchanged.',
    ],
    [
      'the receipt',
      () => link('success'),
      'Only the link receipt for PR #334 was refreshed; its head is unchanged.',
    ],
    [
      'the queue root',
      () => note('T2', 'The queue.', 'Later progress'),
      'T2 (the PR queue) has 1 newer note(s); the linked head of PR #334 is unchanged.',
    ],
    [
      'the edited queue root',
      () => note('T2', 'Later progress'),
      'The saved action or its blockers on T1, or the latest note on T2, were edited in place, or the project anchors changed; the linked head of PR #334 is unchanged.',
    ],
    [
      'the edited action',
      async () => {
        const task = await (await getTaskAccessor(root)).loadSingleTask('T1');
        const notes = (task?.notes ?? []).map((text) => text.replace(ACTION, `${ACTION} Now.`));
        expect(notes).not.toEqual(task?.notes);
        note('T1', ...notes);
      },
      'The saved action or its blockers on T1, or the latest note on T2, were edited in place, or the project anchors changed; the linked head of PR #334 is unchanged.',
    ],
  ])('names %s on the board, the resume and the briefing', async (_, change, cause) => {
    await save();
    await change();
    const page = await board();
    expect(page.handoff).toMatchObject({
      success: false,
      error: { message: 'Checkpoint source changed.', fix: expect.stringContaining(cause) },
    });
    expect((await resume())?.statusReason).toContain(cause);
    const note = (await computeResumeSummary(root)).projectAnchors.continuation?.latestNote;
    expect(note).toMatchObject({ handoffState: 'drifted', driftCause: cause });
  });
});

describe('a record that cannot be used (T15916)', () => {
  it.each([
    ['unreadable', () => note('T3', '  '), 'of T3'],
    ['missing', () => anchors([...ROOTS.slice(0, 7), 'T99']), 'root T99 is missing'],
  ])('names the %s source and its fix', async (_, change, item) => {
    await save();
    await change();
    const page = await board();
    expect(page.handoff).toMatchObject({
      success: false,
      error: { message: expect.stringContaining(item), fix: expect.any(String) },
    });
    expect(page.recheckCursor).toBeNull();
  });

  it('refuses a missing saved handoff and one from another project', async () => {
    await save();
    note('T1');
    const missing = await board();
    expect(missing.handoff).toMatchObject({
      error: { message: expect.stringContaining('T1 has no saved handoff') },
    });
    expect(missing).not.toHaveProperty('savedHandoff');
    await save();
    await writeFile(
      join(root, '.cleo', 'project.json'),
      formatProjectManifest({
        schemaVersion: 1,
        id: PROJECT,
        name: 'Dense fixture',
        resumeAnchors: {
          schemaVersion: 1,
          projectId: 'another-project',
          rootTaskIds: ROOTS,
          continuation: { kind: 'task', id: 'T1' },
          source: { kind: 'task', id: 'T2' },
        },
      }),
    );
    const foreign = await board();
    expect(foreign.handoff).toMatchObject({
      success: false,
      error: { message: expect.stringMatching(/resume anchors/) },
    });
    expect(foreign).not.toHaveProperty('savedHandoff');
    expect(JSON.stringify(foreign)).not.toContain(ACTION);
  });
});
