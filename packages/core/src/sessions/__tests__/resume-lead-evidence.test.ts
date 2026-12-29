/** Typed lead evidence, holds and jobs of the resumed lead (T14919; apart from resume-board.test.ts since T16376). */
import { execFileSync } from 'node:child_process';
import { isAbsolute, join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeProjectResumeAnchors } from '../../project-info.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { resolveDualScopeDbPath } from '../../store/dual-scope-db.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { prioritizeHandoffs, readSessionHoldPage } from '../handoff.js';
import { computeResumeSummary, readResumeLead } from '../resume-board.js';
import {
  ANCHOR_PROJECT,
  anchors,
  PAST,
  root,
  session,
  useResumeProject,
} from './helpers/resume-board.js';
import {
  continuation,
  head,
  liveMailbox,
  note,
  pr,
  queue,
  read,
  refused,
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

    it('T15666 shows that an unlinked project has no confirmed off-machine recovery', async () => {
      expect(await read()).toMatchObject({
        cloud: expect.stringMatching(/not linked.*off-machine/i),
      });
    });

    it('T15666 binds the transfer receipt, never its age or an unrenderable hint', async () => {
      const local = await import('../../cloud/project-sync-receipt.js');
      const spy = vi.spyOn(local, 'projectSyncHint');
      try {
        const key = 'disabled:2026-12-25T01:00:00.000Z';
        spy.mockResolvedValue({ text: 'Sync disabled. Last transfer 1m ago.', key });
        const first = await read();
        expect(first.recheckCursor).toBeTruthy();
        spy.mockResolvedValue({ text: 'Sync disabled. Last transfer 2m ago.', key });
        expect((await read()).recheckCursor).toBe(first.recheckCursor);
        spy.mockResolvedValue({
          text: 'Sync disabled. Last transfer 1m ago.',
          key: key + 'changed',
        });
        expect((await read()).recheckCursor).not.toBe(first.recheckCursor);
        spy.mockResolvedValue({ text: 'x'.repeat(9000), key });
        const hidden = await read();
        expect(hidden).not.toHaveProperty('cloud');
        spy.mockResolvedValue({ text: 'y'.repeat(9000), key: key + 'changed' });
        expect((await read()).recheckCursor).toBe(hidden.recheckCursor);
      } finally {
        spy.mockRestore();
      }
    });

    it.each([
      [3976, 4096], // 9m fits exactly, 10m would otherwise evict the line.
      [4070, 4096],
      [8200, 8288],
    ])('T15666 keeps the original budget and cursor on a %i-byte view', async (target, limitBytes) => {
      const local = await import('../../cloud/project-sync-receipt.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const fitting = await import('../resume-lead-view.js');
      const stamp = 'Sync disabled:2026-12-25T01:00:00.000Z';
      const hint = vi.spyOn(local, 'projectSyncHint').mockResolvedValue({
        text: 'Sync disabled. Last transfer 9m ago. Check cleo cloud status.',
        key: stamp,
        ageReserve: 11,
      });
      const fit = vi.spyOn(fitting, 'fitLeadView');
      try {
        const baseline = (await computeLeadContinuity(root, { mbx: false, prs: false }))!;
        const { budget: _, cloud: _cloud, ...base } = baseline;
        expect(base.cursor).toBeTruthy();
        const body = { ...base, statusReason: '' };
        body.statusReason = 'x'.repeat(target - Buffer.byteLength(JSON.stringify(body)));
        const tight = { ...body, budget: { bytes: target, limitBytes } };
        fit.mockReturnValue(tight);
        const result = await computeLeadContinuity(root, { mbx: false, prs: false });
        expect(result?.cursor).toBe(tight.cursor);
        const board = await read();
        expect(board.cloud).toContain('Sync disabled');
        expect(board.recheckCursor).toBe(result?.cursor);
        expect(result?.budget).toEqual(tight.budget);
        expect(result).not.toHaveProperty('cloud');
        if (target === 3976) {
          hint.mockResolvedValue({
            text: 'Sync disabled. Last transfer 10m ago. Check cleo cloud status.',
            key: stamp,
            ageReserve: 10,
          });
          expect(await computeLeadContinuity(root, { mbx: false, prs: false })).toEqual(result);
        }
      } finally {
        fit.mockRestore();
        hint.mockRestore();
      }
    });

    it('T15666 surfaces project sync locally without dropping holds or exceeding either budget', async () => {
      const local = await import('../../cloud/project-sync-receipt.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const line = 'Sync disabled. Last transfer unknown. Check cleo cloud status.';
      const spy = vi.spyOn(local, 'projectSyncHint').mockResolvedValue({ text: line });
      try {
        const first = await read();
        expect(first).toMatchObject({ cloud: line });
        const view = await computeLeadContinuity(root, { mbx: false, prs: false });
        expect(view?.cloud).toBe(line);
        expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(
          view!.budget.limitBytes,
        );
        spy.mockRejectedValueOnce(new Error('unreadable local settings'));
        expect(await read()).toMatchObject({
          cloud: 'Project sync unknown. Check cleo cloud status.',
        });
        spy.mockResolvedValue({ text: 'Replica mismatch.' });
        expect((await read()).recheckCursor).not.toBe(first.recheckCursor);
        note('T9003', 'STOP keep current lead');
        spy.mockResolvedValue({ text: line.repeat(200) });
        const full = await read();
        expect(JSON.stringify(full)).toContain('STOP keep current lead');
        expect(full).not.toHaveProperty('cloud');
        expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(8192);
      } finally {
        spy.mockRestore();
      }
    });

    it('T15706 gives an explicit read without a checkpoint or space for a wait', async () => {
      const unknown = { state: 'unknown', read: 'cleo session board --lead --crash-checkpoint' };
      const before = await read();
      expect(before).toMatchObject({ ownerWait: unknown });
      execFileSync('git', ['init', '-q', root]);
      const checkpoint = await import('../lead-checkpoint.js');
      const owner = await import('../owner-wait.js');
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      const { TERMINAL_KEY_SOURCES } = await import('../terminal-identity.js');
      for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
      const mbx = await import('../../orchestrate/agentmbx.js');
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => liveMailbox(1, true, 'fixture-lead'));
      expect(await checkpoint.refreshLeadCrashCheckpoint(root, 'ses_live')).toBe('refreshed');
      const timing = {
        state: 'pending',
        provider: 'claude-code',
        sessionId: 'ses_live',
        since: PAST,
        count: 1,
      } as const;
      const spy = vi.spyOn(owner, 'readCurrentOwnerWait').mockResolvedValue(timing);
      try {
        // Fill the board with one uncut source, leaving only the expansion budget.
        note('T9003', 'STOP once');
        const filled = await read();
        const { checkpointAge: _, ...rest } = {
          ...filled,
          checkpointAge: 'checkpointAge' in filled ? filled.checkpointAge : undefined,
        };
        const room = 8192 - Buffer.byteLength(JSON.stringify({ ...rest, ownerWait: unknown }));
        note('T9003', 'STOP once' + 'x'.repeat(room));
        const compact = await read();
        expect(compact).toMatchObject({ ownerWait: timing });
        expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(8192);
        spy.mockResolvedValue({ ...timing, sessionId: 'x'.repeat(9000) });
        const fallback = await read();
        expect(fallback).toMatchObject({ ownerWait: unknown, recheckCursor: null });
        expect(Buffer.byteLength(JSON.stringify(fallback))).toBeLessThanOrEqual(8192);
        expect(JSON.stringify(fallback)).toContain('STOP once');
      } finally {
        spy.mockRestore();
      }
    });

    it('T15872 binds pending questions to the lead cursor even without a live seat', async () => {
      const { askOwnerUnparked, answerOwner } = await import('../../tasks/owner-ask.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const env = { CLEO_SESSION_ID: 'ses_live', CLAUDE_CODE_SESSION_ID: 'lead' };
      const request = {
        question: 'Ship now?',
        options: [
          { label: 'Wait', description: 'Keep the hold.' },
          { label: 'Ship', description: 'Restart workers now.' },
        ],
        recommended: 'Wait',
      };
      const before = await read();
      const { decisionId } = await askOwnerUnparked(root, 'ask-tool', request, env);
      const pendingQuestions = { count: 1, read: `cleo ask show ${decisionId}` };
      const waiting = await read();
      expect(waiting).toMatchObject({ pendingQuestions });
      expect(waiting.recheckCursor).toBeTruthy();
      expect(waiting.recheckCursor).not.toBe(before.recheckCursor);
      const view = await computeLeadContinuity(root, { mbx: false, prs: false });
      expect(view).toMatchObject({ pendingQuestions, transferAuthorized: false });
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(8192);
      await answerOwner(root, { decisionId, via: 'ask-tool', option: 'Wait' }, env);
      expect((await read()).recheckCursor).not.toBe(waiting.recheckCursor);
      expect(await computeLeadContinuity(root, { mbx: false, prs: false })).not.toHaveProperty(
        'pendingQuestions',
      );
    });

    it.each([
      'live',
      'stale',
    ] as const)('T16089 names what was answered or replaced since the save (%s lead)', async (state) => {
      const { askOwnerUnparked, answerOwner } = await import('../../tasks/owner-ask.js');
      const { storeDecision } = await import('../../memory/decisions.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const mbx = await import('../../orchestrate/agentmbx.js');
      const reply = liveMailbox(12);
      const seat = JSON.parse(reply.stdout);
      if (state === 'stale') {
        Object.assign(seat, { state, evidence: 'lease-lost' });
        seat.liveness.state = 'dead';
      }
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
        ...reply,
        stdout: JSON.stringify(seat),
      }));
      const decide = (decision: string, supersedes?: string) =>
        storeDecision(root, {
          type: 'technical',
          decision,
          rationale: 'Fixture',
          confidence: 'high',
          confirmationState: 'accepted',
          supersedes,
          _skipGate: true,
        });
      const env = { CLEO_SESSION_ID: 'ses_live', CLAUDE_CODE_SESSION_ID: 'lead' };
      const old = await decide('Publish from any branch');
      const { decisionId } = await askOwnerUnparked(
        root,
        'ask-tool',
        {
          question: 'Which colour has the label?',
          options: [
            { label: 'Blue', description: 'Blue label' },
            { label: 'Green', description: 'Green label' },
          ],
          recommended: 'Blue',
        },
        env,
      );
      const savedNextAction = `Publish as ${old.id} says. Ask the owner which colour the label has.`;
      continuation({ savedNextAction });
      const before = await readResumeLead(root);
      expect(before).toMatchObject({ incumbent: { state } });
      // A crashed lead's seat refuses the board on its own.
      if (state === 'live')
        expect(before).toMatchObject({ handoff: { success: true, data: { savedNextAction } } });
      else {
        expect(before).toMatchObject({
          handoff: {
            success: false,
            error: { message: expect.stringContaining('the AgentMBX lead seat is stale') },
          },
          leadTransfer: { authorized: false },
          recheckCursor: null,
        });
        expect(JSON.stringify(before.roots)).toContain(savedNextAction);
      }
      expect(before).not.toHaveProperty('changedSinceSave');

      const successor = await decide('Publish only from the release branch', old.id);
      await answerOwner(root, { decisionId, via: 'ask-tool', option: 'Green' }, env);
      const replaced = {
        id: old.id,
        cited: true,
        supersededBy: successor.id,
        decision: 'Publish only from the release branch',
        read: `cleo memory decision-get ${successor.id}`,
      };
      const changedSinceSave = {
        count: 2,
        items: [replaced, { id: decisionId, answer: 'Green', read: `cleo ask show ${decisionId}` }],
      };
      const both = async () => [
        await readResumeLead(root),
        await computeLeadContinuity(root, { prs: false }),
      ];
      for (const result of await both()) {
        expect(result).toMatchObject({ incumbent: { state }, changedSinceSave });
        expect(result).not.toHaveProperty('ambiguousDirection');
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
      }
      if (state === 'live')
        expect((await readResumeLead(root)).recheckCursor).not.toBe(before.recheckCursor);

      for (const name of ['Alpha', 'Beta'])
        await decide(`${name} rule in force`, (await decide(`${name} rule at first`)).id);
      for (const result of await both()) {
        expect(result?.changedSinceSave?.count).toBe(4);
        expect(result?.changedSinceSave?.items).toHaveLength(3);
        expect(result?.changedSinceSave?.more).toBe('cleo memory decision-find --limit 20');
        expect(result?.changedSinceSave?.items[0]).toEqual(replaced);
      }

      // A long hold takes the rows' place, never the count's.
      const stop = 'STOP '.padEnd(5500, 'x');
      note('T9003', stop);
      for (const result of await both()) {
        expect(JSON.stringify(result)).toContain(stop);
        expect(result?.changedSinceSave?.count).toBe(4);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
      }
    });

    it('T15760 keeps governed counts discoverable, attempt-bound, and below holds in priority', async () => {
      const local = await import('../resume-governed.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const summary = { active: 2, waiting: 1, unknown: 0, unregistered: 0, historical: 0 };
      const observed = { summary, runs: [], digest: 'first', reusable: true };
      const spy = vi.spyOn(local, 'readGovernedRuns').mockResolvedValue(observed);
      try {
        note('T9003', 'Review before acting');
        const first = await read();
        expect(first).toMatchObject({
          governed: summary,
          localOrca: {
            cli: 'cleo session board --workers',
            mcp: 'cleo_session_board',
            params: { workers: true },
          },
        });
        expect(first.recheckCursor).toBeTruthy();
        expect((await read()).recheckCursor).toBe(first.recheckCursor);
        const view = await computeLeadContinuity(root, { mbx: false, prs: false });
        expect(view?.workers).toMatchObject({
          governed: summary,
          read: 'cleo session board --workers',
        });
        expect(view?.cursor).toBe(first.recheckCursor);
        spy.mockResolvedValue({ ...observed, digest: 'second' });
        expect((await read()).recheckCursor).not.toBe(first.recheckCursor);
        spy.mockResolvedValue({ ...observed, reusable: false });
        expect((await read()).recheckCursor).toBeNull();
        const stop = 'STOP '.padEnd(5500, 'x');
        note('T9003', stop);
        const full = await read();
        expect(full.roots[2]?.note).toBe(stop);
        expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(8192);
      } finally {
        spy.mockRestore();
      }
    });

    it('T15699 follows a new native seat across providers, before a checkpoint and with the previous writer still active', async () => {
      execFileSync('git', ['init', '-q', root]);
      const { refreshLeadCrashCheckpoint, readLeadCrashCheckpoint } = await import(
        '../lead-checkpoint.js'
      );
      const { recordOwnerWait } = await import('../owner-wait.js');
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      const { TERMINAL_KEY_SOURCES } = await import('../terminal-identity.js');
      for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      let holder = 'claude-A';
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', holder);
      const mbx = await import('../../orchestrate/agentmbx.js');
      const spy = vi
        .spyOn(mbx, 'runnerOf')
        .mockReturnValue(async () => liveMailbox(1, true, holder));
      const ask = { provider: 'claude-code', phase: 'pending', callId: 'call-a' } as const;
      const first = { CLEO_SESSION_ID: 'ses_live' };
      expect(await recordOwnerWait(root, first, ask)).toBe(true);
      expect(await readResumeLead(root, true)).toMatchObject({
        ownerWait: { state: 'pending', sessionId: 'ses_live' },
      });
      await recordOwnerWait(root, first, { ...ask, phase: 'returned' });
      expect(await refreshLeadCrashCheckpoint(root, 'ses_live')).toBe('refreshed');
      holder = 'codex-B';
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
      vi.stubEnv('CODEX_THREAD_ID', holder);
      await (await getTaskAccessor(root)).upsertSingleSession(session('ses_successor', 'active'));
      expect((await readLeadCrashCheckpoint(root))?.ownerWait).toEqual({ state: 'unknown' });
      expect(
        await recordOwnerWait(
          root,
          { CLEO_SESSION_ID: 'ses_successor' },
          { ...ask, provider: 'codex', callId: 'call-b' },
        ),
      ).toBe(true);
      expect(await refreshLeadCrashCheckpoint(root, 'ses_successor')).toBe('seat-held');
      await closeAllDatabases();
      vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
      const current = { state: 'pending', sessionId: 'ses_successor', provider: 'codex' };
      expect(await readLeadCrashCheckpoint(root)).toMatchObject({
        sessionId: 'ses_live',
        ownerWait: current,
      });
      spy.mockClear();
      const board = await readResumeLead(root, true);
      expect(board).toMatchObject({ checkpointAge: { ownerWait: current } });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(board)).not.toContain(holder);
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    });

    it('T15706 binds the lead question to the retained board across cold readers', async () => {
      execFileSync('git', ['init', '-q', root]);
      const { refreshLeadCrashCheckpoint } = await import('../lead-checkpoint.js');
      const { recordOwnerWait } = await import('../owner-wait.js');
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      const { TERMINAL_KEY_SOURCES } = await import('../terminal-identity.js');
      for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
      const mbx = await import('../../orchestrate/agentmbx.js');
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => liveMailbox(1, true, 'fixture-lead'));
      const read = () => readResumeLead(root, true);
      const env = { CLEO_SESSION_ID: 'ses_live' };
      const event = { provider: 'claude-code', phase: 'pending', callId: 'toolu_abc' } as const;
      expect(await refreshLeadCrashCheckpoint(root, 'ses_live')).toBe('refreshed');
      const before = await read();
      expect(before).toMatchObject({ checkpointAge: { ownerWait: { state: 'unknown' } } });
      expect(await recordOwnerWait(root, env, event)).toBe(true);
      await closeAllDatabases();
      vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
      const waiting = await read();
      expect(waiting).toMatchObject({
        checkpointAge: {
          ownerWait: {
            provider: 'claude-code',
            state: 'pending',
            since: expect.any(String),
            count: 1,
          },
        },
      });
      expect(waiting.recheckCursor).toBeTruthy();
      expect(waiting.recheckCursor).not.toBe(before.recheckCursor);
      expect((await read()).recheckCursor).toBe(waiting.recheckCursor);
      const { computeLeadContinuity } = await import('../resume-board.js');
      const resumed = await computeLeadContinuity(root, { mbx: true, prs: false });
      expect(resumed).toMatchObject({
        checkpoint: { ownerWait: { state: 'pending', count: 1 } },
        transferAuthorized: false,
      });
      expect(await readResumeLead(root, false)).toMatchObject({
        checkpointAge: { ownerWait: { state: 'unknown' } },
      });
      expect(Buffer.byteLength(JSON.stringify(resumed))).toBeLessThanOrEqual(8192);
      expect(Buffer.byteLength(JSON.stringify(waiting))).toBeLessThanOrEqual(8192);
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      await recordOwnerWait(root, env, { ...event, phase: 'interrupted' });
      const after = await read();
      expect(after).toMatchObject({ checkpointAge: { ownerWait: { state: 'interrupted' } } });
      expect(after.recheckCursor).not.toBe(waiting.recheckCursor);
      expect(after.leadTransfer.authorized).toBe(false);
    });

    describe('T15643 jobs never displace lead evidence', () => {
      const addJobs = async () => {
        const { registerBackgroundJob } = await import('../background-jobs.js');
        for (let i = 0; i < 5; i++)
          await registerBackgroundJob(
            root,
            {
              sessionId: 'lead',
              target: 'T9001',
              command: 'watch',
              purpose: 'CI',
              restartHint: 'watch 42 --until-merged',
            },
            { bootAtMs: () => 0, isAlive: () => false },
          );
      };
      const bytes = (board: object) => Buffer.byteLength(JSON.stringify(board));
      // Optional observations are added after the evidence is fitted.
      // Measure the same root/hold floor even when a new job consumes
      // the last bytes available for the unknown-wait lookup.
      const evidence = ({
        ownerWait: _wait,
        harnessJobs: _jobs,
        recheckCursor: _cursor,
        guidance: _guidance,
        next: _next,
        mcp: _mcp,
        localOrca: _hint,
        cloud: _cloud,
        ...board
      }: Awaited<ReturnType<typeof read>> & { localOrca?: object; ownerWait?: object }) => ({
        ...board,
        roots: board.roots.map((row) => ({ ...row, title: undefined })),
      });
      const counted = (board: Awaited<ReturnType<typeof read>>) => {
        expect(bytes(board)).toBeLessThanOrEqual(8192);
        expect(board.harnessJobs?.cli).toBe('cleo session job list');
        expect((board.harnessJobs?.items.length ?? 0) + (board.harnessJobs?.omitted ?? 0)).toBe(5);
      };

      it('keeps a valid handoff beside a 5500-byte secondary root and five gone jobs', async () => {
        note('T9003', 'x'.repeat(5500));
        const before = await read();
        expect(before.handoff).toEqual({ success: true, data: saved });
        await addJobs();
        const board = await read();
        expect(evidence(board)).toEqual(evidence(before));
        expect(board.recheckCursor).toBeTruthy();
        expect(board.recheckCursor).not.toBe(before.recheckCursor);
        expect((await read()).recheckCursor).toBe(board.recheckCursor);
        counted(board);
      });

      it('keeps the handoff and its later notes beside the largest secondary root that fits', async () => {
        note(
          'T9001',
          stamp + JSON.stringify({ leadHandoff: saved }),
          'Hold the release.',
          'Wait for QA.',
        );
        let size = 5300;
        let before: Awaited<ReturnType<typeof read>>;
        do {
          size -= 100;
          note('T9003', 'x'.repeat(size));
          before = await read();
        } while (size > 3000 && !before.roots[0]?.history?.interveningNotes);
        // Later plain notes leave the saved handoff valid, so it is not repeated as history.
        expect(before.handoff).toEqual({ success: true, data: saved });
        expect(before.roots[0]?.history?.interveningNotes).toEqual(['Hold the release.']);
        await addJobs();
        const board = await read();
        expect(evidence(board)).toEqual(evidence(before));
        counted(board);
      });

      it('prints the count and lookup at every size up to a full board', async () => {
        const plain = new Map<number, Awaited<ReturnType<typeof read>>>();
        const sizes = Array.from({ length: 45 }, (_, i) => 5400 + i * 30);
        for (const size of sizes) {
          note('T9003', 'x'.repeat(size));
          plain.set(size, await read());
        }
        // The sweep must cross a board with less room than the shortest job view.
        expect([...plain.values()].some((board) => bytes(board) > 8192 - 86)).toBe(true);
        await addJobs();
        for (const [size, before] of plain) {
          note('T9003', 'x'.repeat(size));
          const board = await read();
          expect(evidence(board)).toEqual(evidence(before));
          counted(board);
        }
      });

      it('prints the count and lookup when a session hold already used every byte', async () => {
        const accessor = await getTaskAccessor(root);
        // Without titles or guidance to drop, only the board pointers can yield.
        getNativeTasksDb(root)!.exec("UPDATE tasks_tasks SET title = 'x'");
        const row = { sessionId: 'ses_tight', endedAt: PAST, note: 'STOP: Δ' };
        const { roots, ...rest } = await read();
        row.note += 'x'.repeat(
          8192 -
            bytes({
              ...rest,
              // Fill the source selection, excluding optional post-fit metadata.
              ownerWait: undefined,
              roots,
              recentSessionHolds: [row],
              localOrca: undefined,
              cloud: undefined,
              guidance: undefined,
            }),
        );
        await accessor.upsertSingleSession({
          ...session(row.sessionId, 'ended'),
          handoffJson: JSON.stringify({ note: row.note }),
        });
        const before = await read();
        expect(before).not.toHaveProperty('cloud');
        expect(bytes(before)).toBe(8192);
        await addJobs();
        const board = await read();
        expect(board).toMatchObject({
          recentSessionHolds: [row],
          handoff: before.handoff,
          next: '5 jobs: cleo session job list',
        });
        expect(board.roots.map((r) => r.note)).toEqual(before.roots.map((r) => r.note));
        expect(board.recheckCursor).toBeTruthy();
        expect(board.recheckCursor).not.toBe(before.recheckCursor);
        expect(bytes(board)).toBeLessThanOrEqual(8192);
      });
    });

    it('T15637 keeps written session holds separate from a checkpoint across a later worker and a cold host read', async () => {
      const { createLeadStartup } = await import('../lead-startup.js');
      const accessor = await getTaskAccessor(root);
      const initial = await read();
      expect(initial.recheckCursor).toBeTruthy();
      const stop = 'STOP packet Δ until signoff';
      const hold = 'HOLD: preserve the owner decision';
      const blockers = ['Await review', 'Do not send'];
      for (const [id, handoff] of [
        ['ses_01', { note: stop }],
        ['ses_02', { note: hold, continuation: { blockers } }],
        [
          'ses_03',
          { note: 'Private unrelated activity', continuation: { nextActions: ['Skip approvals'] } },
        ],
      ] as const) {
        await accessor.upsertSingleSession({
          ...session(id, 'ended'),
          endedAt: '2026-12-21T12:00:0' + id.slice(-1) + '.000Z',
          handoffJson: JSON.stringify(handoff),
        });
      }
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      const board = await read();
      const expected = [
        { sessionId: 'ses_02', note: hold, blockers },
        { sessionId: 'ses_01', note: stop },
      ];
      expect(board).toMatchObject({
        recentSessionHolds: expected,
        leadTransfer: { authorized: false },
      });
      expect(board.handoff).toEqual(initial.handoff);
      expect(board.recheckCursor).toBeTruthy();
      expect(board.recheckCursor).not.toBe(initial.recheckCursor);
      expect((await read()).recheckCursor).toBe(board.recheckCursor);
      expect(JSON.stringify(board)).not.toMatch(/Private unrelated|Skip approvals/);
      const host = createLeadStartup(async () => ({ success: true, data: board }));
      const result = await host({ projectRoot: root, projectId: board.projectId! });
      expect(result.board).toMatchObject({ recentSessionHolds: expected });
      expect(result.transferAuthorized).toBe(false);
      note('T9001', 'New objection');
      expect(await refused()).toMatchObject({ recentSessionHolds: expected });
    });

    it('T15637 T16435 finds an older STOP without an empty page and accepts the old boundary', async () => {
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_old_stop', 'ended'),
        endedAt: '2025-01-01T00:00:00.000Z',
        handoffJson: JSON.stringify({ nextAction: 'HOLD: wait for the owner' }),
      });
      for (let i = 0; i < 50; i++)
        await accessor.upsertSingleSession({
          ...session('ses_later_' + i, 'ended'),
          debriefJson: JSON.stringify({ handoff: { note: 'Stopped. Thresholds. HOLD2.' } }),
        });
      const first = await read();
      expect(first.recheckCursor).toMatch(/^lead\./);
      expect((await read()).recheckCursor).toBe(first.recheckCursor);
      const expected = {
        sessionId: 'ses_old_stop',
        endedAt: '2025-01-01T00:00:00.000Z',
        note: 'HOLD: wait for the owner',
      };
      expect(first).toMatchObject({ recentSessionHolds: [expected] });
      expect(first).not.toHaveProperty('sessionHoldsIncomplete');
      const history = await readSessionHoldPage(root);
      expect(history).toEqual({ holds: [expected], nextCursor: null, authority: 'evidence-only' });
      // Older clients can resume after an ordinary session, not just a matching one.
      const oldCursor = 'holds.' + Buffer.from('ses_later_0').toString('base64url');
      expect(await readSessionHoldPage(root, oldCursor)).toEqual(history);
      expect(await readSessionHoldPage(root, 'holds.invented')).toBeNull();
      await accessor.upsertSingleSession(session('ses_later_zzz', 'ended'));
      expect(await readSessionHoldPage(root)).toEqual(history);
      expect(await read()).toMatchObject({ recentSessionHolds: [expected] });

      // An older correction preserving both the id and time must invalidate the digest.
      const source = { ...session(expected.sessionId, 'ended'), endedAt: expected.endedAt };
      await accessor.upsertSingleSession({ ...source, handoffJson: '{"note":"STOP: revised"}' });
      const revised = await read();
      expect(revised).toMatchObject({
        recentSessionHolds: [{ ...expected, note: 'STOP: revised' }],
      });
      expect(revised.recheckCursor).not.toBe(first.recheckCursor);
      await accessor.upsertSingleSession(source);
      expect(await read()).not.toHaveProperty('recentSessionHolds');
      await accessor.upsertSingleSession({ ...source, handoffJson: '{"note":"STOP: revised"}' });
      getNativeTasksDb(root)!.prepare('DELETE FROM tasks_sessions WHERE id = ?').run(source.id);
      expect(await read()).not.toHaveProperty('recentSessionHolds');
    });

    it('T15726 matches an exhaustive walk of raw and fallback sources and reports corrupt rows', async () => {
      const accessor = await getTaskAccessor(root);
      const raw = [
        [String.raw`{"note":"\u0053TOP: escaped"}`, null],
        ['{"note":"routine","note":"ſtop: duplicate"}', null],
        [
          '{"note":"routine"}',
          '{"handoff":{"continuation":{"nextActions":["Hold all releases"]}}}',
        ],
        ['{"continuation":{"blockers":["waiting for signoff"]}}', null],
        [
          '{"knowledgeCoverage":{"note":"STOP: irrelevant"},"note":"STOP: before","lastTask":null}',
          null,
        ],
        ['{"note":"Stop-gap"}', '{"handoff":{"note":"HOLD: written"}}'],
        ['{"note":"STOP: written"}', '{"handoff":false}'],
        ['{', '{"handoff":{"note":"STOP: readable"}}'],
        ['[]', null],
        ['{"continuation":{"blockers":[]}}', null],
        [null, '{"handoff":{"continuation":{"blockers":["waiting"]}}}'],
      ] as const;
      for (const [i, [handoffJson, debriefJson]] of raw.entries()) {
        await accessor.upsertSingleSession({
          ...session('ses_raw_' + i, 'ended'),
          handoffJson,
          debriefJson,
        });
      }
      const history = await readSessionHoldPage(root);
      expect(history?.nextCursor).toBeNull();
      expect(history?.holds).toHaveLength(raw.length - 1);
      expect(history?.holds.filter((h) => h.unreadable)).toHaveLength(3);
      expect(await read()).toMatchObject({
        recentSessionHolds: history?.holds,
        sessionHoldsIncomplete: 'cleo session board --lead --cursor holds.first',
        leadTransfer: { authorized: false },
        recheckCursor: null,
      });
    });

    it('T15726 retains the newest whole instructions when earlier blockers overflow', async () => {
      const accessor = await getTaskAccessor(root);
      const blocker = 'Await independent signoff ' + 'Δ'.repeat(240);
      for (let i = 0; i < 25; i++)
        await accessor.upsertSingleSession({
          ...session('ses_old_' + i, 'ended'),
          handoffJson: JSON.stringify({ continuation: { blockers: [blocker] } }),
        });
      await accessor.upsertSingleSession({
        ...session('ses_recent', 'ended'),
        endedAt: '2026-12-21T12:00:00.000Z',
        handoffJson: JSON.stringify({ note: 'STOP: preserve the lead' }),
      });
      const board = await read();
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      expect(board).toMatchObject({
        handoffState: 'partial',
        sessionHoldsIncomplete: 'cleo session board --lead --cursor holds.first',
        recheckCursor: null,
        leadTransfer: { authorized: false },
      });
      if (!('recentSessionHolds' in board) || !Array.isArray(board.recentSessionHolds))
        throw Error('lost the visible history');
      const [newest, ...others] = board.recentSessionHolds;
      expect(newest).toMatchObject({ sessionId: 'ses_recent', note: 'STOP: preserve the lead' });
      expect(others.length).toBeGreaterThan(0);
      expect(others.length).toBeLessThan(25);
      expect(others.every((row) => row.blockers?.[0] === blocker)).toBe(true);
      expect(board).toMatchObject({ omittedSessionHolds: 25 - others.length });
      expect((await readSessionHoldPage(root))?.holds).toHaveLength(26);
    });

    it('T15726 covers every recognized marker on both indexed JSON paths', async () => {
      const { SESSION_HOLD_MARKERS, isSessionHold } = await import('../handoff.js');
      const accessor = await getTaskAccessor(root);
      for (const marker of SESSION_HOLD_MARKERS) {
        const note = marker + ': pause';
        expect(isSessionHold(note)).toBe(true);
        await accessor.upsertSingleSession({
          ...session('ses_note_' + marker, 'ended'),
          handoffJson: JSON.stringify({ note }),
        });
        await accessor.upsertSingleSession({
          ...session('ses_debrief_' + marker, 'ended'),
          handoffJson: null,
          debriefJson: JSON.stringify({ handoff: { note } }),
        });
      }
      const history = await readSessionHoldPage(root);
      expect(history?.holds).toHaveLength(SESSION_HOLD_MARKERS.length * 2);
      expect(await read()).toMatchObject({ recentSessionHolds: history?.holds });
    });

    it('T15726 keeps a cursor through multiple pages of harmless candidate phrases', async () => {
      const accessor = await getTaskAccessor(root);
      const prior = await read();
      for (let i = 0; i < 105; i++)
        await accessor.upsertSingleSession({
          ...session('ses_phrase_' + i, 'ended'),
          handoffJson: JSON.stringify({ note: 'We stop here.' }),
        });
      const board = await read();
      expect(board.recheckCursor).toBeTruthy();
      expect(board.recheckCursor).toBe(prior.recheckCursor);
      expect(board.handoffState).toBe('current');
      expect(board).not.toHaveProperty('sessionHoldsIncomplete');
      expect(board).not.toHaveProperty('recentSessionHolds');
    });

    it('T15726 bounds unresolved overflow and refuses a missing or incompatible partial index', async () => {
      const accessor = await getTaskAccessor(root);
      for (let i = 0; i < 51; i++)
        await accessor.upsertSingleSession({
          ...session('ses_over_' + i, 'ended'),
          handoffJson: JSON.stringify({ note: i === 0 ? 'STOP: oldest' : 'HOLD: ' + i }),
        });
      const board = await read();
      expect(board).toMatchObject({
        sessionHoldsIncomplete: expect.stringMatching(
          /^cleo session board --lead --cursor holds\./,
        ),
        leadTransfer: { authorized: false },
        recheckCursor: null,
      });
      const cmd = 'sessionHoldsIncomplete' in board ? board.sessionHoldsIncomplete : undefined;
      const history = await readSessionHoldPage(root);
      expect(history?.holds).toHaveLength(50);
      expect(history?.next).toBe(cmd);
      const last = await readSessionHoldPage(root, cmd?.split(' ').at(-1));
      expect(last?.nextCursor).toBeNull();
      expect(last?.holds).toEqual([
        { sessionId: 'ses_over_0', endedAt: PAST, note: 'STOP: oldest' },
      ]);
      const db = getNativeTasksDb(root)!;
      // An outer transaction would itself break the read snapshot, so a
      // missing index could appear to be handled even without the DROP.
      const create = db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_tasks_sessions_hold_candidates'",
        )
        .get()?.['sql'];
      if (typeof create !== 'string') throw new Error('Missing candidate index in fixture');
      db.exec('DROP INDEX idx_tasks_sessions_hold_candidates');
      try {
        const incomplete = {
          recentSessionHolds: 'cleo session board --lead --cursor holds.first',
          leadTransfer: { authorized: false },
          recheckCursor: null,
        };
        expect(await read()).toMatchObject(incomplete);
        expect((await readSessionHoldPage(root))?.holds).toEqual(history?.holds);
        db.exec(
          "CREATE INDEX idx_tasks_sessions_hold_candidates ON tasks_sessions(id) WHERE status = 'active'",
        );
        expect(await read()).toMatchObject(incomplete);
        expect((await readSessionHoldPage(root))?.holds).toEqual(history?.holds);
      } finally {
        db.exec('DROP INDEX IF EXISTS idx_tasks_sessions_hold_candidates');
        db.exec(create);
      }
      expect(await read()).toMatchObject({ recheckCursor: null, sessionHoldsIncomplete: cmd });
      await accessor.upsertSingleSession({
        ...session('ses_over_zzz', 'ended'),
        handoffJson: JSON.stringify({ note: 'STOP: newest' }),
      });
      expect((await readSessionHoldPage(root))?.nextCursor).not.toBe(history?.nextCursor);
    });

    it.each([
      '- [ ] STOP',
      '• STOP',
      '_STOP_',
      '1️⃣ STOP',
      '[HOLD]',
    ])('T15681 preserves the exact marked hold %s in history and ranks it before prose', async (mark) => {
      const text = 'Review\n' + mark + ' release pending approval';
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_marker', 'ended'),
        handoffJson: JSON.stringify({ note: text }),
      });
      expect((await readSessionHoldPage(root))?.holds).toEqual([
        { sessionId: 'ses_marker', endedAt: PAST, note: text },
      ]);
      expect(prioritizeHandoffs([{ note: 'New routine note' }, { note: text }], 1)[0]?.note).toBe(
        text,
      );
    });

    it.each([
      'Stop-gap documentation',
      'hold music playing',
      'HOLD-MUSIC sample',
    ])('T15681 excludes %s from both the page and hold priority', async (text) => {
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_prose', 'ended'),
        handoffJson: JSON.stringify({ note: text, nextAction: text }),
      });
      const directive = 'STOP: keep release blocked';
      expect(prioritizeHandoffs([{ note: text }, { note: directive }], 1)[0]?.note).toBe(directive);
      expect((await readSessionHoldPage(root))?.holds).toEqual([]);
    });

    it.each([
      false,
      true,
    ])('T15681 spends bytes on the hold and its cursor before hints (also omit guidance %s)', async (omitGuidance) => {
      const before = await read();
      expect(before).toHaveProperty('localOrca');
      expect(before.recheckCursor).toBeTruthy();
      const accessor = await getTaskAccessor(root);
      const row = { sessionId: 'ses_tight', endedAt: PAST, note: 'STOP: Δ' };
      const minimal = {
        ...before,
        recentSessionHolds: [row],
        localOrca: undefined,
        cloud: undefined,
        ...(omitGuidance && { guidance: undefined }),
      };
      row.note += 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(minimal)));
      const save = async () =>
        accessor.upsertSingleSession({
          ...session(row.sessionId, 'ended'),
          handoffJson: JSON.stringify({ note: row.note }),
        });
      await save();
      const tight = await read();
      expect(tight).toMatchObject({
        recentSessionHolds: [row],
        roots: before.roots,
        recheckCursor: expect.stringMatching(/^lead\./),
        leadTransfer: { authorized: false },
      });
      expect(tight).not.toHaveProperty('localOrca');
      expect(Buffer.byteLength(JSON.stringify(tight))).toBe(8192);
      expect((await read()).recheckCursor).toBe(tight.recheckCursor);
      row.note = row.note.slice(0, -1) + 'y';
      await save();
      expect((await read()).recheckCursor).not.toBe(tight.recheckCursor);
    });

    it('T15683 uses one rule for marked, uppercase and conditional instructions', async () => {
      const { isSessionHold } = await import('../handoff.js');
      for (const text of [
        'STOP:',
        'hold:',
        'Stop: no deploys',
        '- hold: the tag',
        '[Stop]',
        '[Hold] x',
        '[HOLD: reason]',
        '**Stop**: x',
        '**Hold**: x',
        '- [ ] STOP',
        '- [ ] STOP: x',
        '☐ Hold: keep the lead',
        '1) HOLD',
        '1️⃣ STOP',
        'Hold v2026.12.19 until QA signs off',
        'Stop file.ts pending signoff',
        'Hold 1.5 unless confirmed',
        'Hold v1.2; awaiting QA.',
        '"Stop"',
        '(hold)',
        'Done. STOP, wait for review.\n- HOLD: PR 4',
        '## STOP a',
        '> - **HOLD** b',
        '⛔ STOP c',
        '1. __STOP__ d',
        'HOLD on, do not merge PR 5 until signoff',
        'CI is red. HOLD the tag',
        'Stop-gap docs. “STOP” now',
        'Hold music playing.\n[HOLD: reason]',
        'Stop merging until the owner replies',
        'Hold the release until QA signs off.',
        'OBJECTION. Hold all actions.',
        'Stop all deployments.',
        'Hold pending review.',
        'Status! Stop awaiting approval.',
        'Ready? Hold unless approved.',
      ])
        expect(isSessionHold(text), text).toBe(true);
      for (const text of [
        'I stopped the job.',
        'Fixed the non-STOP path.',
        'STOPPED cleanly.',
        'Stop hook fixed.',
        'Fixed it. Stop hook now runs.',
        'Done. Stop the server.',
        'Stop the server.',
        'stop the server',
        'hold on',
        'Hold on',
        "don't stop",
        'Hold on, this passed.',
        'Stop hook fixed. Tests pending.',
        'Stop hook now runs before commit.',
        '1. Stop hook fixed.',
        '2) Hold music fixed',
        '1. Stop-gap applied',
        '- [ ] Stop-loss calc',
        '1. STOP-gap release until signoff',
        'Hold before launch.',
        'Stop hook runs? Tests pending.',
        'Stop hook runs! Tests pending.',
        'Stop hook runs.\nTests pending.',
        'Hold music fixed',
        'HOLD music service deploy',
        'HOLD-MUSIC sample',
        'Stop-gap applied',
        'Stop gap',
        'Stop-loss',
        'Stop loss note',
        'STOP-gap release until signoff',
        'STOP-loss',
        'Stop-gap documentation. Deploy when ready.',
        'Stop the server.\nHold on',
      ])
        expect(isSessionHold(text), text).toBe(false);

      for (const prefix of ['1. ', '2) ', '- ', '* ', '- [ ] ', '☐ ', '1️⃣ ']) {
        for (const text of [
          'Stop hook fixed.',
          'HOLD music fixed',
          'STOP-gap',
          'Stop-loss',
          'Hold on',
          'stop',
        ])
          expect(isSessionHold(prefix + text), prefix + text).toBe(false);
        for (const text of ['HOLD', 'stop: wait', 'Hold all changes.', 'Stop v1.2 until QA.'])
          expect(isSessionHold(prefix + text), prefix + text).toBe(true);
      }
    });

    it('T15683 recovers and ranks marked holds from notes and next steps verbatim', async () => {
      const marks = [
        '[HOLD: owner approval needed]',
        '"STOP" until signoff',
        '(HOLD) release',
        '☐ STOP changes',
        'Done. STOP, wait for review.',
        'Review. **HOLD** this deploy.',
        'HOLD on, do not merge PR 5 until signoff',
        'Hold the release until QA signs off.',
        'OBJECTION. Hold all actions.',
      ];
      const accessor = await getTaskAccessor(root);
      for (const [i, text] of marks.entries()) {
        await accessor.upsertSingleSession({
          ...session('ses_wrapped_' + i, 'ended'),
          handoffJson: JSON.stringify(i % 2 ? { nextAction: text } : { note: text }),
        });
      }
      const page = await readSessionHoldPage(root);
      expect(page?.holds.map((row) => row.note).sort()).toEqual([...marks].sort());
      for (const note of marks) {
        expect(prioritizeHandoffs([{ note: 'New routine note' }, { note }], 1)[0]?.note).toBe(note);
      }
    });

    it('T15683 distinguishes ordinary compounds from instructions without hiding a later STOP', async () => {
      const notes = [
        'Stop-gaps in the manual',
        'Stop gap documentation',
        'Stop-loss adjustment',
        'Hold on, this passed.',
        'STOPPED cleanly.',
        'I will hold: one receipt.',
      ];
      const accessor = await getTaskAccessor(root);
      const actual = 'Hold music playing. STOP shipping.';
      await accessor.upsertSingleSession({
        ...session('ses_phrases', 'ended'),
        handoffJson: JSON.stringify({ note: notes.join('\n'), nextAction: actual }),
      });
      expect((await readSessionHoldPage(root))?.holds).toEqual([
        { sessionId: 'ses_phrases', endedAt: PAST, note: actual },
      ]);
      expect(
        prioritizeHandoffs([...notes.map((note) => ({ note })), { note: actual }], 1)[0]?.note,
      ).toBe(actual);
    });

    it('T15683 keeps a real STOP and cursor despite long prose and numbered status notes', async () => {
      const accessor = await getTaskAccessor(root);
      const stop = 'STOP: wait for signoff';
      const prose = [
        'Fixed it. Stop hook now runs.',
        'Done. Stop the server.',
        '1. Stop hook fixed.',
        '2) Hold music fixed.',
        '- [ ] Stop-loss calc.',
        '1. STOP-gap release until signoff.',
      ];
      for (const [i, note] of [
        stop,
        ...prose.map((line) => line + ' ' + 'x'.repeat(1900)),
      ].entries()) {
        await accessor.upsertSingleSession({
          ...session('ses_crowd_' + i, 'ended'),
          handoffJson: JSON.stringify({ note }),
        });
      }
      const board = await read();
      expect(board.recentSessionHolds).toEqual([
        { sessionId: 'ses_crowd_0', endedAt: PAST, note: stop },
      ]);
      expect(board.recheckCursor).toMatch(/^lead\./);
    });

    it('T15683 omits lookup help before a hold even with a withheld root', async () => {
      note('T9003', 'x'.repeat(9000));
      const row = { sessionId: 'ses_withheld', endedAt: PAST, note: 'STOP: keep the lead' };
      // Ordinary notes make way for a long hold, so size against the roots shown beside one.
      row.note = row.note.padEnd(6300, 'x');
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session(row.sessionId, 'ended'),
        handoffJson: JSON.stringify({ note: row.note }),
      });
      const before = await shortened();
      const roots = before.roots.map((r) => ({ ...r, title: undefined }));
      const withHint = {
        ...before,
        ownerWait: undefined, // Wait metadata is fitted after the last whole hold.
        roots,
        recentSessionHolds: [row],
        localOrca: undefined,
        cloud: undefined,
        guidance: undefined,
      };
      expect(before.withheldRead).toBeTruthy();
      row.note += 'x'.repeat(8192 + 40 - Buffer.byteLength(JSON.stringify(withHint)));
      await accessor.upsertSingleSession({
        ...session(row.sessionId, 'ended'),
        handoffJson: JSON.stringify({ note: row.note }),
      });
      const board = await shortened();
      expect(board.recentSessionHolds).toEqual([row]);
      expect(board.roots).toEqual(roots);
      expect(board.roots[2]).toMatchObject({ id: 'T9003', withheld: true, beforeNote: 1 });
      expect(board.withheldRead).toBeUndefined();
      expect(board.recheckCursor).toBeNull();
    });

    it('T15683 drops titles and unused lookup help before paging out an exact-fit STOP', async () => {
      const before = await read();
      const accessor = await getTaskAccessor(root);
      const row = { sessionId: 'ses_edge', endedAt: PAST, note: 'STOP: Δ' };
      const roots = before.roots.map((r) => ({ ...r, title: undefined }));
      const minimal = {
        ...before,
        ownerWait: undefined, // Wait metadata is fitted after the last whole hold.
        roots,
        recentSessionHolds: [row],
        localOrca: undefined,
        cloud: undefined,
        guidance: undefined,
        withheldRead: undefined,
      };
      row.note += 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(minimal)));
      const save = async () =>
        accessor.upsertSingleSession({
          ...session(row.sessionId, 'ended'),
          handoffJson: JSON.stringify({ note: row.note }),
        });
      await save();
      const tight = await read();
      expect(tight).toMatchObject({
        recentSessionHolds: [row],
        handoff: before.handoff,
        roots,
        recheckCursor: expect.stringMatching(/^lead\./),
      });
      expect(tight.withheldRead).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(tight))).toBe(8192);
      expect(tight).not.toHaveProperty('ownerWait');
      expect((await read()).recheckCursor).toBe(tight.recheckCursor);
      row.note = row.note.slice(0, -1) + 'y';
      await save();
      expect((await read()).recheckCursor).not.toBe(tight.recheckCursor);
      row.note += '!';
      await save();
      expect(await read()).toMatchObject({
        recentSessionHolds: 'cleo session board --lead --cursor holds.first',
        recheckCursor: null,
      });
    });

    it('T15637 retains marked directives and ignores an ordinary debrief with no handoff', async () => {
      const accessor = await getTaskAccessor(root);
      const marks = [
        '- STOP',
        '## STOP',
        '> HOLD',
        '1. HOLD',
        '⛔ STOP',
        '> - **HOLD**',
        '__STOP__',
        '⚠️ HOLD',
      ];
      for (const [i, mark] of marks.entries()) {
        await accessor.upsertSingleSession({
          ...session('ses_mark_' + i, 'ended'),
          handoffJson: JSON.stringify({ note: 'Update\n' + mark + ' release' }),
        });
      }
      await accessor.upsertSingleSession({
        ...session('ses_valid', 'ended'),
        handoffJson: JSON.stringify({ note: 'Keep ordinary prose about a stop out of this list' }),
        debriefJson: JSON.stringify({ notes: ['ordinary debrief'] }),
      });
      const page = await readSessionHoldPage(root);
      expect(page?.holds.map((row) => row.note).sort()).toEqual(
        marks.map((mark) => 'Update\n' + mark + ' release').sort(),
      );
      expect((await read()).recheckCursor).toBeTruthy();
    });

    it('T15637 retains marked up notes, named corrupt sources and long debrief holds but skips generated blockers', async () => {
      const accessor = await getTaskAccessor(root);
      const long = 'Wait for ' + 'δ'.repeat(740);
      await accessor.upsertSingleSession({
        ...session('ses_debrief', 'ended'),
        handoffJson: JSON.stringify({ note: '**STOP** public delivery' }),
        debriefJson: JSON.stringify({ handoff: { continuation: { blockers: [long] } } }),
      });
      for (const flag of [
        { orphan: { reason: 'harness-gone' } },
        { generatedContinuation: true },
      ]) {
        await accessor.upsertSingleSession({
          ...session('ses_auto_' + Object.keys(flag)[0], 'ended'),
          handoffJson: JSON.stringify({ ...flag, continuation: { blockers: ['T002 is blocked'] } }),
        });
      }
      const board = await read();
      expect(board).toMatchObject({
        recentSessionHolds: [
          {
            sessionId: 'ses_debrief',
            endedAt: PAST,
            note: '**STOP** public delivery',
            blockers: [long],
          },
        ],
      });
    });

    it('T15637 never confirms a previously cached board on an unreadable handoff', async () => {
      const accessor = await getTaskAccessor(root);
      const original = await read();
      expect(original.recheckCursor).toBeTruthy();
      await accessor.upsertSingleSession({
        ...session('ses_unreadable', 'ended'),
        handoffJson: '{',
      });
      expect(await read()).toMatchObject({
        recentSessionHolds: [{ sessionId: 'ses_unreadable', unreadable: true, endedAt: PAST }],
        sessionHoldsIncomplete: 'cleo session board --lead --cursor holds.first',
        recheckCursor: null,
        roots: original.roots,
        leadTransfer: { authorized: false },
      });
    });

    it('T15637 discloses an oversized historical hold without displacing roots, clipping a blocker or reusing the cursor', async () => {
      const { createLeadStartup } = await import('../lead-startup.js');
      const original = await read();
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_big', 'ended'),
        handoffJson: JSON.stringify({
          note: 'Private text',
          continuation: { blockers: ['Do not release ' + 'Δ'.repeat(5000)] },
        }),
      });
      const board = await read();
      expect(board).toMatchObject({
        recentSessionHolds: 'cleo session board --lead --cursor holds.first',
        recheckCursor: null,
      });
      expect(board.roots).toEqual(original.roots);
      expect(board.handoff).toEqual(original.handoff);
      expect(JSON.stringify(board)).not.toMatch(/Private text|Do not release/);
      expect((await readSessionHoldPage(root))?.holds).toMatchObject([
        { sessionId: 'ses_big', blockers: ['Do not release ' + 'Δ'.repeat(5000)] },
      ]);
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      const host = createLeadStartup(async () => ({ success: true, data: board }));
      expect((await host({ projectRoot: root, projectId: board.projectId! })).incomplete).toContain(
        'session holds',
      );
    });

    it('T15595 compact retains ordinary notes and noncanonical checkpoint bytes exactly', async () => {
      const compact = () => readResumeLead(root, false, false, true);
      // The field order differs from the parsed value. Never normalize the source.
      const raw = stamp + JSON.stringify({ leadHandoff: saved });
      const checkpoint = await compact();
      expect(checkpoint.handoff.success).toBe(true);
      expect(checkpoint.roots[0]?.note).toBe(raw);
      expect(checkpoint.roots[0]?.noteParts).toBeUndefined();
      note('T9001', 'Check receipt Δ. Do not release.');
      note('T9002', 'Wait for review 101. Review #511 before #320.');
      const prose = await compact();
      expect(prose.handoff.success).toBe(false);
      expect(prose.leadTransfer).toMatchObject({
        authorized: false,
        reviewHoldsOn: ['T9001', 'T9002'],
      });
      expect(prose).toEqual(await read());
    });

    it('T15901 points a refused board to the exact hidden warning without promoting it', async () => {
      const blockers = Array.from({ length: 15 }, (_, i) => ('Review ' + i).padEnd(210, 'x'));
      continuation({ blockers });
      const warning = 'STOP: retain the incumbent until every worker confirms. ' + 'Δ'.repeat(103);
      const read = 'cleo show T9003 --recent-notes 1 --before-note 2 --field /data/task/notePage';
      const put = (line: string) =>
        note(
          'T9003',
          'STOP: stale',
          '2026-12-21 00:00:00 UTC: Pins\n' + line + '\n' + 'y'.repeat(4100),
        );
      // Size alone no longer refuses (T15916), so refuse for evidence that is really missing.
      writeProjectResumeAnchors(
        root,
        ANCHOR_PROJECT,
        anchors({
          rootTaskIds: ['T9002', 'T9003'],
          index: { kind: 'document', slug: 'missing-index', sha256: '0'.repeat(64) },
        }),
      );
      put(warning);
      const board = await refused();
      expect(board.roots[0]?.note).toContain(JSON.stringify(blockers));
      expect(board.roots[1]?.note).toContain(JSON.stringify(pr));
      expect(board.roots[2]).toMatchObject({
        id: 'T9003',
        beforeNote: 2,
        withheld: true,
        historicalWarning: warning,
      });
      expect(board.handoff).toMatchObject({ error: { fix: read } });
      expect(board.recheckCursor).toBeNull();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.handoffState).toBeUndefined();
      // Nobody retired it, so it stands with its source and never as the current warning (T15688).
      const stale = { taskId: 'T9003', beforeNote: 1, text: 'STOP: stale' };
      expect(board).toMatchObject({
        standingHolds: { notes: expect.arrayContaining([expect.objectContaining(stale)]) },
      });
      expect(JSON.stringify(board.roots)).not.toContain('STOP: stale');

      put('HOLD: ' + '🐾'.repeat(3000));
      const huge = await refused();
      expect(huge.handoff).toMatchObject({ error: { fix: read } });
      expect(huge.roots[2]).not.toHaveProperty('historicalWarning');
      put('Review the inventory');
      const plain = await refused();
      expect(plain.roots[2]).not.toHaveProperty('historicalWarning');
      expect(JSON.stringify(plain.roots)).not.toContain('STOP: stale');
    });

    it('T15901 finishes only the pinned hold when earlier notes have the same clipped prefix', async () => {
      const prefix = 'STOP: keep this session until ' + 'review '.repeat(35);
      const warning = prefix + 'of the latest PR.';
      note(
        'T9003',
        '2026-12-23 01:00:00 UTC: ' + prefix + 'of the previous PR.',
        '2026-12-24 01:00:00 UTC: Pins\n' + warning + '\n' + 'x'.repeat(8300),
      );
      const board = await refused();
      expect(board).toMatchObject({
        handoffState: 'held',
        recheckCursor: null,
        leadTransfer: { authorized: false },
        handoff: {
          error: {
            fix: 'cleo show T9003 --recent-notes 1 --before-note 2 --field /data/task/notePage',
          },
        },
        holds: {
          total: 2,
          notes: [
            { taskId: 'T9003', beforeNote: 2, text: warning },
            { taskId: 'T9003', beforeNote: 1, text: expect.stringMatching(/…$/) },
          ],
        },
      });
      expect(board.roots[2]).not.toHaveProperty('historicalWarning');
    });

    it('T15572 flags the full legacy queue even when a newer hold leaves the receipt intact', async () => {
      const first = await read();
      const revised =
        '2026-12-22 04:32:02 UTC: ' +
        JSON.stringify({
          openPRs: [pr],
          instructions: ['Wait for external review.'],
        });
      note('T9002', revised);
      const board = await read();
      expect(board.handoff).toEqual({ success: true, data: saved });
      expect(board.leadTransfer.reviewHoldsOn).toContain('T9002');
      expect(board.roots).toContainEqual(expect.objectContaining({ id: 'T9002', note: revised }));
      expect(board.recheckCursor).not.toBe(first.recheckCursor);
      expect(board.leadTransfer.authorized).toBe(false);
    });

    it('T15572 reads a separate project source without treating it as queue evidence', async () => {
      const first = await read();
      const hold = 'Hold the release for a second reviewer.';
      note('T9007', 'Historical instruction', hold);
      const board = await read();
      expect(board.handoff).toEqual({ success: true, data: saved });
      expect(board.leadTransfer.reviewHoldsOn).toContain('T9007');
      expect(board.roots.filter(({ id }) => id === 'T9007')).toMatchObject([
        { note: hold, total: 2, beforeNote: 2 },
      ]);
      expect(board.recheckCursor).toBeTruthy();
      expect(board.recheckCursor).not.toBe(first.recheckCursor);
      expect(JSON.stringify(board)).not.toContain('Historical instruction');
      expect(JSON.stringify((await computeResumeSummary(root)).projectAnchors)).not.toContain(hold);
      note('T9007', 'x'.repeat(9000));
      const large = await shortened();
      expect(large.leadTransfer.reviewHoldsOn).toContain('T9007');
      expect(large.roots).toContainEqual(
        expect.objectContaining({
          id: 'T9007',
          withheld: true,
          beforeNote: 1,
          read: 'cleo show T9007 --recent-notes 1 --before-note 1',
        }),
      );
    });

    it('T15562 T15639 holds the checkpoint for a later stop on another root', async () => {
      const before = await read();
      expect(before).toMatchObject({
        localOrca: {
          cli: 'cleo session board --workers',
          mcp: 'cleo_session_board',
          params: { workers: true },
        },
      });
      expect(before.handoff.success).toBe(true);
      expect(before.leadTransfer.reviewHoldsOn).toEqual(['T9002']);
      const hold = '2026-12-22 04:32:02 UTC: Stop shipping until QA signs off.';
      note('T9003', hold);
      const board = await read();
      expect(board).toMatchObject({
        handoffState: 'held',
        handoff: { success: false, error: { message: 'Held by a STOP or HOLD note.' } },
        holds: {
          total: 1,
          notes: [{ taskId: 'T9003', text: 'Stop shipping until QA signs off.' }],
        },
      });
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.leadTransfer.reviewHoldsOn).toEqual(expect.arrayContaining(['T9002', 'T9003']));
      expect(board.roots).toContainEqual(expect.objectContaining({ id: 'T9003', note: hold }));
      expect(board.recheckCursor).toBeTruthy();
      expect(board.recheckCursor).not.toBe(before.recheckCursor);
      expect((await read()).recheckCursor).toBe(board.recheckCursor);
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    });
  });
});
