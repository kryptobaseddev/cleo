/**
 * `cleo cloud` — read-only Cleo Nexus reads with this machine's device
 * credential (cleo-nexus device contract §4.4, D6). `cleo nexus` stays the
 * local code graph; `cleo login nexus` and `cleo project link` stay as they are.
 *
 * - `cleo cloud status [--project <id>]` — the agent's single verification
 *   call (E3): `{ verdict, summary, local, remote, warnings }`.
 * - `cleo cloud whoami` — E2.
 * - `cleo cloud devices [--state <s>]` — E5, following cursors.
 * - `cleo cloud projects [--org <id>]` — E13, following cursors.
 * - `cleo cloud projects show [<id>]` — E14 (default: the current project).
 * - `cleo cloud restore <name>` — a project onto this machine by name, label
 *   or id (T13102).
 * - `cleo cloud rotate` — rotate this machine's device credential (E8, T14873).
 * - `cleo cloud fleet` — the AgentMBX fleet view (sync contract 4), read
 *   through the agentmbx adapter; no Nexus request (T14917).
 * - `cleo cloud conflicts [resolve <id>|retry]` — the store's recorded sync
 *   conflicts (T12344 PR-6) with both sides per field (T12997); local, plus
 *   the device-name lookup unless `--offline`.
 *
 * Every request these commands make is a GET (`conflicts resolve` makes
 * none: it is a local write to this store, synced like any write). Getting the device credential
 * can still write, as every device-credential command does (contract §3.4,
 * §3.5): a 9.24 session is upgraded once through E1, and unsettled logouts are
 * retried through E9/E10. Thin handlers: the flows live in
 * `@cleocode/core/cloud/nexus-cloud.js` and `nexus-cloud-status.js`.
 *
 * @module cli/commands/cloud
 * @task T12871
 */

import { NEXUS_DEVICE_LIST_STATES } from '@cleocode/contracts/nexus-cloud.js';
import { pushWarning } from '@cleocode/core/output';
import { defineCommand } from '../lib/define-cli-command.js';
import {
  emitNexusResult,
  failNexus,
  NEXUS_API_URL_ARG,
  nexusApiUrlArg,
} from '../lib/nexus-account-cli.js';
import {
  runCloudDevices,
  runCloudFleet,
  runCloudProjects,
  runCloudStatus,
  runCloudWhoami,
} from '../lib/nexus-cloud-cli.js';
import {
  runCloudActivity,
  runCloudConflicts,
  runCloudLease,
  runCloudPull,
  runCloudPush,
  runCloudRepair,
  runCloudRestore,
  runCloudSync,
  runCloudVault,
  runCloudVerify,
} from '../lib/nexus-vault-cli.js';
import { rejectPositionals } from '../lib/strict-args.js';
import { terminalSafe } from '../lib/terminal-safe.js';

const JSON_ARG = { type: 'boolean', description: 'Output as JSON envelope' } as const;

const SCOPE_ARG = {
  type: 'string',
  description:
    "Which store: 'project' (the current project, default) or 'global' (this account's global store: the main brain).",
} as const;

const statusSubCommand = defineCommand({
  meta: {
    name: 'status',
    description:
      'Verify this machine against Cleo Nexus in one call: device, credential, project link, replica and stream. Read connectionVerdict for connectivity and summary.recovery for each store. A local project needs sync and checkpoint evidence for verdict ok. Restore still requires verification. Reads only (GET; never binds a replica), except that getting the credential may upgrade a 9.24 session (E1) and retry unsettled logouts (E9/E10).',
  },
  args: {
    project: {
      type: 'string',
      description: 'Project id to check (default: the current project).',
    },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudStatus(args as Record<string, unknown>);
  },
});

const whoamiSubCommand = defineCommand({
  meta: {
    name: 'whoami',
    description: 'Show the Cleo Nexus user, organizations, credential and device for this machine.',
  },
  args: { 'api-url': NEXUS_API_URL_ARG, json: JSON_ARG },
  async run({ args }) {
    await runCloudWhoami(args as Record<string, unknown>);
  },
});

const devicesSubCommand = defineCommand({
  meta: {
    name: 'devices',
    description:
      "List the account's devices (newest first), following every page; reports truncation.",
  },
  args: {
    state: {
      type: 'string',
      description: `Filter: ${NEXUS_DEVICE_LIST_STATES.join(', ')} (default: active).`,
    },
    'accept-signed-out-devices': {
      type: 'boolean',
      description:
        'Accept the changes and backups your signed-out devices wrote before they were signed out, so this machine can read them. Names each device and asks first; without a terminal the flag is the answer.',
    },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudDevices(args as Record<string, unknown>);
  },
});

const fleetSubCommand = defineCommand({
  meta: {
    name: 'fleet',
    description:
      'Show the AgentMBX fleet view (sync contract 4): every device of this account with its health (green, amber, red) and its agents, as the AgentMBX cloud last sent it to this host. Read through agentmbx; a view, never authority. Needs agentmbx linked to the account (cleo login).',
  },
  args: { json: JSON_ARG },
  async run() {
    await runCloudFleet();
  },
});

const projectsSubCommand = defineCommand({
  meta: {
    name: 'projects',
    description:
      'List visible Cleo Nexus projects, following every page (cleo cloud projects [--org <id>]), or show one with its replicas and device counts (cleo cloud projects show [<id>], default: the current project).',
  },
  args: {
    action: {
      type: 'positional',
      description: "'list' (default) or 'show'.",
      required: false,
    },
    id: {
      type: 'positional',
      description: 'Project id for show (default: the current project).',
      required: false,
    },
    org: { type: 'string', description: 'Only this organization id (list).' },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudProjects(args as Record<string, unknown>);
  },
});

const syncSubCommand = rejectPositionals(
  defineCommand({
    meta: {
      name: 'sync',
      description:
        "Sync the change journal with Cleo Nexus: seal pending writes, push them as segments, pull the stream's new segments and apply them, for each attached stream (the project's and the account's global store; --scope picks one). One envelope with per-stream sealed, sent, received, applied, held and conflict counts and the staged position against the server's head. Refused with E_SYNC_DISABLED until `cleo sync enable push`. An interrupted run resumes on the next: nothing is sent or applied twice.",
    },
    args: {
      scope: {
        type: 'string',
        description: "One stream: 'project' or 'global' (default: every attached stream).",
      },
      'api-url': NEXUS_API_URL_ARG,
      json: JSON_ARG,
    },
    async run({ args }) {
      await runCloudSync(args as Record<string, unknown>);
    },
  }),
  {
    instead: [
      'cleo cloud status',
      'cleo cloud sync --scope project',
      'cleo cloud sync --scope global',
    ],
  },
);

const pushSubCommand = rejectPositionals(
  defineCommand({
    meta: {
      name: 'push',
      description:
        'Back up this store to Cleo Nexus as an encrypted snapshot; the key is escrowed on Cleo Nexus (released only to your approved devices), so this is encrypted at rest, not zero-knowledge. The server also stores per-table row counts and keyed hashes in plaintext. Refused when another device holds the write lease or pushed since this machine last synced (pull first); --force takes the lease and pushes anyway as a labelled fork. The lease is released when the push ends unless --hold.',
    },
    args: {
      scope: SCOPE_ARG,
      force: {
        type: 'boolean',
        description:
          'Take the lease from another device / push over a newer snapshot (a labelled fork).',
      },
      hold: {
        type: 'boolean',
        description:
          'Keep the write lease after the push (another device cannot push until it expires or `cleo cloud lease release`).',
      },
      'confirm-missing': {
        type: 'boolean',
        description:
          'Say that the files which are gone from this store since its last snapshot were removed on purpose: it covers only files named before. Without it a sudden large loss stops the snapshot, and other missing files stay a warning. Missing bytes of a document the store still refers to always stop it.',
      },
      'api-url': NEXUS_API_URL_ARG,
      json: JSON_ARG,
    },
    async run({ args }) {
      await runCloudPush(args as Record<string, unknown>);
    },
  }),
  { instead: ['cleo cloud status', 'cleo cloud vault', 'cleo cloud push --scope global'] },
);

const pullSubCommand = rejectPositionals(
  defineCommand({
    meta: {
      name: 'pull',
      description:
        "Bring this store to the cloud's newest snapshot, verified by per-table count and hash before anything is replaced; this machine's local-only state is kept. Refuses to overwrite local changes made since the last sync unless --force (a safety backup is taken first).",
    },
    args: {
      scope: SCOPE_ARG,
      force: { type: 'boolean', description: 'Overwrite local changes (after a safety backup).' },
      'api-url': NEXUS_API_URL_ARG,
      json: JSON_ARG,
    },
    async run({ args }) {
      await runCloudPull(args as Record<string, unknown>);
    },
  }),
  { instead: ['cleo cloud status', 'cleo cloud vault', 'cleo cloud pull --scope global'] },
);

const restoreSubCommand = defineCommand({
  meta: {
    name: 'restore',
    description:
      'Restore a snapshot: the newest, or --checkpoint <id> (point in time); or a project this machine does not have yet by name, label or id: cleo cloud restore <name> [--into <dir>] (then it is linked to this device). A name several projects share lists them. Verified by count and hash before activation; a safety backup of existing data is taken first.',
  },
  args: {
    name: {
      type: 'positional',
      description:
        'Project to restore onto this machine: its name, label or id (see `cleo cloud projects`; the same as --project).',
      required: false,
    },
    scope: SCOPE_ARG,
    checkpoint: { type: 'string', description: 'Snapshot id to restore (see `cleo cloud vault`).' },
    project: {
      type: 'string',
      description:
        'Project to restore onto this machine: its name, label or server id (see `cleo cloud projects`).',
    },
    into: {
      type: 'string',
      description: 'Directory for --project (default: the current directory).',
    },
    force: { type: 'boolean', description: 'Overwrite local changes (after a safety backup).' },
    'accept-signed-out-devices': {
      type: 'boolean',
      description:
        'Accept a backup written by a device of yours that is signed out by now, without being asked. In a terminal the restore asks instead.',
    },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudRestore(args as Record<string, unknown>);
  },
});

const verifyVaultSubCommand = defineCommand({
  meta: {
    name: 'verify',
    description:
      "Integrity check across machines: SQLite integrity of this store, its per-table counts and keyed hashes against the cloud's newest snapshot, and every device's newest snapshot against it. Verdict: match, ahead, behind, diverged, empty, or untrusted (the newest snapshot's signature does not verify, or with --deep its bytes do not). --deep downloads the snapshots again to check their sha256 and re-hashes the journal segments after the newest one. Local backups: `cleo backup verify`.",
  },
  args: {
    scope: SCOPE_ARG,
    deep: {
      type: 'boolean',
      description:
        'Download the newest snapshot of each device again and check its size, sha256 and decryption, then re-hash and decrypt the journal segments after the newest snapshot (downloads every bundle: slower, more traffic).',
    },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudVerify(args as Record<string, unknown>);
  },
});

const vaultSubCommand = defineCommand({
  meta: {
    name: 'vault',
    description:
      "The store's cloud vault: snapshot lineage (newest first), the last push of each device, tables changed since this machine's last sync, and who holds the write lease until when.",
  },
  args: { scope: SCOPE_ARG, 'api-url': NEXUS_API_URL_ARG, json: JSON_ARG },
  async run({ args }) {
    await runCloudVault(args as Record<string, unknown>);
  },
});

const leaseSubCommand = defineCommand({
  meta: {
    name: 'lease',
    description: 'Hand the write lease back so another device can push: cleo cloud lease release.',
  },
  args: {
    action: { type: 'positional', description: "'release'.", required: false },
    scope: SCOPE_ARG,
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudLease(args as Record<string, unknown>);
  },
});

const repairSubCommand = defineCommand({
  meta: {
    name: 'repair',
    description:
      'Repair this project while no other computer can write to it in Cleo Nexus. start: put the project on hold for this computer (every other computer, and the background sync of this one, keeps its changes). finish: upload the repaired store and a snapshot, check that Cleo Nexus has them, then end the hold. If finish fails, the hold stays and finish can be run again.',
  },
  args: {
    action: { type: 'positional', description: "'start' or 'finish'.", required: true },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudRepair(args as Record<string, unknown>);
  },
});

const activitySubCommand = defineCommand({
  meta: {
    name: 'activity',
    description:
      "What this account's devices did on Cleo Nexus and when (snapshots pushed or refused, leases taken, forced or released, projects linked, devices enrolled), newest first. --journal: what each device changed and when, from this store's sync journal (transactions received, with device, write time, status, command and per-table ops). --devices: one row per device merging its presence, its newest journal change and its newest server event.",
  },
  args: {
    limit: { type: 'string', description: 'Events to show (1-200, default 50).' },
    before: { type: 'string', description: 'Older page: the nextBefore of a previous call.' },
    project: { type: 'string', description: 'Only events about this server project id.' },
    device: {
      type: 'string',
      description: 'Only events by this device id (see `cleo cloud devices`).',
    },
    journal: {
      type: 'boolean',
      description: "List the sync journal's transactions per device instead of server events.",
    },
    devices: {
      type: 'boolean',
      description:
        'One row per device: name, online and last seen, newest journal change, newest server event.',
    },
    since: {
      type: 'string',
      description: '--journal: only transactions written at or after this ISO-8601 date or time.',
    },
    offline: {
      type: 'boolean',
      description: '--journal and --devices: skip the network (no request leaves the machine).',
    },
    scope: SCOPE_ARG,
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudActivity(args as Record<string, unknown>);
  },
});

const conflictsSubCommand = defineCommand({
  meta: {
    name: 'conflicts',
    description:
      "The sync conflicts this store's apply recorded (typed-rule refusals, edits of deleted rows, deletes over newer edits, divergent edits, dangling references, guard refusals, parent deletes with live children, uid collisions, post-apply invariants), oldest first: open ones by default, --all for every one. Each shows the row's human id, the device that wrote the incoming op and its HLC, the holding rule, and per column the incoming and this store's value (secret columns withheld). `resolve <id> --keep mine|theirs|<column>=<side>,...` settles one (theirs is an ordinary write that syncs, refused when a typed rule would refuse it on a receiver); without --keep it only acknowledges. It never replays the voided op. `retry` applies again the inserts a guard refused, from the op kept in this store: a dry run unless --apply, which writes a backup first and closes a conflict only once its row is read back. Local, except the device-name lookup (skip it with --offline); counts follow --stream.",
  },
  args: {
    action: {
      type: 'positional',
      description: "'list' (default), 'resolve' or 'retry'.",
      required: false,
    },
    id: {
      type: 'positional',
      description: 'Conflict id for resolve (from the list).',
      required: false,
    },
    keep: {
      type: 'string',
      description:
        "resolve: which side to keep, 'mine', 'theirs' or per column ('status=theirs,title=mine'; unnamed columns keep mine). Mine writes nothing; theirs is a new local write that syncs, refused when a typed rule (an absorbing status, a frozen field) would refuse it on every device. Without --keep, resolve only acknowledges.",
    },
    apply: {
      type: 'boolean',
      description: 'retry: restore the rows (after a backup) instead of only showing them.',
    },
    all: { type: 'boolean', description: 'Include resolved conflicts.' },
    stream: { type: 'string', description: 'Only conflicts from this stream.' },
    offline: {
      type: 'boolean',
      description: 'Skip the device-name lookup (no request leaves the machine).',
    },
    scope: SCOPE_ARG,
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runCloudConflicts(args as Record<string, unknown>);
  },
});

/**
 * `cleo cloud listen` — serve remote `cleo_*` calls from Cleo Nexus on this host
 * over AgentMBX (`cleo-rpc/v1`, Unified MCP Hub Phase 1.7).
 *
 * @task T14849
 */
const listenSubCommand = rejectPositionals(
  defineCommand({
    meta: {
      name: 'listen',
      description:
        'Serve remote cleo_* tool calls from Cleo Nexus on this host: poll the cleo-rpc AgentMBX mailbox, verify Nexus grants and confirm tickets against the relay key set, run each call in a per-caller host session, reply over AgentMBX and ack only after the reply is delivered (at-least-once: a crash before the ack redelivers the request; durable project grant and result stores recover it). Accepts only verified mail from cleo-rpc@nexus-<org slug> signed by a published Nexus relay key (or a --signer-key pin); a key-set outage leaves mail unacked and backs off. Runs until SIGINT/SIGTERM (--once: one poll). Needs agentmbx >= 0.5.64.',
    },
    args: {
      org: {
        type: 'string',
        description: 'Nexus org id this host serves (default: $CLEO_RPC_ORG_ID).',
      },
      project: {
        type: 'string',
        description: 'Nexus project id this host serves (default: $CLEO_RPC_PROJECT_ID).',
      },
      owner: {
        type: 'string',
        description:
          'Registered Nexus owner id allowed to delegate takeOver/force through an operation-scoped signed rule; overrides fail closed when omitted (default: $CLEO_RPC_OWNER_ID).',
      },
      'org-slug': {
        type: 'string',
        description:
          'Nexus org slug: only requests from cleo-rpc@nexus-<slug> are opened (default: $CLEO_RPC_ORG_SLUG, else --org when it is a slug).',
      },
      'signer-key': {
        type: 'string',
        description:
          'Pin the accepted request signer(s): comma-separated AgentMBX sig.key fingerprints or Nexus kids (default: every key in the Nexus relay key set).',
      },
      'allow-insecure-localhost': {
        type: 'boolean',
        description:
          'Allow an http:// --api-url on localhost/127.0.0.1/[::1] only, for local development (also $CLEO_CLOUD_ALLOW_INSECURE_LOCALHOST=1). Off by default.',
      },
      as: { type: 'string', description: "Host mailbox to serve (default 'cleo-rpc')." },
      'mbx-cli': {
        type: 'string',
        description: 'AgentMBX lease provider for the mailbox (agentmbx --cli).',
      },
      'mbx-session': {
        type: 'string',
        description: 'AgentMBX lease session for the mailbox (agentmbx --session).',
      },
      enrolment: {
        type: 'string',
        description:
          'Relay-direct mode: the Nexus host enrolment id. The listener then talks to relay-cf itself with the host grant_v1 it fetches from Nexus (host request signature) instead of the local AgentMBX daemon; needed where the relay admits CLEO hosts by Nexus grant only. Needs agentmbx >= 0.5.65 (default: $CLEO_RPC_ENROLMENT_ID).',
      },
      host: {
        type: 'string',
        description: 'Relay-direct: the enrolment host_name (default: $CLEO_RPC_HOST).',
      },
      'relay-url': {
        type: 'string',
        description:
          'Relay-direct: relay-cf origin (default: $CLEO_RPC_RELAY_URL, else https://relay.cleocode.dev).',
      },
      'relay-project': {
        type: 'string',
        description: 'Relay-direct: relay project slug (default: --project).',
      },
      'relay-pubkey': {
        type: 'string',
        description:
          "Relay-direct: pin relay-cf's per-project accept key (base64); reply accepts must verify against it. Strongly recommended: without it a reply accept is trusted on TLS alone, and the listener logs a warning.",
      },
      'host-key-file': {
        type: 'string',
        description:
          'Relay-direct: the enrolled Ed25519 key, JSON {publicKey, privateKey}, mode 0600 (default: $CLEO_RPC_HOST_KEY_FILE).',
      },
      'enc-key-file': {
        type: 'string',
        description:
          'Relay-direct: the enrolled X25519 key, JSON {publicKey, privateKey}, mode 0600 (default: $CLEO_RPC_ENC_KEY_FILE).',
      },
      'poll-ms': { type: 'string', description: 'Idle poll interval in ms (default 2000).' },
      concurrency: { type: 'string', description: 'Calls handled at once, 1-32 (default 4).' },
      once: { type: 'boolean', description: 'Poll once, handle what is waiting, then exit.' },
      'api-url': NEXUS_API_URL_ARG,
      json: JSON_ARG,
    },
    async run({ args }) {
      try {
        // Lazy: the listener pulls in the MCP gateway, which no other cloud verb needs at startup.
        const { runCloudListen } = await import('../lib/cleo-rpc-listen-cli.js');
        const result = await runCloudListen(args as Record<string, unknown>);
        emitNexusResult(result, 'cleo cloud listen stopped', 'cloud', 'cloud.listen');
      } catch (err) {
        failNexus(err, 'cloud.listen');
      }
    },
  }),
  { instead: [] },
);

const rotateSubCommand = rejectPositionals(
  defineCommand({
    meta: {
      name: 'rotate',
      description:
        "Rotate this machine's Cleo Nexus device credential (E8): mint a new one locally, store it as pending, send only its hash, then make it current and end the old one's grace window. An interrupted run is resumed by running it again (the pending credential is replayed). Prints only masked previews and the new credential id.",
    },
    args: { 'api-url': NEXUS_API_URL_ARG, json: JSON_ARG },
    async run({ args }) {
      try {
        const { rotateNexusDeviceCredential } = await import(
          /* webpackIgnore: true */ '@cleocode/core/cloud/nexus-rotate.js'
        );
        const r = await rotateNexusDeviceCredential({ apiUrl: nexusApiUrlArg(args) });
        for (const w of r.warnings) {
          pushWarning({ code: 'W_NEXUS_ROTATE', message: terminalSafe(w) });
        }
        emitNexusResult(
          r,
          `Rotated the device credential of device ${r.deviceId}: ${r.previousPreview} -> ${r.credentialPreview} (credential ${r.credentialId}${r.resumed ? ', resumed' : ''}${r.previousEnded ? '; the old credential no longer works' : `; the old credential works until ${r.previousValidUntil} at the latest`}).`,
          'cloud',
          'cloud.rotate',
        );
      } catch (err) {
        failNexus(err, 'cloud.rotate');
      }
    },
  }),
  { instead: ['cleo cloud whoami'] },
);

/**
 * `cleo cloud` — read-only Cleo Nexus reads.
 *
 * @task T12871
 */
export const cloudCommand = defineCommand({
  meta: {
    name: 'cloud',
    description:
      'Cleo Nexus with the device credential: status (one-call verification), whoami, devices, projects [show], activity; the encrypted vault: push, pull, restore, verify, vault, lease release; the local sync conflict log: conflicts [resolve <id>]; listen: serve remote cleo_* calls from Cleo Nexus on this host over AgentMBX; rotate: rotate the device credential of this machine; fleet: the AgentMBX fleet view of every device and agent.',
  },
  subCommands: {
    status: statusSubCommand,
    whoami: whoamiSubCommand,
    devices: devicesSubCommand,
    fleet: fleetSubCommand,
    projects: projectsSubCommand,
    activity: activitySubCommand,
    conflicts: conflictsSubCommand,
    sync: syncSubCommand,
    push: pushSubCommand,
    pull: pullSubCommand,
    restore: restoreSubCommand,
    verify: verifyVaultSubCommand,
    vault: vaultSubCommand,
    lease: leaseSubCommand,
    repair: repairSubCommand,
    listen: listenSubCommand,
    rotate: rotateSubCommand,
  },
});
