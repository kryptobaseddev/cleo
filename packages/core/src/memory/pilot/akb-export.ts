/**
 * The one writer of the AKB memory pilot's files (T16181). It never updates a
 * file: each export builds a complete new one beside the old, from one
 * read-only snapshot, proves it by reading it back, and only then renames it
 * into place. Until that rename the earlier file is not touched, and what fails
 * after it is reported, not thrown. Exports may run at the same time: each
 * writes under a name of its own, and the last rename wins.
 *
 * SQLite stays the store of record. Nothing calls this but its tests and its
 * benchmark. It refuses to run in the default CLEO home, and to read a store
 * that lies there or in a folder named `.cleo`: no real store without the owner.
 *
 * @task T16181
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-export
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  AkbActor,
  AkbEvidence,
  AkbImportRecord,
  AkbNewEntry,
  AkbPilotEngine,
  AkbSearchIndex,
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
import { probePidLiveness } from '../../store/pid-alive.js';
import { liesIn, loadAkbEngine } from './akb-engine.js';
import { MEMORY_AKB_SCHEMA, memorySpace, planAkbEntries } from './akb-plan.js';
import { memoryReader, proveMemoryAkb } from './akb-proof.js';
import { exportMemoryTables } from './export.js';
import { memoryTablePlan } from './table-plan.js';

/** Entries published together. A rough balance of memory against commits, not measured. */
const BATCH = 250;

const refuse = (message: string, fix: string, details?: MemoryAkbReport['proof']): CleoError =>
  new CleoError(ExitCode.VALIDATION_ERROR, message, {
    fix,
    ...(details ? { details: { field: 'file', ...details } } : {}),
  });

/**
 * Refuse a store that may be a real one.
 *
 * @param storePath - The `cleo.db` that is about to be read.
 * @throws {CleoError} When it lies in the default CLEO home or in a folder named `.cleo`.
 * @task T16181
 */
export function refuseRealStore(storePath: string): void {
  if (liesIn(storePath, getDefaultCleoHome())) {
    // @sync-invariant none:input-shape refused before anything is opened
    throw refuse(`${storePath} is in the default CLEO home`, 'The pilot reads other stores only.');
  }
  const folders = [storePath, canonicalizePath(storePath)].flatMap((path) =>
    resolve(path).split(sep),
  );
  if (folders.some((name) => name.toLowerCase() === '.cleo')) {
    // @sync-invariant none:input-shape refused before anything is opened
    throw refuse(
      `${storePath} is in a folder named .cleo, so it may be a real store`,
      'The pilot reads no real store without the owner. Use a synthetic one in another folder.',
    );
  }
}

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
  proof: MemoryAkbReport['proof'],
): MemoryTableAccount[] {
  return tables.map(({ table, rows, carried }) => {
    const home = memoryTablePlan(scope, table);
    const stays: Record<string, number> = {};
    if (home?.home === 'sqlite') stays[home.reason] = rows;
    if (home?.home === 'carried' && home.rowsThatStay) {
      stays[home.rowsThatStay.reason] = rows - (carried?.rows ?? 0);
    }
    for (const held of plan.held) {
      if (held.table === table) stays[held.reason] = (stays[held.reason] ?? 0) + 1;
    }
    return { table, rows, carried: proof.tables[table]?.copied ?? 0, stays };
  });
}

/** Flush a file or folder. With `text`, first make the file, for its owner only. */
function flush(path: string, text?: string): void {
  const fd = text === undefined ? openSync(path, 'r') : openSync(path, 'wx', 0o600);
  try {
    if (text !== undefined) writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Do what may fail without undoing the export. Says whether it was done. */
function attempt(step: () => void): boolean {
  try {
    step();
    return true;
  } catch {
    return false;
  }
}

/** What an export writes before the rename: the file, SQLite's files beside it, and the index. */
const PARTS = ['', '-wal', '-shm', '-journal', '.index'];

/**
 * How the partial files of this host begin. A process id says nothing on another
 * host that shares the folder. The loader refuses some signs that a name may hold.
 */
const partialPrefix = (target: string): string =>
  `${target}.${hostname().replace(/[^\w.-]/g, '_')}.`;

/**
 * Remove what killed exports of this host to `target` left, known by the process
 * id in the name. Those of other hosts, or from before this one was renamed, stay.
 */
function removeAbandoned(target: string): void {
  const prefix = basename(partialPrefix(target));
  for (const name of readdirSync(dirname(target))) {
    const [, pid, part] = /^(\d+)-[0-9a-f]{8}\.partial(.*)$/.exec(name.slice(prefix.length)) ?? [];
    if (!name.startsWith(prefix) || part === undefined || !PARTS.includes(part)) continue;
    if (probePidLiveness(Number(pid)) !== 'gone') continue;
    rmSync(join(dirname(target), name), { force: true });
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
 *   home, the store lies in a folder named `.cleo`, or the proof fails. The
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
  refuseRealStore(storePath);
  const target = resolve(file);
  // Refuses to replace what is not an AKB store.
  if (lstatSync(target, { throwIfNoEntry: false })) await (await engine.openStore(target)).close();

  const unique = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const partial = `${partialPrefix(target)}${unique}.partial`;
  try {
    const store = await engine.openForExport(partial, { schema: MEMORY_AKB_SCHEMA });
    let report: MemoryExportReport;
    let plan: MemoryAkbPlan;
    let index: AkbSearchIndex | null;
    try {
      // The loader has checked the home and the folder by now.
      removeAbandoned(target);
      const rows: MemoryCarriedRow[] = [];
      report = exportMemoryTables(storePath, scope.scope, (row) => rows.push(row));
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

    const done = {
      scope: scope.scope,
      tables: accounts(report, plan, proof),
      leftOut: report.leftOut,
      held: plan.held.map(({ table, key, reason }) => ({ table, key, reason })),
      proof,
    };
    flush(partial);
    if (index) flush(`${partial}.index`, JSON.stringify(index));
    renameSync(partial, target);

    // The new file is in place, so from here on nothing may throw.
    const indexFile = `${target}.index.json`;
    const indexed = index !== null && attempt(() => renameSync(`${partial}.index`, indexFile));
    if (!indexed) attempt(() => rmSync(indexFile, { force: true }));
    return { ...done, indexed, durable: attempt(() => flush(dirname(target))) };
  } finally {
    // Only names that this export made. After the rename none is left.
    for (const part of PARTS) attempt(() => rmSync(partial + part, { force: true }));
  }
}
