/**
 * The one way to read an export of the memory pilot for an answer (T16300). It
 * answers only while the export is current; everything else in this folder that
 * opens an export reads what it holds, however old, for the export and its checks.
 * No product code calls it: SQLite answers every live read.
 *
 * Current means that the memory and document tables of CLEO's store have the digest
 * that the file names for its answers, and that the rules and the engine of this version
 * made its entries (T16791). That digest leaves out the logs of everyday work (`memoryWorkLog`), so it
 * does not say that the file is a complete copy. It is still taken from every row, so it
 * is taken again only when a sign has moved. The
 * sign is SQLite's `data_version` on a connection that stays open and never writes,
 * with the identity, size and times of the store file and its log.
 *
 * - `data_version` moves with every commit of another connection, in this process or
 *   another: raw SQL and migrations too, and a restore that writes through SQLite.
 * - A file put in the place of the store, its log or its shared memory is another
 *   file to the open connection, so that ends the reader.
 * - Bytes written over the store without SQLite do not move `data_version`. They move
 *   the times of the file.
 *
 * What the sign cannot see: such bytes of the same length in the same tick of the
 * file system's clock, or with its clock set back. Every commit moves it, also one
 * that only touches tasks, and costs one digest. A store that is written to without
 * a pause gets a refusal, as no digest is then the last word.
 *
 * What is refused or not told apart:
 * - The store holds no id of its project. `project-info.json` beside it does, so a
 *   store without that file gives no answer.
 * - Nor does the global store hold one. `globalStoreId` names it by its CLEO home and
 *   machine, so it answers only there, and only from a file that names it (T16562).
 *   A home that was copied or moved to another disk or machine needs a new export.
 * - Two stores with the same memory rows have one digest. Their answers are alike.
 * - The device label is an assertion of the caller.
 * - A write that lands after the last check, while the answer is on its way.
 *
 * What the gate takes for granted, and does not judge:
 * - The file passed our own proof, as every file of `exportMemoryToAkb` has. A foreign
 *   file that names the right origin would be believed, whatever it holds.
 * - CLEO has authenticated which project the store belongs to. `project-info.json` is
 *   compared with `scope` and believed. Two projects of one audience whose records name
 *   each other's id are not told apart.
 *
 * Of CLEO's own reads, `find` is `search` here, and `fetch` is `get` with one key of this
 * file, not an id of CLEO. Not supported: several keys in one call, further pages, the
 * timeline, and any answer from elsewhere when this one is withheld.
 *
 * Why there was no answer is counted for the host alone, in the `refusals` that it gives (T16557).
 *
 * @task T16300
 * @task T16557
 * @task T16562
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/akb-read
 */

import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { AkbActor, AkbPilotEngine } from '@cleocode/contracts/memory/akb-engine.js';
import type {
  CurrentMemoryExport,
  MemoryCaller,
  MemoryLink,
  MemoryRefusalCounts,
  MemoryRefusalReason,
} from '@cleocode/contracts/memory/akb-read.js';
import { CleoError } from '../../errors.js';
import { openCleoDbSnapshot } from '../../store/open-cleo-db.js';
import { restoreMarkerBlocks } from '../../store/restore-marker.js';
import { AKB_ENGINE_SHA256, hasUnreadLog, loadAkbEngine } from './akb-engine.js';
import { globalStoreId, type MemoryAkbExportOptions, refuseRealStore } from './akb-export.js';
import { memorySpace } from './akb-plan.js';
import { memoryFileAnswers, memoryReader, readHoldings, readMemoryOrigin } from './akb-proof.js';
import { exportMemoryTables } from './export.js';

/** The product's default depth of a trace. */
const DEPTH = 3;
/** Digests in one check before a store that keeps changing is given up. */
const DIGESTS = 3;

/** What a checked reader needs. */
export interface CurrentMemoryExportOptions extends MemoryAkbExportOptions {
  /** The host's answer to who is asking. None, or a throw, is a refusal. */
  readonly caller: () => MemoryCaller | undefined;
  /** Where to count why no answer was given. What the caller is told stays the same. */
  readonly refusals?: MemoryRefusalCounts;
}

/** Why there is no answer. It never leaves this file. */
class Refusal extends Error {
  readonly reason: MemoryRefusalReason;
  constructor(reason: MemoryRefusalReason) {
    super(reason);
    this.reason = reason;
  }
}

/** The one refusal. It says neither what was asked nor why. */
const withheld = (): CleoError =>
  new CleoError(ExitCode.VALIDATION_ERROR, 'The memory export gives no answer', {
    codeName: 'E_MEMORY_EXPORT_WITHHELD',
    fix: 'It answers only while it is known to be current and open to this caller. Ask CLEO itself, or export again and open the new file.',
  });

const historyRefused = (): CleoError =>
  new CleoError(ExitCode.VALIDATION_ERROR, 'The memory export gives no history', {
    codeName: 'E_MEMORY_HISTORY_REFUSED',
    fix: 'Ask for a past moment, as a caller who may read history.',
  });

/** What tells a file from any other at its name; with `whole`, also from itself after a write. */
function identityOf(path: string, whole: boolean): string {
  const found = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!found) return 'none';
  const { dev, ino, size, mtimeNs, ctimeNs } = found;
  return (whole ? [dev, ino, size, mtimeNs, ctimeNs] : [dev, ino]).join(':');
}

/** What a tie says, when both its ends are in the file. No other kind of entry has an edge. */
function linkIn({ edge, from, to }: Readonly<Record<string, unknown>>): MemoryLink | undefined {
  const [start, end] = [from, to].map((keys): unknown =>
    Array.isArray(keys) ? keys[0] : undefined,
  );
  if (typeof edge !== 'string' || typeof start !== 'string' || typeof end !== 'string') {
    return undefined;
  }
  // Handed out as it is kept, so nobody may change it.
  return Object.freeze({ edge, from: start, to: end });
}

/** The project that CLEO's own record beside a store names. */
function projectOf(storePath: string): unknown {
  const info: unknown = JSON.parse(
    readFileSync(join(dirname(storePath), 'project-info.json'), 'utf8'),
  );
  return typeof info === 'object' && info && 'projectId' in info ? info.projectId : undefined;
}

/**
 * Open an export of a store's memory to answer from it while it is current.
 *
 * @param options - The store, its export, the device label, and who is asking.
 * @returns The reader. Close it.
 * @throws {CleoError} `E_MEMORY_EXPORT_WITHHELD` when the file, the store, the project,
 *   the device, the engine or the caller is not known or does not fit, and when the store has
 *   changed since the export. Every call of the reader rejects with it too.
 * @throws When the pilot is off, or the store may be a real one.
 * @example
 * ```ts
 * const memory = await openCurrentMemoryExport({ backend: 'akb', storePath, scope, file, device, caller });
 * const [best] = await memory.search('queue');
 * ```
 * @task T16300
 */
export async function openCurrentMemoryExport({
  backend,
  storePath,
  scope,
  file,
  device,
  caller: whoAsks,
  refusals = {},
}: CurrentMemoryExportOptions): Promise<CurrentMemoryExport> {
  const count = (reason: MemoryRefusalReason): void => {
    refusals[reason] = (refusals[reason] ?? 0) + 1;
  };
  /** Count why, and say no more than that there is no answer. An error of the engine may name an entry. */
  const refused = (error: unknown): CleoError => {
    count(error instanceof Refusal ? error.reason : 'read failed');
    return withheld();
  };
  /** Do one step whose failure has one reason. */
  const orRefuse = <T>(reason: MemoryRefusalReason, step: () => T): T => {
    try {
      return step();
    } catch {
      // @sync-invariant none:local-only a read is refused, and nothing is written
      throw new Refusal(reason);
    }
  };
  let engine: AkbPilotEngine;
  try {
    engine = loadAkbEngine(backend);
    refuseRealStore(storePath);
  } catch (error) {
    count('not allowed here');
    throw error;
  }
  const opened: Array<{ close(): void | Promise<void> }> = [];
  const close = async (): Promise<void> => {
    await Promise.allSettled(opened.splice(0).map(async (one) => one.close()));
  };

  try {
    const exported = identityOf(file, true);
    const reader = await engine.openStore(file).catch(() => {
      // @sync-invariant none:local-only a read is refused, and nothing is written
      throw new Refusal('unusable file');
    });
    opened.push(reader);
    const origin = await readMemoryOrigin(reader);
    if (origin?.scope !== memorySpace(scope) || origin.device !== device) {
      // @sync-invariant none:local-only a read is refused, and nothing is written
      throw new Refusal('file from elsewhere');
    }
    // @sync-invariant none:local-only a read is refused, and nothing is written
    if (origin.engine !== AKB_ENGINE_SHA256) throw new Refusal('file of another engine');

    const parts = (): string[] =>
      ['', '-wal', '-shm'].map((part) => identityOf(storePath + part, false));
    const [store] = parts();
    const probe = orRefuse('unusable store', () => openCleoDbSnapshot(storePath));
    opened.push(probe);
    const version = orRefuse('unusable store', () => {
      const asked = probe.db.prepare('PRAGMA data_version');
      asked.get();
      return asked;
    });
    let seen = parts();
    // @sync-invariant none:local-only a read is refused, and nothing is written
    if (seen[0] !== store) throw new Refusal('unusable store');

    const sign = (): string => {
      const now = parts();
      const same = seen.every((id, part) => id === 'none' || id === now[part]);
      const moved = version.get()?.['data_version'];
      if (!same || typeof moved !== 'number' || restoreMarkerBlocks(storePath)) {
        // @sync-invariant none:local-only a read is refused, and nothing is written
        throw new Refusal('unusable store');
      }
      seen = now;
      return [moved, ...['', '-wal'].map((part) => identityOf(storePath + part, true))].join(' ');
    };

    let judged: { readonly sign: string; readonly current: boolean } | undefined;
    /** Refuse unless the store still has the digest of the file. Synchronous, so nothing here runs between. */
    const requireCurrent = (): void => {
      for (let digests = 0; ; digests++) {
        // Read before the digest: a write that lands meanwhile moves it, and the next round sees that.
        const now = orRefuse('unusable store', sign);
        if (judged?.sign === now) {
          if (judged.current) return;
          // @sync-invariant none:local-only a read is refused, and nothing is written
          throw new Refusal('not current');
        }
        // @sync-invariant none:local-only a read is refused, and nothing is written
        if (digests === DIGESTS) throw new Refusal('store never rests');
        // On a connection of its own, which has kept no page from before.
        const report = orRefuse('unusable store', () => exportMemoryTables(storePath, scope.scope));
        judged = { sign: now, current: memoryFileAnswers(origin, scope, report) };
      }
    };
    const check = (): MemoryCaller => {
      // The host's code runs here and may change anything, so all else is looked at after it.
      const caller = orRefuse('caller not known', () => {
        const asked = whoAsks();
        return asked && { audience: asked.audience, history: asked.history === true };
      });
      const requires = (holds: boolean, reason: MemoryRefusalReason): void => {
        // @sync-invariant none:local-only a read is refused, and nothing is written
        if (!holds) throw new Refusal(reason);
      };
      if (!caller || !['internal', 'personal'].includes(caller.audience)) {
        // @sync-invariant none:local-only a read is refused, and nothing is written
        throw new Refusal('caller not known');
      }
      requires(opened.length > 0, 'reader closed');
      if (scope.scope === 'project') {
        const elsewhere = 'store of another project';
        requires(orRefuse(elsewhere, () => projectOf(storePath)) === scope.projectId, elsewhere);
      } else {
        const here = orRefuse('store not named', () => globalStoreId(storePath));
        requires(here !== null && origin.store !== null, 'store not named');
        requires(here === origin.store, 'store of another home');
      }
      requires(identityOf(file, true) === exported && !hasUnreadLog(file), 'unusable file');
      requireCurrent();
      return caller;
    };
    /** Read between two checks. Whatever goes wrong says no more than that there is no answer. */
    const answer = async <T>(
      read: (actor: AkbActor, caller: MemoryCaller) => Promise<T>,
    ): Promise<T> => {
      try {
        const before = check();
        const found = await read(memoryReader(scope, before.audience), before);
        const after = check();
        if (after.audience === before.audience && after.history === before.history) return found;
        // @sync-invariant none:local-only a read is refused, and nothing is written
        throw new Refusal('caller not known');
      } catch (error) {
        // @sync-invariant none:local-only a read is refused, and nothing is written
        throw refused(error);
      }
    };
    check();

    let ties: Map<string, MemoryLink[]> | undefined;
    /** The ties by the entries they join. Those that lead outside the file name what is not here. */
    const readTies = async (): Promise<Map<string, MemoryLink[]>> => {
      if (ties) return ties;
      const found = new Map<string, MemoryLink[]>();
      const { entries } = await readHoldings(reader, (_name, data) => linkIn(data));
      for (const { kind, kept: link } of entries.values()) {
        if (kind !== 'memory_tie' || !link) continue;
        for (const end of new Set([link.from, link.to])) {
          const joined = found.get(end);
          if (joined) joined.push(link);
          else found.set(end, [link]);
        }
      }
      ties = found;
      return found;
    };
    /** The ties are closed to all, so each is shown only when both its ends are open to this caller. */
    const linksOf = async (actor: AkbActor, key: string): Promise<MemoryLink[]> => {
      const start = await reader.get(actor, key);
      const shown: MemoryLink[] = [];
      for (const link of (start && (await readTies()).get(start.key)) ?? []) {
        const other = link.from === start?.key ? link.to : link.from;
        if ((await reader.get(actor, other))?.key === other) shown.push(link);
      }
      return shown;
    };

    return {
      async get(key, asOf) {
        const { allowed, entry } = await answer(async (actor, { history }) => {
          if (asOf === undefined) return { allowed: true, entry: await reader.get(actor, key) };
          const past = history && Date.parse(asOf) <= Date.now();
          return { allowed: past, entry: past ? await reader.get(actor, key, { at: asOf }) : null };
        });
        if (!allowed) {
          count('history not open');
          // @sync-invariant none:local-only a read is refused, and nothing is written
          throw historyRefused();
        }
        return entry;
      },
      // Without the saved index: nothing vouches for its bytes.
      search: (words, limit) =>
        answer((actor) => reader.search(actor, words, limit === undefined ? {} : { limit })),
      links: (key) => answer((actor) => linksOf(actor, key)),
      trace: (key) =>
        answer(async (actor) => {
          const start = await reader.get(actor, key);
          const depths = new Map<string, number>(start ? [[start.key, 0]] : []);
          // A map also visits what is added to it on the way, so the nearest come first.
          for (const [name, depth] of depths) {
            if (depth === DEPTH) break;
            for (const { from, to } of await linksOf(actor, name)) {
              const next = from === name ? to : from;
              if (!depths.has(next)) depths.set(next, depth + 1);
            }
          }
          return [...depths]
            .filter(([, depth]) => depth > 0)
            .map(([reached, depth]) => ({ key: reached, depth }));
        }),
      close,
    };
  } catch (error) {
    await close();
    // @sync-invariant none:local-only a read is refused, and nothing is written
    throw refused(error);
  }
}
