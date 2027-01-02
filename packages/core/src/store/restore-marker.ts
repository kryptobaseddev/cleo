/**
 * The restore-in-progress marker of a store file (T13258).
 *
 * Replacing a live `cleo.db` (a `cleo restore backup` or a vault restore) has
 * a window between its last liveness check and the rename. An ordinary open
 * never takes the first-open lock, so a cleo process starting inside that
 * window would open the OLD file and, after the old sidecars were removed,
 * create a `-wal`/`-shm` BY NAME for it. The next open of the restored file
 * would then replay that WAL onto the wrong database.
 *
 * The restorer writes `<cleo.db>.restoring` (with `O_EXCL`) before its final
 * check and removes it after the swap. Every store open checks it with one
 * `existsSync`: while a live restorer holds it, the open waits briefly, then
 * refuses with `E_STORE_RESTORING`. A marker whose process is gone is stale
 * and ignored (the rename is atomic, so the file is whole either way). The live
 * `-wal` that a killed restorer had moved aside for the swap goes back first
 * when the swap did not happen ({@link putBackStranded}).
 *
 * @task T13258
 * @module store/restore-marker
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type {
  StoreDamageNotice,
  StoreRestoreIntent,
  StoreRestoreIntentMarker,
} from '@cleocode/contracts/db-recovery.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { resolveStableDeviceIdPath } from '@cleocode/paths';
import { CleoError } from '../errors.js';
import { isPidAlive } from './pid-alive.js';

/** Suffix of the marker beside the store file. */
export const RESTORE_MARKER_SUFFIX = '.restoring';

/**
 * How long an open waits for a restore to finish before refusing;
 * `CLEO_RESTORE_WAIT_MS` overrides it.
 */
export const RESTORE_MARKER_WAIT_MS = 15_000;

/** The wait budget: `CLEO_RESTORE_WAIT_MS` when it is a non-negative integer, else the default. */
function waitBudget(): number {
  const raw = process.env['CLEO_RESTORE_WAIT_MS'];
  const n = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : RESTORE_MARKER_WAIT_MS;
}

/** What a marker records. */
export interface RestoreMarker {
  readonly pid: number;
  readonly host: string;
  /** The holder machine's stable device id (a hostname can change with the network). */
  readonly deviceId?: string;
  readonly startedAt: string;
  /**
   * `restore` (`cleo restore backup` / `backup recover`), `vault` (a vault
   * restore), or `genesis` (a sync genesis cut snapshotting the store under
   * its write lock, T12343).
   */
  readonly kind: 'restore' | 'vault' | 'genesis';
}

/**
 * After this time an unreadable marker is abandoned: its writer fills it at once,
 * unless it was killed in between.
 */
const UNREADABLE_MARKER_MS = 10_000;

/** What stands at the marker's place; `abandoned` is an unreadable one that nobody will finish. */
type FoundMarker = RestoreMarker | 'unreadable' | 'abandoned' | null;

/** The marker on `dbPath`, if any (unreadable counts as present, held by nobody known). */
function readMarker(dbPath: string): FoundMarker {
  const file = dbPath + RESTORE_MARKER_SUFFIX;
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as RestoreMarker;
  } catch {
    if (!existsSync(file)) return null;
    const written = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    return Date.now() - written > UNREADABLE_MARKER_MS ? 'abandoned' : 'unreadable';
  }
}

/**
 * A marker older than this is stale whoever wrote it: a restore holds it for
 * seconds (the copy of the replaced store and a rename), and a crashed holder
 * on another host (or this one under a changed hostname) cannot be probed.
 *
 * A genesis cut holds it longest: the cut plus the bundle export, measured on
 * scratch copies of the largest real stores (2026-10-07, #1953 review): about
 * 63 s worst on cleocode's 1.3 GB store (cut 2.4 s, export 48.7 s, extract
 * and manifest 11.8 s) and 2.8 s on claude-todo. The window is the 1 h floor,
 * over 50x that worst case, and a holder that outlives it never finishes:
 * {@link RestoreMarkerHold.intact} turns false and the genesis cut aborts.
 */
export const RESTORE_MARKER_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * This machine's stable device id, read-only (an open that meets a marker
 * never writes: a missing id file is not minted here), or `null`.
 */
export function readDeviceId(): string | null {
  try {
    const id = readFileSync(resolveStableDeviceIdPath(), 'utf8').trim();
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/** Whether the marker was written on this machine (stable device id when both sides have one, else hostname). */
function onThisMachine(marker: RestoreMarker): boolean {
  const mine = marker.deviceId !== undefined ? readDeviceId() : null;
  if (marker.deviceId !== undefined && mine !== null) return marker.deviceId === mine;
  return marker.host === hostname();
}

/**
 * Whether a marker blocks this process: held by another live process (or
 * unreadable). A writer is blocked by its OWN process's `genesis` marker too
 * (T13297): the genesis cut writes nothing while its snapshot runs, so any
 * write then, from another handle or code path in the same process, would
 * land after the cut and before the snapshot.
 */
function blocks(marker: FoundMarker, forWrite = false): boolean {
  if (marker === null || marker === 'abandoned') return false;
  if (marker === 'unreadable') return true;
  const age = Date.now() - Date.parse(marker.startedAt);
  if (Number.isFinite(age) && age > RESTORE_MARKER_MAX_AGE_MS) return false;
  if (!onThisMachine(marker)) return true;
  // This machine: the holder itself passes (a writer not past its own
  // genesis marker); a holder that is gone is stale.
  if (marker.pid === process.pid) return forWrite && marker.kind === 'genesis';
  return isPidAlive(marker.pid);
}

/**
 * Whether a restore marker on `dbPath` blocks this process right now (no
 * wait). An opener re-checks it AFTER opening (T13258 LOW-3): a marker
 * written between its first check and its open means it may hold the file
 * about to be replaced.
 *
 * @param dbPath - The store file.
 * @returns `true` when another live process holds the marker.
 * @task T13258
 */
export function restoreMarkerBlocks(dbPath: string): boolean {
  const marker = readMarker(dbPath);
  return blocks(marker) || strandedSidecars(dbPath, marker).length > 0;
}

/** Whether this very process wrote the marker (a dead one can have had the same pid). */
function isOwn(marker: RestoreMarker): boolean {
  return (
    marker.pid === process.pid &&
    onThisMachine(marker) &&
    Date.parse(marker.startedAt) >= Date.now() - process.uptime() * 1000
  );
}

/**
 * The live `-wal` or `-journal` that a restore moved aside for its swap and did not
 * deal with. A `-shm` or an empty file holds nothing.
 */
function strandedSidecars(dbPath: string, marker: FoundMarker): string[] {
  if (marker === null || (typeof marker === 'object' && isOwn(marker))) return [];
  const prefix = `${basename(dbPath)}.restore-`;
  return readdirSync(dirname(dbPath))
    .filter((name) => name.startsWith(prefix) && /\.live-(?:wal|journal)$/.test(name))
    .map((name) => join(dirname(dbPath), name))
    .filter((file) => (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0);
}

/** The place beside `dbPath` that a stranded sidecar was moved from. */
function homeOf(dbPath: string, file: string): string {
  return dbPath + file.slice(file.lastIndexOf('-'));
}

/**
 * Whose a stranded sidecar is, proven by the hashes in the restore's intent: `here`
 * when it and `dbPath` are the pair the restore found, `replaced` when `dbPath` is
 * the store that the restore placed. Anything else is `unknown`: an old or foreign
 * WAL makes a sound store malformed. The recorded path does not count, because a
 * project can be moved, copied or opened through a link.
 */
function ownerOf(dbPath: string, file: string): 'here' | 'replaced' | 'unknown' {
  const intent = readStoreRestoreIntentMarker(dbPath, true);
  if (!intent?.previousWalSha256 || !existsSync(dbPath)) return 'unknown';
  if (!file.endsWith('-wal') || repairFileHash(file) !== intent.previousWalSha256) return 'unknown';
  const main = repairFileHash(dbPath);
  if (main !== intent.previousMainSha256)
    return main === intent.mainSha256 ? 'replaced' : 'unknown';
  // Content at its place is newer: some program wrote to the store in between.
  return statSync(homeOf(dbPath, file), { throwIfNoEntry: false })?.size ? 'unknown' : 'here';
}

/**
 * Deal with the live WAL of a restore that was killed inside its swap: put it back
 * when it belongs to `dbPath`, or rename it when the store was replaced, so that no
 * later open asks again. Each step is one rename, so a kill here leaves the rest
 * to the next open.
 *
 * @throws {CleoError} `E_STORE_RESTORING` naming the file, which stays where it is,
 *   when it is not known whose it is, the restorer is not proven dead, or the move
 *   fails: an open could lose its commits.
 */
function putBackStranded(dbPath: string, marker: FoundMarker): void {
  const dead =
    typeof marker !== 'object' ||
    marker === null ||
    (onThisMachine(marker) && (marker.pid === process.pid || !isPidAlive(marker.pid)));
  for (const file of strandedSidecars(dbPath, marker)) {
    const home = homeOf(dbPath, file);
    let owner: ReturnType<typeof ownerOf> = 'unknown';
    try {
      owner = ownerOf(dbPath, file);
      // @sync-invariant none:local-only caught below; the file stays where it is
      if (owner === 'unknown') throw new Error('it is not known whether it belongs to this store');
      // @sync-invariant none:local-only caught below; the file stays where it is
      if (owner === 'here' && !dead) throw new Error('its restore may still run');
      renameSync(file, owner === 'here' ? home : replacedName(file));
    } catch (error) {
      // Another open dealt with it.
      if (!existsSync(file)) continue;
      // @sync-invariant none:local-only an open refused while part of the local store lies aside; nothing is written
      throw new CleoError(
        ExitCode.LOCK_TIMEOUT,
        `E_STORE_RESTORING: a restore of ${dbPath} was interrupted and left ${file} aside: ${error instanceof Error ? error.message : String(error)}`,
        {
          codeName: 'E_STORE_RESTORING',
          fix: `make sure that no restore is running, then ${strandedAdvice(dbPath, file, owner)}`,
          cause: error,
        },
      );
    }
    const line =
      owner === 'here'
        ? `[cleo] A restore of ${dbPath} was interrupted before it replaced the store. ${file} is back at ${home}; nothing was replaced.\n`
        : `[cleo] A restore of ${dbPath} was interrupted after it replaced the store. ${file} belongs to the replaced one, which is kept as a pre-restore backup. It is now ${replacedName(file)}.\n`;
    process.stderr.write(line); // json-stream-hygiene-allowed: a recovery notice; stdout carries the one envelope
  }
}

/** The name of a sidecar of the replaced store that no open asks about again. */
function replacedName(file: string): string {
  return file.replace(/\.live-(?=[a-z]+$)/, '.replaced-');
}

/** What the operator does with a sidecar that lies aside. */
function strandedAdvice(dbPath: string, file: string, owner: ReturnType<typeof ownerOf>): string {
  if (owner === 'here') return `put it back: mv '${file}' '${homeOf(dbPath, file)}'`;
  if (owner === 'replaced')
    return `mv '${file}' '${replacedName(file)}': it belongs to the store that was replaced`;
  return `move it out of the way and keep it: mv '${file}' <another folder>. Changes in it are not in the store; the store as it was before the restore is in the pre-restore backups (cleo backup list). Never put it beside the store: an old one can damage it`;
}

/**
 * Open `dbPath` only while no restore is replacing it: wait out (or refuse
 * on) a marker before opening, and re-check after; when one appeared in
 * between, close and wait again (T13258).
 *
 * @param dbPath - The store file.
 * @param open - Opens it.
 * @returns The open handle.
 * @throws {CleoError} `E_STORE_RESTORING` when the restore outlasts the wait; `E_DB_CORRUPT`
 *   when opening would delete the store's WAL ({@link assertStoreKeepsWal}).
 * @task T13258
 */
export function openUnlessRestoring<T extends { close(): void }>(dbPath: string, open: () => T): T {
  for (;;) {
    assertStoreNotRestoring(dbPath);
    assertStoreKeepsWal(dbPath);
    const db = open();
    if (!restoreMarkerBlocks(dbPath)) return db;
    db.close();
  }
}

/**
 * Refuse to open a store file emptied to zero bytes beside a WAL with content. SQLite deletes
 * that WAL when it opens the pair, read-only too, and with it commits no other file holds
 * (T15933). Raw openers of a live store that bypass {@link openUnlessRestoring} call this first.
 *
 * @param dbPath - The store file about to be opened.
 * @throws {CleoError} `E_DB_CORRUPT` naming the recovery command; nothing is opened.
 * @task T15933
 */
export function assertStoreKeepsWal(dbPath: string): void {
  if (statSync(dbPath, { throwIfNoEntry: false })?.size !== 0) return;
  if (!statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size) return;
  // Another process may be creating the store: SQLite fills the main file before its WAL.
  if (statSync(dbPath, { throwIfNoEntry: false })?.size !== 0) return;
  // @sync-invariant none:local-only a damaged local store is not opened; nothing is written
  throw (
    heldStoreDamage(dbPath) ??
    storeCorruptError(
      dbPath,
      new Error('the store file is empty (0 bytes) but its WAL still holds changes'),
    )
  );
}

/** Block this thread for `ms` (an open is synchronous here). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Refuse to open `dbPath` while another process is replacing it. Waits up to
 * `waitMs` for the restore to finish first. Costs one `existsSync` when no
 * restore is running.
 *
 * @param dbPath - The store file about to be opened.
 * @param waitMs - How long to wait for a running restore (default {@link RESTORE_MARKER_WAIT_MS}, or `CLEO_RESTORE_WAIT_MS`).
 * @throws {CleoError} `E_STORE_RESTORING` while a restore still holds the marker.
 * @task T13258
 */
export function assertStoreNotRestoring(dbPath: string, waitMs = waitBudget()): void {
  let marker = readMarker(dbPath);
  const deadline = Date.now() + waitMs;
  while (blocks(marker) && Date.now() < deadline) {
    sleepSync(100);
    marker = readMarker(dbPath);
  }
  // @sync-invariant none:local-only refused while another process replaces or snapshots the local store; nothing is written
  if (blocks(marker)) throw markerRefusal(dbPath, marker);
  putBackStranded(dbPath, marker);
}

/** The refusal for a store another live process holds the marker on. */
function markerRefusal(dbPath: string, found: FoundMarker): CleoError {
  const marker = typeof found === 'object' ? found : null;
  const who =
    marker === null
      ? 'an unreadable marker'
      : `pid ${marker.pid} on ${marker.host} since ${marker.startedAt}`;
  if (marker?.kind === 'genesis') {
    // @sync-invariant none:local-only a write or open refused while the local store is snapshotted for its genesis checkpoint; nothing is written
    return new CleoError(
      ExitCode.LOCK_TIMEOUT,
      `E_STORE_GENESIS: ${dbPath} is being snapshotted for a sync genesis checkpoint (${who}); its writes are paused until the snapshot finishes`,
      {
        codeName: 'E_STORE_GENESIS',
        fix: `run the command again once the genesis cut finishes. If none is running, remove ${dbPath}${RESTORE_MARKER_SUFFIX}`,
      },
    );
  }
  const aside = strandedSidecars(dbPath, found)
    .map((file) => `${strandedAdvice(dbPath, file, ownerOf(dbPath, file))}. Then `)
    .join('');
  // @sync-invariant none:local-only an open refused while the local store file is being replaced; nothing is written
  return new CleoError(
    ExitCode.LOCK_TIMEOUT,
    `E_STORE_RESTORING: ${dbPath} is being replaced by a restore (${who}); opening it now could corrupt the restored store`,
    {
      // T14490: the refusal keeps its own name; LOCK_TIMEOUT alone would
      // surface every caller's envelope as the generic lock timeout.
      codeName: 'E_STORE_RESTORING',
      fix: `wait for the restore to finish and run the command again. If no restore is running, ${aside}remove ${dbPath}${RESTORE_MARKER_SUFFIX}`,
    },
  );
}

/**
 * The write-chokepoint form of {@link assertStoreNotRestoring}: a handle
 * must not write while its store is replaced or snapshotted, including a
 * handle opened before the marker was taken, and, for a genesis snapshot, any
 * writer in the marker's own process (T13297). Waits without blocking the
 * event loop, up to `waitMs`, then refuses. Costs one `existsSync` when no
 * marker is present.
 *
 * Called from `assertExodusWriteSafe`, which the task accessor's write
 * transactions, session creation, `insertIdempotent` and `upsertIdempotent`
 * call first. A writer that bypasses those meets no wait; the genesis cut
 * detects such a write after its snapshot and undoes itself.
 *
 * @param dbPath - The store file about to be written (null for an in-memory database: never blocks).
 * @param waitMs - How long to wait (default {@link RESTORE_MARKER_WAIT_MS}, or `CLEO_RESTORE_WAIT_MS`).
 * @throws {CleoError} `E_STORE_GENESIS` or `E_STORE_RESTORING` while another process still holds the marker.
 * @task T12343
 */
export async function awaitStoreWritable(
  dbPath: string | null,
  waitMs = waitBudget(),
): Promise<void> {
  if (dbPath === null) return;
  let marker = readMarker(dbPath);
  if (!blocks(marker, true)) return;
  const deadline = Date.now() + waitMs;
  while (blocks(marker, true) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    marker = readMarker(dbPath);
  }
  if (!blocks(marker, true)) return;
  // @sync-invariant none:local-only refused while another process replaces or snapshots the local store; nothing is written
  throw markerRefusal(dbPath, marker);
}

/** A held marker: its release, and whether it is still this holder's and inside its window. */
export interface RestoreMarkerHold {
  /** Remove the marker, but only while it is still this holder's (idempotent). */
  readonly release: () => void;
  /**
   * Whether the marker on disk is still the one written here and younger than
   * {@link RESTORE_MARKER_MAX_AGE_MS}. False once it went stale (other
   * processes may already be writing) or another process replaced it.
   */
  readonly intact: () => boolean;
  /**
   * Whether another holder took the marker over: the file on disk is no
   * longer the one written here (replaced, or replaced and already released).
   * Only a new holder removes or replaces a held marker, and only after it
   * went stale, so a holder that sees this no longer owns what it guarded.
   */
  readonly takenOver: () => boolean;
}

/**
 * Write the marker for a restore of `dbPath` (exclusive) and hold it. A holder
 * whose work outlives the window must check {@link RestoreMarkerHold.intact}
 * before it commits to its result, and discard the result when it is false.
 *
 * @param dbPath - The store file about to be replaced or snapshotted.
 * @param kind - Who is holding it.
 * @returns The hold.
 * @throws {CleoError} `E_STORE_RESTORING` / `E_STORE_GENESIS` when another live holder has it.
 * @task T13258
 */
export function holdRestoreMarker(dbPath: string, kind: RestoreMarker['kind']): RestoreMarkerHold {
  const file = dbPath + RESTORE_MARKER_SUFFIX;
  const deviceId = readDeviceId();
  const startedMs = Date.now();
  const marker: RestoreMarker = {
    pid: process.pid,
    host: hostname(),
    ...(deviceId !== null ? { deviceId } : {}),
    startedAt: new Date(startedMs).toISOString(),
    kind,
  };
  const body = `${JSON.stringify(marker)}\n`;
  const existing = readMarker(dbPath);
  if (existing !== null && blocks(existing)) assertStoreNotRestoring(dbPath, 0);
  // A stale marker (its restorer is gone) is replaced, after what it left aside.
  putBackStranded(dbPath, existing);
  if (existing !== null) rmSync(file, { force: true });
  const fd = openSync(file, 'wx');
  try {
    writeSync(fd, body);
  } catch (err) {
    // A full disk: an empty marker would refuse every open of the store.
    rmSync(file, { force: true });
    throw err;
  } finally {
    closeSync(fd);
  }
  const ours = (): boolean => {
    try {
      return readFileSync(file, 'utf8') === body;
    } catch {
      return false;
    }
  };
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      // Never remove a marker another process took over after ours went stale.
      if (ours()) rmSync(file, { force: true });
    },
    intact: () => !released && Date.now() - startedMs <= RESTORE_MARKER_MAX_AGE_MS && ours(),
    takenOver: () => !released && !ours(),
  };
}

/**
 * Write the marker for a restore of `dbPath` (exclusive). Returns its release
 * ({@link holdRestoreMarker} for a holder that must check it still holds it).
 *
 * @param dbPath - The store file about to be replaced.
 * @param kind - Who is replacing it.
 * @returns A function that removes the marker while it is still this holder's (idempotent).
 * @throws {CleoError} `E_STORE_RESTORING` when another live restore holds it.
 * @task T13258
 */
export function writeRestoreMarker(dbPath: string, kind: RestoreMarker['kind']): () => void {
  return holdRestoreMarker(dbPath, kind).release;
}

/** A corruption error always names the single supported recovery command. */
export function storeCorruptError(target: string, cause: Error): CleoError {
  if (cause instanceof CleoError && cause.codeName === 'E_DB_CORRUPT') return cause;
  // @sync-invariant none:local-only refused local file recovery; no replicated row was written
  return new CleoError(ExitCode.FILE_ERROR, `E_DB_CORRUPT: ${target}: ${cause.message}`, {
    codeName: 'E_DB_CORRUPT',
    fix: 'cleo doctor repair-store',
    cause,
  });
}

/** How long one finding of a held damaged store answers every open in this process. */
const HELD_DAMAGE_MS = 10_000;

/** Damaged stores another process held open, as this process last found them. */
const _heldDamage = new Map<string, { error: CleoError; until: number }>();

/**
 * The error for a damaged store that another process still has open: it cannot be repaired
 * yet, so it names the holder and what to close before the recovery command (T15933).
 * Later opens in the same command reuse it ({@link heldStoreDamage}) instead of probing again.
 *
 * @param target - Canonical path of the store.
 * @param damage - What SQLite or the inspection reported.
 * @param inUse - The E_STORE_IN_USE refusal naming the holder.
 */
export function storeHeldDamagedError(target: string, damage: Error, inUse: CleoError): CleoError {
  // @sync-invariant none:local-only refused local file recovery; no replicated row was written
  const error = new CleoError(
    ExitCode.FILE_ERROR,
    `E_DB_CORRUPT: ${target}: the store is damaged (${damage.message}) and cannot be repaired until no other process has it open. ${inUse.message.replace('E_STORE_IN_USE: ', '')}`,
    {
      codeName: 'E_DB_CORRUPT',
      fix: `${inUse.fix} Then run: cleo doctor repair-store`,
      cause: inUse,
    },
  );
  _heldDamage.set(target, { error, until: Date.now() + HELD_DAMAGE_MS });
  return error;
}

/** The held-and-damaged finding for a store that still answers opens in this process. */
export function heldStoreDamage(target: string): CleoError | undefined {
  const held = _heldDamage.get(target);
  if (held && Date.now() < held.until) return held.error;
  _heldDamage.delete(target);
  return;
}

/** Recognize native corruption and corruption wrapped by a domain opener. */
export function isStoreCorruption(error: Error): boolean {
  return (
    /SQLITE_CORRUPT|malformed|database disk image|not a database/i.test(error.message) ||
    ('errcode' in error && typeof error.errcode === 'number' && (error.errcode & 255) === 11) ||
    (error.cause instanceof Error && isStoreCorruption(error.cause))
  );
}

/** Identity of a store's data files; changes with any write or replacement. */
function storeSignature(target: string): string {
  return ['', '-wal']
    .map((suffix) => {
      const stat = statSync(target + suffix, { throwIfNoEntry: false });
      return stat?.size ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : '';
    })
    .join('|');
}

/** Replace the damage notice beside a store ({@link StoreDamageNotice}). */
export function writeStoreDamageNotice(
  notice: Pick<StoreDamageNotice, 'target' | 'state' | 'message' | 'quarantineDir'>,
): void {
  const file = `${notice.target}.damage.json`;
  const temporary = `${notice.target}.damage.${process.pid}.json`;
  const full: StoreDamageNotice = {
    version: 1,
    ...notice,
    at: new Date().toISOString(),
    signature: storeSignature(notice.target),
  };
  writeFileSync(temporary, `${JSON.stringify(full, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * The notice that still applies to a store: an unacknowledged possible loss, or a stop
 * whose damaged files have not changed since. Costs one `existsSync` on a sound store.
 */
export function readStoreDamageNotice(target: string): StoreDamageNotice | undefined {
  const file = `${target}.damage.json`;
  if (!existsSync(file)) return;
  try {
    const notice = JSON.parse(readFileSync(file, 'utf8')) as StoreDamageNotice;
    if (notice.version !== 1 || notice.target !== target) return;
    if (notice.state === 'possible-loss') return notice;
    return notice.state === 'stopped' && notice.signature === storeSignature(target)
      ? notice
      : undefined;
  } catch {
    return;
  }
}

/**
 * Acknowledge a repair's possible loss: the notice moves beside the damaged original,
 * naming who acknowledged it and when. The original stays.
 *
 * @returns The acknowledged notice, or undefined when the store has none.
 */
export function acknowledgeStoreLoss(target: string, by: string): StoreDamageNotice | undefined {
  const notice = readStoreDamageNotice(target);
  if (notice?.state !== 'possible-loss') return;
  const acknowledged = {
    ...notice,
    acknowledgedBy: by,
    acknowledgedAt: new Date().toISOString(),
  };
  writeFileSync(
    join(notice.quarantineDir, 'acknowledged-loss.json'),
    `${JSON.stringify(acknowledged, null, 2)}\n`,
    { mode: 0o600 },
  );
  rmSync(`${target}.damage.json`, { force: true });
  return acknowledged;
}

/**
 * Read a validated rollback marker; malformed metadata grants no recovery authority.
 * `anyPath` is for a caller that proves by hashes that it is about this store.
 */
export function readStoreRestoreIntentMarker(
  target: string,
  anyPath = false,
): StoreRestoreIntentMarker | undefined {
  const file = `${target}.restore.intent.json`;
  if (!existsSync(file)) return;
  try {
    const marker = JSON.parse(readFileSync(file, 'utf8')) as StoreRestoreIntentMarker;
    const hash = (value: string | undefined): boolean =>
      value === undefined || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
    const intent = (value: StoreRestoreIntent | null): boolean =>
      value === null ||
      (!!value &&
        typeof value.snapshot === 'string' &&
        value.snapshot.length > 0 &&
        typeof value.snapshotSha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(value.snapshotSha256) &&
        typeof value.restoredAt === 'string' &&
        Number.isFinite(Date.parse(value.restoredAt)) &&
        Array.isArray(value.ignoredSnapshots) &&
        value.ignoredSnapshots.every(
          (s) =>
            s &&
            typeof s.name === 'string' &&
            typeof s.sha256 === 'string' &&
            /^[a-f0-9]{64}$/.test(s.sha256) &&
            Number.isSafeInteger(s.bytes) &&
            s.bytes >= 0,
        ));
    if (
      !marker ||
      marker.version !== 1 ||
      (marker.target !== target && !anyPath) ||
      (marker.state !== 'prepared' && marker.state !== 'committed') ||
      typeof marker.mainSha256 !== 'string' ||
      !hash(marker.mainSha256) ||
      !hash(marker.walSha256) ||
      !hash(marker.previousMainSha256) ||
      !hash(marker.previousWalSha256) ||
      !intent(marker.intent) ||
      !intent(marker.previous)
    )
      return;
    return marker;
  } catch {
    return;
  }
}

/**
 * Atomically persist intent under the caller's existing first-open lock and restore marker,
 * outside the transient `.restore-*` staging namespace.
 */
export function writeStoreRestoreIntentMarker(marker: StoreRestoreIntentMarker): void {
  const file = `${marker.target}.restore.intent.json`;
  const temporary = `${marker.target}.restore.intent.${process.pid}.${Date.now()}.json`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(marker, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, file);
    if (process.platform !== 'win32') {
      const directory = openSync(dirname(file), 'r');
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Hash a file without holding the entire store in memory. */
export function repairFileHash(file: string): string {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      hash.update(buffer.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

/** Resolve committed intent or prove which image a prepared marker belongs to. */
export function inspectStoreRestoreIntent(target: string): StoreRestoreIntent | undefined {
  const marker = readStoreRestoreIntentMarker(target);
  if (!marker) return;
  if (marker.state === 'committed') return marker.intent ?? undefined;
  const matches = (main: string | undefined, wal: string | undefined): boolean =>
    (wal !== undefined && existsSync(`${target}-wal`) && repairFileHash(`${target}-wal`) === wal) ||
    (main !== undefined && existsSync(target) && repairFileHash(target) === main);
  if (matches(marker.mainSha256, marker.walSha256)) return marker.intent ?? undefined;
  if (matches(marker.previousMainSha256, marker.previousWalSha256))
    return marker.previous ?? undefined;
  return;
}
