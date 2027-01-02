/**
 * Task ID sequence management core module.
 * @task T4538
 * @epic T4454
 */

import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { resolveOrCwd } from '../paths.js';
import { createDataAccessor, type DataAccessor } from '../store/data-accessor.js';
import {
  advanceTaskIdSequence,
  createSqliteDataAccessor,
  setMetaValue,
} from '../store/sqlite-data-accessor.js';
import { schemaMeta } from '../store/tasks-schema.js';

const SEQUENCE_META_KEY = 'task_id_sequence';

function getLegacySequenceJsonPath(cwd?: string): string {
  return join(resolveOrCwd(cwd), '.cleo', '.sequence.json');
}

function getLegacySequencePath(cwd?: string): string {
  return join(resolveOrCwd(cwd), '.cleo', '.sequence');
}

interface SequenceState {
  counter: number;
  lastId: string;
  checksum: string;
}

function isValidSequenceState(value: unknown): value is SequenceState {
  if (!value || typeof value !== 'object') return false;
  const seq = value as Partial<SequenceState>;
  return (
    typeof seq.counter === 'number' &&
    typeof seq.lastId === 'string' &&
    typeof seq.checksum === 'string'
  );
}

function isSeedSequence(value: SequenceState): boolean {
  return value.counter === 0 && value.lastId === 'T000' && value.checksum === 'seed';
}

function readLegacySequenceFile(path: string): SequenceState | null {
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return isValidSequenceState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function renameLegacyFile(path: string): void {
  if (!existsSync(path)) return;
  const migratedPath = `${path}.migrated`;
  try {
    if (!existsSync(migratedPath)) {
      renameSync(path, migratedPath);
      return;
    }
    renameSync(path, `${migratedPath}.${Date.now()}`);
  } catch {
    // Non-fatal; sequence data has already been persisted in SQLite.
  }
}

async function readSequenceFromDb(
  cwd?: string,
  accessor?: DataAccessor,
): Promise<SequenceState | null> {
  if (accessor) {
    const value = await accessor.getMetaValue<unknown>(SEQUENCE_META_KEY);
    return isValidSequenceState(value) ? value : null;
  }

  const { getDb } = await import('../store/sqlite.js');
  const { eq } = await import('drizzle-orm');
  const db = await getDb(cwd);
  const rows = await db
    .select()
    .from(schemaMeta)
    .where(eq(schemaMeta.key, SEQUENCE_META_KEY))
    .all();
  const raw = rows[0]?.value;
  if (!raw) return null;

  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidSequenceState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeSequenceToDb(
  state: SequenceState,
  cwd?: string,
  accessor?: DataAccessor,
): Promise<void> {
  if (accessor) {
    await accessor.setMetaValue(SEQUENCE_META_KEY, state);
    return;
  }
  await setMetaValue(cwd, SEQUENCE_META_KEY, state);
}

/**
 * The sequence state with the legacy `.sequence` / `.sequence.json` files
 * taken into account: the higher counter wins.
 *
 * @param dbState - The state the store holds.
 * @param cwd - Project directory.
 * @param accessor - Store accessor, when the caller has one.
 * @param persist - Write the winning legacy state to the store and rename the
 *   legacy files to `.migrated`. Off for a read: a command that shows or
 *   checks must not change a file or the store (T16897).
 * @returns The effective state.
 */
async function maybeMigrateLegacySequence(
  dbState: SequenceState | null,
  cwd: string | undefined,
  accessor: DataAccessor | undefined,
  persist: boolean,
): Promise<SequenceState | null> {
  const legacyJsonPath = getLegacySequenceJsonPath(cwd);
  const legacyPath = getLegacySequencePath(cwd);

  const candidates = [
    readLegacySequenceFile(legacyJsonPath),
    readLegacySequenceFile(legacyPath),
  ].filter((value): value is SequenceState => value !== null);

  if (candidates.length === 0) {
    return dbState;
  }

  const preferredLegacy = candidates.reduce((best, current) =>
    current.counter > best.counter ? current : best,
  );

  const shouldMigrate =
    !dbState || isSeedSequence(dbState) || preferredLegacy.counter > dbState.counter;
  if (persist) {
    if (shouldMigrate) {
      await writeSequenceToDb(preferredLegacy, cwd, accessor);
    }
    // Legacy files are obsolete once validated. Rename to prevent drift.
    renameLegacyFile(legacyJsonPath);
    renameLegacyFile(legacyPath);
  }

  return shouldMigrate ? preferredLegacy : dbState;
}

async function readSequence(
  cwd?: string,
  accessor?: DataAccessor,
  persistLegacy = false,
): Promise<SequenceState | null> {
  const fromDb = await readSequenceFromDb(cwd, accessor);
  return maybeMigrateLegacySequence(fromDb, cwd, accessor, persistLegacy);
}

/**
 * Take the legacy `.sequence` / `.sequence.json` state into the store and
 * rename those files to `.migrated`. The explicit, mutating counterpart of
 * {@link showSequence}, run by `cleo upgrade` (T16897). Raising the counter to
 * the higher of the two is idempotent.
 *
 * @param cwd - Project directory.
 * @returns The counter the store holds afterwards, or `null` when there is no sequence state.
 */
export async function migrateLegacySequence(cwd?: string): Promise<number | null> {
  return (await readSequence(cwd, undefined, true))?.counter ?? null;
}

function getMaxIdFromTasks(tasks: Array<Pick<Task, 'id'>>): number {
  let max = 0;
  for (const t of tasks) {
    const match = t.id.match(/^T(\d+)$/);
    if (match) {
      const num = parseInt(match[1]!, 10);
      if (num > max) max = num;
    }
  }
  return max;
}

// SSoT-EXEMPT:engine-migration-T1571
/**
 * Show current sequence state. Read-only: a legacy sequence file with a higher
 * counter is reported, but neither it nor the store is changed (T16897).
 */
export async function showSequence(cwd?: string): Promise<Record<string, unknown>> {
  const seq = await readSequence(cwd);
  if (!seq) {
    throw new CleoError(ExitCode.NOT_FOUND, 'Sequence state not found in SQLite tasks_schema_meta');
  }
  return {
    counter: seq.counter,
    lastId: seq.lastId,
    checksum: seq.checksum,
    nextId: `T${String(seq.counter + 1).padStart(3, '0')}`,
  };
}

async function loadAllTasks(
  cwd?: string,
  accessor?: DataAccessor,
): Promise<Array<Pick<Task, 'id'>>> {
  const activeAccessor = accessor ?? (await createDataAccessor(cwd));
  // Accessors borrow the ProjectStore handle. Closing a locally-created
  // facade tears down every concurrent project client, not just this read.
  const { tasks: activeTasks } = await activeAccessor.queryTasks({});
  const archiveData = await activeAccessor.loadArchive();
  return [...(activeTasks ?? []), ...(archiveData?.archivedTasks ?? [])];
}

// SSoT-EXEMPT:engine-migration-T1571
/** Check sequence integrity. */
export async function checkSequence(
  cwd?: string,
  accessor?: DataAccessor,
): Promise<Record<string, unknown>> {
  const seq = await readSequence(cwd, accessor);
  if (!seq) {
    // File missing — return invalid state so callers trigger auto-repair instead of crashing.
    // repairSequence() handles null state and will initialize the counter from task data.
    return { valid: false, counter: 0, maxIdInData: 0, missing: true };
  }

  const allTasks = await loadAllTasks(cwd, accessor);

  const maxId = getMaxIdFromTasks(allTasks);
  const valid = seq.counter >= maxId;

  return {
    counter: seq.counter,
    maxIdInData: maxId,
    valid,
    ...(valid
      ? {}
      : {
          issue: `Counter (${seq.counter}) is behind max ID (T${maxId})`,
          fix: 'Run cleo sequence repair',
        }),
  };
}

/** Repair result with proper typing. */
export interface RepairResult {
  repaired: boolean;
  message: string;
  counter: number;
  oldCounter?: number;
  newCounter?: number;
}

/** Repair sequence if behind. */
export async function repairSequence(cwd?: string, accessor?: DataAccessor): Promise<RepairResult> {
  // A repair writes: it also takes a legacy sequence file into the store.
  const seq = await readSequence(cwd, accessor, true);
  const allTasks = await loadAllTasks(cwd, accessor);

  const maxId = getMaxIdFromTasks(allTasks);
  const oldCounter = seq?.counter ?? 0;

  if (!seq) {
    const initialized: SequenceState = {
      counter: maxId,
      lastId: `T${maxId}`,
      checksum: `seed-${Date.now()}`,
    };
    await writeSequenceToDb(initialized, cwd, accessor);
    return {
      repaired: true,
      counter: initialized.counter,
      oldCounter,
      newCounter: initialized.counter,
      message: `Sequence initialized at ${initialized.counter}`,
    };
  }

  if (oldCounter >= maxId) {
    return {
      repaired: false,
      message: 'Sequence already valid',
      counter: oldCounter,
      oldCounter,
      newCounter: oldCounter,
    };
  }

  const newCounter = maxId;
  const newSeq: SequenceState = {
    counter: newCounter,
    lastId: `T${newCounter}`,
    checksum: `repair-${Date.now()}`,
  };
  await writeSequenceToDb(newSeq, cwd, accessor);

  return {
    repaired: true,
    counter: newCounter,
    oldCounter,
    newCounter,
    message: `Sequence repaired: ${oldCounter} -> ${newCounter}`,
  };
}

/** Maximum retries for allocateNextTaskId when collision detected. */
const MAX_ALLOC_RETRIES = 3;

/**
 * Atomically allocate the next task ID via SQLite.
 *
 * Uses a SAVEPOINT (instead of BEGIN IMMEDIATE) so that this function
 * can be called from within an outer transaction without causing
 * "cannot start a transaction within a transaction" errors (T9814).
 *
 * SQLite SAVEPOINTs nest correctly:
 * - Called outside a transaction: the SAVEPOINT implicitly begins one.
 * - Called inside a transaction (e.g., addBatchTasks outer tx):
 *   the SAVEPOINT creates a logical checkpoint within the outer tx.
 *   RELEASE commits the savepoint; ROLLBACK TO reverts only to it.
 *
 * Falls back to repair+retry if the sequence counter is behind
 * the actual max task ID (e.g., stale counter from installations
 * that never incremented it).
 *
 * @task T5184
 * @task T9814 — SAVEPOINT for nestability inside batch-insert outer transaction
 */
export async function allocateNextTaskId(cwd?: string, retryCount = 0): Promise<string> {
  const accessor = await createSqliteDataAccessor(cwd);
  // Share the task transaction queue so a reservation cannot accidentally
  // join another independent caller's transaction and disappear on rollback.
  return accessor.transaction(async () => {
    // Ensure DB is initialized (triggers migrations, seeds sequence counter)
    const { getNativeDb } = await import('../store/sqlite.js');
    const nativeDb = getNativeDb(cwd);
    if (!nativeDb) {
      throw new CleoError(
        ExitCode.FILE_ERROR,
        'Native database not available for atomic ID allocation',
      );
    }

    // Use a SAVEPOINT so this can nest inside an outer transaction.
    // The name includes a timestamp + retry count to guarantee uniqueness
    // across concurrent calls within the same process.
    const spName = `_cleo_seq_alloc_${Date.now()}_${retryCount}`;
    nativeDb.prepare(`SAVEPOINT ${spName}`).run();
    try {
      // Repair the lower bound inside the same synchronous savepoint as the
      // allocation. Async repair+retry can rewind another caller's reservation
      // before that caller inserts its task, issuing the same ID twice.
      const inventory = nativeDb
        .prepare(`
      SELECT COALESCE(MAX(CAST(substr(id, 2) AS INTEGER)), 0) AS maximum
      FROM tasks_tasks WHERE id GLOB 'T[0-9]*' AND substr(id, 2) NOT GLOB '*[^0-9]*'
    `)
        .get();
      const maxStoredId = inventory?.maximum;
      if (typeof maxStoredId !== 'number' || !Number.isSafeInteger(maxStoredId)) {
        throw new Error('Task identity inventory failed during allocation');
      }
      // Increment counter atomically and read it back (tasks accessor, T12535)
      const counter = advanceTaskIdSequence(nativeDb, maxStoredId);

      if (counter === undefined) {
        throw new CleoError(ExitCode.FILE_ERROR, 'Sequence counter not found after increment');
      }

      const newId = `T${String(counter).padStart(3, '0')}`;

      // Collision check: verify no existing task with this ID.
      // T11578 · AC1: the runtime task rows now live in the PREFIXED consolidated
      // table; the collision probe must read `tasks_tasks` (not the dead bare
      // `tasks`) or it returns a false-negative and allocates an ID that already
      // exists — overwriting a live row on the next upsert.
      const existing = nativeDb.prepare('SELECT id FROM tasks_tasks WHERE id = ?').get(newId) as
        | { id: string }
        | undefined;

      if (existing) {
        // Counter was behind actual data — rollback to savepoint, repair, retry.
        nativeDb.prepare(`ROLLBACK TO SAVEPOINT ${spName}`).run();
        nativeDb.prepare(`RELEASE SAVEPOINT ${spName}`).run();

        if (retryCount >= MAX_ALLOC_RETRIES) {
          throw new CleoError(
            ExitCode.ID_COLLISION,
            `Failed to allocate unique task ID after ${MAX_ALLOC_RETRIES} retries (last attempted: ${newId})`,
          );
        }

        await repairSequence(cwd);
        return allocateNextTaskId(cwd, retryCount + 1);
      }

      nativeDb.prepare(`RELEASE SAVEPOINT ${spName}`).run();
      return newId;
    } catch (err) {
      // Ensure savepoint is rolled back on any error
      try {
        nativeDb.prepare(`ROLLBACK TO SAVEPOINT ${spName}`).run();
        nativeDb.prepare(`RELEASE SAVEPOINT ${spName}`).run();
      } catch {
        /* ignore rollback errors */
      }
      throw err;
    }
  });
}
