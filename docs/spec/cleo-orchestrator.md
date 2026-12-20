# Cleo orchestrator: one owner-named orchestrator above every project

Status: draft (step 1 implemented in T15166). Epic T15152. Source brief: `cleo-orchestrator-office-brief` (agentmbx project; the owner's words in its section 1 win over this spec). Council verdict: `council-run-850d1128` (agentmbx project). Decisions: D049, D051, D054, D11286 (the owner named the orchestrator `cleo`), and the owner's 2026-12-19 rule that an unclaimed office is held by Cleo as caretaker with an acknowledged owner alert that climbs after 1 h.

## Goal

Give every owner one long-lived orchestrator that sits above all projects on the device, knows every project and agent there, holds unclaimed offices as caretaker, and later takes the account-wide Nexus lease.

## Requirements

1. The orchestrator record lives in the CLEO system tier, outside any project (section 3).
2. Install and upgrade register it idempotently; an existing record is never overwritten and an unreadable one is never replaced (section 5).
3. `cleo orchestrator status` shows the persona, device, registered projects and live sessions from any directory, opening only the global store (section 6).
4. The name is owner-chosen: the owner chose `cleo` (D11286), the name install and upgrade register (section 2).
5. Logic in core, types in contracts, CLI in cleo (section 9).

## Non-Goals

- No appointment of any agent to any office by the orchestrator: it offers, the agent claims.
- No change to AgentMBX code from CleoCode; AgentMBX stays the protocol.
- No owner questions from the installer.

## Out-of-Scope

- The cloud profile on cleocode.dev and the infrastructure consolidation under cleocode.dev (brief section 4.5).
- Duty threshold defaults, which need an owner decision.

## 1. What it is

There is one Cleo orchestrator per owner (D051). It sits above every project, outside any project, and is harness-agnostic: Claude Code, Codex, Kimi or OpenCode can run it. It is the chief of staff: it traverses every registered project, finds and messages every agent on the device, handles project-id and global-account communication, and holds any office no agent has claimed, as caretaker.

It has two modes:

- **Local-only (built first).** Registered in the CLEO system tier on the device. No account needed.
- **Nexus.** When the device is signed in to Cleo Nexus (cleocode.dev), the orchestrator holds a cloud lease renewed as its heartbeat. It is then the one orchestrator for the account; an orchestrator on another device of the account is a member or deputy unless the lease moves (section 8).

## 2. Identity

- **Name.** Owner-chosen, lowercase kebab-case, 1 to 64 characters. The owner named it `cleo` (D11286), so install and upgrade register `cleo` with `nameSource: owner` and no name question is asked. A later rename is recorded with `cleo orchestrator register --name <name>`. A record written before D11286 says `nameSource: default`; `cleo orchestrator status` shows it with `nameConfirmed: false` and the fix `cleo orchestrator register --name cleo`. Install and upgrade never rename.
- **Persona.** The global CleoOS identity (`<cleoHome>/CLEOOS-IDENTITY.md`) is the persona text; the orchestrator record names it and binds it to this owner and device.
- **Device.** The stable device id (`<cleoHome>/device-id`), the host name and the platform at registration.
- **Owner.** The owner profile (section 4.3) is the orchestrator's model of the owner: coding style, tools, infrastructure, stack and connections.

## 3. Storage: the CLEO system tier

The orchestrator lives in the CLEO home (`getCleoHome()`: `~/Library/Application Support/cleo` on macOS, `~/.local/share/cleo` on Linux, `%LOCALAPPDATA%\\cleo\\Data` on Windows; `~/.cleo` links to it), never in a project's `.cleo/`.

| Item | Location | Step |
|---|---|---|
| Orchestrator record | `<cleoHome>/orchestrator.json` (mode 0600) | 1 (T15166) |
| Environment, owner-profile facts, offices | global `cleo.db` tables (section 4) | later steps |
| Registered projects | global `cleo.db` `nexus_project_registry` (existing) | read in step 1 |
| Live sessions on the device | global `cleo.db` `session_manifest` (existing cross-project mirror) | read in step 1 |

Why a file first: the record is one small row per device, written once and read from any directory without opening a project store. Rules for the file:

- Created once, atomically (a complete temp file hard-linked into place, so two concurrent installs leave exactly one record and a crash never leaves a partial one).
- Never overwritten by install or upgrade. An unreadable or foreign file is reported (`invalid`) and left alone.
- Changed only by an explicit owner name (`register --name`), through an atomic write.

When the environment and owner-profile tables land, the record moves into a global `orchestrator` table with the same fields, and the file becomes its migration source (read once, never deleted by the migration).

## 4. Schema

### 4.1 orchestrator (schema version 1, implemented)

| Field | Type | Meaning |
|---|---|---|
| schemaVersion | 1 | record version |
| name | string | owner-chosen name, `cleo` (D11286) |
| nameSource | `default` \| `owner` | `owner` for every new record; `default` only before D11286 |
| mode | `local` | `nexus` once the cloud lease lands |
| deviceId | string | stable device id |
| hostname | string | host name at registration |
| platform | string | `process.platform` |
| registeredAt | ISO 8601 | first write |
| registeredBy | `install` \| `upgrade` \| `manual` | what first wrote it |
| updatedAt | ISO 8601 | last change |

Types: `packages/contracts/src/orchestrator.ts`. Logic: `packages/core/src/system/orchestrator.ts`.

Later fields (with the Nexus step): `leaseState` (none, held, member, deputy), `leaseEpoch`, `lastCheckInAt`.

### 4.2 environment (designed, not built)

One row per detected surface, superseded rather than overwritten:

| Field | Meaning |
|---|---|
| kind | `ide` (Orca, Zed, VS Code, T3 Code), `terminal`, or `harness` (Claude Code, Codex, Kimi, OpenCode) |
| name, version | what was found |
| connection | how the orchestrator reaches it (Orca orchestration, MCP, terminal) |
| detectedAt, lastSeenAt | detection and last confirmation |
| supersededBy | the row that replaced it, or null |

Detected at onboarding and refreshed on upgrade and on each orchestrator check-in.

### 4.3 owner_profile_fact (designed, not built)

`kind, value, source, observedAt, confidence, supersededBy`. Facts are stored, grown and superseded, never overwritten. The existing `nexus_user_profile` traits (`user_profile.json` export) are the seed; the orchestrator writes new facts through the same supersede rule.

### 4.4 office and office_event (designed, not built)

`office(scope, holder, designation, claim, duty, epoch)` with scope project, saga, epic, task, reviewer seat, deputy or orchestrator; `office_event` records designation, claim, release, duty samples, escalation and acknowledgement. Section 7 gives the rules.

All three later tables are syncing global tables: they need Gate A classification, row identity and sync write-invariant entries in the PR that adds them.

## 5. Onboarding on install and upgrade

- **Install.** The npm postinstall runs `bootstrapGlobalCleo`, whose step 5d registers the orchestrator (`trigger: install`). `cleo install-global` runs the same bootstrap.
- **Upgrade.** `cleo upgrade` (and `cleo self-update`, which runs it after the npm install) registers it (`trigger: upgrade`), so a device whose postinstall was skipped (for example by an npm allow-scripts policy) still gets a record. Dry runs report `would-create` and write nothing.
- **Idempotent.** A second install or upgrade leaves the record byte-for-byte unchanged. Registration failures are warnings; they never fail the install or the upgrade. In `cleo upgrade`, an invalid or foreign record and a thrown registration error are each a `skipped` `orchestrator_registration` step with the reason and a fix (move the bad file aside, then `cleo orchestrator register`), and the upgrade still succeeds.
- **Owner questions** (asked by an agent through the ask tool, never by the installer, which has no owner channel): the default duty thresholds, later. The name is already answered (D11286). Environment detection runs without asking.

## 6. Discovery: every project and every agent on the device

`cleo orchestrator status` works from any directory and returns:

- the record (or `registered: false` with `fix: cleo orchestrator register`), and `nameConfirmed`;
- this device (id, host name, platform);
- every project in the registry (`nexus_project_registry`: id, name, path, health, and whether it lives on another device);
- every active session on the device, from the cross-project `session_manifest` mirror, joined to project names. These are active session rows, not proof of a live agent: a session that was never ended still appears live, and agents that run no CLEO session (AgentMBX-only) are not seen yet; T15170-T15174 cover that discovery. The status output says so in `agentsNote` and its message.

It opens only the global store: no project store is opened, so it stays fast with many projects. Each part that cannot be read becomes a warning and the rest is still shown. The session manifest is a mirror (best effort); exact state stays in each project's `tasks_sessions`. AgentMBX presence (agents that run no CLEO session) joins this view through the AgentMBX link in a later step; AgentMBX stays the protocol and its code is not changed from CleoCode.

## 7. Caretaker duty

An office is held only when designation, claim and duty all hold (brief section 4.1):

- **Designation:** an owner grant (or a lead's grant inside its scope) with an epoch and an expiry. Reminders go out 7 days and 48 h before expiry. A lapse leaves the holder in place as "lapsed, holder retained, owner prompted"; it is never a vacancy.
- **Claim:** the agent accepts at that epoch. Succession offers, it never assigns; the prior designee is offered first and silence is a decline.
- **Duty:** the age of the oldest unacknowledged office item (for a task: progress and check-in recency) against a threshold. Idle with a growing backlog is failing, whatever the heartbeat says.

When no agent holds an office, the orchestrator holds it as caretaker: it reads and triages the office mail, offers the office to candidates (prior designee first), and never appoints anyone. At the same moment the owner gets an alert that needs acknowledgement. If the office is still unclaimed after 1 h, the alert climbs: desktop, then mbx to the orchestrator's owner channel, then the cleocode.dev hub or email. "Sent" is not "seen": only an acknowledgement stops the climb, in every mode including yolo.

## 8. Nexus lease hand-off

- Signed in to Nexus, the orchestrator requests the account's orchestrator lease (cleocode T14935, the same lease service as project leads under D054) and renews it on its heartbeat; `mode` becomes `nexus` and `leaseEpoch` is stored.
- One holder per account. Another device's orchestrator becomes a member (or a deputy if the owner names one) and keeps its local record; it acts as caretaker only for its own device's offices while the account holder's lease is live.
- The lease moves only by release, expiry with the holder's office in the lapsed state above, or an owner grant. The new holder's epoch is higher; carriers (AgentMBX included) refuse messages stamped with a stale epoch.
- Losing the cloud never hands authority to a local guess: an orchestrator that cannot reach Nexus keeps reading and triaging but makes no appointment, and its alerts still climb locally.
- Until T14935 lands, linked projects keep the local AgentMBX lease (D054); the orchestrator only reads it.

## 9. Package boundary

Logic in `packages/core` (`system/orchestrator.ts`, the bootstrap and upgrade steps), types in `packages/contracts` (`orchestrator.ts`), the CLI in `packages/cleo` (`cli/commands/orchestrator.ts`, dispatch only).

## 10. Steps

1. (T15166) This spec, the record, registration on install and upgrade, `cleo orchestrator status` and `register`.
2. Environment detection and the `environment` table.
3. Owner-profile facts with supersede semantics, seeded from `nexus_user_profile`.
4. The office record with designation, claim and duty, and the caretaker loop.
5. Acknowledged escalation that climbs.
6. The Nexus orchestrator lease and the cross-device agent directory.
