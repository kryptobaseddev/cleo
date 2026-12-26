/**
 * A dense project or a moved PR never takes the saved handoff away (T15916): size shortens
 * notes, stale evidence is marked, and only a missing or foreign record is refused.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import * as train from '../../tasks/merge-train.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { updateTask } from '../../tasks/update.js';
import { computeLeadContinuity, readResumeLead } from '../resume-board.js';

const PROJECT = 'dense-lead-project';
const AT = '2026-12-01T00:00:00.000Z';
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
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

let root: string;

const note = (id: string, ...notes: string[]) =>
  getNativeTasksDb(root)!
    .prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
    .run(JSON.stringify(notes), id);

const github = (heads: readonly string[], states: Record<number, string> = {}) => {
  const nodes = heads.flatMap((headRefOid, i) =>
    states[PRS[i]!] ? [] : [{ number: PRS[i]!, headRefOid }],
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

const save = async (blockers = BLOCKERS) => {
  github(HEADS);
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
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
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
  note('T2', 'Queue root');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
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
      expect(page.handoffState).toBe(withheld.length ? 'partial' : 'current');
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
