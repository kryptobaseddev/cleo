/**
 * The one writer of the AKB memory pilot's files (T16181). It never updates a
 * file: each export builds a complete new one beside the old, from one
 * read-only snapshot, proves it by reading it back, and only then renames it
 * into place. Until that rename the earlier file is not touched, and what fails
 * after it is reported, not thrown.
 *
 * Every change names where the export comes from, and a file is only replaced by
 * an export of the same project or global store and the same device (T16246).
 * Exports to one name may run at the same time, each under a name of its own. The
 * first to finish wins. The others are refused, as what they would replace is not
 * what they looked at before their snapshot, and start again from a fresh one.
 *
 * What another writer puts at a name that was free is never overwritten: the file
 * is placed by a hard link, which fails if the name is taken. On a file system
 * without hard links the export fails. An existing file is looked at once more
 * right before the rename, but Node has no rename that also compares. So on Linux
 * and macOS alike a writer that arrives between those two calls is overwritten,
 * and the same holds for the saved index, which AKB ignores when it does not fit.
 *
 * SQLite stays the store of record. Nothing calls this but its tests and its
 * benchmark. It refuses to run in the default CLEO home, and to read a store
 * that lies there or in a folder named `.cleo`: no real store without the owner.
 *
 * Every export that puts no file in place is counted by its reason, in the `refusals`
 * that the host gives (T16557).
 *
 * @task T16181
 * @task T16246
 * @task T16557
 * @task T16562
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-export
 */

import { hash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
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
  MemoryExportOrigin,
  MemoryExportRefusalCounts,
  MemoryExportRefusalReason,
  MemoryTableAccount,
} from '@cleocode/contracts/memory/akb-export.js';
import type {
  MemoryBackendName,
  MemoryRowFinding,
  MemoryStoreScope,
} from '@cleocode/contracts/memory/backend.js';
import type { MemoryExportReport } from '@cleocode/contracts/memory/table-plan.js';
import {
  canonicalizePath,
  getCleoHome,
  getDefaultCleoHome,
  resolveStableDeviceIdPath,
} from '@cleocode/paths';
import { CleoError } from '../../errors.js';
import { getStableDeviceId } from '../../llm/stable-device-id.js';
import { localMachineId } from '../../sessions/background-jobs.js';
import { readVerifiedBlobBytes } from '../../store/blob-keep.js';
import { probePidLiveness } from '../../store/pid-alive.js';
import { readDeviceId } from '../../store/restore-marker.js';
import { liesIn, loadAkbEngine } from './akb-engine.js';
import { MEMORY_AKB_SCHEMA, memorySpace, planAkbEntries, textOf } from './akb-plan.js';
import {
  isDeviceLabel,
  memoryOrigin,
  memoryReader,
  originRef,
  proveMemoryAkb,
  readMemoryOrigin,
} from './akb-proof.js';
import { exportMemoryTables } from './export.js';
import { memoryTablePlan } from './table-plan.js';

/** Entries published together. A rough balance of memory against commits, not measured. */
const BATCH = 250;

/** A refusal that knows the reason it is counted by. */
class ExportRefusal extends CleoError {
  readonly reason: MemoryExportRefusalReason;
  constructor(
    reason: MemoryExportRefusalReason,
    message: string,
    fix: string,
    details?: MemoryAkbReport['proof'],
  ) {
    super(ExitCode.VALIDATION_ERROR, message, {
      fix,
      ...(details ? { details: { field: 'file', ...details } } : {}),
    });
    this.reason = reason;
  }
}

const refuse = (...why: ConstructorParameters<typeof ExportRefusal>): ExportRefusal =>
  new ExportRefusal(...why);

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
    throw refuse(
      'not allowed here',
      `${storePath} is in the default CLEO home`,
      'The pilot reads other stores only.',
    );
  }
  const folders = [storePath, canonicalizePath(storePath)].flatMap((path) =>
    resolve(path).split(sep),
  );
  if (folders.some((name) => name.toLowerCase() === '.cleo')) {
    // @sync-invariant none:input-shape refused before anything is opened
    throw refuse(
      'not allowed here',
      `${storePath} is in a folder named .cleo, so it may be a real store`,
      'The pilot reads no real store without the owner. Use a synthetic one in another folder.',
    );
  }
}

/** Whether a store is the global one of the CLEO home in use. */
const isGlobalStore = (storePath: string): boolean =>
  canonicalizePath(storePath) === canonicalizePath(join(getCleoHome(), 'cleo.db'));

/**
 * Say which global store this is, from what CLEO keeps beside it: the random `device-id` of
 * the CLEO home, which no sync carries. A copy of the home has the same one, so the machine and
 * the places of the home and of that file on its disk count too. It only reads.
 *
 * @param storePath - The `cleo.db`.
 * @returns A hash that tells nothing of these, or `null` when the store is not the global one
 *   of the CLEO home in use, or the home has no id, or the machine has none.
 * @task T16562
 */
export function globalStoreId(storePath: string): string | null {
  const [device, machine] = [readDeviceId(), localMachineId()];
  if (!isGlobalStore(storePath) || device === null || machine === undefined) return null;
  const places = [getCleoHome(), resolveStableDeviceIdPath()].map((path) =>
    String(statSync(path, { bigint: true }).ino),
  );
  return hash('sha256', JSON.stringify(['cleo:global-store', device, machine, ...places]));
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
  /**
   * An opaque label for this device: make one with `crypto.randomUUID()` for the pilot
   * and keep it. Never the machine's own id, which cannot be told from a random one.
   */
  readonly device: string;
}

/** An export, and where to count why it put no file in place. */
export interface MemoryAkbExportRequest extends MemoryAkbExportOptions {
  readonly refusals?: MemoryExportRefusalCounts;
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
 * @param origin - Where the plan comes from. Every change names it.
 * @param entries - The plan's entries.
 * @throws When AKB refuses an entry, or would leave one waiting for a review.
 * @task T16181
 */
export async function writeMemoryEntries(
  engine: Pick<AkbPilotEngine, 'importRecords'>,
  store: AkbStore,
  origin: MemoryExportOrigin,
  entries: readonly MemoryAkbEntry[],
): Promise<void> {
  const space = origin.scope;
  const writer: AkbActor = {
    id: 'cleo-memory-export',
    kind: 'system',
    audience: 'restricted',
    spaces: [space],
  };
  const sources: AkbEvidence[] = [{ type: 'system', ref: originRef(origin) }];
  const newEntry = (entry: MemoryAkbEntry): AkbNewEntry => {
    const { key, kind, title, audience, from, to, data } = entry;
    return { space, key, kind, title, audience, valid: { from, ...(to ? { to } : {}) }, data };
  };
  const requirePublished = (results: readonly AkbSubmitResult[], count: number): void => {
    if (results.length === count && results.every(({ status }) => status === 'published')) return;
    // @sync-invariant none:local-only the new AKB file is dropped, and no synced row is written
    throw refuse(
      'entry not published',
      'AKB did not publish every entry',
      'Check the policy of the AKB schema.',
    );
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

/** The column of each document table that names stored bytes by their digest. */
const STORED_BYTES = new Map([
  ['docs_attachments', 'sha256'],
  ['conduit_attachments', 'content_hash'],
  ['conduit_attachment_versions', 'content_hash'],
]);

/** The documents of a plan, held back or not, whose stored bytes are missing or damaged. */
function damagedDocuments(plan: MemoryAkbPlan, cleoDir: string): MemoryRowFinding[] {
  const fits = new Map<string, boolean>();
  const rows = [...plan.entries.map(({ row, id }) => ({ row, key: id })), ...plan.held];
  return rows.flatMap(({ row, key }) => {
    const column = STORED_BYTES.get(row.table);
    if (!column) return [];
    const digest = textOf(row, column);
    const fit = fits.get(digest) ?? readVerifiedBlobBytes(cleoDir, digest) !== null;
    fits.set(digest, fit);
    return fit ? [] : [{ table: row.table, key, reason: 'no stored file fits its digest' }];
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

/** A file that may be replaced, or a free name. */
interface Earlier {
  /** What tells this file and its saved index from any other. */
  readonly seen: string;
  /** None when there is no file. */
  readonly origin?: MemoryExportOrigin;
}

/** What tells a file and its saved index from any other at the same names. */
const identityOf = (target: string): string =>
  [target, `${target}.index.json`]
    .map((path) => {
      const found = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!found) return 'none';
      const { dev, ino, size, mtimeNs, ctimeNs } = found;
      return [dev, ino, size, mtimeNs, ctimeNs].join(':');
    })
    .join(' ');

/** Look at what an export would replace, and refuse unless it has the same scope and device. */
async function judgeEarlier(
  engine: AkbPilotEngine,
  target: string,
  scope: MemoryStoreScope,
  device: string,
  store: string | null,
): Promise<Earlier> {
  const seen = identityOf(target);
  if (!lstatSync(target, { throwIfNoEntry: false })) return { seen };
  // Refuses what is not an AKB store.
  const reader = await engine.openStore(target);
  let origin: MemoryExportOrigin | undefined;
  try {
    origin = await readMemoryOrigin(reader);
  } finally {
    await reader.close();
  }
  // One from before stores were named is replaced, as this device has made it.
  const same = origin?.store === null || origin?.store === store;
  if (origin?.scope === memorySpace(scope) && origin.device === device && same) {
    return { seen, origin };
  }
  let why = 'its changes do not all name one origin';
  if (origin) {
    why = `it is from another ${origin.device === device ? 'project or store' : 'device'}`;
  }
  // @sync-invariant none:local-only the earlier AKB file stays, and no synced row is written
  throw refuse(
    'earlier file from elsewhere',
    `${target} is not replaced: ${why}`,
    'It was left as it is, with its index. Export to another name, or move it away yourself.',
  );
}

/** Give a file a second name, unless that name is taken. */
function linkIfFree(path: string, name: string): boolean {
  try {
    linkSync(path, name);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * Write a new file with its index. AKB keeps its copy of the store in memory for as long
 * as the store can be reached, also when it is closed. So it never leaves this function.
 */
async function writeStore(
  engine: AkbPilotEngine,
  partial: string,
  scope: MemoryStoreScope,
  read: () => {
    report: MemoryExportReport;
    plan: MemoryAkbPlan;
    origin: MemoryExportOrigin;
    damaged: readonly MemoryRowFinding[];
  },
  at: ExportStep,
): Promise<ReturnType<typeof read> & { index: AkbSearchIndex | null }> {
  const store = await engine.openForExport(partial, { schema: MEMORY_AKB_SCHEMA });
  try {
    const source = read();
    try {
      await writeMemoryEntries(engine, store, source.origin, source.plan.entries);
    } catch (error) {
      // AKB throws for an entry it refuses. A busy file says nothing about an entry.
      if (error instanceof engine.AkbError && error.code !== 'BUSY') {
        at.otherwise = 'entry not published';
      }
      throw error;
    }
    const index = await store.searchIndex(memoryReader(scope, 'personal'));
    return { ...source, index };
  } finally {
    await store.close();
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
 *   home, the store lies in a folder named `.cleo`, the device label is not opaque, no
 *   row can be carried, the file there is not an earlier export of this store from
 *   this device or has changed since the export began, or the proof fails. That file
 *   and its index are then as they were.
 * @example
 * ```ts
 * await exportMemoryToAkb({ backend: 'akb', storePath, scope: { scope: 'global' }, file, device });
 * ```
 * @task T16181
 */
export async function exportMemoryToAkb({
  refusals = {},
  ...options
}: MemoryAkbExportRequest): Promise<MemoryAkbReport> {
  const at: ExportStep = { otherwise: 'not allowed here' };
  try {
    return await runExport(options, at);
  } catch (error) {
    const reason = error instanceof ExportRefusal ? error.reason : at.otherwise;
    refusals[reason] = (refusals[reason] ?? 0) + 1;
    throw error;
  }
}

/** The reason that a failure without one of its own has at this step of an export. */
interface ExportStep {
  otherwise: MemoryExportRefusalReason;
}

/** The export itself. It says at each step what a failure there would mean. */
async function runExport(
  { backend, storePath, scope, file, device }: MemoryAkbExportOptions,
  at: ExportStep,
): Promise<MemoryAkbReport> {
  const engine = loadAkbEngine(backend);
  refuseRealStore(storePath);
  if (!isDeviceLabel(device)) {
    // @sync-invariant none:input-shape refused before anything is opened
    throw refuse(
      'device label not opaque',
      'The device label is not a random UUID (version 4) in lower case',
      'Make one with crypto.randomUUID(). Never use a name or an id of the machine.',
    );
  }
  at.otherwise = 'export failed';
  const target = resolve(file);
  let store: string | null = null;
  if (scope.scope === 'global' && isGlobalStore(storePath)) {
    // Makes the id of a CLEO home that has none yet. No read does.
    getStableDeviceId();
    store = globalStoreId(storePath);
  }
  // Before the snapshot, so that no newer export can pass for the one looked at here.
  at.otherwise = 'earlier file not opened';
  const earlier = await judgeEarlier(engine, target, scope, device, store);
  // Until the engine has made the new file: it refuses the place, not the store.
  at.otherwise = 'not allowed here';

  const unique = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const partial = `${partialPrefix(target)}${unique}.partial`;
  try {
    const { report, plan, origin, damaged, index } = await writeStore(
      engine,
      partial,
      scope,
      () => {
        // The loader has checked the home and the folder by now.
        at.otherwise = 'export failed';
        removeAbandoned(target);
        const rows: MemoryCarriedRow[] = [];
        const report = exportMemoryTables(storePath, scope.scope, (row) => rows.push(row));
        const plan = planAkbEntries(rows, scope);
        if (plan.entries.length === 0) {
          // @sync-invariant none:local-only the new AKB file is dropped, and no synced row is written
          throw refuse(
            'nothing to carry',
            'The store holds no row to carry, so its export could not name its origin',
            'Export a store that holds a memory. The earlier file was kept.',
          );
        }
        const origin = memoryOrigin(scope, device, report, earlier.origin?.source, store);
        return { report, plan, origin, damaged: damagedDocuments(plan, dirname(storePath)) };
      },
      at,
    );

    const reader = await engine.openStore(partial);
    let proof: MemoryAkbReport['proof'];
    try {
      proof = await proveMemoryAkb(reader, scope, { report, plan, origin });
    } finally {
      await reader.close();
    }
    if (!proof.ok) {
      const [first] = [...proof.missing, ...proof.changed, ...proof.extra];
      // @sync-invariant none:local-only the new AKB file is dropped, and no synced row is written
      throw refuse(
        'proof failed',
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
      damaged,
      proof,
      origin,
    };
    flush(partial);
    if (index) flush(`${partial}.index`, JSON.stringify(index));
    // Nothing may be awaited between this look and the rename.
    const unchanged = identityOf(target) === earlier.seen;
    if (unchanged && earlier.origin) renameSync(partial, target);
    else if (!unchanged || !linkIfFree(partial, target)) {
      // @sync-invariant none:local-only the other writer's AKB file stays, and no synced row is written
      throw refuse(
        'earlier file changed',
        `${target} is not replaced: it has changed since this export began`,
        'It was left as it is, with its index. Export again, from a fresh snapshot.',
      );
    }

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
