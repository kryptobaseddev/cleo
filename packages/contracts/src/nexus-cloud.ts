/**
 * Cleo Nexus remote reads: what `cleo cloud status|whoami|devices|projects`
 * parse from the API and emit in their LAFS envelopes (cleo-nexus device
 * contract v2.15, §4.1, §4.2 E2/E3/E5/E13/E14/E15, §4.4), plus the error
 * mapping table of §4.0.4.
 *
 * The response schemas are the client's tolerant reading of §4.1: every field
 * the CLI reports is named, unknown fields are stripped (never `.strict()`,
 * §4 preamble), and fields the deployed server does not send on every route
 * yet (E2's `device` is a subset of `DeviceView`, E13 has no
 * `lastPresenceAt`) are optional. They are not part of `./cloud`, which
 * mirrors the server's `@cleo-nexus/shared` package one-to-one.
 *
 * Nothing here carries a token, a key or a filesystem path the server sent;
 * the local paths in {@link CloudStatusLocal} are locations only.
 *
 * This file is types + zod schemas + const data only (arch gate 10).
 *
 * @task T12871
 * @epic T12323
 */

import { z } from 'zod';
import type { NexusAccountErrorCode } from './nexus-account.js';

// ---------- shared pieces (§4.1) ----------

/** Device states (§4.1 `DeviceState`). */
export const NEXUS_DEVICE_STATES = ['active', 'signed-out', 'revoked'] as const;

/** Device-credential profiles (§2.3, §4.1 `DeviceProfile`). */
export const NEXUS_CLOUD_PROFILES = ['device', 'read-only'] as const;

/** The `state` filter of `GET /v1/devices` (E5, `ListDevicesQuery.state`). */
export const NEXUS_DEVICE_LIST_STATES = ['active', 'signed-out', 'revoked', 'all'] as const;

/** One of {@link NEXUS_DEVICE_LIST_STATES}. */
export type NexusDeviceListState = (typeof NEXUS_DEVICE_LIST_STATES)[number];

/** Largest page the list endpoints accept (§4.0.3). */
export const NEXUS_PAGE_LIMIT_MAX = 200;

/** Default number of pages a `cleo cloud` list follows before it stops and says so. */
export const NEXUS_CLOUD_MAX_PAGES = 25;

/** Seconds within which a replica's presence counts as fresh (§4.1 `PRESENCE_FRESH_SECONDS`). */
export const NEXUS_PRESENCE_FRESH_SECONDS = 86_400;

/**
 * The device state a newer server value parses as. Not `active`, so every
 * active-only check fails closed instead of the whole command failing.
 */
export const NEXUS_DEVICE_STATE_UNKNOWN = 'unknown';

const isoTime = z.iso.datetime({ offset: true });
/** A profile the CLI does not know reads as none, never as a parse failure. */
const profile = z.enum(NEXUS_CLOUD_PROFILES).nullable().catch(null);
/** A device state; a value added by a newer server reads as `unknown` (not active). */
const deviceState = z
  .enum([...NEXUS_DEVICE_STATES, NEXUS_DEVICE_STATE_UNKNOWN])
  .catch(NEXUS_DEVICE_STATE_UNKNOWN);

/** `CredentialInfo` (§4.1): the credential that made the request. */
export const nexusCloudCredentialSchema = z.object({
  kind: z.enum(['device', 'session']),
  credentialId: z.string().nullable().optional(),
  profile: profile.optional(),
  scopes: z.array(z.string()).default([]),
  createdAt: isoTime.nullable().optional(),
  lastUsedAt: isoTime.nullable().optional(),
  /** When the credential expires if it is not used again; null for sessions. */
  idleExpiresAt: isoTime.nullable().optional(),
});

/** Account/device preference only; not a signed AgentMBX policy. */
export const nexusAutonomyModeSchema = z.enum(['strict', 'balanced', 'yolo']);
export type NexusAutonomyMode = z.infer<typeof nexusAutonomyModeSchema>;
export const nexusAccountAutonomySchema = z.object({
  autonomy: nexusAutonomyModeSchema.nullable(),
});
export interface CloudAutonomyPreference {
  desired: NexusAutonomyMode | null;
  source: 'device' | 'account' | 'preserve-local';
  status: 'selected' | 'unset' | 'unavailable';
  /** This read cannot establish an active owner-signed policy. */
  effective: 'not-verified';
}

/** `DeviceView` (§4.1), as far as the CLI reports it. E2 sends a subset. */
export const nexusCloudDeviceSchema = z.object({
  deviceId: z.string(),
  name: z.string(),
  platform: z.string().optional(),
  arch: z.string().nullable().optional(),
  cliVersion: z.string().nullable().optional(),
  createdAt: isoTime.optional(),
  lastSeenAt: isoTime.nullable().optional(),
  state: deviceState,
  signedOutAt: isoTime.nullable().optional(),
  /** Base64 device certificate; null until the device holds a key grant. */
  certificate: z.string().nullable().optional(),
  /** The current credential's profile, or null with none (signed out or revoked). */
  profile: profile.optional(),
  /** True for the device whose credential made this request. */
  current: z.boolean().default(false),
  /** Missing/unknown policy is distinct from an explicit inheritance choice (null). */
  policy: nexusAccountAutonomySchema.optional().catch(undefined),
  projects: z.number().int().nonnegative().optional(),
  replicas: z.number().int().nonnegative().optional(),
  lastSyncAt: isoTime.nullable().optional(),
  lastPresenceAt: isoTime.nullable().optional(),
});

/** `OrganizationSummary` (§4.1). */
export const nexusCloudOrganizationSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string().nullable().optional(),
  role: z.string().optional(),
  personal: z.boolean().optional(),
});

/** `AccountUser` (§4.1). */
export const nexusCloudUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable().optional(),
});

/** `Whoami` (E2 `GET /v1/whoami`). */
export const nexusCloudWhoamiSchema = z.object({
  serverTime: isoTime.optional(),
  user: nexusCloudUserSchema,
  organizations: z.array(nexusCloudOrganizationSchema).default([]),
  credential: nexusCloudCredentialSchema,
  /** The calling device; null for a session caller. */
  device: nexusCloudDeviceSchema.nullable(),
});

/** `ListDevicesViewResult` (E5 `GET /v1/devices`), one page. */
export const nexusCloudDevicePageSchema = z.object({
  devices: z.array(nexusCloudDeviceSchema),
  nextCursor: z.string().max(512).nullable().default(null),
  truncated: z.boolean().default(false),
});

/** Path-free replica presence (`ReplicaPresence`), with the R4 `sync` flag; other fields kept as sent. */
export const nexusCloudPresenceSchema = z.looseObject({
  observedAt: isoTime.optional(),
  sync: z.object({ enabled: z.boolean() }).optional(),
});

/** `ReplicaRow` (§4.1). */
export const nexusCloudReplicaSchema = z.object({
  projectId: z.string(),
  replicaId: z.string(),
  deviceId: z.string(),
  deviceName: z.string(),
  deviceState: deviceState.optional(),
  attachedAt: isoTime.optional(),
  lastSyncAt: isoTime.nullable(),
  presence: nexusCloudPresenceSchema.nullable(),
  presenceAt: isoTime.nullable(),
  /** When the replica was retired (cleo-nexus T123), else null. Absent from servers older than retirement. */
  retiredAt: isoTime.nullable().optional(),
  /** The retired replica's named successor, else null (not retired, or retired with none). */
  successor: z.string().nullable().optional(),
});

/** `DeviceCounts` (§4.1): distinct devices holding a replica. */
export const nexusCloudDeviceCountsSchema = z.object({
  active: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

/** The project fields every project view carries (`Project`, §4.1). */
const projectFields = {
  projectId: z.string(),
  label: z.string().nullable(),
  organizationId: z.string(),
  organizationName: z.string().optional(),
  remoteUrl: z.string().nullable().optional(),
  createdAt: isoTime.optional(),
};

/** `ProjectListItem` (§4.1, E13). */
export const nexusCloudProjectListItemSchema = z.object({
  ...projectFields,
  role: z.string(),
  /**
   * The project name sealed with the project data key (`Project.encryptedName`), base64;
   * only a holder of the account key can open it (T13102).
   */
  encryptedName: z.string().nullable().optional(),
  streamId: z.string().optional(),
  headSeq: z.number().int().nonnegative().nullable().optional(),
  /** The stream's head snapshot; null when nothing was ever pushed (T13102: restorable or not). */
  headCheckpointId: z.string().nullable().optional(),
  openConflicts: z.number().int().nonnegative().optional(),
  replicas: z.array(nexusCloudReplicaSchema).default([]),
  devices: nexusCloudDeviceCountsSchema.optional(),
  replicaCount: z.number().int().nonnegative().optional(),
  lastSyncAt: isoTime.nullable().optional(),
  lastPresenceAt: isoTime.nullable().optional(),
  /** This project's replica list was cut at 50 (T12858). */
  replicasTruncated: z.boolean().default(false),
});

/** `ListProjectsResult` (E13 `GET /v1/projects`), one page. */
export const nexusCloudProjectPageSchema = z.object({
  projects: z.array(nexusCloudProjectListItemSchema),
  nextCursor: z.string().max(512).nullable().default(null),
  /** Anything in the page was cut (the project list or a replica list). */
  truncated: z.boolean().default(false),
  /** The project list itself was cut at 1000 (T12858). */
  projectsTruncated: z.boolean().default(false),
});

/** `ProjectDetail` (E14 `GET /v1/projects/:projectId`). */
export const nexusCloudProjectDetailSchema = z.object({
  project: z.object({ ...projectFields, deletedAt: isoTime.nullable().optional() }),
  role: z.string(),
  canTrash: z.boolean().optional(),
  openConflicts: z.number().int().nonnegative(),
  /** At most 50, oldest attachment first. */
  replicas: z.array(nexusCloudReplicaSchema),
  devices: nexusCloudDeviceCountsSchema,
  replicaCount: z.number().int().nonnegative().optional(),
  lastSyncAt: isoTime.nullable().optional(),
  /** `replicas` was cut at 50. */
  truncated: z.boolean().default(false),
  stream: z
    .object({
      streamId: z.string(),
      headSeq: z.number().int().nonnegative(),
      headCheckpointId: z.string().nullable(),
    })
    .nullable(),
});

/** `ListReplicasResult` (E15 `GET /v1/projects/:projectId/replicas`), one page. */
export const nexusCloudReplicaPageSchema = z.object({
  replicas: z.array(nexusCloudReplicaSchema),
  devices: nexusCloudDeviceCountsSchema.optional(),
  nextCursor: z.string().max(512).nullable().default(null),
  truncated: z.boolean().default(false),
});

// ---------- status (E3, §4.4) ----------

/** E3 check ids, in their contract order (§4.1 `StatusCheckId`). */
export const NEXUS_STATUS_CHECK_IDS = [
  'credential.valid',
  'device.registered',
  'device.active',
  'device.certified',
  'project.registered',
  'project.writable',
  // Added by the CLI from GET /v1/projects/:id/relay-link (T16090).
  'project.relay-link',
  'replica.attached',
  'presence.fresh',
  'replica.synced',
  'conflicts.none',
] as const;

/** One of {@link NEXUS_STATUS_CHECK_IDS}. */
export type NexusStatusCheckId = (typeof NEXUS_STATUS_CHECK_IDS)[number];

/** The server's verdicts (§4.1 `StatusVerdict`). */
export const NEXUS_STATUS_VERDICTS = ['ok', 'attention', 'not-linked', 'not-registered'] as const;

/** `cleo cloud status` verdicts: the server's plus the local `not-signed-in` (§4.4). */
export const CLOUD_STATUS_VERDICTS = [...NEXUS_STATUS_VERDICTS, 'not-signed-in'] as const;

/** One of {@link CLOUD_STATUS_VERDICTS}. */
export type CloudStatusVerdict = (typeof CLOUD_STATUS_VERDICTS)[number];

const knownCheckId = z.enum(NEXUS_STATUS_CHECK_IDS);

/** `StatusCheck` (§4.1). Only required checks drive the verdict. */
export const nexusCloudStatusCheckSchema = z.object({
  id: z.enum(NEXUS_STATUS_CHECK_IDS),
  ok: z.boolean(),
  required: z.boolean(),
  detail: z.string(),
});

/**
 * The E3 `features` entry of a server whose `POST /v1/projects` stores `initialKey`, a new project's
 * first data key (onboarding B, cleo-nexus T095). `cleo project link` sends a key only to such a server.
 */
export const NEXUS_FEATURE_PROJECT_INITIAL_KEY = 'project.initial-key';

/**
 * The E3 `features` entry of a server whose checkpoint/v3 rule skips the tables a manifest lists as
 * `snapshotAuthoritative` (cleo-nexus #45, cleocode T13777). A journal checkpoint sends the list only to
 * such a server.
 */
export const NEXUS_FEATURE_MANIFEST_SNAPSHOT_AUTHORITATIVE = 'manifest.snapshot-authoritative';

/** A project's sync hold as Cleo Nexus reports it (T471): `held: false` once it was released. */
export const nexusSyncHoldSchema = z.object({
  held: z.boolean(),
  reason: z.string().nullable().default(null),
  since: isoTime.nullable().default(null),
  releasedAt: isoTime.nullable().default(null),
});

/** `NexusStatus` (E3 `GET /v1/status`). */
export const nexusCloudStatusSchema = z.object({
  serverTime: isoTime.optional(),
  apiVersion: z.string().optional(),
  /**
   * Optional server features (e.g. {@link NEXUS_FEATURE_PROJECT_INITIAL_KEY}). Absent from servers older
   * than the list, which therefore support none of them.
   */
  features: z.array(z.string()).optional(),
  user: nexusCloudUserSchema,
  credential: nexusCloudCredentialSchema,
  device: nexusCloudDeviceSchema.nullable(),
  project: z
    .object({
      projectId: z.string(),
      registered: z.boolean(),
      organizationId: z.string().nullable(),
      organizationName: z.string().nullable(),
      role: z.string().nullable(),
      /** `null`: never held. Absent: the server does not know holds (T16381). */
      syncHold: z
        .union([nexusSyncHoldSchema, z.literal('unreadable')])
        .nullable()
        .optional()
        .catch('unreadable'),
      /** Whether the server refuses the writes of others during a hold; absent: unknown (T16391). */
      syncHoldEnforced: z.boolean().optional().catch(undefined),
    })
    .nullable(),
  replica: z
    .object({
      replicaId: z.string(),
      attached: z.boolean(),
      attachedElsewhere: z.boolean(),
      attachedAt: isoTime.nullable(),
      lastSyncAt: isoTime.nullable(),
      presenceAt: isoTime.nullable(),
      lastReplicaSeq: z.number().int().nonnegative().nullable().optional(),
      /** When the replica was retired, or null; absent from older servers (T16797). */
      retiredAt: isoTime.nullable().optional(),
    })
    .nullable(),
  stream: z
    .object({
      streamId: z.string(),
      headSeq: z.number().int().nonnegative(),
      headCheckpointId: z.string().nullable(),
      openConflicts: z.number().int().nonnegative(),
      devices: nexusCloudDeviceCountsSchema,
    })
    .nullable(),
  /** Check ids added by a newer server are dropped, never a parse failure. */
  checks: z.array(nexusCloudStatusCheckSchema.extend({ id: z.string() })).transform((list) =>
    list.flatMap((c) => {
      const id = knownCheckId.safeParse(c.id);
      return id.success ? [{ ...c, id: id.data }] : [];
    }),
  ),
  /** A verdict added by a newer server reads as `attention`: never `ok` by accident. */
  verdict: z.enum(NEXUS_STATUS_VERDICTS).catch('attention'),
});

/** Parsed `CredentialInfo`. */
export type NexusCloudCredential = z.infer<typeof nexusCloudCredentialSchema>;
/** Parsed `DeviceView`. */
export type NexusCloudDevice = z.infer<typeof nexusCloudDeviceSchema>;
/** Parsed `Whoami`. */
export type NexusCloudWhoami = z.infer<typeof nexusCloudWhoamiSchema>;
/** Parsed `ReplicaRow`. */
export type NexusCloudReplica = z.infer<typeof nexusCloudReplicaSchema>;
/** Parsed `DeviceCounts`. */
export type NexusCloudDeviceCounts = z.infer<typeof nexusCloudDeviceCountsSchema>;
/** Parsed `ProjectListItem`. */
export type NexusCloudProjectListItem = z.infer<typeof nexusCloudProjectListItemSchema>;
/** Parsed `ProjectDetail`. */
export type NexusCloudProjectDetail = z.infer<typeof nexusCloudProjectDetailSchema>;
/** Parsed `StatusCheck`. */
export type NexusCloudStatusCheck = z.infer<typeof nexusCloudStatusCheckSchema>;
/** Parsed project sync hold. */
export type NexusSyncHold = z.infer<typeof nexusSyncHoldSchema>;
/** Parsed `NexusStatus`. */
export type NexusCloudStatus = z.infer<typeof nexusCloudStatusSchema>;

// ---------- the cloud.* envelope payloads ----------

/** A non-fatal problem a `cleo cloud` read reports next to its data. */
export interface CloudWarning {
  /** Stable code, e.g. `W_NEXUS_STATUS_COMPOSED`. */
  code: string;
  /** Human message (never a secret). */
  message: string;
}

/** How a list read paged through the server's cursors (§4.0.3). */
export interface CloudPaging {
  /** Pages fetched. */
  pages: number;
  /** A server hard ceiling cut a response (`truncated` on any page). */
  truncated: boolean;
  /** The client stopped at its page budget while the server still had a `nextCursor`. */
  pageLimitReached: boolean;
}

/** `cleo cloud whoami` (operation `cloud.whoami`). */
export interface CloudWhoamiResult extends NexusCloudWhoami {
  /** Desired mode only; local signed policy is never inferred from this preference. */
  autonomyPreference?: CloudAutonomyPreference;
  /** API origin asked. */
  apiUrl: string;
  /** Non-fatal problems (logout retries, upgrades). */
  warnings: CloudWarning[];
}

/** One agent in the AgentMBX fleet view (AgentMBX sync contract 4, T791). */
export interface CloudFleetAgent {
  /** Mailbox name. */
  name: string;
  /** `<name>@<host>`. */
  address: string;
  /** Registered role, when known. */
  role: string | null;
  /** Provider CLI, e.g. `claude`, when known. */
  cli: string | null;
  /** Identity state as the cloud last saw it. */
  state: string;
  /** CLEO project keys the agent works in. */
  projectKeys: string[];
}

/** One enrolled AgentMBX host in the fleet view. */
export interface CloudFleetHost {
  /** AgentMBX host id (`hst_…`). */
  hostId: string;
  /** Host name. */
  host: string;
  /** `online`, `stale` or `offline`, from the host's last sync. */
  state: 'online' | 'stale' | 'offline';
  /** `green` synced and current, `amber` behind, `red` offline or relay stale. */
  health: 'green' | 'amber' | 'red';
  /** Last sync the cloud recorded, ISO 8601. */
  lastSyncAt: string | null;
  /** Last relay pull, ISO 8601. */
  relayLastPullAt: string | null;
  /** Agents on the host. */
  agents: CloudFleetAgent[];
}

/**
 * `cleo cloud fleet` (operation `cloud.fleet`, T14917): every device and agent
 * of this owner, as the AgentMBX cloud sent it to this host in its last
 * contract-4 sync. A view, never authority.
 */
export interface CloudFleetResult {
  /** Where the view comes from (`owner cloud fleet view`). */
  source: string;
  /** When the cloud built the view; `null` when this host has none yet. */
  asOf: string | null;
  /** Age of the view in seconds; `null` when there is none. */
  ageSeconds: number | null;
  /** The hosts, in the order the cloud sent them; empty when there is no view. */
  hosts: CloudFleetHost[];
  /** Why there is no view, when `asOf` is `null`. */
  note: string | null;
  /** Non-fatal problems, e.g. host rows left out as malformed. */
  warnings: CloudWarning[];
}

/** `cleo cloud devices` (operation `cloud.devices.list`). */
export interface CloudDevicesResult {
  /** API origin asked. */
  apiUrl: string;
  /** The `state` filter sent, or `null` for the server default (`active` for device callers). */
  state: NexusDeviceListState | null;
  /** Every device across the pages followed, newest first. */
  devices: NexusCloudDevice[];
  /** `devices.length`. */
  count: number;
  /** Paging facts. */
  paging: CloudPaging;
  /** Non-fatal problems. */
  warnings: CloudWarning[];
}

/** `cleo cloud projects` (operation `cloud.projects.list`). */
export interface CloudProjectsResult {
  /** API origin asked. */
  apiUrl: string;
  /** The organization filter sent, or `null`. */
  organizationId: string | null;
  /** Every project across the pages followed, newest first. */
  projects: NexusCloudProjectListItem[];
  /** `projects.length`. */
  count: number;
  /** Paging facts; `truncated` covers project and replica cuts. */
  paging: CloudPaging & {
    /** The project list itself was cut at the server's ceiling. */
    projectsTruncated: boolean;
  };
  /** Non-fatal problems. */
  warnings: CloudWarning[];
}

/**
 * A replica this device retired: the store file it named was replaced (a
 * vault restore or pull) or rolled back, so a new replica took its place
 * (journal spec §1.5). The server lists it as history until S4's signed
 * `retire` transaction announces it (T13109).
 */
export interface CloudRetiredReplica {
  /** The retired replica id. */
  replicaId: string;
  /** The replica that replaced it. */
  successor: string;
  /** When it was retired on this device. */
  retiredAt: string;
  /** The rebind reason(s), e.g. `vault-restore`; `null` when not recorded. */
  reason: string | null;
}

/** `cleo cloud projects show [<id>]` (operation `cloud.projects.show`). */
export interface CloudProjectShowResult extends NexusCloudProjectDetail {
  /** API origin asked. */
  apiUrl: string;
  /** The project id asked for. */
  projectId: string;
  /** `true` when the id came from the current project rather than the command line. */
  currentProject: boolean;
  /**
   * Paging of the replica list: when E14 cut `replicas` at 50, the rest were
   * fetched from E15 and `replicas` holds them all (up to the page budget).
   */
  replicaPaging: CloudPaging;
  /** Listed replicas this device retired (from its local registry), newest first. */
  retiredHere: CloudRetiredReplica[];
  /** Non-fatal problems. */
  warnings: CloudWarning[];
}

/** Machine-readable evidence missing for two-way replication in one store. */
export type CloudReplicationReason =
  | 'store-unavailable'
  | 'journal-missing'
  | `${'capture' | 'seal' | 'push' | 'pull'}-disabled`
  | 'genesis-missing'
  | 'genesis-pending'
  | 'genesis-unverified'
  | 'reconcile-pending'
  | `${'capture' | 'seal' | 'push' | 'pull'}-suppressed`
  | 'stream-mismatch'
  | 'replica-mismatch'
  | 'attachment-unknown'
  | 'attachment-ambiguous'
  | 'not-attached'
  | 'not-linked'
  | 'read-only'
  | 'device-unverified'
  | 'home-mismatch';

/** Evidence for attempting a restore. A successful restore still needs a separate check. */
export interface CloudRecoveryStatus {
  readonly state:
    | 'unknown'
    | 'blocked'
    | 'no-confirmed-sync'
    | 'missing-checkpoint'
    /** The last apply of received changes failed (T16195). */
    | 'apply-failed'
    /** Received changes wait in the inbox (T16195). */
    | 'incoming-waiting'
    | 'local-changes'
    | 'conflicts'
    | 'head-mismatch'
    | 'ready-to-verify';
  readonly headSeq: number | null;
  readonly lastSyncAt: string | null;
}

/** `CloudStatusSummary` (§4.4): the facts an agent checks. */
export interface CloudStatusSummary {
  /** A device credential is stored for the origin. */
  signedIn: boolean;
  /** `device.registered` and `device.active` passed. */
  registered: boolean;
  /** The credential's profile. */
  profile: (typeof NEXUS_CLOUD_PROFILES)[number] | null;
  /** The project is registered (and, for the current project, the local link entry exists). */
  linked: boolean;
  /** `replica.attached` passed. */
  replicaAttached: boolean;
  /** Active devices holding this project (`stream.devices.active`). */
  devices: number;
  /** The replica's last presence report. */
  lastPresenceAt: string | null;
  /** The replica's last journal sync. */
  lastSyncAt: string | null;
  /**
   * Persisted local configuration and separate account evidence. A flag
   * does not prove a transfer. Null means unobserved or no recorded sync.
   * Older clients may omit this block.
   */
  readonly sync?: {
    /** Only for the local project being queried. */
    readonly projectFlags: CloudSyncFlags | null;
    readonly globalFlags: CloudSyncFlags | null;
    /** This device on the account home stream, independent of the project replica. */
    readonly globalAttached: boolean | null;
    readonly globalLastSyncAt: string | null;
  };
  /** Local and remote prerequisites only. This cannot establish freshness or recoverability. */
  readonly replicationReady: Readonly<Record<CloudStatusSyncStream['scope'], boolean>>;
  /** Per-store evidence. The global store cannot substitute for a project backup. */
  readonly recovery: Readonly<Record<CloudStatusSyncStream['scope'], CloudRecoveryStatus>>;
  /** Every observed obstacle, or an empty list when the prerequisites are met. */
  readonly replicationReasons: Readonly<
    Record<CloudStatusSyncStream['scope'], readonly CloudReplicationReason[]>
  >;
  /** The project stream's head. */
  headSeq: number | null;
  /**
   * Open conflicts of the project: the larger of the two counts below, which
   * overlap, so it is zero only when both are.
   */
  openConflicts: number | null;
  /** Open conflicts Cleo Nexus reports for the project stream, or `null` when not asked (T16195). */
  readonly serverOpenConflicts?: number | null;
  /** Open conflicts this store's own log holds (`cleo cloud conflicts`), or `null` when unknown (T16195). */
  readonly localOpenConflicts?: number | null;
}

/** Project store ownership on disk. These are local device ids, independent of Nexus enrolment. */
export interface ProjectReplicaBinding {
  /** Stable device id on the active replica row. */
  readonly boundDeviceId: string;
  /** Binding home, or null when legacy registry evidence is missing or ambiguous. */
  readonly boundHome: string | null;
  /** Stable device id in the calling home, if readable without creating one. */
  readonly currentDeviceId: string | null;
  /** CLEO home of this invocation. */
  readonly currentHome: string;
  /** Whether this home can attach the existing replica. */
  readonly matches: boolean;
}

/** `CloudStatusResult.local` (§4.4): what this machine knows. Locations only, never a secret. */
export interface CloudStatusLocal {
  /** API origin. */
  apiUrl: string;
  /** A device credential is stored for the origin. */
  signedIn: boolean;
  /** This machine's Nexus device id, when enrolled. */
  nexusDeviceId: string | null;
  /** The stored credential's profile. */
  profile: (typeof NEXUS_CLOUD_PROFILES)[number] | null;
  /** The project asked about (`--project`, else the current project), or `null`. */
  projectId: string | null;
  /** The active replica id of the current project's store (read-only; never bound here). */
  replicaId: string | null;
  /** Local binding of that replica, absent when no active project replica was read. */
  replicaBinding?: ProjectReplicaBinding;
  /**
   * Earlier replicas of the current project's store that this device retired
   * (from its local registry), newest first: the server still lists them.
   */
  retiredReplicas: CloudRetiredReplica[];
  /** `.cleo/nexus-link.json` when it holds an entry for the origin, else `null`. */
  linkPath: string | null;
  /** The device credential store (`nexus-device.json`). */
  credentialsPath: string;
}

/** `CloudStatusResult` (§4.4): the data of the `cloud.status` envelope. */
/**
 * One device holding the project, as `cleo cloud status` lists it (T13290):
 * a replica row reduced to who holds it and whether its presence is fresh.
 */
export interface CloudStatusHolder {
  /** Nexus device id. */
  deviceId: string;
  /** The device's display name. */
  deviceName: string;
  /** The replica this device holds. */
  replicaId: string;
  /** Last presence report, or `null` when it never reported. */
  presenceAt: string | null;
  /** Presence within {@link NEXUS_PRESENCE_FRESH_SECONDS}. */
  fresh: boolean;
  /** This machine's own device. */
  thisDevice: boolean;
  /** When the replica last synced, or `null` (T13717); absent from older results. */
  lastSyncAt?: string | null;
}

export interface CloudStatusResult {
  /** For a local project, attention also covers missing recovery evidence. */
  verdict: CloudStatusVerdict;
  /** The connection verdict before checking the project's restore prerequisites. */
  connectionVerdict: CloudStatusVerdict;
  /** The facts an agent checks. */
  summary: CloudStatusSummary;
  /** Local state. */
  local: CloudStatusLocal;
  /** E3's answer (or the same shape composed from E2/E14/E15), or `null` when not signed in. */
  remote: NexusCloudStatus | null;
  /** This device's global store on the account's home stream (T12952); absent when not signed in. */
  global?: CloudStatusGlobalStore;
  /**
   * The local sync journal of each store this machine holds (T12998): the
   * project store and the global store. Read on every path (signed in or not,
   * online or offline); absent when no store could be read.
   */
  sync?: CloudStatusSync;
  /**
   * The devices holding the project (T13290), from the replica list; absent
   * when there is no registered project to ask about or the list failed (a
   * warning says so). Additive: older readers ignore it.
   */
  holders?: CloudStatusHolder[];
  /** Non-fatal problems. */
  warnings: CloudWarning[];
}

/**
 * A sync fact this build cannot know yet, and why (T12998). The block's shape
 * is fixed now, so the fields keep their names when the outbox (T12343) and
 * segment push (S4) fill them in.
 */
export interface CloudSyncUnknown {
  readonly known: false;
  /**
   * What is missing (T13717): `sync` while this store has not produced the
   * fact yet (sync off, or nothing exchanged on the stream yet), `server`
   * while it comes from Cleo Nexus and this status ran without it.
   * `T12343` and `S4` are no longer emitted (both have shipped); they stay in
   * the union so older readers' exhaustive checks keep compiling.
   */
  readonly needs: 'sync' | 'server' | 'T12343' | 'S4';
  /** One sentence for the operator. */
  readonly reason: string;
}

/** A sync fact this build knows. */
export interface CloudSyncKnown<T> {
  readonly known: true;
  readonly value: T;
}

/** A sync fact: known, or unknown with the reason (T12998). */
export type CloudSyncFact<T> = CloudSyncKnown<T> | CloudSyncUnknown;

/** The sync flags of a store (`_sync_meta`; all off when the journal is absent). */
export interface CloudSyncFlags {
  readonly capture: boolean;
  readonly seal: boolean;
  readonly push: boolean;
  readonly pull: boolean;
  readonly strict: boolean;
}

/** How far a stream lags the server. */
export interface CloudSyncLag {
  /** Ops on the server this store has not pulled, plus ops here not yet pushed. */
  readonly ops: number;
  /** Age of the oldest op not yet exchanged, in milliseconds. */
  readonly ms: number;
}

/** One store's local sync journal, as `cleo cloud status` reports it (T12998). Read-only. */
/** A local write a sync rebase holds unreplayed until its echo is decided (journal spec §3.5 Rule 5). */
export interface CloudStatusHeldRow {
  /** The table it writes. */
  readonly table: string;
  /** The row's uid. */
  readonly uid: string;
  /** The local transaction it belongs to. */
  readonly txn: string;
  /** When it was held (ISO-8601). */
  readonly heldAt: string;
  /** What refused its replay: the conflict preview. */
  readonly reason: string;
}

/** `CloudStatusSyncStream.held`: the store's held writes (§3.5 Rule 5). */
export interface CloudStatusHeld {
  /** How many local ops are held. */
  readonly count: number;
  /** When the oldest was held (ISO-8601), or `null` when none is. */
  readonly oldestAt: string | null;
  /** Holds older than `warnDays`, oldest first (`cleo doctor sync-journal` lists the same). */
  readonly long: readonly CloudStatusHeldRow[];
  /** The age, in days, past which a hold is long. */
  readonly warnDays: number;
}

/** What waits while undo is near or over its budget, and what to do (T16418). */
export interface CloudStatusUndoWaiting {
  /** Local changes not sent yet, or `null` when unknown. */
  readonly changes: number | null;
  /** Why they wait: push off or held, offline, refused. */
  readonly reason: string;
  /** The one command that helps, or `null` while sync is off on purpose. */
  readonly command: string | null;
}

/** `CloudStatusSyncStream.undo`: the store's undo against its budget (journal spec §3.5 Rule 2, D5). */
export interface CloudStatusUndoBudget {
  /** Undo payload bytes held for unsequenced local transactions. */
  readonly bytes: number;
  /** The budget in bytes (256 MiB by default). */
  readonly budget: number;
  /** `warn` from 80%; `exceeded` at 100%, until a pull finds it below 80% again. Undo is kept either way. */
  readonly state: 'ok' | 'warn' | 'exceeded';
  /** When undo first reached the budget, or `null`. */
  readonly exceededAt: string | null;
  /** What waits and why, from `warn` on (T16418); absent from older results. */
  readonly waiting?: CloudStatusUndoWaiting;
}

/**
 * The pull's seen-transaction ledger (`_sync_seen_txn`, T13317). The cloud
 * pull prunes each origin's rows below its staged `local_seq` floor (T13318);
 * a pruned transaction delivered again is refused, never applied twice.
 */
export interface CloudStatusSeenTxns {
  /** Rows held, every stream. */
  readonly rows: number;
  /** Estimated bytes: the stored text and integer payload, without SQLite page overhead. */
  readonly bytes: number;
  /** Rows per stream. */
  readonly byStream: Readonly<Record<string, number>>;
}

/** `CloudStatusSyncStream.incoming`: received transactions waiting in the inbox (T16195). */
export interface CloudStatusIncoming {
  /** All that wait: the sum of the counts below. */
  readonly waiting: number;
  /** Received, not tried yet. */
  readonly staged: number;
  /** Tried, waiting for a change they need. */
  readonly pending: number;
  /** Written by a clock too far ahead. */
  readonly heldSkew: number;
  /** Written by a newer CLEO, waiting for an upgrade here. */
  readonly refusedSchema: number;
  /**
   * Of the pending ones: rows of the stream that did not fit when this store
   * took over the stream's state, each with the reason (T16721). Absent when none.
   */
  readonly rows?: ReadonlyArray<{
    readonly table: string;
    readonly uid: string;
    readonly reason: string;
  }>;
}

/**
 * What a store remembers about a hold on its project (T16381, T16382). Separate from
 * {@link CloudSyncDisabled}: that is a person turning sync off here, this is Cleo Nexus not taking
 * writes for the project.
 */
export interface SyncHold {
  /** `server`: Nexus said so. `unconfirmed`: a restore could not learn whether there is a hold. */
  readonly source: 'server' | 'unconfirmed';
  /** The reason code Nexus gave (`repair`, `first-upload`, `manual`), or `null`. */
  readonly reason: string | null;
  /** Since when (ISO timestamp), or `null`. */
  readonly since: string | null;
  /** When this computer last learned it (ISO timestamp). */
  readonly checkedAt: string;
}

/** Who turned a store's sync off with `cleo sync disable`, when and why (T16333). */
export interface CloudSyncDisabled {
  /** When (ISO timestamp). */
  readonly at: string;
  /** The agent, or `null` when none was named or an older CLEO wrote the mark. */
  readonly by: string | null;
  /** The session it ran in, or `null` when unknown. */
  readonly sessionId: string | null;
  /** The reason given with `--reason`, or `null`. */
  readonly reason: string | null;
}

export interface CloudStatusSyncStream {
  /** Which store. */
  readonly scope: 'project' | 'global';
  /**
   * Its stream (`project:<id>`, `home:<userId>`) when known locally: from the
   * project link, else from the store's own genesis cut or pull position
   * (T13370); `null` before either exists.
   */
  readonly stream: string | null;
  /** The store file. */
  readonly dbPath: string;
  /** The replica currently bound to this store, when observed. */
  readonly localReplicaId?: string | null;
  /** A rebound replica must reconcile before it can push. */
  readonly reconcilePending?: boolean;
  /** Per-process kill switches, independent of the persisted flags. */
  readonly suppressed?: readonly ('capture' | 'seal' | 'push' | 'pull')[];
  /** The sync journal tables are installed in this store. */
  readonly journalInstalled: boolean;
  /** The store's sync flags. */
  readonly flags: CloudSyncFlags;
  /** Sync was turned off here on purpose (T16333); `null` when it was not, absent from older results. */
  readonly disabled?: CloudSyncDisabled | null;
  /** The hold on the project this store remembers (T16382); `null` without one, absent from older results. */
  readonly hold?: SyncHold | null;
  /** Captured changes not yet sealed into ops (`_sync_capture` live rows). */
  readonly unsealedOps: number;
  /** When the oldest unsealed change was captured (epoch ms), or `null`. */
  readonly oldestUnsealedAtMs: number | null;
  /** The highest sealed local sequence (`_sync_txn.local_seq`), or `null` before the first seal. */
  readonly lastSealedSeq: number | null;
  /** The local sequence of this stream's genesis cut, or `null` before the store cut or joined it (T13370). */
  readonly genesisCut: number | null;
  /** The cut's genesis checkpoint is not yet confirmed stored; no segment is sent until it is (T13370). */
  readonly genesisPending: boolean;
  /** Captures the sealer could not read and holds aside (`_sync_quarantine`), per table. */
  readonly quarantined: Readonly<Record<string, number>>;
  /** Tables marked suspect until a repair re-emits them. */
  readonly suspectTables: readonly string[];
  /** Local writes a sync rebase holds, until their echo is decided (§3.5 Rule 5). */
  readonly held: CloudStatusHeld;
  /** Undo held against its budget (§3.5 Rule 2, D5). */
  readonly undo: CloudStatusUndoBudget;
  /** The seen-transaction ledger's size; it grows until pruning has a proven floor (T13317). */
  readonly seenTxns: CloudStatusSeenTxns;
  /** Local changes not sent yet: sealed ops, plus the `unsealedOps` captures (T16195); neither counts what a pull applied (T16346). */
  readonly unsentOps: CloudSyncFact<number>;
  /** The last sequence this store pushed to the server. */
  readonly lastPushedSeq: CloudSyncFact<number>;
  /** The last server sequence this store received; `incoming` says what of it is not applied. */
  readonly lastPulledSeq: CloudSyncFact<number>;
  /** Received transactions not applied yet (T16195); absent from older results. */
  readonly incoming?: CloudStatusIncoming;
  /** Why the last apply of received changes failed, `null` when it did not (T16195). */
  readonly applyError?: { readonly at: string; readonly message: string } | null;
  /** The server's head sequence for this stream. */
  readonly serverHeadSeq: CloudSyncFact<number>;
  /** Devices attached to this stream and when each last synced. */
  readonly devices: CloudSyncFact<
    ReadonlyArray<{ readonly deviceId: string; readonly lastSyncAt: string | null }>
  >;
  /** Conflicts held open on this stream. */
  readonly openConflicts: CloudSyncFact<number>;
  /** How far this store lags the server. */
  readonly lag: CloudSyncFact<CloudSyncLag>;
}

/** `CloudStatusResult.sync` (T12998). */
export interface CloudStatusSync {
  /** One entry per store this machine holds (project, then global), when its file exists. */
  readonly streams: readonly CloudStatusSyncStream[];
  /**
   * Some facts may still be unknown (each says why): the server's head and
   * lag are filled only when the status reached Cleo Nexus (T13717).
   */
  readonly partial: true;
}

/** `cleo cloud status`: this device's global store (the main brain) on Cleo Nexus (T12952). */
export interface CloudStatusGlobalStore {
  /** When Cleo Nexus retired this store's replica; absent for a live one (T16797). */
  retiredAt?: string;
  /** The server lists home-stream replicas. */
  supported: boolean;
  /** This device's global store is attached. */
  attached: boolean;
  /** Its replica id. */
  replicaId: string | null;
  /** When its presence was last reported. */
  presenceAt: string | null;
  /** Devices with a global store attached to the account. */
  devices: number;
  /** The home stream's head, when the server reports it (T13717); absent or `null` otherwise. */
  stream?: { streamId: string; headSeq: number; headCheckpointId?: string | null } | null;
  /** Each attached device's last sync, from the same list (T13717). */
  deviceSync?: ReadonlyArray<{ deviceId: string; lastSyncAt: string | null }>;
}

/** `details` of the `E_NEXUS_UNREACHABLE` failure of `cleo cloud status` (§4.4 "Offline"). */
export interface CloudStatusOfflineDetails {
  /** Local state. */
  local: CloudStatusLocal;
  /** The summary with every remote field null or false. */
  summary: CloudStatusSummary;
  /** Warnings collected before the server stopped answering. */
  warnings: CloudWarning[];
  /** The local sync journal, read before the server was asked (T12998). */
  sync?: CloudStatusSync;
}

// ---------- error mapping (§4.0.4) ----------

/** `details.reason` values of a 401 (§4.0.4 `UnauthenticatedReason`). */
export const NEXUS_UNAUTHENTICATED_REASONS = [
  'missing',
  'invalid',
  'credential-revoked',
  'credential-expired',
  'device-signed-out',
  'device-revoked',
  'session-bearer-retired',
  'session-used',
] as const;

/** `details.reason` values of a 403 (§4.0.4 `ForbiddenReason`). */
export const NEXUS_FORBIDDEN_REASONS = [
  'insufficient-scope',
  'session-required',
  'device-required',
  'device-mismatch',
  'not-self',
  'project-role',
  'route-undeclared',
  'bearer-session-required',
  'session-not-fresh',
  'device-limit',
  'device-flow-session-required',
  'device-not-enrolled',
] as const;

/** `details.revokedReason` values of a 401 `credential-revoked` (§4.0.4, v2.11). */
export const NEXUS_REVOKED_REASONS = ['signed-out', 'revoked', 'rotated', 'reenrolled'] as const;

/** One mapped failure. `message: null` keeps the server's message. */
export interface NexusErrorMapping {
  /** The CLI's stable code. */
  readonly code: NexusAccountErrorCode;
  /** The CLI's message, or `null` to report the server's. */
  readonly message: string | null;
  /** The remedy, or `null` to report the server's `details.remedy` (if any). */
  readonly fix: string | null;
}

const LOGIN = 'run `cleo login nexus`';
const COMPROMISED: NexusErrorMapping = {
  code: 'E_NEXUS_CREDENTIAL_COMPROMISED',
  message:
    "this device's credential was replaced or revoked elsewhere, possibly used from another machine",
  fix: 'revoke this device on cleocode.dev and sign in again with `cleo login nexus`',
};
const DEVICE_REVOKED: NexusErrorMapping = {
  code: 'E_NEXUS_DEVICE_REVOKED',
  message: 'this device was revoked',
  fix: 'run `cleo login nexus` to enrol this machine as a new device',
};
const SESSION_EXPIRED_LOGIN: NexusErrorMapping = {
  code: 'E_NEXUS_SESSION_EXPIRED',
  message: 'the session is too old for this request',
  fix: 'run `cleo login nexus` (needs a browser: on a headless machine a human must complete the login)',
};
const SERVER_REFUSED: NexusErrorMapping = {
  code: 'E_NEXUS_REQUEST_FAILED',
  message: null,
  fix: null,
};

/**
 * 401 `credential-revoked`, by `details.revokedReason` (§4.0.4 v2.11). An
 * absent or unknown reason maps as `rotated`: a revocation the CLI cannot
 * explain (R2).
 */
export const NEXUS_REVOKED_REASON_ERRORS: Readonly<
  Record<(typeof NEXUS_REVOKED_REASONS)[number], NexusErrorMapping>
> = {
  reenrolled: {
    code: 'E_NEXUS_NOT_SIGNED_IN',
    message: "this device's credential was replaced by a newer login of the same device",
    fix: LOGIN,
  },
  'signed-out': {
    code: 'E_NEXUS_NOT_SIGNED_IN',
    message: 'this device was signed out and later signed in again with another credential',
    fix: LOGIN,
  },
  revoked: DEVICE_REVOKED,
  rotated: COMPROMISED,
};

/** 401 `E_UNAUTHENTICATED`, by `details.reason` (§4.0.4). Unknown reasons map as `invalid`. */
export const NEXUS_UNAUTHENTICATED_ERRORS: Readonly<
  Record<(typeof NEXUS_UNAUTHENTICATED_REASONS)[number], NexusErrorMapping>
> = {
  missing: {
    code: 'E_NEXUS_NOT_SIGNED_IN',
    message: 'not signed in to Cleo Nexus (the credential is missing or invalid)',
    fix: LOGIN,
  },
  invalid: {
    code: 'E_NEXUS_NOT_SIGNED_IN',
    message: 'not signed in to Cleo Nexus (the credential is missing or invalid)',
    fix: LOGIN,
  },
  // Resolved by `details.revokedReason` through NEXUS_REVOKED_REASON_ERRORS.
  'credential-revoked': COMPROMISED,
  'credential-expired': {
    code: 'E_NEXUS_SESSION_EXPIRED',
    message: 'the device credential expired after 90 days without use',
    fix: LOGIN,
  },
  'device-signed-out': {
    code: 'E_NEXUS_DEVICE_SIGNED_OUT',
    message: 'this device was signed out',
    fix: LOGIN,
  },
  'device-revoked': DEVICE_REVOKED,
  'session-bearer-retired': {
    code: 'E_NEXUS_SESSION_EXPIRED',
    message: 'bearer sessions are no longer accepted',
    fix: 'run `cleo login nexus` with the current CLI',
  },
  'session-used': {
    code: 'E_NEXUS_SESSION_EXPIRED',
    message: 'the 9.24 session was already used by another enrolment',
    fix: LOGIN,
  },
};

/** 403 `E_FORBIDDEN`, by `details.reason` (§4.0.4). Unknown reasons are reported as sent. */
export const NEXUS_FORBIDDEN_ERRORS: Readonly<
  Record<(typeof NEXUS_FORBIDDEN_REASONS)[number], NexusErrorMapping>
> = {
  'insufficient-scope': {
    code: 'E_NEXUS_INSUFFICIENT_SCOPE',
    message: "this device's credential lacks the scope for that request",
    fix: 'run `cleo login nexus` without --read-only to enrol with the full device profile',
  },
  'session-required': SERVER_REFUSED,
  'device-required': SERVER_REFUSED,
  'device-mismatch': SERVER_REFUSED,
  'not-self': SERVER_REFUSED,
  'project-role': SERVER_REFUSED,
  'route-undeclared': SERVER_REFUSED,
  'bearer-session-required': SESSION_EXPIRED_LOGIN,
  'session-not-fresh': SESSION_EXPIRED_LOGIN,
  'device-limit': {
    code: 'E_NEXUS_REQUEST_FAILED',
    message: 'the account has reached its device limit',
    fix: 'revoke unused devices on cleocode.dev, then retry',
  },
  'device-flow-session-required': {
    code: 'E_NEXUS_SESSION_EXPIRED',
    message:
      'this session was not issued to the CLI by `cleo login nexus`, so it cannot enrol a device',
    fix: SESSION_EXPIRED_LOGIN.fix,
  },
  'device-not-enrolled': {
    code: 'E_NEXUS_NOT_SIGNED_IN',
    message: 'this device is not enrolled with Cleo Nexus',
    fix: LOGIN,
  },
};

/**
 * 409 `E_CONFLICT` reasons the CLI reports with their own code (§4.0.4). Every
 * other conflict is either handled inside its flow or reported as
 * `E_NEXUS_REQUEST_FAILED` with the server's message.
 */
export const NEXUS_CONFLICT_ERRORS: Readonly<
  Partial<Record<'replica-copied' | 'rotation-conflict', NexusErrorMapping>>
> = {
  'replica-copied': {
    code: 'E_NEXUS_REPLICA_COPIED',
    message: 'this project store is attached from another device (a copied store)',
    fix: null,
  },
  'rotation-conflict': COMPROMISED,
};

/** No answer at all (network error or timeout, §4.0.4). */
export const NEXUS_UNREACHABLE_ERROR: NexusErrorMapping = {
  code: 'E_NEXUS_UNREACHABLE',
  message: null,
  fix: 'check your network and retry',
};
