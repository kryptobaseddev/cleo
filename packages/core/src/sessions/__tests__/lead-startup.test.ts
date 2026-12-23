/** Cold lead context must survive zero tool calls and late changes (T15596). */
import { describe, expect, it, vi } from 'vitest';
import { createLeadStartup } from '../lead-startup.js';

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
