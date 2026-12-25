/**
 * Standing lead directives (T15642): shown in full whatever is written later,
 * never edited or dropped, and a STOP written only at session end is kept.
 *
 * @task T15642
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { LeadDirective, Session, Task } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capEnvelopeData } from '../../dispatch/mvi-projection.js';
import { writeProjectResumeAnchors } from '../../project-info.js';
import {
  computeHandoff,
  isSessionHold,
  persistHandoff,
  readSessionHoldPage,
} from '../../sessions/handoff.js';
import { createLeadStartup } from '../../sessions/lead-startup.js';
import {
  computeFittedResumeBoard,
  computeLeadContinuity,
  computeResumeSummary,
  projectLeadEvidence,
  readResumeLead,
} from '../../sessions/resume-board.js';
import { updateTask } from '../../tasks/update.js';
import { getTaskAccessor } from '../data-accessor.js';
import { resolveDualScopeDbPath } from '../dual-scope-db.js';
import {
  addLeadDirective,
  captureSessionHolds,
  DIRECTIVE_BUDGET_BYTES,
  fitDirectives,
  listLeadDirectives,
  readRecordedHolds,
  readResumeDirectives,
  replaceLeadDirective,
  resolveLeadDirectives,
  retireLeadDirective,
  sessionHolds,
} from '../lead-directives.js';
import { getNativeTasksDb } from '../sqlite.js';

const AT = '2026-01-01T00:00:00.000Z';
const PROJECT = 'lead-directive-project';
let root: string;

const task = (id: string): Task =>
  ({
    id,
    title: `Work ${id}`,
    description: `Notes for ${id}`,
    status: 'pending',
    priority: 'medium',
    type: 'task',
    parentId: null,
    position: 1,
    positionVersion: 0,
    size: 'medium',
    createdAt: AT,
    updatedAt: AT,
  }) as Task;

/** Store an ended session, then persist its handoff as `cleo session end` does. */
async function end(id: string, note: string, blockers: string[] = []): Promise<void> {
  await (await getTaskAccessor(root)).upsertSingleSession({
    id,
    name: id,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: AT,
    endedAt: AT,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    agentIdentifier: `agent-${id}`,
  } as Session);
  const handoff = await computeHandoff(root, {
    sessionId: id,
    note,
    ...(blockers.length && { continuation: { blockers } }),
  });
  await persistHandoff(root, id, handoff);
}

const texts = async () => (await readResumeDirectives(root))?.current.map((d) => d.text);

beforeEach(async () => {
  for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CLEO_SESSION_ID', 'CLEO_AGENT_ID'])
    vi.stubEnv(key, undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-t15642-'));
  await mkdir(join(root, '.cleo', 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  await writeFile(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: PROJECT, name: 'Directives' }),
  );
  await writeFile(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  const accessor = await getTaskAccessor(root);
  for (const id of ['T1', 'T2']) await accessor.upsertSingleTask(task(id));
  writeProjectResumeAnchors(root, PROJECT, {
    schemaVersion: 1,
    projectId: PROJECT,
    rootTaskIds: ['T2'],
    source: { kind: 'task', id: 'T1' },
    continuation: { kind: 'task', id: 'T1' },
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

describe('lead history replay (T15725)', () => {
  it('resolves a long replacement chain with linear predecessor reads', () => {
    let reads = 0;
    const rows = Array.from({ length: 2048 }, (_, i) => ({
      id: String(i),
      kind: 'directive',
      taskId: 'T1',
      bodyJson: JSON.stringify({ text: 'Rule ' + i }),
      get supersedes() {
        reads++;
        return i ? String(i - 1) : null;
      },
      sessionId: null,
      agent: null,
      officeEpoch: null,
      createdAt: AT,
      uid: null,
    }));
    const history = resolveLeadDirectives(rows);
    expect(reads).toBeLessThanOrEqual(3 * rows.length);
    expect(history).toHaveLength(rows.length);
    expect(history[0]).toMatchObject({ state: 'superseded', supersededBy: ['1'] });
    expect(history.at(-1)).toMatchObject({ state: 'current', supersedes: '2046' });
    expect(history.filter((row) => row.state === 'current')).toHaveLength(1);
  });

  it('matches repeated text through the latest retirement, then only retries of the original sessions', async () => {
    const text = 'STOP releases until signoff.';
    const base = { text, taskId: 'T1', agent: null, createdAt: AT, state: 'retired' } as const;
    const older = { ...base, id: 'a', sessionId: 'one', closedAt: '2026-01-02' };
    const newer = { ...base, id: 'b', sessionId: 'two', closedAt: '2026-01-04' };
    for (const records of [
      [older, newer],
      [newer, older],
    ]) {
      const recorded = await readRecordedHolds(records);
      const after = { id: 'three', endedAt: '2026-01-05' };
      expect(recorded({ ...after, endedAt: newer.closedAt }, text, false)).toBe(true);
      expect(recorded(after, text, false)).toBe(false);
      for (const id of ['one', 'two']) expect(recorded({ ...after, id }, text, true)).toBe(true);
      const current = { ...base, id: 'c', state: 'current', sessionId: null } as const;
      for (const rows of [
        [current, ...records],
        [...records, current],
      ]) {
        const active = await readRecordedHolds(rows);
        expect(active(after, text, false)).toBe(true);
        expect(active(after, 'STOP other work.', false)).toBe(false);
      }
    }
  });

  it('preserves order across batches written in the same millisecond without advancing capture time', async () => {
    const stops = Array.from({ length: 12 }, (_, i) => 'STOP rollout ' + i);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(AT));
    try {
      for (let i = 0; i < stops.length; i += 3) {
        await captureSessionHolds(root, 'ses_' + i, {
          continuation: { blockers: [stops[0]!, ...stops.slice(i, i + 3)] },
        });
      }
    } finally {
      clock.mockRestore();
    }
    const all = await listLeadDirectives(root);
    expect(all.map((row) => row.text)).toEqual(stops);
    expect(new Set(all.map((row) => row.createdAt))).toEqual(new Set([AT]));
  });

  it('reads legacy captureOrder beside writeOrder and prefers the canonical field', async () => {
    const add = getNativeTasksDb(root)!.prepare(
      "INSERT INTO tasks_lead_records (id, kind, body_json, created_at) VALUES (?, 'directive', ?, ?)",
    );
    add.run('c', JSON.stringify({ text: 'first' }), AT);
    add.run('b', JSON.stringify({ text: 'second', captureOrder: 1 }), AT);
    add.run('a', JSON.stringify({ text: 'third', writeOrder: 2, captureOrder: 0 }), AT);
    expect((await listLeadDirectives(root)).map((row) => row.id)).toEqual(['c', 'b', 'a']);
  });

  it('reads once for a batch and deduplicates on redacted text inside the transaction', async () => {
    const blockers = Array.from({ length: 128 }, (_, i) => 'STOP release ' + i);
    for (const digits of ['a1B2', 'b3C4'])
      blockers.push('STOP using ghp_' + digits.repeat(9) + ' today');
    const spy = vi.spyOn(getNativeTasksDb(root)!, 'prepare');
    try {
      const ids = await captureSessionHolds(root, 'batch', { continuation: { blockers } });
      expect(ids).toHaveLength(129);
      expect(
        spy.mock.calls.filter(([sql]) => /^select .*from .?tasks_lead_records/i.test(sql)),
      ).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    const all = await listLeadDirectives(root);
    expect(JSON.stringify(all)).not.toContain('ghp_');
    expect(all).toHaveLength(129);
  });
});

describe('standing directives on every lead read (T15642 AC1)', () => {
  it('T15716 keeps every original source across 7,380 lead layouts', async () => {
    // Replay the three #3545 review matrices. Pin the observation once so
    // changing the wall clock, a job or a PR cannot explain a lost source.
    const a = (await computeResumeSummary(root)).projectAnchors;
    if (!a.sha256) throw Error('Missing fixture manifest');
    const { linkedCheckpointNote } = await import('../../sessions/resume-lead.js');
    const stamp = '2026-12-23 10:00:00 UTC: ';
    const sessionId = 'ses_20261224202800_8688';
    const manifest = a.sha256;
    const counts = [0, 0, 0];
    async function sweep(
      matrix: number,
      first: number,
      second: number,
      width: number,
      rules: number,
      ruleWidth: number,
      typed = false,
      stop = false,
      legacy = 0,
    ) {
      const note = stamp + (stop ? 'STOP root ' : '') + 'm'.repeat(second);
      const pages = new Map<string, { beforeNote: number; total: number; note: string }>();
      if (second) pages.set('T2', { beforeNote: 1, total: 1, note });
      if (first || typed) {
        const source = typed
          ? await linkedCheckpointNote(
              root,
              'T1',
              new Map([['T2', note]]),
              manifest,
              {
                checkpointTask: 'T2',
                notes: 'Check T2 before shipping. ' + 'n'.repeat(Math.min(first, 600)),
              },
              { T2: 1 },
            )
          : 'n'.repeat(first);
        if (!source) throw Error('Missing task checkpoint');
        pages.set('T1', { beforeNote: 1, total: 1, note: stamp + source });
      }
      const input = {
        projectRoot: root,
        projectId: PROJECT,
        a,
        continuation: 'T1',
        pages,
        target: undefined,
        observation: { state: 'skipped' as const },
        live: undefined,
        open: 2,
        holds: undefined,
      };
      const history = legacy
        ? [
            {
              sessionId: 'ses_hold',
              endedAt: '2026-12-22T00:00:00.000Z',
              note: 'STOP legacy '.padEnd(legacy, 'y'),
            },
          ]
        : [];
      const ledger: LeadDirective[] = [];
      for (let i = -rules; i < (matrix ? 24 : 30); i++) {
        const hold = i >= 0;
        const n = hold ? i + 1 : rules + i;
        const suffix = String(n).padStart(2, '0');
        ledger.push({
          id: '01900000-0000-7000-8000-000000000' + (hold ? '0' : '9') + suffix,
          text: hold
            ? ('STOP release ' + n + ' ').padEnd(width, 'x')
            : ('Ordinary rule ' + n + ' ').padEnd(ruleWidth, 'x'),
          taskId: 'T1',
          state: 'current',
          agent: null,
          createdAt: AT,
          sessionId: sessionId + (hold ? suffix : n),
          ...(hold && { source: 'session-end' as const }),
        });
        if (!hold) continue;
        const { floor, board } = await projectLeadEvidence(input, ledger, {
          holds: history,
          nextCursor: null,
          authority: 'evidence-only',
        });
        // Compare identities. Replacing T2 by T1 leaves a count unchanged.
        const visible = (view: typeof board) => {
          const rows = view.directives?.current.filter((d) => d.text.startsWith('STOP')) ?? [];
          const sessions =
            'recentSessionHolds' in view && Array.isArray(view.recentSessionHolds)
              ? view.recentSessionHolds
              : [];
          return [
            ...view.roots.filter((r) => r.note || r.noteParts).map((r) => r.id),
            ...rows.map((d) => d.text),
            ...rows.filter((d) => d.sessionId).map((d) => d.sessionId + '/' + d.text),
            ...sessions.map((s) => JSON.stringify(s)),
            ...(view.recheckCursor ? ['cursor'] : []),
            ...(view.handoff.success ? ['handoff'] : []),
          ];
        };
        const shown = new Set(visible(board));
        const lost = visible(floor).filter((id) => !shown.has(id));
        // Lock the reference itself to both observed failures. Comparing two
        // identical broken layouts must not make this test pass.
        if (matrix === 2 && first === 3355 && n === 6)
          expect(visible(floor)).toEqual(expect.arrayContaining(['T1', 'T2', 'cursor']));
        if (matrix === 2 && first === 3936 && n === 9) {
          expect(visible(floor)).toContain('T2');
          expect(floor.directives?.current.filter((d) => d.sessionId)).toHaveLength(9);
        }
        const bytes = Buffer.byteLength(JSON.stringify(board));
        if (lost.length || bytes > 8192) {
          const context = { matrix, first, second, width, rules, n, legacy, lost, bytes };
          throw Error(JSON.stringify(context));
        }
        counts[matrix] = counts[matrix]! + 1;
      }
    }
    for (const [x, y] of [
      [0, 0],
      [1000, 400],
      [3000, 1500],
    ] as const)
      for (const width of [36, 86, 400])
        for (const rw of [86, 600])
          for (const rules of rw === 600 ? [1, 3] : [0, 1, 2, 3])
            await sweep(0, x, y, width, rules, rw);
    for (const matrix of [1, 2]) {
      let seed = matrix === 1 ? 7 : 4242;
      const random = (limit: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor((seed / 2147483648) * limit);
      };
      for (let t = 0; t < 120; t++) {
        const x = random(5000);
        const y = random(4000);
        const width = [60, 120, 250, 400][random(4)]!;
        const rules = random(3);
        const legacy = matrix === 2 && t % 4 < 2 ? 200 + random(1800) : 0;
        const stop = matrix === 2 && t % 2 === 1;
        await sweep(matrix, x, y, width, rules, 120, t % 3 === 2, stop, legacy);
      }
    }
    expect(counts).toEqual([1620, 2880, 2880]);
  }, 120_000);

  it('T15716 fits all nine original STOPs in a briefing and retains session identities before timestamps on the board', async () => {
    const sessionId = 'ses_20261224202800_868802';
    const stops = Array.from({ length: 26 }, (_, i) =>
      ('STOP release ' + i + ' until review. ').padEnd(86, 'x'),
    );
    await captureSessionHolds(root, sessionId, { continuation: { blockers: stops.slice(0, 9) } });
    const all = await listLeadDirectives(root);
    const original = all.map(({ id, taskId, text, source, sessionId }) => ({
      id,
      taskId,
      text,
      source,
      sessionId,
    }));
    const bytes = (rows: unknown) => Buffer.byteLength(JSON.stringify(rows));
    expect(bytes(original)).toBeLessThanOrEqual(DIRECTIVE_BUDGET_BYTES);
    expect(
      bytes(original.map((row, i) => ({ ...row, createdAt: all[i]!.createdAt }))),
    ).toBeGreaterThan(DIRECTIVE_BUDGET_BYTES);
    const brief = (await computeResumeSummary(root)).projectAnchors.directives;
    expect(brief?.current.map(({ createdAt: _time, ...row }) => row)).toEqual(original);
    expect(brief?.current.at(-1)?.createdAt).toBe(all.at(-1)?.createdAt);
    expect(brief?.current[0]?.createdAt).toBeUndefined();
    expect(bytes(brief?.current)).toBeLessThanOrEqual(DIRECTIVE_BUDGET_BYTES);
    expect(brief?.omitted).toBeUndefined();
    expect((await readResumeDirectives(root, 8192))?.current[0]?.createdAt).toBe(all[0]?.createdAt);
    await captureSessionHolds(root, sessionId, { continuation: { blockers: stops.slice(9) } });
    const board = await readResumeLead(root, false);
    expect(bytes(board)).toBeLessThanOrEqual(8192);
    expect(board.directives?.current.map((row) => row.text)).toEqual(stops);
    expect(board.directives?.current.every((row) => row.sessionId === sessionId)).toBe(true);
    const lean = await readResumeDirectives(root, bytes(stops.map((text) => ({ text }))) + 1);
    expect(lean?.current.some((row) => !row.id)).toBe(true);
    expect(
      lean?.current.filter((row) => row.sessionId === sessionId).length,
    ).toBeGreaterThanOrEqual(original.length);
    expect(lean?.omitted).toMatchObject({
      holds: stops.length - (lean?.current.length ?? 0),
      read: 'cleo session directive list',
    });
    expect(lean?.current.map((row) => row.text)).toEqual(stops.slice(-(lean?.current.length ?? 0)));
    expect(
      (await listLeadDirectives(root)).every((row) => row.createdAt && row.sessionId === sessionId),
    ).toBe(true);
  });

  it.each([
    86, 400,
  ])('T15716 keeps the source baseline through every %i-byte briefing cutoff', async (width) => {
    const stops = Array.from({ length: 30 }, (_, i) =>
      ('STOP release ' + i + ' Δ').padEnd(width - 1, 'x'),
    );
    await captureSessionHolds(root, 'ses_20261224202800_868802', {
      continuation: { blockers: stops },
    });
    const rows = await listLeadDirectives(root);
    for (let n = 1; n <= stops.length; n++) {
      const input = rows.slice(0, n);
      const baseline = fitDirectives(input, {
        holdBytes: DIRECTIVE_BUDGET_BYTES,
        detail: 'source',
      })!;
      const actual = fitDirectives(input, { holdBytes: DIRECTIVE_BUDGET_BYTES })!;
      expect(Buffer.byteLength(JSON.stringify(actual.current))).toBeLessThanOrEqual(
        DIRECTIVE_BUDGET_BYTES,
      );
      expect(actual.current.filter((row) => row.sessionId).length).toBeGreaterThanOrEqual(
        baseline.current.length,
      );
      const ids = actual.current.flatMap((row) => (row.id ? [row.id] : []));
      expect(ids).toEqual(input.slice(n - ids.length).map((row) => row.id));
      if (width === 86 && n === 15) {
        expect(actual.current).toHaveLength(15);
        expect(ids.length).toBeGreaterThan(0);
        expect(ids.length).toBeLessThan(15);
      }
      if ((width === 86 && n === 10) || (width === 400 && n === 4)) {
        expect(ids).toHaveLength(n);
      }
      expect(actual.current.map((row) => row.text)).toEqual(
        stops.slice(n - actual.current.length, n),
      );
      expect(actual.omitted?.holds ?? 0).toBe(n - actual.current.length);
    }
  });

  it('T15716 never loses an author or capture time to fit an ordinary rule', async () => {
    const blockers = Array.from({ length: 7 }, (_, i) => ('STOP release ' + i).padEnd(86, 'x'));
    await captureSessionHolds(root, 'ses_20261224202800_868802', { continuation: { blockers } });
    const first = await readResumeDirectives(root);
    expect(first?.current).toHaveLength(7);
    expect(first?.current.every((row) => row.id && row.sessionId && row.createdAt)).toBe(true);
    await addLeadDirective(root, { text: 'Ordinary rule. '.repeat(20).trim() });
    expect(await readResumeDirectives(root)).toMatchObject({
      current: first?.current,
      omitted: { holds: 0, others: 1, read: 'cleo session directive list' },
    });
  });

  it('T15716 preserves all twelve board authors and timestamps beside an ordinary rule', async () => {
    for (let i = 0; i < 12; i++)
      await captureSessionHolds(root, 'ses_' + i, { note: ('STOP release ' + i).padEnd(36, 'x') });
    const before = (await readResumeLead(root, false)).directives!.current;
    expect(before).toHaveLength(12);
    expect(before.every((row, i) => row.id && row.sessionId === 'ses_' + i && row.createdAt)).toBe(
      true,
    );
    const text = 'Ordinary rule. '.padEnd(86, 'x');
    await addLeadDirective(root, { text });
    const board = await readResumeLead(root, false);
    expect(board.directives?.current).toEqual([...before, expect.objectContaining({ text })]);
    expect(board.directives?.omitted).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
  });

  it('T15725 keeps a second root STOP and the cursor before spending room on rules', async () => {
    const progress = 'Progress. '.padEnd(3400, 'p');
    const stop = 'STOP root two until the audit completes. '.padEnd(1100, 's');
    await updateTask({ taskId: 'T1', notes: progress }, root);
    await updateTask({ taskId: 'T2', notes: stop }, root);
    const blockers = Array.from({ length: 6 }, (_, i) => ('STOP release ' + i).padEnd(180, 'x'));
    await captureSessionHolds(root, 'ses_20261224202800_868802', { continuation: { blockers } });
    for (const i of [1, 2]) await addLeadDirective(root, { text: ('Rule ' + i).padEnd(86, 'x') });
    const board = await readResumeLead(root, false);
    expect(board.roots.map((row) => row.note)).toEqual([
      expect.stringContaining(progress),
      expect.stringContaining(stop),
    ]);
    expect(board.directives?.current.slice(0, 6).map((row) => row.text)).toEqual(blockers);
    expect(board.recheckCursor).toMatch(/^lead\./);
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
  });

  it('T15725 keeps a visible root and restores STOP authors after paging', async () => {
    const note = 'Ordinary update. '.padEnd(5000, 'x');
    await updateTask({ taskId: 'T1', notes: note }, root);
    const blockers = Array.from({ length: 14 }, (_, i) => ('STOP release ' + i).padEnd(86, 'x'));
    const sessionId = 'ses_20261224202800_868802';
    await captureSessionHolds(root, sessionId, { continuation: { blockers } });
    // Never classify a free-text note as expendable. If its text fits alongside
    // the STOPs, keep it and the cursor. The ledger retains the full provenance.
    const visible = await readResumeLead(root, false);
    expect(visible.roots[0]?.note).toContain(note);
    expect(visible.recheckCursor).toMatch(/^lead\./);
    expect(visible.directives?.current.map((row) => row.text)).toEqual(blockers);
    expect(Buffer.byteLength(JSON.stringify(visible))).toBeLessThanOrEqual(8192);
    const ledger = await listLeadDirectives(root);
    expect(ledger.map((row) => row.text)).toEqual(blockers);
    expect(ledger.every((row) => row.sessionId === sessionId && row.createdAt)).toBe(true);
    // A longer root cannot fit even with text-only directives.
    await updateTask({ taskId: 'T1', notes: note.padEnd(6000, 'x') }, root);
    const board = await readResumeLead(root, false);
    const rows = board.directives!.current;
    expect(rows.map((row) => row.text)).toEqual(blockers);
    expect(rows.every((row) => row.sessionId === sessionId && row.createdAt)).toBe(true);
    expect(board.roots[0]).toMatchObject({ id: 'T1', withheld: true, beforeNote: 2 });
    expect(board.recheckCursor).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
  });

  it('T15716 sheds only the oldest board timestamps when space is tight', async () => {
    const blockers = Array.from({ length: 28 }, (_, i) => ('STOP release ' + i).padEnd(86, 'x'));
    await captureSessionHolds(root, 'ses_20261224202800_868802', { continuation: { blockers } });
    const initial = await readResumeLead(root, false);
    expect(initial.directives?.current.filter((row) => row.createdAt)).toHaveLength(28);
    // The lean projection now fits all 28 dates. Cross the actual boundary.
    const extra = Array.from({ length: 3 }, (_, i) => ('STOP later ' + i).padEnd(86, 'x'));
    await captureSessionHolds(root, 'ses_20261224202800_868803', {
      continuation: { blockers: extra },
    });
    const board = await readResumeLead(root, false);
    const rows = board.directives!.current;
    expect(rows.map((row) => row.text)).toEqual([...blockers, ...extra]);
    const dated = rows.filter((row) => row.createdAt);
    expect(dated.length).toBeGreaterThan(0);
    expect(dated.length).toBeLessThan(rows.length);
    expect(dated).toEqual(rows.slice(-dated.length));
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
  });

  it('stay in full on the board, resume and the hook evidence behind 30 later notes', async () => {
    const first = `Ship stable releases, not only canaries. ${'Keep this. '.repeat(60)}End.`;
    await addLeadDirective(root, { text: first });
    await addLeadDirective(root, { text: 'Never merge with --admin.', taskId: 'T2' });
    const note = getNativeTasksDb(root)?.prepare(
      'UPDATE tasks_tasks SET notes_json = ? WHERE id = ?',
    );
    const notes = Array.from({ length: 30 }, (_, i) => `Later note ${i} ${'x'.repeat(6000)}`);
    for (const id of ['T1', 'T2']) note?.run(JSON.stringify(notes), id);

    const expected = [
      expect.objectContaining({ taskId: 'T1', text: first }),
      expect.objectContaining({ taskId: 'T2', text: 'Never merge with --admin.' }),
    ];
    const board = await readResumeLead(root, false);
    expect(board).toMatchObject({ directives: { current: expected } });
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    // The notes gave way: only one of the two fits beside the directives.
    expect(board.roots.some((r) => r.withheld)).toBe(true);

    const summary = await computeResumeSummary(root);
    expect(summary.projectAnchors.directives?.current).toEqual(expected);
    const fitted = await computeFittedResumeBoard(root, {
      mbx: false,
      readMergeQueue: async () => ({ available: true, prs: [] }),
    });
    expect(fitted.board.summary?.projectAnchors.directives?.current).toEqual(expected);
    // The projection an agent reads is cut to a byte cap; the directives are not.
    const cut = capEnvelopeData(
      { ...fitted.board.summary, filler: Array(400).fill('y'.repeat(200)) },
      { fullView: 'cleo resume --full' },
    );
    expect(cut.capped).toBe(true);
    expect(cut.data).toMatchObject({ projectAnchors: { directives: { current: expected } } });

    const hook = await createLeadStartup(async () => ({
      success: true,
      data: await readResumeLead(root, false),
    }))({ projectRoot: root, projectId: PROJECT });
    expect(hook.board?.directives?.current).toEqual(expected);
  });

  it('binds the directives to the board cursor and leaves a project without any unchanged', async () => {
    getNativeTasksDb(root)
      ?.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
      .run('["Review the queue"]', 'T1');
    const none = await readResumeLead(root, false);
    expect(none).not.toHaveProperty('directives');
    expect(none.recheckCursor).toBeTruthy();
    await addLeadDirective(root, { text: 'Hold releases.' });
    expect((await readResumeLead(root, false)).recheckCursor).not.toBe(none.recheckCursor);
  });

  it('never refuses a directive for size: a read counts what does not fit and names the list', async () => {
    const stop = (i: number) => `STOP merging lane ${i} until its review is recorded.`;
    for (let i = 0; i < 45; i++) await captureSessionHolds(root, `ses_${i}`, { note: stop(i) });
    for (let i = 0; i < 4; i++)
      await addLeadDirective(root, { text: `Rule ${i}. ${'Keep this. '.repeat(60)}` });
    const all = await listLeadDirectives(root);
    expect(all).toHaveLength(49);

    const board = await readResumeLead(root, false);
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    const shown = board.directives?.current.map((d) => d.text) ?? [];
    // Every STOP whole, before any other directive.
    expect(shown).toEqual(Array.from({ length: 45 }, (_, i) => stop(i)));
    expect(board.directives?.omitted).toEqual({
      holds: 0,
      others: 4,
      read: 'cleo session directive list',
    });
    const hook = await createLeadStartup(async () => ({ success: true, data: board }))({
      projectRoot: root,
      projectId: PROJECT,
    });
    expect(hook.incomplete).toContain('directives');
    // The full board has the room, so it shows every STOP.
    const { board: full } = await computeFittedResumeBoard(root, {
      mbx: false,
      readMergeQueue: async () => ({ available: true, prs: [] }),
    });
    expect(full.summary?.projectAnchors.directives).toMatchObject({
      current: all.slice(0, 45).map(({ id, text }) => ({ id, text })),
      omitted: { holds: 0, others: 4 },
    });
  });

  it('refuses blank text, a credential and an unknown task without writing', async () => {
    const secret = `Use ${'ghp_'}${'a1B2'.repeat(9)}`;
    for (const input of [{ text: '  ' }, { text: secret }, { text: 'Go', taskId: 'T404' }])
      await expect(addLeadDirective(root, input)).rejects.toMatchObject({
        fix: expect.any(String),
      });
    expect(await listLeadDirectives(root)).toEqual([]);
  });
});

describe('replacing and retiring a directive (T15642 AC2)', () => {
  it('keeps the old text listed as superseded or retired, with why', async () => {
    const { directive: a } = await addLeadDirective(root, { text: 'Three reviewers.' });
    const { directive: b, superseded } = await replaceLeadDirective(root, {
      id: a.id,
      text: 'Two reviewers.',
      reason: 'Owner changed it',
    });
    expect(superseded).toMatchObject({ id: a.id, state: 'superseded', supersededBy: [b.id] });
    expect(b).toMatchObject({ state: 'current', supersedes: a.id, taskId: 'T1' });
    expect(await readResumeDirectives(root)).toMatchObject({
      current: [{ id: b.id, text: 'Two reviewers.', supersedes: a.id }],
      superseded: 1,
      retired: 0,
      cli: 'cleo session directive list',
    });

    await retireLeadDirective(root, { id: b.id, reason: 'Release shipped' });
    expect(await listLeadDirectives(root)).toMatchObject([
      { text: 'Three reviewers.', state: 'superseded', reason: 'Owner changed it' },
      { text: 'Two reviewers.', state: 'retired', reason: 'Release shipped' },
    ]);
    expect(await readResumeDirectives(root)).toMatchObject({
      current: [],
      superseded: 1,
      retired: 1,
    });
    for (const id of [a.id, b.id, 'missing']) {
      await expect(replaceLeadDirective(root, { id, text: 'Again' })).rejects.toThrow();
      await expect(retireLeadDirective(root, { id, reason: 'Again' })).rejects.toThrow();
    }
    expect(await listLeadDirectives(root)).toHaveLength(2);
  });

  it('refuses the later of two concurrent replacements and keeps every concurrent add', async () => {
    const { directive } = await addLeadDirective(root, { text: 'Base' });
    // A second writer on its own connection holds the write lock with an uncommitted replacement.
    const peer = new Worker(
      `const { DatabaseSync } = require('node:sqlite');
       const { parentPort, workerData } = require('node:worker_threads');
       const db = new DatabaseSync(workerData.file);
       db.exec('BEGIN IMMEDIATE');
       const add = db.prepare("INSERT INTO tasks_lead_records (id, kind, body_json, supersedes, created_at) VALUES (?, 'directive', ?, ?, '2099-01-01T00:00:00.000Z')");
       add.run('peer-replace', '{"text":"Peer replacement"}', workerData.id);
       add.run('peer-add', '{"text":"Peer hold"}', null);
       parentPort.postMessage('locked');
       setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);`,
      {
        eval: true,
        workerData: { file: resolveDualScopeDbPath('project', root), id: directive.id },
      },
    );
    const exited = new Promise((resolve) => peer.once('exit', resolve));
    await new Promise((resolve, reject) => {
      peer.once('message', resolve);
      peer.once('error', reject);
    });
    await expect(
      replaceLeadDirective(root, { id: directive.id, text: 'My replacement' }),
    ).rejects.toMatchObject({
      code: ExitCode.VERSION_CONFLICT,
      message: expect.stringContaining('peer-replace'),
      fix: expect.stringContaining('cleo session directive list'),
    });
    await exited;
    await addLeadDirective(root, { text: 'My hold' });
    expect((await texts())?.sort()).toEqual(['My hold', 'Peer hold', 'Peer replacement']);
  });

  it('shows both when two devices replaced the same directive, and names an unreadable one', async () => {
    const { directive } = await addLeadDirective(root, { text: 'Base' });
    const insert = getNativeTasksDb(root)?.prepare(
      `INSERT INTO tasks_lead_records (id, kind, body_json, supersedes, created_at)
       VALUES (?, ?, ?, ?, '2099-01-01T00:00:00.000Z')`,
    );
    insert?.run('peer-1', 'directive', '{"text":"From A"}', directive.id);
    insert?.run('peer-2', 'directive', '{"text":"From B"}', directive.id);
    insert?.run('peer-3', 'directive', 'not json', null);
    insert?.run('peer-4', 'a-later-kind', '{}', null);
    expect((await listLeadDirectives(root))[0]).toMatchObject({
      state: 'superseded',
      supersededBy: ['peer-1', 'peer-2'],
      closedAt: '2099-01-01T00:00:00.000Z',
    });
    expect(await texts()).toEqual([
      'From A',
      'From B',
      expect.stringContaining('Unreadable directive peer-3'),
    ]);
  });
});

describe('a STOP written only at session end (T15642 AC3)', () => {
  it('keeps the author and capture time after a reader and five workers end, until retirement (T15716)', async () => {
    await updateTask(
      { taskId: 'T1', notes: 'Check T2 before shipping.', checkpointTask: 'T2' },
      root,
    );
    const text = 'STOP shipping build 72 until the owner confirms the target.';
    const sessionId = 'ses_author';
    await end(sessionId, text);
    const [record] = await listLeadDirectives(root);
    if (!record) throw new Error('The writer ended without a recorded hold');
    expect(record.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const capture = { text, sessionId, createdAt: record.createdAt, source: 'session-end' };
    const check = async () => {
      const summary = await computeResumeSummary(root);
      expect(summary.projectAnchors.directives?.current).toMatchObject([capture]);
      const board = await readResumeLead(root, false);
      expect(board).toMatchObject({
        directives: { current: [capture] },
        leadTransfer: { authorized: false },
      });
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      const view = await computeLeadContinuity(root, { mbx: false, prs: false });
      expect(view).toMatchObject({
        transferAuthorized: false,
        holds: [{ text, sessionId, at: record.createdAt, directiveId: record.id }],
      });
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(4096);
    };
    await end('ses_reader', 'Read the board.');
    await check();
    for (let i = 0; i < 5; i++) await end('ses_worker_' + i, 'Updated the changelog.');
    await check();
    await retireLeadDirective(root, { id: record.id, reason: 'Target confirmed.' });
    expect((await computeResumeSummary(root)).projectAnchors.directives?.current).toEqual([]);
    const after = await readResumeLead(root, false);
    expect(after.directives?.current).toEqual([]);
    expect(after).not.toHaveProperty('recentSessionHolds');
    const resumed = await computeLeadContinuity(root, { mbx: false, prs: false });
    expect(resumed).toMatchObject({ holds: [], transferAuthorized: false });
  });

  it('stays on the lead board after a later unrelated session ends', async () => {
    const stop = 'STOP: no merges until the owner replies.\nPR 81 is not reviewed.';
    await end('ses_lead', `Reviewed the queue.\n\n${stop}\n\nNext, read the plan.`, [
      'HOLD the release for receipt 7',
      'Waiting on CI',
    ]);
    await end('ses_worker', 'Stopped the watcher after the build. Nothing on hold.');
    const board = await readResumeLead(root, false);
    expect(board).toMatchObject({
      directives: {
        current: [
          { taskId: 'T1', text: stop, source: 'session-end', sessionId: 'ses_lead' },
          { text: 'HOLD the release for receipt 7', source: 'session-end' },
        ],
      },
      // The scan of old handoffs repeats only what no directive carries.
      recentSessionHolds: [{ sessionId: 'ses_lead', blockers: ['Waiting on CI'] }],
    });
    expect(board).not.toHaveProperty('recentSessionHolds.0.note');
    expect((await listLeadDirectives(root))[0]?.agent).toBe('agent-ses_lead');
  });

  it('leaves every lead view once retired, while a hold from before directives existed stays', async () => {
    await end('ses_new', 'STOP: wait for signoff');
    const accessor = await getTaskAccessor(root);
    const [session] = await accessor.loadSessions({ id: 'ses_new' });
    if (!session) throw new Error('no session');
    // Stored straight on the session, as a build without directives left it.
    await accessor.upsertSingleSession({
      ...session,
      id: 'ses_old',
      handoffJson: JSON.stringify({ note: 'HOLD: old release' }),
      debriefJson: null,
    });
    const [directive] = await listLeadDirectives(root);
    await retireLeadDirective(root, { id: directive?.id ?? '', reason: 'Signed off' });
    const board = await readResumeLead(root, false);
    expect(board).toMatchObject({
      directives: { current: [], retired: 1 },
      recentSessionHolds: [{ sessionId: 'ses_old', note: 'HOLD: old release' }],
    });
    expect(JSON.stringify(board)).not.toContain('wait for signoff');
    expect(JSON.stringify((await computeResumeSummary(root)).projectAnchors)).not.toContain(
      'wait for signoff',
    );
    // The history read and the directive list still have it.
    expect((await readSessionHoldPage(root))?.holds).toHaveLength(2);
    expect(await listLeadDirectives(root)).toMatchObject([{ state: 'retired' }]);
  });

  it('records every hold of a note, and shows the note while one of them is not recorded', async () => {
    const first = 'STOP: no merges until review.';
    const second = 'Hold the release until QA signs off.';
    await end('ses_two', `${first}\n\n${second}`);
    expect(await texts()).toEqual([first, second]);
    expect(await readResumeLead(root, false)).not.toHaveProperty('recentSessionHolds');
    // The handoff gains a hold that no capture saw.
    const accessor = await getTaskAccessor(root);
    const [session] = await accessor.loadSessions({ id: 'ses_two' });
    if (!session) throw new Error('no session');
    const note = `${first}\n\n${second}\n\n- [ ] STOP the canary.`;
    await accessor.upsertSingleSession({
      ...session,
      handoffJson: JSON.stringify({ note }),
      debriefJson: null,
    });
    expect(await readResumeLead(root, false)).toMatchObject({
      recentSessionHolds: [{ sessionId: 'ses_two', note }],
    });
  });

  it('records every form, and keeps it past the scan window', async () => {
    await end('ses_forms', '[STOP] No deploys.\n\n- [ ] STOP the canary.', [
      'Stop merging until the owner replies',
    ]);
    const forms = [
      '[STOP] No deploys.',
      '- [ ] STOP the canary.',
      'Stop merging until the owner replies',
    ];
    expect(await texts()).toEqual(forms);
    const accessor = await getTaskAccessor(root);
    const [session] = await accessor.loadSessions({ id: 'ses_forms' });
    if (!session) throw new Error('no session');
    // Two holds from before directives existed, then more ends than one scan reads.
    for (const [id, at] of [
      ['ses_legacy_a', '2025-01-01T00:00:00.000Z'],
      ['ses_legacy_b', '2025-01-02T00:00:00.000Z'],
    ] as const)
      await accessor.upsertSingleSession({
        ...session,
        id,
        endedAt: at,
        handoffJson: JSON.stringify({ note: `HOLD: ${id}` }),
        debriefJson: null,
      });
    for (let i = 0; i < 51; i++)
      await accessor.upsertSingleSession({
        ...session,
        id: `ses_later_${i}`,
        endedAt: '2026-02-01T00:00:00.000Z',
        handoffJson: JSON.stringify({ note: 'Routine.' }),
        debriefJson: null,
      });
    const board = await readResumeLead(root, false);
    expect(board.directives?.current.map((d) => d.text)).toEqual(forms);
    const legacy = ['ses_legacy_b', 'ses_legacy_a'].map((sessionId) => ({
      sessionId,
      note: `HOLD: ${sessionId}`,
    }));
    expect(board).toMatchObject({ recentSessionHolds: legacy });
    expect(board).not.toHaveProperty('unscannedSessions');
    const first = await readSessionHoldPage(root);
    expect(first?.unscannedSessions).toBe(4);
    const older = await readSessionHoldPage(root, first?.nextCursor ?? '');
    expect(older?.holds.map((row) => row.sessionId)).toEqual([
      'ses_forms',
      'ses_legacy_b',
      'ses_legacy_a',
    ]);
    expect(older).not.toHaveProperty('unscannedSessions');
    const hook = await createLeadStartup(async () => ({ success: true, data: board }))({
      projectRoot: root,
      projectId: PROJECT,
    });
    expect(hook.board).toMatchObject({ recentSessionHolds: legacy });
  });

  it('adds nothing on a retry, even after the directive was retired', async () => {
    const handoff = { note: 'STOP. Do not deploy.' };
    const [id] = await captureSessionHolds(root, 'ses_a', handoff);
    expect(await captureSessionHolds(root, 'ses_a', handoff)).toEqual([]);
    expect(await captureSessionHolds(root, 'ses_b', handoff)).toEqual([]);
    await retireLeadDirective(root, { id: id ?? '', reason: 'Deployed' });
    expect(await captureSessionHolds(root, 'ses_a', handoff)).toEqual([]);
    expect(await captureSessionHolds(root, 'ses_b', handoff)).toHaveLength(1);
  });

  it('records a long hold whole, counts it where it does not fit, and never stores a credential', async () => {
    const long = `STOP ${'x'.repeat(DIRECTIVE_BUDGET_BYTES)}`;
    await captureSessionHolds(root, 'ses_long', { note: long });
    expect(await listLeadDirectives(root)).toMatchObject([{ text: long }]);
    expect(await readResumeDirectives(root)).toMatchObject({
      current: [],
      omitted: { holds: 1, others: 0 },
    });
    expect((await readResumeLead(root, false)).directives).toMatchObject({
      current: [{ text: long }],
    });
    const secret = `${'ghp_'}${'a1B2'.repeat(9)}`;
    await captureSessionHolds(root, 'ses_key', { note: `STOP using ${secret} today` });
    expect(JSON.stringify(await listLeadDirectives(root))).not.toContain(secret);
    expect(await listLeadDirectives(root)).toHaveLength(2);
  });

  it('takes each paragraph from its first hold line on, as isSessionHold decides', () => {
    expect(sessionHolds('Routine.\nSTOP a\nwhy\nHOLD b\n\nDone.\n\n- [ ] STOP c')).toEqual([
      'STOP a\nwhy\nHOLD b',
      '- [ ] STOP c',
    ]);
    expect(sessionHolds(null, ['HOLD the tag', 'Waiting on CI'])).toEqual(['HOLD the tag']);
    expect(sessionHolds('Stop hook fixed.\n\nDone. Stop the server.')).toEqual([]);
    // One detector: what counts as a hold is tested with it, never decided here.
    for (const text of [
      '[STOP] now',
      'Stop merging until review',
      'Hold: the tag',
      'Done. STOP, wait.',
      'Done. Stop the server.',
      'Stop hook fixed.',
      'I stopped the job.',
      'STOPPED cleanly.',
    ]) {
      const kept = isSessionHold(text) ? [text] : [];
      expect(sessionHolds(text)).toEqual(kept);
      expect(sessionHolds(null, [text])).toEqual(kept);
    }
  });
});
