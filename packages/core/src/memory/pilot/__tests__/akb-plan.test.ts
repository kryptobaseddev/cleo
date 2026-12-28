/**
 * What each memory row becomes in AKB, on rows written by hand (T16181). Who may
 * read what is stated here on its own, not taken from the plan.
 *
 * @task T16181
 * @epic T14723
 */

import type {
  MemoryAkbEntry,
  MemoryAkbPlan,
  MemoryCarriedRow,
} from '@cleocode/contracts/memory/akb-export.js';
import { describe, expect, it } from 'vitest';
import { memorySpace, planAkbEntries } from '../akb-plan.js';

const PROJECT = { scope: 'project', projectId: 'synthetic-one' } as const;
const NOW = new Date('2026-06-01T00:00:00.000Z');
const DAY_1 = '2026-01-01 00:00:00';
const DAY_2 = '2026-01-02 00:00:00';
const DAY_3 = '2026-01-03 00:00:00';

function row(
  table: string,
  cells: Readonly<Record<string, string | number | null>>,
): MemoryCarriedRow {
  return {
    table,
    cells: Object.entries(cells).map(([column, value]) => {
      if (value === null) return { column, type: 'null', value };
      if (typeof value === 'number') return { column, type: 'integer', value: BigInt(value) };
      return { column, type: 'text', value: Buffer.from(value, 'utf8') };
    }),
  };
}

const decision = (id: string, more: Record<string, string | number | null> = {}) =>
  row('brain_decisions', {
    id,
    decision: `choice ${id}`,
    rationale: 'synthetic',
    peer_id: 'global',
    peer_scope: 'project',
    created_at: DAY_1,
    invalid_at: null,
    ...more,
  });
const observation = (id: string, more: Record<string, string | number | null> = {}) =>
  row('brain_observations', {
    id,
    title: 'Synthetic',
    narrative: `seen ${id}`,
    source_type: 'manual',
    peer_id: 'global',
    peer_scope: 'project',
    created_at: DAY_1,
    ...more,
  });
const node = (id: string) => row('brain_page_nodes', { id, label: 'a node', created_at: DAY_1 });
const edge = (from_id: string, to_id: string) =>
  row('brain_page_edges', { from_id, to_id, edge_type: 'supports', created_at: DAY_1 });

const plan = (...rows: MemoryCarriedRow[]): MemoryAkbPlan => planAkbEntries(rows, PROJECT, NOW);
function entry(made: MemoryAkbPlan, ...id: string[]): MemoryAkbEntry {
  const found = made.entries.find((one) => JSON.stringify(one.id) === JSON.stringify(id));
  if (!found) throw new Error(`no entry for ${id.join(' ')}`);
  return found;
}

describe('who may read a row', () => {
  it.each([
    ['a decision', decision('a'), 'internal'],
    ['an observation', observation('a'), 'personal'],
    ['a peer scope nobody knows', decision('a', { peer_scope: 'team' }), 'restricted'],
    ['an end date that is no date', decision('a', { invalid_at: 'soon' }), 'restricted'],
    ['an expiry nobody reads', observation('a', { expired_at: DAY_1 }), 'restricted'],
    ['a node for a task', node('task:T1'), 'personal'],
    ['a node for a memory that is not here', node('decision:gone'), 'restricted'],
    ['a node of a kind nobody knows', node('summary:a'), 'restricted'],
    ['an edge', edge('task:T1', 'task:T2'), 'restricted'],
    [
      'an attention item for one session',
      row('brain_attention', { id: 'a', content: 'x', scope_kind: 'session', created_at: 1 }),
      'restricted',
    ],
    [
      'an attention item for all',
      row('brain_attention', { id: 'a', content: 'x', scope_kind: 'global', created_at: 1 }),
      'personal',
    ],
  ])('%s', (_what, source, audience) => {
    expect(plan(source).entries).toMatchObject([{ audience }]);
  });

  it('holds back what belongs to a peer or describes the user, with the nodes that repeat it', () => {
    const made = plan(
      decision('peer', { peer_id: 'someone' }),
      node('decision:peer'),
      observation('user', { source_type: 'user-preference-specialist' }),
      observation('insight', { source_type: 'agent', title: 'T', narrative: '[T] likes tea' }),
      edge('decision:peer', 'task:T1'),
    );
    expect(made.held.map(({ key, reason }) => [key[0], reason])).toEqual([
      ['peer', 'belongs to one peer'],
      ['decision:peer', 'repeats a memory that belongs to one peer'],
      ['user', 'describes the user'],
      ['insight', 'has the shape of an insight about one peer'],
    ]);
    // The tie stays: it names the row, says nothing of it, and nobody may read it.
    expect(made.entries).toMatchObject([
      { audience: 'restricted', data: { from_outside: 'decision:peer' } },
    ]);
  });

  it('closes a node together with its memory', () => {
    const made = plan(observation('a', { peer_scope: 'team' }), node('observation:a'));
    expect(entry(made, 'observation:a').audience).toBe('restricted');
  });
});

describe('what replaced a row', () => {
  const next = (superseded_by: string, more = {}) => ({ superseded_by, ...more });

  it('ends the older one when its successor began', () => {
    const made = plan(
      decision('one', next('two', { invalid_at: DAY_3 })),
      decision('two', { created_at: DAY_2 }),
    );
    expect(entry(made, 'one')).toMatchObject({
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-01-02T00:00:00.000Z',
      successor: entry(made, 'two').key,
      audience: 'internal',
      data: { standing: 'superseded' },
    });
    expect(entry(made, 'two')).toMatchObject({ to: null, data: { standing: 'unverified' } });
  });

  it.each([
    ['is missing', []],
    ['is held back', [decision('two', { created_at: DAY_2, peer_id: 'someone' })]],
    ['began no later', [decision('two')]],
    ['is less open', [decision('two', { created_at: DAY_2, peer_scope: 'team' })]],
  ])('closes the older one when its successor %s', (_what, others) => {
    const older = entry(plan(decision('one', next('two')), ...others), 'one');
    expect(older).toMatchObject({ audience: 'restricted', data: { standing: 'superseded' } });
    expect(older.successor).toBeUndefined();
  });

  it('closes a whole line of them, and two that replace each other', () => {
    const line = plan(
      decision('one', next('two')),
      decision('two', next('three', { created_at: DAY_2 })),
      decision('three', { created_at: DAY_3, peer_scope: 'team' }),
    );
    expect(line.entries.map(({ audience }) => audience)).toEqual([
      'restricted',
      'restricted',
      'restricted',
    ]);
    const ring = plan(
      decision('one', next('two')),
      decision('two', next('one', { created_at: DAY_2 })),
    );
    expect(entry(ring, 'one').successor).toBeUndefined();
    expect(entry(ring, 'two')).toMatchObject({ audience: 'restricted' });
  });
});

describe('ties and dates', () => {
  it('ties only what applies now and names the rest', () => {
    const made = plan(
      decision('now'),
      decision('over', { invalid_at: DAY_2 }),
      edge('decision:now', 'decision:over'),
      edge('decision:now', 'task:T1'),
    );
    expect(entry(made, 'decision:now', 'decision:over', 'supports').data).toMatchObject({
      from: [entry(made, 'now').key],
      to_outside: 'decision:over',
    });
    expect(entry(made, 'decision:now', 'task:T1', 'supports').data).toMatchObject({
      to_outside: 'task:T1',
    });
  });

  it('gives an entry that ended as it began one millisecond', () => {
    expect(entry(plan(decision('a', { invalid_at: DAY_1 })), 'a')).toMatchObject({
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-01-01T00:00:00.001Z',
    });
  });

  it('takes no start from a date that is not reliably UTC', () => {
    const made = plan(row('pipeline_manifest', { id: 'a', content: 'x', created_at: DAY_1 }));
    expect(entry(made, 'a').from).toBe('1970-01-01T00:00:00.000Z');
  });
});

it('names nothing of the row or the project in a key, and keeps projects apart', () => {
  const one = plan(decision('D001')).entries[0]?.key;
  const other = { scope: 'project', projectId: 'synthetic-two' } as const;
  expect(one).toMatch(/^decision\.[a-z]{40}$/);
  expect(planAkbEntries([decision('D001')], other, NOW).entries[0]?.key).not.toBe(one);
  expect(memorySpace(PROJECT)).toMatch(/^project:[a-z]{40}$/);
  expect(memorySpace(PROJECT)).not.toBe(memorySpace(other));
});

it('holds back a row that no AKB entry can hold, and refuses a table without a rule', () => {
  const made = plan(decision('long', { rationale: 'x'.repeat(1_000_000) }));
  expect(made).toMatchObject({ entries: [], held: [{ key: ['long'] }] });
  expect(() => plan(row('brain_unknown', { id: 'a' }))).toThrow(/brain_unknown has no rule/);
});
