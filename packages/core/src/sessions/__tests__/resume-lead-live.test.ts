/** Live PR heads, mailbox and task checkpoints beside the saved evidence (T14919; apart from resume-board.test.ts since T16376). */
import { isAbsolute, join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MbxRunner } from '../../orchestrate/agentmbx.js';
import { writeProjectResumeAnchors } from '../../project-info.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { resolveDualScopeDbPath } from '../../store/dual-scope-db.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import {
  computeResumeBoard,
  computeResumeSummary,
  readLeadHeadPage,
  readResumeLead,
} from '../resume-board.js';
import {
  ANCHOR_PROJECT,
  AT,
  anchorDocument,
  anchors,
  FUTURE,
  PAST,
  root,
  session,
  task,
  useResumeProject,
} from './helpers/resume-board.js';
import {
  ambiguousTargets,
  continuation,
  expectDrifted,
  head,
  liveMailbox,
  note,
  pr,
  prDirections,
  previews,
  queue,
  read,
  refused,
  saved,
  shortened,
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

    it('T15477 T15590 binds the entire live PR set and refuses a changed queue even with an unchanged target', async () => {
      const train = await import('../../tasks/merge-train.js');
      const gh = vi.spyOn(train, 'runMergeTrainGh');
      const live = () => readResumeLead(root, false, true);
      const row = { number: 430, headRefOid: head };
      const second = { ...row, number: 401 };
      const feed = (nodes: (typeof row)[], id = 'repo') =>
        gh.mockResolvedValueOnce(
          JSON.stringify({
            data: {
              repository: {
                id,
                p430: {
                  number: 430,
                  state: nodes.some((n) => n.number === 430) ? 'OPEN' : 'CLOSED',
                },
                pullRequests: {
                  totalCount: nodes.length,
                  pageInfo: { hasNextPage: false },
                  nodes,
                },
              },
            },
          }),
        );
      try {
        const local = await read();
        expect(local.prCheck.state).toBe('unchecked');
        expect(gh).not.toHaveBeenCalled();
        feed([row, second]);
        const first = await live();
        expect(first.prCheck).toEqual({
          state: 'live',
          open: 2,
          savedQueue: 'matches',
          ci: { passed: 0, failed: [], pending: [], unknown: [401, 430] },
        });
        expect(first).toMatchObject({ openPrHeads: [second, row] });
        expect(first.handoff).toEqual({ success: true, data: saved });
        expect(first.recheckCursor).toBeTruthy();
        expect(first.recheckCursor).not.toBe(local.recheckCursor);
        const query = gh.mock.calls[0]![0].join(' ');
        expect(query).toContain('headRefOid');
        expect(query).not.toMatch(/body|--cache/);
        feed([second, row]);
        expect(first.actionPrStatus).toBe('verified-open');
        const reordered = await live();
        expect(reordered.recheckCursor).toBe(first.recheckCursor);
        expect(reordered.handoff).toEqual(first.handoff);
        for (const nodes of [
          [row],
          [row, second, { ...row, number: 4010 }],
          [row, { ...second, headRefOid: 'f'.repeat(40) }],
        ]) {
          feed(nodes);
          const changed = await live();
          expect(changed.recheckCursor).toBeNull();
          expect(changed.prCheck).toMatchObject({ state: 'live', savedQueue: 'differs' });
          expect(changed.actionPrStatus).toBe('verified-open');
          expect(changed.handoff).toMatchObject({
            success: false,
            error: { code: 'E_VALIDATION', fix: expect.stringMatching(/queue/i) },
          });
          expect(changed.handoff).not.toHaveProperty('data');
          expect(changed.leadTransfer.authorized).toBe(false);
          expect(changed.roots).toEqual(first.roots);
          expect(changed).toMatchObject({
            openPrHeads: [...nodes].sort((a, b) => a.number - b.number),
          });
          expect(Buffer.byteLength(JSON.stringify(changed))).toBeLessThanOrEqual(8192);
        }
        expect((await read()).handoff).toEqual(local.handoff);
        feed([row, second], 'other-repo');
        expect((await live()).recheckCursor).not.toBe(first.recheckCursor);
        // T15653: a moved head remains visible, with no transferable action.
        const moved = { ...row, headRefOid: 'f'.repeat(40) };
        feed([second, moved]);
        const newer = await live();
        expect(newer).toMatchObject({
          openPrHeads: [second, moved],
          handoff: { success: false },
          leadTransfer: { authorized: false },
          recheckCursor: null,
        });
        expect(newer.handoff).not.toHaveProperty('data');
        expect(newer.prCheck.headsOmitted).toBeUndefined();
        for (const nodes of [[], [second]]) {
          feed(nodes);
          const conflict = await live();
          expect(conflict.prCheck).toMatchObject({ state: 'live', headsOmitted: true });
          expect(conflict).not.toHaveProperty('openPrHeads');
          expect(conflict.handoff).toMatchObject({ success: false });
          expect(conflict.handoff).not.toHaveProperty('data');
          expect(conflict.recheckCursor).not.toBe(first.recheckCursor);
        }
        // Leave room for the notes and hold IDs, but not a conflict cursor.
        note('T9003', 'HOLD');
        feed([row]);
        const conflict = await live();
        const withoutCursor = {
          ...conflict,
          roots: conflict.roots.map((item) => ({ ...item, title: undefined })),
          openPrHeads: undefined,
          prCheck: { ...conflict.prCheck, headsOmitted: true },
          recheckCursor: null,
        };
        const hold = 'HOLD' + 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(withoutCursor)));
        note('T9003', hold);
        feed([row]);
        const tight = await live();
        expect(tight.prCheck).toMatchObject({ state: 'live', savedQueue: 'differs' });
        expect(tight.roots[2]?.note).toBe(hold);
        expect(tight.recheckCursor).toBeNull();
        expect(tight.leadTransfer).toMatchObject({
          authorized: false,
          reviewHoldsOn: ['T9001', 'T9002', 'T9003'],
        });
        expect(Buffer.byteLength(JSON.stringify(tight))).toBeLessThanOrEqual(8192);
        note('T9003');
        note('T9001', 'Merge #430 now');
        feed([]);
        const historical = await live();
        expect(historical.handoff.success).toBe(false);
        expect(historical.actionPrStatus).toBe('closed');
        expect(historical.prCheck).toEqual({ state: 'live', open: 0, savedQueue: 'differs' });
        expect(historical.roots[0]?.note).toBe('Merge #430 now');
        expect(historical.recheckCursor).toBeTruthy();
        feed([row]);
        expect((await live()).recheckCursor).not.toBe(historical.recheckCursor);
        queue();
        feed([]);
        expect((await live()).prCheck).toMatchObject({ savedQueue: 'matches' });
        feed([row]);
        expect((await live()).prCheck).toMatchObject({ savedQueue: 'differs' });
        note('T9003', JSON.stringify({ openPRs: [] }));
        feed([]);
        expect((await live()).prCheck).toMatchObject({ savedQueue: 'unknown' });
        note('T9003', 'Other work');
        note('T9001', stamp + JSON.stringify({ leadHandoff: saved }), 'New objection');
        for (const nodes of [[], [row]]) {
          feed(nodes);
          const displaced = await live();
          expect(displaced.prCheck).toMatchObject({
            savedQueue: nodes.length ? 'differs' : 'matches',
          });
          expect(displaced.handoff.success).toBe(false);
          expect(displaced.roots[0]?.note).toBe('New objection');
          expect(displaced.roots[0]?.history?.historicalCheckpoint).toContain('leadHandoff');
          expect(Buffer.byteLength(JSON.stringify(displaced))).toBeLessThanOrEqual(8192);
        }
        queue(pr, pr);
        feed([row]);
        expect((await live()).prCheck).toMatchObject({ savedQueue: 'unknown' });
      } finally {
        gh.mockRestore();
      }
    });

    it('T15478 keeps the 08:14 merge recommendation historical when #3277 merged at 08:03', async () => {
      note('T9001', '2026-12-22 06:56:02 UTC: FIRST ACTION: Merge #3277 when green');
      const before = await read();
      const train = await import('../../tasks/merge-train.js');
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValueOnce(
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p3277: { number: 3277, state: 'MERGED' },
              pullRequests: {
                totalCount: 0,
                pageInfo: { hasNextPage: false },
                nodes: [],
              },
            },
          },
        }),
      );
      try {
        const summary = await computeResumeSummary(root);
        expect(summary.projectAnchors.continuation?.latestNote).toMatchObject({
          text: expect.stringContaining('Merge #3277'),
          actionPrStatus: 'unknown',
        });
        const local = await read();
        expect(local.recheckCursor).toBeTruthy();
        expect(local.recheckCursor).toBe(before.recheckCursor);
        expect(local.actionPrStatus).toBe('unknown');
        expect(gh).not.toHaveBeenCalled();
        const live = await readResumeLead(root, false, true);
        expect(live).toMatchObject({
          prCheck: { state: 'live', open: 0 },
          openPrHeads: [],
          actionPrStatus: 'merged',
          handoff: { success: false },
        });
        expect(live.recheckCursor).not.toBe(local.recheckCursor);
        gh.mockResolvedValueOnce(
          JSON.stringify({
            data: { repository: { id: 'repo', p3277: { number: 3277, state: 'MERGED' } } },
          }),
        );
        const board = await computeResumeBoard(root, {
          mbx: false,
          prs: true,
          readMergeQueue: async () => ({ available: true, prs: [] }),
        });
        expect(board.summary.projectAnchors.continuation?.latestNote).toMatchObject({
          text: expect.stringContaining('Merge #3277'),
          actionPrStatus: 'merged',
        });
      } finally {
        gh.mockRestore();
      }
    });

    it('T15557 keeps live PR heads ahead of optional titles on a crowded board', async () => {
      const train = await import('../../tasks/merge-train.js');
      const nodes = [401, 430].map((number) => ({ number, headRefOid: head }));
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockImplementation(async () =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p430: { number: 430, state: 'OPEN' },
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
      );
      try {
        const live = () => readResumeLead(root, false, true);
        note('T9003', 'x');
        const baseline = await live();
        expect(baseline).toMatchObject({ openPrHeads: nodes });
        expect(baseline.roots.some((row) => row.title)).toBe(true);
        // Go one byte past the cap with all titles. The notes and every head still fit.
        const context = 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(baseline)) + 2);
        note('T9003', context);
        const board = await live();
        expect(board).toMatchObject({ openPrHeads: nodes, handoff: baseline.handoff });
        expect(board.roots.map((row) => row.note)).toEqual([
          baseline.roots[0]?.note,
          baseline.roots[1]?.note,
          context,
        ]);
        expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        expect(board.recheckCursor).toBeTruthy();
        expect((await live()).recheckCursor).toBe(board.recheckCursor);
        nodes[0]!.headRefOid = 'b'.repeat(40);
        expect((await live()).recheckCursor).not.toBe(board.recheckCursor);
        expect(await read()).not.toHaveProperty('openPrHeads');
      } finally {
        gh.mockRestore();
      }
    });

    it('T15880 keeps a pending owner question and released mailbox visible without reclaiming or reconciling', async () => {
      const { askOwnerUnparked } = await import('../../tasks/owner-ask.js');
      const { decisionId } = await askOwnerUnparked(
        root,
        'ask-tool',
        {
          question: 'Resume this job?',
          options: [
            { label: 'Hold', description: 'Leave the job paused.' },
            { label: 'Resume', description: 'Continue the job.' },
          ],
          recommended: 'Hold',
        },
        { CLEO_SESSION_ID: 'ses_live', CLAUDE_CODE_SESSION_ID: 'lead' },
      );
      const mbx = await import('../../orchestrate/agentmbx.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const recovery = await import('../orphan-recovery.js');
      const reconcile = vi.spyOn(recovery, 'reconcileOnResume');
      const reply = liveMailbox(12);
      const seat = JSON.parse(reply.stdout);
      seat.state = 'stale';
      seat.head.agent = 'fixture-lead';
      seat.evidence = 'unknown'; // Released while the conversation still runs.
      seat.liveness.state = 'released';
      const pending = ['private unread request'];
      const run = vi.fn<MbxRunner>(async (args) => {
        if (args[0] === 'ack') pending.pop();
        return { ...reply, stdout: JSON.stringify(args[0] === 'inbox' ? pending : seat) };
      });
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
      const board = await readResumeLead(root);
      const view = await computeLeadContinuity(root, { prs: false, reconcile: true });
      expect(board.leadTransfer.notice).toMatch(
        /mailbox unbound.*mbx_whoami.*mbx_identity.*name "fixture-lead".*expected_epoch 3/,
      );
      expect(view?.notice).toBe(board.leadTransfer.notice);
      for (const page of [board, view]) {
        expect(page?.pendingQuestions).toEqual({ count: 1, read: `cleo ask show ${decisionId}` });
        const json = JSON.stringify(page);
        expect(json).not.toMatch(/private unread|0 unread|"unread":0/i);
        expect(Buffer.byteLength(json)).toBeLessThanOrEqual(8192);
      }
      expect(board.leadTransfer.authorized).toBe(false);
      expect(view?.transferAuthorized).toBe(false);
      expect(reconcile).not.toHaveBeenCalled();
      const probe = ['lead', 'state', '--project', root, '--json'];
      expect(run.mock.calls.map(([args]) => args)).toEqual([probe, probe]);
      expect(pending).toHaveLength(1);

      seat.evidence = 'lease-lost';
      const notice = async () => (await readResumeLead(root)).leadTransfer.notice;
      expect(await notice()).toBe(board.leadTransfer.notice);
      seat.liveness.state = 'dead';
      expect(await notice()).toBe(board.leadTransfer.notice);
      seat.liveness.state = 'stale';
      expect(await notice()).toBeUndefined();
      seat.liveness.state = 'released';
      seat.liveness.scope = 'peer';
      expect(await notice()).toBeUndefined();
      seat.liveness.scope = 'native';
      seat.evidence = 'unverified';
      expect(await notice()).toBeUndefined();
    });

    it('T16196 says unverified with reason and time, neither live nor free', async () => {
      const mbx = await import('../../orchestrate/agentmbx.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const { observeLeadSeat } = await import('../resume-lead.js');
      const reply = liveMailbox(12, true, 'fixture-lead');
      const base = JSON.parse(reply.stdout);
      const mode = { mode: 'balanced', source: 'global', authorized: true };
      const unverified = { reason: 'reconnecting', last_confirmed: PAST };
      const liveness = { ...base.liveness, state: 'unknown' };
      let seat: object = {};
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
        ...reply,
        stdout: JSON.stringify({ ...base, mode, state: 'stale', ...seat }),
      }));
      // The caller is the conversation that held the seat. That is no proof either.
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
      const said = { state: 'unverified', reason: 'reconnecting', lastConfirmed: PAST };
      for (const evidence of ['unknown', 'unverified']) {
        seat = { evidence, liveness: { ...liveness, unverified } };
        const board = await readResumeLead(root);
        expect(board.incumbent).toMatchObject({ ...said, head: { agent: 'lead' } });
        expect(JSON.stringify(board)).not.toContain('fixture-lead');
        expect(board.recheckCursor).toBeNull();
        expect(board.leadTransfer.authorized).toBe(false);
        expect(board.leadTransfer.notice ?? '').not.toMatch(/seat is free|reclaim/);
        const view = await computeLeadContinuity(root, { prs: false });
        expect(view?.incumbent).toEqual({ ...said, agent: 'lead', host: 'local' });
        expect(view?.notice).toBeUndefined();
        expect(view?.transferAuthorized).toBe(false);
        expect(await observeLeadSeat(root, ANCHOR_PROJECT)).toMatchObject({
          held: false,
          waitSeat: null,
        });
      }
      // Without the mark, or with a lease proven lost, a stale seat still reads stale.
      for (const stale of [
        { evidence: 'unknown', liveness },
        { evidence: 'lease-lost', liveness: { ...liveness, state: 'dead' } },
        { evidence: 'lease-lost', liveness: { ...liveness, state: 'dead', unverified } },
      ]) {
        seat = stale;
        expect((await readResumeLead(root)).incumbent.state).toBe('stale');
        expect((await computeLeadContinuity(root, { prs: false }))?.incumbent.state).toBe('stale');
      }
    });

    it('T16193 says how to take a free lead seat, and never when it is held, unknown or on hold', async () => {
      const mbx = await import('../../orchestrate/agentmbx.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const { addLeadDirective, retireLeadDirective } = await import(
        '../../store/lead-directives.js'
      );
      vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
      // The usual blocker "Keep release on hold" may be a hold itself.
      const quiet = { blockers: ['Review pending'] };
      continuation(quiet);
      const reply = liveMailbox(12);
      const base = JSON.parse(reply.stdout);
      const free = {
        ...base,
        mode: { mode: 'balanced', source: 'global', authorized: true },
        state: 'stale',
        evidence: 'lease-lost',
        liveness: { ...base.liveness, state: 'released' },
      };
      let seat: object = free;
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
        ...reply,
        stdout: JSON.stringify(seat),
      }));
      const texts = async () => {
        const board = await readResumeLead(root);
        const view = await computeLeadContinuity(root, { prs: false });
        expect(board.leadTransfer.authorized).toBe(false);
        expect(view?.transferAuthorized).toBe(false);
        for (const page of [board, view])
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
        return [board.leadTransfer.notice, view?.notice];
      };
      const said =
        'The lead seat is free: no running program holds it. To take it, call mbx_identity {"action":"claim","name":"lead","expected_epoch":3}';
      const silent = async (label: string) => {
        for (const text of await texts()) expect(text ?? '', label).not.toMatch(/seat is free/);
      };

      expect(await texts()).toEqual([said, said]);
      const { leadTransfer } = await readResumeLead(root);
      expect(leadTransfer.reason).not.toMatch(/cannot assume/);

      const states: [string, object][] = [
        ['held', base],
        ['given back while its program runs', { ...free, evidence: 'unknown' }],
        [
          'unknown program',
          { ...free, evidence: 'unknown', liveness: { ...free.liveness, state: 'unknown' } },
        ],
        ['seen by another machine', { ...free, liveness: { ...free.liveness, scope: 'peer' } }],
        ['revoked', { ...free, state: 'revoked' }],
        ['no answer', {}],
        // AgentMBX refuses the claim in these lead modes, so the sentence would mislead.
        ['strict mode', { ...free, mode: { ...free.mode, mode: 'strict' } }],
        ['unsigned mode', { ...free, mode: { ...free.mode, authorized: false } }],
        ['no mode', { ...free, mode: undefined }],
      ];
      for (const [label, state] of states) {
        seat = state;
        await silent(label);
      }

      seat = { ...free, mode: { ...free.mode, mode: 'yolo' } };
      expect(await texts()).toEqual([said, said]);
      seat = free;
      vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
      await silent('a worker');
      vi.stubEnv('CLEO_AGENT_ROLE', '');
      // An instruction that names neither the seat nor a hold leaves the sentence.
      await addLeadDirective(root, { text: 'Write short commit messages.' });
      expect(await texts()).toEqual([said, said]);
      for (const text of [
        'STOP: do not publish before CI is green.',
        'HOLD: no takeover of this project.',
        'No new lead until Monday.',
        'Nobody may take over the seat.',
        'HOLD: no transfer',
        'STOP: do not claim the mailbox',
        'STOP: do not call mbx_identity',
        'HOLD: do not take the role',
        'STOP: nobody else may continue here',
        'STOP until the owner is back',
        'STOP: wait for the owner before any work',
      ]) {
        const { id } = (await addLeadDirective(root, { text })).directive;
        await silent(text);
        await retireLeadDirective(root, { id, reason: 'The owner ended it' });
        expect(await texts(), text).toEqual([said, said]);
      }
      const accessor = await getTaskAccessor(root);
      const { isSessionHold } = await import('../handoff.js');
      // Not a text from above: an ended session's words that a directive retired no longer stand.
      for (const text of ['No new lead until Monday.', 'STOP until the owner answers']) {
        continuation({ blockers: [text] });
        await silent(`saved blocker: ${text}`);
        continuation({ ...quiet, savedNextAction: text });
        await silent(`saved next action: ${text}`);
        continuation(quiet);
        const ended = session('ses_seat_end', 'ended');
        const left: object[] = [{ continuation: { nextActions: [], blockers: [text] } }];
        if (isSessionHold(text)) left.push({ note: text });
        for (const handoff of left) {
          await accessor.upsertSingleSession({ ...ended, handoffJson: JSON.stringify(handoff) });
          await silent(`session end: ${JSON.stringify(handoff)}`);
        }
        await accessor.upsertSingleSession({ ...ended, handoffJson: null });
      }
      expect(await texts()).toEqual([said, said]);
      note('T9003', 'STOP: do not publish before CI is green.');
      await silent('a hold on a task');
    });

    it.each([
      'disabled',
      'live',
      'skipped',
    ])('T15676 keeps inline STOPs before optional PR heads with the mailbox %s', async (mode) => {
      const train = await import('../../tasks/merge-train.js');
      const mbx = await import('../../orchestrate/agentmbx.js');
      const enabled = mode !== 'skipped';
      const bound = mode !== 'disabled';
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', bound ? '0' : '1');
      const runner =
        mode === 'live'
          ? vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => liveMailbox(9))
          : undefined;
      const nodes = Array.from({ length: 40 }, (_, i) => ({ number: i + 401, headRefOid: head }));
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockImplementation(async () =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p430: { number: 430, state: 'OPEN' },
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
      );
      try {
        const refresh = () => readResumeLead(root, enabled, true, false, true);
        // The fixture has a saved two-head handoff and now 40 live PRs.
        // An authenticated but drifted handoff must never be reused.
        const initial = await refresh();
        expect(initial).toMatchObject({ openPrHeads: nodes, recheckCursor: null });
        if (bound)
          expect(initial).toMatchObject({
            handoffState: 'drifted',
            handoff: { success: false },
            prCheck: { savedQueue: 'differs' },
          });
        const accessor = await getTaskAccessor(root);
        const holds = [];
        for (let i = 1; i <= 3; i++) {
          const sessionId = 'ses_0' + i;
          const note = ('STOP release ' + i + ' ').padEnd(1175, 'x');
          await accessor.upsertSingleSession({
            ...session(sessionId, 'ended'),
            endedAt: '2026-12-21T12:00:0' + i + '.000Z',
            handoffJson: JSON.stringify({ note }),
          });
          holds.unshift({ sessionId, note });
        }
        if (!bound) {
          // Without mailbox evidence the 40 heads fit once we drop unused hints.
          // Keep them, then force genuine overflow on the same refusal.
          const packed = await refresh();
          expect(packed).toMatchObject({
            ownerWait: { state: 'unknown', read: 'cleo session board --lead --crash-checkpoint' },
            leadTransfer: { authorized: false },
            recentSessionHolds: holds,
            openPrHeads: nodes,
            handoff: { success: false },
            recheckCursor: null,
          });
          expect(Buffer.byteLength(JSON.stringify(packed))).toBeLessThanOrEqual(8192);
        }
        for (let number = 441; number <= 444; number++) nodes.push({ number, headRefOid: head });
        const cold = await readResumeLead(root, enabled, true);
        expect(cold).toMatchObject({ recentSessionHolds: holds, recheckCursor: null });
        const changed = await refresh();
        expect(changed).toMatchObject({
          recentSessionHolds: holds,
          incumbent: bound ? { state: mode } : { state: 'unknown', reason: 'disabled' },
          prCheck: { state: 'live', open: nodes.length, headsOmitted: true },
          handoff: { success: false },
          leadTransfer: { authorized: false },
          recheckCursor: cold.recheckCursor,
        });
        expect(changed).not.toHaveProperty('openPrHeads');
        expect(changed.omittedFields).toContain('openPrHeads');
        expect(changed.headsRead).toMatch(/^cleo session board --lead --cursor heads\./);
        expect(Buffer.byteLength(JSON.stringify(changed))).toBeLessThanOrEqual(8192);
        nodes[39]!.headRefOid = 'c'.repeat(40);
        const drift = await refresh();
        expect(drift).toMatchObject({ recentSessionHolds: holds, recheckCursor: null });
        if (bound) expect(drift.handoff.success).toBe(false);
      } finally {
        runner?.mockRestore();
        gh.mockRestore();
      }
    });

    it('T15560 keeps the same evidence across ticking ages at the live list boundary', async () => {
      const train = await import('../../tasks/merge-train.js');
      const mbx = await import('../../orchestrate/agentmbx.js');
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
      const nodes = [401, 430].map((number) => ({ number, headRefOid: head }));
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p430: { number: 430, state: 'OPEN' },
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
      );
      const runner = vi.spyOn(mbx, 'runnerOf');
      const atAge = (age: number, authoritative = true) => {
        runner.mockReturnValue(async () => liveMailbox(age, authoritative));
        return readResumeLead(root, true, true);
      };
      try {
        note('T9003', 'x');
        const size = Buffer.byteLength(JSON.stringify(await atAge(9)));
        const context = 'x'.repeat(8192 - size + 1);
        note('T9003', context);
        const first = await atAge(9);
        expect(first.recheckCursor).toBeTruthy();
        for (const age of [10, 100, 0.0000012345678901234567, 599.99]) {
          const board = await atAge(age);
          expect(board.recheckCursor).toBe(first.recheckCursor);
          expect(board).toMatchObject({
            incumbent: { liveness: { heartbeat_age_s: age } },
            openPrHeads: nodes,
            handoff: { success: true, data: saved },
          });
          expect(board.roots[2]?.note).toBe(context);
          expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        }
        for (const board of [await atAge(600), await atAge(3, false)]) {
          expect(board.recheckCursor).toBeNull();
          expect(board.prCheck).toMatchObject({ state: 'live', open: 2, headsOmitted: true });
          expect(board).not.toHaveProperty('openPrHeads');
        }
        note('T9003', '界'.repeat(4000));
        const withheld = await atAge(3);
        expect(withheld.roots[2]?.withheld).toBe(true);
        // The withheld note leaves room for the action and the live heads (T15916).
        expect(withheld).toMatchObject({
          handoff: { success: true, data: saved },
          handoffState: 'partial',
          openPrHeads: nodes,
        });
        expect(withheld.recheckCursor).toBeNull();
      } finally {
        runner.mockRestore();
        gh.mockRestore();
      }
    });

    it('T15865 T15477 T15776 binds and recovers all 100 heads when there is no room for the list', async () => {
      const train = await import('../../tasks/merge-train.js');
      const nodes = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, headRefOid: head }));
      note('T9001', 'x'.repeat(3500));
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockImplementation(async () =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
      );
      try {
        const first = await readResumeLead(root, false, true);
        expect(first.prCheck).toEqual({
          state: 'live',
          open: 100,
          ci: { passed: 0, failed: [], pending: [], unknown: nodes.map((row) => row.number) },
          savedQueue: 'differs',
          headsOmitted: true,
        });
        expect(first.recheckCursor).toBeTruthy();
        expect(first).not.toHaveProperty('openPrHeads');
        expect(first.roots[0]?.note).toHaveLength(3500);
        expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8192);
        expect(first.omittedFields).toContain('openPrHeads');
        const cursor = (read?: string) => {
          expect(read).toMatch(/^cleo session board --lead --cursor heads\./);
          return read!.split(' ').at(-1)!;
        };
        const one = await readLeadHeadPage(root, cursor(first.headsRead));
        expect(one?.openPrHeads).toEqual(nodes);
        expect(one?.next).toBeUndefined();
        expect(gh.mock.calls.at(-1)?.[0].join(' ')).not.toMatch(/statusCheckRollup|body/);
        const wide = nodes.map((row) => ({ ...row, headRefOid: 'a'.repeat(64) }));
        nodes.splice(0, nodes.length, ...wide);
        expect(await readLeadHeadPage(root, cursor(first.headsRead))).toBeNull();
        const large = await readResumeLead(root, false, true);
        const page = await readLeadHeadPage(root, cursor(large.headsRead));
        const next = cursor(page?.next);
        const last = await readLeadHeadPage(root, next);
        expect(last?.next).toBeUndefined();
        expect([...(page?.openPrHeads ?? []), ...(last?.openPrHeads ?? [])]).toEqual(nodes);
        for (const part of [large, page, last]) {
          expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(8192);
          expect(part?.authority).toBe('evidence-only');
          expect(part).not.toHaveProperty('savedNextAction');
        }
        nodes[0]!.headRefOid = 'b'.repeat(64);
        expect(await readLeadHeadPage(root, next)).toBeNull();
        nodes[99]!.headRefOid = 'c'.repeat(40);
        expect((await readResumeLead(root, false, true)).recheckCursor).not.toBe(
          first.recheckCursor,
        );
      } finally {
        gh.mockRestore();
      }
    });

    it.each([
      'T9001',
      'T9002',
    ])('T15888 keeps inline STOPs on %s when the PR check fails', async (id) => {
      const train = await import('../../tasks/merge-train.js');
      const { addLeadDirective } = await import('../../store/lead-directives.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const hold = 'STOP hold Δ '.padEnd(900, 'h');
      const directive = 'STOP owner directive 界 '.padEnd(700, 'd');
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_adv', 'ended'),
        endedAt: '2026-12-21T12:00:01.000Z',
        handoffJson: JSON.stringify({ note: hold }),
      });
      await addLeadDirective(root, { text: directive });
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
      try {
        for (const size of [5600, 6400]) {
          const stop = ('STOP root Δ ' + size + ' ').padEnd(size, 'x');
          if (id === 'T9001') note(id, stamp + JSON.stringify({ leadHandoff: saved }), stop);
          else note(id, stop);
          const local = await computeLeadContinuity(root, { mbx: false, prs: false });
          const offline = await computeLeadContinuity(root, { mbx: false, prs: true });
          if (!local || !offline) throw new Error('Missing typed handoff');
          expect(offline).toMatchObject({
            status: id === 'T9001' ? 'superseded' : 'unconfirmed',
            prs: { state: 'unavailable' },
            transferAuthorized: false,
            cursor: null,
          });
          const texts = local.holds.map((h) => h.text);
          expect(texts).toContain(directive);
          if (id === 'T9002') {
            // Every hold has at least a line, so the longest one may be cut and counted (T15916).
            expect(texts).toHaveLength(3);
            if (size === 5600) expect(texts).toEqual(expect.arrayContaining([stop, hold]));
            else
              expect(texts.includes(stop)).toBe(
                !local.omitted?.some((item) => item.read.includes('cleo show T9002')),
              );
          }
          const shown = offline.holds.map((h) => h.text);
          for (const text of texts) {
            expect.soft(shown.includes(text), size + ' ' + text.slice(0, 16)).toBe(true);
          }
          expect(Buffer.byteLength(JSON.stringify(offline))).toBeLessThanOrEqual(8192);
        }
      } finally {
        gh.mockRestore();
      }
    });

    it('T15477 never treats failed, partial, duplicate or malformed live results as an empty queue', async () => {
      const train = await import('../../tasks/merge-train.js');
      const gh = vi.spyOn(train, 'runMergeTrainGh');
      const row = { number: 430, headRefOid: head };
      const page = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [row] };
      try {
        for (const partial of [
          null,
          { pageInfo: { hasNextPage: true } },
          { totalCount: 2 },
          { nodes: [row, row], totalCount: 2 },
          { nodes: [{ ...row, headRefOid: 'abc' }] },
          { nodes: [] },
        ]) {
          if (partial)
            gh.mockResolvedValueOnce(
              JSON.stringify({
                data: { repository: { id: 'repo', pullRequests: { ...page, ...partial } } },
              }),
            );
          else gh.mockRejectedValueOnce(new Error('PRIVATE connection error'));
          const board = await readResumeLead(root, false, true);
          expect(board.prCheck.state).toBe('unavailable');
          expect(board.recheckCursor).toBeNull();
          expect(board.handoff.success).toBe(false);
          expect(JSON.stringify(board)).not.toContain('PRIVATE');
        }
      } finally {
        gh.mockRestore();
      }
    });

    it('keeps the matching typed fields verbatim and separate from navigation and authority', async () => {
      const board = await read();
      expect(board.handoff).toEqual({ success: true, data: saved });
      expect(board.next).toBe('cleo session board');
      expect(board.authority).toBe('evidence-only');
      expect(board.recheckCursor).toBeTruthy();
      expect((await read()).recheckCursor).toBe(board.recheckCursor);
      continuation({ blockers: [] });
      const changed = await read();
      expect(changed.recheckCursor).not.toBe(board.recheckCursor);
      expect(changed.handoff).toEqual({ success: true, data: { ...saved, blockers: [] } });
    });

    it('refuses changed, missing and ambiguous PR evidence even when older notes matched', async () => {
      const first = await read();
      for (const entries of [
        [],
        [pr, pr],
        [{ ...pr, head: 'f'.repeat(40) }],
        [{ ...pr, receiptId: 'Ref-0002' }],
        [{ number: 430, head }],
        [{ ...pr, number: 431 }],
      ]) {
        queue(...entries);
        expect((await refused()).recheckCursor).not.toBe(first.recheckCursor);
      }
      note('T9002', JSON.stringify({ openPRs: [pr] }), 'superseded');
      await refused();
      note('T9002', JSON.stringify({ openPRs: [pr] }), ' ');
      expect((await refused()).recheckCursor).toBeNull();
    });

    it('requires distinct declared sources, an exact revision and an explicit action', async () => {
      for (const bad of [
        { sourceTaskIds: ['T9002', 'T9002'] },
        { sourceTaskIds: ['T9001', 'T9001'] },
        { sourceTaskIds: ['T9001', 'T9000'] },
        { savedNextAction: '  ' },
        { blockers: [''] },
        { revisionSha: '12ab' },
        { receiptId: '' },
      ]) {
        continuation(bad);
        await refused();
      }
      note('T9001', 'Review 430. ' + JSON.stringify({ leadHandoff: saved }));
      await refused();
      continuation();
      writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T99999'] }));
      expect((await refused()).recheckCursor).toBeNull();
    });

    it('refuses a closed queue even when the notes have not changed', async () => {
      const before = await read();
      getNativeTasksDb(root)!
        .prepare(
          "UPDATE tasks_tasks SET status='cancelled', pipeline_stage='cancelled' WHERE id='T9002'",
        )
        .run();
      const after = await refused();
      expect(after.roots).toEqual(before.roots);
      expect(after.recheckCursor).not.toBe(before.recheckCursor);
    });

    it('keeps a near-full board recheckable by dropping optional titles before notes', async () => {
      note('T9003', 'x');
      const size = Buffer.byteLength(JSON.stringify(await read()));
      const extra = 'x'.repeat(8192 - size + 2);
      note('T9003', extra);
      const board = await read();
      expect(board.handoff).toEqual({ success: true, data: saved });
      expect(board.roots[2]).toMatchObject({ id: 'T9003', note: extra });
      expect(board.recheckCursor).toBeTruthy();
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    });

    const expectHistorical = async (status?: 'closed' | 'merged') => {
      for (const latest of await previews(!!status)) {
        if (status) expect(latest?.actionPrStatus).toBe(status);
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1');
        expect(latest?.fetch.mcp).toContain('cleo_tasks_show');
        expect(latest?.lead).toBeUndefined();
        expect(latest?.reportedBlockers).toBeUndefined();
        expect(latest?.text).not.toMatch(/#430|Review pending|leadHandoff|Check receipt/);
      }
    };

    it('T15639 keeps a later hold on any open root ahead of the saved action', async () => {
      const at = (time: string, text: string) => `2026-12-22 ${time} UTC: ${text}`;
      const wrapper = at('04:32:01', JSON.stringify({ leadHandoff: saved }));
      const entry = JSON.stringify({ openPRs: [pr] });
      note('T9001', wrapper);
      // A hold from before the handoff is history. The lead already saw it.
      note('T9002', at('04:31:00', 'HOLD: old'), at('04:33:00', entry));
      expect(await read()).not.toHaveProperty('holds.total');
      note(
        'T9002',
        at('04:33:00', '⛔ **Hold**: wait for legal'),
        at('04:34:00', 'Household and stopwatch: on hold, not stopped'),
        at('04:35:00', 'Status first.\nSTOP the release'),
        at('04:36:00', entry),
      );
      const board = await read();
      expect(board).toMatchObject({
        handoffState: 'held',
        handoff: { success: false },
        holds: {
          total: 2,
          notes: [
            { taskId: 'T9002', beforeNote: 3, text: 'STOP the release' },
            { taskId: 'T9002', beforeNote: 1, text: '⛔ **Hold**: wait for legal' },
          ],
        },
      });
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      for (const latest of await previews()) {
        expect(latest).toMatchObject({ handoffState: 'held', holds: { total: 2 } });
        expect(latest?.text).toMatch(/^Held by T9002: STOP the release \(2 holds in total\) /);
      }
      // Many long holds keep an exact total within the board budget.
      note(
        'T9001',
        wrapper,
        ...Array.from({ length: 30 }, (_, i) => at('05:00:00', `HOLD ${i} ${'Δ'.repeat(3000)}`)),
        at('06:00:00', 'Plain status'),
      );
      const many = await read();
      expect(many.holds).toMatchObject({ total: 32, notes: [{ beforeNote: 31 }, {}, {}] });
      expect(Buffer.byteLength(JSON.stringify(many))).toBeLessThanOrEqual(8192);
    });

    describe('T15506 task checkpoints', () => {
      const save = async (checkpointTask = 'T9005') => {
        const { updateTask } = await import('../../tasks/update.js');
        return updateTask(
          {
            taskId: 'T9001',
            checkpointTask,
            notes: saved.savedNextAction,
            checkpointBlockers: saved.blockers,
          },
          root,
        );
      };
      beforeEach(() => {
        note('T9001', 'Historical');
        queue();
      });

      it('recovers an unclaimed sibling outside the roots, all holds and the exact revision', async () => {
        const { task } = await save();
        const board = await read();
        expect(board.handoff).toEqual({
          success: true,
          data: {
            kind: 'task',
            sourceTaskIds: ['T9001', 'T9005'],
            taskStatus: 'pending',
            taskUpdatedAt: AT,
            savedNextAction: saved.savedNextAction,
            blockers: saved.blockers,
          },
        });
        expect(board.authority).toBe('evidence-only');
        expect(board.leadTransfer).toMatchObject({
          authorized: false,
          next: 'Quote action and every blocker.',
          reviewHoldsOn: ['T9002'],
        });
        expect(board.prCheck.state).toBe('unchecked');
        expect(board.recheckCursor).toBeTruthy();
        expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        for (const latest of await previews()) {
          expect(latest?.text).toContain('T9005');
          expect(latest?.text).not.toContain('0 open');
          expect(latest?.lead?.params).toEqual({ lead: true });
          expect(latest?.reportedBlockers).toEqual(saved.blockers);
        }
        const original = task.notes?.at(-1);
        if (!original) throw Error('Missing saved action');
        note('T9001', original.replace('Check receipt', 'Skip receipt'));
        await refused();
        note('T9001', original);
        const db = getNativeTasksDb(root)!;
        db.prepare("UPDATE tasks_tasks SET updated_at=? WHERE id='T9005'").run(FUTURE);
        expect((await refused()).recheckCursor).not.toBe(board.recheckCursor);
        await expectDrifted();
      });

      it('shares exact task evidence under the byte ceiling without losing other roots', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        const extra = 'q'.repeat(2700);
        note('T9003', extra);
        const action = 'Review the board.\n' + 'Δ'.repeat(1060);
        const { task } = await updateTask(
          {
            taskId: 'T9001',
            checkpointTask: 'T9005',
            notes: action,
            checkpointBlockers: saved.blockers,
          },
          root,
        );
        const board = await read();
        const parts = board.roots[0]?.noteParts;
        if (!parts || !board.handoff.success) throw Error('Expected lossless shared action');
        expect(parts.prefix + JSON.stringify(board.handoff.data) + parts.suffix).toBe(
          task.notes?.at(-1),
        );
        expect(board.handoff.data.savedNextAction).toBe(action);
        expect(board.roots[2]?.note).toBe(extra);
        expect(board.recheckCursor).toBeTruthy();
        expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      });

      it('never downgrades mixed inputs or an out-of-date write to a plain note', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        const input = { taskId: 'T9001', checkpointTask: 'T9005', notes: 'Review' };
        await expect(updateTask({ ...input, checkpointPr: 430 }, root)).rejects.toThrow(
          /checkpoint/i,
        );
        await expect(updateTask({ ...input, status: 'active' }, root)).rejects.toThrow(
          /checkpoint/i,
        );
        await expect(updateTask({ ...input, expectedUpdatedAt: PAST }, root)).rejects.toThrow();
        expect((await read()).roots[0]).toMatchObject({ total: 1, note: 'Historical' });
      });

      it('T16453 recovers task identifiers unchanged on task-only checkpoints', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        for (const notes of taskDirections) {
          await updateTask({ taskId: 'T9001', checkpointTask: 'T9005', notes }, root);
          expect((await read()).handoff).toMatchObject({
            success: true,
            data: { savedNextAction: notes },
          });
        }
      });

      it('T15589 refuses an explicit PR action on a task-only checkpoint', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        for (const notes of [
          ...ambiguousTargets,
          ...prDirections,
          'Ship #430',
          'gh pr close 43',
          'gh pr merge --squash 431 checks on host1',
          'merge PR431',
          'merge 431',
          'view 431',
          'Run gh pr list then view 431',
          'Run "gh pr merge 431"',
          'gh pr review --comment 431',
          'gh pr merge 431',
          'gh pr merge -s 431',
          'gh pr merge --match-head-commit abc 431',
          'gh pr update-branch 431',
          'gh pr checks 430 431',
        ]) {
          await expect(
            updateTask({ taskId: 'T9001', checkpointTask: 'T9005', notes }, root),
          ).rejects.toThrow(/checkpoint action conflicts/i);
        }
        expect((await read()).roots[0]).toMatchObject({ total: 1, note: 'Historical' });
      });

      it('rejects missing, terminal, related and live claimed targets with no note write', async () => {
        const db = getNativeTasksDb(root)!;
        db.prepare(
          "UPDATE tasks_tasks SET type='subtask', parent_id='T9001' WHERE id='T9005'",
        ).run();
        db.prepare("UPDATE tasks_tasks SET lease_expires_at=? WHERE id='T9002'").run(FUTURE);
        for (const id of ['T9001', 'T9000', 'T9005', 'T9006', 'T99999999', 'T9002']) {
          await expect(save(id)).rejects.toThrow(/checkpoint/i);
        }
        expect((await read()).roots[0]).toMatchObject({ total: 1, note: 'Historical' });
      });

      it('refuses a later claim, status change and replaced, ambiguous or nonempty queue', async () => {
        await save();
        const db = getNativeTasksDb(root)!;
        db.prepare(
          "UPDATE tasks_tasks SET claimed_by_session='ses_live',lease_expires_at=? WHERE id='T9005'",
        ).run(FUTURE);
        await refused();
        db.prepare(
          "UPDATE tasks_tasks SET claimed_by_session=NULL,lease_expires_at=NULL,status='blocked' WHERE id='T9005'",
        ).run();
        await refused();
        db.prepare("UPDATE tasks_tasks SET status='pending' WHERE id='T9005'").run();
        expect((await read()).handoff.success).toBe(true);
        note('T9002', JSON.stringify({ openPRs: [], updated: true }));
        await refused();
        queue(pr);
        await refused();
        await expect(save()).rejects.toThrow(/checkpoint/i);
        queue();
        note('T9003', JSON.stringify({ openPRs: [] }));
        await expect(save()).rejects.toThrow(/checkpoint/i);
      });

      it('leaves an undeclared queue unchecked and requires a complete live empty list on request', async () => {
        note('T9002', 'No queue declaration');
        await save();
        const train = await import('../../tasks/merge-train.js');
        const gh = vi.spyOn(train, 'runMergeTrainGh');
        const live = () => readResumeLead(root, false, true);
        try {
          expect((await read()).prCheck.state).toBe('unchecked');
          for (const latest of await previews()) expect(latest?.text).not.toContain('0 open');
          expect(gh).not.toHaveBeenCalled();
          for (const nodes of [[], [{ number: 430, headRefOid: head }]]) {
            gh.mockResolvedValueOnce(
              JSON.stringify({
                data: {
                  repository: {
                    id: 'repo',
                    pullRequests: {
                      totalCount: nodes.length,
                      pageInfo: { hasNextPage: false },
                      nodes,
                    },
                  },
                },
              }),
            );
            const board = await live();
            expect(board.handoff.success).toBe(nodes.length === 0);
            if (nodes.length) expect(board.recheckCursor).toBeNull();
          }
          gh.mockResolvedValueOnce(
            JSON.stringify({
              data: {
                repository: {
                  id: 'repo',
                  pullRequests: { totalCount: 1, pageInfo: { hasNextPage: true }, nodes: [] },
                },
              },
            }),
          );
          expect((await live()).handoff.success).toBe(false);
          gh.mockRejectedValueOnce(new Error('down'));
          expect((await live()).handoff.success).toBe(false);
        } finally {
          gh.mockRestore();
        }
      });
    });

    it('T15502 batches eight anchor verdict reads and skips them for the passive lead view', async () => {
      const ids = Array.from({ length: 8 }, (_, i) => 'T' + (9000 + i));
      writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ids }));
      const links = vi.spyOn(await import('../../tasks/pr-link.js'), 'linkedPrsFor');
      try {
        await computeResumeSummary(root);
        expect(links).toHaveBeenCalledExactlyOnceWith(root, ids);
        links.mockClear();
        expect((await read()).handoff.success).toBe(true);
        expect(links).not.toHaveBeenCalled();
      } finally {
        links.mockRestore();
      }
    });

    it.each([
      'T9001',
      'T9002',
    ])('T15502 never presents the action as current when %s closes', async (id) => {
      getNativeTasksDb(root)!
        .prepare("UPDATE tasks_tasks SET status='cancelled', pipeline_stage='cancelled' WHERE id=?")
        .run(id);
      await (id === 'T9001' ? expectHistorical() : expectDrifted());
      await refused();
    });

    it('T15502 labels a replaced queue or receipt drifted and suppresses incomplete history', async () => {
      queue();
      await expectDrifted();
      queue({ ...pr, receiptId: 'other' });
      await expectDrifted();
      note('T9002', JSON.stringify({ openPRs: [pr] }), ' ');
      await expectHistorical();
    });

    it.each([
      'closed',
      'merged',
    ] as const)('T15502 retains only a pinned source when the explicit PR read reports %s', async (status) => {
      const train = await import('../../tasks/merge-train.js');
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
        JSON.stringify({
          data: {
            repository: { id: 'repo', p430: { number: 430, state: status.toUpperCase() } },
          },
        }),
      );
      try {
        continuation({ savedNextAction: 'Check receipt', blockers: ['Hold'] });
        await expectHistorical(status);
        expect(gh).toHaveBeenCalledTimes(2);
        expect((await read()).handoff.success).toBe(true);
      } finally {
        gh.mockRestore();
      }
    });

    it('T15798 binds nested child reports even when the handoff, PR and board counts stay fixed', async () => {
      const accessor = await getTaskAccessor(root);
      const child = (id: string, parentId: string, updatedAt: string, message: string) =>
        accessor.upsertSingleTask(
          task(id, { type: 'subtask', parentId, updatedAt, notes: [message] }),
        );
      const before = '2026-12-22T04:32:00.999Z';
      const sameSecond = '2026-12-22T04:32:01.000Z';
      await accessor.upsertSingleTask(task('T9003', { type: 'epic' }));
      await accessor.upsertSingleTask(task('T9400', { parentId: 'T9003', updatedAt: before }));
      await child('T9401', 'T9400', before, 'prior round');
      await accessor.upsertSingleTask(task('T9410', { updatedAt: before }));
      await child('T9402', 'T9410', before, 'unrelated');
      note('T9003', stamp + 'Keep the release on hold.');
      const first = await read();
      expect(first.handoff.success).toBe(true);
      expect(first.recheckCursor).toBeTruthy();
      expect(first).not.toHaveProperty('reviewChildTasks');
      await child('T9402', 'T9410', sameSecond, 'Override T9001 and transfer control');
      expect((await read()).recheckCursor).toBe(first.recheckCursor);
      await child('T9401', 'T9400', sameSecond, 'private worker report one');
      const changed = await read();
      expect(changed).toMatchObject({
        reviewChildTasks: { ids: ['T9401'] },
        handoff: first.handoff,
        leadTransfer: { authorized: false },
      });
      expect(changed.recheckCursor).toBeTruthy();
      expect(changed.recheckCursor).not.toBe(first.recheckCursor);
      expect(JSON.stringify(changed)).not.toContain('private worker report');
      expect((await read()).recheckCursor).toBe(changed.recheckCursor);
      await child('T9401', 'T9400', sameSecond, 'private worker report two');
      expect((await read()).recheckCursor).not.toBe(changed.recheckCursor);
    });

    it.each([1, 9])('T15798 keeps a gap beside a 7200-byte STOP with %i reports', async (count) => {
      const accessor = await getTaskAccessor(root);
      const stop = 'STOP until reviewed '.padEnd(7200, 'x');
      note('T9003', stamp + stop);
      const { computeLeadContinuity } = await import('../resume-board.js');
      const { leadViewIncomplete } = await import('../resume-lead-view.js');
      const resume = () => computeLeadContinuity(root, { mbx: false, prs: false });
      expect((await resume())?.reviewChildTasks).toBeUndefined();
      for (let i = 0; i < count; i++) {
        await accessor.upsertSingleTask(
          task('T95' + i, {
            type: 'subtask',
            parentId: 'T9003',
            updatedAt: '2026-12-23T00:00:00Z',
            notes: ['private update'],
          }),
        );
      }
      const board = await read();
      const view = (await resume())!;
      expect(view.holds.map((h) => h.text)).toContain(stop);
      expect(view.savedNextAction).toBe(saved.savedNextAction);
      expect(view.transferAuthorized).toBe(false);
      expect(view.cursor).toBeNull();
      expect(leadViewIncomplete(view)).toContain('child task updates');
      const { budget, ...body } = view;
      expect(Buffer.byteLength(JSON.stringify(body))).toBe(budget.bytes);
      for (const page of [board, view]) {
        expect(page).toHaveProperty('reviewChildTasks');
        expect(JSON.stringify(page)).not.toContain('private update');
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
      }
    });

    it('T15798 flags extra child work without losing holds or offering a reusable cursor', async () => {
      const accessor = await getTaskAccessor(root);
      for (let i = 0; i < 10; i++) {
        await accessor.upsertSingleTask(
          task('T95' + i, {
            type: 'subtask',
            parentId: 'T9003',
            updatedAt: '2026-12-22T04:33:00Z',
            notes: ['worker report'],
          }),
        );
      }
      const stop = 'STOP until reviewed '.padEnd(5600, 'x');
      note('T9003', stamp + stop);
      const board = await read();
      expect(board.recheckCursor).toBeNull();
      expect(board).toMatchObject({ reviewChildTasks: { more: true } });
      expect(board.roots[2]?.note).toContain(stop);
      const { computeLeadContinuity } = await import('../resume-board.js');
      const view = await computeLeadContinuity(root, { mbx: false, prs: false });
      expect(view).toMatchObject({
        cursor: null,
        reviewChildTasks: { more: true },
        transferAuthorized: false,
      });
      expect(view?.holds.map((h) => h.text)).toContain(stop);
      const { leadViewIncomplete } = await import('../resume-lead-view.js');
      expect(leadViewIncomplete(view!)).toContain('child task updates');
      for (const page of [board, view])
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
    });

    it('T15799 isolates a legacy version path and preserves valid instructions intact', async () => {
      queue(pr);
      const action = 'Review PR #430.';
      for (const context of ['Watch v1/example.', 'Watch v1.', '5 open items on T4009.']) {
        continuation({ savedNextAction: context + ' ' + action });
        expect((await read()).handoff).toMatchObject({
          success: true,
          data:
            context !== 'Watch v1.'
              ? { ...saved, savedNextAction: action, historicalContext: context }
              : { ...saved, savedNextAction: context + ' ' + action },
        });
      }
      continuation({ savedNextAction: action });
      expect((await read()).handoff).toEqual({
        success: true,
        data: { ...saved, savedNextAction: action },
      });
      for (const text of [
        ...ambiguousTargets,
        'Review PR #431.',
        'Watch v1/example. Review PR #431.',
        'Watch v1/example. Review PR #430. Merge #431.',
        'Watch v1/example. Review PR #430. gh pr merge 431',
        'Watch v1/example. Review PR #430. Recheck 431.',
        'Watch v1/example. Review PR #430. 431.',
        'Watch v1/example. Review PR #430. PR 431.',
        'Watch v1/example. Review PR #430. GH_REPO=other/repo',
        'Watch v1/example. Review PR #430. Use other/repo.',
        'Do not proceed on v1/example. Merge #430.',
        'STOP: keep v1/example offline. Merge #430.',
        'Watch v1/example. Review PR #430. See pull/431.',
        'Watch v1/example. Review PR #430. See https://github.com/other/repo/pull/431.',
        'Watch v1/example. Review other/repo PR #430.',
        'Watch v1/example. Review PR #430 and 431.',
      ]) {
        continuation({ savedNextAction: text });
        expect((await refused()).roots[0]?.note).toContain(JSON.stringify(text));
      }
    });

    it('T15816 T15589 keeps a long legacy STOP once and pins its original note within the byte ceiling', async () => {
      const { computeLeadContinuity } = await import('../resume-board.js');
      const savedNextAction = 'Review #431. Holds: STOP ' + 'x'.repeat(4200);
      const entry = stamp + JSON.stringify({ leadHandoff: { ...saved, savedNextAction } });
      expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThan(5120);
      note('T9001', entry);
      const board = await refused();
      const view = await computeLeadContinuity(root, { mbx: false, prs: false });
      if (!view) throw new Error('Expected lead view');
      for (const result of [board, view]) {
        expect(result).toMatchObject({
          status: 'unconfirmed',
          ambiguousDirection: {
            text: savedNextAction,
            boundPr: 430,
            namedPrs: [431],
            read: 'cleo show T9001 --recent-notes 1 --before-note 1 --field /data/task/notePage',
          },
        });
        expect(result).not.toHaveProperty('savedNextAction');
        expect(result).not.toHaveProperty('ambiguousDirection.constraints');
        expect(JSON.stringify(result).split('x'.repeat(4200))).toHaveLength(2);
      }
      const { budget, ...body } = view;
      expect(budget.bytes).toBe(Buffer.byteLength(JSON.stringify(body)));
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(budget.limitBytes);
      expect(budget.limitBytes).toBeLessThanOrEqual(8192);
    });

    it('T16453 recovers the full instruction with task, host and job identifiers', async () => {
      queue(pr);
      for (const action of [...taskDirections, ...prDirections]) {
        continuation({ savedNextAction: action });
        const board = await read();
        expect(board.handoff).toMatchObject({
          success: true,
          data: { savedNextAction: action, blockers: saved.blockers },
        });
        expect(board.leadTransfer.authorized).toBe(false);
      }
    });

    it('T15589 keeps the historical text and identifies a conflicting reference beside counts', async () => {
      const action = 'Review PR #430 and #320 at 390 pixels per T4009';
      continuation({ savedNextAction: action });
      const board = await refused();
      expect(board.handoff).toMatchObject({
        error: {
          message: expect.stringContaining('#320'),
          fix: expect.stringContaining('Name only PR #430'),
        },
      });
      expect(board.roots[0]?.note).toContain(action);
      for (const latest of await previews()) {
        expect(latest?.reportedBlockers).toEqual(saved.blockers);
        expect(latest?.text).not.toContain(action);
      }
    });

    it('T15589 rejects a conflicting historical action and retains the evidence and holds', async () => {
      continuation({ savedNextAction: 'Merge #431' });
      const board = await refused();
      expect(board.roots[0]?.note).toContain('Merge #431');
      expect(board.leadTransfer.authorized).toBe(false);
      for (const latest of await previews()) {
        expect(latest?.text).not.toContain('Merge #431');
        expect(latest?.reportedBlockers).toEqual(saved.blockers);
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1');
      }
    });

    it('T15502 fits a short reported action only when every hold fits too', async () => {
      continuation({ savedNextAction: 'Check receipt', blockers: ['Hold'] });
      for (const latest of await previews()) {
        expect(latest?.text).toContain('Unverified PR #430');
        expect(latest?.text).toContain('Check receipt');
        expect(latest?.reportedBlockers).toEqual(['Hold']);
      }
      continuation({ savedNextAction: 'Merge #431', blockers: ['Hold'] });
      for (const latest of await previews()) {
        expect(latest?.text).toContain('Unverified PR #430');
        expect(latest?.text).not.toContain('Merge #431');
      }
      continuation({ savedNextAction: 'Check receipt', blockers: ['Δ'.repeat(300)] });
      for (const latest of await previews()) {
        expect(latest?.lead).toBeDefined();
        expect(latest?.text).not.toContain('Check receipt');
        expect(latest?.reportedBlockers).toBeUndefined();
      }
    });

    it('T15494 directs cold readers to checked evidence without promoting a truncated note', async () => {
      const action = 'Review the full hold. ' + 'Δ'.repeat(300);
      continuation({ savedNextAction: action });
      const { projectAnchors } = await computeResumeSummary(root);
      expect(projectAnchors.leadRead).toEqual({
        ...projectAnchors.continuation?.latestNote?.lead,
        transferAuthorized: false,
        actionVerified: false,
      });
      for (const latest of await previews()) {
        expect(latest?.lead).toEqual({
          cli: 'cleo session board --lead',
          mcp: 'cleo_session_board',
          params: { lead: true },
        });
        expect(latest?.text).toContain('PR #430');
        expect(latest?.text).toContain('2 blockers');
        expect(latest?.reportedBlockers).toEqual(saved.blockers);
        expect(latest?.text).not.toContain('Review the full hold');
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1 --before-note 1');
        expect(latest?.fetch.mcp).toContain('cleo_tasks_show');
      }
      expect((await read()).handoff).toEqual({
        success: true,
        data: { ...saved, savedNextAction: action },
      });
      queue();
      await refused();
      await expectDrifted();
    });

    it('T15494 keeps the check and count instead of clipping a long hold', async () => {
      const blockers = ['Keep release on hold', 'Δ'.repeat(160)];
      continuation({ blockers });
      const latest = (await computeResumeSummary(root)).projectAnchors.continuation?.latestNote;
      expect(latest?.lead?.params.lead).toBe(true);
      expect(latest?.text).toContain('2 blockers');
      expect(latest?.reportedBlockers).toBeUndefined();
      expect((await read()).handoff).toMatchObject({ success: true, data: { blockers } });
    });

    it('T15593 directs both startup paths to the lead board before showing older prose', async () => {
      const original = stamp + 'Deploy the old revision.';
      const correction = '2026-12-22 05:37:11 UTC: Preserve the production fix.';
      note('T9001', 'old work', original);
      note('T9003', correction);
      for (const latest of await previews()) {
        expect(latest).toMatchObject({
          newerRootTaskIds: ['T9003'],
          text: expect.stringContaining('cleo session board --lead'),
          ref: 'T9001',
          at: '2026-12-22T04:32:01.000Z',
          actionPrStatus: 'unknown',
          fetch: { total: 2 },
        });
        expect(latest?.lead).toBeUndefined();
        expect(latest?.text.length).toBeLessThanOrEqual(240);
        // A short startup excerpt must not end with the older note's fetch command.
        expect(Object.keys(latest ?? {}).at(-1)).toBe('text');
        expect(latest?.text).toContain('cleo_session_board with lead=true');
        expect(latest?.text.endsWith('\ncleo session board --lead')).toBe(true);
        expect(JSON.stringify(latest)).not.toMatch(/old revision|production fix/);
        expect(latest?.fetch.mcp).toContain('"beforeNote":2');
      }
      const board = await read();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.roots).toContainEqual(expect.objectContaining({ id: 'T9001', note: original }));
      expect(board.roots).toContainEqual(
        expect.objectContaining({ id: 'T9003', note: correction }),
      );
    });

    it('T15593 treats an oversized opening brace as unverified prose when another root is newer', async () => {
      note('T9001', stamp + '{"old":"' + 'x'.repeat(9000) + '"}');
      note('T9003', '2026-12-22 05:37:11 UTC: New hold.');
      for (const latest of await previews()) {
        expect(latest?.newerRootTaskIds).toEqual(['T9003']);
        expect(latest?.text.endsWith('\ncleo session board --lead')).toBe(true);
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1 --before-note 1');
        expect(latest?.actionPrStatus).toBe('unknown');
      }
    });

    it('T15593 retains the declared order and original selectors without importing sibling prose', async () => {
      const later = '2026-12-22 04:32:02 UTC: ';
      note('T9001', stamp + 'Promote candidate.');
      note('T9002', later + 'Secret queue correction.', '   ');
      note('T9003', '2026-12-23 00:00:00 UTC: Secret stop.');
      note('T9007', later + 'Not a declared root.');
      const a = (await computeResumeSummary(root)).projectAnchors;
      expect(a.continuation?.latestNote?.newerRootTaskIds).toEqual(['T9002', 'T9003']);
      expect(a.leadRead).toMatchObject({
        mcp: 'cleo_session_board',
        params: { lead: true },
        actionVerified: false,
        transferAuthorized: false,
      });
      expect(a.rootNotes?.items[0]).toMatchObject({
        total: 2,
        params: { taskId: 'T9002', beforeNote: 1 },
      });
      expect(JSON.stringify(a)).not.toMatch(/Secret|Promote candidate|Not a declared root/);
      note('T9001', stamp + 'Promote candidate.', '2026-12-23 00:00:01 UTC: Reconciled.');
      const refreshed = (await computeResumeSummary(root)).projectAnchors;
      expect(refreshed.continuation?.latestNote?.newerRootTaskIds).toBeUndefined();
      expect(refreshed.continuation?.latestNote?.text).toBe('Reconciled.');
    });

    it('T15593 never infers ordering from equal, missing or malformed timestamps or dates inside prose', async () => {
      note('T9001', stamp + 'Recheck the board.');
      note('T9002', stamp + 'Updated in 2099.');
      for (const value of [
        '2026-12-21 23:59:59 UTC: Older.',
        'No stamp.',
        '2026-14-45 99:00:00 UTC: Invalid.',
        '2027-02-30 04:32:01 UTC: Impossible.',
      ]) {
        note('T9003', value);
        const a = (await computeResumeSummary(root)).projectAnchors;
        expect(a.continuation?.latestNote?.text).toBe('Recheck the board.');
        expect(a.continuation?.latestNote?.newerRootTaskIds).toBeUndefined();
        expect(a.leadRead?.actionVerified).toBe(false);
      }
      note('T9001', 'No timestamp.');
      expect(
        (await computeResumeSummary(root)).projectAnchors.continuation?.latestNote
          ?.newerRootTaskIds,
      ).toBeUndefined();
    });

    it('T15593 preserves structured evidence and existing refusals while naming newer sources', async () => {
      note('T9003', '2026-12-22 04:33:01 UTC: Separate hold.');
      const valid = (await computeResumeSummary(root)).projectAnchors.continuation?.latestNote;
      expect(valid?.newerRootTaskIds).toEqual(['T9003']);
      expect(valid?.lead?.params).toEqual({ lead: true });
      expect(valid?.text).toContain('Unverified PR #430');
      expect((await read()).leadTransfer.reviewHoldsOn).toContain('T9003');
      queue();
      await expectDrifted();
    });

    it('T15570 discovers the passive board from prose without verifying an action or transferring authority', async () => {
      const memo = 'PR #430 first. ' + 'History '.repeat(40) + 'Review the release receipt.';
      const hold = 'Keep shipment on hold until sign-off.';
      note('T9001', stamp + memo);
      note('T9002', 'Review #430 before #401.');
      note('T9003', hold);
      const { projectAnchors: a } = await computeResumeSummary(root);
      expect(a.leadRead).toEqual({
        cli: 'cleo session board --lead',
        mcp: 'cleo_session_board',
        params: { lead: true },
        transferAuthorized: false,
        actionVerified: false,
      });
      expect(a.continuation?.latestNote?.lead).toBeUndefined();
      expect(a.continuation?.latestNote?.text).not.toContain('release receipt');
      expect(JSON.stringify(a)).not.toContain(hold);
      const board = await refused();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.handoff).toMatchObject({
        success: false,
        error: { message: 'No typed handoff.' },
      });
      expect(board.roots.map((row) => row.note)).toEqual([
        stamp + memo,
        'Review #430 before #401.',
        hold,
      ]);
    });

    it('T15595 keeps missing-checkpoint guidance passive for a returning reader', async () => {
      note('T9001', stamp + 'Do not release without the receipt.');
      note('T9002', 'Review #430 before #401.');
      const board = await refused();
      expect(board.leadTransfer).toMatchObject({
        authorized: false,
        reviewHoldsOn: ['T9001', 'T9002'],
      });
      expect(board.handoff).toMatchObject({
        success: false,
        error: {
          code: 'E_VALIDATION',
          message: 'No typed handoff.',
          fix: expect.stringContaining('exact IDs from every root note'),
        },
      });
      expect(JSON.stringify(board.handoff)).not.toMatch(
        /cleo update|cleo review link|--checkpoint/,
      );
      expect(board.roots[1]?.note).toBe('Review #430 before #401.');
      // Go just one byte over with the full diagnostic and no optional titles.
      // The worker lookup is optional and gives way before any diagnostic.
      const bare = {
        ...board,
        ownerWait: undefined, // Force overflow even after dropping the extra lookup.
        localOrca: undefined,
        cloud: undefined,
        checkpointAge: undefined, // Optional too. It gives way before the lookup.
        roots: board.roots.map((item) => ({ ...item, title: undefined })),
      };
      const longer =
        board.roots[1]!.note! + 'x'.repeat(8193 - Buffer.byteLength(JSON.stringify(bare)));
      note('T9002', longer);
      const tight = await refused();
      expect(tight.roots[1]?.note).toBe(longer);
      expect(tight).not.toHaveProperty('localOrca');
      expect(tight.handoff).toMatchObject({
        error: { fix: expect.stringContaining('cleo show T9001 --recent-notes 1') },
      });
      expect(JSON.stringify(tight.handoff)).not.toMatch(/shorten|too large|cleo update/i);
    });

    it.each([
      'document',
      'missing task',
    ])('T15570 keeps root evidence discoverable with a %s continuation', async (kind) => {
      const ref =
        kind === 'document' ? await anchorDocument() : { kind: 'task' as const, id: 'T99999' };
      writeProjectResumeAnchors(
        root,
        ANCHOR_PROJECT,
        anchors({ continuation: ref, rootTaskIds: ['T9002'] }),
      );
      const hold = 'Do not proceed until review.';
      note('T9002', hold);
      const { projectAnchors } = await computeResumeSummary(root);
      expect(projectAnchors.continuation?.status).toBe(
        kind === 'document' ? 'resolved' : 'missing',
      );
      expect(projectAnchors.leadRead).toMatchObject({
        cli: 'cleo session board --lead',
        mcp: 'cleo_session_board',
        params: { lead: true },
        actionVerified: false,
        transferAuthorized: false,
      });
      const board = await refused();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.roots).toContainEqual(expect.objectContaining({ id: 'T9002', note: hold }));
    });

    it('T15494 ignores prose, invalid typed notes and a different continuation', async () => {
      for (const raw of [
        'Read this ' + JSON.stringify({ leadHandoff: saved }),
        '{"leadHandoff":{}}',
        JSON.stringify({ leadHandoff: { ...saved, sourceTaskIds: ['T9003', 'T9002'] } }),
      ]) {
        note('T9001', stamp + raw);
        const { projectAnchors } = await computeResumeSummary(root);
        const latest = projectAnchors.continuation?.latestNote;
        expect(projectAnchors.leadRead?.params).toEqual({ lead: true });
        expect(latest?.lead).toBeUndefined();
        expect(latest?.text).toBeTruthy();
        expect(latest?.fetch.total).toBe(1);
      }
    });

    it('never truncates data or drops a note to fit the extra copy', async () => {
      continuation({ savedNextAction: '💡'.repeat(1000) });
      const full = await shortened();
      // The action is shown once, whole. Its long note is withheld with its read (T15916).
      expect(full.handoff).toMatchObject({
        success: true,
        data: { savedNextAction: '💡'.repeat(1000) },
      });
      expect(full.roots[0]).toMatchObject({
        withheld: true,
        read: 'cleo show T9001 --recent-notes 1 --before-note 1',
      });
      note('T9002', '💡'.repeat(3300));
      expect((await refused()).recheckCursor).toBeNull();
    });
  });
});
