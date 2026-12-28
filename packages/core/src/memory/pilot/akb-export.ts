/**
 * The one writer of the AKB memory pilot's files (T16181). It never updates a
 * file: each export builds a complete new one beside the old, from one
 * read-only snapshot, proves it by reading it back, and only then renames it
 * into place. Until that rename the earlier file is not touched.
 *
 * SQLite stays the store of record. Nothing calls this but its tests,
 * and it refuses to run in the default CLEO home or on a store that lies there.
 *
 * @task T16181
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-export
 */

import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  AkbActor,
  AkbEvidence,
  AkbImportRecord,
  AkbNewEntry,
  AkbPilotEngine,
  AkbStore,
  AkbSubmitResult,
} from '@cleocode/contracts/memory/akb-engine.js';
import type {
  MemoryAkbEntry,
  MemoryAkbPlan,
  MemoryAkbReport,
  MemoryCarriedRow,
  MemoryTableAccount,
} from '@cleocode/contracts/memory/akb-export.js';
import type { MemoryBackendName, MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import type { MemoryExportReport } from '@cleocode/contracts/memory/table-plan.js';
import { canonicalizePath, getDefaultCleoHome } from '@cleocode/paths';
import { CleoError } from '../../errors.js';
import { atomicWrite } from '../../store/atomic.js';
import { loadAkbEngine } from './akb-engine.js';
import { MEMORY_AKB_SCHEMA, memorySpace, planAkbEntries } from './akb-plan.js';
import { memoryReader, proveMemoryAkb } from './akb-proof.js';
import { exportMemoryTables, readRowLine } from './export.js';
import { memoryTablePlan } from './table-plan.js';

/** Entries published together. A rough balance of memory against commits, not measured. */
const BATCH = 250;

const refuse = (message: string, fix: string, details?: MemoryAkbReport['proof']): CleoError =>
  new CleoError(ExitCode.VALIDATION_ERROR, message, {
    fix,
    ...(details ? { details: { field: 'file', ...details } } : {}),
  });

/** What an export asks for. */
export interface MemoryAkbExportOptions {
  /** The `brain.backend` setting. Anything but `akb` is refused. */
  readonly backend: MemoryBackendName | undefined;
  /** The `cleo.db` to read. */
  readonly storePath: string;
  /** Which store that is. Each has a file of its own, as two stores have no common snapshot. */
  readonly scope: MemoryStoreScope;
  /** The AKB file, in the `akb-pilot` folder of a CLEO home that is not the default one. */
  readonly file: string;
}

/** The rows of a rows file. Not by `readline`: that also splits at U+2028, which JSON leaves as it is. */
function readRows(path: string): MemoryCarriedRow[] {
  const bytes = readFileSync(path);
  const rows: MemoryCarriedRow[] = [];
  for (let at = 0; at < bytes.length; ) {
    const end = bytes.indexOf('\n', at);
    rows.push(readRowLine(bytes.toString('utf8', at, end)));
    at = end + 1;
  }
  return rows;
}

/**
 * Publish every entry of a plan into an empty AKB store.
 *
 * What replaces nothing goes in by batches. What replaces something is sent by
 * itself, the older first: `importRecords` would list every replaced key in its
 * reason, which AKB limits to 10,000 characters.
 *
 * @param engine - The engine that opened the store.
 * @param store - The store, opened with {@link MEMORY_AKB_SCHEMA}.
 * @param scope - The store the plan was made from.
 * @param entries - The plan's entries.
 * @throws When AKB refuses an entry, or would leave one waiting for a review.
 * @task T16181
 */
export async function writeMemoryEntries(
  engine: Pick<AkbPilotEngine, 'importRecords'>,
  store: AkbStore,
  scope: MemoryStoreScope,
  entries: readonly MemoryAkbEntry[],
): Promise<void> {
  const space = memorySpace(scope);
  const writer: AkbActor = {
    id: 'cleo-memory-export',
    kind: 'system',
    audience: 'restricted',
    spaces: [space],
  };
  const sources: AkbEvidence[] = [{ type: 'system', ref: 'cleo:memory-export' }];
  const newEntry = (entry: MemoryAkbEntry): AkbNewEntry => {
    const { key, kind, title, audience, from, to, data } = entry;
    return { space, key, kind, title, audience, valid: { from, ...(to ? { to } : {}) }, data };
  };
  const requirePublished = (results: readonly AkbSubmitResult[], count: number): void => {
    if (results.length === count && results.every(({ status }) => status === 'published')) return;
    // @sync-invariant none:local-only the new AKB file is dropped, and no synced row is written
    throw refuse('AKB did not publish every entry', 'Check the policy of the AKB schema.');
  };
  const replaced = new Map<string, Array<{ space: string; key: string; base: number }>>();
  for (const { key, successor } of entries) {
    if (successor === undefined) continue;
    const others = replaced.get(successor) ?? [];
    replaced.set(successor, others);
    others.push({ space, key, base: 1 });
  }

  let batch = 0;
  const importAll = async (some: readonly MemoryAkbEntry[]): Promise<void> => {
    for (let at = 0; at < some.length; at += BATCH) {
      const records = some.slice(at, at + BATCH).map((entry): AkbImportRecord => {
        return { id: entry.key, date: entry.from, entry: newEntry(entry), sources };
      });
      const name = `rows-${batch++}`;
      const { digest } = await engine.importRecords(store, writer, name, records);
      const done = await engine.importRecords(store, writer, name, records, { apply: digest });
      requirePublished(done.results ?? [], records.length);
    }
  };
  const tie = ({ kind }: MemoryAkbEntry): boolean => kind === 'memory_tie';
  await importAll(entries.filter((entry) => !tie(entry) && !replaced.has(entry.key)));
  // Each successor began later than what it replaced, so by date the older is always there.
  const successors = entries
    .filter(({ key }) => replaced.has(key))
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  for (const entry of successors) {
    const replaces = replaced.get(entry.key) ?? [];
    const result = await store.submit(writer, {
      reason: 'Carry a memory and what it replaced',
      evidence: sources,
      ops: [{ op: 'supersede', ...newEntry(entry), replaces }],
    });
    requirePublished([result], 1);
  }
  await importAll(entries.filter(tie));
}

/** Where the rows of every table went. */
function accounts(
  { scope, tables }: MemoryExportReport,
  plan: MemoryAkbPlan,
): MemoryTableAccount[] {
  return tables.map(({ table, rows, carried }) => {
    const home = memoryTablePlan(scope, table);
    const stays: Record<string, number> = {};
    if (home?.home === 'sqlite') stays[home.reason] = rows;
    if (home?.home === 'carried' && home.rowsThatStay) {
      stays[home.rowsThatStay.reason] = rows - (carried?.rows ?? 0);
    }
    const held = plan.held.filter((finding) => finding.table === table);
    for (const { reason } of held) stays[reason] = (stays[reason] ?? 0) + 1;
    return { table, rows, carried: (carried?.rows ?? 0) - held.length, stays };
  });
}

function flush(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Export the memory of one store into a new AKB file and put it in place once
 * it is proven.
 *
 * A search index for `memoryReader(scope, 'personal')` is saved beside it as
 * `<file>.index.json` when AKB can make one. Search works without it, and AKB
 * ignores one that belongs to an earlier file.
 *
 * @param options - What to export, and where to.
 * @returns Where every row went, and the proof.
 * @throws When the pilot is off, the store or the file lies in the default CLEO
 *   home, a file of an earlier export is in the way, or the proof fails. The
 *   earlier AKB file is then as it was.
 * @example
 * ```ts
 * await exportMemoryToAkb({ backend: 'akb', storePath, scope: { scope: 'global' }, file });
 * ```
 * @task T16181
 */
export async function exportMemoryToAkb({
  backend,
  storePath,
  scope,
  file,
}: MemoryAkbExportOptions): Promise<MemoryAkbReport> {
  const engine = loadAkbEngine(backend);
  const live = canonicalizePath(getDefaultCleoHome());
  if (`${canonicalizePath(storePath)}${sep}`.startsWith(`${live}${sep}`)) {
    // @sync-invariant none:input-shape refused before anything is opened
    throw refuse(`${storePath} is in the default CLEO home`, 'The pilot reads other stores only.');
  }
  const target = resolve(file);
  const [partial, rowsPath] = [`${target}.partial`, `${target}.rows`];
  const made = [partial, `${partial}-wal`, `${partial}-shm`, rowsPath, `${rowsPath}.partial`];
  const taken = made.find((path) => lstatSync(path, { throwIfNoEntry: false }));
  if (taken !== undefined) {
    // @sync-invariant none:input-shape refused before anything is opened
    throw refuse(
      `${taken} already exists`,
      'It is left from an export that was killed. Remove it if none is running.',
    );
  }
  // Refuses to replace what is not an AKB store.
  if (lstatSync(target, { throwIfNoEntry: false })) await (await engine.openStore(target)).close();

  try {
    const store = await engine.openForExport(partial, { schema: MEMORY_AKB_SCHEMA });
    let report: MemoryExportReport;
    let plan: MemoryAkbPlan;
    let index: Awaited<ReturnType<AkbStore['searchIndex']>>;
    try {
      // The loader has checked the home and the folder by now, so private rows may go there.
      report = exportMemoryTables(storePath, scope.scope, { rowsPath });
      const rows = readRows(rowsPath);
      rmSync(rowsPath);
      plan = planAkbEntries(rows, scope);
      await writeMemoryEntries(engine, store, scope, plan.entries);
      index = await store.searchIndex(memoryReader(scope, 'personal'));
    } finally {
      await store.close();
    }

    const reader = await engine.openStore(partial);
    let proof: MemoryAkbReport['proof'];
    try {
      proof = await proveMemoryAkb(reader, scope, { report, plan });
    } finally {
      await reader.close();
    }
    if (!proof.ok) {
      const [first] = [...proof.missing, ...proof.changed, ...proof.extra];
      // @sync-invariant none:local-only the new AKB file is dropped, and no synced row is written
      throw refuse(
        `The new AKB file does not match its source: ${first?.table} ${first?.key.join(' ')} ${first?.reason}`,
        'The earlier file was kept. The details name every row that differs.',
        proof,
      );
    }

    chmodSync(partial, 0o600);
    flush(partial);
    renameSync(partial, target);
    flush(dirname(target));
    const indexFile = `${target}.index.json`;
    if (index) await atomicWrite(indexFile, JSON.stringify(index), { mode: 0o600 });
    else rmSync(indexFile, { force: true });
    const held = plan.held.map(({ table, key, reason }) => ({ table, key, reason }));
    return {
      scope: scope.scope,
      tables: accounts(report, plan),
      leftOut: report.leftOut,
      held,
      proof,
      indexed: index !== null,
    };
  } finally {
    // Nothing is left here after the rename. Before it, everything here is this export's own.
    for (const path of made) rmSync(path, { force: true });
  }
}
