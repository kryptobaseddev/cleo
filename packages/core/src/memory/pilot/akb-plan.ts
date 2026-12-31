/**
 * Which AKB entry each carried memory or document row becomes, or why it stays
 * in SQLite (T16181). Pure: no store is opened.
 *
 * The row itself decides who may read it, and doubt closes it: such an entry is
 * `restricted`, which only the export and its proof may read. AKB cannot erase
 * from a project or shared space, so what belongs to one peer or describes the
 * user is not carried at all, nor what was made from it, wherever the store says
 * so. The row that a private one was made from goes with it where it has the same
 * words, as with a preference of the user.
 *
 * The store does not say so, and private words may be carried, in
 * - patterns and learnings that a model wrote from other rows (specialists,
 *   observer-reflector, sleep and dream consolidation, transcript extraction);
 * - decisions from transcript extraction, which are open to `internal` readers,
 *   the widest audience here. Those whose rationale has a form it writes are
 *   closed; the others look like any decision of an agent;
 * - notes of the observer, which name only the sources that the model listed;
 * - documents and manifests, a copy in another store, and all that was made from
 *   a private row that is gone.
 *
 * Every entry holds its source row cell by cell in `origin`, which is
 * restricted. All else is made from it for readers and search. Ties are
 * restricted too: SQLite answers for the graph, so nobody reads them here.
 *
 * @task T16181
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-plan
 */

import { createHash } from 'node:crypto';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  MemoryAkbEntry,
  MemoryAkbPlan,
  MemoryAudience,
  MemoryCarriedRow,
  MemoryHeldRow,
  MemoryStanding,
} from '@cleocode/contracts/memory/akb-export.js';
import type { MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import { CleoError } from '../../errors.js';
import { canonicalStoreTimestamp } from '../../store/sync/timestamp-canon.js';
import { rowLine } from './export.js';
import { memoryTablePlan } from './table-plan.js';

type Row = MemoryCarriedRow;

/** The most characters AKB takes as the data of one entry, less room for its small fields. */
const MOST_DATA = 1_000_000 - 2_000;
const EPOCH = '1970-01-01T00:00:00.000Z';

const text = { type: 'string' };
const link = { 'x-akb-relation': 'link' };
const origin = { ...text, 'x-akb-audience': 'restricted' };
const spaces = ['project', 'shared'];
/** One name, whose value is true: a {@link MemoryStanding}. */
const standing = {
  type: 'object',
  minProperties: 1,
  maxProperties: 1,
  additionalProperties: { const: true },
};
const says = (description: string) => ({
  description,
  spaces,
  required: ['text', 'standing', 'origin'],
  fields: { text, standing, origin },
});

/** The AKB schema of the pilot's files. */
export const MEMORY_AKB_SCHEMA = {
  akb: '1.0',
  name: 'cleo-memory',
  version: '1.0.0',
  extends: 'akb-core',
  audiences: {
    personal: { includes: ['internal'] },
    restricted: { includes: ['internal', 'personal'] },
  },
  spaces: { shared: { description: 'What the agents of one owner know in every project' } },
  kinds: {
    memory_decision: says('A decision, proposals included'),
    memory_pattern: says('A pattern'),
    memory_learning: says('A learning'),
    memory_observation: says('An observation'),
    memory_note: says('A note, an attention item or a manifest entry'),
    memory_document: says('A document or one version of it, without its stored bytes'),
    memory_node: says('A point of the memory graph'),
    memory_tie: {
      description: 'A directed tie. Each end is an entry here, or the name of something else',
      spaces,
      required: ['edge', 'origin'],
      fields: { edge: text, from: link, to: link, from_outside: text, to_outside: text, origin },
    },
  },
};

/**
 * The title of every entry. AKB wants one and searches its words, and the row has none for it:
 * its kind stands in `kind`, and as a word here it would find every row of that kind.
 */
const NO_TITLE = '-';

/** One end of a tie: its name, and the rows it may mean, the best first. */
interface End {
  readonly name: string;
  readonly rows: ReadonlyArray<readonly [table: string, column: string, value: string]>;
}

interface EntryRule {
  readonly kind: Exclude<keyof typeof MEMORY_AKB_SCHEMA.kinds, 'memory_tie'>;
  readonly key: readonly string[];
  /** The columns that say something, in reading order. */
  readonly says: readonly string[];
  /** Where the row names when it began and ended. */
  readonly start: string;
  readonly end?: string;
  /** The column that names the successor, and the one it names it by. */
  readonly next?: readonly [column: string, by: string];
  readonly status?: string;
  readonly audience: MemoryAudience;
}

interface TieRule {
  readonly kind: 'memory_tie';
  readonly key: readonly string[];
  readonly from: (row: Row) => End;
  readonly to: (row: Row) => End;
  readonly edge: (row: Row) => string;
  readonly start?: string;
}

const cellOf = (row: Row, column: string) =>
  row.cells.find((cell) => cell.column === column)?.value ?? null;

/**
 * What a cell says, for people and search.
 *
 * @param row - The row.
 * @param column - Its column.
 * @returns The text, `''` for none.
 * @task T16181
 */
export function textOf(row: Row, column: string): string {
  const value = cellOf(row, column);
  if (value === null) return '';
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value);
}

/**
 * A status as an entry holds it. AKB takes every text as a name but `__proto__`, so that one gets
 * a mark in front, and so does one that has the mark already.
 */
const standingAs = (word: string): MemoryStanding => ({
  [word.replace(/^~*__proto__$/, '~$&')]: true,
});

/**
 * The status that an entry holds, from a plan or as AKB tells it.
 *
 * @param data - The data of the entry.
 * @returns The word, such as `superseded`; none when the entry holds no status.
 * @task T16322
 */
export function standingOf({ standing }: Readonly<Record<string, unknown>>): string | undefined {
  const held = typeof standing === 'object' && standing !== null ? Object.entries(standing) : [];
  const [first, ...others] = held;
  if (first?.[1] !== true || others.length > 0) return undefined;
  return first[0].replace(/^~(~*__proto__)$/, '$1');
}

/** Tables that a graph id such as `decision:D001` leads to. */
const NODE_TABLES = new Map([
  ['decision', 'brain_decisions'],
  ['pattern', 'brain_patterns'],
  ['learning', 'brain_learnings'],
  ['observation', 'brain_observations'],
  ['sticky', 'brain_sticky_notes'],
]);
/** The tables of memories, and the column whose text a copy repeats. */
const BODIES = new Map([
  ['brain_decisions', 'decision'],
  ['brain_patterns', 'pattern'],
  ['brain_learnings', 'insight'],
  ['brain_observations', 'narrative'],
  ['brain_sticky_notes', 'content'],
  ['brain_attention', 'content'],
]);
/**
 * The id a memory or a node has in the graph, which is the same for both.
 *
 * @param row - A row of any table.
 * @returns An id such as `decision:D001`; none for a row of another table.
 * @task T16245
 */
export function graphName(row: MemoryCarriedRow): string | undefined {
  if (row.table === 'brain_page_nodes') return textOf(row, 'id');
  const [type] = [...NODE_TABLES].find(([, table]) => table === row.table) ?? [];
  return type && `${type}:${textOf(row, 'id')}`;
}

/** Edges from what was made to what it was made from. */
const ORIGIN_EDGES: ReadonlySet<string> = new Set(['derived_from', 'summarizes', 'supersedes']);
/** Nodes that name work or code and repeat no memory. */
const PLAIN_NODES: ReadonlySet<string> = new Set(['task', 'epic', 'file', 'symbol', 'commit']);

function splitNode(id: string): readonly [type: string, id: string] {
  const at = id.indexOf(':');
  return at < 0 ? ['', id] : [id.slice(0, at), id.slice(at + 1)];
}

function node(name: string): End {
  const [type, id] = splitNode(name);
  const table = NODE_TABLES.get(type);
  return {
    name,
    rows: [
      ...(table === undefined ? [] : [[table, 'id', id] as const]),
      ['brain_page_nodes', 'id', name],
    ],
  };
}
const named = (table: string, column: string, value: string): End => ({
  name: `${table}:${value}`,
  rows: [[table, column, value]],
});

const MEMORY = { key: ['id'], start: 'created_at', end: 'invalid_at' } as const;
const MANIFEST = {
  kind: 'memory_note',
  key: ['id'],
  says: ['type', 'content'],
  start: 'created_at',
  status: 'status',
  audience: 'personal',
} as const;

/** One rule for each table the plan carries. A test compares the two, and the keys with the store. */
export const AKB_RULES: Readonly<Record<string, EntryRule | TieRule>> = {
  brain_decisions: {
    ...MEMORY,
    kind: 'memory_decision',
    says: ['decision', 'rationale'],
    next: ['superseded_by', 'id'],
    status: 'confirmation_state',
    audience: 'internal',
  },
  brain_patterns: {
    ...MEMORY,
    kind: 'memory_pattern',
    says: ['pattern', 'context', 'anti_pattern', 'mitigation'],
    start: 'extracted_at',
    audience: 'personal',
  },
  brain_learnings: {
    ...MEMORY,
    kind: 'memory_learning',
    says: ['insight', 'application'],
    audience: 'personal',
  },
  brain_observations: {
    ...MEMORY,
    kind: 'memory_observation',
    says: ['title', 'subtitle', 'narrative'],
    // Without an end date it still leads to its successor and is never current. The row
    // comes back as it was, its end unknown (T16365).
    next: ['superseded_by', 'id'],
    audience: 'personal',
  },
  brain_sticky_notes: {
    kind: 'memory_note',
    key: ['id'],
    says: ['content'],
    start: 'created_at',
    status: 'status',
    audience: 'personal',
  },
  brain_attention: {
    kind: 'memory_note',
    key: ['id'],
    says: ['content'],
    start: 'created_at',
    end: 'expires_at',
    status: 'status',
    audience: 'personal',
  },
  brain_page_nodes: {
    kind: 'memory_node',
    key: ['id'],
    says: ['label'],
    start: 'created_at',
    audience: 'personal',
  },
  docs_attachments: {
    kind: 'memory_document',
    key: ['id'],
    says: ['slug', 'summary', 'keywords', 'topics'],
    start: 'created_at',
    next: ['superseded_by', 'id'],
    status: 'lifecycle_status',
    audience: 'internal',
  },
  conduit_attachments: {
    kind: 'memory_document',
    key: ['slug'],
    says: ['title', 'slug', 'summary', 'keywords', 'topics'],
    start: 'created_at',
    end: 'expires_at',
    next: ['superseded_by_uid', 'uid'],
    status: 'lifecycle_status',
    audience: 'internal',
  },
  conduit_attachment_versions: {
    kind: 'memory_document',
    key: ['id'],
    says: ['slug', 'change_summary'],
    start: 'created_at',
    audience: 'internal',
  },
  docs_manifest_entries: { ...MANIFEST, says: ['title', 'topics_json', 'findings_json'] },
  docs_pipeline_manifest: MANIFEST,
  pipeline_manifest: MANIFEST,

  brain_page_edges: {
    kind: 'memory_tie',
    key: ['from_id', 'to_id', 'edge_type'],
    from: (row) => node(textOf(row, 'from_id')),
    to: (row) => node(textOf(row, 'to_id')),
    edge: (row) => textOf(row, 'edge_type'),
    start: 'created_at',
  },
  brain_memory_links: {
    kind: 'memory_tie',
    key: ['memory_type', 'memory_id', 'task_id', 'link_type'],
    from: (row) => node(`${textOf(row, 'memory_type')}:${textOf(row, 'memory_id')}`),
    to: (row) => node(`task:${textOf(row, 'task_id')}`),
    edge: (row) => textOf(row, 'link_type'),
    start: 'created_at',
  },
  brain_task_observations: {
    kind: 'memory_tie',
    key: ['id'],
    from: (row) => node(`observation:${textOf(row, 'observation_id')}`),
    to: (row) => node(`task:${textOf(row, 'task_id')}`),
    edge: (row) => textOf(row, 'link_type'),
    start: 'created_at',
  },
  brain_sticky_tags: {
    kind: 'memory_tie',
    key: ['sticky_id', 'tag'],
    from: (row) => node(`sticky:${textOf(row, 'sticky_id')}`),
    to: (row) => ({ name: `tag:${textOf(row, 'tag')}`, rows: [] }),
    edge: () => 'tagged',
  },
  docs_attachment_refs: {
    kind: 'memory_tie',
    key: ['attachment_id', 'owner_type', 'owner_id'],
    from: (row) => named('docs_attachments', 'id', textOf(row, 'attachment_id')),
    to: (row) => node(`${textOf(row, 'owner_type')}:${textOf(row, 'owner_id')}`),
    edge: () => 'attached',
    start: 'attached_at',
  },
  decision_adr_links: {
    kind: 'memory_tie',
    key: ['decision_id', 'adr_slug'],
    from: (row) => node(`decision:${textOf(row, 'decision_id')}`),
    to: (row) => named('docs_attachments', 'slug', textOf(row, 'adr_slug')),
    edge: (row) => textOf(row, 'status'),
    start: 'created_at',
  },
  conduit_doc_heads: {
    kind: 'memory_tie',
    key: ['attachment_uid'],
    from: (row) => named('conduit_attachments', 'uid', textOf(row, 'attachment_uid')),
    to: (row) => named('conduit_attachment_versions', 'uid', textOf(row, 'head_version_uid')),
    edge: () => 'head',
    start: 'updated_at',
  },
  docs_wikilinks: {
    kind: 'memory_tie',
    key: ['from_slug', 'to_slug', 'relation'],
    from: (row) => named('docs_attachments', 'slug', textOf(row, 'from_slug')),
    to: (row) => named('docs_attachments', 'slug', textOf(row, 'to_slug')),
    edge: (row) => textOf(row, 'relation'),
    start: 'derived_at',
  },
};

/** Forty letters of a hash. AKB refuses names that seem to hold a version, as digits can. */
const letters = (value: string): string =>
  createHash('sha256')
    .update(value)
    .digest('hex')
    .slice(0, 40)
    .replace(/\d/g, (digit) => String.fromCharCode(103 + Number(digit)));

/**
 * The AKB space of one store. A caller of another project may not enter it.
 *
 * @param scope - The store.
 * @returns A name that does not say which project it is.
 */
export const memorySpace = (scope: MemoryStoreScope): string =>
  scope.scope === 'global' ? 'shared:host' : `project:${letters(scope.projectId)}`;

/** Text without what AKB would read as an embedded fact or a mark, and without NUL. */
const readable = (value: string): string =>
  value
    .replaceAll('\0', ' ')
    .replace(/\{(?=\{)/g, '{ ')
    .replace(/\[(?=unavailable)/g, '(');

/**
 * The text of the entry that a row becomes.
 *
 * @param table - The row's table.
 * @param textIn - What one of its columns says, `''` for nothing.
 * @returns What its columns say, in reading order.
 * @task T16245
 */
export function entryText(table: string, textIn: (column: string) => string): string {
  const rule = AKB_RULES[table];
  const says = rule && rule.kind !== 'memory_tie' ? rule.says : [];
  const said = says.map((column) => readable(textIn(column))).filter(Boolean);
  return said.join('\n\n') || '(empty)';
}

/** The row as plain ASCII, with nothing in it that AKB reads as a fact or a mark. */
const originOf = (row: Row): string =>
  rowLine(row.table, row.cells)
    .trimEnd()
    .replace(
      /[\u007f-\uffff]|\{(?=\{)|\[(?=unavailable)/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );

/** Why AKB may not hold this row at all: nothing could erase it there. */
function privateReason(row: Row): string | undefined {
  const peer = textOf(row, 'peer_id');
  if (peer !== '' && peer !== 'global') return 'belongs to one peer';
  if (row.table !== 'brain_observations') return undefined;
  const source = textOf(row, 'source_type');
  if (source === 'user-preference-specialist') return 'describes the user';
  // The writer of peer insights names no peer (memory/dialectic-evaluator.ts), so only the
  // shape tells. A match can be wrong either way; it only ever holds a row back.
  if (source === 'agent' && textOf(row, 'narrative').startsWith(`[${textOf(row, 'title')}]`)) {
    return 'has the shape of an insight about one peer';
  }
  return undefined;
}

/**
 * Whether a decision reads as transcript extraction writes it: these words when
 * no reason was found, or all from "because" on (memory/llm-extraction.ts,
 * memory/transcript-extractor.ts). It leaves no other mark. A decision that an
 * agent worded so is closed too.
 */
const seemsExtracted = (row: Row): boolean =>
  row.table === 'brain_decisions' &&
  textOf(row, 'type') === 'technical' &&
  /^(See justification$|because )/i.test(textOf(row, 'rationale'));

type Find = (table: string, column: string, value: string) => Row | undefined;

/**
 * The row whose words this one repeats: the memory that a graph node names, the
 * registry row that a document's identity mirrors (store/conduit-doc-history.ts),
 * or the document of a version.
 */
function repeatedBy(row: Row, find: Find): Row | undefined {
  if (row.table === 'conduit_attachments') {
    return find('docs_attachments', 'slug', textOf(row, 'slug'));
  }
  if (row.table === 'conduit_attachment_versions') {
    return (
      find('conduit_attachments', 'uid', textOf(row, 'attachment_uid')) ??
      find('docs_attachments', 'slug', textOf(row, 'slug'))
    );
  }
  if (row.table !== 'brain_page_nodes') return undefined;
  const [type, id] = splitNode(textOf(row, 'id'));
  return find(NODE_TABLES.get(type) ?? '', 'id', id);
}

/** The row an end of a tie names, the memory before the node that repeats it. */
const rowAt = ({ rows }: End, find: Find): Row | undefined =>
  rows.map(([table, column, value]) => find(table, column, value)).find(Boolean);

/** The ids in a JSON array or a list with commas. */
const idsIn = (list: string): readonly string[] => list.match(/[^\s"'[\],]+/g) ?? [];

/** Rows that hold private text and all that was made from them, each with its reason. */
function privateRows(rows: readonly Row[], find: Find): Map<Row, string> {
  const reasons = new Map<Row, string>();
  const copies = new Map<Row, Row[]>();
  const made = (source: Row | undefined, copy: Row | undefined): void => {
    if (!source || !copy) return;
    const others = copies.get(source);
    if (others) others.push(copy);
    else copies.set(source, [copy]);
  };
  const byText = new Map<string, Row>();
  for (const row of rows) {
    const reason = privateReason(row);
    if (reason) reasons.set(row, reason);
    if (textOf(row, 'source_type') === 'user-preference-specialist') {
      // It copies the text of the observation it names (memory/specialists.ts).
      for (const id of idsIn(textOf(row, 'source_ids'))) {
        const source = find('brain_observations', 'id', id);
        if (source && !reasons.has(source)) {
          reasons.set(source, 'has the words of a row that describes the user');
        }
      }
    }
    if (row.table === 'brain_page_edges' && ORIGIN_EDGES.has(textOf(row, 'edge_type'))) {
      made(rowAt(node(textOf(row, 'to_id')), find), rowAt(node(textOf(row, 'from_id')), find));
    }
    if (row.table === 'brain_page_nodes') {
      const source = repeatedBy(row, find);
      made(source, row);
      const type = splitNode(textOf(row, 'id'))[0];
      if (!source && !PLAIN_NODES.has(type) && type !== 'llmtxt') {
        reasons.set(row, 'repeats something that is not carried');
      }
    }
    const body = BODIES.get(row.table);
    if (body === undefined) continue;
    // The observer names what it compressed in its text alone (memory/observer-reflector.ts).
    const noted = /\(compressed from: ([^)]*)\)\s*$/.exec(textOf(row, 'narrative'))?.[1] ?? '';
    const named = ['supersedes', 'source_ids', 'provenance_chain'].map((c) => textOf(row, c));
    for (const id of idsIn([...named, noted].join(' '))) {
      for (const table of BODIES.keys()) made(find(table, 'id', id), row);
    }
    made(row, find(row.table, 'id', textOf(row, 'superseded_by')));
    // Promotion copies the text and leaves no other trace (memory/brain-lifecycle.ts).
    const text = (textOf(row, body) || textOf(row, 'title')).trim();
    const twin = byText.get(text);
    made(twin, row);
    made(row, twin);
    if (text !== '' && !twin) byText.set(text, row);
  }
  // A map also visits what is added to it on the way.
  for (const source of reasons.keys()) {
    for (const copy of copies.get(source) ?? []) {
      if (reasons.has(copy)) continue;
      const how = copy.table === 'brain_page_nodes' ? 'repeats' : 'was made from';
      reasons.set(copy, `${how} a row that is held back`);
    }
  }
  return reasons;
}

/**
 * Work out what the rows of one store become.
 *
 * @param rows - Every row the table plan carries, from one snapshot.
 * @param scope - The store they come from.
 * @param now - When this is asked. A tie leads only to what applies then, and names the rest.
 * @returns Each row once: as an entry, or held back with its reason.
 * @throws {CleoError} When a table has no rule.
 * @task T16181
 */
export function planAkbEntries(
  rows: readonly Row[],
  scope: MemoryStoreScope,
  now: Date = new Date(),
): MemoryAkbPlan {
  const speaking: Array<[row: Row, rule: EntryRule]> = [];
  const ties: Array<[row: Row, rule: TieRule]> = [];
  const byTable = new Map<string, Row[]>();
  for (const row of rows) {
    const rule = AKB_RULES[row.table];
    if (!rule) {
      // @sync-invariant none:input-shape a carried table without a rule stops the export before it writes
      throw new CleoError(ExitCode.VALIDATION_ERROR, `${row.table} has no rule for AKB`, {
        fix: 'Add one to AKB_RULES in packages/core/src/memory/pilot/akb-plan.ts.',
      });
    }
    if (rule.kind === 'memory_tie') ties.push([row, rule]);
    else speaking.push([row, rule]);
    const others = byTable.get(row.table);
    if (others) others.push(row);
    else byTable.set(row.table, [row]);
  }

  const indexes = new Map<string, Map<string, Row | null>>();
  /** The one row that holds this value. None when several do: nothing tells which is meant. */
  const find = (table: string, column: string, value: string): Row | undefined => {
    if (value === '') return undefined;
    const name = `${table} ${column}`;
    let index = indexes.get(name);
    if (!index) {
      index = new Map();
      for (const row of byTable.get(table) ?? []) {
        const held = textOf(row, column);
        index.set(held, index.has(held) ? null : row);
      }
      indexes.set(name, index);
    }
    return index.get(value) ?? undefined;
  };

  const dates = new Map(
    [...byTable.keys()].map((table) => [table, memoryTablePlan(scope.scope, table)?.dates]),
  );
  /** A stored moment as an instant; none when it is no date or not reliably UTC. */
  const moment = (row: Row, column: string | undefined): string | undefined => {
    if (column === undefined) return undefined;
    const form = dates.get(row.table)?.[column];
    let at: string | null = null;
    if (form === 'utc-text') at = canonicalStoreTimestamp(textOf(row, column));
    if (form === 'utc-ms') {
      const date = new Date(Number(cellOf(row, column) ?? Number.NaN));
      if (!Number.isNaN(date.getTime())) at = date.toISOString();
    }
    return at !== null && at >= EPOCH && at < '9000' ? at : undefined;
  };

  const hidden = privateRows(rows, find);
  const held = new Map(hidden);
  const origins = new Map(rows.map((row) => [row, originOf(row)]));
  const originFor = (row: Row): string => origins.get(row) ?? '';
  for (const [row, rule] of speaking) {
    if (held.has(row)) continue;
    const said = [...rule.says, rule.status ?? ''].map((column) => readable(textOf(row, column)));
    if (JSON.stringify([said, originFor(row)]).length > MOST_DATA) {
      held.set(row, 'is too large for one AKB entry');
    }
  }
  for (const [row, rule] of ties) {
    const ends = [rule.from(row), rule.to(row)].map((end) => rowAt(end, find));
    if (ends.some((end) => end && hidden.has(end))) {
      held.set(row, 'leads to a row that is held back');
      // A tie names both ends a second time beside its row.
    } else if (JSON.stringify(originFor(row)).length * 2 > MOST_DATA) {
      held.set(row, 'is too large for one AKB entry');
    }
  }

  const closed = new Set<Row>();
  for (const [row, rule] of speaking) {
    const scopeOfPeer = textOf(row, 'peer_scope');
    const type = splitNode(textOf(row, 'id'))[0];
    const doubtful =
      !['', 'project', 'global'].includes(scopeOfPeer) ||
      seemsExtracted(row) ||
      cellOf(row, 'expired_at') !== null ||
      ['agent', 'session'].includes(textOf(row, 'scope_kind')) ||
      (rule.end !== undefined && cellOf(row, rule.end) !== null && !moment(row, rule.end)) ||
      (row.table === 'brain_page_nodes' && !PLAIN_NODES.has(type) && !repeatedBy(row, find));
    if (doubtful) closed.add(row);
  }
  // As the product reads it (memory/eligibility.ts): the status says so too, and so does a
  // successor without a name, which no row can be found by.
  const wasReplaced = (row: Row, rule: EntryRule): boolean =>
    rule.next !== undefined &&
    (cellOf(row, rule.next[0]) !== null ||
      (rule.status !== undefined && textOf(row, rule.status) === 'superseded'));
  const audienceOf = (row: Row, rule: EntryRule): MemoryAudience => {
    if (closed.has(row)) return 'restricted';
    // It ends where its own successor begins.
    if (wasReplaced(row, rule)) return rule.audience;
    // What repeats a row is never more open, and has no end of its own: open, it would
    // still say the words of a row that was replaced or has ended.
    const source = repeatedBy(row, find);
    const its = source && AKB_RULES[source.table];
    if (!source || !its || its.kind === 'memory_tie') return rule.audience;
    const over =
      wasReplaced(source, its) ||
      moment(source, its.end) !== undefined ||
      audienceOf(source, its) === 'restricted';
    return over ? 'restricted' : rule.audience;
  };

  // AKB ties a row to its successor only while the time between them is certain and the same
  // callers may read both. Otherwise the older one is closed: open, it would read as if
  // nothing had replaced it.
  const heirs = new Map<Row, readonly [heir: Row, rule: EntryRule]>();
  for (const [row, rule] of speaking) {
    if (!rule.next || !wasReplaced(row, rule)) continue;
    const heir = find(row.table, rule.next[1], textOf(row, rule.next[0]));
    const [older, newer] = [moment(row, rule.start), heir && moment(heir, rule.start)];
    if (heir && !held.has(heir) && older && newer && older < newer) heirs.set(row, [heir, rule]);
    else closed.add(row);
  }
  for (let again = true; again; ) {
    again = false;
    for (const [row, [heir, rule]] of heirs) {
      if (audienceOf(row, rule) === audienceOf(heir, rule)) continue;
      heirs.delete(row);
      closed.add(row);
      again = true;
    }
  }

  const idOf = (row: Row): string[] => (AKB_RULES[row.table]?.key ?? []).map((c) => textOf(row, c));
  /**
   * AKB searches the words of a key too, and completes a word that is asked for by its beginning
   * alone. It does so for letters only, so behind a digit no beginning reaches the hash. Without
   * the digit a row was found by what its hash happened to begin with, and by its kind. The hash
   * covers the table, so no two kinds share a key.
   */
  const keyOf = (row: Row): string => {
    const id = (AKB_RULES[row.table]?.key ?? []).map((column) => {
      const value = cellOf(row, column);
      return value instanceof Uint8Array ? Buffer.from(value).toString('hex') : String(value);
    });
    return `0${letters(JSON.stringify([memorySpace(scope), row.table, ...id]))}`;
  };

  const made = new Map<Row, MemoryAkbEntry>();
  for (const [row, rule] of speaking) {
    if (held.has(row)) continue;
    const from = moment(row, rule.start) ?? EPOCH;
    const ended = moment(row, rule.end);
    // AKB needs some time between the two.
    let to = ended && ended <= from ? new Date(Date.parse(from) + 1).toISOString() : ended;
    const heir = heirs.get(row)?.[0];
    const taken = heir && moment(heir, rule.start);
    if (taken && (!to || taken < to)) to = taken;
    // Names are not read for facts and marks, so only NUL is changed, which AKB takes nowhere.
    let status = (rule.status && textOf(row, rule.status).replaceAll('\0', ' ')) || 'unverified';
    if (ended) status = 'invalidated';
    if (wasReplaced(row, rule)) status = 'superseded';
    const text = entryText(row.table, (column) => textOf(row, column));
    made.set(row, {
      row,
      id: idOf(row),
      key: keyOf(row),
      kind: rule.kind,
      title: NO_TITLE,
      audience: audienceOf(row, rule),
      from,
      to: to ?? null,
      ...(heir ? { successor: keyOf(heir) } : {}),
      data: { text, standing: standingAs(status), origin: originFor(row) },
    });
  }

  const asked = now.toISOString();
  /** The entry an end leads to, or its name when none applies now. */
  const endOf = (side: 'from' | 'to', { name, rows: means }: End) => {
    for (const [table, column, value] of means) {
      const row = find(table, column, value);
      const entry = row && made.get(row);
      if (entry && entry.to === null && entry.from <= asked) return { [side]: [entry.key] };
    }
    return { [`${side}_outside`]: readable(name) };
  };
  const tied = ties
    .filter(([row]) => !held.has(row))
    .map(
      ([row, rule]): MemoryAkbEntry => ({
        row,
        id: idOf(row),
        key: keyOf(row),
        kind: rule.kind,
        title: NO_TITLE,
        audience: 'restricted',
        from: moment(row, rule.start) ?? EPOCH,
        to: null,
        data: {
          edge: readable(rule.edge(row)),
          ...endOf('from', rule.from(row)),
          ...endOf('to', rule.to(row)),
          origin: originFor(row),
        },
      }),
    );
  const stays = [...held].map(
    ([row, reason]): MemoryHeldRow => ({ row, table: row.table, key: idOf(row), reason }),
  );
  return { entries: [...made.values(), ...tied], held: stays };
}
