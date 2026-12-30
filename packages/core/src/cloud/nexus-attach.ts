/**
 * Attach this machine's copy of a project to Cleo Nexus and report its
 * presence: steps 3 to 5 of `cleo project link` with a device credential
 * (cleo-nexus device contract §3.6, §3.7).
 *
 * 1. `ensureProjectReplica` binds the canonical project store to a replica
 *    once (no `sync.*` flag is set, so capture, push and pull stay off) and
 *    returns its id.
 * 2. `POST /v1/projects/:projectId/replicas {deviceId, replicaId}` pins that
 *    replica to this Nexus device. The pin never moves: a 409 `replica-copied`
 *    whose holder is a revoked device of the same user means this machine was
 *    re-enrolled, so the store rebinds (`device-reenrolled`) and the new id is
 *    attached; any other holder is a genuinely copied store and fails with
 *    `E_NEXUS_REPLICA_COPIED`.
 * 3. `PUT /v1/projects/:projectId/replicas/:replicaId/presence` sends the
 *    path-free presence ({@link toReplicaPresence}) built from a local git
 *    probe. A presence failure is a warning: the attach already stands.
 *
 * Nothing here sends a path, a hostname or a secret.
 *
 * @task T12905
 * @epic T12323
 */

import type { DatabaseSync } from 'node:sqlite';
import type { NexusFleetLocation, NexusReplicaAttachment } from '@cleocode/contracts';
import { ReplicaPresence } from '@cleocode/contracts/cloud';
import type { ProjectReplicaBinding } from '@cleocode/contracts/nexus-cloud.js';
import { resolveStableDeviceIdPath } from '@cleocode/paths';
import { z } from 'zod';
import { shellQuote } from '../lib/shell-quote.js';
import { probeGitState } from '../nexus/git-state.js';
import type { SyncOpenOptions } from '../store/sync/replica.js';
import { type FetchLike, Http, NexusError } from './http.js';
import { NexusAccountError, resolveNexusApiUrl } from './nexus-auth.js';
import { toReplicaPresence } from './presence.js';

/** Timeout of each attach or presence call. */
export const NEXUS_ATTACH_TIMEOUT_MS = 15_000;

/** The store binding the attach needs: bind once, and rebind on a re-enrolled device. */
export interface ProjectReplicaBinder {
  /** Bind the store if it is unbound; return the active replica id. */
  ensure(): Promise<{ replicaId: string; reboundFrom?: string }>;
  /** Rows of saves or goals ready to send; a new id would then stop receiving, too (T16694). */
  unsentPrivateRows?(): Promise<number>;
  /** Retire the active replica and mint a new id (contract §3.7, R6). */
  rebindReenrolled(): Promise<{ replicaId: string; previousReplicaId: string }>;
}

/** Options for {@link attachProjectReplica}. */
export interface AttachProjectReplicaOptions {
  /** Resolved API origin. */
  apiUrl: string;
  /** The device credential's bearer token (never logged). */
  bearer: string;
  /** This machine's Nexus device id. */
  deviceId: string;
  /** The server's project id. */
  projectId: string;
  /** Project root, for the local git probe only (never sent). */
  projectRoot: string;
  /** CLEO version reported in presence. */
  cliVersion: string;
  /** Store binding; defaults to the canonical project store ({@link canonicalReplicaBinder}). */
  binder?: ProjectReplicaBinder;
  /** `fetch` override. */
  fetch?: FetchLike;
  /** Clock, for the presence observation time when git cannot be probed. */
  now?: () => Date;
  /** Per-call timeout; default {@link NEXUS_ATTACH_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * `cleo project link --rebind`: retire the store's replica and mint a new id
   * before attaching. The remedy when the old id is held by another device:
   * this machine's revoked device after a re-enrolment (when the server cannot
   * say so itself), or the original of a copied store.
   */
  rebind?: boolean;
}

const attachAnswer = z.looseObject({ replicaId: z.string() });
const presenceAnswer = z.looseObject({ presenceAt: z.string() });

/** Refuse to replace another home's replica during an ordinary project link. */
export function requireProjectReplicaHome(binding: ProjectReplicaBinding, apiUrl: string): void {
  if (binding.matches) return;
  const origin = `--api-url ${shellQuote(apiUrl)}`;
  const home = binding.boundHome;
  let retry: string;
  if (home && !/\p{Cc}/u.test(home)) {
    const restore =
      home === binding.currentHome
        ? `restore ${shellQuote(resolveStableDeviceIdPath())} from backup or recreate the missing file with the single line ${binding.boundDeviceId}, then `
        : '';
    retry = `${restore}run \`CLEO_HOME=${shellQuote(home)} cleo project link ${origin}\` to keep the replica`;
  } else {
    retry = `restore the original CLEO home, including device-id (${binding.boundDeviceId}) and its sync registry, set CLEO_HOME to it and verify a match with \`cleo cloud status ${origin}\` before running \`cleo project link ${origin}\``;
  }
  // @sync-invariant none:local-only a different home may not take over a local project replica
  throw new NexusAccountError(
    'E_NEXUS_REPLICA_HOME',
    `cannot confirm that ${binding.currentHome} (${binding.currentDeviceId ?? 'no readable device-id'}) owns the project replica bound to local device ${binding.boundDeviceId}`,
    binding.unsentPrivateRows
      ? retry
      : `${retry}. Only run \`cleo project link --rebind ${origin}\` to deliberately create a new replica in this home`,
  );
}

/**
 * The binder over the canonical project store: opens it through the
 * dual-scope chokepoint (never a raw file) and binds in live mode.
 *
 * @param projectRoot - Project root whose `.cleo/cleo.db` holds the replica.
 * @param rebind - Explicit permission to replace a foreign binding.
 * @param apiUrl - Nexus origin to preserve in the retry command.
 * @returns A binder for {@link attachProjectReplica}.
 */
export function canonicalReplicaBinder(
  projectRoot: string,
  rebind = false,
  apiUrl = resolveNexusApiUrl(),
): ProjectReplicaBinder {
  const withStore = async <T>(bind: (db: DatabaseSync, opts: SyncOpenOptions) => T): Promise<T> => {
    const { openDualScopeDb, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
    // A live open could rebind a copy before the guarded bind sees it.
    const handle = await openDualScopeDb('project', projectRoot, { dedicated: true });
    try {
      return bind(getDualScopeNativeDb(handle), {
        dbPath: handle.dbPath,
        scope: 'project',
        mode: 'live',
        ...(!rebind
          ? {
              checkProjectBinding: (binding: ProjectReplicaBinding) =>
                requireProjectReplicaHome(binding, apiUrl),
            }
          : {}),
      });
    } finally {
      handle.close();
    }
  };
  return {
    async ensure() {
      const { ensureProjectReplica } = await import('../store/sync/replica.js');
      return withStore(ensureProjectReplica);
    },
    async unsentPrivateRows() {
      const { unsentDeviceOnlyRows } = await import('../store/sync/replica.js');
      return withStore((db) => unsentDeviceOnlyRows(db, 'project'));
    },
    async rebindReenrolled() {
      const { rebindReplica } = await import('../store/sync/replica.js');
      return withStore((db, opts) => rebindReplica(db, opts, 'device-reenrolled'));
    },
  };
}

/**
 * The binder over the global store (`<cleoHome>/cleo.db`): binds its
 * global-scope replica, the one the account's `home:` stream knows this
 * device's main brain by (T12952).
 *
 * @returns A binder for {@link attachHomeReplica}.
 */
export function canonicalGlobalReplicaBinder(): ProjectReplicaBinder {
  const open = async () => {
    const { openDualScopeDb, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
    const handle = await openDualScopeDb('global');
    return { db: getDualScopeNativeDb(handle), dbPath: handle.dbPath };
  };
  return {
    async ensure() {
      const { ensureGlobalReplica } = await import('../store/sync/replica.js');
      const { db, dbPath } = await open();
      return ensureGlobalReplica(db, { dbPath, mode: 'live' });
    },
    async rebindReenrolled() {
      const { rebindReplica } = await import('../store/sync/replica.js');
      const { db, dbPath } = await open();
      return rebindReplica(db, { dbPath, scope: 'global', mode: 'live' }, 'device-reenrolled');
    },
  };
}

/** True for the 409 the contract answers when this machine's own revoked device holds the replica. */
function isReenrolledHolder(err: unknown): boolean {
  return (
    err instanceof NexusError &&
    err.status === 409 &&
    err.details?.['holderState'] === 'revoked' &&
    err.details?.['holderSameUser'] === true
  );
}

/** The local git state as a presence body; never throws (a failed probe sends no git block). */
async function presenceBody(opts: AttachProjectReplicaOptions, replicaId: string) {
  const now = opts.now ?? (() => new Date());
  const git = await probeGitState({
    projectId: opts.projectId,
    deviceId: opts.deviceId,
    path: opts.projectRoot,
  });
  const location: NexusFleetLocation = {
    deviceId: opts.deviceId,
    replicaId,
    hostname: null,
    current: true,
    path: opts.projectRoot,
    state: 'live',
    lastSeen: now().toISOString(),
    git:
      git.probeErrorCode !== null && git.gitRoot === null
        ? null
        : {
            branch: git.branch,
            headSha: git.headSha,
            headCommittedAt: git.headCommittedAt,
            detached: git.detached,
            dirtyCount: git.dirtyCount,
            untrackedCount: git.untrackedCount,
            remote: {
              name: git.remoteName,
              url: git.remoteUrl,
              upstream: git.upstream,
              headSha: git.remoteHeadSha,
              ahead: git.ahead,
              behind: git.behind,
              fetchedAt: git.remoteFetchedAt,
              stale: git.remoteStale,
            },
            probedAt: git.probedAt,
            probeStale: false,
            probeErrorCode: git.probeErrorCode,
            probeError: git.probeError,
          },
    flags: [],
  };
  return toReplicaPresence(location, {
    deviceId: opts.deviceId,
    hostname: null,
    os: null,
    arch: null,
    cleoVersion: opts.cliVersion,
    lastHeartbeatAt: null,
    heartbeatStale: false,
    current: true,
  });
}

/**
 * Attach the project store's replica to this Nexus device and report its
 * presence (contract §3.6 steps 3 to 5). Idempotent: a repeat attaches the
 * same replica id (200) and re-sends presence.
 *
 * @param opts - Origin, credential, ids, project root and test overrides.
 * @returns The attachment and any warnings (a failed presence report).
 * @throws {NexusAccountError} `E_NEXUS_REPLICA_COPIED` when another live
 *   device or another user holds this replica id; an API error from the
 *   attach otherwise (mapped by the caller).
 */
export async function attachProjectReplica(
  opts: AttachProjectReplicaOptions,
): Promise<{ replica: NexusReplicaAttachment; warnings: string[] }> {
  return attachReplicaAt(
    {
      ...opts,
      binder:
        opts.binder ?? canonicalReplicaBinder(opts.projectRoot, opts.rebind === true, opts.apiUrl),
      what: "this project's store",
      relink: `\`cleo project link --api-url ${shellQuote(opts.apiUrl)}\``,
      kind: 'project',
    },
    `/v1/projects/${encodeURIComponent(opts.projectId)}/replicas`,
    (replicaId) => presenceBody(opts, replicaId),
  );
}

/** Options for {@link sendProjectPresence}. */
export interface SendProjectPresenceOptions
  extends Omit<AttachProjectReplicaOptions, 'binder' | 'rebind'> {
  /** The replica already attached from this device (the link's `replicaId`). */
  replicaId: string;
  /** Aborts the request alongside its timeout (teardown of best-effort work, T14284). */
  signal?: AbortSignal;
}

/**
 * The API client of an attach or presence call: the device credential, a
 * per-request timeout, and `maxAttempts` tries (one network call site).
 */
function attachHttp(
  opts: Pick<
    AttachProjectReplicaOptions,
    'apiUrl' | 'bearer' | 'deviceId' | 'fetch' | 'timeoutMs'
  > & { readonly signal?: AbortSignal },
  maxAttempts: number,
): Http {
  const timeoutMs = opts.timeoutMs ?? NEXUS_ATTACH_TIMEOUT_MS;
  const base = opts.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
  const signal = (): AbortSignal =>
    opts.signal === undefined
      ? AbortSignal.timeout(timeoutMs)
      : AbortSignal.any([AbortSignal.timeout(timeoutMs), opts.signal]);
  return new Http({
    baseUrl: opts.apiUrl,
    token: opts.bearer,
    deviceId: opts.deviceId,
    fetch: (input, init) => base(input, { ...init, signal: signal() }),
    maxAttempts,
  });
}

/**
 * Re-send an attached replica's presence only (contract §3.6 step 5), without
 * re-attaching: the periodic refresh (T13289). Same path-free body as the
 * attach ({@link toReplicaPresence} over a local git probe).
 *
 * @param opts - Origin, device credential, ids, project root and overrides.
 * @returns The server's `presenceAt`.
 * @throws An API or network error; the caller treats it as best-effort.
 */
export async function sendProjectPresence(
  opts: SendProjectPresenceOptions,
): Promise<{ presenceAt: string }> {
  const http = attachHttp(opts, 1);
  const body = ReplicaPresence.parse(await presenceBody(opts, opts.replicaId));
  return http.request(
    'PUT',
    `/v1/projects/${encodeURIComponent(opts.projectId)}/replicas/${encodeURIComponent(opts.replicaId)}/presence`,
    presenceAnswer,
    body,
  );
}

/** Options for {@link attachHomeReplica}. */
export interface AttachHomeReplicaOptions
  extends Omit<AttachProjectReplicaOptions, 'projectId' | 'projectRoot'> {}

/**
 * Attach this device's global store (the main brain) to the account's
 * `home:` stream and report its presence (T12952; cleo-nexus T084): the
 * same rules as {@link attachProjectReplica}, on `/v1/account/home/replicas`.
 * Presence carries no git block (the global store is not a repository).
 *
 * @param opts - Origin, credential, ids and test overrides.
 * @returns The attachment and any warnings.
 * @throws {NexusAccountError} `E_NEXUS_REPLICA_COPIED`, or an API error.
 */
export async function attachHomeReplica(
  opts: AttachHomeReplicaOptions,
): Promise<{ replica: NexusReplicaAttachment; warnings: string[] }> {
  return attachReplicaAt(
    {
      ...opts,
      binder: opts.binder ?? canonicalGlobalReplicaBinder(),
      what: 'your global CLEO store',
      relink: '`cleo login nexus`',
      kind: 'home',
    },
    '/v1/account/home/replicas',
    (replicaId) =>
      toReplicaPresence(
        {
          deviceId: opts.deviceId,
          replicaId,
          hostname: null,
          current: true,
          path: '',
          state: 'live',
          lastSeen: (opts.now ?? (() => new Date()))().toISOString(),
          git: null,
          flags: [],
        },
        {
          deviceId: opts.deviceId,
          hostname: null,
          os: null,
          arch: null,
          cleoVersion: opts.cliVersion,
          lastHeartbeatAt: null,
          heartbeatStale: false,
          current: true,
        },
      ),
  );
}

/** Shared attach flow over one replicas collection path. */
async function attachReplicaAt(
  opts: Omit<AttachProjectReplicaOptions, 'projectId' | 'projectRoot'> & {
    binder: ProjectReplicaBinder;
    /** What the store is called in messages. */
    what: string;
    /** The command that re-runs the attach. */
    relink: string;
    /** Which store this is: decides the remedy of a copied-store refusal. */
    kind: 'project' | 'home';
  },
  path: string,
  presenceOf: (replicaId: string) => unknown,
): Promise<{ replica: NexusReplicaAttachment; warnings: string[] }> {
  const binder = opts.binder;
  const http = attachHttp(opts, 2);
  const attach = (replicaId: string) =>
    http.request('POST', path, attachAnswer, { deviceId: opts.deviceId, replicaId });

  // Asked before the store is bound: that alone can give a copied store a new id.
  const waiting = (await binder.unsentPrivateRows?.()) ?? 0;
  const keepsItsId = (receives: boolean): NexusAccountError =>
    new NexusAccountError(
      'E_NEXUS_SYNC_REFUSED',
      `${opts.what} keeps its replica id: an older CLEO left ${waiting} row(s) of saves or goals ready to send, and with a new id it could no longer take changes in`,
      `nothing was changed in the store and nothing is lost: ${receives ? 'sending stays stopped, and changes of other computers still arrive' : 'this copy neither sends nor receives for now'}. A later CLEO sends the rest without these rows (T16747)`,
    );
  // @sync-invariant none:local-only a refused rebind changes nothing in the store
  if (opts.rebind === true && waiting > 0) throw keepsItsId(true);
  const bound = await binder.ensure();
  let replicaId = bound.replicaId;
  let reboundFrom = bound.reboundFrom ?? null;
  if (opts.rebind === true && reboundFrom === null) {
    const rebound = await binder.rebindReenrolled();
    replicaId = rebound.replicaId;
    reboundFrom = rebound.previousReplicaId;
  }
  try {
    await attach(replicaId);
  } catch (err) {
    if (!isReenrolledHolder(err)) {
      if (err instanceof NexusError && err.status === 409) {
        // The deployed server's 409 does not say who holds the replica
        // (no holderState/holderSameUser yet), so name both causes and the
        // one remedy that fixes either: a new replica id.
        throw new NexusAccountError(
          'E_NEXUS_REPLICA_COPIED',
          `${opts.what} (replica ${replicaId}) is already attached from another Nexus device: either this machine was re-enrolled as a new device (after a revoke), or the store was copied from another machine`,
          waiting > 0
            ? keepsItsId(false).fix
            : opts.kind === 'project'
              ? `run \`cleo project link --rebind --api-url ${shellQuote(opts.apiUrl)}\` to give this copy a new replica id and attach it. The original machine keeps its own`
              : 'revoke the stale device on cleocode.dev, then run `cleo login nexus` again',
        );
      }
      throw err;
    }
    // @sync-invariant none:local-only a refused rebind changes nothing in the store
    if (waiting > 0) throw keepsItsId(false);
    const rebound = await binder.rebindReenrolled();
    replicaId = rebound.replicaId;
    reboundFrom = rebound.previousReplicaId;
    try {
      await attach(replicaId);
    } catch (second) {
      throw new NexusAccountError(
        'E_NEXUS_REQUEST_FAILED',
        `this store was rebound from replica ${rebound.previousReplicaId} to ${replicaId} (this machine was re-enrolled), but attaching the new id failed: ${second instanceof Error ? second.message : String(second)}`,
        `re-run ${opts.relink} to finish the attach`,
      );
    }
  }

  const warnings: string[] = [];
  let presenceAt: string | null = null;
  try {
    const body = ReplicaPresence.parse(await presenceOf(replicaId));
    const answer = await http.request(
      'PUT',
      `${path}/${encodeURIComponent(replicaId)}/presence`,
      presenceAnswer,
      body,
    );
    presenceAt = answer.presenceAt;
  } catch (err) {
    warnings.push(
      `${opts.what} is attached, but its presence report failed (${err instanceof Error ? err.message : String(err)}); re-run ${opts.relink} to send it`,
    );
  }
  return {
    replica: { replicaId, deviceId: opts.deviceId, reboundFrom, presenceAt },
    warnings,
  };
}
