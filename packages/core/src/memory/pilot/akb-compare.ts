/**
 * Asks a synthetic store and its finished AKB export the same questions and
 * says where the answers differ (T16245). SQLite stays the authority: no command
 * calls this, and nobody is answered from it.
 *
 * SQLite answers with the product's own readers, on one read-only snapshot, so
 * they write no telemetry: `fetchBrainEntries`, `BrainDataAccessor.getNeighbors`,
 * `traceBrainGraph` and `searchBrainSnapshot`, and for the global store
 * `fetchGlobalBrain` and `findGlobalBrain`. Those two know decisions and
 * observations only. So a global pattern or learning is read from the rows of the
 * plan and reported apart, and a global search is compared on those two types.
 *
 * The graph is asked twice in SQLite: as it is, and without what the plan holds
 * back or leaves behind, and without memory links that have no edge: AKB holds
 * their rows, which the proof checks, and follows edges only. The second answer
 * is what AKB must give. What only the
 * first one has stays in SQLite.
 *
 * First the proof of the whole export runs on that snapshot, for the rows that no
 * question asks for. What a row should become is taken from the plan there and
 * here. So this does not find where the plan itself is wrong.
 *
 * @task T16245
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-compare
 */

import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type {
  MemoryAnswerTallies,
  MemoryAnswerTally,
  MemoryComparison,
  MemoryFindComparison,
  MemoryIndexUse,
  MemoryQuestions,
  MemoryRowKind,
} from '@cleocode/contracts/memory/akb-compare.js';
import type {
  AkbActor,
  AkbReader,
  AkbSearchHit,
  AkbSearchIndex,
} from '@cleocode/contracts/memory/akb-engine.js';
import type {
  MemoryAkbEntry,
  MemoryAkbPlan,
  MemoryCarriedRow,
} from '@cleocode/contracts/memory/akb-export.js';
import type { MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import { loadNodeSqliteDrizzle } from '../../store/drizzle-node-sqlite.js';
import { BrainDataAccessor } from '../../store/memory-accessor.js';
import { openCleoDbSnapshot } from '../../store/open-cleo-db.js';
import { BRAIN_EDGE_TYPES } from '../../store/schema/memory-schema.js';
import { searchBrainSnapshot } from '../brain-search.js';
import { graphMemoryAuthority } from '../eligibility.js';
import { fetchGlobalBrain, findGlobalBrain } from '../global-brain.js';
import { traceBrainGraph } from '../graph-queries.js';
import { fetchBrainEntries } from '../retrieval/fetch.js';
import { parseIdPrefix } from '../retrieval/timeline.js';
import { loadAkbEngine } from './akb-engine.js';
import { type MemoryAkbExportOptions, refuseRealStore } from './akb-export.js';
import { entryText, graphName, memorySpace, planAkbEntries, textOf } from './akb-plan.js';
import { type Holdings, heldRow, memoryReader, proveMemoryAkb, readHoldings } from './akb-proof.js';
import { exportMemoryTables } from './export.js';

/** The product's default depth of a trace. */
const DEPTH = 3;
/** How many answers of a search are compared. */
const FIRST = 10;
/** How many AKB is asked for: it also finds nodes, notes and documents, which are left out. */
const ASKED = 200;
/** The most UTF-16 units that AKB shows of a text. */
const SNIPPET = 240;

/** What the pinned engine shows of a text: all of it, or its start, no character halved, and a sign. */
const snippetOf = (text: string): string =>
  text.length > SNIPPET ? `${text.slice(0, SNIPPET - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : text;

const KINDS = ['carried', 'replaced', 'ended', 'deleted', 'private'] as const;

type Tally = {
  -readonly [Part in keyof MemoryAnswerTally]: Part extends 'same' ? number : string[];
};
type Tallies = Record<MemoryRowKind, Tally>;
/** Rows of an answer by what a finding calls them. `place` is where the answer has the row. */
type Answer = ReadonlyMap<string, { readonly name: string; readonly place: string }>;
/** One source row, and the entry it became if it did. */
interface Planned {
  readonly row: MemoryCarriedRow;
  readonly entry?: MemoryAkbEntry;
}
interface Graph {
  neighbours(asked: string): Answer | Promise<Answer>;
  trace(asked: string): Answer | Promise<Answer>;
}

const emptyTally = (): Tally => ({
  same: 0,
  missing: [],
  extra: [],
  changed: [],
  misplaced: [],
  staysInSqlite: [],
});
const emptyTallies = (): Tallies => ({
  carried: emptyTally(),
  replaced: emptyTally(),
  ended: emptyTally(),
  deleted: emptyTally(),
  private: emptyTally(),
});

/** Every faulty part of a tally. */
const faults = ({ missing, extra, changed, misplaced }: MemoryAnswerTally): number =>
  missing.length + extra.length + changed.length + misplaced.length;
const compared = (tally: MemoryAnswerTally): number => tally.same + faults(tally);

/** The memories and the graph nodes of the store by graph id, and what the plan made of each. */
function plannedRows(plan: MemoryAkbPlan) {
  const memories = new Map<string, Planned>();
  const nodes = new Map<string, Planned>();
  const all: Planned[] = [
    ...plan.entries.map((entry) => ({ row: entry.row, entry })),
    ...plan.held,
  ];
  for (const { row, entry } of all) {
    const name = graphName(row);
    if (name === undefined) continue;
    const rows = row.table === 'brain_page_nodes' ? nodes : memories;
    rows.set(name, entry ? { row, entry } : { row });
  }
  const kindOf = (name: string): MemoryRowKind => {
    const found = memories.get(name) ?? nodes.get(name);
    if (!found) return 'deleted';
    if (!found.entry) return 'private';
    const { standing } = found.entry.data;
    if (standing === 'superseded') return 'replaced';
    return standing === 'invalidated' ? 'ended' : 'carried';
  };
  return { memories, kindOf };
}

/**
 * The graph as the product reads it from an open store. `followLinks` adds the
 * memory links that have no edge, which only the product's trace shows.
 */
function sqliteGraph(db: DatabaseSync, root: string, followLinks: boolean): Graph {
  const accessor = new BrainDataAccessor(loadNodeSqliteDrizzle()({ client: db }));
  return {
    // The accessor returns nodes without their edges, so it is asked for one type at a time.
    async neighbours(asked) {
      const answer = new Map<string, { name: string; place: string }>();
      for (const type of BRAIN_EDGE_TYPES) {
        for (const { id } of await accessor.getNeighbors(asked, type)) {
          answer.set(`${asked} ${type} ${id}`, { name: id, place: '' });
        }
      }
      return answer;
    },
    // Nodes of one depth and quality have no order among them.
    async trace(asked) {
      const nodes = await traceBrainGraph(root, asked, DEPTH, db, followLinks);
      return new Map(
        nodes.map(({ id, depth, qualityScore }) => [
          `${asked} ... ${id}`,
          { name: id, place: `${depth} ${qualityScore}` },
        ]),
      );
    },
  };
}

/** Hide from this connection the nodes and edges that the plan does not carry. The store is not written. */
function hideWhatStays(db: DatabaseSync, { entries }: MemoryAkbPlan): void {
  const ids = (table: string) =>
    JSON.stringify(entries.filter(({ row }) => row.table === table).map(({ id }) => id));
  // Private labels stay off the disk. A temporary table comes before the store's own.
  db.exec('PRAGMA temp_store = MEMORY');
  db.prepare(
    `CREATE TABLE temp.brain_page_nodes AS SELECT * FROM main.brain_page_nodes
      WHERE id IN (SELECT value ->> 0 FROM json_each(?))`,
  ).run(ids('brain_page_nodes'));
  db.prepare(
    `CREATE TABLE temp.brain_page_edges AS SELECT * FROM main.brain_page_edges
      WHERE (from_id, to_id, edge_type) IN
        (SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?))`,
  ).run(ids('brain_page_edges'));
}

/** The graph as AKB shows it to a reader, followed along the links of its ties. */
async function akbGraph(
  reader: AkbReader,
  actor: AkbActor,
  held: ReturnType<typeof entriesOf>,
): Promise<Graph> {
  const qualities = new Map<string, number>();
  const edges: Array<{ from: string; to: string; type: string; live: boolean }> = [];
  for (const { key, kind } of held.all) {
    if (kind !== 'memory_node' && kind !== 'memory_tie') continue;
    const entry = await reader.get(actor, key);
    const row = entry?.key === key ? heldRow(entry) : undefined;
    if (!entry || !row) continue;
    if (row.table === 'brain_page_nodes') {
      qualities.set(textOf(row, 'id'), Number(textOf(row, 'quality_score')));
    }
    if (row.table !== 'brain_page_edges') continue;
    const end = (side: 'from' | 'to'): string => {
      const link = entry.data[side];
      const name = Array.isArray(link) ? held.names.get(String(link[0])) : undefined;
      return name ?? String(entry.data[`${side}_outside`] ?? '');
    };
    const live = Number(textOf(row, 'weight')) > 0;
    edges.push({ from: end('from'), to: end('to'), type: String(entry.data.edge), live });
  }
  return {
    neighbours: (asked) =>
      new Map(
        edges
          .filter(({ from, to }) => from === asked && qualities.has(to))
          .map(({ to, type }) => [`${asked} ${type} ${to}`, { name: to, place: '' }]),
      ),
    trace(asked) {
      const depths = new Map<string, number>(qualities.has(asked) ? [[asked, 0]] : []);
      // A map also visits what is added to it on the way, so the nearest come first.
      for (const [name, depth] of depths) {
        if (depth === DEPTH) break;
        for (const { from, to, live } of edges) {
          if (!live || (from !== name && to !== name)) continue;
          const next = from === name ? to : from;
          if (!depths.has(next)) depths.set(next, depth + 1);
        }
      }
      return new Map(
        [...depths].flatMap(([name, depth]) => {
          const quality = qualities.get(name);
          if (quality === undefined) return [];
          return [[`${asked} ... ${name}`, { name, place: `${depth} ${quality}` }] as const];
        }),
      );
    },
  };
}

/** The entries of the file: all by key, and the graph ids that memories and nodes have. */
function entriesOf({ entries }: Holdings<string | undefined>, scope: MemoryStoreScope) {
  const prefix = `${memorySpace(scope)}/`;
  const all = [...entries].map(([path, stored]) => {
    const key = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    return { key, kind: stored.kind, from: stored.periods[0]?.[0], name: stored.kept };
  });
  const named = all.flatMap(({ name, ...entry }) =>
    name === undefined ? [] : [{ ...entry, name }],
  );
  const memories = named.filter(({ kind }) => kind !== 'memory_node');
  return {
    all,
    names: new Map(named.map(({ key, name }) => [key, name])),
    memories: new Map(memories.map((entry) => [entry.name, entry])),
    /** Only memories, as the product's search finds no nodes. */
    memoryNames: new Map(memories.map(({ key, name }) => [key, name])),
  };
}

/** Compare one answer about the graph. `whole` is SQLite's, `wanted` its part that is carried. */
function compareAnswer(
  tallies: Tallies,
  kindOf: (name: string) => MemoryRowKind,
  { whole, wanted, akb }: { whole: Answer; wanted: Answer; akb: Answer },
): void {
  for (const [label, { name, place }] of wanted) {
    const tally = tallies[kindOf(name)];
    const found = akb.get(label);
    if (!found) tally.missing.push(label);
    else if (found.place !== place) tally.misplaced.push(label);
    else tally.same++;
  }
  for (const [label, { name }] of akb) {
    if (!wanted.has(label)) tallies[kindOf(name)].extra.push(label);
  }
  for (const [label, { name }] of whole) {
    if (!wanted.has(label) && !akb.has(label)) tallies[kindOf(name)].staysInSqlite.push(label);
  }
}

/** The index an export saved beside its file. One that cannot be read is one that AKB refuses. */
function savedIndex(file: string): AkbSearchIndex {
  try {
    const saved: unknown = JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
    if (typeof saved === 'object' && saved && 'digest' in saved && 'content' in saved) {
      return { digest: String(saved.digest), content: String(saved.content) };
    }
  } catch {
    // Reported as a refusal of every search.
  }
  return { digest: '', content: '' };
}

/**
 * Search with an index, and infer whether AKB used it, which it does not say. It
 * reads the content only when it looks into the index. It reads `spaceFirst` once
 * then, and again only when it goes on to search the whole store. The engine is
 * pinned by its hash, and tests show all three cases.
 */
async function searchIndexed(
  reader: AkbReader,
  actor: AkbActor,
  query: string,
  index: AkbSearchIndex,
): Promise<{ hits: AkbSearchHit[]; use: 'hits' | 'refusals' | 'bypassed' }> {
  let consulted = false;
  let reads = 0;
  const hits = await reader.search(actor, query, {
    index: {
      digest: index.digest,
      get content() {
        consulted = true;
        return index.content;
      },
    },
    limit: ASKED,
    get spaceFirst() {
      reads++;
      return false;
    },
  });
  if (!consulted) return { hits, use: 'bypassed' };
  return { hits, use: reads === 1 ? 'hits' : 'refusals' };
}

/** What a comparison needs. */
export interface MemoryAkbCompareOptions extends Omit<MemoryAkbExportOptions, 'device'> {
  readonly questions: MemoryQuestions;
}

/**
 * Ask a store and its finished AKB export the same questions.
 *
 * @param options - The store, its export and the questions.
 * @returns Where the answers differ, by graph id and never by content. Only fetch,
 *   neighbours and trace must match, and a search with the saved index the one without.
 *   What a search in AKB finds must be open to the reader and apply now. Its order
 *   against that of SQLite is described, not judged.
 * @throws When the pilot is off, or the store or the file is not one it may read.
 * @example
 * ```ts
 * const { ok, fetch } = await compareMemoryAkb({ backend: 'akb', storePath, scope, file, questions });
 * ```
 * @task T16245
 */
export async function compareMemoryAkb({
  backend,
  storePath,
  scope,
  file,
  questions,
}: MemoryAkbCompareOptions): Promise<MemoryComparison> {
  const engine = loadAkbEngine(backend);
  refuseRealStore(storePath);
  const timing = {
    fetch: { sqlite: 0, akb: 0 },
    graph: { sqlite: 0, akb: 0 },
    find: { sqlite: 0, akb: 0, indexed: 0 },
  };
  const timed = async <Side extends string, T>(
    times: Record<Side, number>,
    side: Side,
    ask: () => T | Promise<T>,
  ): Promise<T> => {
    const start = performance.now();
    const answer = await ask();
    times[side] += performance.now() - start;
    return answer;
  };

  const everything = memoryReader(scope, 'restricted');
  const ordinary = memoryReader(scope, 'personal');
  const root = dirname(storePath);
  const reader = await engine.openStore(file);
  try {
    const snapshot = openCleoDbSnapshot(storePath);
    try {
      const { db } = snapshot;
      // One moment for the plan, the proof and every answer.
      db.exec('BEGIN');
      const moment = new Date().toISOString();
      const rows: MemoryCarriedRow[] = [];
      const report = exportMemoryTables(storePath, scope.scope, (row) => rows.push(row), db);
      const plan = planAkbEntries(rows, scope);
      const proof = await proveMemoryAkb(reader, scope, { report, plan });
      const { memories, kindOf } = plannedRows(plan);
      const byKey = new Map(plan.entries.map((entry) => [entry.key, entry]));
      const holdings = await readHoldings(reader, (_name, data) => {
        const row = heldRow({ data });
        return row && graphName(row);
      });
      const held = entriesOf(holdings, scope);
      const unplanned = held.all.filter(({ key }) => !byKey.has(key));
      // A memory and its node have one graph id.
      const disclosed = [...new Set(unplanned.map(({ key, name }) => name ?? key))];

      /** Whether the product's fetch does not read this one. */
      const onlyInPlan = (id: string): boolean =>
        scope.scope === 'global' && ['pattern', 'learning'].includes(parseIdPrefix(id) ?? '');
      /** What the columns of a memory say in SQLite; none when it has no such row. */
      const fetchSqlite = async (
        id: string,
        name: string,
      ): Promise<((column: string) => string) | undefined> => {
        if (onlyInPlan(id)) {
          const row = memories.get(name)?.row;
          return row && ((column) => textOf(row, column));
        }
        const [found] =
          scope.scope === 'global'
            ? await fetchGlobalBrain([id], db)
            : (
                await fetchBrainEntries(
                  root,
                  { ids: [id] },
                  loadNodeSqliteDrizzle()({ client: db }),
                )
              ).results;
        if (typeof found?.data !== 'object' || found.data === null) return undefined;
        const fields = new Map<string, unknown>(Object.entries(found.data));
        const field = (column: string) =>
          column.replace(/_([a-z])/g, (_all, letter: string) => letter.toUpperCase());
        return (column) => String(fields.get(field(column)) ?? '');
      };

      /**
       * Whether AKB says of a memory what SQLite does, at its own time and now. One that the plan
       * has as replaced and SQLite as current is `unended` when AKB says what the plan does.
       */
      const saysTheSame = async (
        name: string,
        { row, entry }: Planned,
        textIn: (column: string) => string,
      ): Promise<'same' | 'missing' | 'changed' | 'unended'> => {
        const there = held.memories.get(name);
        if (!there || !entry) return 'missing';
        const { key, from } = there;
        const inForce = graphMemoryAuthority(db, name, name.split(':', 1)[0] ?? '') === 'current';
        const half = inForce && entry.data.standing === 'superseded';
        const current = inForce && !half;
        // What is current may be closed to ordinary readers. What is not must not reach them.
        const [then, now] = await timed(timing.fetch, 'akb', async () => [
          await reader.get(everything, key, from === undefined ? {} : { at: from }),
          await reader.get(current ? everything : ordinary, key),
        ]);
        if (then?.key !== key) return 'missing';
        let heir: MemoryAkbEntry | undefined = entry;
        while (heir?.successor !== undefined) heir = byKey.get(heir.successor);
        const open = heir !== entry && heir?.to === null && heir.audience !== 'restricted';
        const leadsTo = current ? key : open ? heir?.key : undefined;
        const fits = then.data.text === entryText(row.table, textIn) && now?.key === leadsTo;
        if (!fits) return 'changed';
        return half ? 'unended' : 'same';
      };

      const fetch = emptyTallies();
      const fetchThroughPlan = emptyTallies();
      const unended: string[] = [];
      for (const id of new Set(questions.fetch)) {
        const name = `${parseIdPrefix(id)}:${id}`;
        const tally = (onlyInPlan(id) ? fetchThroughPlan : fetch)[kindOf(name)];
        const textIn = await timed(timing.fetch, 'sqlite', () => fetchSqlite(id, name));
        const source = memories.get(name);
        if (!textIn || !source?.entry) {
          if (held.memories.has(name)) tally.extra.push(name);
          else if (textIn) tally[source ? 'staysInSqlite' : 'missing'].push(name);
          else tally.same++;
          continue;
        }
        const verdict = await saysTheSame(name, source, textIn);
        if (verdict === 'same') tally.same++;
        else if (verdict === 'unended') unended.push(name);
        else tally[verdict].push(name);
      }

      const types: ReadonlySet<string> = new Set(
        scope.scope === 'global'
          ? ['decision', 'observation']
          : ['decision', 'pattern', 'learning', 'observation'],
      );
      const namesOf = (hits: readonly AkbSearchHit[]): string[] =>
        hits
          .flatMap(({ key }) => held.memoryNames.get(key) ?? [])
          .filter((name) => types.has(name.split(':', 1)[0] ?? ''))
          .slice(0, FIRST);
      const saved = savedIndex(file);
      const index = {
        hits: 0,
        refusals: 0,
        bypassed: 0,
        differing: [] as number[],
        rescored: [] as number[],
      } satisfies MemoryIndexUse;
      const space = memorySpace(scope);
      /** Whether the plan opens what was found to an ordinary reader, in this space. */
      const mayFind = (hit: AkbSearchHit): boolean => {
        const planned = hit.space === space ? byKey.get(hit.key) : undefined;
        return planned !== undefined && planned.audience !== 'restricted';
      };
      /** Whether what was found applied at the moment of the snapshot, and is shown in its own words. */
      const applies = ({ key, kind, title, snippet }: AkbSearchHit): boolean => {
        const planned = byKey.get(key);
        if (!planned || planned.from > moment) return false;
        if (planned.to !== null && planned.to <= moment) return false;
        if (kind !== planned.kind || title !== planned.title) return false;
        return snippet === snippetOf(String(planned.data.text));
      };
      const labelOf = (hit: AkbSearchHit): string =>
        hit.space === space ? (held.names.get(hit.key) ?? hit.key) : `${hit.space}/${hit.key}`;
      const find: MemoryFindComparison[] = [];
      for (const [nth, query] of questions.find.entries()) {
        const sqlite = await timed(timing.find, 'sqlite', async () => {
          const nameOf = ({ type, id }: { type: string; id: string }) => `${type}:${id}`;
          if (scope.scope === 'project') return searchBrainSnapshot(db, query, FIRST).map(nameOf);
          return (await findGlobalBrain(query, { limit: FIRST }, db)).map(nameOf);
        });
        const without = await timed(timing.find, 'akb', () =>
          reader.search(ordinary, query, { limit: ASKED }),
        );
        const indexed = await timed(timing.find, 'indexed', () =>
          searchIndexed(reader, ordinary, query, saved),
        );
        index[indexed.use]++;
        // The raw answers: a node, a tie or the eleventh hit counts as much as the first.
        const raw = [...without, ...indexed.hits];
        const forbidden = raw.filter((hit) => !mayFind(hit));
        const old = raw.filter((hit) => mayFind(hit) && !applies(hit));
        const [plain, byIndex] = [without, indexed.hits].map((hits) => ({
          order: hits.map((hit) => [hit.space, hit.key]),
          scores: hits.map(({ score }) => score),
        }));
        if (!isDeepStrictEqual(plain?.order, byIndex?.order)) index.differing.push(nth);
        else if (!isDeepStrictEqual(plain?.scores, byIndex?.scores)) index.rescored.push(nth);
        const akb = namesOf(without);
        const staysInSqlite = sqlite.filter((name) => kindOf(name) === 'private');
        find.push({
          overlap: sqlite.flatMap((name, at) =>
            akb.includes(name) ? [{ name, sqlite: at + 1, akb: akb.indexOf(name) + 1 }] : [],
          ),
          misses: sqlite
            .filter((name) => !akb.includes(name) && !staysInSqlite.includes(name))
            .map((name) => {
              return { name, closed: memories.get(name)?.entry?.audience === 'restricted' };
            }),
          extras: akb.filter((name) => !sqlite.includes(name)),
          disclosed: [...new Set(forbidden.map(labelOf))],
          outdated: [...new Set(old.map(labelOf))],
          staysInSqlite,
        });
      }

      // Last, as it hides rows from this connection for good.
      const asked = {
        neighbours: [...new Set(questions.neighbours)],
        trace: [...new Set(questions.trace)],
      };
      const askAll = async (graph: Graph) => {
        const answers = { neighbours: [] as Answer[], trace: [] as Answer[] };
        for (const name of asked.neighbours) answers.neighbours.push(await graph.neighbours(name));
        for (const name of asked.trace) answers.trace.push(await graph.trace(name));
        return answers;
      };
      const product = sqliteGraph(db, root, scope.scope === 'project');
      const whole = await timed(timing.graph, 'sqlite', () => askAll(product));
      hideWhatStays(db, plan);
      // A link without an edge stays in SQLite's trace. The proof checks that AKB has its row.
      const wanted = await askAll(sqliteGraph(db, root, false));
      const akb = await timed(timing.graph, 'akb', async () =>
        askAll(await akbGraph(reader, everything, held)),
      );
      const compareAll = (question: 'neighbours' | 'trace'): Tallies => {
        const tallies = emptyTallies();
        const none: Answer = new Map();
        for (const nth of asked[question].keys()) {
          compareAnswer(tallies, kindOf, {
            whole: whole[question][nth] ?? none,
            wanted: wanted[question][nth] ?? none,
            akb: akb[question][nth] ?? none,
          });
        }
        return tallies;
      };
      const neighbours = compareAll('neighbours');
      const trace = compareAll('trace');

      const judged: MemoryAnswerTally[] = [fetch, fetchThroughPlan, neighbours, trace].flatMap(
        (tallies: MemoryAnswerTallies) => KINDS.map((kind) => tallies[kind]),
      );
      const unproven = [
        ...KINDS.filter(
          (kind) => compared(fetch[kind]) + fetch[kind].staysInSqlite.length === 0,
        ).map((kind) => `fetch: nothing ${kind} was asked for`),
        ...(KINDS.some((kind) => compared(neighbours[kind]) > 0)
          ? []
          : ['neighbours: no row was compared']),
        ...(KINDS.some((kind) => compared(trace[kind]) > 0) ? [] : ['trace: no row was compared']),
        ...(find.some(({ overlap }) => overlap.length > 0) ? [] : ['find: no row was compared']),
      ];
      const ok =
        proof.ok &&
        disclosed.length === 0 &&
        unended.length === 0 &&
        find.every((one) => one.disclosed.length + one.outdated.length === 0) &&
        index.differing.length === 0 &&
        unproven.length === 0 &&
        judged.every((one) => faults(one) === 0);
      return {
        ok,
        proof,
        unproven,
        disclosed,
        unended,
        fetch,
        fetchThroughPlan,
        neighbours,
        trace,
        find,
        index,
        timing,
      };
    } finally {
      snapshot.close();
    }
  } finally {
    await reader.close();
  }
}
