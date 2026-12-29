/**
 * The guided first run of `cleo login nexus` (T13102, owner decision
 * 2026-10-02: onboarding = A + B + C' + D, so that `cleo login` is the only
 * setup step in practice). It runs after a successful sign-in and never fails
 * it: every problem becomes a state, a warning and the exact next command.
 *
 * - **Inside a CLEO project this device has not linked**: offer "link and
 *   back up now". With consent `yes` (`--yes`) it links the project through
 *   {@link linkProjectToNexus} (the same path as `cleo project link`, so the
 *   project key created at registration comes with it) and then takes the
 *   first encrypted backup through {@link pushNexusVault}. With `prompt` (a
 *   terminal) it asks first. With `never` (a non-interactive run: an agent)
 *   it never asks and reports the exact next command. A project on hold in
 *   Cleo Nexus, or one it gives no answer about, is linked only: no backup is
 *   sent, whatever the consent (T16381).
 * - **Inside an unlinked project the cloud already backs up**, from another
 *   device, and this copy never synced (a fresh clone on a new machine: the
 *   project id is tracked in git): a backup would be refused as behind, so
 *   the offer is to restore that backup here ({@link restoreNexusVault}, then
 *   the same link), under the same consent rules.
 * - **Inside a project linked and attached from this device**: nothing to do.
 * - **Outside a CLEO project**: list the account's projects by name
 *   ({@link listNexusNamedProjects}) with the exact `cleo cloud restore`
 *   command for each one this machine can restore.
 * - **A read-only device, or device credentials off**: skipped.
 *
 * Every printed command carries `--api-url` when the origin is not the
 * default. No function here logs, prompts or prints: the caller supplies
 * `confirm` and `onStep`.
 *
 * @task T13102
 * @epic T12322
 */

import { statSync } from 'node:fs';
import path from 'node:path';
import type {
  CloudPushResult,
  CloudRestoreResult,
  CloudWarning,
  NexusFirstRunResult,
  NexusFirstRunState,
  NexusNamedProject,
  NexusProjectLink,
  NexusProjectLinkResult,
} from '@cleocode/contracts';
import { nexusCloudProjectDetailSchema } from '@cleocode/contracts/nexus-cloud.js';
import { findGitRemoteUrl, sharedGitAddress } from '../nexus/identity.js';
import { NexusAccountError, resolveNexusApiUrl } from './nexus-auth.js';
import { connectNexusCloud, currentNexusCloudProject } from './nexus-cloud.js';
import { isNexusDeviceEnabled } from './nexus-device.js';
import { linkProjectToNexus, type NexusLinkOptions, readNexusProjectLink } from './nexus-link.js';
import {
  listNexusNamedProjects,
  type NexusNamedProjectsOptions,
  type NexusNamedProjectsResult,
  nexusApiUrlFlag,
  shellQuoteWord,
} from './nexus-project-names.js';
import {
  enableSyncPush,
  keptOffWarnings,
  type NexusVaultCommandOptions,
  type NexusVaultRestoreOptions,
  pushNexusVault,
  restoreNexusVault,
  syncHeldWarning,
} from './nexus-vault.js';
import type { NexusVaultOptions } from './nexus-vault-keys.js';
import { NexusVaultState } from './nexus-vault-state.js';

/** The question a terminal is asked before linking and backing up. */
export const NEXUS_FIRST_RUN_QUESTION =
  'This project is not linked to Cleo Nexus. Its name and Git address (like github.com/owner/repo) are sent unencrypted, so your other computers can find it; the backup is encrypted. Link it and back it up now?';

/** The question a terminal is asked before restoring a backup this copy never synced. */
export const NEXUS_FIRST_RUN_RESTORE_QUESTION =
  'Cleo Nexus holds a backup of this project from another device. Its name and Git address (like github.com/owner/repo) are sent unencrypted, so your other computers can find it. Restore it here now?';

/** Warning code: linking the project failed. */
export const W_NEXUS_FIRST_RUN_LINK = 'W_NEXUS_FIRST_RUN_LINK';

/** Warning code: the first backup failed. */
export const W_NEXUS_FIRST_RUN_BACKUP = 'W_NEXUS_FIRST_RUN_BACKUP';

/** Warning code: restoring the cloud's backup failed. */
export const W_NEXUS_FIRST_RUN_RESTORE = 'W_NEXUS_FIRST_RUN_RESTORE';

/** Warning code: the account's projects could not be listed. */
export const W_NEXUS_FIRST_RUN_PROJECTS = 'W_NEXUS_FIRST_RUN_PROJECTS';

/** Warning code: a non-fatal problem the link reported. */
export const W_NEXUS_FIRST_RUN_LINK_NOTE = 'W_NEXUS_FIRST_RUN_LINK_NOTE';

/** Turning sync on after the link failed for a scope (T13549); the login still succeeds. */
export const W_NEXUS_FIRST_RUN_SYNC = 'W_NEXUS_FIRST_RUN_SYNC';

/**
 * Whether the first run may act: `yes` does it, `prompt` asks through
 * `confirm`, `never` only reports the next command. `unattended` (a
 * non-interactive run outside CI, e.g. an agent: T13288) takes the safe
 * default of each question without asking — so it links and backs up an
 * unlinked project, but never restores over this copy (that question
 * defaults to no) and reports the restore command instead.
 */
export type NexusFirstRunConsent = 'yes' | 'prompt' | 'unattended' | 'never';

/** A step the first run is about to take (for progress lines). */
export type NexusFirstRunStep = 'link' | 'backup' | 'restore' | 'projects';

/** What {@link NexusFirstRunOptions.cloudBackup} is asked about. */
export interface NexusCloudBackupQuery extends NexusVaultOptions {
  /** API origin. */
  apiUrl: string;
  /** The project's root on this machine. */
  projectRoot: string;
  /** The server's project id (the tracked local id, or the link's remote id). */
  projectId: string;
}

/** Options of {@link runNexusFirstRun}. */
export interface NexusFirstRunOptions extends NexusVaultOptions {
  /** `yes` (`--yes`), `prompt` (a terminal) or `never` (non-interactive). */
  consent: NexusFirstRunConsent;
  /**
   * Asks a yes/no question (`prompt` only); `defaultYes` is what an empty answer means
   * (yes for link and back up, no for a restore). Without it, `prompt` acts as `never`.
   */
  confirm?: (question: string, defaultYes: boolean) => Promise<boolean>;
  /** The device login enrolled, to tell projects attached here from others. */
  deviceId?: string | null;
  /** The device signed in with the read-only profile: it cannot link or back up. */
  readOnly?: boolean;
  /** Called before each step (progress lines). */
  onStep?: (step: NexusFirstRunStep) => void;
  /** Link (tests); defaults to {@link linkProjectToNexus}. */
  link?: (opts: NexusLinkOptions) => Promise<NexusProjectLinkResult>;
  /** Push (tests); defaults to {@link pushNexusVault}. */
  push?: (opts: NexusVaultCommandOptions) => Promise<CloudPushResult>;
  /** Restore (tests); defaults to {@link restoreNexusVault}. */
  restore?: (opts: NexusVaultRestoreOptions) => Promise<CloudRestoreResult>;
  /** Unsynced-backup check (tests); defaults to {@link hasUnsyncedNexusBackup}. */
  cloudBackup?: (query: NexusCloudBackupQuery) => Promise<boolean>;
  /** Whether a hold forbids the first backup (tests); defaults to {@link syncHeldWarning}. */
  heldWarning?: (query: NexusCloudBackupQuery) => Promise<CloudWarning | null>;
  /** Project list (tests); defaults to {@link listNexusNamedProjects}. */
  listProjects?: (opts: NexusNamedProjectsOptions) => Promise<NexusNamedProjectsResult>;
  /** Sync enable (tests); defaults to {@link enableSyncPush}. */
  enableSync?: (
    opts: NexusVaultCommandOptions & { keepDisabled?: boolean },
  ) => Promise<{ warnings?: readonly CloudWarning[] }>;
  /** The `cloud.autoSync` config opt-out (tests); defaults to the config registry. */
  readAutoSync?: (projectRoot: string) => Promise<boolean | undefined>;
}

/**
 * A first-run result with every field at its empty value.
 *
 * @param state - How it ended.
 * @param fields - Fields to set.
 * @returns The result.
 */
export function nexusFirstRunResult(
  state: NexusFirstRunState,
  fields: Partial<Omit<NexusFirstRunResult, 'state'>> = {},
): NexusFirstRunResult {
  return {
    state,
    reason: null,
    projectRoot: null,
    link: null,
    offer: null,
    backup: null,
    restore: null,
    projects: [],
    nextCommand: null,
    choices: [],
    warnings: [],
    ...fields,
  };
}

/** The commands a first run names (see {@link nexusFirstRunCommands}). */
export interface NexusFirstRunCommands {
  /** Link the current project, then push its first backup. */
  linkAndBackUp: string;
  /** Link the current project, then push it as a labelled fork over a newer cloud head. */
  linkAndForkPush: string;
  /** Push the current project. */
  push: string;
  /** Pull the cloud's newest snapshot into the current project. */
  pull: string;
  /** List the account's projects. */
  projects: string;
  /** Restore a project's backup into a directory. */
  restore: (projectId: string, root: string) => string;
}

/**
 * The commands a first run names, with `--api-url` when the origin is not the default.
 *
 * @param apiUrl - API origin.
 * @returns The link-and-back-up, push, pull, list and restore commands.
 */
export function nexusFirstRunCommands(apiUrl: string): NexusFirstRunCommands {
  const f = nexusApiUrlFlag(apiUrl);
  return {
    linkAndBackUp: `cleo project link${f} && cleo cloud push${f}`,
    linkAndForkPush: `cleo project link${f} && cleo cloud push --force${f}`,
    push: `cleo cloud push${f}`,
    pull: `cleo cloud pull${f}`,
    projects: `cleo cloud projects${f}`,
    restore: (projectId: string, root: string) =>
      `cleo cloud restore ${shellQuoteWord(projectId)} --into ${shellQuoteWord(root)}${f}`,
  };
}

/** A failure as one secret-free line: code, message and remedy. */
function describeFailure(err: unknown): string {
  if (err instanceof NexusAccountError) {
    return `${err.code}: ${err.message}${err.fix ? `; ${err.fix}` : ''}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** The error's code, when it carries one. */
function codeOf(err: unknown): string | null {
  return err instanceof NexusAccountError ? err.code : null;
}

/** The link is attached from this device (or, with no device id known, attached at all). */
function attachedHere(link: NexusProjectLink | null, deviceId: string | null): boolean {
  if (link === null || !link.replicaId) return false;
  return deviceId === null || link.nexusDeviceId === deviceId;
}

/**
 * Ask, when asking is allowed; a failed or closed prompt answers no. An
 * unattended run takes the question's default (yes for link and back up, no
 * for a restore that would replace this copy).
 */
async function consented(
  opts: NexusFirstRunOptions,
  question: string,
  defaultYes: boolean,
): Promise<boolean> {
  if (opts.consent === 'yes') return true;
  if (opts.consent === 'unattended') return defaultYes;
  if (opts.consent !== 'prompt' || !opts.confirm) return false;
  try {
    return await opts.confirm(question, defaultYes);
  } catch {
    return false;
  }
}

/**
 * Whether Cleo Nexus holds a backup of the project that this copy never
 * synced: the project is registered with a head snapshot (E14, a `GET`), and
 * the vault state records no sync of its stream from this project root. A
 * failure throws: "no backup" is only ever the server's answer, so a project
 * that could not be looked up is never registered as new (T16373).
 *
 * @param query - API URL, project root and id, stores and test overrides.
 * @returns `true` when a restore, not a backup, is the right first step.
 * @throws {NexusAccountError} When Cleo Nexus could not be asked.
 */
export async function hasUnsyncedNexusBackup(query: NexusCloudBackupQuery): Promise<boolean> {
  const conn = await connectNexusCloud(query);
  const detail = await conn.find(
    `/v1/projects/${encodeURIComponent(query.projectId)}`,
    nexusCloudProjectDetailSchema,
  );
  const stream = detail?.stream ?? null;
  if (stream === null || stream.headCheckpointId === null) return false;
  const synced = (query.vaultState ?? new NexusVaultState()).stream(
    conn.apiUrl,
    conn.device.userId,
    stream.streamId,
    path.resolve(query.projectRoot),
  );
  return !synced?.lastCheckpointId;
}

/** The link step's options from the vault options. */
function linkOptions(vault: NexusVaultOptions, projectRoot: string): NexusLinkOptions {
  return {
    apiUrl: vault.apiUrl,
    projectRoot,
    ...(vault.store ? { store: vault.store } : {}),
    ...(vault.fetch ? { fetch: vault.fetch } : {}),
    ...(vault.deviceStore ? { deviceStore: vault.deviceStore } : {}),
  };
}

/** Link the project (the `cleo project link` path), then push its first backup. */
async function linkAndBackUp(
  opts: NexusFirstRunOptions,
  vault: NexusVaultOptions & { apiUrl: string },
  projectRoot: string,
): Promise<NexusFirstRunResult> {
  const commands = nexusFirstRunCommands(vault.apiUrl);
  const base = { projectRoot, offer: 'link-and-backup' as const };
  opts.onStep?.('link');
  let linked: NexusProjectLinkResult;
  try {
    linked = await (opts.link ?? linkProjectToNexus)(linkOptions(vault, projectRoot));
  } catch (err) {
    return nexusFirstRunResult('link-failed', {
      ...base,
      nextCommand: commands.linkAndBackUp,
      warnings: [{ code: W_NEXUS_FIRST_RUN_LINK, message: describeFailure(err) }],
    });
  }
  const warnings: CloudWarning[] = linked.warnings.map((message) => ({
    code: W_NEXUS_FIRST_RUN_LINK_NOTE,
    message,
  }));
  if (linked.replica === null) {
    // A push needs this copy attached from this device; the link's warning says why it is not.
    return nexusFirstRunResult('backup-failed', {
      ...base,
      link: linked.link,
      nextCommand: commands.linkAndBackUp,
      warnings: [
        ...warnings,
        {
          code: W_NEXUS_FIRST_RUN_BACKUP,
          message: `not backed up: this copy is not attached from this device${linked.attachError ? ` (${linked.attachError.code}: ${linked.attachError.message})` : ''}`,
        },
      ],
    });
  }
  const held = await (opts.heldWarning ?? syncHeldWarning)({
    ...vault,
    projectRoot,
    projectId: linked.link.remoteProjectId,
  });
  if (held !== null) {
    return nexusFirstRunResult('on-hold', {
      ...base,
      link: linked.link,
      nextCommand: `cleo login nexus${nexusApiUrlFlag(vault.apiUrl)}`,
      warnings: [...warnings, held],
    });
  }
  opts.onStep?.('backup');
  let pushed: CloudPushResult;
  try {
    pushed = await (opts.push ?? pushNexusVault)({ ...vault, projectRoot, scope: 'project' });
  } catch (err) {
    return nexusFirstRunResult('backup-failed', {
      ...base,
      link: linked.link,
      // Behind: another device pushed since this copy last synced; bring that state here first.
      nextCommand: codeOf(err) === 'E_NEXUS_VAULT_BEHIND' ? commands.pull : commands.push,
      warnings: [...warnings, { code: W_NEXUS_FIRST_RUN_BACKUP, message: describeFailure(err) }],
    });
  }
  return nexusFirstRunResult('backed-up', {
    ...base,
    link: linked.link,
    backup: { status: pushed.status, snapshot: pushed.snapshot },
    warnings: [...warnings, ...pushed.warnings],
  });
}

/** Restore the cloud's backup into this copy, then link it (the `cleo cloud restore` path). */
async function restoreHere(
  opts: NexusFirstRunOptions,
  vault: NexusVaultOptions & { apiUrl: string },
  projectRoot: string,
  projectId: string,
): Promise<NexusFirstRunResult> {
  const base = { projectRoot, offer: 'restore' as const };
  opts.onStep?.('restore');
  let restored: CloudRestoreResult;
  try {
    restored = await (opts.restore ?? restoreNexusVault)({
      ...vault,
      scope: 'project',
      mode: 'restore',
      projectId,
      into: projectRoot,
      relink: async (root: string) => {
        try {
          return (await (opts.link ?? linkProjectToNexus)(linkOptions(vault, root))).warnings;
        } catch (err) {
          return [
            `restored, but linking this copy failed (${describeFailure(err)}); run \`cleo project link\``,
          ];
        }
      },
    });
  } catch (err) {
    const commands = nexusFirstRunCommands(vault.apiUrl);
    const restoreCmd = commands.restore(projectId, projectRoot);
    const warnings = [{ code: W_NEXUS_FIRST_RUN_RESTORE, message: describeFailure(err) }];
    if (codeOf(err) === 'E_NEXUS_VAULT_LOCAL_CHANGES') {
      // This copy has rows it never synced: rerunning the restore refuses the same way, so
      // the user chooses which side wins (review LOW-2).
      return nexusFirstRunResult('restore-failed', {
        ...base,
        choices: [
          {
            command: `${restoreCmd} --force`,
            effect: "take the cloud's backup; this copy's rows are replaced after a safety backup",
          },
          {
            command: commands.linkAndForkPush,
            effect:
              "keep this copy; it is pushed as a labelled fork over the cloud's newest backup",
          },
        ],
        warnings,
      });
    }
    return nexusFirstRunResult('restore-failed', { ...base, nextCommand: restoreCmd, warnings });
  }
  return nexusFirstRunResult('restored', {
    ...base,
    link: readNexusProjectLink(projectRoot, vault.apiUrl),
    restore: {
      status: restored.status,
      snapshot: restored.snapshot,
      tables: restored.tables,
      safetyBackup: restored.safetyBackup,
    },
    warnings: restored.warnings,
  });
}

/** Outside a project: the account's projects by name, with their restore commands. */
async function listProjectsStep(
  opts: NexusFirstRunOptions,
  vault: NexusVaultOptions & { apiUrl: string },
): Promise<NexusFirstRunResult> {
  opts.onStep?.('projects');
  try {
    const listed = await (opts.listProjects ?? listNexusNamedProjects)({
      ...vault,
      deviceId: opts.deviceId ?? null,
    });
    const restorable = listed.projects.filter((p) => p.restoreCommand !== null);
    return nexusFirstRunResult('projects', {
      projects: listed.projects,
      nextCommand: restorable.length === 1 ? (restorable[0]?.restoreCommand ?? null) : null,
      warnings: listed.warnings,
    });
  } catch (err) {
    return nexusFirstRunResult('projects', {
      nextCommand: nexusFirstRunCommands(vault.apiUrl).projects,
      warnings: [{ code: W_NEXUS_FIRST_RUN_PROJECTS, message: describeFailure(err) }],
    });
  }
}

/** Cleo Nexus could not say whether it holds the project: nothing is linked, sent or registered. */
function lookupFailed(
  apiUrl: string,
  projectRoot: string,
  link: NexusProjectLink | null,
  err: unknown,
): NexusFirstRunResult {
  return nexusFirstRunResult('link-failed', {
    projectRoot,
    link,
    nextCommand: `cleo login nexus${nexusApiUrlFlag(apiUrl)}`,
    warnings: [
      {
        code: W_NEXUS_FIRST_RUN_LINK,
        message: `nothing was linked or sent: Cleo Nexus could not say whether it already holds this project (${describeFailure(err)})`,
      },
    ],
  });
}

/** Inside an unlinked project: restore the cloud's backup, or link and back up; asking first. */
async function offerInProject(
  opts: NexusFirstRunOptions,
  vault: NexusVaultOptions & { apiUrl: string },
  project: { root: string; projectId: string; link: NexusProjectLink | null },
): Promise<NexusFirstRunResult> {
  const projectId = project.link?.remoteProjectId ?? project.projectId;
  let restore: boolean;
  try {
    restore = await (opts.cloudBackup ?? hasUnsyncedNexusBackup)({
      ...vault,
      projectRoot: project.root,
      projectId,
    });
  } catch (err) {
    return lookupFailed(vault.apiUrl, project.root, project.link, err);
  }
  const question = restore ? NEXUS_FIRST_RUN_RESTORE_QUESTION : NEXUS_FIRST_RUN_QUESTION;
  // A restore replaces what this copy holds, so an empty answer means no (review LOW-3).
  if (await consented(opts, question, !restore)) {
    return restore
      ? restoreHere(opts, vault, project.root, projectId)
      : linkAndBackUp(opts, vault, project.root);
  }
  const commands = nexusFirstRunCommands(vault.apiUrl);
  return nexusFirstRunResult(opts.consent === 'prompt' && opts.confirm ? 'declined' : 'offered', {
    projectRoot: project.root,
    link: project.link,
    offer: restore ? 'restore' : 'link-and-backup',
    nextCommand: restore ? commands.restore(projectId, project.root) : commands.linkAndBackUp,
  });
}

/** The vault options of a run, without what only the first run reads. */
function vaultOf(opts: NexusFirstRunOptions): NexusVaultOptions & { apiUrl: string } {
  const {
    consent,
    confirm,
    deviceId,
    readOnly,
    onStep,
    link,
    push,
    restore,
    cloudBackup,
    heldWarning,
    listProjects,
    enableSync,
    readAutoSync,
    ...rest
  } = opts;
  return { ...rest, apiUrl: resolveNexusApiUrl(opts.apiUrl) };
}

/**
 * Shows the projects that carry this repository's Git address and resolves to the one to use, or
 * `null` for none of them. `incomplete`: the account's list was cut short, so one may be missing.
 */
export type NexusProjectChooser = (
  matches: readonly NexusNamedProject[],
  incomplete: boolean,
) => Promise<NexusNamedProject | null>;

/**
 * The first setup of a directory (T16373): pull the project Cleo Nexus already holds for it. It is
 * found by the project id this copy declares, else by the repository's Git address, where `choose`
 * decides: a match is never taken by itself. The restore is never forced, so a store with other
 * content is refused and left as it is.
 *
 * @param opts - The first run's options, the directory, and the chooser.
 * @returns How the pull ended, or `null` when there is no project to pull (it is a new one).
 */
export async function pullExistingNexusProject(
  opts: NexusFirstRunOptions & { projectRoot: string },
  choose: NexusProjectChooser,
): Promise<NexusFirstRunResult | null> {
  const vault = vaultOf(opts);
  const { projectRoot } = opts;
  const project = currentNexusCloudProject(vault.apiUrl, projectRoot);
  const link = project?.link ?? null;
  if (attachedHere(link, opts.deviceId ?? null)) return null;
  let found: string | null = null;
  try {
    const declared = link?.remoteProjectId ?? project?.projectId ?? null;
    if (
      declared !== null &&
      (await (opts.cloudBackup ?? hasUnsyncedNexusBackup)({
        ...vault,
        projectRoot,
        projectId: declared,
      }))
    ) {
      found = declared;
    } else if (link === null) {
      // Only a repository's own root: a folder inside one, or a linked worktree, is not the project.
      if (!statSync(path.join(projectRoot, '.git'), { throwIfNoEntry: false })?.isDirectory()) {
        return null;
      }
      const address = sharedGitAddress(await findGitRemoteUrl(projectRoot));
      if (address === null) return null;
      const listed = await (opts.listProjects ?? listNexusNamedProjects)({
        ...vault,
        deviceId: opts.deviceId ?? null,
      });
      const matches = listed.projects.filter(
        (p) =>
          p.gitAddress?.toLowerCase() === address &&
          p.restoreCommand !== null &&
          p.projectId !== declared,
      );
      if (matches.length > 0 || listed.incomplete) {
        found = (await choose(matches, listed.incomplete))?.projectId ?? null;
      }
    }
  } catch (err) {
    return lookupFailed(vault.apiUrl, projectRoot, link, err);
  }
  if (found === null) return null;
  return withSyncOn(opts, vault, await restoreHere(opts, vault, projectRoot, found));
}

/**
 * The guided first run after `cleo login nexus` signed in. Never throws for a
 * flow failure: the result's state, warnings and next command describe it.
 *
 * @param opts - Consent, prompt, device id, profile, API URL, stores and test overrides.
 * @returns How it ended.
 * @throws {NexusAccountError} `E_NEXUS_INVALID_API_URL` only (login has already checked it).
 */
export async function runNexusFirstRun(opts: NexusFirstRunOptions): Promise<NexusFirstRunResult> {
  if (opts.readOnly === true) {
    return nexusFirstRunResult('skipped', {
      reason: 'this device signed in with the read-only profile, which cannot link or back up',
    });
  }
  if (!isNexusDeviceEnabled()) {
    return nexusFirstRunResult('skipped', {
      reason: 'device credentials are off (CLEO_NEXUS_DEVICE=0); linking and backups need them',
    });
  }
  const vault = vaultOf(opts);
  const { apiUrl } = vault;
  const deviceId = opts.deviceId;
  const project = currentNexusCloudProject(apiUrl, opts.projectRoot);
  if (project === null) return listProjectsStep(opts, vault);
  const result = attachedHere(project.link, deviceId ?? null)
    ? nexusFirstRunResult('already-linked', { projectRoot: project.root, link: project.link })
    : await offerInProject(opts, vault, project);
  return withSyncOn(opts, vault, result);
}

/**
 * After a link that holds (backed up, on hold, restored or already linked), turn sync
 * on for the project and the account's home stream, so login leaves the
 * project syncing with no enable step (T13549). Skipped when consent is
 * `never` (CI and redirected stderr only print), and by the opt-outs
 * `CLEO_DISABLE_AUTO_SYNC=1` or `cloud.autoSync: false`. A failure warns;
 * the login result stands.
 */
async function withSyncOn(
  opts: NexusFirstRunOptions,
  vault: NexusVaultOptions & { apiUrl: string },
  result: NexusFirstRunResult,
): Promise<NexusFirstRunResult> {
  const linked =
    result.state === 'backed-up' ||
    result.state === 'on-hold' ||
    result.state === 'restored' ||
    result.state === 'already-linked';
  if (!linked || result.projectRoot === null || opts.consent === 'never') return result;
  if (process.env['CLEO_DISABLE_AUTO_SYNC'] === '1') return result;
  const projectRoot = result.projectRoot;
  const readAutoSync =
    opts.readAutoSync ??
    (async (root: string) => {
      const { getConfigValue } = await import('../config/registry.js');
      return getConfigValue<boolean>('cloud.autoSync', { projectRoot: root });
    });
  try {
    if ((await readAutoSync(projectRoot)) === false) return result;
  } catch {
    // An unreadable config is not an opt-out.
  }
  const enable = opts.enableSync ?? enableSyncPush;
  const warnings = [...result.warnings];
  let syncOn = false;
  for (const scope of ['project', 'global'] as const) {
    try {
      // A store the operator disabled, or a project on hold, stays off and the login envelope says
      // so, once: a restore just before may have said it already.
      const kept = keptOffWarnings(
        await enable({ ...vault, projectRoot, scope, keepDisabled: true }),
      );
      warnings.push(...kept.filter((k) => !result.warnings.some((w) => w.message === k.message)));
      if (scope === 'project') syncOn = kept.length === 0;
    } catch (err) {
      warnings.push({
        code: W_NEXUS_FIRST_RUN_SYNC,
        message: `sync is not on for the ${scope} store: ${describeFailure(err)}; run \`cleo sync enable push --scope ${scope}\``,
      });
    }
  }
  return { ...result, warnings, syncOn };
}
