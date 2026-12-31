/**
 * What each memory row becomes in AKB, on rows written by hand (T16181). Who may
 * read what is stated here on its own, not taken from the plan.
 *
 * @task T16181
 * @epic T14723
 */

import { DatabaseSync } from 'node:sqlite';
import type {
  MemoryAkbEntry,
  MemoryAkbPlan,
  MemoryCarriedRow,
} from '@cleocode/contracts/memory/akb-export.js';
import { describe, expect, it } from 'vitest';
import type { BrainDecisionRow } from '../../../store/schema/memory-schema.js';
import { camelRow } from '../../../store/typed-query.js';
import { isCurrentMemoryEntry, memoryEligibilityClause } from '../../eligibility.js';
import { scanObservationSupersedeEdges } from '../../supersede-repair.js';
import { AKB_RULES, memorySpace, planAkbEntries, standingOf } from '../akb-plan.js';

const PROJECT = { scope: 'project', projectId: 'synthetic-one' } as const;
const NOW = new Date('2026-06-01T00:00:00.000Z');
const DAY_1 = '2026-01-01 00:00:00';
const DAY_2 = '2026-01-02 00:00:00';
const DAY_3 = '2026-01-03 00:00:00';

type Cells = Readonly<Record<string, string | number | null>>;

function row(table: string, cells: Cells): MemoryCarriedRow {
  return {
    table,
    cells: Object.entries(cells).map(([column, value]) => {
      if (value === null) return { column, type: 'null', value };
      if (typeof value === 'number') return { column, type: 'integer', value: BigInt(value) };
      return { column, type: 'text', value: Buffer.from(value, 'utf8') };
    }),
  };
}

const decision = (id: string, more: Cells = {}) =>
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
const observation = (id: string, more: Cells = {}) =>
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
const edge = (from_id: string, to_id: string, edge_type = 'supports') =>
  row('brain_page_edges', { from_id, to_id, edge_type, created_at: DAY_1 });

const plan = (...rows: MemoryCarriedRow[]): MemoryAkbPlan => planAkbEntries(rows, PROJECT, NOW);
function entry(made: MemoryAkbPlan, ...id: string[]): MemoryAkbEntry {
  const found = made.entries.find((one) => JSON.stringify(one.id) === JSON.stringify(id));
  if (!found) throw new Error(`no entry for ${id.join(' ')}`);
  return found;
}

describe('who may read a row', () => {
  it.each([
    ['a decision', decision('a'), 'internal'],
    ...['See justification', 'because it is faster'].map(
      (rationale) =>
        [
          `a decision from a transcript: ${rationale}`,
          decision('a', { type: 'technical', rationale }),
          'restricted',
        ] as const,
    ),
    ['another technical decision', decision('a', { type: 'technical' }), 'internal'],
    ['an observation', observation('a'), 'personal'],
    ['a peer scope nobody knows', decision('a', { peer_scope: 'team' }), 'restricted'],
    ['an end date that is no date', decision('a', { invalid_at: 'soon' }), 'restricted'],
    ['an expiry nobody reads', observation('a', { expired_at: DAY_1 }), 'restricted'],
    ['a node for a task', node('task:T1'), 'personal'],
    ['a node for a document', node('llmtxt:a'), 'restricted'],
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

  const PRIVATE = decision('peer', { peer_id: 'someone', decision: 'private words' });
  const FROM = 'was made from a row that is held back';
  const REPEATS = 'repeats a row that is held back';

  it.each<[string, MemoryCarriedRow[], string[]]>([
    ['what belongs to a peer', [], []],
    [
      'what describes the user',
      [observation('user', { source_type: 'user-preference-specialist' })],
      ['describes the user'],
    ],
    [
      'an insight about a peer',
      [observation('insight', { source_type: 'agent', title: 'T', narrative: '[T] likes tea' })],
      ['has the shape of an insight about one peer'],
    ],
    ['the node of a private row', [node('decision:peer')], [REPEATS]],
    [
      'a tie to a private row',
      [edge('decision:peer', 'task:T1')],
      ['leads to a row that is held back'],
    ],
    ['a node for a message', [node('msg:a')], ['repeats something that is not carried']],
    [
      'a node for a memory that is gone',
      [node('decision:gone')],
      ['repeats something that is not carried'],
    ],
    ['a decision that names it as replaced', [decision('new', { supersedes: 'peer' })], [FROM]],
    ['what a deriver made from it', [observation('d', { source_ids: '["x","peer"]' })], [FROM]],
    ['what replaced it by hand', [observation('d', { provenance_chain: '["peer"]' })], [FROM]],
    [
      'what the observer compressed',
      [observation('d', { narrative: 'n (compressed from: x, peer)' })],
      [FROM],
    ],
    [
      'a pattern with its text',
      [row('brain_patterns', { id: 'p', pattern: 'private words', extracted_at: DAY_1 })],
      [FROM],
    ],
  ])('holds back %s', (_what, others, reasons) => {
    const made = plan(PRIVATE, ...others);
    expect(made.entries).toEqual([]);
    expect(made.held.map(({ reason }) => reason)).toEqual(['belongs to one peer', ...reasons]);
  });

  it.each([
    'derived_from',
    'summarizes',
    'supersedes',
  ])('holds back what is tied to it by %s', (type) => {
    const made = plan(PRIVATE, observation('d'), edge('observation:d', 'decision:peer', type));
    expect(made.held.map(({ key }) => key[0])).toEqual(['peer', 'd', 'observation:d']);
  });

  it('holds back the observation that a preference of the user repeats, and what is made of it', () => {
    const made = plan(
      observation('said', { superseded_by: 'sum' }),
      observation('sum', { created_at: DAY_2 }),
      observation('pref', { source_type: 'user-preference-specialist', source_ids: '["said"]' }),
      observation('other'),
    );
    expect(made.entries.map(({ id }) => id[0])).toEqual(['other']);
    expect(made.held.map(({ key, reason }) => [key[0], reason])).toEqual([
      ['pref', 'describes the user'],
      ['said', 'has the words of a row that describes the user'],
      ['sum', FROM],
    ]);
  });

  it('holds back a merged summary and all that replaced it, with their nodes', () => {
    const made = plan(
      // As consolidateMemories writes them: the summary names no peer and repeats the titles.
      observation('one', { peer_id: 'someone', title: 'secret', superseded_by: 'sum' }),
      observation('open', { superseded_by: 'sum' }),
      observation('sum', { source_type: 'agent', created_at: DAY_2, superseded_by: 'last' }),
      observation('last', { source_type: 'agent', created_at: DAY_3 }),
      node('observation:last'),
      node('observation:open'),
    );
    expect(made.held.map(({ key }) => key[0]).sort()).toEqual([
      'last',
      'observation:last',
      'one',
      'sum',
    ]);
    // An open row that was merged with them stays, closed: what replaced it is not here.
    expect(entry(made, 'open')).toMatchObject({ audience: 'restricted' });
  });

  it('carries the public rows that a private one replaced', () => {
    const made = plan(
      decision('old', { superseded_by: 'peer' }),
      decision('peer', { peer_id: 'someone', supersedes: 'old', created_at: DAY_2 }),
    );
    expect(made.entries.map(({ id }) => id[0])).toEqual(['old']);
  });

  it('closes a node together with its memory', () => {
    const made = plan(observation('a', { peer_scope: 'team' }), node('observation:a'));
    expect(entry(made, 'observation:a').audience).toBe('restricted');
  });

  const learning = (id: string, more: Cells = {}) =>
    row('brain_learnings', { id, insight: `learnt ${id}`, created_at: DAY_1, ...more });
  it.each<[string, MemoryCarriedRow[]]>([
    [
      'decision',
      [decision('old', { superseded_by: 'new' }), decision('new', { created_at: DAY_2 })],
    ],
    [
      'observation',
      [observation('old', { superseded_by: 'new' }), observation('new', { created_at: DAY_2 })],
    ],
    // A learning names no successor: it only ends.
    ['learning', [learning('old', { invalid_at: DAY_2 }), learning('new', { created_at: DAY_2 })]],
  ])('closes the node of a replaced %s, which would say its words as current', (type, rows) => {
    const made = plan(...rows, node(`${type}:old`), node(`${type}:new`));
    expect(entry(made, `${type}:old`).audience).toBe('restricted');
    expect(entry(made, `${type}:new`).audience).toBe('personal');
    // The memory itself stays open for its own time.
    expect(entry(made, 'old')).toMatchObject({ to: '2026-01-02T00:00:00.000Z' });
    expect(entry(made, 'old').audience).toBe(entry(made, 'new').audience);
  });

  it('closes a decision that only its status calls replaced, with its node', () => {
    const made = plan(decision('a', { confirmation_state: 'superseded' }), node('decision:a'));
    expect(made.entries.map(({ audience }) => audience)).toEqual(['restricted', 'restricted']);
  });

  it('closes what repeats a replaced document, unless that ends by itself', () => {
    const registry = (id: string, more: Cells = {}) =>
      row('docs_attachments', { id, slug: `doc-${id}`, created_at: DAY_1, ...more });
    const identity = (id: string, more: Cells = {}) =>
      row('conduit_attachments', {
        uid: `uid-${id}`,
        slug: `doc-${id}`,
        created_at: DAY_1,
        ...more,
      });
    const version = (id: string, more: Cells) =>
      row('conduit_attachment_versions', { id: `v-${id}`, created_at: DAY_1, ...more });
    const documents = [
      registry('old', { superseded_by: 'new' }),
      registry('new', { created_at: DAY_2 }),
      identity('new', { created_at: DAY_2 }),
      version('old', { attachment_uid: 'uid-old' }),
      version('older', { slug: 'doc-old' }),
      version('new', { attachment_uid: 'uid-new' }),
    ];
    const audiences = (made: MemoryAkbPlan) =>
      Object.fromEntries(
        made.entries.map(({ row: { table }, id, audience }) => [`${table} ${id}`, audience]),
      );
    const alike = {
      'docs_attachments old': 'internal',
      'docs_attachments new': 'internal',
      'conduit_attachments doc-new': 'internal',
      'conduit_attachment_versions v-old': 'restricted',
      'conduit_attachment_versions v-older': 'restricted',
      'conduit_attachment_versions v-new': 'internal',
    };
    // The identity was not told of the successor.
    expect(audiences(plan(...documents, identity('old')))).toEqual({
      ...alike,
      'conduit_attachments doc-old': 'restricted',
    });
    const told = plan(...documents, identity('old', { superseded_by_uid: 'uid-new' }));
    expect(audiences(told)).toEqual({ ...alike, 'conduit_attachments doc-old': 'internal' });
    expect(entry(told, 'doc-old').successor).toBe(entry(told, 'doc-new').key);
  });
});

/** Stated by hand: the proof takes these from the plan, so a fault in the plan shows only here. */
describe('each table and each kind of row', () => {
  const tables = new Set<string>();
  it.each<[string, Cells, string]>([
    ['brain_decisions', { id: 'a' }, 'internal'],
    ['brain_patterns', { id: 'a' }, 'personal'],
    ['brain_learnings', { id: 'a' }, 'personal'],
    ['brain_observations', { id: 'a' }, 'personal'],
    ['brain_sticky_notes', { id: 'a' }, 'personal'],
    ['brain_attention', { id: 'a' }, 'personal'],
    ['brain_page_nodes', { id: 'task:T1' }, 'personal'],
    ['docs_attachments', { id: 'a' }, 'internal'],
    ['conduit_attachments', { slug: 'a' }, 'internal'],
    ['conduit_attachment_versions', { id: 'a' }, 'internal'],
    ['docs_manifest_entries', { id: 'a' }, 'personal'],
    ['docs_pipeline_manifest', { id: 'a' }, 'personal'],
    ['pipeline_manifest', { id: 'a' }, 'personal'],
    ['brain_page_edges', { from_id: 'task:a', to_id: 'task:b' }, 'restricted'],
    ['brain_memory_links', { memory_type: 'decision', memory_id: 'a' }, 'restricted'],
    ['brain_task_observations', { id: 1, observation_id: 'a' }, 'restricted'],
    ['brain_sticky_tags', { sticky_id: 'a', tag: 'b' }, 'restricted'],
    ['docs_attachment_refs', { attachment_id: 'a' }, 'restricted'],
    ['decision_adr_links', { decision_id: 'a' }, 'restricted'],
    ['conduit_doc_heads', { attachment_uid: 'a' }, 'restricted'],
    ['docs_wikilinks', { from_slug: 'a', to_slug: 'b' }, 'restricted'],
  ])('%s', (table, cells, audience) => {
    expect(plan(row(table, cells)).entries).toMatchObject([{ audience }]);
    tables.add(table);
  });
  it('names every table', () => {
    expect([...tables].sort()).toEqual(Object.keys(AKB_RULES).sort());
  });

  const [ONE, TWO] = ['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'];
  const next = decision('next', { created_at: DAY_2 });
  it.each<[string, Cells, string, string, string | null, boolean]>([
    ['current', {}, 'unverified', ONE, null, false],
    ['accepted', { confirmation_state: 'accepted' }, 'accepted', ONE, null, false],
    ['proposed', { confirmation_state: 'proposed' }, 'proposed', ONE, null, false],
    ['ended', { invalid_at: DAY_2 }, 'invalidated', ONE, TWO, false],
    ['replaced', { superseded_by: 'next' }, 'superseded', ONE, TWO, true],
    [
      'replaced and ended later',
      { superseded_by: 'next', invalid_at: DAY_3 },
      'superseded',
      ONE,
      TWO,
      true,
    ],
    [
      'without a start',
      { created_at: null },
      'unverified',
      '1970-01-01T00:00:00.000Z',
      null,
      false,
    ],
  ])('a decision that is %s', (_what, more, standing, from, to, replaced) => {
    const made = plan(decision('a', more), next);
    const { successor, ...found } = entry(made, 'a');
    expect(found).toMatchObject({ audience: 'internal', from, to });
    expect(standingOf(found.data)).toBe(standing);
    expect(successor).toBe(replaced ? entry(made, 'next').key : undefined);
  });
});

it.each([
  [undefined],
  ['proposed'],
  [{}],
  [{ proposed: false }],
  [{ proposed: true, accepted: true }],
])('reads no status from %j', (standing) => {
  expect(standingOf({ standing })).toBeUndefined();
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
      data: { standing: { superseded: true } },
    });
    expect(entry(made, 'two')).toMatchObject({
      to: null,
      data: { standing: { unverified: true } },
    });
  });

  it.each<[string, MemoryCarriedRow[]]>([
    ['is missing', []],
    ['is held back', [decision('two', { created_at: DAY_2, peer_id: 'someone' })]],
    ['began no later', [decision('two')]],
    ['is less open', [decision('two', { created_at: DAY_2, peer_scope: 'team' })]],
  ])('closes the older one when its successor %s', (_what, others) => {
    const older = entry(plan(decision('one', next('two')), ...others), 'one');
    expect(older).toMatchObject({ audience: 'restricted' });
    expect(standingOf(older.data)).toBe('superseded');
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

/** Each memory table, with the column of its words. */
const WORDS = {
  brain_decisions: 'decision',
  brain_observations: 'narrative',
  brain_patterns: 'pattern',
  brain_learnings: 'insight',
} as const;
type State = readonly [state: string, cells: Cells, current: boolean];
const STATES: readonly State[] = [
  ['is current', {}, true],
  ['has ended', { invalid_at: DAY_2 }, false],
  ['has ended on what is no date', { invalid_at: 'soon' }, false],
];
/** Only decisions and observations have a column for these. */
const REPLACED: readonly State[] = [
  ['was replaced and has ended', { superseded_by: 'next', invalid_at: DAY_3 }, false],
  ['was replaced and has no end', { superseded_by: 'next' }, false],
  ['has an empty successor', { superseded_by: '' }, false],
  ['has a successor that is missing', { superseded_by: 'gone' }, false],
];

describe.each([
  ['brain_decisions', { superseded_by: null, confirmation_state: 'proposed' }],
  ['brain_observations', { superseded_by: null }],
  ['brain_patterns', {}],
  ['brain_learnings', {}],
] as const)('every statement of what is current, on a row of %s', (table, columns) => {
  it.each([
    ...STATES,
    ...('superseded_by' in columns ? REPLACED : []),
    ...('confirmation_state' in columns
      ? [['is replaced by its status alone', { confirmation_state: 'superseded' }, false] as const]
      : []),
  ])('that %s', (_state, more, current) => {
    const cellsOf = (id: string, start: string, others: Cells = {}): Cells => ({
      id,
      [WORDS[table]]: `words of ${id}`,
      [table === 'brain_patterns' ? 'extracted_at' : 'created_at']: start,
      invalid_at: null,
      ...columns,
      ...others,
    });
    const cells = cellsOf('a', DAY_1, more);
    const db = new DatabaseSync(':memory:');
    try {
      const names = Object.keys(cells);
      db.exec(`CREATE TABLE ${table} (${names.join(', ')});
        CREATE TABLE brain_page_edges (to_id, edge_type);
        INSERT INTO brain_page_edges VALUES ('observation:a', 'supersedes')`);
      db.prepare(`INSERT INTO ${table} VALUES (${names.map(() => '?').join(', ')})`).run(
        ...Object.values(cells),
      );
      const stored = db.prepare(`SELECT * FROM ${table}`).get() ?? {};
      const eligible = db.prepare(
        `SELECT id FROM ${table} WHERE id = 'a'${memoryEligibilityClause(table)}`,
      );
      expect(eligible.all()).toHaveLength(current ? 1 : 0);
      expect(isCurrentMemoryEntry(camelRow(stored) as BrainDecisionRow)).toBe(current);
      if (table === 'brain_observations') {
        expect(scanObservationSupersedeEdges(db).sampleIds).toEqual(current ? ['a'] : []);
      }
    } finally {
      db.close();
    }

    const made = plan(row(table, cells), row(table, cellsOf('next', DAY_2)));
    const { to, audience, successor } = entry(made, 'a');
    // Open to its ordinary readers, and without an end.
    expect(to === null && audience !== 'restricted').toBe(current);
    // Only a row that is there is linked to.
    const replaced = cells['superseded_by'] === 'next';
    expect(successor).toBe(replaced ? entry(made, 'next').key : undefined);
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
  const [made] = plan(decision('D001')).entries;
  const one = made?.key;
  const other = { scope: 'project', projectId: 'synthetic-two' } as const;
  // The digit keeps AKB from completing the beginning of a word to the letters.
  expect(one).toMatch(/^0[a-z]{40}$/);
  expect(made?.title).not.toMatch(/[\p{L}\p{N}]/u);
  expect(planAkbEntries([decision('D001')], other, NOW).entries[0]?.key).not.toBe(one);
  expect(memorySpace(PROJECT)).toMatch(/^project:[a-z]{40}$/);
  expect(memorySpace(PROJECT)).not.toBe(memorySpace(other));
});

it('holds back a row that no AKB entry can hold, and refuses a table without a rule', () => {
  const made = plan(decision('long', { rationale: 'x'.repeat(1_000_000) }));
  expect(made).toMatchObject({ entries: [], held: [{ key: ['long'] }] });
  expect(() => plan(row('brain_unknown', { id: 'a' }))).toThrow(/brain_unknown has no rule/);
});
