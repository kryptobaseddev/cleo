/** Checkpoints linked to a PR (T14919; apart from resume-board.test.ts since T16376). */
import { isAbsolute, join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeProjectResumeAnchors } from '../../project-info.js';
import { resolveDualScopeDbPath } from '../../store/dual-scope-db.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { taskShowOperation } from '../../tasks/show.js';
import { readResumeLead } from '../resume-board.js';
import { ANCHOR_PROJECT, anchors, root, useResumeProject } from './helpers/resume-board.js';
import {
  ambiguousTargets,
  continuation,
  expectDrifted,
  head,
  link,
  note,
  openHead,
  pr,
  prDirections,
  previews,
  queue,
  read,
  refused,
  save,
  saved,
  stamp,
  taskDirections,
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

      it.each([
        false,
        true,
      ])('T15631 compares the declared remainder after merge, refreshed=%s', async (refresh) => {
        const train = await import('../../tasks/merge-train.js');
        const { refreshPrLinks } = await import('../../tasks/pr-link.js');
        const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
        const other = 'b'.repeat(40);
        const next = { number: 431, headRefOid: other };
        const inspect = async (state = 'MERGED', nodes = [next]) => {
          gh.mockResolvedValueOnce(
            JSON.stringify({
              data: {
                repository: {
                  id: 'repo',
                  p430: { number: 430, state },
                  pullRequests: {
                    totalCount: nodes.length,
                    nodes,
                    pageInfo: { hasNextPage: false },
                  },
                },
              },
            }),
          );
          const board = await readResumeLead(root, false, true);
          expect(board.leadTransfer.authorized).toBe(false);
          expect(board.handoff.success).toBe(false);
          expect(board.handoff).not.toHaveProperty('data');
          return board;
        };
        const updateLinks = (revision: string) =>
          refreshPrLinks(root, ['T9002'], {
            readPr: async (_root, number) =>
              number === 430
                ? { headSha: revision, state: 'MERGED', ciState: 'success' }
                : { headSha: other, state: 'OPEN', ciState: 'success' },
          });
        try {
          const first = await link();
          const second = await linkTaskPr(
            root,
            { taskId: 'T9002', prNumber: 431 },
            {
              readPr: async () => ({ headSha: other, state: 'OPEN', ciState: 'success' }),
            },
          );
          queue(
            { number: 430, head, receiptId: first.id },
            { number: 431, head: other, receiptId: second.id },
          );
          await save();
          if (refresh) {
            const [updated] = await updateLinks(head);
            expect(updated?.changed).toBe(true);
            expect(updated?.link.id).not.toBe(first.id);
            expect((await read()).handoff.success).toBe(false);
            await expect(save()).rejects.toThrow('MERGED');
          }
          const board = await inspect();
          expect(board).toMatchObject({
            actionPrStatus: 'merged',
            recheckCursor: null,
            prCheck: { savedQueue: 'differs' },
            historicalBlockers: saved.blockers,
            openPrHeads: [{ ...next, linkedRoot: 'T9002' }],
            leadTransfer: { next: expect.stringContaining('inspect #431 on T9002') },
          });
          expect((await inspect('CLOSED')).leadTransfer.next).not.toContain('inspect #');
          // Queue drift must not be excused by removing the confirmed target.
          const extra = await inspect('MERGED', [next, { number: 432, headRefOid: head }]);
          expect(extra).toMatchObject({ openPrHeads: [next, { number: 432, headRefOid: head }] });
          expect(JSON.stringify(extra)).not.toContain('"linkedRoot"');
          expect(
            (await inspect('MERGED', [{ ...next, headRefOid: head }])).leadTransfer.next,
          ).not.toContain('inspect #');
          await updateLinks('d'.repeat(40));
          const stale = await inspect();
          expect(stale.leadTransfer.next).not.toContain('inspect #');
          expect(stale).not.toHaveProperty('historicalBlockers');
          expect(stale.recheckCursor).toBeTruthy();
        } finally {
          gh.mockRestore();
        }
      });

      it('T15631 shows remaining live links and every hold after the target merges, never an action', async () => {
        const { endSession } = await import('../index.js');
        const { closeAllDatabases } = await import('../../store/sqlite.js');
        const train = await import('../../tasks/merge-train.js');
        const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
        const other = 'b'.repeat(40);
        const nodes = [{ number: 431, headRefOid: other }];
        const inspect = async (more = false) => {
          gh.mockResolvedValueOnce(
            JSON.stringify({
              data: {
                repository: {
                  id: 'repo',
                  p430: { number: 430, state: 'MERGED' },
                  pullRequests: {
                    totalCount: nodes.length,
                    nodes,
                    pageInfo: { hasNextPage: more },
                  },
                },
              },
            }),
          );
          const board = await readResumeLead(root, false, true);
          expect(board.leadTransfer.authorized).toBe(false);
          expect(board.handoff.success).toBe(false);
          expect(board.handoff).not.toHaveProperty('data');
          expect(board.recheckCursor).toBeNull();
          expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
          return board;
        };
        const receipt = (taskId: string) =>
          linkTaskPr(
            root,
            { taskId, prNumber: 431 },
            { readPr: async () => ({ headSha: other, state: 'OPEN', ciState: 'success' }) },
          );
        try {
          vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
          note('T9002', 'Separate owner hold');
          await link();
          await receipt('T9002');
          await save();
          expect((await endSession(root, { sessionId: 'ses_live' })).status).toBe('ended');
          vi.stubEnv('CLEO_SESSION_ID', undefined);
          await closeAllDatabases();
          const one = await inspect();
          expect(one).toMatchObject({
            actionPrStatus: 'merged',
            openPrHeads: [{ ...nodes[0], linkedRoot: 'T9002' }],
            historicalBlockers: saved.blockers,
            leadTransfer: {
              next: expect.stringContaining('inspect #431 on T9002'),
              reviewHoldsOn: ['T9001', 'T9002'],
            },
          });
          // T15635: the actual cold reader must expose worker discovery when
          // space allows, even though the merged action has no valid cursor.
          expect(one.localOrca).toEqual({
            cli: 'cleo session board --workers',
            mcp: 'cleo_session_board',
            params: { workers: true },
          });
          expect(one.roots[1]?.note).toBe('Separate owner hold');
          expect((await inspect(true)).prCheck.state).toBe('unavailable');
          nodes.push({ number: 432, headRefOid: head });
          const several = await inspect();
          expect(several).toMatchObject({
            openPrHeads: [{ ...nodes[0], linkedRoot: 'T9002' }, nodes[1]],
          });
          expect(several.leadTransfer.next).not.toContain('inspect #');
          nodes.pop();
          nodes[0]!.headRefOid = head;
          expect((await inspect()).leadTransfer.next).not.toContain('inspect #');
          nodes[0]!.headRefOid = other;
          await receipt('T9003');
          expect((await inspect()).leadTransfer.next).not.toContain('inspect #');
          nodes.splice(
            0,
            1,
            ...Array.from({ length: 100 }, (_, i) => ({ number: 500 + i, headRefOid: head })),
          );
          const large = await inspect();
          expect(large).toMatchObject({
            prCheck: { headsOmitted: true, open: 100 },
            next: 'cleo session board',
          });
          expect(large).not.toHaveProperty('openPrHeads');
          expect(large.roots[0]?.note).toContain(saved.blockers[1]);
        } finally {
          gh.mockRestore();
        }
      });

      it('T15605 T15639 keeps a checkpoint and shows every later objection without authorizing it', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        const { endSession } = await import('../index.js');
        const { closeAllDatabases } = await import('../../store/sqlite.js');
        await link();
        vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
        const { task } = await save();
        const previous = await read();
        expect(previous.handoff.success).toBe(true);
        expect((await endSession(root, { sessionId: 'ses_live' })).status).toBe('ended');
        vi.stubEnv('CLEO_SESSION_ID', undefined);
        await closeAllDatabases();
        const newer = ['HOLD from a second author', 'Update without an instruction'];
        for (const notes of newer) await updateTask({ taskId: 'T9001', notes }, root);
        for (const compact of [false, true]) {
          await closeAllDatabases();
          const board = await readResumeLead(root, false, false, compact);
          expect(board.recheckCursor).toMatch(/^lead\./);
          expect(board.recheckCursor).not.toBe(previous.recheckCursor);
          expect(board.leadTransfer).toMatchObject({
            authorized: false,
            next: expect.stringMatching(/^Held\. /),
            reviewHoldsOn: expect.arrayContaining(['T9001']),
          });
          expect(board).toMatchObject({
            handoffState: 'held',
            handoff: { success: false, error: { message: 'Held by a STOP or HOLD note.' } },
            holds: { total: 1, notes: [{ beforeNote: 3, text: newer[0] }] },
          });
          const row = board.roots[0];
          expect(row?.note).toContain(newer[1]);
          expect(row?.history).toEqual({
            historicalCheckpoint: task.notes?.[1],
            interveningNotes: [expect.stringContaining(newer[0])],
            checkpointBeforeNote: 2,
            params: { taskId: 'T9001', beforeNote: 4, recentNotes: 3 },
          });
          if (!row?.history) throw Error('missing recovery page');
          const page = await taskShowOperation(root, row.history.params);
          if (!page.success) throw Error(page.error.message);
          expect(page.data.task.notePage?.items).toEqual([
            task.notes?.[1],
            expect.stringContaining(newer[0]),
            expect.stringContaining(newer[1]),
          ]);
          expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        }
      });

      it('T15608 names the actual eligible roots when only a child has a valid link', async () => {
        await link('T9005');
        await expect(save()).rejects.toThrow(/Cannot bind.*430.*T9002, T9003.*T9005.*child task/);
        expect((await read()).roots[0]?.total).toBe(1);
      });

      it('T15608 reports the actual refusal on eligible roots without appending a note', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        await expect(save()).rejects.toThrow(/T9002, T9003.*No receipt/);
        await link();
        await expect(save(430, ' ')).rejects.toThrow(/T9002, T9003.*blank.*notes/);
        await expect(save(430, '界'.repeat(5000))).rejects.toMatchObject({
          codeName: 'E_CHECKPOINT_TOO_LARGE',
          details: { limitBytes: 5120 },
        });
        await expect(
          updateTask({ taskId: 'T9005', checkpointPr: 430, notes: 'Review' }, root),
        ).rejects.toThrow(/T9005.*T9002, T9003.*continuation is T9001/);
        queue({ number: 430, head: 'b'.repeat(40) === head ? 'c'.repeat(40) : 'b'.repeat(40) });
        await expect(save()).rejects.toThrow(/T9002, T9003.*queue on T9002.*stale/);
        await linkTaskPr(
          root,
          { taskId: 'T9002', prNumber: 430 },
          {
            readPr: async () => ({ headSha: head, state: 'CLOSED', ciState: 'success' }),
          },
        );
        await expect(save()).rejects.toThrow(/T9002, T9003.*link on T9002 is CLOSED/);
        expect((await read()).roots[0]?.total).toBe(1);
      });

      it('T15608 T15639 holds the 18:39 checkpoint for the 18:41 objection', async () => {
        const checkpoint = '2026-12-23 18:39:49 UTC: ' + JSON.stringify({ leadHandoff: saved });
        const objection = '2026-12-23 18:41:24 UTC: OBJECTION. Hold all actions.';
        note('T9001', checkpoint, objection);
        queue(pr);
        const board = await read();
        expect(board).toMatchObject({
          handoffState: 'held',
          handoff: { success: false, error: { message: 'Held by a STOP or HOLD note.' } },
          holds: { total: 1, notes: [{ text: 'Hold all actions.' }] },
        });
        expect(board.roots[0]?.note).toBe(objection);
        expect(board.leadTransfer.authorized).toBe(false);
        expect(board.leadTransfer.reviewHoldsOn).toContain('T9001');
        // Changed evidence still refuses the action and keeps both notes readable.
        queue({ ...pr, receiptId: 'Ref-0002' });
        expect((await refused()).roots[0]).toMatchObject({
          note: objection,
          history: { historicalCheckpoint: checkpoint },
        });
      });

      it('T15605 caps history at 20 and finds the last exact marker across multiple pages', async () => {
        const checkpoint = stamp + JSON.stringify({ leadHandoff: saved });
        const later = Array.from({ length: 21 }, (_, i) => 'Status ' + i);
        note('T9001', checkpoint, 'Prior', checkpoint, ...later, 'prose ' + checkpoint);
        queue(pr);
        const board = await read();
        expect(board.handoff).toEqual({ success: true, data: saved });
        expect(board.roots[0]?.history).toEqual({
          checkpointBeforeNote: 3,
          params: { taskId: 'T9001', beforeNote: 25, recentNotes: 20 },
        });
        // A later note left out of the board is never reusable by cursor.
        expect(board.recheckCursor).toBeNull();
        expect(board.leadTransfer.next).toContain('22 later note(s) on T9001');
        note('T9001', checkpoint, 'x'.repeat(20000));
        const large = await read();
        expect(large.handoff).toEqual({ success: true, data: saved });
        expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(8192);
        expect(large.roots[0]).toMatchObject({
          withheld: true,
          history: { checkpointBeforeNote: 1 },
        });
        expect(large.recheckCursor).toBeNull();
        note('T9001', 'prose ' + checkpoint, 'ordinary update');
        expect((await refused()).roots[0]?.history).toBeUndefined();
      });

      it.each([42, 430])('T15589 refuses ambiguous numbers for PR %i', async (target) => {
        await openHead(target);
        queue({ number: target, head });
        await linkTaskPr(
          root,
          { taskId: 'T9002', prNumber: target },
          {
            readPr: async () => ({ headSha: head, state: 'OPEN', ciState: 'success' }),
          },
        );
        await save(target, 'Check PR #' + target + ' before proceeding');
        const original = await read();
        expect(original.handoff.success).toBe(true);
        const cases: [boolean, string][] = [
          ...ambiguousTargets.map((text): [boolean, string] => [false, text]),
          ...[...taskDirections, ...prDirections].map((text): [boolean, string] => [true, text]),
          [true, 'Next action: PR #430 waits for the job on host1; then merge.'],
          [true, 'Wait for ci-us-4 on host1.example.net before merging #430'],
          [false, 'Review PR #430 at 320 and 390 pixels per T4009'],
          [false, 'Wait for ci-us-4 on host1 then merge PR431'],
          [false, 'Review PR 431 comments on host1'],
          [false, 'Review #431 checks on host1'],
          [false, 'gh pr view 431 comments'],
          [false, 'gh pr merge --squash 431 checks'],
          [false, 'gh pr merge 1234567'],
          [false, 'Review PR no. 1234567'],
          [false, 'Wait for ci-us-4 then gh pr merge 431'],
          [false, 'Wait for ci-us-4 then merge 431'],
          [false, 'Review #430 and PR-431 on host1'],
          [false, 'gh pr merge 431'],
          [false, 'Review #430 and 431'],
          [false, 'PR-430 or 431'],
          [false, 'PR no. 430, 431'],
          [false, '#430 & 431'],
          [false, 'gh pr view 430 then gh pr close 431'],
          [false, 'Recheck #3305 at 1dbfe8866 before considering any action.'],
          [true, 'gh pr merge --squash'],
          [true, 'gh pr merge --match-head-commit 430'],
          [true, 'gh pr merge 430; gh pr merge'],
          [false, 'Review PR 431'],
          [false, 'gh pr merge 430 then merge 431'],
          [false, 'gh pr merge 430 once 431 lands'],
          [false, '**gh pr merge 431**'],
          [false, 'Run:gh pr merge 431'],
          [false, 'gh pr merge #430 then 431 or 432'],
          [false, 'gh pr -Rowner/repo view 430'],
          [false, 'gh pr review --comment -b "Release 431" 430'],
          [false, 'gh pr close --comment "review 431" 430'],
          [false, 'gh pr edit -t "Release 431" -b 431 430'],
          [false, 'Review PRs 430 and 431'],
          [false, 'Review pull request: 431'],
          [false, 'Review #430 or 431'],
          [false, 'Run gh pr merge 431 --squash'],
          [false, 'Run "gh pr merge 431"'],
          [false, '(gh pr merge 431)'],
          [false, '/opt/homebrew/bin/gh pr merge 431'],
          [false, 'GH PR merge 431'],
          [false, 'gh pr status then gh pr merge 431'],
          [false, 'gh pr review --comment 431'],
          [false, 'gh -R other/repo pr merge 431'],
          [false, '#430 plus 431'],
          [false, 'gh pr merge 430 then gh pr review --approve 431'],
          [false, 'gh pr merge 430 && gh pr view 431'],
          [false, 'gh pr merge 430 | gh pr checks 431'],
          [false, 'gh pr close --comment 431'],
          [false, 'gh pr view --repo=owner/repo 430'],
          [false, 'gh pr merge -s 431'],
          [false, 'gh pr merge --match-head-commit abc 431'],
          [false, 'gh pr update-branch 431'],
          [false, 'gh pr checks 430 431'],
          [false, 'gh pr merge -R another/repo 430'],
          [false, 'Review #430, and 431'],
          [false, 'Review #430, 431'],
          [false, '#430-431'],
          [false, 'PR-431'],
          [false, 'PR no. 431'],
          [false, 'Review #430 and 431, then run tests'],
          [false, 'Review #430, 430, 431'],
          [false, 'Review #430, then PR431'],
          [false, 'Compare #430 with #431'],
          [false, 'Review owner/repo#430'],
          [false, 'Verify /owner/repo#430'],
          [false, 'Verify /owner/repo PR #430'],
          [false, 'Bind T4318 AC1 then merge #431'],
          [false, 'Check #AC431'],
          [false, 'Review PR AC431'],
          [false, 'Verify /api/ready for AC1 then merge 431'],
          [false, 'Check AC1 and other/repo#430'],
          [false, 'Check /other/repo #430'],
          [false, 'Get /repos/other/repo/pulls'],
          [false, 'Verify /api/ready/owner/repo #430'],
          [false, 'Verify /owner/repo/pull/430'],
          [false, 'Verify //other/repo'],
          [false, 'Check https://github.com/owner/repo/pull/430'],
          [false, 'Verify /api/ready. Then merge owner/repo#430'],
          [false, 'Verify /api/ready. Then merge #431'],
          [false, 'Check /api/ready --repo other/repo'],
          [false, 'Check /api/ready. Then run gh pr view -R other/repo 430'],
          [false, 'Read https://example.org/repo/pull/430'],
          [false, 'Review #430 and 3 test shards'],
          [false, 'Review #430 with 3 test shards'],
          [true, 'Run gh pr list and triage'],
          [true, 'gh pr status'],
          [true, 'gh pr create --fill'],
          [true, 'gh pr merge 430 if green'],
          [true, 'gh pr checks 430 until green'],
          [true, 'gh pr merge #430'],
          [true, 'gh pr merge #430 if green'],
          [true, 'Check 430 at 2026-12-23T08:04:33.123Z for a431aaa or 1111111'],
          [false, 'Merge #430, 3 approvals recorded'],
          [false, 'Merge #430 after 3 approvals'],
          [true, 'gh pr merge 430 -r'],
          [false, 'gh pr merge 430 after 3 approvals'],
          [false, 'gh pr checks 430 then wait 5 minutes'],
          [true, 'gh pr review --approve 430 and then gh pr checks 430'],
          [true, 'gh pr merge -s 430'],
          [true, '(gh pr merge 430)'],
          [true, 'Run "gh pr merge 430"'],
          [true, 'gh pr merge --match-head-commit abc 430'],
          [false, 'Review 430, 431 then 432'],
          [false, 'Recheck #430, main has 3444 open items'],
          [false, '#430 then 431'],
          [false, 'Merge 431'],
          [false, 'gh pr view 430, 431'],
          [true, 'Do not run gh pr merge until the review lands'],
          [true, 'gh pr merge --match-head-commit 24e9bc9dc4898cef2a0dd70be6a16d1a91c2c0a7 430'],
          [false, 'gh pr merge --match-head-commit 24e9bc9dc4898cef2a0dd70be6a16d1a91c2c0a7 431'],
          [false, 'gh pr checks --interval 30 430'],
          [false, 'gh pr checks -i 30 431'],
          [false, 'gh pr edit --body="review 431" 430'],
          [false, 'gh pr edit --title "review 430" 431'],
          [false, 'gh pr view --json number --jq .number 431'],
          [false, 'PR #430 or 1'],
          [true, 'Recheck PR #430 at 12:30'],
          [false, 'pull/431'],
          [true, 'gh pr merge --auto'],
          [false, 'gh pr merge -r 431'],
          [false, 'gh pr merge -m 431'],
          [false, 'gh pr review -a 431'],
          [false, 'gh pr merge "431"'],
          [false, 'gh pr review --body-file x 431'],
          [false, 'merge #430 and then 431'],
          [false, 'PRs 430/431'],
          [false, 'Recheck 431'],
          [false, 'Review 3 comments'],
          [true, 'Review three comments on #430 every thirty seconds'],
          [true, 'Review T4009 PR #430 on 2026.12.19 or v0.14.3-rc1 at 18:41:24Z'],
          [true, 'T32 and T77 at 18:41, check PR #430'],
          [true, 'SG-32 and E77 at 18:41, check PR #430'],
          [false, 'gh api repos/other/repo/pulls/430/merge'],
          [false, 'GH_REPO=other/repo gh pr merge 430'],
          [false, 'Merge other/repo PR 430'],
          [false, 'Merge #431.0'],
          [false, 'Merge #4310000'],
          [false, 'PR E431'],
          [false, 'PR 431.0'],
          [true, 'Already in laneX431'],
          [false, 'gh pr merge --repo other/repo 430'],
          [false, 'Review #430 against T4009 at 320/390 widths'],
        ];
        // Exercise the same statements at both ID lengths. Leave unrelated
        // quantities, dates and revisions unchanged.
        const render = (text: string) =>
          text.replace(/43[01](?![\da-f])/gi, (n) => String(target + Number(n) - 430));
        for (const [allowed, text] of cases) {
          if (!allowed)
            await expect(save(target, render(text)), text).rejects.toThrow(
              /checkpoint action conflicts/i,
            );
        }
        await expect(save(target, 'Review ' + target + ', 43 then 432')).rejects.toThrow(
          /conflicts.*43/,
        );
        const after = await read();
        expect(after.handoff).toEqual(original.handoff);
        expect(after.roots[0]).toEqual(original.roots[0]);
        for (const [allowed, text] of cases) {
          if (!allowed) continue;
          await save(target, render(text));
          expect((await read()).handoff, text).toMatchObject({
            success: true,
            data: { savedNextAction: render(text) },
          });
        }
      });

      it.each([
        '#430: bind T4333 verdicts, deploy, verify /api/ready.',
        '#430: bind T4318 verdicts (AC1 met; AC2 and AC3 Refs) once PR CI is green at fe3ed439, merge, deploy, verify /api/ready.',
      ])('T15619 keeps a local readiness check with the exact target and holds: %s', async (action) => {
        await link();
        await save(430, action);
        expect((await read()).handoff).toMatchObject({
          success: true,
          data: { savedNextAction: action, blockers: saved.blockers },
        });
        for (const latest of await previews()) {
          expect(latest?.text).toContain(action);
          expect(latest?.reportedBlockers).toEqual(saved.blockers);
        }
      });

      it.each([
        ['current', 'Await independent review'],
        ['held', 'Hold pending independent review'],
      ])('T15589 T15639 keeps an exact action and all blockers visible together on both entry paths when %s', async (state, first) => {
        await link('T9002', head, 'failure');
        const action = 'Recheck #430 at 12ab12ab1 before considering any action.';
        const holds = [first, 'Keep the incumbent running'];
        const { updateTask } = await import('../../tasks/update.js');
        await updateTask(
          { taskId: 'T9001', checkpointPr: 430, notes: action, checkpointBlockers: holds },
          root,
        );
        const expected = [...holds, 'PR #430 CI: failure'];
        if (state === 'held') {
          // The lead decision on T15639: a blocker that is a hold outranks the saved action.
          const board = await read();
          expect(board).toMatchObject({
            handoffState: 'held',
            handoff: { success: false },
            holds: { total: 1, notes: [{ taskId: 'T9001', text: first }] },
          });
          for (const text of [action, ...expected]) expect(board.roots[0]?.note).toContain(text);
          for (const latest of await previews()) {
            expect(latest?.text.startsWith(`Held by T9001: ${first} `)).toBe(true);
            expect(latest).toMatchObject({ handoffState: 'held', reportedBlockers: expected });
          }
          return;
        }
        expect((await read()).handoff).toMatchObject({
          success: true,
          data: { savedNextAction: action, blockers: expected },
        });
        for (const latest of await previews()) {
          expect(latest?.text).toContain('Unverified PR #430');
          expect(latest?.text).toContain(action);
          expect(latest?.reportedBlockers).toEqual(expected);
          expect(latest?.lead?.params.lead).toBe(true);
        }
      });

      it('T15627 saves the listing digest only when the root has no declared queue', async () => {
        const train = await import('../../tasks/merge-train.js');
        const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
        const listing = (revision: string, more = false) =>
          JSON.stringify({
            data: {
              repository: {
                id: 'repo',
                p430: { number: 430, state: 'OPEN' },
                pullRequests: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: more },
                  nodes: [{ number: 430, headRefOid: revision }],
                },
              },
            },
          });
        try {
          await link();
          await save();
          expect(gh).toHaveBeenCalledTimes(1);
          note('T9002', 'Separate hold');
          for (const incomplete of ['offline', 'malformed', 'partial']) {
            if (incomplete !== 'offline')
              gh.mockResolvedValueOnce(incomplete === 'partial' ? listing(head, true) : '{}');
            const { task } = await save();
            expect(task.notes?.at(-1)).not.toContain('headsDigest');
            gh.mockResolvedValueOnce(listing(head));
            const board = await readResumeLead(root, false, true);
            expect(board.prCheck).toMatchObject({ state: 'live', savedQueue: 'unknown' });
            expect(board.leadTransfer.authorized).toBe(false);
            expect(board.handoff).toMatchObject({
              success: false,
              error: {
                message: expect.stringContaining('queue not verified'),
                fix: expect.stringContaining('cleo update T9001 --checkpoint-pr 430'),
              },
            });
            expect(board.recheckCursor).toBeNull();
            expect(board.handoffState).not.toBe('current');
            gh.mockResolvedValueOnce(listing(head));
            const { computeLeadContinuity } = await import('../resume-board.js');
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view?.status).not.toBe('checked');
            expect(view?.statusReason).toContain('queue not verified');
            expect(view?.statusReason).toContain('cleo update T9001 --checkpoint-pr 430');
          }
          gh.mockResolvedValueOnce(listing('f'.repeat(40)));
          await expect(save()).rejects.toThrow('PR #430 moved or closed.');
          gh.mockResolvedValueOnce(listing(head));
          await save();
          gh.mockResolvedValueOnce(listing(head).replace('"repo"', '"another-repo"'));
          const wrongRepo = await readResumeLead(root, false, true);
          expect(wrongRepo.prCheck).toMatchObject({ savedQueue: 'differs' });
          expect(wrongRepo.handoff.success).toBe(false);
        } finally {
          gh.mockRestore();
        }
      });

      it('T15502 rechecks the receipt even if the saved queue still matches', async () => {
        await link();
        await save();
        for (const latest of await previews())
          expect(latest?.reportedBlockers).toEqual(saved.blockers);
        await link('T9002', head, 'failure');
        await expectDrifted();
        await refused();
      });
      it('binds a normal update to the stored receipt and invalidates it after refresh', async () => {
        const receipt = await link();
        const { task } = await save();
        expect(task.notes?.[0]).toContain('Historical lead note');
        const result = await read();
        expect(result.authority).toBe('evidence-only');
        expect(result.leadTransfer.reviewHoldsOn).toBeUndefined();
        expect(result.handoff).toEqual({
          success: true,
          data: { ...saved, receiptId: receipt.id },
        });
        expect(result.recheckCursor).toBeTruthy();
        await link('T9002', 'f'.repeat(40));
        expect((await refused()).recheckCursor).not.toBe(result.recheckCursor);
      });
      it('retains a long linked action once without losing a byte of the source note', async () => {
        const action = 'Review "delta" and keep the hold.\n' + 'Δ'.repeat(450);
        const context = 'q'.repeat(4900);
        note('T9003', context);
        const receipt = await link();
        const { task } = await save(430, action);
        const board = await read();
        expect(board.handoff).toEqual({
          success: true,
          data: { ...saved, receiptId: receipt.id, savedNextAction: action },
        });
        const parts = board.roots[0]?.noteParts;
        if (!parts || !board.handoff.success) throw Error('Expected lossless linked evidence');
        expect(parts.jsonPointer).toBe('/handoff/data');
        expect(parts.prefix + JSON.stringify(board.handoff.data) + parts.suffix).toBe(
          task.notes?.at(-1),
        );
        expect(board.roots[2]?.note).toBe(context);
        expect(board.roots.every((row) => !row.withheld)).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        expect(board.recheckCursor).toBeTruthy();
        expect((await read()).recheckCursor).toBe(board.recheckCursor);
        await link('T9002', 'f'.repeat(40));
        const changed = await refused();
        expect(changed.roots[0]?.note).toBe(task.notes?.at(-1));
        expect(changed.recheckCursor).not.toBe(board.recheckCursor);
      });
      it('T15498 shares only the exact linked encoding, with or without a valid stamp', async () => {
        note('T9003', 'q'.repeat(4900));
        await link();
        const { task } = await save(430, 'Keep on hold. ' + 'Δ'.repeat(450));
        const latest = task.notes?.at(-1);
        if (!latest) throw Error('Missing checkpoint');
        const raw = latest.slice(stamp.length);
        note('T9001', raw);
        const board = await read();
        expect(board.handoff.success).toBe(true);
        expect(board.roots[0]?.noteParts?.prefix).toBe('{"leadHandoff":');
        for (const entry of [
          ' ' + raw,
          '2026-02-30 04:32:01 UTC: ' + raw,
          raw.slice(0, -1) + ',"extra":true}',
          raw + '\n',
        ]) {
          note('T9001', entry);
          const changed = await read();
          expect(changed.roots[0]?.noteParts).toBeUndefined();
          // It is shown whole or withheld with its read, never as an inexact copy.
          if (changed.roots[0]?.withheld)
            expect(changed.roots[0].read).toBe('cleo show T9001 --recent-notes 1 --before-note 1');
          else expect(changed.roots[0]?.note).toBe(entry);
          expect(changed.recheckCursor).not.toBe(board.recheckCursor);
          expect(Buffer.byteLength(JSON.stringify(changed))).toBeLessThanOrEqual(8192);
        }
      });
      it('keeps the reported CI failure as an additional hold and refuses a changed queue', async () => {
        const receipt = await link('T9002', head, 'failure');
        await save();
        const result = await read();
        expect(result.handoff).toMatchObject({
          success: true,
          data: {
            receiptId: receipt.id,
            blockers: [...saved.blockers, 'PR #430 CI: failure'],
          },
        });
        queue();
        await refused();
        await expect(save()).rejects.toThrow(/checkpoint/i);
      });
      it('refuses an edited action, removed blockers or a second link on the same revision', async () => {
        await link();
        const { task } = await save();
        const latest = task.notes?.at(-1);
        if (!latest) throw Error('Missing checkpoint');
        for (const edit of [
          latest.replace('Check receipt', 'Skip receipt'),
          latest.replace('Keep release on hold', 'No hold'),
        ]) {
          note('T9001', edit);
          await refused();
        }
        note('T9001', latest);
        await link();
        await refused();
      });
      it('rejects invalid checkpoint inputs without changing the task or acquiring a lease', async () => {
        await link();
        const { updateTask } = await import('../../tasks/update.js');
        for (const status of ['active', 'done'] as const) {
          await expect(
            updateTask({ taskId: 'T9001', notes: 'Act', status, checkpointPr: 430 }, root),
          ).rejects.toThrow(/checkpoint/i);
        }
        await expect(save(430, '界'.repeat(5000))).rejects.toThrow(/checkpoint/i);
        await expect(
          updateTask({ taskId: 'T9001', notes: 'Act', checkpointBlockers: ['Hold'] }, root),
        ).rejects.toThrow(/checkpoint/i);
        await expect(
          updateTask({ taskId: 'T9002', notes: 'Act', checkpointPr: 430 }, root),
        ).rejects.toThrow(/checkpoint/i);
        expect((await read()).roots[0]).toMatchObject({
          total: 1,
          note: 'Historical lead note. Zero open PRs.',
        });
      });
      it('needs no hand-authored notes on either source', async () => {
        note('T9001');
        note('T9002');
        const receipt = await link();
        await save();
        expect((await read()).handoff).toEqual({
          success: true,
          data: { ...saved, receiptId: receipt.id },
        });
      });
      it('refuses missing, ambiguous or conflicting evidence before appending a note', async () => {
        await expect(save()).rejects.toThrow(/checkpoint/i);
        await link('T9002', null);
        await expect(save()).rejects.toThrow(/checkpoint/i);
        await link();
        await expect(save(430, '  ')).rejects.toThrow(/checkpoint/i);
        queue(pr); // explicit receipt disagrees with the independently observed id
        await expect(save()).rejects.toThrow(/checkpoint/i);
        queue({ number: 430, head });
        await link('T9003');
        await expect(save()).rejects.toThrow(/checkpoint/i);
        expect((await read()).roots[0]).toMatchObject({
          total: 1,
          note: 'Historical lead note. Zero open PRs.',
        });
      });
    });
  });
});
