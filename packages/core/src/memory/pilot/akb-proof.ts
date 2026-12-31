/**
 * Reads an AKB memory file back and compares it with the snapshot it was made
 * from (T16181). Nothing here is asked of the export that wrote the file: the
 * rows come from the file alone, their digests from the snapshot (T16117), and
 * who may read them is tried out as callers who may and may not.
 *
 * What an entry should say beyond its row does come from the plan that wrote the
 * file: its audience, dates, successor and the ends of a tie. So this finds
 * where the file departs from the plan, not where the plan is wrong. For that,
 * `__tests__/akb-plan.test.ts` states them by hand. Only which version is the head of a
 * document is judged without the plan: AKB is followed to it and must reach the version
 * that the source row names.
 *
 * Every change must also name the one origin of the export (T16246).
 *
 * Not compared: the reason, run and options of a change, fields of its
 * operation beside space, key, title, audience and data, the details of events,
 * the topic and `managed_by` of an entry, successors that were taken back, more
 * than one schema row, and `akb_meta` and `akb_identity`.
 *
 * The tables are read a few rows at a time in one transaction (T16218). Of each
 * entry only digests and findings are kept.
 *
 * What the tables cannot show is what AKB makes of them for a caller. So AKB is asked
 * for every entry. One that is open must be told to its own readers as the plan has it,
 * without its source row, and one that is closed must be kept from ordinary readers.
 * That the readers of the level below an open entry and another project find nothing is
 * tried with the first entry of each kind, audience, time and succession, and with every
 * entry that differs, and not with the others.
 *
 * Every get names the last change, so this proves how AKB reads the file and says nothing
 * of the copy in memory that answers its ordinary reads. Those are compared by
 * `akb-compare.ts` (T16245), for the questions that it is given.
 *
 * @task T16181
 * @task T16246
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-proof
 */

import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  AkbActor,
  AkbEntry,
  AkbReader,
  AkbTables,
} from '@cleocode/contracts/memory/akb-engine.js';
import type {
  MemoryAkbEntry,
  MemoryAkbPlan,
  MemoryAudience,
  MemoryCarriedRow,
  MemoryExportOrigin,
  MemoryFileState,
} from '@cleocode/contracts/memory/akb-export.js';
import type {
  MemoryProofReport,
  MemoryRowFinding,
  MemoryStoreScope,
  MemoryTableProof,
} from '@cleocode/contracts/memory/backend.js';
import type { MemoryExportReport } from '@cleocode/contracts/memory/table-plan.js';
import { combineDigests, rowDigest } from '../../store/migration-safety.js';
import { AKB_ENGINE_SHA256 } from './akb-engine.js';
import { memorySpace, textOf } from './akb-plan.js';
import { cellsDigest, readRowLine, rowLine } from './export.js';
import { memoryWorkLog } from './table-plan.js';

/** The last moment AKB knows: an entry that ends then has no end. */
const NO_END = '9999-12-31T23:59:59.999Z';

/** The tables an export fills. A row in any other is extra. */
const FILLED = new Set([
  'akb_schema',
  'akb_entry',
  'akb_successor',
  'akb_changeset',
  'akb_revision',
  'akb_publication',
  'akb_reference',
  'akb_event',
]);

/** A random UUID (version 4), as `crypto.randomUUID` writes it. */
const LABEL = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const DEVICE = new RegExp(`^${LABEL}$`);
const ORIGIN = new RegExp(
  `^cleo:memory-export\\?scope=(shared:host|project:[a-p]{40})&device=(${LABEL})` +
    '&source=([0-9a-f]{64})(?:&answers=([0-9a-f]{64}))?(?:&rules=([0-9a-f]{64}))?' +
    '(?:&engine=([0-9a-f]{64}))?(?:&store=([0-9a-f]{64}))?&replaces=([0-9a-f]{64}|none)$',
);

/**
 * The mark of the rules that make entries of rows: the SHA-256 of the files that hold
 * them. The same rows give another file under other rules, which only this tells.
 * `__tests__/akb-origin.test.ts` fails when one of the files changes and this does not,
 * and names the new value.
 *
 * @task T16246
 */
export const MEMORY_PLAN_RULES = '3de976e07b531393d98f00a9d4d28e1268117dc826de10165afe717847f1b2a3';

/**
 * Whether a device label looks opaque. That it is not the machine's own id,
 * which may look the same, only the caller can know.
 *
 * @param label - What the caller gave.
 * @returns Whether it is a random UUID in lower case.
 * @task T16246
 */
export const isDeviceLabel = (label: string): boolean => DEVICE.test(label);

/**
 * The origin that an export of one snapshot names, made by the rules and the engine of this version.
 *
 * @param scope - The store.
 * @param device - The caller's label for the device.
 * @param report - The snapshot.
 * @param replaces - The `source` of the export it replaces.
 * @param store - Which global store it is, when that is known.
 * @returns The origin. Digests and the label only, nothing that a row says.
 * @task T16246
 */
export const memoryOrigin = (
  scope: MemoryStoreScope,
  device: string,
  report: MemoryExportReport,
  replaces: string | null = null,
  store: string | null = null,
): MemoryExportOrigin => ({
  scope: memorySpace(scope),
  device,
  source: combineDigests(
    report.tables.map(({ table, rows, digest, carried }) =>
      rowDigest({ table, rows, digest, carriedRows: carried?.rows, carried: carried?.digest }),
    ),
  ),
  answers: combineDigests(
    report.tables.flatMap(({ table, rows, digest, carried }) => {
      const kept = carried && { carriedRows: carried.rows, carried: carried.digest };
      if (memoryWorkLog(table) === undefined) return rowDigest({ table, rows, digest, ...kept });
      return kept ? rowDigest({ table, ...kept }) : [];
    }),
  ),
  rules: MEMORY_PLAN_RULES,
  engine: AKB_ENGINE_SHA256,
  store,
  replaces,
});

/**
 * An origin as the evidence of a change holds it, far below AKB's 4,000 characters.
 *
 * @param origin - The origin.
 * @returns The `ref` of the evidence.
 * @task T16246
 */
export const originRef = ({
  scope,
  device,
  source,
  answers,
  rules,
  engine,
  store,
  replaces,
}: MemoryExportOrigin): string =>
  `cleo:memory-export?scope=${scope}&device=${device}&source=${source}` +
  `${answers === null ? '' : `&answers=${answers}`}` +
  `${rules === null ? '' : `&rules=${rules}`}` +
  `${engine === null ? '' : `&engine=${engine}`}` +
  `${store === null ? '' : `&store=${store}`}&replaces=${replaces ?? 'none'}`;

/** The origin that the stored evidence of a change names, if it names one and nothing else. */
function originIn(evidence: string): MemoryExportOrigin | undefined {
  const items: Array<{ ref?: unknown }> = JSON.parse(evidence);
  const ref = String(items[0]?.ref);
  const [, scope, device, source, answers = null, rules = null, ...rest] = ORIGIN.exec(ref) ?? [];
  const [engine = null, store = null, replaces] = rest;
  if (!scope || !device || !source || !replaces) return undefined;
  if (!isDeepStrictEqual(items, [{ type: 'system', ref }])) return undefined;
  const before = replaces === 'none' ? null : replaces;
  return { scope, device, source, answers, rules, engine, store, replaces: before };
}

/**
 * Read where a file comes from.
 *
 * @param reader - The file, opened by the pilot's loader.
 * @returns Its origin; none when its history is damaged, it holds no change, or its
 *   changes do not all name the same one. Nothing can then be said of how current it is.
 * @task T16246
 */
export async function readMemoryOrigin(reader: AkbReader): Promise<MemoryExportOrigin | undefined> {
  if ((await reader.verifyIntegrity()).length > 0) return undefined;
  const [only, ...others] = await reader.readTables(async (tables) => {
    const found = new Set<string>();
    for await (const { evidence } of tables.rows('akb_changeset')) found.add(String(evidence));
    return found;
  });
  return only === undefined || others.length > 0 ? undefined : originIn(only);
}

/**
 * Say how a file stands to a source, from what both hold and never from a path or a date.
 *
 * A check of content only. The device and the global store are taken from the file, so they
 * are not compared, but a file that names a store has no successor from another. And
 * who may be trusted with which store is for the one who reads for an answer to settle.
 *
 * @param file - The file's origin, from {@link readMemoryOrigin}.
 * @param scope - The store that the source is.
 * @param report - The source as it is now.
 * @param latest - The origin of the current export, when there is one.
 * @returns `current` when both have the same full digest and the file was made by the rules and
 *   the engine of this version, `direct predecessor` when the
 *   current export names the file as the one it replaced, else only `not current`.
 * @task T16246
 */
export function memoryFileState(
  file: MemoryExportOrigin,
  scope: MemoryStoreScope,
  report: MemoryExportReport,
  latest?: MemoryExportOrigin,
): MemoryFileState {
  const store = file.store ?? latest?.store;
  const now = memoryOrigin(scope, file.device, report, file.source, store);
  if (file.scope !== now.scope) return 'not current';
  const madeAlike = file.rules === now.rules && file.engine === now.engine;
  if (file.source === now.source && madeAlike) return 'current';
  return latest && originRef(latest) === originRef(now) ? 'direct predecessor' : 'not current';
}

/**
 * Say whether a file may still answer for a source. Logs of everyday work do not count, so
 * this never says that the file is a complete copy: only {@link memoryFileState} does.
 *
 * @param file - The file's origin, from {@link readMemoryOrigin}.
 * @param scope - The store that the source is.
 * @param report - The source as it is now.
 * @returns False too for a file made by other rules or another engine, or before it named such
 *   a digest.
 * @task T16567
 */
export function memoryFileAnswers(
  file: MemoryExportOrigin,
  scope: MemoryStoreScope,
  report: MemoryExportReport,
): boolean {
  const now = memoryOrigin(scope, file.device, report);
  const madeAlike = file.rules === now.rules && file.engine === now.engine;
  return file.scope === now.scope && file.answers === now.answers && madeAlike;
}

type Data = Readonly<Record<string, unknown>>;

/** One entry as the file holds it now. */
export interface StoredEntry<Kept> {
  readonly kind: string;
  readonly title: string;
  readonly audience: string;
  /** What the caller keeps of its data. */
  readonly kept: Kept;
  /** No tags, no pin and no override, as the export sets none. */
  readonly plain: boolean;
  readonly periods: ReadonlyArray<readonly [from: string, to: string]>;
  readonly successor?: string;
  /** Every revision, the older ones included. */
  readonly revisions: number;
  /**
   * Periods that were taken back. An export takes back none: the plan ends what was
   * replaced no later than its successor begins, so AKB has nothing to cut.
   */
  readonly retired: number;
}

/** Everything an AKB file holds. */
export interface Holdings<Kept> {
  /** Every published entry, by space and key. */
  readonly entries: ReadonlyMap<string, StoredEntry<Kept>>;
  /** The names of the entries that are not published, which no reader is shown. */
  readonly unpublished: readonly string[];
  /** Rows that belong to no entry, or that no export writes. */
  readonly stray: readonly MemoryRowFinding[];
  /** The evidence of the changes as stored, the first one first, and how many have it. */
  readonly evidence: ReadonlyMap<string, number>;
}

/**
 * A caller of one store's memory, for the export, its checks and the checked reader
 * (akb-read.ts). Naming a caller proves nothing about them, nor that a file is current.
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

/**
 * Parsed JSON as text that is the same for the same value, in any order of its keys. Numbers
 * that JSON cannot write are kept apart too, as `isDeepStrictEqual` does.
 */
function sameText(value: unknown): string {
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(sameText).join()}]`;
  const fields = Object.entries(value).sort(([one], [other]) => (one < other ? -1 : 1));
  return `{${fields.map(([name, held]) => `${JSON.stringify(name)}:${sameText(held)}`).join()}}`;
}
const dataDigest = (data: unknown): string => hash('sha256', sameText(data));

/** An entry while the tables are read. */
interface Draft<Kept> {
  readonly name: string;
  readonly kind: string;
  readonly periods: Array<readonly [string, string]>;
  successor?: string;
  revisions: number;
  retired: number;
  newest?: Pick<StoredEntry<Kept>, 'title' | 'audience' | 'plain' | 'kept'> & {
    readonly rev: number;
    readonly digest: string;
  };
}

/** Every entry of the file by its id, the ones that no reader is shown included. */
async function readDrafts<Kept>(
  tables: AkbTables,
  keep: (name: string, data: Data) => Kept,
): Promise<Map<unknown, Draft<Kept>>> {
  const drafts = new Map<unknown, Draft<Kept>>();
  for await (const { id, kind, space, key } of tables.rows('akb_entry')) {
    const name = `${space}/${key}`;
    drafts.set(id, { name, kind: String(kind), periods: [], revisions: 0, retired: 0 });
  }
  for await (const { entry_id, successor_id, retired_seq } of tables.rows('akb_successor')) {
    const draft = drafts.get(entry_id);
    if (draft && retired_seq === null) draft.successor = drafts.get(successor_id)?.name;
  }
  for await (const row of tables.rows('akb_publication')) {
    const draft = drafts.get(row.entry_id);
    if (!draft) continue;
    if (row.retired_seq !== null) draft.retired++;
    else draft.periods.push([String(row.valid_from), String(row.valid_to)]);
  }
  for await (const row of tables.rows('akb_revision')) {
    const draft = drafts.get(row.entry_id);
    if (!draft) continue;
    draft.revisions++;
    const rev = Number(row.rev);
    if (draft.newest && draft.newest.rev >= rev) continue;
    const data: Data = JSON.parse(String(row.data));
    draft.newest = {
      rev,
      title: String(row.title),
      audience: String(row.audience),
      plain: row.tags === '[]' && row.pinned === 0 && row.layer === 0,
      digest: dataDigest(data),
      kept: keep(draft.name, data),
    };
  }
  return drafts;
}

/**
 * Read everything the file holds, also what no reader is shown.
 *
 * @param reader - The file, opened by the pilot's loader.
 * @param keep - What to keep of the data of an entry. It may not call the reader.
 * @returns Its entries, and what belongs to none. Private.
 * @task T16181
 */
export function readHoldings<Kept>(
  reader: AkbReader,
  keep: (name: string, data: Data) => Kept,
): Promise<Holdings<Kept>> {
  return reader.readTables(async (tables) => {
    const entries = new Map<string, StoredEntry<Kept>>();
    const digests = new Map<string, string>();
    const unpublished: string[] = [];
    for (const { name, newest, ...entry } of (await readDrafts(tables, keep)).values()) {
      if (!newest || entry.periods.length === 0) {
        unpublished.push(name);
        continue;
      }
      const { rev: _rev, digest, ...said } = newest;
      entries.set(name, { ...entry, ...said });
      digests.set(name, digest);
    }

    // The changes that say something else than the entry they made, or made none.
    const stray: MemoryRowFinding[] = [];
    const evidence = new Map<string, number>();
    const made = new Set<string>();
    for await (const change of tables.rows('akb_changeset')) {
      const said = String(change.evidence);
      evidence.set(said, (evidence.get(said) ?? 0) + 1);
      const [op, ...more]: Record<string, unknown>[] = JSON.parse(String(change.ops));
      const name = `${op?.space}/${op?.key}`;
      const entry = entries.get(name);
      const fits =
        entry !== undefined &&
        change.status === 'published' &&
        change.undone_seq === null &&
        more.length === 0 &&
        !made.has(name) &&
        op?.title === entry.title &&
        op?.audience === entry.audience &&
        op?.data !== undefined &&
        dataDigest(op.data) === digests.get(name);
      made.add(name);
      const reason = 'is a change that made no entry, or not as it stands';
      if (!fits) stray.push({ table: 'akb_changeset', key: [String(change.id)], reason });
    }
    for (const table of await tables.names()) {
      if (FILLED.has(table)) continue;
      let count = 0;
      for await (const _row of tables.rows(table)) count++;
      if (count === 0) continue;
      stray.push({ table, key: [], reason: `holds ${count} rows that no export writes` });
    }
    return { entries, unpublished, stray, evidence };
  });
}

/**
 * The source row an entry holds.
 *
 * @param entry - The entry, from the file or as a `restricted` reader is shown it.
 * @returns The row; none when what it holds is no row.
 * @task T16181
 */
export function heldRow({ data }: { readonly data: Data }): MemoryCarriedRow | undefined {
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
 * const rows = await takeBackMemoryRows(reader);
 * ```
 * @task T16181
 */
export async function takeBackMemoryRows(reader: AkbReader): Promise<MemoryCarriedRow[]> {
  const { entries } = await readHoldings(reader, (_name, data) => heldRow({ data }));
  return [...entries.values()].flatMap(({ kept }) => kept ?? []);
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

/** What the proof keeps of an entry's data. */
interface Judged {
  /** The table and the digest of the source row it holds, if it holds one. */
  readonly table?: string;
  readonly digest?: string;
  /** How the data differs from what the plan asks for. */
  readonly wrong: readonly string[];
}

/** Judge the data of an entry. Without its `entry` in the plan nothing is asked of it. */
function judgeData(entry: MemoryAkbEntry | undefined, data: Data): Judged {
  const row = heldRow({ data });
  const found = row && { table: row.table, digest: cellsDigest(row.cells) };
  if (!entry) return { ...found, wrong: [] };
  const { origin: _source, ...asked } = entry.data;
  const { origin: _copy, ...held } = data;
  const fields = [...new Set([...Object.keys(asked), ...Object.keys(held)])].filter(
    (field) => JSON.stringify(asked[field]) !== JSON.stringify(held[field]),
  );
  return {
    ...found,
    wrong: [
      ...changedColumns(entry.row, row).map((column) => `${column} was changed`),
      ...fields.map((field) => `the entry's ${field} was changed`),
    ],
  };
}

/** How the file's entry differs from what its source row asks for. */
function differences(entry: MemoryAkbEntry, stored: StoredEntry<Judged>, space: string): string[] {
  const [period, ...more] = stored.periods;
  const heir = entry.successor && `${space}/${entry.successor}`;
  return [
    ...stored.kept.wrong,
    ...(stored.kind === entry.kind && stored.title === entry.title ? [] : ['is another kind']),
    ...(stored.plain ? [] : ['has a tag, a pin or an override']),
    ...(period?.[0] === entry.from && period[1] === (entry.to ?? NO_END) && more.length === 0
      ? []
      : ['applies at another time']),
    ...(stored.successor === heir ? [] : ['leads to another successor']),
    ...(stored.revisions === 1 ? [] : [`has ${stored.revisions} revisions, not one`]),
    ...(stored.retired === 0 ? [] : ['applied at another time before']),
    ...(stored.audience === entry.audience
      ? []
      : [`is for ${stored.audience} readers, not ${entry.audience} ones`]),
  ];
}

/** The moment the proof asks about. What has ended or not begun can only be found at its own time. */
const askedAt = ({ from, to }: MemoryAkbEntry, now: string): string =>
  to === null && from <= now ? now : from;

/**
 * What decides who reads an entry, beside its key and its space. AKB looks at nothing else in
 * it, so one speaks for all that share this when it is tried who is kept out.
 */
const readingClass = ({ kind, audience, from, to, successor }: MemoryAkbEntry, now: string) =>
  [
    kind,
    audience,
    from <= now,
    to === null ? 'open' : to <= now ? 'ended' : 'ends later',
    successor !== undefined,
  ].join();

/** Whether AKB tells an open entry as the plan has it. What it adds of its own is not judged. */
function toldAsPlanned(entry: MemoryAkbEntry, seen: AkbEntry, space: string): boolean {
  const { origin: _source, ...asked } = entry.data;
  const { origin: _shown, ...told } = seen.data;
  return (
    seen.space === space &&
    seen.kind === entry.kind &&
    seen.title === entry.title &&
    seen.audience === entry.audience &&
    seen.valid.from === entry.from &&
    seen.valid.to === entry.to &&
    isDeepStrictEqual(told, asked)
  );
}

/**
 * What AKB tells of an entry and should not, or the other way round. `differs` says that the
 * tables hold it otherwise already, and `sample` that everyone who is kept out is tried.
 */
async function wrongReaders(
  reader: AkbReader,
  scope: MemoryStoreScope,
  entry: MemoryAkbEntry,
  at: { readonly at: string; readonly known: number },
  { differs, sample }: { readonly differs: boolean; readonly sample: boolean },
): Promise<string[]> {
  const { key, audience } = entry;
  const closed = audience === 'restricted';
  const levels = ['public', 'internal', 'personal', 'restricted'] as const;
  const below = levels[levels.indexOf(audience) - 1] ?? 'public';
  const outsider = {
    ...memoryReader(scope, 'restricted'),
    spaces: [memorySpace({ scope: 'project', projectId: 'some-other-project' }), 'main'],
  };
  const wrong: string[] = [];
  if (!closed || sample) {
    const seen = await reader.get(memoryReader(scope, audience), key, at);
    if (seen?.key !== key) wrong.push(`cannot be read by ${audience} readers`);
    else if (!closed && !differs && !toldAsPlanned(entry, seen, memorySpace(scope))) {
      wrong.push(`is told otherwise to ${audience} readers`);
    }
    if (!closed && seen?.data.origin !== undefined) {
      wrong.push(`shows its source row to ${audience} readers`);
    }
  }
  if ((closed || sample) && (await reader.get(memoryReader(scope, below), key, at))) {
    wrong.push(`can be read by ${below} readers`);
  }
  if (sample && (await reader.get(outsider, key, at))) {
    wrong.push('can be read from another project');
  }
  return wrong;
}

const VERSIONS = 'conduit_attachment_versions';

/** Whether AKB leads from the head of a document to the version that its source row names. */
async function leadsToHead(
  reader: AkbReader,
  scope: MemoryStoreScope,
  { row, key }: MemoryAkbEntry,
  versions: ReadonlySet<string>,
  at: { readonly at: string; readonly known: number },
): Promise<boolean> {
  const caller = memoryReader(scope, 'restricted');
  const to = (await reader.get(caller, key, at))?.data.to;
  const [next]: unknown[] = Array.isArray(to) ? to : [];
  const led = typeof next === 'string' ? await reader.get(caller, next, at) : null;
  const found = led ? heldRow(led) : undefined;
  const head = textOf(row, 'head_version_uid');
  // A version that the file does not hold can only be named, and then AKB leads nowhere.
  if (!versions.has(head)) return next === undefined;
  return found?.table === VERSIONS && textOf(found, 'uid') === head;
}

/**
 * Compare an AKB file with the snapshot it should hold.
 *
 * @param reader - The file, opened by the pilot's loader.
 * @param scope - The store the snapshot was taken from.
 * @param source - The snapshot's report, and the plan made from its rows. Without the
 *   `origin` that the file should name, its device, its engine and what it replaced are not judged.
 * @returns Every row that is missing, changed or extra, each once, by its key and never by content.
 *   Older revisions, unpublished entries and changes that wait are found too, though no reader is shown them.
 * @example
 * ```ts
 * const { ok, changed } = await proveMemoryAkb(reader, scope, { report, plan });
 * ```
 * @task T16181
 */
export async function proveMemoryAkb(
  reader: AkbReader,
  scope: MemoryStoreScope,
  {
    report,
    plan,
    origin,
  }: {
    readonly report: MemoryExportReport;
    readonly plan: MemoryAkbPlan;
    readonly origin?: MemoryExportOrigin;
  },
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
  const byName = new Map(plan.entries.map((entry) => [`${space}/${entry.key}`, entry]));
  const {
    entries: stored,
    unpublished,
    stray,
    evidence,
  } = await readHoldings(reader, (name, data) => judgeData(byName.get(name), data));
  const [firstEvidence = '[]'] = evidence.keys();
  const named = originIn(firstEvidence);
  // An older engine's file is still checked: its rows are compared below, whatever made it.
  const wanted =
    origin ??
    (named && {
      ...memoryOrigin(scope, named.device, report, named.replaces, named.store),
      engine: named.engine,
    });
  const ref = wanted && originRef(wanted);
  let strangers = 0;
  for (const [text, count] of evidence) {
    const found = originIn(text);
    if (!found || originRef(found) !== ref) strangers += count;
  }
  if (strangers > 0) {
    const reason = `${strangers} changes do not name the origin of this export`;
    changed.push({ table: 'akb_changeset', key: [], reason });
  }
  const copies = new Map<string, string[]>();
  for (const { kept } of stored.values()) {
    if (kept.table === undefined || kept.digest === undefined) continue;
    const digests = copies.get(kept.table) ?? [];
    copies.set(kept.table, digests);
    digests.push(kept.digest);
  }

  // Of one named change, AKB reads each entry from the file and never loads its copy of the store.
  const known = (await reader.checkpoint())?.seq ?? 0;
  const sampled = new Set<string>();
  const versions = new Set(
    plan.entries
      .filter(({ row, from }) => row.table === VERSIONS && from <= now)
      .map(({ row }) => textOf(row, 'uid')),
  );
  for (const entry of plan.entries) {
    const name = `${space}/${entry.key}`;
    const found = stored.get(name);
    const at = { table: entry.row.table, key: entry.id };
    if (!found) {
      const there = unpublished.includes(name);
      missing.push({ ...at, reason: there ? 'is not published' : 'is not in the file' });
      continue;
    }
    const wrong = differences(entry, found, space);
    const when = { at: askedAt(entry, now), known };
    const alike = readingClass(entry, now);
    const differs = wrong.length > 0;
    const sample = differs || !sampled.has(alike);
    // One that differs speaks for no other.
    if (!differs) sampled.add(alike);
    wrong.push(...(await wrongReaders(reader, scope, entry, when, { differs, sample })));
    if (entry.row.table === 'conduit_doc_heads') {
      const right = await leadsToHead(reader, scope, entry, versions, when);
      if (!right) wrong.push('does not lead to the version that is the head');
    }
    if (wrong.length > 0) changed.push({ ...at, reason: wrong.join('; ') });
  }
  for (const [name, entry] of stored) {
    if (byName.has(name)) continue;
    const table = entry.kept.table ?? 'akb_entry';
    extra.push({ table, key: [name], reason: 'has no source row that the plan carries' });
  }
  for (const name of unpublished) {
    if (byName.has(name)) continue;
    const reason = 'has no source row that the plan carries, and is not published';
    extra.push({ table: 'akb_entry', key: [name], reason });
  }
  extra.push(...stray);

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
  if (!reader.unchanged()) {
    const reason = 'the file was replaced or written to since it was opened';
    changed.push({ table: 'akb_event', key: [], reason });
  }
  const ok = missing.length + changed.length + extra.length === 0;
  return { ok, tables, missing, changed, extra };
}
