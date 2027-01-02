/**
 * The pure merge engine, case by case (T12344; journal spec §1.7, §2.6, §2.9,
 * §3.6). Convergence across replicas and orders is in `merge-convergence.test.ts`.
 *
 * @task T12344
 */

import { SYNC_SCHEMA_VERSION, SYNC_WRITE_INVARIANTS } from '@cleocode/contracts';
import type { LedgerOp, LedgerValue, LedgerWireValue } from '@cleocode/contracts/ledger';
import { describe, expect, it } from 'vitest';
import { encodeHlc } from '../../hlc.js';
import { applyOp, checkSchemaVersion, MergeEngineError } from '../engine.js';
import { implementedMergeRuleIds, RELEASE_STATUS_GROUP, SYNC_MERGE_RULES } from '../rules.js';
import { mergeSpecFor } from '../spec.js';
import { type MergeContext, type RowState, type TableMergeSpec, UNSEEN_ROW } from '../types.js';

const R1 = '11111111-1111-4111-8111-111111111111';
const R2 = '22222222-2222-4222-8222-222222222222';
const h = (phys: number, replica = R1, ctr = 0): string =>
  encodeHlc({ phys: 1_700_000_000_000 + phys, ctr, replica });

const COLUMNS = [
  'title',
  'priority',
  'status',
  'completed_at',
  'cancelled_at',
  'cancellation_reason',
  'pipeline_stage',
  'verification_json',
  'hits',
  'peak',
];
const TASKS: MergeContext = { table: mergeSpecFor('tasks_tasks', COLUMNS) };
const PLAIN: MergeContext = {
  table: { columns: COLUMNS, counters: { hits: 'sum', peak: 'max' } } satisfies TableMergeSpec,
};
const as = (ctx: MergeContext, actorOp: string): MergeContext => ({ ...ctx, actorOp });

function op(
  o: LedgerOp['o'],
  hlc: string,
  a?: Record<string, LedgerValue>,
  b?: Record<string, LedgerWireValue>,
  fh?: Record<string, string>,
): LedgerOp {
  return {
    t: 'tasks_tasks',
    u: 'uid-1',
    o,
    h: hlc,
    ...(a ? { a } : {}),
    ...(b ? { b } : {}),
    ...(fh ? { fh } : {}),
  };
}

function live(values: Record<string, LedgerWireValue>, hlc: string): RowState {
  const fields: Record<string, { value: LedgerWireValue; hlc: string }> = {};
  for (const [c, v] of Object.entries(values)) fields[c] = { value: v, hlc };
  return { live: true, tombstone: null, fields };
}

const val = (row: RowState, col: string): LedgerWireValue | undefined => row.fields[col]?.value;

/** A status change as the sealer emits it: the whole status group (T13222). */
const grp = (status: string, stamps: Record<string, string> = {}): Record<string, LedgerValue> => ({
  status,
  completed_at: null,
  cancelled_at: null,
  cancellation_reason: null,
  ...stamps,
});

describe('per-field LWW by HLC', () => {
  it('a newer field wins, an older one is skipped, untouched fields stay', () => {
    const row = live({ title: 'a', priority: 'low' }, h(10));
    const out = applyOp(row, op('U', h(20), { title: 'b' }), PLAIN);
    expect(out.status).toBe('applied');
    expect(val(out.next, 'title')).toBe('b');
    expect(val(out.next, 'priority')).toBe('low');
    expect(out.written).toEqual(['title']);

    const older = applyOp(out.next, op('U', h(15), { title: 'c' }), PLAIN);
    expect(older.status).toBe('skipped');
    expect(val(older.next, 'title')).toBe('b');
    expect(older.skipped).toEqual([{ column: 'title', reason: 'older' }]);
  });

  it('per-field HLCs (fh) decide column by column', () => {
    const row = live({ title: 'a', priority: 'low' }, h(10));
    const out = applyOp(
      row,
      op('U', h(30), { title: 'b', priority: 'high' }, undefined, { title: h(5) }),
      PLAIN,
    );
    expect(out.status).toBe('partial');
    expect(val(out.next, 'title')).toBe('a');
    expect(val(out.next, 'priority')).toBe('high');
  });

  it('HLC ties break by replica id, the same way on every replica', () => {
    const row = live({ title: 'a' }, h(10, R2));
    expect(applyOp(row, op('U', h(10, R1), { title: 'x' }), PLAIN).status).toBe('skipped');
    const row1 = live({ title: 'a' }, h(10, R1));
    expect(applyOp(row1, op('U', h(10, R2), { title: 'x' }), PLAIN).status).toBe('applied');
  });

  it('re-applying the same op changes nothing', () => {
    const row = live({ title: 'a' }, h(10));
    const u = op('U', h(20), { title: 'b' });
    const once = applyOp(row, u, PLAIN).next;
    const twice = applyOp(once, u, PLAIN);
    expect(twice.status).toBe('skipped');
    expect(twice.next).toEqual(once);
  });
});

describe('field conflicts are recorded, whichever side wins', () => {
  it('a concurrent divergent edit that wins is recorded as incoming-applied', () => {
    const row = live({ title: 'mine' }, h(10));
    const out = applyOp(row, op('U', h(20, R2), { title: 'theirs' }, { title: 'base' }), PLAIN);
    expect(val(out.next, 'title')).toBe('theirs');
    expect(out.conflicts).toEqual([
      expect.objectContaining({
        kind: 'field',
        columns: ['title'],
        resolution: 'incoming-applied',
      }),
    ]);
  });

  it('a concurrent divergent edit that loses is recorded as incoming-dropped', () => {
    const row = live({ title: 'mine' }, h(30));
    const out = applyOp(row, op('U', h(20, R2), { title: 'theirs' }, { title: 'base' }), PLAIN);
    expect(val(out.next, 'title')).toBe('mine');
    expect(out.conflicts).toEqual([
      expect.objectContaining({ kind: 'field', resolution: 'incoming-dropped' }),
    ]);
  });

  it('a sequential edit (the writer saw the current value) is not a conflict', () => {
    const row = live({ title: 'mine' }, h(10));
    expect(
      applyOp(row, op('U', h(20, R2), { title: 'next' }, { title: 'mine' }), PLAIN).conflicts,
    ).toEqual([]);
  });
});

describe('an op without a before-image replaces nothing silently (T16717)', () => {
  it.each(['I', 'U'] as const)('%s: a differing value is a conflict, whichever side wins', (o) => {
    const conflicts = (at: number, a: Record<string, LedgerValue>) =>
      applyOp(live({ title: 'mine', priority: null }, h(20)), op(o, h(at, R2), a), PLAIN).conflicts;
    expect(conflicts(30, { title: 'theirs' })).toEqual([
      expect.objectContaining({ kind: 'field', resolution: 'incoming-applied' }),
    ]);
    expect(conflicts(10, { title: 'theirs' })).toEqual([
      expect.objectContaining({ kind: 'field', resolution: 'incoming-dropped' }),
    ]);
    expect(conflicts(30, { title: 'mine', priority: 'high' })).toEqual([]);
  });

  it('the time each device created the row is no conflict, its content is', () => {
    const table = mergeSpecFor('docs_publications', ['last_blob_sha', 'published_at']);
    const row = live({ last_blob_sha: 'a', published_at: '2026-01-01T00:00:00.000Z' }, h(10));
    const out = applyOp(
      row,
      op('I', h(20, R2), { last_blob_sha: 'b', published_at: '2026-01-02T00:00:00.000Z' }),
      { table },
    );
    expect(out.conflicts.map((c) => c.columns)).toEqual([['last_blob_sha']]);
  });
});

describe('groups and counters', () => {
  it('a group merges as one unit from the winning op', () => {
    const row = live({ status: 'active', completed_at: null }, h(10));
    const out = applyOp(
      row,
      op('U', h(20), grp('pending'), undefined, { completed_at: h(5) }),
      TASKS,
    );
    // The unit's newest HLC (20) beats 10: both columns come from the op.
    expect(out.status).toBe('applied');
    expect(val(out.next, 'status')).toBe('pending');
  });

  it('counter deltas sum in any order; max keeps the extreme; neither conflicts', () => {
    const row = live({ hits: 5, peak: 3 }, h(10));
    const a = op('U', h(20), { hits: { $inc: 2 }, peak: 7 });
    const b = op('U', h(15, R2), { hits: { $inc: 4 }, peak: 4 });
    const ab = applyOp(applyOp(row, a, PLAIN).next, b, PLAIN);
    const ba = applyOp(applyOp(row, b, PLAIN).next, a, PLAIN);
    expect(val(ab.next, 'hits')).toBe(11);
    expect(val(ba.next, 'hits')).toBe(11);
    expect(val(ab.next, 'peak')).toBe(7);
    expect(val(ba.next, 'peak')).toBe(7);
    expect([...ab.conflicts, ...ba.conflicts]).toEqual([]);
  });
});

describe('tombstones (§1.7)', () => {
  it('a delete tombstones the row; an older delete-vs-newer-edit is recorded', () => {
    const row = live({ title: 'a' }, h(30));
    const out = applyOp(row, op('D', h(20, R2)), PLAIN);
    expect(out.effect).toBe('delete');
    expect(out.next).toEqual({ live: false, tombstone: h(20, R2), fields: {} });
    expect(out.conflicts).toEqual([
      expect.objectContaining({
        kind: 'delete-vs-edit',
        columns: ['title'],
        resolution: 'row-deleted',
      }),
    ]);
  });

  it('an update newer than the delete is voided as edit-vs-delete, never resurrecting', () => {
    const dead: RowState = { live: false, tombstone: h(20), fields: {} };
    const out = applyOp(dead, op('U', h(30, R2), { title: 'x' }), PLAIN);
    expect(out.status).toBe('void');
    expect(out.next).toEqual(dead);
    expect(out.conflicts).toEqual([
      expect.objectContaining({ kind: 'edit-vs-delete', resolution: 'op-voided' }),
    ]);
  });

  // It was skipped without a word until T16716: the edit's writer never learned it was lost.
  // It stays `skipped`: a void transaction is taken off the stream's row tallies.
  it.each(['I', 'U'] as const)('an older %s of a deleted row is skipped and recorded', (o) => {
    const dead: RowState = { live: false, tombstone: h(20), fields: {} };
    const out = applyOp(dead, op(o, h(10, R2), { title: 'x' }), PLAIN);
    expect(out.status).toBe('skipped');
    expect(out.next).toEqual(dead);
    expect(out.conflicts).toEqual([
      expect.objectContaining({
        kind: 'edit-vs-delete',
        columns: ['title'],
        resolution: 'incoming-dropped',
      }),
    ]);
  });

  it("a replica's own older writes are no conflict, those under another id are (T16716)", () => {
    const dead: RowState = { live: false, tombstone: h(20), fields: {} };
    const own: RowState = live({ title: 'new' }, h(20));
    const none = (row: RowState, o: LedgerOp, ctx = PLAIN) =>
      expect(applyOp(row, o, ctx).conflicts).toEqual([]);
    none(dead, op('U', h(10), { title: 'x' }, { title: 'w' }));
    none(own, op('I', h(10), { title: 'x' }));
    none(own, op('D', h(30), undefined, { title: 'new' }));
    none(own, op('D', h(30)));
    // A before-image that shows another value decides, also for the same id.
    expect(applyOp(own, op('D', h(30), undefined, { title: 'x' }), PLAIN).conflicts).toHaveLength(
      1,
    );
    // Under a new id nothing says that the older write was seen: the file may have been put back.
    expect(applyOp(dead, op('I', h(10, R2), { title: 'x' }), PLAIN).conflicts).toHaveLength(1);
    expect(applyOp(own, op('D', h(30, R2)), PLAIN).conflicts).toHaveLength(1);
    expect(applyOp(own, op('D', h(30, R2), undefined, { title: 'old' }), PLAIN).conflicts).toEqual([
      expect.objectContaining({ kind: 'delete-vs-edit', columns: ['title'] }),
    ]);
    none(own, op('D', h(30, R2), undefined, { title: 'new' }));

    // A new id repeats a write of R2 under its time: R2's own op is judged, not this one.
    const again = op('U', h(10, R2), { title: 'x' });
    const successor = { ...PLAIN, writer: '33333333-3333-4333-8333-333333333333' };
    const asked: unknown[] = [];
    const sent = (answer: boolean): MergeContext => ({
      ...successor,
      sentByItself: (w) => {
        asked.push(w);
        return answer;
      },
    });
    none(own, again, sent(true));
    expect(asked).toEqual([
      { table: again.t, uid: again.u, column: 'title', hlc: h(10, R2), value: 'x' },
    ]);
    // Not proven to be on the stream: it may be the only trace of the write.
    for (const ctx of [successor, sent(false)]) {
      expect(applyOp(own, again, ctx).conflicts).toHaveLength(1);
      expect(applyOp(dead, again, ctx).conflicts).toHaveLength(1);
    }
  });

  it('a delete records the older values its writer had not seen (T16716)', () => {
    const row = live({ title: 'edited', priority: 'low', hits: 2 }, h(10));
    const columns = (b?: Record<string, LedgerWireValue>, ctx = PLAIN) =>
      applyOp(row, op('D', h(20, R2), undefined, b), ctx).conflicts.map((c) => [c.kind, c.columns]);
    expect(columns({ title: 'base', priority: 'low', hits: 1 })).toEqual([
      ['delete-vs-edit', ['title']],
    ]);
    expect(columns({ title: 'edited', priority: 'low', hits: 2 })).toEqual([]);
    // A before-image omits NULL columns, so a missing one counts where NULL is allowed.
    const reason = live({ title: 'a', cancellation_reason: 'why' }, h(10));
    expect(applyOp(reason, op('D', h(20, R2), undefined, { title: 'a' }), TASKS).conflicts).toEqual(
      [expect.objectContaining({ columns: ['cancellation_reason'] })],
    );
    // The default of a column that the writer's older schema lacks is no loss.
    const byDefault = live({ title: 'a', priority: 'medium' }, h(10));
    expect(
      applyOp(byDefault, op('D', h(20, R2), undefined, { title: 'a' }), TASKS).conflicts,
    ).toEqual([]);
  });

  it('an insert newer than the delete re-creates the row (a natural-key re-add)', () => {
    const dead: RowState = { live: false, tombstone: h(20), fields: {} };
    const out = applyOp(dead, op('I', h(30), { title: 'again' }), PLAIN);
    expect(out.effect).toBe('insert');
    expect(val(out.next, 'title')).toBe('again');
  });

  it('a double delete keeps the newest tombstone; a delete of an unseen row records one', () => {
    const dead: RowState = { live: false, tombstone: h(20), fields: {} };
    expect(applyOp(dead, op('D', h(40)), PLAIN).next.tombstone).toBe(h(40));
    const unseen = applyOp(UNSEEN_ROW, op('D', h(5)), PLAIN);
    expect(unseen.effect).toBe('tombstone');
    expect(unseen.next.tombstone).toBe(h(5));
  });

  it('an update of a row never seen is pending; an insert creates it', () => {
    expect(applyOp(UNSEEN_ROW, op('U', h(5), { title: 'x' }), PLAIN).status).toBe('pending');
    expect(applyOp(UNSEEN_ROW, op('I', h(5), { title: 'x' }), PLAIN).effect).toBe('insert');
  });

  it('a concurrent same-uid insert merges field by field', () => {
    const row = live({ title: 'a', priority: 'low' }, h(10));
    const out = applyOp(row, op('I', h(20, R2), { title: 'b' }), PLAIN);
    expect(out.effect).toBe('update');
    expect(val(out.next, 'title')).toBe('b');
    expect(val(out.next, 'priority')).toBe('low');
  });
});

describe('typed rules (§3.6.6)', () => {
  it('done is absorbing: an ordinary status change is refused with a typed-rule conflict', () => {
    // A done task's stage is contribution (T871); the refused op changes nothing.
    const row = live({ status: 'done', pipeline_stage: 'contribution' }, h(10));
    const out = applyOp(row, op('U', h(20, R2), grp('active')), TASKS);
    expect(out.status).toBe('void');
    expect(val(out.next, 'status')).toBe('done');
    expect(out.conflicts).toEqual([
      expect.objectContaining({
        kind: 'typed-rule',
        rule: 'task.status.absorbing',
        resolution: 'incoming-dropped',
      }),
    ]);
  });

  it('an explicit reopen leaves done', () => {
    const row = live({ status: 'done' }, h(10));
    const out = applyOp(row, op('U', h(20), grp('pending')), as(TASKS, 'tasks.restore'));
    expect(out.status).toBe('applied');
    expect(val(out.next, 'status')).toBe('pending');
    expect(out.next.fields.status?.leave).toBe(h(20));
  });

  it('done overrides a newer ordinary edit, recorded as a typed-rule conflict', () => {
    const row = live({ status: 'active' }, h(30, R2));
    const out = applyOp(row, op('U', h(20), grp('done', { completed_at: 'T' })), TASKS);
    expect(val(out.next, 'status')).toBe('done');
    expect(val(out.next, 'completed_at')).toBe('T');
    expect(out.conflicts).toEqual([
      expect.objectContaining({ kind: 'typed-rule', resolution: 'incoming-applied' }),
    ]);
  });

  it('done does not override a newer explicit reopen', () => {
    const reopened = applyOp(
      live({ status: 'done' }, h(10)),
      op('U', h(30), grp('pending')),
      as(TASKS, 'tasks.restore'),
    ).next;
    const out = applyOp(reopened, op('U', h(20, R2), grp('done')), TASKS);
    expect(val(out.next, 'status')).toBe('pending');
    expect(out.status).toBe('skipped');
  });

  it('pipeline_stage only moves up, whatever the HLCs; restore may move it down', () => {
    const row = live({ pipeline_stage: 'testing' }, h(10));
    const down = applyOp(row, op('U', h(50), { pipeline_stage: 'implementation' }), TASKS);
    expect(val(down.next, 'pipeline_stage')).toBe('testing');
    expect(down.skipped).toEqual([{ column: 'pipeline_stage', reason: 'rule' }]);
    const up = applyOp(row, op('U', h(5, R2), { pipeline_stage: 'release' }), TASKS);
    expect(val(up.next, 'pipeline_stage')).toBe('release');
    const restore = applyOp(
      row,
      op('U', h(50), { pipeline_stage: 'implementation' }),
      as(TASKS, 'tasks.restore'),
    );
    expect(val(restore.next, 'pipeline_stage')).toBe('implementation');
  });

  it('verification_json is frozen while done, judged before the op', () => {
    const done = live({ status: 'done', verification_json: '{"v":1}' }, h(10));
    const out = applyOp(done, op('U', h(20, R2), { verification_json: '{"v":2}' }), TASKS);
    expect(out.status).toBe('void');
    expect(out.conflicts[0]).toMatchObject({ rule: 'task.verification.frozen-on-done' });
    // Completing writes verification and status together: not frozen yet.
    const active = live({ status: 'active', verification_json: '{"v":1}' }, h(10));
    const complete = applyOp(
      active,
      op('U', h(20), { ...grp('done'), verification_json: '{"v":2}' }),
      TASKS,
    );
    expect(complete.status).toBe('applied');
    // A reopen unfreezes.
    const reopen = applyOp(
      done,
      op('U', h(20), { ...grp('pending'), verification_json: '{"v":0}' }),
      as(TASKS, 'tasks.restore'),
    );
    expect(val(reopen.next, 'verification_json')).toBe('{"v":0}');
  });

  it('write-once refuses a different later value', () => {
    const spec: MergeContext = {
      table: { columns: ['k'], rules: { k: { kind: 'write-once', id: 'test.write-once' } } },
    };
    const row = live({ k: 'first' }, h(10));
    expect(applyOp(row, op('U', h(20), { k: 'second' }), spec).status).toBe('void');
    expect(applyOp(row, op('U', h(20), { k: 'first' }), spec).status).toBe('applied');
  });
});

// T13597 — the decision_adr_links revoke latch must hold at merge, not just at
// the local accessor: 'revoked' is absorbing with no leave op, so a concurrent
// same-uid link op cannot resurrect a tombstoned pair by per-field LWW.
describe('decision_adr_links: the revoke tombstone is absorbing (T13597)', () => {
  const LINK_COLUMNS = [
    'decision_id',
    'adr_slug',
    'status',
    'linked_by',
    'revoked_by',
    'created_at',
    'updated_at',
    'uid',
  ];
  const LINKS: MergeContext = { table: mergeSpecFor('decision_adr_links', LINK_COLUMNS) };

  /** One link row as the sealer emits it: every column of the I op. */
  const linkImage = (status: string, revokedBy: string | null): Record<string, LedgerValue> => ({
    decision_id: 'D11165',
    adr_slug: 'adr-059-decisions-vs-adrs',
    status,
    linked_by: 'agent-a',
    revoked_by: revokedBy,
    created_at: '2026-10-12T00:00:00.000Z',
    updated_at: '2026-10-12T00:00:00.000Z',
    uid: 'uid-link-1',
  });

  /** A link op on the decision_adr_links table (the shared helper is tasks-only). */
  const linkOp = (o: LedgerOp['o'], hlc: string, a?: Record<string, LedgerValue>): LedgerOp => ({
    t: 'decision_adr_links',
    u: 'uid-link-1',
    o,
    h: hlc,
    ...(a ? { a } : {}),
  });

  /** The op sequence of the race: link@10, revoke@20 (device A), link@30 (device B). */
  const raceOps = (): LedgerOp[] => [
    linkOp('I', h(10), linkImage('linked', null)),
    // A revoke travels as the whole [status, revoked_by] group (T13222).
    linkOp('U', h(20), { status: 'revoked', revoked_by: 'agent-reviewer' }),
    linkOp('I', h(30, R2), linkImage('linked', null)),
  ];

  it('a concurrent NEWER link op is refused and cannot flip a revoked row back to linked', () => {
    // Device A has already applied its own link and its revoke.
    const revoked = live(
      { ...linkImage('revoked', 'agent-reviewer'), updated_at: '2026-10-12T00:02:00.000Z' },
      h(20),
    );
    const out = applyOp(revoked, raceOps()[2] as LedgerOp, LINKS);
    expect(val(out.next, 'status')).toBe('revoked');
    expect(val(out.next, 'revoked_by')).toBe('agent-reviewer');
    expect(out.conflicts).toContainEqual(
      expect.objectContaining({
        kind: 'typed-rule',
        rule: 'docs.decision-adr-links.revoke-monotonic',
        resolution: 'incoming-dropped',
      }),
    );
  });

  it('the race converges to revoked in every op order', () => {
    const [linkA, revokeA, linkB] = raceOps() as [LedgerOp, LedgerOp, LedgerOp];
    const orders: Array<readonly LedgerOp[]> = [
      [linkA, revokeA, linkB],
      [linkA, linkB, revokeA],
      [linkB, linkA, revokeA],
    ];
    const finals = orders.map((ops) => {
      let row = UNSEEN_ROW;
      for (const o of ops) row = applyOp(row, o, LINKS).next;
      return row;
    });
    for (const final of finals) {
      expect(val(final, 'status')).toBe('revoked');
      expect(val(final, 'revoked_by')).toBe('agent-reviewer');
    }
  });

  it('a revoke still wins when it is OLDER than the concurrent link (absorbing force)', () => {
    // Device B applied its own link first; A's older revoke then lands: the
    // absorbing state overrides the newer ordinary edit, recorded as a conflict.
    const linked = applyOp(UNSEEN_ROW, linkOp('I', h(30, R2), linkImage('linked', null)), LINKS);
    expect(linked.status).toBe('applied');
    const out = applyOp(linked.next, raceOps()[1] as LedgerOp, LINKS);
    expect(val(out.next, 'status')).toBe('revoked');
    expect(val(out.next, 'revoked_by')).toBe('agent-reviewer');
    expect(out.conflicts).toContainEqual(
      expect.objectContaining({
        kind: 'typed-rule',
        rule: 'docs.decision-adr-links.revoke-monotonic',
        resolution: 'incoming-applied',
      }),
    );
  });
});

// T12943 — shipped release statuses are absorbing: a late re-plan (REL-8)
// never regresses a reconciled release, whatever order the ops arrive in.
describe('tasks_releases: shipped statuses are absorbing (T12943)', () => {
  const REL_COLUMNS = ['version', ...RELEASE_STATUS_GROUP, 'workflow_run_url'];
  const RELEASES: MergeContext = { table: mergeSpecFor('tasks_releases', REL_COLUMNS) };
  /** A status write as the sealer emits it: the whole status-and-stamps group. */
  const stamps = (
    status: string,
    set: Record<string, string> = {},
  ): Record<string, LedgerValue> => {
    const g: Record<string, LedgerValue> = {};
    for (const c of RELEASE_STATUS_GROUP) g[c] = c === 'status' ? status : (set[c] ?? null);
    return g;
  };
  const rOp = (o: LedgerOp['o'], hlc: string, a: Record<string, LedgerValue>): LedgerOp => ({
    t: 'tasks_releases',
    u: 'uid-rel-1',
    o,
    h: hlc,
    a,
  });
  const plan = rOp('I', h(10), {
    version: 'v1',
    workflow_run_url: null,
    ...stamps('planned', { planned_at: 'P' }),
  });
  const reconcile = rOp('U', h(20), stamps('reconciled', { planned_at: 'P', reconciled_at: 'R' }));
  /** Device B re-plans the same version later (REL-8): an ordinary pre-ship write. */
  const replan = rOp('U', h(30, R2), stamps('planned', { planned_at: 'P2' }));

  it('a later re-plan never regresses a reconciled release, in every order', () => {
    for (const ops of [
      [plan, reconcile, replan],
      [plan, replan, reconcile],
    ]) {
      let row = UNSEEN_ROW;
      for (const o of ops) row = applyOp(row, o, RELEASES).next;
      expect(val(row, 'status')).toBe('reconciled');
      expect(val(row, 'reconciled_at')).toBe('R');
      expect(val(row, 'planned_at')).toBe('P');
    }
  });

  it('the refused re-plan is a typed-rule conflict; forward moves among shipped statuses apply', () => {
    let row = UNSEEN_ROW;
    for (const o of [plan, reconcile]) row = applyOp(row, o, RELEASES).next;
    expect(applyOp(row, replan, RELEASES).conflicts).toContainEqual(
      expect.objectContaining({ kind: 'typed-rule', rule: 'release.status.absorbing' }),
    );
    const rollback = rOp(
      'U',
      h(40),
      stamps('rolled_back', { planned_at: 'P', reconciled_at: 'R' }),
    );
    expect(val(applyOp(row, rollback, RELEASES).next, 'status')).toBe('rolled_back');
  });

  it('a release that has not shipped still takes plain LWW (pre-ship moves are ordinary)', () => {
    const open = rOp('U', h(20), stamps('pr-opened', { planned_at: 'P', pr_opened_at: 'O' }));
    let row = applyOp(UNSEEN_ROW, plan, RELEASES).next;
    row = applyOp(row, open, RELEASES).next;
    expect(val(applyOp(row, replan, RELEASES).next, 'status')).toBe('planned');
  });
});

// T12940 — a session's ended/orphaned status is terminal except on an explicit
// resume or switch; status and ended_at travel as one group.
describe('tasks_sessions: ended and orphaned are terminal (T12940)', () => {
  const SESSION_COLUMNS = ['name', 'status', 'ended_at', 'notes_json'];
  const SESSIONS: MergeContext = { table: mergeSpecFor('tasks_sessions', SESSION_COLUMNS) };
  const sOp = (o: LedgerOp['o'], hlc: string, a?: Record<string, LedgerValue>): LedgerOp => ({
    t: 'tasks_sessions',
    u: 'uid-ses-1',
    o,
    h: hlc,
    ...(a ? { a } : {}),
  });
  const start = sOp('I', h(10), {
    name: 'work',
    status: 'active',
    ended_at: null,
    notes_json: null,
  });
  const end = sOp('U', h(20), { status: 'ended', ended_at: '2026-10-12T01:00:00.000Z' });
  /** Device B, unaware of the end, suspends the session: an ordinary write. */
  const suspend = sOp('U', h(30, R2), { status: 'suspended', ended_at: null });

  it('an ordinary newer write cannot leave ended, and the race converges in every order', () => {
    const orders: Array<readonly LedgerOp[]> = [
      [start, end, suspend],
      [start, suspend, end],
    ];
    for (const ops of orders) {
      let row = UNSEEN_ROW;
      for (const o of ops) row = applyOp(row, o, SESSIONS).next;
      expect(val(row, 'status')).toBe('ended');
      expect(val(row, 'ended_at')).toBe('2026-10-12T01:00:00.000Z');
    }
    let ended = UNSEEN_ROW;
    for (const o of [start, end]) ended = applyOp(ended, o, SESSIONS).next;
    expect(applyOp(ended, suspend, SESSIONS).conflicts).toContainEqual(
      expect.objectContaining({ kind: 'typed-rule', rule: 'session.status.terminal' }),
    );
  });

  it('a resume (or switch) leaves ended, clearing ended_at with it', () => {
    let row = UNSEEN_ROW;
    for (const o of [start, end]) row = applyOp(row, o, SESSIONS).next;
    for (const leave of ['session.resume', 'session.switch']) {
      const out = applyOp(
        row,
        sOp('U', h(40, R2), { status: 'active', ended_at: null }),
        as(SESSIONS, leave),
      );
      expect(val(out.next, 'status')).toBe('active');
      expect(val(out.next, 'ended_at')).toBeNull();
    }
  });

  it('orphaned is terminal too; orphaned to ended is an ordinary absorbing move', () => {
    let row = UNSEEN_ROW;
    for (const o of [start, sOp('U', h(20), { status: 'orphaned', ended_at: null })])
      row = applyOp(row, o, SESSIONS).next;
    expect(val(applyOp(row, suspend, SESSIONS).next, 'status')).toBe('orphaned');
    const ended = applyOp(row, sOp('U', h(25), { status: 'ended', ended_at: 'X' }), SESSIONS);
    expect(val(ended.next, 'status')).toBe('ended');
  });
});

// T12944 — a playbook approval goes pending → decided once: nothing returns it
// to pending, and two opposite decisions converge with a recorded conflict.
describe('tasks_playbook_approvals: decided once (T12944)', () => {
  const APPROVAL_COLUMNS = ['run_id', 'node_id', 'status', 'approved_at', 'approver', 'reason'];
  const APPROVALS: MergeContext = {
    table: mergeSpecFor('tasks_playbook_approvals', APPROVAL_COLUMNS),
  };
  const aOp = (
    o: LedgerOp['o'],
    hlc: string,
    a: Record<string, LedgerValue>,
    b?: Record<string, LedgerWireValue>,
  ): LedgerOp => ({
    t: 'tasks_playbook_approvals',
    u: 'uid-ap-1',
    o,
    h: hlc,
    a,
    ...(b ? { b } : {}),
  });
  const decision = (status: string, approver: string | null, at: string | null) => ({
    status,
    approved_at: at,
    approver,
    reason: null,
  });
  const pending = decision('pending', null, null);
  const request = aOp('I', h(10), { run_id: 'run-1', node_id: 'n1', ...pending });
  const approve = aOp('U', h(20), decision('approved', 'alice', 'A'), pending);
  const reject = aOp('U', h(30, R2), decision('rejected', 'bob', 'B'), pending);
  /** A stale re-request writes pending again: an ordinary write. */
  const rerequest = aOp('U', h(40, R2), pending, decision('approved', 'alice', 'A'));

  it('a decided approval never returns to pending, in every order', () => {
    for (const ops of [
      [request, approve, rerequest],
      [request, rerequest, approve],
    ]) {
      let row = UNSEEN_ROW;
      for (const o of ops) row = applyOp(row, o, APPROVALS).next;
      expect(val(row, 'status')).toBe('approved');
      expect(val(row, 'approver')).toBe('alice');
    }
  });

  it('opposite decisions converge to one decision, with the other recorded as a conflict', () => {
    const finals = [
      [request, approve, reject],
      [request, reject, approve],
    ].map((ops) => {
      let row = UNSEEN_ROW;
      const conflicts: string[] = [];
      for (const o of ops) {
        const out = applyOp(row, o, APPROVALS);
        row = out.next;
        conflicts.push(...out.conflicts.map((c) => c.kind));
      }
      return { status: val(row, 'status'), approver: val(row, 'approver'), conflicts };
    });
    expect(finals[0]?.status).toBe(finals[1]?.status);
    expect(finals[0]?.approver).toBe(finals[1]?.approver);
    for (const f of finals) expect(f.conflicts.length).toBeGreaterThan(0);
  });
});

// T12941 — audit rows are immutable: an edit of a written row is refused in
// every order, and an identical re-delivery changes nothing.
describe('audit tables: rows are immutable (T12941)', () => {
  const AUDIT_COLUMNS = ['action', 'task_id', 'actor', 'details_json', 'timestamp'];
  const row = {
    action: 'task_completed',
    task_id: 'T1',
    actor: 'system',
    details_json: '{"a":1}',
    timestamp: '2026-10-12T00:00:00.000Z',
  };
  for (const table of ['tasks_audit_log', 'audit_log']) {
    const AUDIT: MergeContext = { table: mergeSpecFor(table, AUDIT_COLUMNS) };
    const aOp = (o: LedgerOp['o'], hlc: string, a: Record<string, LedgerValue>): LedgerOp => ({
      t: table,
      u: 'uid-log-1',
      o,
      h: hlc,
      a,
    });
    const insert = aOp('I', h(10), row);
    const edit = aOp('U', h(20, R2), { details_json: '{"a":2}', actor: 'mallory' });

    it(`${table}: a later edit is refused in every order, as a typed-rule conflict`, () => {
      for (const ops of [
        [insert, edit],
        [edit, insert],
      ]) {
        let r = UNSEEN_ROW;
        for (const o of ops) r = applyOp(r, o, AUDIT).next;
        expect(val(r, 'details_json')).toBe('{"a":1}');
        expect(val(r, 'actor')).toBe('system');
      }
      const out = applyOp(applyOp(UNSEEN_ROW, insert, AUDIT).next, edit, AUDIT);
      expect(out.status).toBe('void');
      expect(out.conflicts).toContainEqual(
        expect.objectContaining({ kind: 'typed-rule', rule: 'audit.immutable' }),
      );
    });

    it(`${table}: an identical re-delivery and a same-uid identical insert change nothing`, () => {
      const live = applyOp(UNSEEN_ROW, insert, AUDIT).next;
      const again = applyOp(live, aOp('I', h(30, R2), row), AUDIT);
      expect(again.conflicts).toEqual([]);
      expect(val(again.next, 'details_json')).toBe('{"a":1}');
    });
  }
});

// T12942 — sticky status is one-way (active < archived < converted) and
// converted_to_json is write-once: order-free, and conversion beats archive.
describe('brain_sticky_notes: one-way status, write-once conversion (T12942)', () => {
  const STICKY_COLUMNS = ['content', 'status', 'converted_to_json'];
  const STICKY: MergeContext = { table: mergeSpecFor('brain_sticky_notes', STICKY_COLUMNS) };
  const kOp = (o: LedgerOp['o'], hlc: string, a: Record<string, LedgerValue>): LedgerOp => ({
    t: 'brain_sticky_notes',
    u: 'uid-sn-1',
    o,
    h: hlc,
    a,
  });
  const create = kOp('I', h(10), { content: 'idea', status: 'active', converted_to_json: null });
  const convertA = kOp('U', h(20), { status: 'converted', converted_to_json: '{"task":"T9"}' });
  const archiveB = kOp('U', h(30, R2), { status: 'archived' });
  const convertB = kOp('U', h(40, R2), {
    status: 'converted',
    converted_to_json: '{"memory":"O-x"}',
  });

  it('an identical re-delivery (an own echo) records no conflict, as on a receiver', () => {
    for (const o of [create, convertA]) {
      const live = applyOp(UNSEEN_ROW, create, STICKY).next;
      const once = o === create ? live : applyOp(live, o, STICKY).next;
      expect(applyOp(once, o, STICKY).conflicts).toEqual([]);
    }
  });
  const reactivate = kOp('U', h(50, R2), { status: 'active' });

  /** Every permutation of `ops` after the create. */
  const perms = (ops: LedgerOp[]): LedgerOp[][] =>
    ops.length <= 1
      ? [ops]
      : ops.flatMap((o, i) =>
          perms([...ops.slice(0, i), ...ops.slice(i + 1)]).map((p) => [o, ...p]),
        );
  const fold = (ops: LedgerOp[]) => {
    let row = applyOp(UNSEEN_ROW, create, STICKY).next;
    for (const o of ops) row = applyOp(row, o, STICKY).next;
    return row;
  };

  it('a conversion beats a later archive and a reactivation, and converges in every order', () => {
    for (const ops of perms([convertA, archiveB, reactivate])) {
      const row = fold(ops);
      expect(val(row, 'status')).toBe('converted');
      expect(val(row, 'converted_to_json')).toBe('{"task":"T9"}');
    }
  });

  it('archive is one-way too: a later reactivation stays archived in every order', () => {
    for (const ops of perms([archiveB, reactivate]))
      expect(val(fold(ops), 'status')).toBe('archived');
  });

  it('a second conversion to another target is refused as a typed-rule conflict', () => {
    const converted = fold([convertA]);
    const out = applyOp(converted, convertB, STICKY);
    expect(val(out.next, 'converted_to_json')).toBe('{"task":"T9"}');
    expect(out.conflicts).toContainEqual(
      expect.objectContaining({ kind: 'typed-rule', rule: 'sticky.status.one-way' }),
    );
  });
});

// T12945 — superseded is sticky on docs_attachments: a concurrent status
// write never un-supersedes a doc (D04), in either order.
describe('docs_attachments: superseded is sticky (T12945)', () => {
  const DOC_COLUMNS = ['slug', 'lifecycle_status', 'superseded_by', 'topics'];
  const DOCS: MergeContext = { table: mergeSpecFor('docs_attachments', DOC_COLUMNS) };
  const dOp = (o: LedgerOp['o'], hlc: string, a: Record<string, LedgerValue>): LedgerOp => ({
    t: 'docs_attachments',
    u: 'uid-doc-x',
    o,
    h: hlc,
    a,
  });
  const add = dOp('I', h(10), {
    slug: 'x',
    lifecycle_status: 'draft',
    superseded_by: null,
    topics: null,
  });
  const supersede = dOp('U', h(20), { lifecycle_status: 'superseded', superseded_by: 'uid-doc-y' });
  /** Device B accepts X later, unaware of the supersession: an ordinary write. */
  const accept = dOp('U', h(30, R2), { lifecycle_status: 'accepted', superseded_by: null });

  it('a concurrent accept never un-supersedes, in both orders', () => {
    for (const ops of [
      [add, supersede, accept],
      [add, accept, supersede],
    ]) {
      let row = UNSEEN_ROW;
      for (const o of ops) row = applyOp(row, o, DOCS).next;
      expect(val(row, 'lifecycle_status')).toBe('superseded');
      expect(val(row, 'superseded_by')).toBe('uid-doc-y');
    }
  });

  it('non-superseded statuses still merge by LWW', () => {
    const propose = dOp('U', h(20), { lifecycle_status: 'proposed', superseded_by: null });
    let row = applyOp(UNSEEN_ROW, add, DOCS).next;
    row = applyOp(row, propose, DOCS).next;
    expect(val(applyOp(row, accept, DOCS).next, 'lifecycle_status')).toBe('accepted');
  });
});

describe('review #1867: groups travel whole (T13222)', () => {
  const base = live(grp('active'), h(1));
  const done = op('U', h(3), grp('done', { completed_at: 'X' }), grp('active'));
  const cancel = op(
    'U',
    h(5, R2),
    grp('cancelled', { cancelled_at: 'C', cancellation_reason: 'dup' }),
    grp('active'),
  );

  it('done@h3 and cancel@h5 converge in both orders, with no stray completion stamp', () => {
    const ab = applyOp(applyOp(base, done, TASKS).next, cancel, TASKS).next;
    const ba = applyOp(applyOp(base, cancel, TASKS).next, done, TASKS).next;
    expect(ab).toEqual(ba);
    expect(val(ab, 'status')).toBe('cancelled');
    expect(val(ab, 'completed_at')).toBeNull();
    expect(val(ab, 'cancelled_at')).toBe('C');
  });

  it('a U op carrying part of a group is refused as malformed, nothing applied', () => {
    const out = applyOp(base, op('U', h(9), { status: 'done', completed_at: 'X' }), TASKS);
    expect(out.status).toBe('refused-schema');
    expect(out.malformed).toEqual(['cancellation_reason', 'cancelled_at']);
    expect(out.next).toBe(base);
  });

  it("an insert's omitted group members are NULL, so a concurrent insert merges the group whole", () => {
    const row = live(grp('done', { completed_at: 'X' }), h(1));
    const out = applyOp(row, op('I', h(4, R2), { status: 'cancelled', cancelled_at: 'C' }), TASKS);
    expect(val(out.next, 'status')).toBe('cancelled');
    expect(val(out.next, 'completed_at')).toBeNull();
  });
});

describe('review #1867: rank-max is a max over (rank, HLC) (T13223)', () => {
  const stage = (s: string | null, at: string): LedgerOp => op('U', at, { pipeline_stage: s });
  const fold = (ops: LedgerOp[], ctx: (o: LedgerOp) => MergeContext = () => TASKS): RowState =>
    ops.reduce(
      (row, o) => applyOp(row, o, ctx(o)).next,
      live({ pipeline_stage: 'research' }, h(1)),
    );
  const orders = <T>(xs: T[]): T[][] =>
    xs.length <= 1
      ? [xs]
      : xs.flatMap((x, i) => orders([...xs.slice(0, i), ...xs.slice(i + 1)]).map((r) => [x, ...r]));

  it('release@h5 vs implementation@h9: release with its OWN HLC in both orders', () => {
    const a = stage('release', h(5));
    const b = stage('implementation', h(9, R2));
    const ab = fold([a, b]);
    const ba = fold([b, a]);
    expect(ab).toEqual(ba);
    expect(ab.fields.pipeline_stage).toMatchObject({ value: 'release', hlc: h(5) });
  });

  it('a clear to NULL ranks lowest: every order ends at release, HLCs equal', () => {
    const ops = [stage('release', h(5)), stage('implementation', h(9, R2)), stage(null, h(7))];
    const results = orders(ops).map((o) => fold(o));
    for (const r of results) expect(r).toEqual(results[0]);
    expect(val(results[0] as RowState, 'pipeline_stage')).toBe('release');
  });

  it('a restore kills older writes; the best alive one wins in every order', () => {
    const restore = stage('research', h(10, R2));
    const ops = [stage('release', h(5)), stage('implementation', h(20)), restore];
    const ctx = (o: LedgerOp) => (o === restore ? as(TASKS, 'tasks.restore') : TASKS);
    const results = orders(ops).map((o) => fold(o, ctx));
    for (const r of results) expect(r).toEqual(results[0]);
    expect(results[0]?.fields.pipeline_stage).toMatchObject({
      value: 'implementation',
      hlc: h(20),
      leave: h(10, R2),
    });
  });

  it('a newer lower-ranked write is dropped with a typed-rule conflict', () => {
    const out = applyOp(
      live({ pipeline_stage: 'testing' }, h(10)),
      stage('research', h(50)),
      TASKS,
    );
    expect(out.conflicts).toEqual([
      expect.objectContaining({
        kind: 'typed-rule',
        rule: 'task.pipeline-stage.max',
        resolution: 'incoming-dropped',
      }),
    ]);
  });
});

describe('review #1867: counters take only their own shape (LOW-1)', () => {
  const row = live({ hits: 5, peak: 3, title: 'a' }, h(10));
  it.each([
    ['an absolute value on a sum counter', { hits: 10 }, ['hits']],
    ['a delta on a max counter', { peak: { $inc: 1 } }, ['peak']],
    ['a delta on a plain column', { title: { $inc: 1 } }, ['title']],
  ] as const)('%s is refused as malformed', (_name, a, bad) => {
    const out = applyOp(row, op('U', h(20), { ...a }), PLAIN);
    expect(out.status).toBe('refused-schema');
    expect(out.malformed).toEqual(bad);
  });
});

describe('review #1867: a re-insert racing a delete is order-sensitive (LOW-2)', () => {
  it('[D@h3, I@h5] re-creates the row; [I@h5, D@h3] deletes it: deterministic per stream', () => {
    const row = live({ title: 'a' }, h(1));
    const d = op('D', h(3));
    const i = op('I', h(5, R2), { title: 'again' });
    const di = applyOp(applyOp(row, d, PLAIN).next, i, PLAIN).next;
    const id = applyOp(applyOp(row, i, PLAIN).next, d, PLAIN).next;
    expect(di.live).toBe(true);
    expect(id.live).toBe(false);
  });
});

describe('schema skew is refused explicitly (§2.9)', () => {
  it('an op naming a column this schema lacks is refused-schema, nothing applied', () => {
    const row = live({ title: 'a' }, h(10));
    const out = applyOp(row, op('U', h(20), { title: 'b', added_in_v99: 1 }), PLAIN);
    expect(out.status).toBe('refused-schema');
    expect(out.unknownColumns).toEqual(['added_in_v99']);
    expect(out.next).toBe(row);
  });

  it('a newer segment schemaVersion or transaction format is refused with E_SCHEMA_AHEAD', () => {
    expect(checkSchemaVersion(SYNC_SCHEMA_VERSION)).toBeNull();
    expect(checkSchemaVersion(SYNC_SCHEMA_VERSION + 1)).toMatchObject({ code: 'E_SCHEMA_AHEAD' });
    expect(checkSchemaVersion(SYNC_SCHEMA_VERSION, 2)).toMatchObject({ code: 'E_SCHEMA_AHEAD' });
    expect(checkSchemaVersion(SYNC_SCHEMA_VERSION, 1)).toBeNull();
  });

  it('a K op never reaches the field merge', () => {
    expect(() =>
      applyOp(UNSEEN_ROW, { t: 'tasks_tasks', u: 'a', o: 'K', h: h(1), nu: 'b' }, PLAIN),
    ).toThrow(MergeEngineError);
  });
});

describe('the merge-rule registry matches the write-invariant registry', () => {
  it('every implemented rule id is a monotonic-merge-rule entry on the same table and columns', () => {
    const entries = SYNC_WRITE_INVARIANTS.filter((e) => e.class === 'monotonic-merge-rule');
    for (const [table, set] of Object.entries(SYNC_MERGE_RULES)) {
      for (const [column, rule] of Object.entries(set.rules ?? {})) {
        const entry = entries.find((e) => e.id === rule.id);
        expect(entry, `${rule.id} is not in SYNC_WRITE_INVARIANTS`).toBeDefined();
        // A rule on a twin pair names the canonical table; the twin is in `tables`.
        if (entry?.mergeRule?.table !== table) expect(entry?.tables).toContain(table);
        expect(entry?.mergeRule?.columns).toContain(column);
      }
    }
    for (const [table, set] of Object.entries(SYNC_MERGE_RULES)) {
      if (set.immutable === undefined) continue;
      const entry = entries.find((e) => e.id === set.immutable);
      expect(entry, `${set.immutable} is not in SYNC_WRITE_INVARIANTS`).toBeDefined();
      expect(entry?.tables).toContain(table);
      expect(entry?.mergeRule?.columns).toEqual(['*']);
    }
    expect(implementedMergeRuleIds()).toEqual([
      'account-task.status.absorbing',
      'audit.immutable',
      'docs.decision-adr-links.revoke-monotonic',
      'docs.lifecycle.transitions',
      'playbook.approval.once',
      'release.status.absorbing',
      'session.status.terminal',
      'sticky.status.one-way',
      'task.pipeline-stage.max',
      'task.status.absorbing',
      'task.verification.frozen-on-done',
    ]);
  });
});

describe('review #1867: an insert carries a sum counter as its starting value', () => {
  it('an absolute sum value in an I is accepted; in a U it is refused', () => {
    expect(applyOp(UNSEEN_ROW, op('I', h(5), { hits: 3 }), PLAIN).status).toBe('applied');
    expect(applyOp(live({ hits: 1 }, h(1)), op('U', h(5), { hits: 3 }), PLAIN).status).toBe(
      'refused-schema',
    );
  });
});

describe('review #1889: a stale stored frontier never drops the current value (T13232)', () => {
  it('stored frontier, then a local advance, then a remote op: the origin matches the full fold', () => {
    const stage = (s: string, at: string): LedgerOp => op('U', at, { pipeline_stage: s });
    // The origin: remote merges stored [implementation@5, research@9]; the
    // user then advanced to testing@20 locally, outside the merge.
    const origin: RowState = {
      live: true,
      tombstone: null,
      fields: {
        pipeline_stage: {
          value: 'testing',
          hlc: h(20),
          frontier: [
            { value: 'implementation', hlc: h(5, R2) },
            { value: 'research', hlc: h(9, R2) },
          ],
        },
      },
    };
    const remote = stage('validation', h(15, R2));
    const atOrigin = applyOp(origin, remote, TASKS).next;
    // A receiver that folded every write.
    const receiver = [
      stage('implementation', h(5, R2)),
      stage('research', h(9, R2)),
      stage('testing', h(20)),
      remote,
    ].reduce((row, o) => applyOp(row, o, TASKS).next, live({ pipeline_stage: 'research' }, h(1)));
    expect(atOrigin.fields.pipeline_stage).toMatchObject({ value: 'testing', hlc: h(20) });
    expect(atOrigin.fields.pipeline_stage).toEqual(receiver.fields.pipeline_stage);
  });
});

describe('T13243: a terminal status fixes the stage', () => {
  const done = (at: string) =>
    op('U', at, { ...grp('done', { completed_at: 'X' }), pipeline_stage: 'contribution' });
  const cancel = (at: string) =>
    op('U', at, {
      ...grp('cancelled', { cancelled_at: 'C', cancellation_reason: 'dup' }),
      pipeline_stage: 'cancelled',
    });
  const base = live({ ...grp('active'), pipeline_stage: 'testing' }, h(1));
  const fold2 = (a: LedgerOp, b: LedgerOp) => applyOp(applyOp(base, a, TASKS).next, b, TASKS).next;

  it.each([
    ['the completion is newer', done(h(5, R2)), cancel(h(3)), 'done', 'contribution'],
    ['the cancel is newer', done(h(3, R2)), cancel(h(5)), 'cancelled', 'cancelled'],
  ] as const)('%s: both orders agree, and status and stage match', (_n, a, b, status, stage) => {
    const ab = fold2(a, b);
    const ba = fold2(b, a);
    expect(ab).toEqual(ba);
    expect(val(ab, 'status')).toBe(status);
    expect(val(ab, 'pipeline_stage')).toBe(stage);
  });
});
