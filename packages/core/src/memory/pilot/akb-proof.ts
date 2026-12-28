/**
 * Reads an AKB memory file back and compares it with the snapshot it was made
 * from (T16181). Nothing here is asked of the export that wrote the file: the
 * rows come from the file alone, their digests from the snapshot (T16117), and
 * who may read them is tried out as callers who may and may not.
 *
 * What an entry should say beyond its row does come from the plan that wrote the
 * file: its audience, dates, successor and the ends of a tie. So this finds
 * where the file departs from the plan, not where the plan is wrong. For that,
 * `__tests__/akb-plan.test.ts` states them by hand.
 *
 * @task T16181
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-proof
 */

import type { AkbActor, AkbReader } from '@cleocode/contracts/memory/akb-engine.js';
import type {
  MemoryAkbEntry,
  MemoryAkbPlan,
  MemoryAudience,
  MemoryCarriedRow,
} from '@cleocode/contracts/memory/akb-export.js';
import type {
  MemoryProofReport,
  MemoryRowFinding,
  MemoryStoreScope,
  MemoryTableProof,
} from '@cleocode/contracts/memory/backend.js';
import type { MemoryExportReport } from '@cleocode/contracts/memory/table-plan.js';
import { combineDigests } from '../../store/migration-safety.js';
import { memorySpace } from './akb-plan.js';
import { cellsDigest, readRowLine, rowLine } from './export.js';

/** The last moment AKB knows: an entry that ends then has no end. */
const NO_END = '9999-12-31T23:59:59.999Z';

/** One entry as the file holds it now. */
interface StoredEntry {
  readonly kind: string;
  readonly title: string;
  readonly audience: string;
  readonly data: Readonly<Record<string, unknown>>;
  /** No tags, no pin and no override, as the export sets none. */
  readonly plain: boolean;
  readonly periods: ReadonlyArray<readonly [from: string, to: string]>;
  readonly successor?: string;
}

/**
 * A caller of one store's memory.
 *
 * @param scope - The store.
 * @param audience - The most this caller may read.
 * @returns The same caller each time, as a saved search index is made for one.
 */
export const memoryReader = (
  scope: MemoryStoreScope,
  audience: MemoryAudience | 'public',
): AkbActor => ({
  id: `cleo-memory-${audience}`,
  kind: 'agent',
  audience,
  spaces: [memorySpace(scope), 'main'],
});

/** Every entry that says something, by space and key. */
async function storedEntries(reader: AkbReader): Promise<Map<string, StoredEntry>> {
  const { tables } = await reader.dump();
  const names = new Map<unknown, string>();
  for (const { id, space, key } of tables.akb_entry ?? []) names.set(id, `${space}/${key}`);
  const successors = new Map<unknown, string | undefined>();
  for (const { entry_id, successor_id, retired_seq } of tables.akb_successor ?? []) {
    if (retired_seq === null) successors.set(entry_id, names.get(successor_id));
  }
  const periods = new Map<unknown, Array<readonly [string, string]>>();
  for (const { entry_id, valid_from, valid_to, retired_seq } of tables.akb_publication ?? []) {
    if (retired_seq !== null) continue;
    const others = periods.get(entry_id) ?? [];
    periods.set(entry_id, [...others, [String(valid_from), String(valid_to)]]);
  }
  const newest = new Map<unknown, Record<string, string | number | null>>();
  for (const revision of tables.akb_revision ?? []) {
    const other = newest.get(revision.entry_id);
    if (!other || Number(other.rev) < Number(revision.rev)) newest.set(revision.entry_id, revision);
  }
  const stored = new Map<string, StoredEntry>();
  for (const { id, kind } of tables.akb_entry ?? []) {
    const [name, revision, applies] = [names.get(id), newest.get(id), periods.get(id)];
    if (name === undefined || !revision || !applies) continue;
    const successor = successors.get(id);
    stored.set(name, {
      kind: String(kind),
      title: String(revision.title),
      audience: String(revision.audience),
      data: JSON.parse(String(revision.data)),
      plain: revision.tags === '[]' && revision.pinned === 0 && revision.layer === 0,
      periods: applies,
      ...(successor === undefined ? {} : { successor }),
    });
  }
  return stored;
}

/** The source row an entry holds; none when what it holds is no row. */
function heldRow({ data }: StoredEntry): MemoryCarriedRow | undefined {
  if (typeof data.origin !== 'string') return undefined;
  try {
    return readRowLine(data.origin);
  } catch {
    return undefined;
  }
}

/**
 * Take the rows of a store back from its AKB file.
 *
 * @param reader - The file, opened by the pilot's loader.
 * @returns Every carried row with the cells and types it had in SQLite, in no order. Private.
 * @example
 * ```ts
 * const rows = await takeBackMemoryRows(await engine.openStore(path));
 * ```
 * @task T16181
 */
export async function takeBackMemoryRows(reader: AkbReader): Promise<MemoryCarriedRow[]> {
  return [...(await storedEntries(reader)).values()].flatMap((entry) => heldRow(entry) ?? []);
}

/** The columns in which two rows differ, in the type or the value. */
function changedColumns(source: MemoryCarriedRow, copy: MemoryCarriedRow | undefined): string[] {
  if (source.table !== copy?.table) return ['every column'];
  const [before, after] = [source, copy].map(
    (row) => new Map(row.cells.map((cell) => [cell.column, rowLine('', [cell])])),
  );
  const columns = new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])]);
  return [...columns].filter((column) => before?.get(column) !== after?.get(column));
}

/** How the file's entry differs from what its source row asks for. */
function differences(entry: MemoryAkbEntry, stored: StoredEntry, space: string): string[] {
  const { origin: _source, ...asked } = entry.data;
  const { origin: _copy, ...held } = stored.data;
  const fields = [...new Set([...Object.keys(asked), ...Object.keys(held)])].filter(
    (field) => JSON.stringify(asked[field]) !== JSON.stringify(held[field]),
  );
  const [period, ...more] = stored.periods;
  const heir = entry.successor && `${space}/${entry.successor}`;
  return [
    ...changedColumns(entry.row, heldRow(stored)).map((column) => `${column} was changed`),
    ...fields.map((field) => `the entry's ${field} was changed`),
    ...(stored.kind === entry.kind && stored.title === entry.title ? [] : ['is another kind']),
    ...(stored.plain ? [] : ['has a tag, a pin or an override']),
    ...(period?.[0] === entry.from && period[1] === (entry.to ?? NO_END) && more.length === 0
      ? []
      : ['applies at another time']),
    ...(stored.successor === heir ? [] : ['leads to another successor']),
    ...(stored.audience === entry.audience
      ? []
      : [`is for ${stored.audience} readers, not ${entry.audience} ones`]),
  ];
}

/** Who can read an entry and should not, or the other way round. */
async function wrongReaders(
  reader: AkbReader,
  scope: MemoryStoreScope,
  { key, audience, from, to }: MemoryAkbEntry,
  now: string,
): Promise<string[]> {
  const levels = ['public', 'internal', 'personal', 'restricted'] as const;
  const below = levels[levels.indexOf(audience) - 1] ?? 'public';
  // What has ended or not begun can only be found at its own time.
  const at = to === null && from <= now ? undefined : { at: from };
  const outsider = {
    ...memoryReader(scope, 'restricted'),
    spaces: [memorySpace({ scope: 'project', projectId: 'some-other-project' }), 'main'],
  };
  const wrong: string[] = [];
  const seen = await reader.get(memoryReader(scope, audience), key, at);
  if (seen?.key !== key) wrong.push(`cannot be read by ${audience} readers`);
  if (audience !== 'restricted' && seen?.data.origin !== undefined) {
    wrong.push(`shows its source row to ${audience} readers`);
  }
  if (await reader.get(memoryReader(scope, below), key, at)) {
    wrong.push(`can be read by ${below} readers`);
  }
  if (await reader.get(outsider, key, at)) wrong.push('can be read from another project');
  return wrong;
}

/**
 * Compare an AKB file with the snapshot it should hold.
 *
 * @param reader - The file, opened by the pilot's loader.
 * @param scope - The store the snapshot was taken from.
 * @param source - The snapshot's report, and the plan made from its rows.
 * @returns Every row that is missing, changed or extra, each once, by its key and never by content.
 * @example
 * ```ts
 * const { ok, changed } = await proveMemoryAkb(reader, scope, { report, plan });
 * ```
 * @task T16181
 */
export async function proveMemoryAkb(
  reader: AkbReader,
  scope: MemoryStoreScope,
  { report, plan }: { readonly report: MemoryExportReport; readonly plan: MemoryAkbPlan },
): Promise<MemoryProofReport> {
  const missing: MemoryRowFinding[] = [];
  const changed: MemoryRowFinding[] = [];
  const extra: MemoryRowFinding[] = [];
  const broken = (await reader.verifyIntegrity()).length;
  if (broken > 0) {
    const reason = `${broken} hashes of the AKB history do not fit`;
    changed.push({ table: 'akb_event', key: [], reason });
  }

  const space = memorySpace(scope);
  const now = new Date().toISOString();
  const stored = await storedEntries(reader);
  const copies = new Map<string, string[]>();
  for (const entry of stored.values()) {
    const row = heldRow(entry);
    if (!row) continue;
    const digests = copies.get(row.table) ?? [];
    copies.set(row.table, digests);
    digests.push(cellsDigest(row.cells));
  }

  const planned = new Set<string>();
  for (const entry of plan.entries) {
    const name = `${space}/${entry.key}`;
    planned.add(name);
    const found = stored.get(name);
    const at = { table: entry.row.table, key: entry.id };
    if (!found) {
      missing.push({ ...at, reason: 'is not in the file' });
      continue;
    }
    const wrong = [
      ...differences(entry, found, space),
      ...(await wrongReaders(reader, scope, entry, now)),
    ];
    if (wrong.length > 0) changed.push({ ...at, reason: wrong.join('; ') });
  }
  for (const [name, entry] of stored) {
    if (planned.has(name)) continue;
    const table = heldRow(entry)?.table ?? 'akb_entry';
    extra.push({ table, key: [name], reason: 'has no source row that the plan carries' });
  }

  const tables: Record<string, MemoryTableProof> = {};
  for (const { table, carried } of report.tables) {
    if (!carried) continue;
    const held = plan.held.filter((finding) => finding.table === table);
    // A row that was held back is counted from its source, so nothing is proven of it.
    const copyDigest = combineDigests([
      ...(copies.get(table) ?? []),
      ...held.map(({ row }) => cellsDigest(row.cells)),
    ]);
    tables[table] = {
      rows: carried.rows,
      held: held.length,
      copied: copies.get(table)?.length ?? 0,
      sourceDigest: carried.digest,
      copyDigest,
    };
    const named = [...missing, ...changed, ...extra].some((finding) => finding.table === table);
    if (copyDigest !== carried.digest && !named) {
      changed.push({ table, key: [], reason: 'its rows are not those of the snapshot' });
    }
  }
  const ok = missing.length + changed.length + extra.length === 0;
  return { ok, tables, missing, changed, extra };
}
