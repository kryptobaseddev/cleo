/**
 * CLI glue for the cloud vault and activity commands: `cleo cloud push |
 * pull | restore | verify | vault | lease release | activity`. Parses flags,
 * calls `@cleocode/core/cloud/nexus-vault.js` (or `nexus-cloud-activity.js`)
 * and emits one LAFS envelope, with a one-line human summary.
 *
 * @task T12337
 * @task T12950
 * @task T12951
 * @epic T12322
 */

import { resolve as resolvePath } from 'node:path';
import type {
  CloudActivityResult,
  CloudConflictField,
  CloudConflictResolveResult,
  CloudConflictsResult,
  CloudConflictsRetryResult,
  CloudDeviceOverviewResult,
  CloudJournalActivityResult,
  CloudLeaseReleaseResult,
  CloudNumberReport,
  CloudPushResult,
  CloudRepairResult,
  CloudRestoreNext,
  CloudRestoreResult,
  CloudSyncPushEnableResult,
  CloudSyncResult,
  CloudVaultScope,
  CloudVaultStatusResult,
  CloudVerifyResult,
  NexusAccountErrorCode,
} from '@cleocode/contracts';
import type { SyncDisableResult } from '@cleocode/core/cloud/nexus-sync-switch.js';
import type { VaultReplacement } from '@cleocode/core/cloud/nexus-vault.js';
import { shellQuote } from '@cleocode/core/lib/shell-quote';
import { describeSyncDisabled } from '@cleocode/core/store/sync/disable.js';
import { failNexus, nexusApiUrlArg } from './nexus-account-cli.js';
import { runCloudRead, stringArg } from './nexus-cloud-cli.js';
import { confirmSignedOut, tellSignedOutCheck } from './signed-out-cli.js';
import { terminalSafe } from './terminal-safe.js';

/** Parsed citty args. */
type Args = Readonly<Record<string, unknown>>;

/** `--scope project|global` (default project). */
function scopeArg(args: Args, operation: string): CloudVaultScope {
  const raw = stringArg(args, 'scope') ?? 'project';
  if (raw === 'project' || raw === 'global') return raw;
  failNexus(
    Object.assign(new Error(`unknown scope '${raw}'`), {
      code: 'E_VALIDATION',
      fix: 'use --scope project (default) or --scope global',
    }),
    operation,
  );
}

const vaultModule = () => import(/* webpackIgnore: true */ '@cleocode/core/cloud/nexus-vault.js');

function common(args: Args, operation: string) {
  return { apiUrl: nexusApiUrlArg(args), scope: scopeArg(args, operation) };
}

/** A device as a human line names it: its server-supplied name, else its id, made terminal-safe (T13295). */
const who = (name: string | null, id: string) => terminalSafe(name ?? id);
const conflictValue = (v: CloudConflictField['theirs']): string => terminalSafe(JSON.stringify(v));

/**
 * `--limit` of `cleo cloud activity`, validated (T13007): a whole number from
 * 1 to 200, else E_VALIDATION (exit 6 via `failNexus`).
 *
 * @param args - Parsed args.
 * @returns The limit, or `undefined` for the default.
 */
function activityLimitArg(args: Args): number | undefined {
  const raw = stringArg(args, 'limit');
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (/^\d+$/.test(raw) && Number.isSafeInteger(limit) && limit >= 1 && limit <= 200) return limit;
  throw Object.assign(new Error(`--limit must be a whole number from 1 to 200, got '${raw}'`), {
    code: 'E_VALIDATION',
    fix: 'pass --limit 1..200 (default 50)',
  });
}

/**
 * `cleo cloud push [--scope] [--force] [--hold] [--confirm-missing]`.
 *
 * @param args - Parsed args.
 */
export async function runCloudPush(args: Args): Promise<void> {
  await runCloudRead<CloudPushResult>(
    'cloud.push',
    async () =>
      (await vaultModule()).pushNexusVault({
        ...common(args, 'cloud.push'),
        force: args['force'] === true,
        hold: args['hold'] === true,
        confirmMissing: args['confirm-missing'] === true,
      }),
    (r) =>
      r.status === 'up-to-date'
        ? `Up to date: ${r.streamId} already holds this ${r.scope} store (snapshot ${r.snapshot?.checkpointId ?? 'none'}).`
        : `Pushed ${r.scope} snapshot ${r.snapshot?.checkpointId} to ${r.streamId} (${r.snapshot?.rows ?? 0} rows${r.parentCheckpointId ? `, parent ${r.parentCheckpointId}` : ', first snapshot'}${r.forked ? ', FORK: lease taken by force' : ''}).`,
  );
}

/**
 * `cleo cloud repair start|finish` (T16391).
 *
 * @param args - Parsed args.
 */
export async function runCloudRepair(args: Args): Promise<void> {
  const action = stringArg(args, 'action');
  if (action !== 'start' && action !== 'finish') {
    failNexus(
      Object.assign(new Error(`unknown action '${action}'`), {
        code: 'E_VALIDATION',
        fix: 'use `cleo cloud repair start` or `cleo cloud repair finish`',
      }),
      'cloud.repair',
    );
  }
  await runCloudRead<CloudRepairResult>(
    `cloud.repair.${action}`,
    async () => {
      const m = await import(/* webpackIgnore: true */ '@cleocode/core/cloud/nexus-repair-hold.js');
      const opts = { apiUrl: nexusApiUrlArg(args) };
      return action === 'start' ? m.startCloudRepair(opts) : m.finishCloudRepair(opts);
    },
    (r) =>
      r.status === 'finished'
        ? `The repaired project is uploaded (snapshot ${r.checkpointId}) and the hold is over: other computers may sync again.`
        : `This project is on hold in Cleo Nexus since ${r.since} for a repair on this computer. Repair it, then run \`cleo cloud repair finish\`.`,
  );
}

/**
 * `cleo sync enable push [--scope]`: record the store's genesis cut and push
 * its genesis checkpoint (T12343 S4-1b), turning capture, sealing and pull
 * on with it (T13549).
 *
 * @param args - Parsed args.
 */
export async function runSyncEnablePush(args: Args): Promise<void> {
  await runCloudRead<CloudSyncPushEnableResult>(
    'sync.enable.push',
    async () =>
      (await vaultModule()).enableSyncPush({
        ...common(args, 'sync.enable.push'),
        onHeld: (w) =>
          process.stderr.write(`Turning sync on by hand. ${terminalSafe(w.message)}\n`),
      }),
    (r) =>
      r.status === 'already'
        ? `Push is already on for ${r.streamId} (genesis cut at capture ${r.cut}).`
        : r.status === 'kept-off'
          ? `Nothing was sent for ${r.streamId}. ${terminalSafe(r.warnings.at(-1)?.message ?? '')}`
          : `Push is on for ${r.streamId}: genesis cut at capture ${r.cut}, checkpoint ${r.snapshot?.checkpointId}${r.status === 'resumed' ? ' (resumed)' : ''}.`,
  );
}

/**
 * `cleo sync disable [<flag>] [--scope]`: turn the saved sync flags off, persistently (T14905).
 * Local only: no sign-in and no network.
 *
 * @param args - Parsed args.
 */
export async function runSyncDisable(args: Args): Promise<void> {
  await runCloudRead<SyncDisableResult>(
    'sync.disable',
    async () => {
      const { disableSyncStore, parseDisableFlags } = await import(
        /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-sync-switch.js'
      );
      return disableSyncStore({
        scope: scopeArg(args, 'sync.disable'),
        flags: parseDisableFlags(stringArg(args, 'flag')),
        reason: stringArg(args, 'reason'),
      });
    },
    (r) => {
      const left = (['push', 'pull', 'seal', 'strict'] as const).filter(
        (f) => r.flags[`sync.${f}`],
      );
      return r.changed.length === 0
        ? `Sync was already off for the ${r.scope} store${left.length > 0 ? `; still on: ${left.join(', ')}` : ''}.`
        : `Sync is off for the ${r.scope} store: turned off ${r.changed.map((f) => f.slice('sync.'.length)).join(', ')}${left.length > 0 ? `; still on: ${left.join(', ')}` : ''}. Capture keeps recording local changes; \`cleo sync enable push\` turns it back on.`;
    },
  );
}

/**
 * `cleo cloud sync [--scope]`: seal, push, pull and apply each attached
 * stream (T12996). Without `--scope`, every attached stream.
 *
 * @param args - Parsed args.
 */
export async function runCloudSync(args: Args): Promise<void> {
  const scope = stringArg(args, 'scope') === undefined ? undefined : scopeArg(args, 'cloud.sync');
  let numberLines: (report: CloudNumberReport) => string[] = () => [];
  await runCloudRead<CloudSyncResult>(
    'cloud.sync',
    async () => {
      const result = await (await vaultModule()).cloudSync({
        apiUrl: nexusApiUrlArg(args),
        ...(scope !== undefined ? { scope } : {}),
      });
      // A stream that failed must not exit 0 (T13865); every stream's result rides in the details.
      const failed = result.streams.filter((st) => st.status === 'failed');
      if (failed.length > 0) {
        throw Object.assign(
          new Error(
            `cloud sync failed for ${failed.map((st) => `${st.streamId ?? st.scope} (${st.refused ?? 'no reason given'})`).join('; ')}`,
          ),
          {
            code: 'E_SYNC_STREAM_FAILED' satisfies NexusAccountErrorCode,
            fix:
              failed.find((st) => st.fix !== undefined)?.fix ??
              'nothing after the failure was applied on that stream; run `cleo cloud sync` again, and if it fails the same way report the reason',
            publicDetails: { streams: result.streams, warnings: result.warnings },
          },
        );
      }
      if (result.streams.some((st) => st.numbers)) {
        ({ numberReportLines: numberLines } = await import(
          /* webpackIgnore: true */ '@cleocode/core/store/sync/number-collisions.js'
        ));
      }
      return result;
    },
    (r) =>
      r.streams
        .flatMap((st) => [
          st.status === 'synced'
            ? `${st.streamId}: sent ${st.sent} segment(s), received ${st.received}, applied ${st.applied}${st.held > 0 ? `, ${st.held} held` : ''}${st.conflicts > 0 ? `, ${st.conflicts} in conflict` : ''} (at ${st.after} of ${st.head}).`
            : st.refusedKind === 'held' && st.refused
              ? terminalSafe(st.refused)
              : `${st.streamId ?? st.scope}: ${st.status}${st.refused ? ` (${st.refused})` : ''}.`,
          ...(st.numbers ? numberLines(st.numbers).map(terminalSafe) : []),
        ])
        .join('\n'),
  );
}

/**
 * `cleo cloud pull [--scope] [--force]`.
 *
 * @param args - Parsed args.
 */
export async function runCloudPull(args: Args): Promise<void> {
  await runCloudRestoreLike(args, 'cloud.pull', 'pull');
}

/**
 * `cleo cloud restore [<name>] [--scope] [--checkpoint <id>] [--project <name|id> --into <dir>] [--force]`.
 *
 * @param args - Parsed args.
 */
export async function runCloudRestore(args: Args): Promise<void> {
  await runCloudRestoreLike(args, 'cloud.restore', 'restore');
}

/**
 * The project a restore names (the `<name>` positional or `--project`), as
 * the server's project id: a name or label is resolved through the account's
 * project list (T13102). `undefined` when none was given.
 *
 * @param args - Parsed args.
 * @returns The project id, or `undefined`.
 * @throws `E_VALIDATION` when both are given and differ, or with `--scope global`;
 *   `E_NEXUS_VAULT_TARGET_OCCUPIED` when, without `--into`, the current directory is
 *   inside another CLEO project; `E_NEXUS_PROJECT_AMBIGUOUS` / `E_NEXUS_PROJECT_NOT_FOUND`
 *   from the resolution.
 */
async function restoreProjectId(args: Args): Promise<string | undefined> {
  const positional = stringArg(args, 'name');
  const flag = stringArg(args, 'project');
  if (positional !== undefined && flag !== undefined && positional !== flag) {
    throw Object.assign(new Error('give the project once: as <name> or as --project'), {
      code: 'E_VALIDATION',
      fix: 'use `cleo cloud restore <name>` (or `--project <name>`), not both',
    });
  }
  const ref = positional ?? flag;
  if (ref === undefined) return undefined;
  if (stringArg(args, 'scope') === 'global') {
    throw Object.assign(new Error('a project name restores a project, not the global store'), {
      code: 'E_VALIDATION',
      fix: 'drop --scope global to restore the project, or drop the project to restore the global store',
    });
  }
  const { assertNexusRestoreTarget, resolveNexusProjectRef } = await import(
    /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-project-names.js'
  );
  // Without --into the restore lands in the current directory: never inside another project.
  if (stringArg(args, 'into') === undefined) assertNexusRestoreTarget();
  const resolved = await resolveNexusProjectRef(ref, { apiUrl: nexusApiUrlArg(args) });
  if (resolved.matchedBy === 'name') {
    process.stderr.write(
      `Restoring "${terminalSafe(resolved.name ?? '')}" (project ${resolved.projectId})...\n`,
    );
  }
  return resolved.projectId;
}

/** Say what a pull or restore replaces, before it does (T16797). */
function tellReplacement(what: VaultReplacement): void {
  const { snapshot, unsent, only } = what;
  const by = [snapshot.deviceName, snapshot.createdAt].filter((x) => x !== null).join(', ');
  const kept =
    unsent === 0
      ? ''
      : ` ${unsent === null ? 'Changes' : `${unsent} change(s)`} that were not sent yet will be in that backup only.`;
  const replaced = only
    ? `${only.count} file(s) or database(s) of the ${what.scope} store in ${what.target} with newer ones (${only.named}), from`
    : `the ${what.scope} store in ${what.target} (tasks, files, databases) with`;
  process.stderr.write(
    terminalSafe(
      `Replacing ${replaced} snapshot ${snapshot.checkpointId}${by ? ` (${by})` : ''}. A backup of this store is made first.${kept} Until it is done, other cleo commands ${what.scope === 'global' ? 'of every project' : 'in this project'} wait, then refuse.`,
    ) + '\n',
  );
}

async function runCloudRestoreLike(
  args: Args,
  operation: string,
  mode: 'pull' | 'restore',
): Promise<void> {
  await runCloudRead<CloudRestoreResult>(
    operation,
    async () => {
      const checkpointId = stringArg(args, 'checkpoint');
      const projectId = mode === 'restore' ? await restoreProjectId(args) : undefined;
      const into = stringArg(args, 'into');
      const restored = await (await vaultModule()).restoreNexusVault({
        ...common(args, operation),
        mode,
        force: args['force'] === true,
        confirmSignedOut: confirmSignedOut(args['accept-signed-out-devices'] === true),
        onSignedOutCheck: tellSignedOutCheck,
        onReplace: tellReplacement,
        // The warm daemon keeps the stores it answered for open; the next command starts a new one.
        releaseStore: async () => {
          const { stopped } = await (await import('../warm/lifecycle.js')).stopWarmDaemon();
          if (stopped) {
            process.stderr.write(
              'Ended the warm daemon, which can hold this store. A command it was answering, for this or another project, may fail; run that again.\n',
            );
          }
        },
        ...(mode === 'restore' && checkpointId !== undefined ? { checkpointId } : {}),
        ...(mode === 'restore' && projectId !== undefined ? { projectId } : {}),
        ...(mode === 'restore' && into !== undefined ? { into } : {}),
        relink: async (projectRoot: string) => {
          const { linkProjectToNexus } = await import(
            /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-link.js'
          );
          try {
            const linked = await linkProjectToNexus({ apiUrl: nexusApiUrlArg(args), projectRoot });
            return linked.warnings;
          } catch (err) {
            return [
              `restored, but attaching this copy failed (${err instanceof Error ? err.message : String(err)}); run \`cleo project link\``,
            ];
          }
        },
      });
      // The JSON envelope carries the same next step as the human line (T14901).
      const next = cloudRestoreNext(restored);
      return next ? { ...restored, next } : restored;
    },
    cloudRestoreSummary,
  );
}

/**
 * One human line for `cleo cloud pull` and `cleo cloud restore`.
 *
 * @param r - Restore result.
 * @returns e.g. `Restored project snapshot cp-1 into /p: 12 table(s) verified by count and hash; replica r-1 retired → r-2.`
 */
export function cloudRestoreSummary(r: CloudRestoreResult): string {
  if (r.status === 'up-to-date') {
    return `Up to date: this ${r.scope} store already holds snapshot ${r.snapshot?.checkpointId ?? 'none'}.`;
  }
  const backup = r.safetyBackup ? `; previous state saved to ${r.safetyBackup}` : '';
  // The placed file is a new store instance: its replica was retired (T13109).
  // A copy's carried replica stays live where it belongs; only the copy moves on.
  const carried =
    r.replica?.reason === 'file-identity'
      ? 'from a copied file'
      : r.replica?.reason === 'foreign-device'
        ? 'from another device'
        : null;
  const replica = !r.replica
    ? ''
    : carried
      ? `; this copy now has its own replica ${r.replica.current} (${r.replica.reason}: it carried ${r.replica.retired} ${carried})`
      : `; replica ${r.replica.retired} retired → ${r.replica.current}`;
  const newer = r.newerChanges ? `; ${r.newerChanges} newer change(s) applied` : '';
  const behind = r.warnings.some((w) => w.code === 'W_NEXUS_VAULT_JOURNAL_UNREAD')
    ? ' This copy is NOT current yet: see the warning above.'
    : '';
  const next = r.next ? ` Next: ${r.next.command}` : '';
  return `Restored ${r.scope} snapshot ${r.snapshot?.checkpointId} into ${r.target}: ${r.tables} table(s) verified by count and hash${backup}${replica}${newer}.${behind}${next}`;
}

/**
 * The step after a restore that landed somewhere other than the current
 * directory (T14901): a restored project is only a project from inside its
 * directory, so a command run from elsewhere fails with E_CLEO_NOT_FOUND.
 *
 * @param r - The restore result.
 * @param cwd - The directory the command ran from.
 * @returns The `cd` step, or undefined for the global store, an up-to-date
 *   store, or a restore into the current directory.
 */
export function cloudRestoreNext(
  r: Pick<CloudRestoreResult, 'scope' | 'status' | 'target'>,
  cwd: string = process.cwd(),
): CloudRestoreNext | undefined {
  if (r.status !== 'restored' || r.scope !== 'project') return undefined;
  if (resolvePath(r.target) === resolvePath(cwd)) return undefined;
  return { cd: r.target, command: `cd ${shellQuote(r.target)}` };
}

/**
 * The `--deep` part of the `cleo cloud verify` line (T13291): how many
 * snapshots and segments passed the byte check, and the first failure.
 *
 * @param deep - The deep check, absent without `--deep`.
 * @returns The clause, empty without `--deep`.
 */
export function deepVerifyClause(deep: CloudVerifyResult['deep']): string {
  if (!deep) return '';
  const passed = deep.snapshots.filter((x) => x.ok).length;
  const failed = deep.snapshots.find((x) => !x.ok);
  const segments = `${deep.segments.checked} segment(s) after seq ${deep.segments.from} ${deep.segments.ok ? 'verified' : `verified, then FAILED: ${deep.segments.problem}`}`;
  return `; deep: ${passed}/${deep.snapshots.length} snapshot bundle(s) verified${failed ? ` (${failed.checkpointId} FAILED: ${failed.problem})` : ''}, ${segments}`;
}

/**
 * The human line of `cleo cloud verify`: verdict, differing tables, local
 * integrity, each device against the head, the `--deep` part, and where local
 * backups are checked.
 *
 * @param r - The verify result.
 * @returns The line.
 */
export function cloudVerifySummary(r: CloudVerifyResult): string {
  const bad = r.tables.filter((t) => !t.match).map((t) => t.table);
  const devices = r.devices
    .map(
      (d) => `${who(d.deviceName, d.deviceId)} ${d.matchesHead ? 'matches' : 'differs from'} head`,
    )
    .join('; ');
  return `Verify ${r.scope}: ${r.verdict}${bad.length ? ` (${bad.length} table(s) differ: ${bad.slice(0, 8).join(', ')}${bad.length > 8 ? ', …' : ''})` : ''}; local integrity ${r.localIntegrity ? 'ok' : 'FAILED'}${devices ? `; ${devices}` : ''}${deepVerifyClause(r.deep)}.${r.syncDisabled ? ` ${terminalSafe(describeSyncDisabled(r.syncDisabled))}.` : ''} Local backups: \`cleo backup verify\`.`;
}

/**
 * `cleo cloud verify [--scope] [--deep]`.
 *
 * @param args - Parsed args.
 */
export async function runCloudVerify(args: Args): Promise<void> {
  await runCloudRead<CloudVerifyResult>(
    'cloud.verify',
    async () =>
      (await vaultModule()).verifyNexusVault({
        ...common(args, 'cloud.verify'),
        deep: args['deep'] === true,
      }),
    cloudVerifySummary,
  );
}

/**
 * `cleo cloud vault [--scope]`.
 *
 * @param args - Parsed args.
 */
export async function runCloudVault(args: Args): Promise<void> {
  await runCloudRead<CloudVaultStatusResult>(
    'cloud.vault',
    async () => (await vaultModule()).nexusVaultStatus(common(args, 'cloud.vault')),
    (r) =>
      `Vault ${r.scope} ${r.streamId}: ${r.lineage.length} snapshot(s), head ${r.head?.checkpointId ?? 'none'}${r.head ? ` by ${who(r.head.deviceName, r.head.deviceId)}` : ''}; this store last synced ${r.lastSynced ?? 'never'}; ${r.pendingChanges.length} table(s) changed since; leases: ${r.leases.map((l) => `${l.role} ${who(l.deviceName, l.deviceId ?? l.replicaId)} until ${l.expiresAt}${l.mine ? ' (this machine)' : ''}${l.forkedFromReplicaId ? ' (forked)' : ''}`).join('; ') || 'none'}.`,
  );
}

/**
 * `cleo cloud lease release [--scope]`.
 *
 * @param args - Parsed args.
 */
export async function runCloudLease(args: Args): Promise<void> {
  const action = stringArg(args, 'action') ?? 'release';
  if (action !== 'release') {
    failNexus(
      Object.assign(new Error(`unknown action '${action}'`), {
        code: 'E_VALIDATION',
        fix: 'use `cleo cloud lease release` (see `cleo cloud vault` for holders)',
      }),
      'cloud.lease.release',
    );
  }
  await runCloudRead<CloudLeaseReleaseResult>(
    'cloud.lease.release',
    async () => (await vaultModule()).releaseNexusVaultLease(common(args, 'cloud.lease.release')),
    (r) =>
      r.released
        ? `Released the write lease on ${r.streamId}: another device may push now.`
        : `This machine held no write lease on ${r.streamId}.`,
  );
}

/**
 * `cleo cloud activity [--limit] [--before] [--project]`.
 *
 * @param args - Parsed args.
 */
export async function runCloudActivity(args: Args): Promise<void> {
  if (args.devices === true) {
    await runCloudDeviceOverview(args);
    return;
  }
  if (args.journal === true) {
    await runCloudJournalActivity(args);
    return;
  }
  await runCloudRead<CloudActivityResult>(
    'cloud.activity',
    async () => {
      const { nexusCloudActivity } = await import(
        /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-cloud-activity.js'
      );
      const limit = activityLimitArg(args);
      const before = stringArg(args, 'before');
      const projectId = stringArg(args, 'project');
      const deviceId = stringArg(args, 'device');
      return nexusCloudActivity({
        ...(deviceId !== undefined ? { deviceId } : {}),
        apiUrl: nexusApiUrlArg(args),
        ...(limit !== undefined ? { limit } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
    },
    (r) =>
      `${r.items.length} event(s)${r.projectId ? ` for project ${r.projectId}` : ''}: ${r.items
        .slice(0, 10)
        .map(
          (i) =>
            `${i.at} ${who(i.deviceName, i.deviceId ?? 'account')}${i.thisDevice ? ' (this machine)' : ''} ${terminalSafe(i.action)}${i.target ? ` ${terminalSafe(i.target)}` : ''}`,
        )
        .join('; ')}${r.items.length > 10 ? '; …' : ''}\n${ACTIVITY_HINT}`,
  );
}

/**
 * `cleo cloud activity --journal [--device] [--since] [--project] [--limit]
 * [--before] [--offline] [--scope]`: what each device changed and when, from
 * this store's sync journal (T13369).
 *
 * @param args - Parsed args.
 */
async function runCloudJournalActivity(args: Args): Promise<void> {
  await runCloudRead<CloudJournalActivityResult>(
    'cloud.activity.journal',
    async () => {
      const { nexusJournalActivity } = await import(
        /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-cloud-journal-activity.js'
      );
      const limit = activityLimitArg(args);
      const before = stringArg(args, 'before');
      const deviceId = stringArg(args, 'device');
      const since = stringArg(args, 'since');
      const projectId = stringArg(args, 'project');
      return nexusJournalActivity({
        apiUrl: nexusApiUrlArg(args),
        scope: scopeArg(args, 'cloud.activity.journal'),
        offline: args.offline === true,
        ...(limit !== undefined ? { limit } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
    },
    (r) =>
      [
        `${r.items.length} journal transaction(s) from ${r.devices.length} device(s):`,
        ...r.devices.map(
          (d) =>
            `  ${who(d.deviceName, d.deviceId)}${d.thisDevice ? ' (this machine)' : ''}: ${d.txns} txn(s), last ${d.lastAt}${d.lastSeenAt ? `, seen ${d.lastSeenAt}` : ''}`,
        ),
        ...r.items.slice(0, 10).map(
          (i) =>
            `  ${i.at} ${who(i.deviceName, i.deviceId)} ${terminalSafe(i.actor?.op ?? i.kind)} ${i.status}${i.history ? ' (history)' : ''}: ${Object.entries(
              i.tables,
            )
              .map(([t, n]) => `${terminalSafe(t)} ${n.I}I/${n.U}U/${n.D}D${n.K ? `/${n.K}K` : ''}`)
              .join(', ')}`,
        ),
        ...(r.items.length > 10 ? ['  …'] : []),
        ACTIVITY_HINT,
      ].join('\n'),
  );
}

/** Points each activity view at the others (T13482). */
const ACTIVITY_HINT =
  'see also: `cleo cloud activity` (server events), `--journal` (journal changes), `--devices` (both, per device)';

/**
 * `cleo cloud activity --devices [--offline] [--scope]`: one row per device
 * merging presence, its newest journal change and its newest server event
 * (T13482).
 *
 * @param args - Parsed args.
 */
async function runCloudDeviceOverview(args: Args): Promise<void> {
  await runCloudRead<CloudDeviceOverviewResult>(
    'cloud.activity.devices',
    async () => {
      const { nexusDeviceOverview } = await import(
        /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-cloud-device-overview.js'
      );
      return nexusDeviceOverview({
        apiUrl: nexusApiUrlArg(args),
        scope: scopeArg(args, 'cloud.activity.devices'),
        offline: args.offline === true,
      });
    },
    (r) =>
      [
        `${r.devices.length} device(s), newest activity first:`,
        ...r.devices.map(
          (d) =>
            `  ${who(d.deviceName, d.deviceId)}${d.thisDevice ? ' (this machine)' : ''}: ${d.online === null ? 'presence unknown' : d.online ? 'online' : 'offline'}${d.lastSeenAt ? `, seen ${d.lastSeenAt}` : ''}${d.journal ? `; journal ${d.journal.txns} txn(s), last ${d.journal.lastAt}${d.journal.last ? ` ${terminalSafe(d.journal.last.op)} (${d.journal.last.tables.map(terminalSafe).join(', ')})` : ''}` : ''}${d.server ? `; server ${d.server.at} ${terminalSafe(d.server.action)}` : ''}`,
        ),
        ACTIVITY_HINT,
      ].join('\n'),
  );
}

/**
 * `cleo cloud conflicts [list|resolve <id>|retry [--apply]] [--all] [--stream] [--scope]`:
 * the sync conflicts this store's apply recorded (T12344 PR-6). Local only.
 *
 * @param args - Parsed args.
 */
export async function runCloudConflicts(args: Args): Promise<void> {
  const action = stringArg(args, 'action') ?? 'list';
  const conflicts = () =>
    import(/* webpackIgnore: true */ '@cleocode/core/cloud/nexus-cloud-conflicts.js');
  if (action === 'resolve') {
    const raw = stringArg(args, 'id');
    const id = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(id)) {
      failNexus(
        Object.assign(new Error('resolve needs a conflict id'), {
          code: 'E_VALIDATION',
          fix: 'use `cleo cloud conflicts resolve <id>` (ids from `cleo cloud conflicts`)',
        }),
        'cloud.conflicts.resolve',
      );
    }
    const keepText = stringArg(args, 'keep');
    await runCloudRead<CloudConflictResolveResult>(
      'cloud.conflicts.resolve',
      async () => {
        const mod = await conflicts();
        const keep = keepText === undefined ? undefined : mod.parseConflictKeep(keepText);
        if (keep === null) {
          throw Object.assign(
            new Error(`--keep is not mine, theirs or column=side: '${keepText}'`),
            {
              code: 'E_VALIDATION',
              fix: 'use --keep mine, --keep theirs or --keep status=theirs,title=mine',
            },
          );
        }
        return mod.resolveNexusCloudConflict({
          id,
          scope: scopeArg(args, 'cloud.conflicts.resolve'),
          ...(keep !== undefined ? { keep } : {}),
        });
      },
      (r) =>
        r.resolved
          ? `Conflict ${r.id} resolved${r.written.length ? `: kept the incoming ${r.written.join(', ')} (syncs as a new write)` : ''}.`
          : `No open conflict ${r.id}.`,
    );
    return;
  }
  if (action === 'retry') {
    await runCloudRead<CloudConflictsRetryResult>(
      'cloud.conflicts.retry',
      async () => {
        if (scopeArg(args, 'cloud.conflicts.retry') === 'global') {
          throw Object.assign(new Error('retry works on the project store only'), {
            code: 'E_VALIDATION',
            fix: 'run `cleo cloud conflicts retry` in the project, without --scope global',
          });
        }
        return (await conflicts()).retryNexusCloudConflicts({ apply: args.apply === true });
      },
      (r) =>
        [
          `${r.dryRun ? 'Dry run, nothing changed: would restore' : 'Restored'} ${r.restored} refused insert(s); ${r.present} already here, ${r.refused} still refused.`,
          `  open conflicts: ${r.open.before} -> ${r.open.after}`,
          ...Object.entries(r.rows).map(([t, n]) => `  ${t}: ${n.before} -> ${n.after} row(s)`),
          ...r.items
            .filter((i) => i.outcome === 'refused')
            .map(
              (i) =>
                `  #${i.id} ${i.table}/${terminalSafe(i.uid)}: ${terminalSafe(i.reason ?? '')}`,
            ),
          ...(r.dryRun && r.restored + r.present > 0 ? ['Run it with --apply.'] : []),
        ].join('\n'),
    );
    return;
  }
  if (action !== 'list') {
    failNexus(
      Object.assign(new Error(`unknown action '${action}'`), {
        code: 'E_VALIDATION',
        fix: 'use `cleo cloud conflicts` (list), `cleo cloud conflicts resolve <id>` or `cleo cloud conflicts retry`',
      }),
      'cloud.conflicts',
    );
  }
  const stream = stringArg(args, 'stream');
  await runCloudRead<CloudConflictsResult>(
    'cloud.conflicts',
    async () =>
      (await conflicts()).nexusCloudConflicts({
        apiUrl: nexusApiUrlArg(args),
        scope: scopeArg(args, 'cloud.conflicts'),
        all: args.all === true,
        offline: args.offline === true,
        ...(stream !== undefined ? { stream } : {}),
      }),
    (r) =>
      [
        ...(r.conflicts.length === 0
          ? [`No ${args.all === true ? '' : 'open '}sync conflicts (${r.total} recorded).`]
          : [
              `${r.open} open of ${r.total} sync conflict(s):`,
              ...r.conflicts.flatMap((c) => [
                `  #${c.id} ${c.kind} ${c.table}/${terminalSafe(c.humanId ?? c.uid)}${c.rule ? ` ${c.rule}` : ''}: ${c.resolution}${c.resolvedAt ? ' (resolved)' : ''}, from ${c.deviceId ? who(c.deviceName, c.deviceId) : c.origin} at ${c.opHlc}${c.localHlc ? ` (local ${c.localHlc})` : ''}`,
                ...c.fields.map(
                  (f) =>
                    `      ${f.column}: ${f.withheld ? '(secret, withheld)' : `theirs ${c.opKnown ? conflictValue(f.theirs) : '(op pruned)'}, mine ${conflictValue(f.mine)}`}`,
                ),
              ]),
            ]),
        ...(r.oldReopens.length === 0
          ? []
          : [
              'Waiting changes that sync will refuse (reopened before v2026.12.25; the refused values stay in the conflict records):',
              ...r.oldReopens.map(
                (o) =>
                  `  ${terminalSafe(o.taskId ?? o.uid)} (${o.source}): ${o.reopens} reopen(s), ${o.evidence} evidence change(s)`,
              ),
            ]),
      ].join('\n'),
  );
}
