/** Cold lead context must survive zero tool calls and late changes (T15596). */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatProjectManifest } from '@cleocode/paths';
import { describe, expect, it, vi } from 'vitest';
import { createLeadStartup, readLeadStartup } from '../lead-startup.js';

const project = { projectRoot: '/fixture', projectId: 'one' };
const cursor = 'lead.' + 'x'.repeat(43);
const query = { lead: true, prs: true };
const status = {
  authority: 'evidence-only',
  projectId: project.projectId,
  leadTransfer: { authorized: false },
  incumbent: {
    state: 'live',
    head: { agent: 'lead', host: 'box' },
    liveness: { scope: 'native', authoritative: true, heartbeat_age_s: 4 },
  },
  prCheck: { state: 'live', open: 1, savedQueue: 'matches' },
  actionPrStatus: 'open',
};
const full = {
  ...status,
  anchors: 'valid',
  source: 'resolved',
  index: 'resolved',
  withheldRead: 'cleo_tasks_show taskId=id, recentNotes=1, beforeNote.',
  continuation: 'T1',
  open: { ready: 4, blocked: 1 },
  handoff: {
    success: true,
    data: {
      savedNextAction: 'Review #81',
      blockers: ['Hold receipt Δ-337'],
      sourceTaskIds: ['T1', 'T2'],
    },
  },
  roots: [
    { id: 'T1', status: 'resolved', beforeNote: 1, total: 1, note: 'Check the owner record' },
    { id: 'T2', status: 'resolved', beforeNote: 1, total: 1, note: 'Review #81 before #33' },
    {
      id: 'T3',
      status: 'resolved',
      beforeNote: 1,
      total: 1,
      note: 'STOP. Newer hold "F42".\nDo not promote.',
    },
  ],
  openPrHeads: [{ number: 81, headRefOid: 'c'.repeat(40) }],
  recheckCursor: cursor,
};

const ok = (data: object) => ({ success: true, data });
const stale = { success: false, error: { codeName: 'E_CURSOR_STALE' } };

describe('lead startup host', () => {
  it('keeps project goal progress and refuses inconsistent proof without losing the holds', async () => {
    const goal = {
      goal: 'release',
      status: 'budget_limited',
      runId: 'project-run',
      proven: 1,
      total: 2,
      counts: { pass: 1, fail: 1 },
      byCriterion: { C1: 'pass', C2: 'fail' },
      updatedAt: 12,
      next: { id: 'C2', status: 'fail' },
      read: 'cleo goal status',
    };
    const read = (value: object) =>
      createLeadStartup(async () => ok({ ...full, goal: value }))(project);
    expect((await read(goal)).board?.goal).toEqual(goal);
    const edited = { ...goal, planChange: { plan: 'release-plan', to: 'v2', next: 'Tag it' } };
    expect((await read(edited)).board?.goal).toEqual(edited);
    const quiet = { ...goal, status: 'running', stalledSince: 11 };
    expect((await read(quiet)).board?.goal).toEqual(quiet);
    const byHand = { ...goal, status: 'not-driven' };
    expect((await read(byHand)).board?.goal).toEqual(byHand);
    const gone = {
      ...goal,
      status: 'files-missing',
      selection: 'latest-open',
      line: `OWNER GOAL Release | release | 1/2 | stored, files missing, nobody drives it | cleo goal resume release${' | more'.repeat(60)}`,
    };
    expect((await read(gone)).board?.goal).toEqual(gone);
    const marker = { status: 'files-missing', line: gone.line, read: 'cleo goal status' };
    const crowded = await read(marker);
    expect(crowded.board?.goal).toEqual(marker);
    expect(crowded.incomplete).toContain('goal');
    expect(crowded.board?.roots).toEqual(full.roots);
    expect((await read({ status: 'none' })).incomplete).not.toContain('goal');
    for (const bad of [
      { ...goal, total: 1 },
      { ...goal, byCriterion: { C1: 'pass' } },
      { ...goal, byCriterion: { C1: 'fail', C2: 'pass' } },
      { ...goal, byCriterion: { C1: 'fail', C2: 'fail' } },
      { ...goal, read: 'run' },
      { ...goal, counts: undefined },
      { status: 'withheld', read: 'cleo goal status' },
      { ...goal, runId: 'x'.repeat(400) },
      { ...goal, line: 'x'.repeat(800) },
    ]) {
      const result = await read(bad);
      expect(result.board?.goal).toEqual({ status: 'unknown', read: 'cleo goal status' });
      expect(result.incomplete).toContain('goal');
      expect(result.board?.roots).toEqual(full.roots);
      expect(result.transferAuthorized).toBe(false);
    }
  });
  it('T15865 retains only an exact first-page command while flagging missing revisions', async () => {
    const command = 'cleo session board --lead --cursor heads.0.' + 'a'.repeat(43);
    for (const headsRead of [command, command + ' extra']) {
      const response = ok({
        ...full,
        openPrHeads: undefined,
        prCheck: { ...status.prCheck, headsOmitted: true },
        headsRead,
      });
      const result = await createLeadStartup(async () => response)(project);
      expect(result.incomplete).toContain('PR heads');
      expect(result.board?.headsRead).toBe(headsRead === command ? command : undefined);
      expect(result.board?.roots).toEqual(full.roots);
      expect(result.transferAuthorized).toBe(false);
    }
  });

  const counts = { active: 2, waiting: 1, historical: 0, unknown: 0, unregistered: 0 };
  const lookup = {
    cli: 'cleo session board --workers',
    mcp: 'cleo_session_board',
    params: { workers: true },
  };

  it('T15666 keeps a bounded sync line through host startup and drops malformed text', async () => {
    const line = 'Sync disabled. Last transfer unknown. Check cleo cloud status.';
    for (const cloud of [line, line.repeat(3), line + '\nnext']) {
      const start = createLeadStartup(async () => ok({ ...full, cloud }));
      const result = await start(project);
      expect(result.board?.cloud).toBe(cloud === line ? line : undefined);
      expect(result.board?.roots[2]?.note).toBe(full.roots[2]!.note);
    }
  });

  it('T15881 refreshes cloud age on unchanged reads and drops missing or malformed evidence', async () => {
    const at = Date.now() - 60_000;
    const read = vi.fn(async (_root: string, params: { cursor?: string }) => {
      const cloud = `Restore unverified. Last transfer ${Math.floor((Date.now() - at) / 60_000)}m ago.`;
      return ok(params.cursor ? { ...status, unchanged: true, cloud } : { ...full, cloud });
    });
    const start = createLeadStartup(read);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect((await start(project)).board?.cloud).toContain('1m ago');
      vi.setSystemTime(at + 61 * 60_000);
      const next = await start(project);
      expect(next.board?.cloud).toContain('61m ago');
      expect(next.board?.roots[2]?.note).toBe(full.roots[2]!.note);
      expect(next.transferAuthorized).toBe(false);
      expect(read).toHaveBeenLastCalledWith(project.projectRoot, { ...query, cursor });
      for (const cloud of [undefined, 'invalid\nvalue']) {
        read.mockResolvedValueOnce(ok({ ...status, unchanged: true, cloud }));
        const result = await start(project);
        expect(result.board?.cloud).toBeUndefined();
        expect(result.board?.roots[2]?.note).toBe(full.roots[2]!.note);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('T15798 retains bounded child IDs and refuses to reuse partial or malformed reports', async () => {
    const valid = { ids: ['T12'] };
    for (const reviewChildTasks of [valid, { ...valid, more: true }, { ids: ['private text'] }]) {
      const read = vi.fn().mockResolvedValue(ok({ ...full, reviewChildTasks }));
      const start = createLeadStartup(read);
      const result = await start(project);
      expect(result.board?.roots[2]?.note).toBe(full.roots[2]!.note);
      expect(JSON.stringify(result)).not.toContain('private text');
      expect(result.incomplete.includes('child task updates')).toBe(reviewChildTasks !== valid);
      if (reviewChildTasks === valid)
        expect(result.board).toHaveProperty('reviewChildTasks', valid);
      await start(project);
      expect(read).toHaveBeenNthCalledWith(
        2,
        project.projectRoot,
        reviewChildTasks === valid ? { ...query, cursor } : query,
      );
    }
  });

  it('T15872 keeps the open decision read but never an arbitrary command', async () => {
    const pendingQuestions = { count: 1, read: 'cleo ask show D123' };
    const read = () => createLeadStartup(async () => ok({ ...full, pendingQuestions }))(project);
    expect((await read()).board).toMatchObject({ pendingQuestions });
    pendingQuestions.read = 'cleo ask show D123 && private';
    const refused = await read();
    expect(refused.incomplete).toContain('owner questions');
    expect(JSON.stringify(refused)).not.toContain('private');
  });

  it('T16089 keeps what changed since the save but never an arbitrary command', async () => {
    const row = { id: 'D2', supersededBy: 'D3', read: 'cleo memory decision-get D3' };
    const changedSinceSave = { count: 1, items: [row] };
    const read = () => createLeadStartup(async () => ok({ ...full, changedSinceSave }))(project);
    expect((await read()).board).toMatchObject({ changedSinceSave });
    row.read = 'cleo memory decision-get D3 && private';
    const refused = await read();
    expect(refused.incomplete).toContain('decision changes');
    expect(JSON.stringify(refused)).not.toContain('private');
  });

  it('T16164 keeps the saves named beside the handoff but never an arbitrary command', async () => {
    const named = (n: number) => ({
      author: 'lead (ses_1)',
      at: '2026-12-28T00:25:35.000Z',
      text: 'Merge #81',
      read: `cleo show T1 --recent-notes 1 --before-note ${n} --field /data/task/notePage`,
    });
    const labels = {
      unverified: true,
      lastVerified: { ...named(1), blockers: 15, firstBlockers: ['B01'] },
      unverifiedSave: named(3),
    };
    const read = () => createLeadStartup(async () => ok({ ...full, ...labels }))(project);
    expect((await read()).board).toMatchObject(labels);
    labels.unverifiedSave.read += ' && private';
    const refused = await read();
    expect(refused.board).toMatchObject({ lastVerified: labels.lastVerified, roots: full.roots });
    expect(JSON.stringify(refused)).not.toContain('private');
  });

  it('T15763 retains local counts on a verified cursor and discards them on replacement', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        ok({ ...full, localOrca: lookup, governed: { ...counts, command: 'private' } }),
      )
      .mockResolvedValueOnce(ok({ ...status, unchanged: true }))
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(ok(full));
    const start = createLeadStartup(read);
    for (let i = 0; i < 2; i++) {
      const result = await start(project);
      expect(result.board).toHaveProperty('governed', counts);
      expect(result.incomplete).not.toContain('governed runs');
      expect(JSON.stringify(result)).not.toContain('private');
    }
    expect((await start(project)).board).not.toHaveProperty('governed');
  });

  it('T15763 preserves STOPs and reports malformed or incomplete local readings', async () => {
    for (const governed of [
      { ...counts, active: -1 },
      { ...counts, gaps: ['private'] },
      { ...counts, unregistered: 4 },
      { ...counts, unknown: 1 },
      { ...counts, gaps: ['duplicate-runner'] },
      { ...counts, unregistered: 1 },
    ]) {
      const read = vi.fn().mockResolvedValue(ok({ ...full, localOrca: lookup, governed }));
      const start = createLeadStartup(read);
      const result = await start(project);
      expect(result.incomplete).toContain('governed runs');
      expect(result.board?.roots[2]?.note).toBe(full.roots[2]!.note);
      expect(JSON.stringify(result)).not.toContain('private');
      expect(result.transferAuthorized).toBe(false);
      await start(project);
      expect(read).toHaveBeenLastCalledWith(project.projectRoot, query);
    }
  });
  it('T15635 keeps the worker lookup on a cursor hit and removes it on replacement', async () => {
    const localOrca = {
      cli: 'cleo session board --workers',
      mcp: 'cleo_session_board',
      params: { workers: true },
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(ok({ ...full, localOrca, diagnostic: 'private' }))
      .mockResolvedValueOnce(ok({ ...status, unchanged: true }))
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(ok(full));
    const startup = createLeadStartup(read);
    for (let readNumber = 0; readNumber < 2; readNumber++) {
      const result = await startup(project);
      expect(result.board).toHaveProperty('localOrca', localOrca);
      expect(result.board).not.toHaveProperty('diagnostic');
      expect(result.transferAuthorized).toBe(false);
    }
    expect((await startup(project)).board).not.toHaveProperty('localOrca');
  });

  it('T15635 keeps merged PR evidence and every hold separate from an action after cursor expiry', async () => {
    const historicalBlockers = ['Keep release on hold', 'Check packet Δ'];
    const head = { number: 33, headRefOid: 'd'.repeat(40), linkedRoot: 'T2' };
    const merged = {
      ...full,
      handoff: { success: false, error: { message: 'PR head not open.' } },
      actionPrStatus: 'merged',
      next: 'cleo session board',
      mcp: 'cleo_session_board',
      historicalBlockers,
      openPrHeads: [{ ...head, diagnostic: 'private' }],
      recheckCursor: null,
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(ok(full))
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(ok(merged))
      .mockResolvedValueOnce(ok({ ...merged, historicalBlockers: [null] }));
    const startup = createLeadStartup(read);
    await startup(project);
    const result = await startup(project);
    expect(result.board).toMatchObject({
      historicalBlockers,
      next: 'cleo session board',
      mcp: 'cleo_session_board',
      handoff: { success: false },
    });
    expect(result.board?.openPrHeads).toEqual([head]);
    expect(result.board?.roots).toEqual(full.roots);
    expect(result.incomplete).toEqual(expect.arrayContaining(['handoff', 'cursor']));
    expect(result.transferAuthorized).toBe(false);
    expect(JSON.stringify(result)).not.toContain('savedNextAction');
    expect((await startup(project)).board).toBeNull();
    expect(read.mock.calls[3]?.[1]).toEqual(query);
  });

  it.each(['T1', 'T404'])('T15635 refuses a link to an ineligible root %s', async (linkedRoot) => {
    const data = { ...full, openPrHeads: [{ ...full.openPrHeads[0], linkedRoot }] };
    const result = await createLeadStartup(async () => ok(data))(project);
    expect(result.board).toBeNull();
    expect(result.transferAuthorized).toBe(false);
  });

  it('T15635 rejects a substituted worker command without hiding other evidence', async () => {
    const data = {
      ...full,
      localOrca: {
        cli: 'unexpected command',
        mcp: 'cleo_session_board',
        params: { workers: true },
      },
    };
    const result = await createLeadStartup(async () => ok(data))(project);
    expect(result.board?.roots).toEqual(full.roots);
    expect(result.board?.localOrca).toBeUndefined();
    expect(result.transferAuthorized).toBe(false);
  });

  it('T15643 keeps registered jobs and reports the ones the board left out', async () => {
    const jobs = {
      available: true,
      items: [
        { id: 'job_2', status: 'live', needsRearm: false },
        { id: 'job_1', kind: 'watcher', status: 'gone', needsRearm: true, rearmCommand: './watch' },
      ],
      omitted: 0,
      cli: 'cleo session job list',
    };
    const start = (fields: object) =>
      createLeadStartup(async () => ok({ ...full, ...fields }))(project);
    const whole = await start({ harnessJobs: jobs });
    expect(whole.board?.harnessJobs).toEqual(jobs);
    expect(whole.incomplete).toEqual([]);
    const next = '3 jobs: cleo session job list';
    for (const fields of [
      { harnessJobs: { ...jobs, omitted: 2 } },
      { harnessJobs: { ...jobs, available: false, items: [] } },
      { harnessJobs: { unexpected: 'shape' } },
      { next },
    ]) {
      const result = await start(fields);
      expect(result.incomplete, JSON.stringify(fields)).toEqual(['jobs']);
      expect(result.board?.roots).toEqual(full.roots);
    }
    expect((await start({ next })).board?.next).toBe(next);
  });

  it('names only a declared unresolved index as a gap', async () => {
    for (const index of [undefined, 'resolved', 'missing']) {
      const result = await createLeadStartup(async () => ok({ ...full, index }))(project);
      expect(result.incomplete).toEqual(index === 'missing' ? ['index'] : []);
    }
  });

  it('keeps a live incumbent and the failure reason when there are no declared anchors', async () => {
    const partial = {
      ...status,
      anchors: 'absent',
      open: { ready: 1 },
      continuation: null,
      roots: [],
      handoff: { success: false, error: { message: 'Incomplete evidence.' } },
      recheckCursor: null,
      withheldRead: full.withheldRead,
    };
    const result = await createLeadStartup(async () => ok(partial))(project);
    const { recheckCursor: _, ...evidence } = partial;
    expect(result.board).toEqual(evidence);
    expect(result.incomplete).toContain('cursor');
    expect(result.incomplete).toEqual(
      expect.arrayContaining(['anchors', 'source', 'roots', 'continuation', 'handoff']),
    );
    expect(result.transferAuthorized).toBe(false);
  });

  it('names a missing queue comparison even with a complete live listing', async () => {
    const data = { ...full, prCheck: { ...full.prCheck, savedQueue: 'unknown' } };
    const result = await createLeadStartup(async () => ok(data))(project);
    expect(result.incomplete).toEqual(['unknown PR queue']);
    expect(result.transferAuthorized).toBe(false);
  });

  it('distinguishes an unreadable note from a root with no notes', async () => {
    for (const unreadable of [true, false]) {
      const roots = [...full.roots, { id: 'T4', status: 'resolved', unreadable }];
      const result = await createLeadStartup(async () => ok({ ...full, roots }))(project);
      expect(result.incomplete.includes('notes')).toBe(unreadable);
    }
  });

  it('reads the actual store from a linked worktree and a host-selected CLEO_ROOT', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cleo-linked-start-'));
    const main = join(base, 'main');
    const linked = join(base, 'linked');
    const meta = join(main, '.git', 'worktrees', 'linked');
    const id = 'startup-anchor-project';
    try {
      for (const key of [
        'CLEO_DIR',
        'CLEO_ROOT',
        'CLEO_PROJECT_ROOT',
        'CLEO_SESSION_ID',
        'CLEO_AGENT_ID',
      ])
        vi.stubEnv(key, undefined);
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
      const external = await import('../resume-lead.js');
      vi.spyOn(external, 'readLeadPrHeads').mockResolvedValue(null);
      await mkdir(join(main, '.cleo', 'backups', 'operational'), { recursive: true });
      await mkdir(meta, { recursive: true });
      await mkdir(linked);
      await writeFile(join(meta, 'commondir'), '../..\n');
      await writeFile(join(meta, 'gitdir'), join(linked, '.git') + '\n');
      await writeFile(join(linked, '.git'), 'gitdir: ' + meta + '\n');
      await writeFile(
        join(main, '.cleo', 'project.json'),
        formatProjectManifest({ schemaVersion: 1, id, name: 'Startup' }),
      );
      await writeFile(join(main, '.cleo', 'project-info.json'), JSON.stringify({ projectId: id }));
      const first = await readLeadStartup(linked);
      vi.stubEnv('CLEO_ROOT', main);
      const second = await readLeadStartup(base);
      for (const result of [first, second]) {
        expect(result?.board).toMatchObject({
          projectId: id,
          anchors: 'absent',
          roots: [],
          handoff: { success: false },
        });
        expect(result?.board?.withheldRead).toContain('cleo_tasks_show');
        expect(result?.incomplete).not.toContain('index');
        expect(result?.transferAuthorized).toBe(false);
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      await rm(base, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  it('preserves exact records, refreshes the observation and sends one scoped cursor on reuse', async () => {
    const fresh = {
      ...status.incumbent,
      liveness: { ...status.incumbent.liveness, heartbeat_age_s: 12 },
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(ok(full))
      .mockResolvedValueOnce(ok({ ...status, unchanged: true, incumbent: fresh }));
    const startup = createLeadStartup(read);
    for (const incumbent of [status.incumbent, fresh]) {
      const result = await startup(project);
      expect(result).toMatchObject({
        transferAuthorized: false,
        board: {
          incumbent,
          roots: full.roots,
          index: full.index,
          withheldRead: full.withheldRead,
          open: full.open,
          handoff: full.handoff,
          openPrHeads: full.openPrHeads,
        },
      });
      expect(JSON.stringify(result)).not.toContain(cursor);
    }
    expect(read.mock.calls).toEqual([
      [project.projectRoot, query],
      [project.projectRoot, { ...query, cursor }],
    ]);
  });

  it('discards a stale hold before one full reread and never revives evidence on an outage', async () => {
    const later = {
      ...full,
      roots: [...full.roots.slice(0, 2), { ...full.roots[2], note: 'New STOP 233' }],
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(ok(full))
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(ok(later))
      .mockRejectedValueOnce(new Error('private diagnostics'))
      .mockResolvedValueOnce(ok({ ...status, unchanged: true }));
    const startup = createLeadStartup(read);
    await startup(project);
    const second = await startup(project);
    expect(second.board?.roots).toEqual(later.roots);
    expect(JSON.stringify(second)).not.toContain('F42');
    for (let i = 0; i < 2; i++) {
      const result = await startup(project);
      expect(result.board).toBeNull();
      expect(result.transferAuthorized).toBe(false);
      expect(JSON.stringify(result)).not.toContain('private diagnostics');
    }
    expect(read.mock.calls.map((x) => x[1])).toEqual([
      query,
      { ...query, cursor },
      query,
      { ...query, cursor },
      query,
    ]);
  });

  it('takes one scoped replacement and drops all obsolete evidence on refusal', async () => {
    const refreshCursor = 'refresh.' + 'x'.repeat(43) + '.' + 'y'.repeat(43);
    const later = {
      ...full,
      roots: [{ ...full.roots[0], note: 'STOP new release' }],
      recheckCursor: null,
      handoff: { success: false },
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(ok({ ...full, refreshCursor }))
      .mockResolvedValueOnce(ok({ ...status, unchanged: true }))
      .mockResolvedValueOnce(ok(later))
      .mockResolvedValueOnce(ok(full));
    const startup = createLeadStartup(read);
    const first = await startup(project);
    expect(JSON.stringify(first)).not.toContain(refreshCursor);
    expect((await startup(project)).board?.roots).toEqual(full.roots);
    const changed = await startup(project);
    expect(changed.transferAuthorized).toBe(false);
    expect(changed.board?.roots).toEqual(later.roots);
    expect(changed.incomplete).toContain('handoff');
    expect(JSON.stringify(changed)).not.toContain('F42');
    await startup(project);
    expect(read.mock.calls.map((call) => call[1])).toEqual([
      query,
      { ...query, cursor: refreshCursor },
      { ...query, cursor: refreshCursor },
      query,
    ]);
  });

  it('does not retry a rejected refresh scope as an unconditional private read', async () => {
    const refreshCursor = 'refresh.' + 'x'.repeat(43) + '.' + 'y'.repeat(43);
    const read = vi
      .fn()
      .mockResolvedValueOnce(ok({ ...full, refreshCursor }))
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(ok(full));
    const startup = createLeadStartup(read);
    await startup(project);
    expect((await startup(project)).board).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('refuses a replacement for a different project and never replays it', async () => {
    const refreshCursor = 'refresh.' + 'x'.repeat(43) + '.' + 'y'.repeat(43);
    const read = vi
      .fn()
      .mockResolvedValueOnce(ok({ ...full, refreshCursor }))
      .mockResolvedValueOnce(ok({ ...full, projectId: 'elsewhere' }))
      .mockResolvedValueOnce(ok(full));
    const startup = createLeadStartup(read);
    await startup(project);
    expect((await startup(project)).board).toBeNull();
    await startup(project);
    expect(read.mock.calls[2]?.[1]).toEqual(query);
  });

  it('never crosses a project or accepts a reply that grants authority', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(ok(full))
      .mockResolvedValueOnce(ok(full))
      .mockResolvedValueOnce(ok({ ...full, leadTransfer: { authorized: true } }));
    const startup = createLeadStartup(read);
    await startup(project);
    expect((await startup({ ...project, projectId: 'two' })).board).toBeNull();
    expect((await startup(project)).board).toBeNull();
    expect(read.mock.calls.map((x) => x[1])).toEqual([query, query, query]);
  });

  it('round-trips a split checkpoint without changing JSON key order or retaining caller edits', async () => {
    const noteParts = { prefix: '{"leadHandoff":', jsonPointer: '/handoff/data', suffix: '}' };
    const parts = {
      ...full,
      roots: [{ ...full.roots[0], note: undefined, noteParts }, ...full.roots.slice(1)],
    };
    const startup = createLeadStartup(
      vi
        .fn()
        .mockResolvedValueOnce(ok(parts))
        .mockResolvedValueOnce(ok({ ...status, unchanged: true })),
    );
    const first = await startup(project);
    first.board?.roots.splice(0);
    const second = await startup(project);
    expect(second.board?.roots).toEqual(parts.roots);
    expect(second.incomplete).toEqual([]);
    expect(JSON.stringify(second.board?.handoff)).toBe(JSON.stringify(full.handoff));
  });

  it('drops a late reply after switching workspaces', async () => {
    const first = Promise.withResolvers<object>();
    const read = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(ok({ ...full, projectId: 'two' }));
    const startup = createLeadStartup(read);
    const pending = startup(project);
    expect((await startup({ projectRoot: '/other', projectId: 'two' })).board?.projectId).toBe(
      'two',
    );
    first.resolve(ok(full));
    expect((await pending).board).toBeNull();
  });

  it.each([
    {
      incumbent: {
        ...status.incumbent,
        liveness: { ...status.incumbent.liveness, authoritative: false },
      },
    },
    { prCheck: { state: 'live', open: 1, savedQueue: 'differs' } },
    { incumbent: { state: 'unknown' }, recheckCursor: null },
    { handoff: { success: false }, leadTransfer: undefined },
    { prCheck: { state: 'unavailable' }, openPrHeads: undefined, recheckCursor: null },
    { prCheck: { state: 'live', open: 1, headsOmitted: true }, openPrHeads: undefined },
    { roots: [{ id: 'T1', status: 'resolved', withheld: true }], recheckCursor: null },
  ])('surfaces incomplete evidence and never transfers on %o', async (fields) => {
    const result = await createLeadStartup(async () => ok({ ...full, ...fields }))(project);
    expect(result.transferAuthorized).toBe(false);
    expect(result.incomplete.length).toBeGreaterThan(0);
    expect(result.board?.roots).toEqual('roots' in fields ? fields.roots : full.roots);
  });
});
