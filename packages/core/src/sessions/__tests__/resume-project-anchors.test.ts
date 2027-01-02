/** Declared project anchors beyond recent sessions (T14919; apart from resume-board.test.ts since T16376). */
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { formatProjectManifest } from '@cleocode/paths';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeProjectResumeAnchors } from '../../project-info.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { resolveDualScopeDbPath } from '../../store/dual-scope-db.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { taskShowOperation } from '../../tasks/show.js';
import {
  computeFittedResumeBoard,
  computeResumeBoard,
  computeResumeSummary,
  readResumeLead,
} from '../resume-board.js';
import {
  ANCHOR_PROJECT,
  AT,
  anchorDocument,
  anchors,
  FILLER,
  FUTURE,
  root,
  session,
  task,
  useResumeProject,
} from './helpers/resume-board.js';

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

  it('T15643: a 6500-byte continuation keeps priority over registered jobs', async () => {
    const { registerBackgroundJob } = await import('../background-jobs.js');
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9001'] }));
    const note = 'x'.repeat(6500);
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleTask(task('T9001', { notes: [note] }));
    expect((await readResumeLead(root, false)).roots[0]?.note).toBe(note);
    for (let i = 0; i < 5; i++)
      await registerBackgroundJob(root, {
        sessionId: 'lead',
        target: 'T9001',
        command: 'watch',
        purpose: 'CI',
        restartHint: 'watch',
      });
    const result = await readResumeLead(root, false);
    expect(result.roots[0]?.note).toBe(note);
    expect(result.harnessJobs?.cli).toBe('cleo session job list');
    expect(result.harnessJobs?.omitted).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
  });

  it('T15426 reads the continuation and secondary roots together and never replays older notes', async () => {
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({ rootTaskIds: ['T9002', 'T9001', 'T9003', 'T99999'] }),
    );
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const write = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    write.run(JSON.stringify(['superseded', 'x'.repeat(900)]), 'T9001');
    write.run(JSON.stringify(['PR #301 head abc', ' ']), 'T9002');
    write.run(JSON.stringify(['💡'.repeat(5000)]), 'T9003');
    const result = await readResumeLead(root, false);
    expect(result).toMatchObject({
      authority: 'evidence-only',
      incumbent: { state: 'skipped' },
      projectId: ANCHOR_PROJECT,
      anchors: 'valid',
      continuation: 'T9001',
    });
    expect(result.roots).toMatchObject([
      { id: 'T9001', note: 'x'.repeat(900), total: 2 },
      { id: 'T9002', note: 'PR #301 head abc', total: 2, beforeNote: 1 },
      { id: 'T9003', withheld: true, beforeNote: 1 },
      { id: 'T99999', status: 'missing' },
    ]);
    expect(JSON.stringify(result)).not.toContain('superseded');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(8192);
    write.run(JSON.stringify(['new revision']), 'T9002');
    expect((await readResumeLead(root, false)).roots[1]).toMatchObject({
      note: 'new revision',
      total: 1,
    });
  });

  it('T15446 binds the complete latest notes, manifest and counts without retaining plaintext in the cursor', async () => {
    const declaration = anchors({ rootTaskIds: ['T9002', 'T9001', 'T9003'] });
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, declaration);
    const db = getNativeTasksDb(root)!;
    const write = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    const read = () => readResumeLead(root, false);
    expect((await read()).recheckCursor).toBeNull();
    write.run(JSON.stringify(['Hold deployment until receipt 6021']), 'T9001');
    write.run(JSON.stringify(['PR #430 at ' + 'a'.repeat(40)]), 'T9002');
    const saved = await read();
    expect(saved.roots.map((r) => r.id)).toEqual(['T9001', 'T9002', 'T9003']);
    expect(saved.recheckCursor).toMatch(/^lead\.[A-Za-z0-9_-]{43}$/);
    expect((await read()).recheckCursor).toBe(saved.recheckCursor);
    // Same length, same task, no timestamp change.
    write.run(JSON.stringify(['PR #430 at ' + 'b'.repeat(40)]), 'T9002');
    const different = await read();
    expect(different.recheckCursor).toBeTruthy();
    expect(different.recheckCursor).not.toBe(saved.recheckCursor);
    write.run(JSON.stringify(['prior', 'PR #430 at ' + 'b'.repeat(40)]), 'T9002');
    const appended = await read();
    expect(appended.recheckCursor).not.toBe(different.recheckCursor);
    db.prepare(
      "UPDATE tasks_tasks SET status='cancelled', pipeline_stage='cancelled' WHERE id='T9005'",
    ).run();
    const fewer = await read();
    expect(fewer.open).not.toEqual(appended.open);
    expect(fewer.recheckCursor).not.toBe(appended.recheckCursor);
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, {
      ...declaration,
      source: { kind: 'task', id: 'T9000' },
    });
    expect((await read()).recheckCursor).not.toBe(fewer.recheckCursor);
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, {
      ...declaration,
      rootTaskIds: ['T9002', 'T99999'],
    });
    expect((await read()).recheckCursor).toBeNull();
  });

  it('T15446 never certifies an incomplete, malformed or withheld page', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9002'] }));
    const write = getNativeTasksDb(root)!.prepare(
      'UPDATE tasks_tasks SET notes_json = ? WHERE id = ?',
    );
    write.run('["Hold"]', 'T9001');
    for (const data of ['{}', '["PR #19", " "]', JSON.stringify(['💡'.repeat(3300)])]) {
      write.run(data, 'T9002');
      const board = await readResumeLead(root, false);
      if (data === '{}')
        expect(board.roots.find((row) => row.id === 'T9002')?.unreadable).toBe(true);
      expect(board.recheckCursor).toBeNull();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.leadTransfer.reviewHoldsOn).toContain('T9001');
      if (board.roots.some((r) => r.withheld))
        expect(board.leadTransfer.reviewHoldsOn).toContain('T9002');
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    }
  });

  it('T15446 T15559 rechecks the incumbent without authorizing transfer, even for a live owner', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors());
    getNativeTasksDb(root)!
      .prepare("UPDATE tasks_tasks SET notes_json = ? WHERE id='T9001'")
      .run('["Next action"]');
    const mbx = await import('../../orchestrate/agentmbx.js');
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    const head = { agent: 'lead', host: 'local', exp: FUTURE, kind: 'owner', authority: 'owner' };
    const liveness = {
      state: 'active',
      authoritative: true,
      scope: 'native',
      heartbeat_age_s: 4,
      stale_after_s: 600,
    };
    const data = { key: ANCHOR_PROJECT, state: 'live', epoch: 3, head, liveness, evidence: null };
    const reply = (value: object) => ({
      missing: false,
      exitCode: 0,
      stdout: JSON.stringify(value),
      stderr: '',
    });
    const runner = vi.spyOn(mbx, 'runnerOf');
    // A shared MCP process can see the very same provider ID for a lead
    // and for its child. Neither this ID nor an agent label proves the caller.
    const session = { cli: 'claude', session_id: 'private-reader-id' };
    runner.mockReturnValue(async () => reply({ ...data, liveness: { ...liveness, session } }));
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', session.session_id);
    vi.stubEnv('CODEX_THREAD_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    const shared = await readResumeLead(root);
    expect(shared.leadTransfer).toEqual({
      authorized: false,
      reason: expect.stringContaining('lead@local'),
      next: 'Unverified. See roots[].note.',
      reviewHoldsOn: ['T9001'],
    });
    expect(shared.leadTransfer.reason).toContain('cannot assume');
    expect(shared.incumbent).not.toHaveProperty('readerIsIncumbent');
    expect(JSON.stringify(shared)).not.toContain(session.session_id);
    for (const role of ['lead', 'subagent', 'worker']) {
      vi.stubEnv('CLEO_AGENT_ROLE', role);
      vi.stubEnv('CLEO_AGENT_ID', role);
      const peer = await readResumeLead(root);
      expect(peer.leadTransfer).toEqual(shared.leadTransfer);
      expect(peer.recheckCursor).toBe(shared.recheckCursor);
    }
    const check = async (value: object, live = false) => {
      runner.mockReturnValue(async () => reply(value));
      const board = await readResumeLead(root);
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.leadTransfer.reason).toContain(live ? 'live incumbent' : 'cannot assume');
      if (!live) expect(board.leadTransfer.reason).not.toContain('@');
      // The state comes before the action it qualifies (T15717).
      expect(Object.keys(board).slice(0, 4)).toEqual([
        'handoffState',
        'leadTransfer',
        'authority',
        'handoff',
      ]);
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      return board.recheckCursor;
    };
    const current = await check(data, true);
    expect(current).toBeTruthy();
    expect(await check({ ...data, liveness: { ...liveness, heartbeat_age_s: 5 } }, true)).toBe(
      current,
    );
    expect(await check({ ...data, epoch: 4 }, true)).not.toBe(current);
    expect(await check({ ...data, head: { ...head, agent: 'other' } }, true)).not.toBe(current);
    expect(await check({ ...data, liveness: { ...liveness, authoritative: false } })).toBeNull();
    expect(await check({ ...data, liveness: { ...liveness, heartbeat_age_s: null } })).toBeNull();
    expect(await check({ ...data, liveness: { ...liveness, heartbeat_age_s: 600 } })).toBeNull();
    expect(await check({ ...data, liveness: { ...liveness, scope: 'peer' } })).toBeNull();
    expect(await check({ ...data, key: 'other-project' })).toBeNull();
    const absent = await check({ ...data, state: 'none', epoch: 0, head: null, liveness: null });
    expect(absent).toBeTruthy();
    expect(absent).not.toBe(current);
    const skipped = await readResumeLead(root, false);
    expect(skipped.incumbent).toMatchObject({ check: 'AgentMBX', state: 'skipped' });
    expect(Object.keys(skipped).slice(0, 4)).toEqual([
      'handoffState',
      'leadTransfer',
      'authority',
      'handoff',
    ]);
    expect(skipped.open).toEqual(shared.open);
    expect(skipped.leadTransfer).toMatchObject({
      authorized: false,
      reason: expect.stringContaining('cannot assume'),
    });
    expect(skipped.leadTransfer.reason).toContain('AgentMBX');
    expect(skipped.leadTransfer.reason).not.toContain('project');
    expect(skipped.recheckCursor).not.toBe(absent);

    // A second copy of a long address must yield to the saved note and its recheck cursor.
    const longHead = { ...head, agent: 'a'.repeat(128), host: 'b'.repeat(128) };
    runner.mockReturnValue(async () => reply({ ...data, head: longHead }));
    const named = await readResumeLead(root);
    expect(named.leadTransfer.reason).toContain(`${longHead.agent}@${longHead.host}`);
    // Measure from the incumbent and evidence alone. The optional worker
    // lookup would otherwise absorb the padding before the repeated name.
    const required = {
      ...named,
      localOrca: undefined,
      cloud: undefined,
      checkpointAge: undefined,
    };
    const hold = 'Hold ' + 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(required)) + 80);
    getNativeTasksDb(root)!
      .prepare("UPDATE tasks_tasks SET notes_json = ? WHERE id='T9001'")
      .run(JSON.stringify([hold]));
    const full = await readResumeLead(root);
    expect(full.incumbent).toMatchObject({ head: longHead });
    expect(full.leadTransfer.reason).not.toContain('@');
    expect(full.leadTransfer.authorized).toBe(false);
    expect(full.roots[0]?.note).toBe(hold);
    expect(full.recheckCursor).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(8192);
  });

  it('T15426 honors disabled MBX without launching the configured binary', async () => {
    const bin = join(root, 'probe');
    const marker = join(root, 'probe-started');
    writeFileSync(bin, '#!/bin/sh\n: > "$0-started"\n', { mode: 0o700 });
    vi.stubEnv('CLEO_AGENTMBX_BIN', bin);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    const result = await readResumeLead(root);
    expect(existsSync(marker)).toBe(false);
    expect(result.incumbent).toEqual({ check: 'AgentMBX', state: 'unknown', reason: 'disabled' });
    expect(result.leadTransfer.authorized).toBe(false);
    expect(result.leadTransfer.reason).toContain('AgentMBX');
  });

  it('T15426 T15572 labels an absent binary through the default lead reader', async () => {
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    vi.stubEnv('CLEO_AGENTMBX_BIN', join(root, 'missing-agentmbx'));
    const result = await readResumeLead(root);
    expect(result.incumbent).toEqual({
      check: 'AgentMBX',
      state: 'unknown',
      reason: 'unavailable',
    });
    expect(result.leadTransfer.authorized).toBe(false);
    expect(result.recheckCursor).toBeNull();
  });

  it('T15426 matches the portable identity, redacts raw MBX fields and rechecks the epoch', async () => {
    const { observeLead } = await import('../resume-lead.js');
    const head = {
      agent: 'lead',
      host: 'local',
      exp: FUTURE,
      kind: 'owner',
      authority: 'owner',
      id: 'PRIVATE',
    };
    const liveness = {
      state: 'active',
      authoritative: true,
      scope: 'native',
      heartbeat_age_s: 5,
      stale_after_s: 600,
      generation: 'PRIVATE',
      session: 'PRIVATE',
    };
    const data = {
      key: ANCHOR_PROJECT,
      project: '/other-worktree',
      state: 'live',
      epoch: 3,
      head,
      liveness,
      evidence: null,
      reason: 'PRIVATE',
    };
    const reply = (raw: unknown) => ({
      missing: false,
      exitCode: 0,
      stdout: JSON.stringify(raw),
      stderr: 'PRIVATE',
    });
    const run = vi
      .fn()
      .mockResolvedValueOnce(reply(data))
      .mockResolvedValueOnce(
        reply({
          ...data,
          epoch: 4,
          liveness: { ...liveness, scope: 'peer', authoritative: false },
        }),
      );
    const first = await observeLead(root, ANCHOR_PROJECT, run);
    expect(first).toMatchObject({
      epoch: 3,
      state: 'live',
      head: { agent: 'lead', host: 'local', exp: FUTURE },
      liveness: { authoritative: true },
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(['lead', 'state', '--project', root, '--json'], {
      timeoutMs: 1500,
    });
    expect(JSON.stringify(first)).not.toContain('PRIVATE');
    expect(
      await observeLead(root, ANCHOR_PROJECT, async () =>
        reply({ ...data, head: { ...head, kind: 'revoke' } }),
      ),
    ).toEqual({ state: 'unknown', reason: 'inconsistent' });
    expect(await observeLead(root, ANCHOR_PROJECT, run)).toMatchObject({
      epoch: 4,
      liveness: { scope: 'peer', authoritative: false },
    });
    for (const changed of [
      { key: 'other' },
      { head: null },
      { evidence: 'unverified' },
      { epoch: -1 },
      { liveness: null },
      { liveness: { ...liveness, heartbeat_age_s: 601 } },
      { head: { ...head, exp: AT } },
      { state: 'broken' },
    ]) {
      expect(
        (await observeLead(root, ANCHOR_PROJECT, async () => reply({ ...data, ...changed }))).state,
      ).toBe('unknown');
    }
    expect(
      await observeLead(root, ANCHOR_PROJECT, async () => ({ ...reply(data), exitCode: null })),
    ).toMatchObject({ state: 'unknown', reason: 'timeout' });
    expect(
      await observeLead(root, ANCHOR_PROJECT, async () => ({ ...reply(data), missing: true })),
    ).toMatchObject({ state: 'unknown', reason: 'unavailable' });
    // A restored project has the same ID but a new local MBX store. Its
    // empty seat cannot contradict a live incumbent on the original device.
    const empty = { ...data, state: 'none', epoch: 0, liveness: null, head: null };
    expect(await observeLead(root, ANCHOR_PROJECT, async () => reply(empty))).toEqual({
      state: 'unknown',
      reason: 'no-local-record',
      reportedState: 'none',
    });
    for (const changed of [{ epoch: 3 }, { liveness }, { evidence: 'lease-lost' }]) {
      expect(
        await observeLead(root, ANCHOR_PROJECT, async () => reply({ ...empty, ...changed })),
      ).toEqual({ state: 'unknown', reason: 'inconsistent' });
    }
    expect(
      (
        await observeLead(root, ANCHOR_PROJECT, async () =>
          reply({
            ...data,
            state: 'stale',
            liveness: { ...liveness, state: 'stale' },
            evidence: 'lease-lost',
          }),
        )
      ).state,
    ).toBe('stale');
    expect((await observeLead(root, null, run)).state).toBe('unknown');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('recovers the declared task note outside the page without a session end (T15339)', async () => {
    // A shared reference must expose the note once, only in the continuation.
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9001'] }));
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const write = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    write.run(JSON.stringify(['unrelated source note']), 'T9007');
    const history = Array.from({ length: 70 }, () => 'old work '.repeat(90));
    const stamp = '2026-12-20 23:15:10 UTC: ';
    write.run(JSON.stringify([...history, stamp + 'Recheck PR #42 after CI.']), 'T9001');
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();

    const summary = await computeResumeSummary(root);
    const { board } = await computeFittedResumeBoard(root, {
      limit: 1,
      state: 'ready',
      prs: false,
      mbx: false,
    });
    expect(board.tasks.items.map((item) => item.id)).not.toContain('T9001');
    expect(board.summary?.projectAnchors).toEqual(summary.projectAnchors);
    expect(summary.projectAnchors).toMatchObject({
      authority: 'unassessed',
      conflicts: 'unassessed',
      continuation: {
        reference: { id: 'T9001' },
        latestNote: {
          source: 'note',
          at: '2026-12-20T23:15:10.000Z',
          text: 'Recheck PR #42 after CI.',
          ref: 'T9001',
        },
      },
    });
    const payload = JSON.stringify(summary);
    expect(payload.match(/Recheck PR #42/g)).toHaveLength(1);
    expect(payload).not.toMatch(/old work|unrelated source note/);
  });

  it('keeps anchors usable on empty, malformed and changing note histories (T15339)', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors());
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const write = db.prepare("UPDATE tasks_tasks SET notes_json = ? WHERE id = 'T9001'");
    for (const raw of ['[]', 'invalid', '[null,"  "]']) {
      write.run(raw);
      const { continuation, leadRead } = (await computeResumeSummary(root)).projectAnchors;
      expect(continuation?.status).toBe('resolved');
      expect(leadRead?.transferAuthorized).toBe(false);
      expect(continuation?.latestNote).toBeUndefined();
    }
    write.run(JSON.stringify(['before', 'continued '.repeat(1000), '  ']));
    const { continuation } = (await computeResumeSummary(root)).projectAnchors;
    expect(continuation?.latestNote?.text).toHaveLength(240);
    expect(continuation?.latestNote?.text).toMatch(/^continued .*…$/);
    expect(continuation?.latestNote?.at).toBeNull();
  });

  it('pins secondary root reads without trusting titles or leaking history (T15418)', async () => {
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({
        rootTaskIds: ['T9001', 'T9002', 'T9003', 'T9004', 'T99999'],
      }),
    );
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const write = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    write.run('["Main checkpoint"]', 'T9001');
    const notes = ['Old work', 'Retain this full record. '.repeat(100), '  '];
    write.run(JSON.stringify(notes), 'T9002');
    write.run('[null, " "]', 'T9003');
    write.run('invalid', 'T9004');
    write.run('["Not a root"]', 'T9007');
    db.prepare('UPDATE tasks_tasks SET title = ? WHERE id = ?').run(
      'Unrelated cleo show T123',
      'T9002',
    );
    const { projectAnchors: a } = await computeResumeSummary(root);
    expect(a.continuation?.latestNote?.text).toBe('Main checkpoint');
    expect(a.source?.task?.id).toBe('T9007');
    expect(a.roots.at(-1)?.status).toBe('missing');
    expect(JSON.stringify(a)).not.toMatch(/Old work|Retain this|Not a root/);
    const params = { taskId: 'T9002', recentNotes: 1, beforeNote: 2 };
    expect(a.rootNotes).toEqual({
      mcp: 'cleo_tasks_show',
      items: [
        {
          total: 3,
          params,
          cli: 'cleo show T9002 --recent-notes 1 --before-note 2 --field /data/task/notePage',
        },
      ],
    });
    write.run(JSON.stringify([...notes, 'Newer work']), 'T9002');
    const read = a.rootNotes?.items[0];
    if (!read) throw new Error('missing root note selector');
    const result = await taskShowOperation(root, read.params);
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.task.notePage).toEqual({
      items: [notes[1]],
      total: 4,
      nextBeforeNote: 1,
      newer: { count: 2, params: { taskId: 'T9002', recentNotes: 2, beforeNote: 4 } },
    });
    const refreshed = (await computeResumeSummary(root)).projectAnchors;
    expect(refreshed.rootNotes?.items[0]).toMatchObject({ total: 4, params: { beforeNote: 4 } });
  });

  it('preserves declared root order and only reads nonempty notes on an eight-root board (T15418)', async () => {
    const ids = ['T9006', 'T9000', 'T9001', 'T9007', 'T9002', 'T9003', 'T9004', 'T9005'];
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ids }));
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const set = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    for (const id of ids) set.run(JSON.stringify([`secret-${id} ` + 'payload '.repeat(500)]), id);
    const summary = await computeResumeSummary(root);
    const { board } = await computeFittedResumeBoard(root, { limit: 1, prs: false, mbx: false });
    expect(board.summary?.projectAnchors).toEqual(summary.projectAnchors);
    const reads = summary.projectAnchors.rootNotes?.items;
    expect(reads?.map((r) => r.params.taskId)).toEqual(ids.filter((id) => id !== 'T9001'));
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(8192);
    expect(summary.projectAnchors.continuation?.latestNote?.text).toContain('secret-T9001');
    expect(JSON.stringify(summary).match(/secret-T\d+/g)).toEqual(['secret-T9001']);
    for (const id of ids) set.run('[]', id);
    expect((await computeResumeSummary(root)).projectAnchors.rootNotes).toBeUndefined();
  });

  it('pins the preview to one complete note even after another writer appends (T15344)', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors());
    const accessor = await getTaskAccessor(root);
    const taskId = 'T9001';
    const checkpoint = '2026-12-21 02:21:00 UTC: ' + 'Recheck CI. '.repeat(80) + '\nNext action.';
    const notes = [...Array.from({ length: 70 }, () => 'old decision'), checkpoint, '   '];
    await accessor.upsertSingleTask(task(taskId, { notes }));
    const summary = await computeResumeSummary(root);
    const preview = summary.projectAnchors.continuation?.latestNote;
    const page = { taskId, recentNotes: 1, beforeNote: 71 };
    expect(preview?.fetch).toEqual({
      total: 72,
      cli: 'cleo show T9001 --recent-notes 1 --before-note 71 --field /data/task/notePage',
      mcp: `cleo_tasks_show ${JSON.stringify(page)}`,
    });
    expect(JSON.stringify(summary)).not.toMatch(/old decision|Next action/);
    await accessor.upsertSingleTask(task(taskId, { notes: [...notes, 'Superseding update'] }));
    const result = await taskShowOperation(root, page);
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.task.notePage).toEqual({
      items: [checkpoint],
      total: 73,
      nextBeforeNote: 70,
      newer: { count: 2, params: { taskId, recentNotes: 2, beforeNote: 73 } },
    });
    const newer = result.data.task.notePage?.newer;
    if (!newer) throw new Error('missing forward read');
    const following = await taskShowOperation(root, newer.params);
    if (!following.success) throw new Error(following.error.message);
    expect(following.data.task.notePage).toEqual({
      items: ['   ', 'Superseding update'],
      total: 73,
      nextBeforeNote: 71,
    });
    const refreshed = (await computeResumeSummary(root)).projectAnchors.continuation;
    expect(refreshed?.latestNote?.text).toBe('Superseding update');
    expect(refreshed?.latestNote?.fetch.total).toBe(73);
    expect(refreshed?.latestNote?.fetch.cli).toContain('--before-note 73 ');
  });

  it('reads an old portable declaration after 55 newer workers and physical reopen without a seed', async () => {
    const index = await anchorDocument();
    const receipt = writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ index }));
    const accessor = await getTaskAccessor(root);
    for (let i = 0; i < 55; i++)
      await accessor.upsertSingleSession({
        ...session(`ses_new_worker_${i}`, 'ended'),
        endedAt: `2026-02-${String(1 + Math.floor(i / 24)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00.000Z`,
        handoffJson: JSON.stringify({
          lastTask: `T${20000 + i}`,
          note: 'Historical worker says a different workstream is the whole project.',
        }),
      });
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
    const summary = await computeResumeSummary(root);
    const board = await computeResumeBoard(root, { limit: 1, prs: false, mbx: false });
    expect(board.tasks.items.map((row) => row.id)).not.toContain('T9000');
    expect(board.projectHandoff).toMatchObject({ sessionsRead: 50, truncated: true });
    expect(summary.projectAnchors).toMatchObject({
      status: 'valid',
      projectId: ANCHOR_PROJECT,
      expectedProjectId: ANCHOR_PROJECT,
      file: join(root, '.cleo', 'project.json'),
      sha256: receipt.sha256,
      authority: 'unassessed',
      roots: [
        {
          reference: { kind: 'task', id: 'T9000' },
          status: 'resolved',
          task: { id: 'T9000', title: 'Board epic', status: 'blocked' },
        },
      ],
      index: {
        reference: index,
        status: 'resolved',
        document: { sha256: index.sha256, contentVerified: false },
      },
      continuation: {
        reference: { kind: 'task', id: 'T9001' },
        status: 'resolved',
        task: { claim: { sessionId: 'ses_live', live: true }, liveness: 'unknown' },
      },
      source: {
        reference: { kind: 'task', id: 'T9007' },
        task: {
          lastEvidence: {
            gate: 'implemented',
            atoms: ['commit:aaaaaaa'],
            capturedAt: '2026-12-01T00:00:00.000Z',
          },
        },
      },
    });
    expect(summary.projectAnchors.index?.document?.docUid).toBeTruthy();
    expect(summary.projectAnchors.index?.document?.headVersionUid).toBeTruthy();
    expect(board.summary.projectAnchors).toEqual(summary.projectAnchors);
    expect(
      createHash('sha256')
        .update(await readFile(receipt.file))
        .digest('hex'),
    ).toBe(receipt.sha256);
  });

  it('keeps current task, PR head/stale verdicts and unknown actor liveness above conflicting history', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleSession({
      ...session('ses_old_anchor', 'ended'),
      handoffJson: JSON.stringify({
        lastTask: 'T9007',
        note: 'T9007 is complete; old PR approved and worker alive.',
      }),
    });
    await linkTaskPr(
      root,
      { taskId: 'T9007', prNumber: 77 },
      {
        readPr: async () => ({ headSha: 'b'.repeat(40), state: 'OPEN', ciState: 'pending' }),
      },
      { CLEO_AGENT_ID: 'fixture' },
    );
    await accessor.appendLog({
      action: 'review.verdict',
      taskId: 'T9007',
      actor: 'fixture-reviewer',
      timestamp: AT,
      details: {
        id: 'fixture-old-verdict',
        taskId: 'T9007',
        ac: 'AC1',
        prNumber: 77,
        headSha: 'a'.repeat(40),
        verdict: 'met',
        reason: 'Historical fixture only',
        reviewer: { sessionId: 'ses_fixture_review', agentId: 'fixture-reviewer' },
        createdAt: AT,
      },
    });
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9007', 'T9002'] }));
    const board = await computeResumeBoard(root, { limit: 1, prs: false, mbx: false });
    expect(board.summary.projectAnchors.roots[0]).toMatchObject({
      status: 'resolved',
      task: {
        status: 'proposed',
        liveness: 'unknown',
        claim: null,
        linkedPrs: [
          {
            headSha: 'b'.repeat(40),
            ciState: 'pending',
            staleVerdictCount: 1,
            verdicts: [{ stale: true }],
          },
        ],
      },
    });
    expect(board.summary.projectAnchors.roots[1]).toMatchObject({
      task: {
        stateClass: 'paused',
        claim: { sessionId: 'ses_gone', live: false },
        liveness: 'unknown',
      },
    });
    expect(board.summary.totals.all).toBe((await computeResumeSummary(root)).totals.all);
    expect(board.tasks.coverage).toMatchObject({ limit: 1, returned: 1, truncated: true });
    expect(board.tasks.coverage.nextCursor).toBeTruthy();
  });

  it('resolves duplicate task IDs and document slugs only inside the explicit project', async () => {
    const other = await mkdtemp(join(tmpdir(), 'cleo-anchor-other-'));
    try {
      await mkdir(join(other, '.cleo'), { recursive: true });
      await writeFile(
        join(other, '.cleo', 'project.json'),
        formatProjectManifest({
          schemaVersion: 1,
          id: 'resume-anchor-project-b',
          name: 'Other fixture',
        }),
      );
      await (await getTaskAccessor(other)).upsertSingleTask(
        task('T9000', { title: 'Foreign root' }),
      );
      await anchorDocument(other, '# Foreign index\n');
      await (await getBrainAccessor(other)).addDecision({
        id: 'D8124',
        type: 'process',
        decision: 'Foreign rule',
        rationale: 'Foreign fixture',
        confidence: 'high',
        outcome: 'success',
        sourceConfidence: 'owner',
        verified: true,
      });
      await (await getBrainAccessor(root)).addDecision({
        id: 'D8124',
        type: 'process',
        decision: 'Local proposal',
        rationale: 'Local fixture',
        confidence: 'low',
        outcome: 'pending',
        sourceConfidence: 'agent',
        verified: false,
      });
      const index = await anchorDocument();
      writeProjectResumeAnchors(
        root,
        ANCHOR_PROJECT,
        anchors({ index, source: { kind: 'decision', id: 'D8124' } }),
      );
      vi.stubEnv('CLEO_ROOT', other);
      const result = (await computeResumeSummary(root)).projectAnchors;
      expect(result).toMatchObject({
        projectId: ANCHOR_PROJECT,
        roots: [{ task: { title: 'Board epic' } }],
        index: { status: 'resolved', document: { sha256: index.sha256 } },
        source: {
          status: 'resolved',
          decision: { outcome: 'pending', sourceConfidence: 'agent', verified: false },
        },
      });
      expect(JSON.stringify(result)).not.toContain('Foreign root');
    } finally {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      await rm(other, { recursive: true, force: true });
    }
  });

  it('discloses an absent declaration with the exact readable manifest hash', async () => {
    const raw = await readFile(join(root, '.cleo', 'project.json'));
    expect((await computeResumeSummary(root)).projectAnchors).toMatchObject({
      status: 'absent',
      projectId: ANCHOR_PROJECT,
      sha256: createHash('sha256').update(raw).digest('hex'),
      roots: [],
      authority: 'unassessed',
    });
  });

  it('discloses a missing manifest without selecting recent handoffs as anchors', async () => {
    await rm(join(root, '.cleo', 'project.json'));
    const { projectAnchors } = await computeResumeSummary(root);
    expect(projectAnchors.leadRead).toBeUndefined();
    expect(projectAnchors).toMatchObject({
      status: 'absent',
      sha256: null,
      roots: [],
    });
  });

  it.each([
    ['malformed', { ...anchors(), rootTaskIds: ['../../foreign'] }],
    ['unsupported', { ...anchors(), schemaVersion: 2 }],
    ['foreign', { ...anchors(), projectId: 'resume-anchor-project-b' }],
  ])('preserves the distinct %s declaration diagnostic and exact source bytes', async (status, declaration) => {
    const raw = formatProjectManifest({
      schemaVersion: 1,
      id: ANCHOR_PROJECT,
      name: 'Resume fixture',
      resumeAnchors: declaration,
    });
    await writeFile(join(root, '.cleo', 'project.json'), raw);
    const { projectAnchors } = await computeResumeSummary(root);
    expect(projectAnchors.leadRead).toBeUndefined();
    expect(projectAnchors).toMatchObject({
      status,
      roots: [],
      sha256: createHash('sha256').update(raw).digest('hex'),
      authority: 'unassessed',
    });
  });

  it('reports unavailable manifest reads without hiding the whole board', async () => {
    await rm(join(root, '.cleo', 'project.json'));
    await mkdir(join(root, '.cleo', 'project.json'));
    const summary = await computeResumeSummary(root);
    expect(summary.projectAnchors).toMatchObject({
      status: 'unavailable',
      sha256: null,
      roots: [],
    });
    expect(summary.projectAnchors.reason).toBeTruthy();
    expect(summary.totals.all).toBeGreaterThan(FILLER);
  });

  it('names missing task, index and decision references without borrowing another source', async () => {
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({
        rootTaskIds: ['T99999'],
        index: { kind: 'document', slug: 'missing-index', sha256: '0'.repeat(64) },
        source: { kind: 'decision', id: 'D99999' },
      }),
    );
    expect((await computeResumeSummary(root)).projectAnchors).toMatchObject({
      status: 'valid',
      roots: [{ status: 'missing' }],
      index: { status: 'missing' },
      source: { status: 'missing' },
      authority: 'unassessed',
    });
  });

  it('distinguishes a document hash mismatch and retains actual UID/head/hash provenance', async () => {
    const index = await anchorDocument();
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({ index: { ...index, sha256: '0'.repeat(64) } }),
    );
    const result = (await computeResumeSummary(root)).projectAnchors.index;
    expect(result).toMatchObject({
      reference: { ...index, sha256: '0'.repeat(64) },
      status: 'mismatched',
      document: { sha256: index.sha256, contentVerified: false },
    });
    expect(result?.document?.docUid).toBeTruthy();
    expect(result?.document?.headVersionUid).toBeTruthy();
  });

  it('retains an actual decision source confidence and verification without granting authority', async () => {
    await (await getBrainAccessor(root)).addDecision({
      id: 'D8123',
      type: 'process',
      decision: 'Owner titled source is an agent proposal',
      rationale: 'Synthetic provenance control',
      confidence: 'medium',
      outcome: 'pending',
      sourceConfidence: 'agent',
      verified: false,
    });
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({ source: { kind: 'decision', id: 'D8123' } }),
    );
    const result = (await computeResumeSummary(root)).projectAnchors;
    expect(result).toMatchObject({
      authority: 'unassessed',
      conflicts: 'unassessed',
      source: {
        status: 'resolved',
        decision: { id: 'D8123', sourceConfidence: 'agent', verified: false, outcome: 'pending' },
      },
    });
    expect(JSON.stringify(result)).not.toContain('Owner titled source');
  });
});
