/** Recovery of the ordered PR queue (T14919; apart from resume-board.test.ts since T16376). */
import { writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { ResumeLeadView } from '@cleocode/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeProjectResumeAnchors } from '../../project-info.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { resolveDualScopeDbPath } from '../../store/dual-scope-db.js';
import { readResumeLead } from '../resume-board.js';
import {
  ANCHOR_PROJECT,
  AT,
  anchors,
  PAST,
  root,
  session,
  useResumeProject,
} from './helpers/resume-board.js';
import {
  continuation,
  head,
  link,
  note,
  openHead,
  pr,
  queue,
  read,
  refused,
  save,
  saved,
  shortened,
  stamp,
} from './helpers/resume-lead-evidence.js';

useResumeProject();

describe('project anchors beyond recent sessions', () => {
  beforeEach(() => {
    const sandbox = process.env.CLEO_TEST_ALLOWED_DB_ROOTS;
    if (!sandbox) throw new Error('Anchor fixtures require the standard Vitest sandbox');
    const inside = relative(sandbox, root);
    expect(inside).not.toMatch(/^\.\.(?:[\\/]|$)/);
    expect(isAbsolute(inside)).toBe(false);
    expect(process.env.CLEO_TEST_ENV_SANITIZED).toBe('1');
    expect(resolveDualScopeDbPath('project', root)).toBe(join(root, '.cleo', 'cleo.db'));
    expect(resolveDualScopeDbPath('global')).toBe(join(sandbox, 'cleo.db'));
  });
  describe('T15464 typed lead evidence', () => {
    beforeEach(() => {
      writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9002', 'T9003'] }));
      continuation();
      queue({ number: 401, head }, pr);
    });
    describe('T15485 linked checkpoints', () => {
      beforeEach(async () => {
        await openHead(430);
        note('T9001', 'Historical lead note. Zero open PRs.');
        queue({ number: 430, head });
      });

      describe('T15675 ordered queue recovery', () => {
        const other = 'f'.repeat(40);
        const disposition = 'HOLD until review Δ';
        const rows = [
          { number: 431, head: other, disposition, extra: 'unrelated source text' },
          { number: 430, head },
        ];
        const declared = {
          source: 'declared',
          entries: [
            [431, other, disposition],
            [430, head, null],
          ],
        };
        const long = 'private background '.repeat(510);
        const declare = (detail = long) =>
          note('T9002', stamp + JSON.stringify({ openPRs: rows, detail }));
        const listing = (second = other) =>
          JSON.stringify({
            data: {
              repository: {
                id: 'repo',
                p430: { number: 430, state: 'OPEN' },
                pullRequests: {
                  totalCount: 2,
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    { number: 431, headRefOid: second },
                    { number: 430, headRefOid: head },
                  ],
                },
              },
            },
          });
        const live = () => readResumeLead(root, false, true);

        it('T15863 limits a receipt-only save to its primary and rejects an altered source', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
          try {
            await link();
            note('T9002', 'Review the queue.');
            await save();
            const next = '52307e53'.padEnd(40, 'e');
            gh.mockResolvedValue(listing().replace(head, next));
            const board = await live();
            expect(board.prCheck.headChanges).toMatchObject({
              scope: 'primary-only',
              rows: [{ number: 430, oldSha: head, newSha: next }],
            });
            expect(board.prCheck.savedQueue).toBe('unknown');
            expect(board.handoff.success).toBe(false);
            expect(gh).toHaveBeenCalledTimes(2);
            note('T9002', 'STOP. The instructions changed.');
            const changed = await live();
            expect(changed.prCheck.headChanges).toBeUndefined();
            expect(JSON.stringify(changed)).toContain('STOP');
          } finally {
            gh.mockRestore();
          }
        });

        it('T15863 recovers the rest of a queue across open head changes without carrying authority', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          await link();
          declare('');
          await save();
          await (await getTaskAccessor(root)).appendLog({
            action: 'review.verdict',
            taskId: 'T9002',
            actor: 'fixture-reviewer',
            timestamp: AT,
            details: {
              id: 'old',
              taskId: 'T9002',
              ac: 'AC1',
              prNumber: 430,
              headSha: head,
              verdict: 'met',
              createdAt: AT,
            },
          });
          const next = 'd'.repeat(40);
          const payload = JSON.parse(listing());
          const repo = payload.data.repository;
          repo.pullRequests.nodes[1].headRefOid = next;
          gh.mockResolvedValue(JSON.stringify(payload));
          const primary = {
            number: 430,
            oldSha: head,
            newSha: next,
            historical: { verdicts: [{ ac: 'AC1', verdict: 'met' }] },
          };
          const changes = {
            state: 'head-moved',
            scope: 'queue',
            fix: 'cleo review refresh --task T9002',
            rows: [primary],
          };
          const before = await live();
          expect(before.prCheck.headChanges).toEqual(changes);
          expect(before.openPrHeads).toContainEqual({ number: 431, headRefOid: other });
          await link('T9002', next);
          expect((await live()).prCheck.headChanges).toEqual(changes);
          const newer = 'e'.repeat(40);
          repo.pullRequests.nodes[0].headRefOid = newer;
          gh.mockResolvedValue(JSON.stringify(payload));
          const both = {
            ...changes,
            rows: [
              {
                number: 431,
                oldSha: other,
                newSha: newer,
                historical: { disposition, verdicts: [] },
              },
              primary,
            ],
          };
          const board = await live();
          expect(board.prCheck.headChanges).toEqual(both);
          expect(board).toMatchObject({
            handoff: { success: false },
            leadTransfer: { authorized: false },
            recheckCursor: null,
          });
          expect(board.roots.map((row) => row.id)).toEqual(before.roots.map((row) => row.id));
          const { computeLeadContinuity } = await import('../resume-board.js');
          const view = await computeLeadContinuity(root, { mbx: false, prs: true });
          expect(view?.prs.headChanges).toEqual(both);
          expect(view).toMatchObject({
            status: 'unconfirmed',
            transferAuthorized: false,
            cursor: null,
            blockers: saved.blockers,
          });
          for (const page of [board, view])
            expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
          repo.pullRequests.nodes.pop();
          repo.pullRequests.totalCount = 1;
          for (const state of ['MERGED', 'CLOSED']) {
            repo.p430.state = state;
            gh.mockResolvedValue(JSON.stringify(payload));
            expect((await live()).prCheck.headChanges).toBeUndefined();
            expect(
              (await computeLeadContinuity(root, { mbx: false, prs: true }))?.prs.headChanges,
            ).toBeUndefined();
          }
          gh.mockRestore();
        });

        it('T15814 refuses a moved secondary head before saving the declared queue', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing('d'.repeat(40)));
          await link();
          declare('');
          await expect(save()).rejects.toMatchObject({
            message: expect.stringContaining('PR #431 moved or closed.'),
            fix: expect.stringContaining('cleo review refresh --task T9002'),
          });
          expect(gh).toHaveBeenCalledTimes(1);
          expect((await read()).roots[0]?.total).toBe(1);
        });

        it.each([
          ['listing', 25, 5500],
          ['listing', 40, 4500],
          ['declared', 10, 5500],
          ['declared', 25, 3500],
          ['declared', 40, 1500],
        ] as const)('preserves the cursor and all roots for %s of %i with a %i byte hold', async (source, count, bytes) => {
          const train = await import('../../tasks/merge-train.js');
          const items = Array.from({ length: count }, (_, i) => ({ number: 430 + i, head }));
          const payload = JSON.parse(listing());
          payload.data.repository.pullRequests.totalCount = count;
          payload.data.repository.pullRequests.nodes = items.map((row) => ({
            number: row.number,
            headRefOid: row.head,
          }));
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            await link();
            if (source === 'declared') queue(...items);
            else note('T9002', 'Review before acting');
            const hold = 'STOP '.padEnd(bytes, 'x');
            note('T9003', hold);
            const { task } = await save();
            expect(task.notes?.at(-1)).toContain('"savedPrQueue"');
            gh.mockClear();
            const board = await live();
            expect(gh).toHaveBeenCalledTimes(1);
            expect(board.handoff).toMatchObject({
              success: true,
              data: { savedNextAction: saved.savedNextAction, blockers: saved.blockers },
            });
            expect(board.leadTransfer.authorized).toBe(false);
            expect(board.roots[2]?.note).toBe(hold);
            expect(board.roots[1]?.note).toBeTruthy();
            expect(board.prCheck).toMatchObject({ savedQueue: 'matches' });
            expect(board.recheckCursor).toBeTruthy();
            expect((await live()).recheckCursor).toBe(board.recheckCursor);
            expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
            expect(board.roots[0]?.queueRead).toMatchObject({
              count,
              cli: 'cleo show T9001 --recent-notes 1 --before-note 2',
            });
            if (source === 'listing') {
              expect(board.roots[0]?.queueRead?.listing).toEqual(
                Object.fromEntries(items.map((row) => [row.number, row.head])),
              );
            }
            const { createLeadStartup } = await import('../lead-startup.js');
            const host = createLeadStartup(async () => ({ success: true, data: board }));
            const result = await host({ projectRoot: root, projectId: board.projectId! });
            expect(result.board).not.toBeNull();
            expect(result.incomplete).not.toContain('notes');
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps the newest STOP when a listing leaves only a partial session page (T15675)', async () => {
          const train = await import('../../tasks/merge-train.js');
          const payload = JSON.parse(listing());
          const nodes = Array.from({ length: 40 }, (_, i) => ({
            number: 430 + i,
            headRefOid: head,
          }));
          Object.assign(payload.data.repository.pullRequests, { totalCount: nodes.length, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            await link();
            note('T9002', 'Review before acting');
            const rootStop = 'STOP '.padEnd(4000, 'x');
            note('T9003', rootStop);
            const newest = 'STOP '.padEnd(1000, 'y');
            const accessor = await getTaskAccessor(root);
            for (let i = 0; i < 21; i++) {
              await accessor.upsertSingleSession({
                ...session('ses_hold_' + i, 'ended'),
                endedAt: new Date(Date.UTC(2026, 11, 21, 12, 0, i)).toISOString(),
                handoffJson: JSON.stringify({
                  note: i === 20 ? newest : ('STOP: check ' + i).padEnd(i < 16 ? 160 : 20, 'z'),
                }),
              });
            }
            await save();
            // A changed head invalidates the action. Preserve the instructions
            // before spending any of the first page on the obsolete listing.
            payload.data.repository.pullRequests.nodes[0].headRefOid = other;
            gh.mockResolvedValue(JSON.stringify(payload));
            for (const compact of [false, true]) {
              gh.mockClear();
              const board = await readResumeLead(root, false, true, compact);
              expect(gh).toHaveBeenCalledTimes(1);
              expect(board.handoff.success).toBe(false);
              expect(board.roots[2]?.note).toBe(rootStop);
              if (!('recentSessionHolds' in board) || !Array.isArray(board.recentSessionHolds))
                throw Error('expected a partial session page');
              const visible = board.recentSessionHolds;
              expect(visible[0]?.note).toBe(newest);
              expect(visible.length).toBeGreaterThan(1);
              expect(visible.length).toBeLessThan(21);
              expect(board).toMatchObject({
                omittedSessionHolds: 21 - visible.length,
                sessionHoldsIncomplete: 'cleo session board --lead --cursor holds.first',
                recheckCursor: null,
                leadTransfer: { authorized: false },
              });
              expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
            }
          } finally {
            gh.mockRestore();
          }
        });

        /** The total may make way in a full view only while no hold is out of sight uncounted (T15688). */
        const expectCounted = (
          view: ResumeLeadView | null | undefined,
          holds: readonly string[],
          label: string,
        ) => {
          if (view?.holdsTotal) return;
          const whole = holds.every((text) => view?.holds.some((hold) => hold.text === text));
          const counted =
            view?.holdsCheck?.includes('cleo session board --cursor rules') ||
            view?.omitted?.some((row) => row.section === 'holds' && row.count && row.read);
          expect(whole || counted, `${label}: a hold is out of sight without a count`).toBeTruthy();
        };
        const checkHolds = async (
          source: 'declared' | 'listing',
          count: number,
          sourceBytes: number,
          rootBytes: number,
          sessionBytes: number,
          baseline?: { root: number; full: number; compact: number },
          movement: 'none' | 'primary' | 'secondary' = 'none',
        ) => {
          const train = await import('../../tasks/merge-train.js');
          const items = Array.from({ length: count }, (_, i) => ({
            number: 430 + i,
            head,
            ...(source === 'declared' && { disposition: 'HOLD ' + i }),
          }));
          const payload = JSON.parse(listing());
          Object.assign(payload.data.repository.pullRequests, {
            totalCount: count,
            nodes: items.map(({ number, head }) => ({ number, headRefOid: head })),
          });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          const fit = vi.spyOn(await import('../resume-lead-view.js'), 'fitLeadView');
          try {
            if (!baseline) await link();
            note('T9001', 'Historical lead note. Zero open PRs.');
            const detail = 'x'.repeat(sourceBytes);
            if (source === 'declared')
              note('T9002', stamp + JSON.stringify({ detail, openPRs: items }));
            else note('T9002', detail || 'Review before acting');
            const rootStop = rootBytes ? 'STOP '.padEnd(rootBytes, 'x') : 'ok';
            const sessionStop = sessionBytes ? 'STOP '.padEnd(sessionBytes, 'y') : 'routine';
            note('T9003', rootStop);
            await (await getTaskAccessor(root)).upsertSingleSession({
              ...session('ses_hold', 'ended'),
              endedAt: '2026-12-21T12:00:01.000Z',
              handoffJson: JSON.stringify({ note: sessionStop }),
            });
            await save();
            if (movement !== 'none') {
              payload.data.repository.pullRequests.nodes[
                movement === 'primary' ? 0 : 1
              ].headRefOid = other;
              gh.mockResolvedValue(JSON.stringify(payload));
            }
            let confirmed = false;
            for (const compact of [false, true]) {
              gh.mockClear();
              const board = await readResumeLead(root, false, true, compact);
              expect(gh).toHaveBeenCalledTimes(1);
              const label = [
                movement,
                source,
                count,
                sourceBytes,
                rootBytes,
                sessionBytes,
                compact,
              ].join('/');
              if (!baseline || (rootBytes && rootBytes <= baseline.root)) {
                expect(board.roots[2]?.note, label).toBe(rootStop);
              }
              if (!compact) confirmed = board.handoff.success;
              if (movement !== 'none') {
                expect(board.handoff.success, label).toBe(false);
                expect(board.recheckCursor, label).toBeNull();
              } else if (!baseline) {
                // A long source note no longer refuses a verified handoff (T15916).
                expect(board.handoff.success, label).toBe(true);
                if (sourceBytes) expect(board.handoffState, label).toBe('partial');
              }
              if (
                baseline &&
                sessionBytes &&
                sessionBytes <= (compact ? baseline.compact : baseline.full)
              ) {
                expect(board, label).toMatchObject({ recentSessionHolds: [{ note: sessionStop }] });
              }
              expect(JSON.stringify(board), label).toContain('Preserve Δ.');
              expect(board.leadTransfer.authorized).toBe(false);
              if ('recentSessionHolds' in board && typeof board.recentSessionHolds === 'string') {
                expect(board.recentSessionHolds).toBe(
                  'cleo session board --lead --cursor holds.first',
                );
                expect(board.recheckCursor).toBeNull();
              } else if (sessionBytes)
                expect(board).toMatchObject({ recentSessionHolds: [{ note: sessionStop }] });
              expect(Buffer.byteLength(JSON.stringify(board)), label).toBeLessThanOrEqual(8192);
            }
            const { computeLeadContinuity } = await import('../resume-board.js');
            gh.mockClear();
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            const label = [source, count, sourceBytes, rootBytes, sessionBytes, 'resume'].join('/');
            expect(gh, label).toHaveBeenCalledTimes(1);
            if (view && view.checkpoint.ownerWait === undefined) {
              // No wait observed. Keep the original cursor and holds if even plain unknown cannot fit.
              const marker = Buffer.byteLength(',"ownerWait":{"state":"unknown"}');
              expect(view.budget.bytes + marker + 48, label).toBeGreaterThan(
                view.budget.limitBytes,
              );
              expect(fit.mock.results[0], label).toMatchObject({
                type: 'return',
                value: { cursor: view.cursor, holds: view.holds },
              });
            } else expect(view?.checkpoint.ownerWait, label).toEqual({ state: 'unknown' });
            expect(view?.savedNextAction, label).toBe(saved.savedNextAction);
            expect(view?.transferAuthorized, label).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(view)), label).toBeLessThanOrEqual(8192);
            if (!confirmed) expect(view?.status, label).toBe('unconfirmed');
            const visible = view?.holds.map((hold) => hold.text);
            if (rootBytes) expect(visible, label).toContain(rootStop);
            expectCounted(view, rootBytes ? [rootStop] : [], label);
            // Bare resume on bd71a00f54 also fits a 1 KB session STOP
            // beside a 6 KB root STOP for these five small-source cases.
            const lastFits = sourceBytes === 0 && (source === 'listing' || count === 2);
            const threshold =
              rootBytes <= 1500
                ? 4200
                : rootBytes <= 4000
                  ? 2500
                  : rootBytes <= 5000 || lastFits
                    ? 1000
                    : 0;
            if (sessionBytes && sessionBytes <= threshold)
              expect(visible, label).toContain(sessionStop);
            if (sessionBytes && !visible?.includes(sessionStop)) {
              expect(view?.status, label).toBe(confirmed ? 'partial' : 'unconfirmed');
              if (!confirmed) expect(view?.partial, label).toBe(true);
              expect(view?.omitted, label).toContainEqual({
                section: 'holds',
                count: 1,
                read: 'cleo session board --lead --cursor holds.first',
              });
            }
          } finally {
            fit.mockRestore();
            gh.mockRestore();
          }
        };

        it.each([
          ['listing', 40, 0, 6000, 1000],
          ['declared', 2, 0, 6000, 1000],
          ['listing', 40, 0, 5000, 2500],
          ['listing', 40, 0, 5000, 4200],
          ['listing', 40, 9000, 5000, 2500],
          ['listing', 40, 9000, 5000, 4200],
          ['declared', 15, 0, 5000, 2500],
          ['declared', 15, 0, 5000, 4200],
          ['declared', 25, 9000, 5000, 2500],
          ['declared', 25, 9000, 5000, 4200],
          ['declared', 40, 0, 1500, 2500],
          ['declared', 40, 0, 1500, 4200],
          ['declared', 40, 9000, 5000, 2500],
        ] as const)('retains the root STOP with %s %i heads, %i bytes of background and %i/%i byte root and session holds', async (source, count, sourceBytes, rootBytes, sessionBytes) => {
          await checkHolds(source, count, sourceBytes, rootBytes, sessionBytes);
        });

        // Measured against bd71a00f54. Each row corresponds to 0–4 KB of
        // source text. The first number is the largest visible root STOP.
        // The next six limits are the largest visible session STOP at each
        // root size, followed by compact limits only where they differ.
        // Require every previously visible STOP, allow improvements.
        const replay = process.env.LEAD_CONTINUITY_REPLAY === '1';
        // T15706. Measured on 5d0c5cf26f, before owner waits. Each row has root and
        // newest session bytes, then the minimums with a stable and (if different)
        // changed queue. The arrays index 0, 5, ... 25 older holds. -1 means the
        // newest session STOP was paged. Every nonnegative count requires it.
        type Floor = [board: number[], resume: number[], threeNotes: number, previewAt: number[]];
        const floors: [number, number, Floor, Floor?][] = [
          [
            0,
            0,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 2, [0, 15, 20]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 5, [0, 15, 20]],
          ],
          [
            0,
            500,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 2, [10, 15]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 4, [10, 15]],
          ],
          [
            0,
            1000,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 1, [10]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 3, [10]],
          ],
          [
            0,
            1500,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 1, [10]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 3, [10]],
          ],
          [
            1000,
            0,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 1, [10]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 3, [10]],
          ],
          [
            1000,
            500,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 1, [10]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 3, [10]],
          ],
          [
            1000,
            1000,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 0, [5]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 2, [5]],
          ],
          [
            1000,
            1500,
            [[0, 5, 10, 15, 20, 23], [0, 5, 10, 15, 20, 25], 0, [5]],
            [[0, 5, 10, 15, 20, 23], [0, 5, 10, 15, 20, 25], 2, [5]],
          ],
          [
            2000,
            0,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 0, [5]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 2, [5]],
          ],
          [
            2000,
            500,
            [[0, 5, 10, 15, 20, 23], [0, 5, 10, 15, 20, 25], 0, [5]],
            [[0, 5, 10, 15, 20, 23], [0, 5, 10, 15, 20, 25], 2, [5]],
          ],
          [
            2000,
            1000,
            [[0, 5, 10, 15, 18, 21], [0, 5, 10, 15, 20, 25], 0, [0, 5]],
            [[0, 5, 10, 15, 18, 21], [0, 5, 10, 15, 20, 25], 2, [0, 5]],
          ],
          [
            2000,
            1500,
            [[0, 5, 10, 13, 16, 19], [0, 5, 10, 15, 20, 25], 0, [0]],
            [[0, 5, 10, 13, 16, 19], [0, 5, 10, 15, 20, 25], 1, [0]],
          ],
          [
            3000,
            0,
            [[0, 5, 10, 15, 18, 21], [0, 5, 10, 15, 20, 25], 0, [0, 5]],
            [[0, 5, 10, 15, 18, 21], [0, 5, 10, 15, 20, 25], 2, [0, 5]],
          ],
          [
            3000,
            500,
            [[0, 5, 10, 13, 16, 19], [0, 5, 10, 15, 20, 25], 0, [0]],
            [[0, 5, 10, 13, 16, 19], [0, 5, 10, 15, 20, 25], 1, [0]],
          ],
          [
            3000,
            1000,
            [[0, 5, 10, 11, 13, 16], [0, 5, 10, 15, 20, 25], 0, [0]],
            [[0, 5, 10, 11, 14, 17], [0, 5, 10, 15, 20, 25], 1, [0]],
          ],
          [
            3000,
            1500,
            [[0, 5, 9, 9, 11, 14], [0, 5, 10, 15, 17, 21], 0, []],
            [[0, 5, 10, 9, 12, 15], [0, 5, 10, 13, 17, 21], 0, []],
          ],
          [
            4000,
            0,
            [[0, 5, 10, 11, 14, 17], [0, 5, 10, 15, 20, 25], 0, [0]],
            [[0, 5, 10, 12, 14, 17], [0, 5, 10, 15, 20, 25], 1, [0]],
          ],
          [
            4000,
            500,
            [[0, 5, 9, 9, 11, 14], [0, 5, 10, 15, 17, 21], 0, []],
            [[0, 5, 10, 9, 12, 15], [0, 5, 10, 13, 17, 21], 0, []],
          ],
          [
            4000,
            1000,
            [[0, 5, 7, 7, 9, 12], [0, 5, 10, 10, 14, 18], 0, []],
            [[0, 5, 7, 7, 9, 12], [0, 5, 10, 11, 14, 18], 0, []],
          ],
          [4000, 1500, [[0, 5, 5, 5, 7, 10], [0, 5, 8, 8, 11, 15], 0, []]],
          [5000, 0, [[0, 5, 7, 7, 10, 13], [0, 5, 10, 11, 14, 18], 0, []]],
          [5000, 500, [[0, 5, 5, 5, 7, 10], [0, 5, 8, 8, 11, 15], 0, []]],
          [
            5000,
            1000,
            [[0, 3, 3, 3, 5, 7], [0, 5, 5, 5, 8, 12], 0, []],
            [[0, 3, 3, 3, 5, 8], [0, 5, 5, 5, 8, 12], 0, []],
          ],
          [
            5000,
            1500,
            [[0, 0, 0, 0, 2, 2], [0, 2, 2, 2, 5, 9], 0, []],
            [[0, 1, 1, 1, 2, 2], [0, 2, 2, 2, 5, 9], 0, []],
          ],
          [6000, 0, [[0, 3, 3, 3, 5, 8], [0, 5, 5, 5, 8, 12], 0, []]],
          [
            6000,
            500,
            [[0, 0, 0, 0, 2, 2], [0, 2, 2, 2, 5, 9], 0, []],
            [[0, 1, 1, 1, 2, 2], [0, 2, 2, 2, 5, 9], 0, []],
          ],
          [6000, 1000, [[-1, -1, -1, -1, -1, -1], [0, -1, -1, -1, -1, -1], 0, []]],
          [6000, 1500, [[-1, -1, -1, -1, -1, -1], [-1, -1, -1, -1, -1, -1], 0, []]],
        ];
        const cases: [number, number, number, boolean, Floor][] = [];
        for (const [rootBytes, sessionBytes, stable, changed = stable] of floors) {
          for (const moved of [false, true]) {
            for (const older of [0, 5, 10, 15, 20, 25]) {
              if (
                replay ||
                (!rootBytes && !sessionBytes && older === 25 && !moved) ||
                (rootBytes === 6000 && sessionBytes === 1000 && !older) ||
                (rootBytes === 3000 && sessionBytes === 1500 && older === 15) ||
                (rootBytes === 2000 && sessionBytes === 1000 && older === 5 && moved)
              ) {
                cases.push([rootBytes, sessionBytes, older, moved, moved ? changed : stable]);
              }
            }
          }
        }
        it.each(cases)(
          'T15706 keeps the pre-wait STOP and root selection %i/%i/%i moved=%s',
          async (
            rootBytes,
            sessionBytes,
            older,
            moved,
            [boardMin, resumeMin, threeNotes, previewAt],
          ) => {
            const train = await import('../../tasks/merge-train.js');
            const owner = await import('../owner-wait.js');
            const { computeLeadContinuity } = await import('../resume-board.js');
            const payload = JSON.parse(listing());
            const nodes = Array.from({ length: 40 }, (_, i) => ({
              number: 430 + i,
              headRefOid: head,
            }));
            Object.assign(payload.data.repository.pullRequests, {
              totalCount: nodes.length,
              nodes,
            });
            const gh = vi
              .spyOn(train, 'runMergeTrainGh')
              .mockResolvedValue(JSON.stringify(payload));
            const probe = vi.spyOn(owner, 'readCurrentOwnerWait');
            try {
              await link();
              const review = 'Review before acting';
              note('T9002', review);
              const stop = rootBytes ? 'STOP '.padEnd(rootBytes, 'x') : 'ok';
              note('T9003', stop);
              const newest = sessionBytes ? 'STOP '.padEnd(sessionBytes, 'y') : 'routine';
              const accessor = await getTaskAccessor(root);
              const history = Array.from({ length: older }, (_, i) =>
                ('STOP: check ' + i).padEnd(i < 16 ? 160 : 20, 'z'),
              );
              for (const [i, text] of [...history, newest].entries()) {
                await accessor.upsertSingleSession({
                  ...session(i === older ? 'ses_hold_new' : 'ses_hold_' + i, 'ended'),
                  endedAt: new Date(
                    Date.UTC(2026, 11, 21, 12, 0, i === older ? 60 : i),
                  ).toISOString(),
                  handoffJson: JSON.stringify({ note: text }),
                });
              }
              await save();
              if (moved) {
                nodes[0]!.headRefOid = other;
                gh.mockResolvedValue(JSON.stringify(payload));
              }
              const seat = { provider: 'claude-code', sessionId: 'ses_live', since: PAST };
              for (const wait of [
                { state: 'unknown' },
                { ...seat, state: 'pending', count: 1 },
                { ...seat, state: 'unknown', reason: 'unverified-start' },
              ] as const) {
                probe.mockResolvedValue(wait);
                const check = (value: unknown, minimum: number, preview: boolean) => {
                  const json = JSON.stringify(value);
                  const has = (text: string) => json.includes(JSON.stringify(text));
                  const label = JSON.stringify(wait);
                  expect(Buffer.byteLength(json), label).toBeLessThanOrEqual(8192);
                  if (rootBytes) expect(has(stop), label).toBe(true);
                  if (sessionBytes && minimum >= 0) expect(has(newest), label).toBe(true);
                  if (preview) expect(has(review), label).toBe(true);
                  expect(history.filter(has).length, label).toBeGreaterThanOrEqual(minimum);
                };
                for (const compact of [false, true]) {
                  const board = await readResumeLead(root, false, true, compact);
                  check(board, boardMin[older / 5]!, true);
                  if (board.prCheck.state === 'live' && board.prCheck.headsOmitted)
                    expect(board.headsRead).toMatch(
                      /^cleo session board --lead --cursor heads\.0\./,
                    );
                  expect(board.roots.map((row) => row.id)).toEqual(['T9001', 'T9002', 'T9003']);
                  // A moved PR may show the saved action marked, in place of its note (T15916).
                  if ((moved || !compact) && older / 5 < threeNotes)
                    expect(
                      board.roots.every(
                        (row) =>
                          row.note || (row.id === 'T9001' && board.savedHandoff?.savedNextAction),
                      ),
                    ).toBe(true);
                }
                const view = await computeLeadContinuity(root, { mbx: false, prs: true });
                const minimum = resumeMin[older / 5]!;
                check(view, minimum, previewAt.includes(older));
                expectCounted(view, rootBytes ? [stop] : [], JSON.stringify(wait));
                const revisions = view?.omitted?.find((row) => row.section === 'prHeads');
                if (revisions && revisions.read !== 'cleo session board --lead --prs --no-mbx')
                  expect(revisions.read).toMatch(/^cleo session board --lead --cursor heads\.0\./);
                if (
                  'sessionId' in wait &&
                  (wait.state === 'unknown' || view?.checkpoint.ownerWait?.state !== 'pending')
                )
                  expect(view?.cursor).toBeNull();
                if (!rootBytes && !sessionBytes && older === 25 && !moved) {
                  expect(view?.holds).toHaveLength(25);
                  expect(view?.holds.every((hold) => !!hold.at)).toBe(true);
                }
                // A root note left out whole makes the view partial, as on the board (T15916).
                const left = view?.omitted?.some((row) => row.section === 'directives');
                if (!moved && minimum === older)
                  expect(view?.status).toBe(left ? 'partial' : 'checked');
                const { budget, ...data } = view!;
                expect(Buffer.byteLength(JSON.stringify(data))).toBe(budget.bytes);
              }
            } finally {
              probe.mockRestore();
              gh.mockRestore();
            }
          },
          60000,
        );
        it.each(['none', 'primary', 'secondary'] as const)(
          'preserves both kinds of STOP across queue and hold sizes with %s movement',
          async (movement) => {
            const limits = {
              listing: [
                [6000, [4200, 4200, 2500, 1000, 1000, 0], [4200, 4200, 2500, 2500, 1000, 0]],
                [5000, [4200, 2500, 1000, 1000, 0, 4200], [4200, 2500, 2500, 1000, 0, 4200]],
                [4000, [4200, 2500, 1000, 0, 4200, 4200]],
                [3000, [2500, 1000, 0, 2500, 2500, 2500]],
                [1500, [1000, 0, 2500, 2500, 2500, 2500], [2500, 1000, 2500, 2500, 2500, 2500]],
              ],
              2: [
                [6000, [4200, 4200, 2500, 1000, 1000, 0]],
                [5000, [4200, 2500, 1000, 1000, 0, 4200]],
                [4000, [4200, 2500, 1000, 0, 4200, 4200]],
                [3000, [2500, 1000, 0, 2500, 2500, 2500]],
                [1500, [1000, 0, 1000, 1000, 1000, 1000]],
              ],
              15: [
                [5000, [4200, 2500, 1000, 0, 0, 4200], [4200, 2500, 1000, 1000, 0, 4200]],
                [4000, [2500, 1000, 0, 0, 2500, 2500], [2500, 2500, 1000, 0, 2500, 2500]],
                [3000, [2500, 1000, 0, 2500, 2500, 2500]],
                [1500, [1000, 0, 1000, 1000, 1000, 1000]],
                [0, [0, 1000, 1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000, 1000, 1000]],
              ],
              25: [
                [4000, [2500, 1000, 0, 0, 2500, 2500], [2500, 2500, 1000, 0, 2500, 2500]],
                [3000, [2500, 1000, 0, 2500, 2500, 2500]],
                [1500, [1000, 0, 1000, 1000, 1000, 1000]],
                [0, [0, 1000, 1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000, 1000, 1000]],
                [0, [0, 0, 0, 0, 0, 0]],
              ],
              40: [
                [1500, [1000, 0, 2500, 2500, 2500, 2500], [2500, 1000, 2500, 2500, 2500, 2500]],
                [1500, [1000, 0, 1000, 1000, 1000, 1000]],
                [0, [0, 0, 0, 0, 0, 0]],
                [6000, [4200, 4200, 2500, 2500, 1000, 0]],
                [6000, [4200, 4200, 2500, 2500, 1000, 0]],
              ],
            } as const;
            await link();
            let cases = 0;
            for (const source of ['listing', 'declared'] as const) {
              for (const count of [2, 15, 25, 40] as const) {
                const table = limits[source === 'listing' ? source : count];
                for (const [kb, row] of table.entries()) {
                  const [root, full, compact = full] = row;
                  for (const [i, bytes] of [0, 1500, 3000, 4000, 5000, 6000].entries()) {
                    for (const sessionBytes of [0, 1000, 2500, 4200]) {
                      // Keep both queue sources, both boundary sizes and all
                      // movement types in CI. The complete grid is local.
                      if (
                        !replay &&
                        !(
                          (count === 2 && kb === 0 && bytes === 6000 && sessionBytes === 1000) ||
                          (count === 40 && kb === 3 && bytes === 4000 && sessionBytes === 2500)
                        )
                      )
                        continue;
                      await checkHolds(
                        source,
                        count,
                        kb * 1000,
                        bytes,
                        sessionBytes,
                        {
                          root,
                          full: full[i]!,
                          compact: compact[i]!,
                        },
                        movement,
                      );
                      cases++;
                    }
                  }
                }
              }
            }
            expect(cases).toBe(replay ? 960 : 4);
          },
          replay ? 1800000 : 120000,
        );

        it.each([
          'none',
          'secondary',
          'merged',
          'merged, one decision',
        ] as const)('fits root and standing STOPs before an ordinary rule and saved queue (%s)', async (movement) => {
          const { addLeadDirective } = await import('../../store/lead-directives.js');
          const { computeLeadContinuity } = await import('../resume-board.js');
          const train = await import('../../tasks/merge-train.js');
          const merged = movement.startsWith('merged');
          if (movement === 'merged, one decision') {
            const { storeDecision } = await import('../../memory/decisions.js');
            await storeDecision(root, {
              type: 'technical',
              decision: 'Publish from the main branch',
              rationale: 'Fixture',
              confidence: 'high',
              contextTaskId: 'T9001',
              confirmationState: 'accepted',
              _skipGate: true,
            });
          }
          const payload = JSON.parse(listing());
          const repo = payload.data.repository;
          const items = Array.from({ length: 40 }, (_, i) => ({
            number: 430 + i,
            head,
            disposition: 'HOLD ' + i,
          }));
          const nodes = items.map(({ number, head }) => ({ number, headRefOid: head }));
          Object.assign(repo.pullRequests, { totalCount: nodes.length, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
            await link();
            const rootStop = 'STOP '.padEnd(6000, 'x');
            const directive = 'STOP '.padEnd(800, 'd');
            await addLeadDirective(root, { text: directive });
            await addLeadDirective(root, { text: 'Rule '.padEnd(300, 'r') });
            note('T9002', stamp + JSON.stringify({ openPRs: items, detail: long }));
            note('T9003', rootStop);
            await save();
            if (movement === 'secondary') nodes[1]!.headRefOid = other;
            if (merged) {
              repo.p430.state = 'MERGED';
              nodes.shift();
              repo.pullRequests.totalCount = nodes.length;
            }
            gh.mockResolvedValue(JSON.stringify(payload));
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view?.checkpoint.ownerWait).toEqual({ state: 'unknown' });
            expect(view?.holds.map((row) => row.text)).toEqual(
              expect.arrayContaining([directive, rootStop]),
            );
            expect(view?.omitted).toContainEqual({
              section: 'savedPrQueue',
              count: items.length,
              read: expect.stringContaining('cleo show T9001 --recent-notes 1 --before-note 2'),
            });
            expect(view?.transferAuthorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(8192);
            if (movement !== 'none') expect(view?.status).toBe('unconfirmed');
            // The holds leave no room for the whole command, so the view names its read (T15942).
            expect(view?.newCheckpoint).toBe(
              merged
                ? 'PR #430 was merged. New checkpoint: cleo session board --lead --prs --no-mbx'
                : undefined,
            );
          } finally {
            gh.mockRestore();
          }
        });

        it.each([
          ['root', 40, 5000],
          ['session', 25, 4200],
          ['session', 15, 5400],
        ] as const)('keeps a %s STOP ahead of %i heads with another root withheld (%i bytes)', async (kind, count, bytes) => {
          const train = await import('../../tasks/merge-train.js');
          const payload = JSON.parse(listing());
          const nodes = Array.from({ length: count }, (_, i) => ({
            number: 430 + i,
            headRefOid: head,
          }));
          Object.assign(payload.data.repository.pullRequests, { totalCount: count, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            await link();
            note('T9002', 'x'.repeat(9000));
            const hold = 'STOP '.padEnd(bytes, 'x');
            if (kind === 'root') note('T9003', hold);
            else {
              await (await getTaskAccessor(root)).upsertSingleSession({
                ...session('ses_hold', 'ended'),
                endedAt: '2026-12-21T12:00:01.000Z',
                handoffJson: JSON.stringify({ note: hold }),
              });
            }
            await save();
            gh.mockClear();
            const board = await live();
            expect(gh).toHaveBeenCalledTimes(1);
            expect(board.roots[1]?.withheld).toBe(true);
            if (kind === 'root') expect(board.roots[2]?.note).toBe(hold);
            else expect(board).toMatchObject({ recentSessionHolds: [{ note: hold }] });
            expect(board).toMatchObject({ handoff: { success: true }, handoffState: 'partial' });
            expect(board.recheckCursor).toBeNull();
            expect(board.leadTransfer.authorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
          } finally {
            gh.mockRestore();
          }
        });

        it.each([
          null,
          '  ',
          { state: 'unknown' },
        ])('retains other entries when disposition %j is unusable', async (invalid) => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          try {
            await link();
            queue(rows[0]!, { number: 430, head, disposition: invalid });
            await save();
            const board = await live();
            expect(board.handoff).toMatchObject({
              success: true,
              data: { savedPrQueue: declared },
            });
            expect(board.prCheck).toMatchObject({ savedQueue: 'matches' });
            expect(board.roots[1]?.note).toContain(JSON.stringify(invalid));
          } finally {
            gh.mockRestore();
          }
        });

        it('T15776 rechecks live CI in one call without changing a saved five-head queue', async () => {
          const train = await import('../../tasks/merge-train.js');
          const { computeLeadContinuity } = await import('../resume-board.js');
          writeFileSync(
            join(root, '.cleo', 'project-context.json'),
            JSON.stringify({ release: { prRequiredWorkflows: ['test'] } }),
          );
          const states = ['FAILURE', 'PENDING', 'SUCCESS', 'ERROR', 'SUCCESS'];
          const listingWithChecks = () => {
            const payload = JSON.parse(listing());
            const nodes = states
              .map((state, i) => ({
                number: 430 + i,
                headRefOid: head,
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: head,
                        statusCheckRollup: {
                          contexts: { totalCount: 1, nodes: [{ context: 'test', state }] },
                        },
                      },
                    },
                  ],
                },
              }))
              .reverse();
            Object.assign(payload.data.repository.pullRequests, {
              totalCount: nodes.length,
              nodes,
            });
            return JSON.stringify(payload);
          };
          const gh = vi
            .spyOn(train, 'runMergeTrainGh')
            .mockImplementation(async () => listingWithChecks());
          try {
            await link();
            note('T9002', 'Review before acting');
            note('T9003', 'STOP until independently verified.');
            await save();
            expect(JSON.stringify(gh.mock.calls)).not.toContain('statusCheckRollup');
            gh.mockClear();
            const ci = { failed: [430, 433], pending: [431], passed: 2, unknown: [] };
            const before = await live();
            expect(gh).toHaveBeenCalledTimes(1);
            expect(gh.mock.calls[0]?.[0].join(' ')).toContain(
              'commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100)',
            );
            expect(before.prCheck).toMatchObject({ savedQueue: 'matches', ci });
            expect(before.recheckCursor).toBeTruthy();
            expect(before.leadTransfer.authorized).toBe(false);
            expect(before.roots[2]?.note).toContain('STOP');
            expect(JSON.stringify(before)).not.toContain('statusCheckRollup');
            expect((await live()).recheckCursor).toBe(before.recheckCursor);
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view).toMatchObject({ prs: { ci }, transferAuthorized: false });
            if (!view) throw new Error('Expected lead view');
            const { budget, ...body } = view;
            expect(budget.bytes).toBe(Buffer.byteLength(JSON.stringify(body)));
            expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(budget.limitBytes);
            states[1] = 'SUCCESS';
            const after = await live();
            expect(after.recheckCursor).toBeTruthy();
            expect(after.recheckCursor).not.toBe(before.recheckCursor);
            expect(after.prCheck).toMatchObject({
              savedQueue: 'matches',
              ci: { ...ci, pending: [], passed: 3 },
            });
            expect(gh).toHaveBeenCalledTimes(4);
            expect(after.openPrHeads).toEqual(before.openPrHeads);

            // T15786: a crowded legacy checkpoint retains all five revisions.
            const { registerBackgroundJob } = await import('../background-jobs.js');
            const job = await registerBackgroundJob(
              root,
              {
                sessionId: 'lead',
                target: 'T9001',
                command: 'watch',
                purpose: 'CI',
                restartHint: 'watch 430',
              },
              { bootAtMs: () => 0, isAlive: () => false },
            );
            note('T9003', stamp + 'STOP until independently verified.');
            const action = 'Next #430 after 2 reviews.';
            continuation({ savedNextAction: action });
            const dense = () => computeLeadContinuity(root, { mbx: false, prs: true });
            const baseline = await dense();
            if (!baseline) throw new Error('Expected legacy handoff');
            const padded = action.padEnd(
              action.length + 8150 - Buffer.byteLength(JSON.stringify(baseline)),
              'x',
            );
            continuation({ savedNextAction: padded });
            const crowded = await dense();
            expect(crowded?.ambiguousDirection?.text).toBe(padded);
            expect(crowded).not.toHaveProperty('savedNextAction');
            expect(crowded?.holds).toEqual(baseline.holds);
            expect(crowded?.holds).toContainEqual(
              expect.objectContaining({
                taskId: 'T9003',
                text: 'STOP until independently verified.',
                at: '2026-12-22T04:32:01.000Z',
              }),
            );
            expect(crowded?.harnessJobs).toEqual(baseline.harnessJobs);
            expect(crowded?.harnessJobs?.items).toMatchObject([
              { id: job.id, target: 'T9001', status: 'gone', needsRearm: true },
            ]);
            expect(crowded?.prs.heads).toHaveLength(5);
            expect(crowded?.prs.heads).toEqual(after.openPrHeads);
            expect(crowded?.transferAuthorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(crowded))).toBeLessThanOrEqual(8192);
          } finally {
            gh.mockRestore();
          }
        });

        it('T15776 separates merge policy and ignores superseded checks in a complete connection', async () => {
          const train = await import('../../tasks/merge-train.js');
          const payload = JSON.parse(listing());
          const job = (databaseId: number, conclusion: string, runNumber = 2, name = 'CI') => ({
            databaseId,
            name,
            status: 'COMPLETED',
            conclusion,
            checkSuite: { workflowRun: { runNumber, workflow: { databaseId: 1 } } },
          });
          writeFileSync(
            join(root, '.cleo', 'project-context.json'),
            JSON.stringify({
              release: {
                prRequiredWorkflows: ['CI', 'Contracts Dep Lint', { name: 'main', event: 'push' }],
              },
            }),
          );
          const gate = (state: string) => ({ context: 'cleo/merge-close', state });
          const rows = [
            [job(1, 'SUCCESS'), gate('PENDING')],
            [job(2, 'SUCCESS'), gate('FAILURE')],
            [job(4, 'SUCCESS'), job(3, 'CANCELLED')],
            [job(5, 'FAILURE', 1, 'draft lint'), job(6, 'SUCCESS'), job(10, 'CANCELLED', 1)],
            [job(7, 'SUCCESS'), job(8, 'FAILURE')],
            [job(9, 'SUCCESS')],
            [gate('SUCCESS')],
            [job(11, 'SUCCESS', 2, 'PR Task Lines')],
            [job(12, 'SUCCESS')],
            [job(13, 'SUCCESS'), job(14, 'SKIPPED', 2, 'Contracts Dep Lint')],
          ];
          for (const checks of rows.slice(0, 5))
            checks.push(job(15, 'SUCCESS', 2, 'Contracts Dep Lint'));
          const nodes = rows.map((checks, i) => ({
            number: 430 + i,
            headRefOid: head,
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      contexts: { nodes: checks, totalCount: checks.length + Number(i === 5) },
                    },
                  },
                },
              ],
            },
          }));
          Object.assign(payload.data.repository.pullRequests, { totalCount: nodes.length, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            const result = await live();
            expect(result.prCheck).toMatchObject({
              ci: {
                passed: 4,
                failed: [434],
                pending: [],
                unknown: [435, 436, 437, 438, 439],
                mergeClose: { 430: 'PENDING', 431: 'FAILURE', 436: 'SUCCESS' },
              },
            });
            expect(gh).toHaveBeenCalledTimes(1);
          } finally {
            gh.mockRestore();
          }
        });

        it('T16464 separates saved CI and merge policy from live checks on a held or crowded return', async () => {
          const train = await import('../../tasks/merge-train.js');
          const { computeLeadContinuity } = await import('../resume-board.js');
          writeFileSync(
            join(root, '.cleo', 'project-context.json'),
            JSON.stringify({ release: { prRequiredWorkflows: ['test'] } }),
          );
          const data = JSON.parse(listing());
          const target = data.data.repository.pullRequests.nodes[1];
          const check = { context: 'test', state: 'SUCCESS' };
          const policy = { context: 'cleo/merge-close', state: 'PENDING' };
          const contexts = { totalCount: 2, nodes: [check, policy] as unknown[] };
          target.commits = { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts } } }] };
          const gh = vi
            .spyOn(train, 'runMergeTrainGh')
            .mockImplementation(async () => JSON.stringify(data));
          try {
            await link('T9002', head, 'pending');
            queue(...rows);
            await save();
            gh.mockClear();
            const expected = {
              number: 430,
              saved: 'pending',
              live: 'success',
              mergeClose: 'PENDING',
            };
            const board = await live();
            expect(board.prCheck).toMatchObject({ targetCi: expected });
            const view = () => computeLeadContinuity(root, { mbx: false, prs: true });
            const current = await view();
            expect(current?.prs).toMatchObject({ targetCi: expected });
            expect(current?.blockers).toContain('PR #430 CI: pending');
            const offline = await computeLeadContinuity(root, { mbx: false, prs: false });
            expect(offline?.prs).toMatchObject({
              state: 'unchecked',
              targetCi: {
                live: 'unknown',
                read: `gh pr view 430 --json headRefOid,statusCheckRollup --jq '[.headRefOid, (.statusCheckRollup | length), (.statusCheckRollup | map([.name // .context, (if (.conclusion // "") != "" then .conclusion else .state // .status end)])[:100])]'`,
              },
            });
            expect(gh).toHaveBeenCalledTimes(2);
            target.headRefOid = other;
            expect((await view())?.prs).toMatchObject({
              targetCi: { saved: 'pending', live: 'unknown', read: expect.stringContaining('430') },
            });
            target.headRefOid = head;
            note(
              'T9003',
              ...Array.from(
                { length: 61 },
                (_, i) => 'STOP until review ' + i + ' ' + 'x'.repeat(200),
              ),
            );
            const dense = await view();
            expect(dense?.prs).toMatchObject({ targetCi: expected });
            expect(dense?.transferAuthorized).toBe(false);
            expect(dense?.status).toBe('unconfirmed');
            expect(Buffer.byteLength(JSON.stringify(dense))).toBeLessThanOrEqual(8192);
            check.state = 'FAILURE';
            expect((await view())?.prs).toMatchObject({
              targetCi: { ...expected, live: 'failure' },
            });
            target.headRefOid = other;
            const moved = await view();
            expect(moved?.checkpoint.pr?.state).toBe('moved');
            expect(moved?.transferAuthorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(moved))).toBeLessThanOrEqual(8192);
            expect(moved?.more.lead).toContain('session board --lead --prs');
            expect((await live()).prCheck).toMatchObject({
              targetCi: { saved: 'pending', live: 'unknown', read: expect.stringContaining('430') },
            });
            expect(moved?.prs).not.toHaveProperty('targetCi.mergeClose');
            target.headRefOid = head;
            contexts.nodes[0] = {
              name: 'test',
              status: 'COMPLETED',
              conclusion: 'SKIPPED',
              databaseId: 1,
              checkSuite: null,
            };
            expect((await view())?.prs.targetCi?.live).toBe('unknown');
            contexts.totalCount++;
            expect((await view())?.prs.targetCi?.live).toBe('unknown');
            target.commits = undefined;
            expect((await view())?.prs.targetCi?.live).toBe('unknown');
            expect(gh).toHaveBeenCalledTimes(10);
          } finally {
            gh.mockRestore();
          }
        });

        it('T15776 retains heads and queue with unknown checks after a CI timeout', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          const controller = new AbortController();
          const timeout = vi.spyOn(AbortSignal, 'timeout');
          try {
            await link();
            queue(...rows);
            await save();
            gh.mockClear();
            timeout.mockReturnValueOnce(controller.signal);
            gh.mockImplementationOnce(async () => {
              controller.abort();
              throw new Error('timed out');
            });
            const board = await live();
            expect(gh).toHaveBeenCalledTimes(2);
            expect(gh.mock.calls[1]?.[0].join(' ')).not.toContain('statusCheckRollup');
            expect(gh.mock.calls[1]?.[2]?.timeoutMs).toBe(1500);
            expect(board.prCheck).toMatchObject({
              state: 'live',
              savedQueue: 'matches',
              ci: { passed: 0, unknown: [430, 431] },
            });
            expect(board.leadTransfer.authorized).toBe(false);
          } finally {
            timeout.mockRestore();
            gh.mockRestore();
          }
        });

        it('T15776 never treats absent, malformed or wrong-head checks as passing', async () => {
          const train = await import('../../tasks/merge-train.js');
          const payload = JSON.parse(listing());
          const ok = {
            commit: {
              oid: head,
              statusCheckRollup: {
                contexts: { totalCount: 1, nodes: [{ context: 'test', state: 'SUCCESS' }] },
              },
            },
          };
          const commits = [
            null,
            { nodes: [] },
            { nodes: [ok, ok] },
            { nodes: [{ commit: { ...ok.commit, oid: other } }] },
            { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
            { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'invalid payload' } } }] },
            {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      contexts: { totalCount: 1, nodes: [{ context: 'test', state: 'EXPECTED' }] },
                    },
                  },
                },
              ],
            },
          ];
          const nodes = commits.map((entry, i) => ({
            number: 430 + i,
            headRefOid: head,
            commits: entry,
          }));
          Object.assign(payload.data.repository.pullRequests, { totalCount: nodes.length, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            const board = await live();
            expect(board.prCheck).toMatchObject({
              state: 'live',
              ci: {
                passed: 0,
                failed: [],
                pending: [436],
                unknown: [430, 431, 432, 433, 434, 435],
              },
            });
            expect(JSON.stringify(board)).not.toContain('invalid payload');
            gh.mockResolvedValue(JSON.stringify({ ...payload, errors: [{ type: 'FORBIDDEN' }] }));
            expect((await live()).prCheck).toEqual({ state: 'unavailable' });
          } finally {
            gh.mockRestore();
          }
        });

        it('T15816 keeps every requested head ahead of a duplicate direction at 8 KiB', async () => {
          const train = await import('../../tasks/merge-train.js');
          const reply = JSON.parse(listing());
          const prs = reply.data.repository.pullRequests;
          for (const number of [432, 433, 434]) {
            prs.nodes.push({ number, headRefOid: String(number).padStart(40, '0') });
          }
          prs.totalCount = prs.nodes.length;
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(reply));
          try {
            const savedNextAction = 'Review #431 before #430. ' + 'Δ'.repeat(450);
            continuation({ savedNextAction });
            note('T9003', stamp + 'STOP until approved.', 'x'.repeat(9000));
            note('T9002', 'p');
            const base = await live();
            const size = (value: object) => Buffer.byteLength(JSON.stringify(value));
            const counted = {
              ...base,
              openPrHeads: undefined,
              ownerWait: undefined,
              prCheck: { ...base.prCheck, headsOmitted: true, ci: undefined },
            };
            const detail = 'p'.repeat(8175 - size(counted));
            note('T9002', detail);
            const board = await live();
            expect(board.openPrHeads).toEqual(expect.arrayContaining(prs.nodes));
            expect(board.prCheck.headsOmitted).toBeUndefined();
            expect(board).toMatchObject({
              status: 'unconfirmed',
              handoff: { success: false },
              leadTransfer: { authorized: false },
              recheckCursor: null,
              ambiguousDirection: {
                text: savedNextAction,
                read: 'cleo show T9001 --recent-notes 1 --before-note 1 --field /data/task/notePage',
              },
              historicalBlockers: saved.blockers,
            });
            expect(board.roots[0]).toMatchObject({ withheld: true, beforeNote: 1 });
            expect(board.roots[1]?.note).toBe(detail);
            expect(JSON.stringify(board)).toContain('STOP until approved.');
            expect(size(board)).toBeLessThanOrEqual(8192);
          } finally {
            gh.mockRestore();
          }
        });

        it('T15773 flags a missing watcher number on a refused legacy checkpoint without inferring its state', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          const { computeLeadContinuity } = await import('../resume-board.js');
          const action =
            'Train order: #429 (watcher armed), then #430 and #431. Recheck #429. See T9003.';
          const hint = 'No open PR matches #429.';
          try {
            note('T9002', 'Check all review receipts.');
            note(
              'T9001',
              stamp +
                JSON.stringify({
                  leadHandoff: { ...saved, savedNextAction: action },
                  queueDigest: '0'.repeat(64),
                }),
            );
            const board = await live();
            expect(board.handoff).toMatchObject({
              success: false,
              error: { message: expect.stringContaining(hint) },
            });
            expect(board.leadTransfer.authorized).toBe(false);
            expect(board.actionPrStatus).toBe('verified-open');
            expect(board.prCheck).toMatchObject({ state: 'live', savedQueue: 'unknown' });
            expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view).toMatchObject({
              status: 'unconfirmed',
              statusReason: expect.stringContaining(hint),
              ambiguousDirection: { text: action, boundPr: 430, namedPrs: [429, 430, 431] },
              transferAuthorized: false,
            });
            expect(view).not.toHaveProperty('savedNextAction');
            expect(view?.statusReason).not.toMatch(/merged|closed|#431/);
            expect(gh).toHaveBeenCalledTimes(2);
            expect(JSON.stringify(gh.mock.calls)).not.toContain('p429:pullRequest');
            if (!view) throw new Error('Expected lead view');
            const { budget, ...body } = view;
            expect(Buffer.byteLength(JSON.stringify(body))).toBe(budget.bytes);
            expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(budget.limitBytes);

            gh.mockResolvedValueOnce(
              listing().replace('"hasNextPage":false', '"hasNextPage":true'),
            );
            expect(JSON.stringify((await live()).handoff)).not.toContain(hint);
            expect(JSON.stringify((await read()).handoff)).not.toContain(hint);
            continuation({ savedNextAction: 'See other/repo#429 and #428' });
            expect(JSON.stringify((await live()).handoff)).not.toContain('No open PR matches');
          } finally {
            gh.mockRestore();
          }
        });

        it('T15773 compares only stored revisions, bounds differences and keeps a STOP', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing('d'.repeat(40)));
          try {
            await link();
            declare('');
            gh.mockResolvedValueOnce(listing());
            await save();
            const board = await live();
            expect(board.handoff).toMatchObject({
              success: false,
              error: { message: expect.stringContaining('Head differs for #431.') },
            });
            expect(board.recheckCursor).toBeNull();
            expect(board.leadTransfer.authorized).toBe(false);
            const { computeLeadContinuity } = await import('../resume-board.js');
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view?.statusReason).toContain('Head differs for #431.');
            expect(view?.statusReason).not.toContain('#430');
            note('T9003', 'STOP before any release.');
            continuation({
              savedNextAction: Array.from({ length: 40 }, (_, i) => '#' + (i + 1)).join(' '),
            });
            const held = await live();
            expect(held.handoff.success).toBe(false);
            const heldView = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(heldView?.statusReason).toContain('No open PR matches #1, #2, #3 (+37).');
            expect(heldView?.statusReason).not.toContain('#4,');
            expect(JSON.stringify(held)).toContain('STOP before any release.');
            expect(held.leadTransfer.authorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(held))).toBeLessThanOrEqual(8192);
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps a moved secondary PR unconfirmed while paging a session STOP', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing('d'.repeat(40)));
          try {
            await link();
            declare('');
            gh.mockResolvedValueOnce(listing());
            await save();
            expect(await live()).toMatchObject({
              handoff: { success: false },
              prCheck: { savedQueue: 'differs' },
              recheckCursor: null,
            });
            note('T9003', 'STOP '.padEnd(5000, 'x'));
            await (await getTaskAccessor(root)).upsertSingleSession({
              ...session('ses_hold', 'ended'),
              endedAt: '2026-12-21T12:00:01.000Z',
              handoffJson: JSON.stringify({ note: 'STOP '.padEnd(4200, 'y') }),
            });
            const { computeLeadContinuity } = await import('../resume-board.js');
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view).toMatchObject({
              status: 'unconfirmed',
              partial: true,
              prs: { savedQueue: 'differs' },
              cursor: null,
              transferAuthorized: false,
            });
            expect(view?.omitted).toContainEqual(
              expect.objectContaining({
                section: 'holds',
                read: 'cleo session board --lead --cursor holds.first',
              }),
            );
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps ordered dispositions on a withheld source and detects a moved secondary head', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          try {
            await link();
            declare();
            const { task } = await save();
            expect(gh).toHaveBeenCalledTimes(1);
            const latest = task.notes?.at(-1);
            expect(latest).toContain(JSON.stringify(declared));
            expect(latest).not.toContain('unrelated source text');
            const { computeLeadContinuity } = await import('../resume-board.js');
            const resumed = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(resumed).toMatchObject({
              prs: { savedPrQueue: declared },
              transferAuthorized: false,
            });
            expect(Buffer.byteLength(JSON.stringify(resumed))).toBeLessThanOrEqual(8192);
            for (const [revision, expected] of [
              [other, 'matches'],
              ['d'.repeat(40), 'differs'],
            ] as const) {
              gh.mockResolvedValueOnce(listing(revision));
              const board = await live();
              expect(board.prCheck).toMatchObject({
                state: 'live',
                savedQueue: expected,
                savedPrQueue: declared,
              });
              expect(board.roots[1]).toMatchObject({ id: 'T9002', withheld: true, beforeNote: 1 });
              expect(board.leadTransfer).toMatchObject({
                authorized: false,
                reviewHoldsOn: expect.arrayContaining(['T9002']),
              });
              // Only the moved head refuses. The withheld note alone does not (T15916).
              expect(board.handoff.success).toBe(expected === 'matches');
              expect(board.recheckCursor).toBeNull();
              expect(JSON.stringify(board)).not.toContain('private background');
              expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
            }
            expect((await shortened()).prCheck).toMatchObject({
              state: 'unchecked',
              savedPrQueue: declared,
            });
            // A new source hold is evidence drift even when all heads match.
            declare(long + 'new STOP');
            expect((await live()).prCheck).not.toHaveProperty('savedPrQueue');
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps the complete listing distinct from declared order and never invents a disposition', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          try {
            await link();
            note('T9002', long);
            await save();
            const savedPrQueue = {
              source: 'listing',
              entries: [
                [430, head, null],
                [431, other, null],
              ],
            };
            expect((await live()).prCheck).toMatchObject({ savedQueue: 'matches', savedPrQueue });
            gh.mockResolvedValueOnce(listing('d'.repeat(40)));
            expect((await live()).prCheck).toMatchObject({ savedQueue: 'differs', savedPrQueue });
            gh.mockRejectedValueOnce(new Error('offline'));
            const offline = await live();
            expect(offline.prCheck).toMatchObject({ state: 'unavailable', savedPrQueue });
            expect(offline.handoff.success).toBe(false);
            expect(offline.recheckCursor).toBeNull();
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps a single declared hold and refuses to silently drop an oversized disposition', async () => {
          await link();
          queue({ number: 430, head, disposition });
          const { task } = await save();
          const board = await read();
          expect(board.handoff).toMatchObject({
            success: true,
            data: {
              savedPrQueue: {
                source: 'declared',
                entries: [[430, head, disposition]],
              },
            },
          });
          queue({ number: 430, head, disposition: disposition.repeat(400) });
          await expect(save()).rejects.toMatchObject({
            message: expect.stringMatching(/checkpoint is \d+ bytes and the limit is 5120/),
            details: { field: 'openPRs' },
            fix: expect.stringContaining('openPRs[].disposition'),
          });
          const previous = await refused();
          expect(previous.roots[0]?.note).toBe(task.notes?.at(-1));
          expect(previous.recheckCursor).toBeNull();
        });

        it('identifies oversized notes and blockers even with a declared queue', async () => {
          vi.spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh').mockResolvedValue(
            listing(),
          );
          const { updateTask } = await import('../../tasks/update.js');
          await link();
          declare('short');
          const large = '界'.repeat(2000);
          await expect(save(430, large)).rejects.toMatchObject({
            codeName: 'E_CHECKPOINT_TOO_LARGE',
            details: { field: 'notes' },
            fix: expect.stringContaining('--note'),
          });
          await expect(
            updateTask(
              {
                taskId: 'T9001',
                notes: 'Wait',
                checkpointPr: 430,
                checkpointBlockers: [large],
              },
              root,
            ),
          ).rejects.toMatchObject({
            codeName: 'E_CHECKPOINT_TOO_LARGE',
            details: { field: 'blockers' },
            fix: expect.stringContaining('--blocker'),
          });
          expect((await read()).roots[0]?.total).toBe(1);
        });

        it('binds the saved queue and rejects edited or ambiguous evidence', async () => {
          vi.spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh').mockResolvedValue(
            listing(),
          );
          await link();
          declare('short');
          const { task } = await save();
          const latest = task.notes?.at(-1);
          if (!latest) throw Error('Missing checkpoint');
          const board = await read();
          expect(board.handoff).toMatchObject({ success: true, data: { savedPrQueue: declared } });
          note('T9001', latest.replace(disposition, 'Approved'));
          await refused();
          note('T9001', latest);
          queue(...rows, rows[0]!);
          await expect(save()).rejects.toThrow(/ambiguous|duplicate/i);
        });
      });
    });
  });
});
