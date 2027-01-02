/**
 * Push one stream's journal (journal spec §2.8 "Persist before push",
 * "Upload", §2.9, §1.3 "Local clock ahead"; T12343 S4-2).
 *
 * {@link pushStream} runs, in order:
 * 1. the preconditions: `sync.push` on, the stream cut and its genesis
 *    checkpoint stored (`genesis_pending` clear), so no segment ever
 *    precedes the checkpoint it extends;
 * 2. the local-clock check: the server's date is recorded for the sealer's
 *    clamp (`sync.server_clock`, read by `sealWallCeiling`); when this
 *    device's clock runs more than `MAX_DRIFT` ahead of it, push pauses
 *    (persisted as `sync.clock_ahead` for `cleo doctor`), so future-stamped
 *    HLCs do not spread; local writes are never refused;
 * 3. the rollback check: when the server already holds a later segment from
 *    this replica than the store has persisted, the store is behind (a
 *    restore or a copy) and must rebind (§1.5, §2.9); nothing is sent;
 * 4. seal everything pending, then pack and persist segments
 *    ({@link buildSegment}), advancing the device registry's high-water mark
 *    after each persist (the store ahead of the registry is the safe
 *    direction);
 * 5. upload the persisted segments, lowest `replicaSeq` first, one at a time,
 *    always the exact persisted bytes; a duplicate counts as stored.
 *
 * The upload goes through a {@link SegmentUploader} port: the journal client
 * in production (`cloud/nexus-vault.ts`), a fake in tests.
 *
 * @task T12343
 * @module store/sync/push
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { SERVER_CLOCK_KEY, withImmediateTransaction } from './clock-store.js';
import { isSyncFlagOn } from './flags.js';
import { genesisCutOf, genesisPending } from './genesis.js';
import { syncEnablePushCommand } from './repair.js';
import { reconcileDue, storeHwm } from './replica.js';
import type { ReplicaRegistry } from './replica-registry.js';
import { hasTable } from './schema.js';
import { type SecretSeals, sealPending } from './sealer.js';
import {
  type BuildSegmentOptions,
  buildSegment,
  deviceOnlyRowsIn,
  markSegmentPushed,
  type PersistedSegment,
  type SegmentSealer,
  unpushedSegments,
  withCountedRetire,
} from './segments.js';
import {
  countDeletes,
  describeHeld,
  type HeldDeletes,
  holdUnrecordedDeletes,
  unrecordedDeletes,
} from './unrecorded-deletes.js';

/** `MAX_DRIFT` (§1.3, Q6): how far this device's clock may run ahead of the server's. */
export const MAX_DRIFT_MS = 5 * 60 * 1000;

/** Sealing passes per push before it sends what is persisted (the rest waits for the next run). */
const SEAL_PASSES = 8;

/** `_sync_meta` key set while push is paused for a clock ahead of the server's (`cleo doctor`). */
export const CLOCK_AHEAD_KEY = 'sync.clock_ahead';

/**
 * Uploads one persisted segment; resolves with the server's seq, `duplicate` when it was stored already, or with
 * `refused`: the server takes nothing new, until the workspace has a plan or the project's hold ends.
 */
export type SegmentUploader = (
  segment: PersistedSegment,
) => Promise<
  | { readonly seq: number; readonly duplicate: boolean }
  | { readonly refused: string; readonly refusedKind: 'plan' | 'held' }
>;

/** Options for {@link pushStream}. */
export interface PushStreamOptions {
  readonly scope: TableScope;
  readonly stream: string;
  /** This store's bound replica (the stream knows it by the same id). */
  readonly replica: string;
  /** The merge key's project, or null on a home stream. */
  readonly project: string | null;
  readonly sealer: SegmentSealer;
  /** Signs each packed transaction for the stream ({@link BuildSegmentOptions.signTxn}). */
  readonly signTxn: BuildSegmentOptions['signTxn'];
  readonly upload: SegmentUploader;
  /**
   * The server's clock minus this device's, measured when its latest response
   * arrived (negative: this device runs ahead), or null when unknown.
   */
  readonly serverOffsetMs: number | null;
  /** The server's last stored `replicaSeq` for this replica on the stream, or null when unknown or none. */
  readonly serverLastReplicaSeq: number | null;
  /** The line of the hold Cleo Nexus put on the project: nothing is sealed or sent (T16382). */
  readonly heldLine?: string | null;
  /** The device registry, whose high-water mark advances after each persist. */
  readonly registry?: ReplicaRegistry;
  /** Wall clock. @defaultValue Date.now */
  readonly now?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  /** Seal and push although the flags are unreleased (tests and staging only). Never set from user input. */
  readonly allowUnreleased?: boolean;
  /** Override {@link MAX_DRIFT_MS} (tests). */
  readonly maxDriftMs?: number;
  /** ` --api-url …` for the commands a refusal names, when the project is linked to another server. */
  readonly atServer?: string;
  /** Phase A's sealed secrets for the sealer (§2.5, T13467); without them secret groups stay pending. */
  readonly secrets?: SecretSeals;
}

/**
 * Why {@link pushStream} sent nothing, as a kind callers branch on (the
 * message in `refused` is for people and may be reworded):
 * - `schema-missing`: the sync schema is not installed;
 * - `push-off`: `sync.push` is off;
 * - `no-genesis`: this store has no genesis cut on the stream;
 * - `genesis-pending`: the genesis checkpoint is not stored yet;
 * - `store-behind`: the server holds a later segment of this replica;
 * - `reconcile-pending`: the store rebound at open and has not reconciled
 *   against the stream yet (§1.5 N7, T13335);
 * - `plan`: the server takes no new changes without a running plan. Segments
 *   before the refusal may be stored; the rest stay unsent;
 * - `held`: Cleo Nexus takes no writes for the project (T16382). The same holds.
 * - `private-rows`: an older release packed rows that no longer leave this
 *   device (T16694). That segment and every later one stay unsent;
 * - `unrecorded-deletes`: an older release packed deletes of rows that were
 *   only missing here (T16784). That segment and every later one stay unsent.
 */
export type PushRefusal =
  | 'schema-missing'
  | 'push-off'
  | 'no-genesis'
  | 'genesis-pending'
  | 'store-behind'
  | 'reconcile-pending'
  | 'plan'
  | 'held'
  | 'private-rows'
  | 'unrecorded-deletes';

/** What {@link pushStream} did. */
export interface PushStreamReport {
  readonly stream: string;
  /** Why nothing was sent, or null. */
  readonly refused: string | null;
  /** The kind of `refused`, or null when nothing was refused. */
  readonly refusedKind: PushRefusal | null;
  /** Push paused because this device's clock is ahead of the server's. */
  readonly clockAhead: boolean;
  /** Transactions sealed, segments packed and persisted, segments the server stored (`duplicates` of them retries). */
  readonly sealed: number;
  readonly built: number;
  readonly pushed: number;
  readonly duplicates: number;
  /** The server seq of the last segment stored, or null. */
  readonly lastServerSeq: number | null;
  /** Groups the last seal pass held back, and why: nothing after one seals before it (§2.9). */
  readonly held: ReadonlyArray<{ readonly firstSeq: number; readonly reason: string }>;
  /** Deletes an older CLEO recorded for rows that were only missing here, taken out and not sent (T16784). */
  readonly heldDeletes: readonly HeldDeletes[];
}

const empty = (stream: string, fields: Partial<PushStreamReport>): PushStreamReport => ({
  stream,
  refused: null,
  refusedKind: null,
  clockAhead: false,
  sealed: 0,
  built: 0,
  pushed: 0,
  duplicates: 0,
  lastServerSeq: null,
  held: [],
  heldDeletes: [],
  ...fields,
});

/** Set or clear {@link CLOCK_AHEAD_KEY}. */
/** Set (or, with null, clear) one of push's `_sync_meta` keys. */
function setPushMeta(db: DatabaseSync, key: string, value: string | null, atIso: string): void {
  if (value === null) {
    db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(key);
    return;
  }
  db.prepare(
    'INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, atIso);
}

/**
 * Seal, persist and upload one stream's pending journal (module docs).
 * Must run outside a transaction. An upload failure propagates after the
 * segments before it were recorded; the next run resends from the lowest
 * unpushed `replicaSeq`, with the same bytes.
 *
 * @param db - The store.
 * @param o - {@link PushStreamOptions}.
 * @returns What was sealed, persisted and stored, or why nothing was sent.
 */
export async function pushStream(
  db: DatabaseSync,
  o: PushStreamOptions,
): Promise<PushStreamReport> {
  const env = o.env ?? process.env;
  const now = o.now ?? Date.now;
  if (!hasTable(db, '_sync_segment'))
    return empty(o.stream, {
      refused: 'sync schema not installed',
      refusedKind: 'schema-missing',
    });
  if (!isSyncFlagOn(db, 'sync.push', env))
    return empty(o.stream, { refused: 'sync.push is off', refusedKind: 'push-off' });
  if (genesisCutOf(db, o.stream) === undefined) {
    return empty(o.stream, {
      refused: `${o.stream} has no genesis cut on this store: run \`${syncEnablePushCommand(o.scope)}\``,
      refusedKind: 'no-genesis',
    });
  }
  if (genesisPending(db, o.stream)) {
    return empty(o.stream, {
      refused: `${o.stream}'s genesis checkpoint is not stored yet: run \`${syncEnablePushCommand(o.scope)}\` again`,
      refusedKind: 'genesis-pending',
    });
  }
  if (o.heldLine) return empty(o.stream, { refused: o.heldLine, refusedKind: 'held' });
  // §1.5 (T13335): a store that rebound pushes nothing until its copy
  // reconcile has run against the stream.
  const due = reconcileDue(db);
  if (due !== null) {
    return empty(o.stream, {
      refused: `this store rebound from replica ${due.from} to ${due.to} and has not reconciled against ${o.stream} yet: \`cleo cloud sync\` reconciles it first`,
      refusedKind: 'reconcile-pending',
    });
  }
  const nowMs = now();
  const atIso = new Date(nowMs).toISOString();
  // §1.3: the observed server date bounds what the sealer stamps
  // (sealWallCeiling), and a clock running ahead of it pauses push, never writes.
  if (o.serverOffsetMs !== null) {
    setPushMeta(
      db,
      SERVER_CLOCK_KEY,
      JSON.stringify({ offsetMs: o.serverOffsetMs, atMs: nowMs }),
      atIso,
    );
  }
  const drift = o.serverOffsetMs === null ? 0 : -o.serverOffsetMs;
  if (drift > (o.maxDriftMs ?? MAX_DRIFT_MS)) {
    setPushMeta(db, CLOCK_AHEAD_KEY, JSON.stringify({ driftMs: drift }), atIso);
    return empty(o.stream, { clockAhead: true });
  }
  setPushMeta(db, CLOCK_AHEAD_KEY, null, atIso);
  // §1.5 / §2.9: the server is authoritative. A later segment there than this
  // store ever persisted means the store was restored or copied behind it.
  const local = storeHwm(db, o.replica)[o.stream] ?? null;
  if (o.serverLastReplicaSeq !== null && (local === null || o.serverLastReplicaSeq > local)) {
    return empty(o.stream, {
      refused: `the server holds replicaSeq ${o.serverLastReplicaSeq} of replica ${o.replica} on ${o.stream}, but this store persisted only ${local ?? 'none'}: the store is behind (restored or copied) and must rebind to a new replica (T12753)`,
      refusedKind: 'store-behind',
    });
  }

  let sealed = 0;
  let held: PushStreamReport['held'] = [];
  // Bounded: steady concurrent writers never keep the push from sending; the
  // next run seals the rest.
  for (let pass = 0; pass < SEAL_PASSES; pass++) {
    const r = sealPending(db, {
      scope: o.scope,
      replica: o.replica,
      now,
      env,
      ...(o.allowUnreleased ? { allowUnreleased: true } : {}),
      ...(o.secrets ? { secrets: o.secrets } : {}),
    });
    sealed += r.txns;
    held = r.pending;
    if (r.refused !== null || r.captures === 0 || r.pending.length > 0) break;
  }
  // Before anything is packed: a package is signed and cannot be changed.
  const heldDeletes = withImmediateTransaction(db, () =>
    holdUnrecordedDeletes(db, o.scope, o.replica),
  );
  const packedDeletes = unrecordedDeletes(db);
  let built = 0;
  for (;;) {
    const seg = buildSegment(db, {
      stream: o.stream,
      replica: o.replica,
      scope: o.scope,
      project: o.project,
      sealer: o.sealer,
      signTxn: o.signTxn,
      nowIso: new Date(now()).toISOString(),
    });
    if (seg === null) break;
    built += 1;
    // §2.8: the registry follows the store; a crash before this leaves the
    // store ahead of it, the safe direction.
    if (o.registry?.get(o.replica)) o.registry.advanceHwm(o.replica, o.stream, seg.replicaSeq);
  }

  let pushed = 0;
  let duplicates = 0;
  let lastServerSeq: number | null = null;
  for (const packed of unpushedSegments(db, o.stream, o.replica)) {
    // One the server already has is only confirmed. A sealed segment is never
    // changed or skipped: its number and its bytes stand (§2.8), but for one
    // the server's contract refuses for its count (T16699).
    const onServer = o.serverLastReplicaSeq !== null && packed.replicaSeq <= o.serverLastReplicaSeq;
    const seg = onServer ? packed : withCountedRetire(db, packed, o);
    const kept = onServer ? 0 : deviceOnlyRowsIn(db, o.scope, seg);
    if (kept > 0) {
      return empty(o.stream, {
        refused: `an older CLEO packed ${kept} row(s) of saves or goals into change package ${seg.replicaSeq} of ${o.stream}; they stay on this computer now, so this package and what follows it are not sent. To send the rest without these rows, run \`cleo project link --rebind${o.atServer ?? ''}\` and then \`cleo cloud sync${o.atServer ?? ''}\`. If you do nothing, sending stays stopped, changes of other computers still arrive, and nothing is lost`,
        refusedKind: 'private-rows',
        sealed,
        built,
        pushed,
        duplicates,
        lastServerSeq,
        held,
        heldDeletes,
      });
    }
    const wrong = onServer ? [] : packedDeletes.filter((d) => seg.txns.includes(d.txn));
    if (wrong.length > 0) {
      return empty(o.stream, {
        refused: `an older CLEO packed deletes of rows that were only missing here into change package ${seg.replicaSeq} of ${o.stream} (${describeHeld(countDeletes(wrong))}); sent, they would delete these rows on every other computer, so this package and what follows it are not sent. To send the rest without them, run \`cleo project link --rebind${o.atServer ?? ''}\` and then \`cleo cloud sync${o.atServer ?? ''}\`, which also fetches the rows back. If you do nothing, sending stays stopped, changes of other computers still arrive, and nothing is lost`,
        refusedKind: 'unrecorded-deletes',
        sealed,
        built,
        pushed,
        duplicates,
        lastServerSeq,
        held,
        heldDeletes,
      });
    }
    const stored = await o.upload(seg);
    if ('refused' in stored) {
      return empty(o.stream, {
        refused: stored.refused,
        refusedKind: stored.refusedKind,
        sealed,
        built,
        pushed,
        duplicates,
        lastServerSeq,
        held,
        heldDeletes,
      });
    }
    markSegmentPushed(db, {
      stream: o.stream,
      replica: o.replica,
      replicaSeq: seg.replicaSeq,
      serverSeq: stored.seq,
      nowIso: new Date(now()).toISOString(),
    });
    pushed += 1;
    if (stored.duplicate) duplicates += 1;
    lastServerSeq = stored.seq;
  }
  return empty(o.stream, { sealed, built, pushed, duplicates, lastServerSeq, held, heldDeletes });
}
