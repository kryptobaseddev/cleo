# Host-plugin contract, capability manifest and conformance

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are to be interpreted as described in RFC 2119.

- Status: proposed
- Contract version: 1
- Decision: D11306 (owner, staged). Epic T15450, task T15451.
- Inventory taken at commit `e7905a0ec` (v2026.12.15). Line numbers are for that commit.

## Goal

Define how any agent host plugs into CLEO: one versioned capability manifest per host, one typed contract per capability, and one conformance suite that every host adapter runs. The same project board, evidence, mailbox continuity, recovery and goal behaviour must hold on every supported host, and anything a host cannot do must be visible.

## Non-Goals

- No new agent harness. ADR-098 retired that plan.
- No second task list, mailbox, goal loop or scheduler.
- No change to the AgentMBX transport, the relay or the Nexus cloud interfaces (ADR-100).
- No code. The tasks in "Implementation tasks" build it.

## Definitions

| Term | Meaning |
|---|---|
| Host | A program CLEO integrates with. It has exactly one kind. |
| Harness | A host that runs the agent loop: OpenCode, Claude Code, Codex, Kimi, Antigravity, Pi. |
| Workbench | A host that launches and shows harnesses: Orca. T3 Code is provisionally here; T15457 classifies it from evidence. |
| Goal runtime | A host that runs a goal loop inside a harness: OpenCode-Goal (OCG, package `@cleocode/goal`, bins `cleo-goal` and `ocg`). |
| Host stack | The hosts one session runs in, outermost first, for example Orca, then Claude Code. |
| Adapter | CLEO's code for one host, in `packages/adapters`. |
| Port | The typed interface an adapter implements for one capability. |
| Reference adapter | An adapter that must pass first: OpenCode, Claude Code, Orca. |

## Ownership

| Record | Owner | Everyone else |
|---|---|---|
| Projects, tasks, claims, evidence, decisions, policy, handoffs, worker reports | CLEO | Reads and writes through the `cleo` CLI or `@cleocode/core`, never the store files |
| Mailboxes, personas, messages, receipts, lead records | AgentMBX (ADR-100) | CLEO reads through its AgentMBX client |
| Goal-loop execution: turns, budgets, verifier, run ledger | OCG (ADR-097) | CLEO drafts the contract, reads status, and re-checks the outcome |
| Conversation, UI, model choice, permissions, native trust | The host | CLEO never grants native trust and never reports it as granted |

Harness-local state is never authoritative.

## Inventory

### Reading the table

Each cell says what the code does today, not what the host could do.

- **Y**: a code path exists and is wired.
- **P**: partial. The note says what is missing.
- **D**: declared as data only. No CLEO code path runs for it.
- **N**: nothing in this repository.
- **n/a**: does not apply to this kind of host.

Y is not live proof. The project-hook profiles record no verified host version for any host (`verifiedVersions` is empty in every `projectDelivery` entry).

Columns: OC = OpenCode, Or = Orca, OCG = OpenCode-Goal, T3 = T3 Code, Pi = Pi (frozen, discovery only), CC = Claude Code, Cx = Codex, Ki = Kimi, AG = Antigravity. Paths are under `packages/`.

### Support by integration point

| # | Integration point | OC | Or | OCG | T3 | Pi | CC | Cx | Ki | AG |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Adapter manifest and detection | Y | N | N | N | Y | Y | Y | Y | N |
| 2 | Runtime adapter factory | Y | N | N | N | Y | Y | N | N | N |
| 3 | CAAMP provider profile | Y | N | N | N | Y | Y | Y | Y | Y |
| 4 | Instruction injection | Y | n/a | n/a | N | Y | Y | Y | Y | P |
| 5 | Agent-definition files | Y | n/a | n/a | N | P | Y | P | P | N |
| 6 | Skill install paths | Y | N | n/a | N | Y | Y | Y | Y | Y |
| 7 | MCP server config writer | Y | P | n/a | N | N | Y | Y | Y | Y |
| 8 | Heavy-command hook | Y | n/a | n/a | N | N | Y | P | P | N |
| 9 | Stop dispatcher | N | n/a | Y | N | N | Y | Y | N | N |
| 10 | Ask-enforce at turn end | P | n/a | n/a | N | N | Y | Y | P | N |
| 11 | Session end and subagent start | N | n/a | n/a | N | N | Y | N | N | N |
| 12 | Project hooks v1 | Y | n/a | n/a | N | N | Y | Y | N | N |
| 13 | Canonical event map (events) | Y (10) | n/a | n/a | N | D (10) | Y (14) | Y (4) | N (0) | N (0) |
| 14 | Native spawn adapter | P | n/a | n/a | N | P | Y | P | P | N |
| 15 | Lead tool strip | N | N | n/a | N | N | Y | N | N | N |
| 16 | Orca execution backend | Y | Y | n/a | N | N | Y | Y | N | N |
| 17 | Orca cockpit and Nexus plugins | n/a | Y | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| 18 | Session identity | N | P | n/a | N | N | Y | Y | P | N |
| 19 | Harness hint, status, setup choice | N | N | n/a | N | P | Y | N | N | N |
| 20 | Runtime provider detection | Y | N | n/a | N | N | Y | N | N | N |
| 21 | Ask-tool registry | Y | n/a | n/a | N | N | Y | Y | Y | Y |
| 22 | Context monitor, statusline, transport, task sync | N | N | n/a | N | N | Y | N | N | N |
| 23 | Transcript reading | N | N | n/a | N | N | Y | Y | N | N |
| 24 | Goal runtime install | Y | n/a | Y | N | N | Y | Y | N | N |
| 25 | Mailbox and persona identity | P | P | n/a | N | N | Y | P | P | N |
| 26 | Host presence | P | N | n/a | N | N | Y | P | P | N |
| 27 | Spawn prompt and worker policy | Y | Y | n/a | N | Y | Y | P | P | N |
| 28 | Briefing, handoff and resume | P | P | n/a | N | P | P | P | P | N |
| 29 | Local CLEO MCP server | N | N | n/a | N | N | N | N | N | N |
| 30 | Remote Nexus MCP | P | Y | n/a | N | N | P | P | P | N |
| 31 | Installed-CLI verification | N | N | n/a | N | N | Y | Y | Y | N |
| 32 | Process census | Y | N | n/a | N | N | Y | Y | Y | N |
| 33 | Provider smoke check | Y | N | n/a | N | Y | Y | Y | Y | N |
| 34 | Credential seeding for CLEO's own model calls | N | n/a | n/a | N | N | Y | Y | N | N |
| 35 | Pre-compact hook templates | Y | n/a | n/a | N | N | Y | N | N | N |

### Sources and gaps

1. `adapters/src/manifests.ts:33`, `core/src/adapters/discovery.ts:19`, `adapters/src/providers/<id>/manifest.json`.
2. `adapters/src/registry.ts:36`. The factory map holds Claude Code, OpenCode, Cursor and Pi. Codex and Kimi have adapter classes the map does not name.
3. `caamp/providers/registry.json`: Claude Code :5, Codex :204, OpenCode :388, Kimi :499, Antigravity :786, Pi :1867.
4. `caamp/src/core/instructions/injector.ts:789`, `core/src/injection.ts:246`. Antigravity names an instruction file but no CLEO instruction references.
5. `caamp/src/core/instructions/injector.ts:1114`, `caamp/src/core/registry/types.ts:165`. Only Claude Code and OpenCode have a project-level definition format. P hosts have a folder path only.
6. `caamp/src/core/skills/installer.ts:543`, with `pathSkills` and `pathProjectSkills` in the registry.
7. `caamp/src/core/mcp/installer.ts:108`. Orca gets servers from its plugin manifest instead (`adapters/orca-plugin/orca-plugin.json`). Pi declares none.
8. `adapters/src/providers/shared/heavy-command-hook-delivery.ts:77`, `cleo/src/cli/hook-entry.ts:99`. Codex needs a user-global file that init and upgrade never write. Kimi needs a manual entry in its global config. The separate pre-compact installer is row 35.
9. `cleo/src/cli/stop-dispatch-entry.ts:51`. T15415 adds Kimi. The OCG cell is the goal tick the dispatcher runs.
10. `cleo/src/cli/ask-enforce-entry.ts:44`. OpenCode and Kimi have an answer format but no installed hook. The generated OpenCode plugin (`heavy-command-hook-install.ts:1414` onward) handles tool events only, not `session.idle`.
11. `cleo/src/cli/stop-dispatch-entry.ts:61`, `cleo/src/cli/subagent-start-entry.ts:21`.
12. Install: `adapters/src/project-hook-delivery.ts`. Run: `cleo/src/cli/project-hook-entry.ts`, the `cleo hook run` entry an installed hook calls, and the `cleo hook check` entry (`cleo/src/cli/commands/hook.ts:136` and `:157`). Translation: `adapters/src/project-hook-native.ts:41`. Types: `contracts/src/project-hook-delivery.ts`.
13. `caamp/providers/hook-mappings.json`: Claude Code :219, Codex :320, OpenCode :347, Kimi :382, Pi :409, Antigravity :450.
14. `core/src/spawn/adapter-registry.ts:321`; `adapters/src/providers/claude-code/spawn.ts:184`, `opencode/spawn.ts:161`, `codex/spawn.ts:214`, `kimi/spawn.ts:142`, `pi/spawn.ts:83`. OpenCode and Pi ignore `options.env`, so their workers can act in the coordinator's session (T14306). Pi also cannot strip a lead's tools (row 15). Prompt enrichment is shared: `adapters/src/cant-context.ts:866` adds the CANT bundle, memory bridge and code context, and is called at `claude-code/spawn.ts:209`, `opencode/spawn.ts:171`, `codex/spawn.ts:225` and `kimi/spawn.ts:167`. Pi's adapter does not call it. Codex has spawn code, but its manifest says `supportsSpawn: false`, so it is never registered. Kimi's is a text-only REST call, not the CLI.
15. `leadToolStrip` is `enforced` at `claude-code/spawn.ts:161` and `unsupported` at `opencode/spawn.ts:137`, `codex/spawn.ts:185`, `kimi/spawn.ts:107`, `pi/spawn.ts:55`. The refusal is at `core/src/spawn/adapter-registry.ts:236`. The strip needs MCP isolation too: `adapters/src/providers/claude-code/lead-mcp.ts:803` (`prepareLeadMcp`) starts a Claude Code lead with a strict config that names only the lead runner and AgentMBX.
16. `adapters/src/orca-execution.ts:41`, `core/src/orchestrate/orca-execution.ts`, `core/src/orchestrate/orca-routing.ts`, `contracts/src/orca-execution.ts:323`. Kimi is refused at `adapters/src/orca-execution.ts:803` and `:1192`. A worker's MCP profile is written into its worktree for Claude Code (`claude-code/lead-mcp.ts:934`) and Codex (`writeCodexWorktreeMcp` in `codex/spawn.ts`), chosen at `adapters/src/orca-execution.ts:290`. An OpenCode worker loads every configured server (T15099). Orca itself cannot strip a lead's tools (`orca-execution.ts:252`).
17. `adapters/orca-plugin/orca-plugin.json`, `adapters/orca-nexus/orca-plugin.json`.
18. `core/src/sessions/terminal-identity.ts:125` (environment keys) and `:242` (process names). OpenCode is left out on purpose: one server process hosts many sessions. Kimi binds by process only. An Orca worker binds through its worktree.
19. `core/src/orchestration/harness-hint.ts:46`, `core/src/status/index.ts:99`, `core/src/setup/sections/harness.ts:56`. Status and setup know only Pi and Claude Code.
20. `core/src/metrics/provider-detection.ts:46`.
21. `caamp/src/core/registry/providers.ts:888`.
22. `adapters/src/providers/claude-code/context-monitor.ts`, `statusline.ts`, `transport.ts`, `task-sync.ts`.
23. `adapters/src/providers/claude-code/hooks.ts:422`, `codex/hooks.ts:117`.
24. `core/src/goal/runtime.ts:46` and `:328`. Kimi returns `E_NOT_IMPLEMENTED` at `:342`.
25. `core/src/orchestrate/agentmbx.ts:684` accepts any holder CLI name. The lead seat is Claude only (`core/src/orchestrate/lead.ts:68`). P: the name passes through, but no per-host claim or resume test exists here. Orca contributes the AgentMBX MCP server.
26. `core/src/cloud/nexus-host-presence.ts:83` and `:404`. The harness is a free string taken from AgentMBX. P has the same limit as row 25.
27. `core/src/orchestration/spawn-prompt.ts:1750`, `core/src/orchestrate/spawn-ops.ts:716`. The text is host-neutral. P hosts have no working native launch path.
28. `core/src/sessions/briefing.ts:413`, `handoff.ts:173`, `resume-board.ts:1719`. Any host with a shell can run them. P: no host has a CLEO hook that delivers them at session start.
29. `runtime/src/gateway/mcp/server.ts:261`. No non-test caller starts it. ADR-098 leaves wiring it to the owner.
30. `core/src/cloud/nexus-agents.ts:168`, `core/src/cloud/nexus-harness-token.ts`, `adapters/orca-nexus/orca-plugin.json`. P: reachable through the CLI, with no per-host setup here.
31. `cleo-os/src/harnesses/provider-verification.ts:60`, types at `contracts/src/capabilities.ts:112`. The runner sits in a package ADR-098 deletes.
32. `core/src/doctor/system-health.ts:388`.
33. `cleo/src/dispatch/domains/admin/smoke-provider.ts:42`.
34. `core/src/llm/credential-seeders/claude-code-seeder.ts`, `codex-cli-seeder.ts`. This serves CLEO's own model calls and is not a host capability.
35. `adapters/src/providers/shared/hook-template-installer.ts:215`, called at `claude-code/install.ts:347` and `opencode/install.ts:177`. It copies a shell shim and the shared core script; each installer then registers the shim, in `.claude/settings.local.json` or in a generated `.opencode/plugins/cleo-precompact.js`. It also serves Cursor and Gemini CLI. Pi has a README and no shim.
36. `adapters/src/providers/shared/signing-env.ts:36`, `:73` and `:138`. CC, Cx and Orca use it directly; OC, Cx, frozen Pi and the out-of-scope Gemini adapter reach it through `adapters/src/providers/shared/cli-spawn.ts:16`. It strips signing secrets and holds a POSIX child before exec until broker registration. This supports the spawn security boundary, not a claim of native host trust.
37. `adapters/src/providers/claude-code/lead-session.ts:111`, `:156` and `:214`. CC only. It builds the lead's session-cleanup hooks and tool-restricted argv and runs the interactive lead lifecycle, supporting rows 14, 15 and 18.
38. `adapters/src/providers/claude-code/suite-reaper.ts:52`. CC only. It reaps the recorded process suite through systemd or a guarded process group. This is containment cleanup, not proof of portable `exact-stop`.
39. `caamp/src/core/agents/agent-definitions.ts:147`, `:243` and `:294`. CC and OC. It parses the canonical `.cant` definition, refuses a lead definition the target format cannot constrain, and renders the provider file; this is the implementation behind row 5.
40. `caamp/src/core/harness/index.ts:65`, `:175`, `:334` and `:437`. Frozen Pi has the only concrete `Harness`; the generic skill install/remove paths dispatch across registry providers. Generic delivery is not a native-harness conformance result.
41. `core/src/system/global-delivery.ts:222`, `:342` and `:438`. All CAAMP registry providers, plus the legacy OC and Kimi skill directories. It audits and repairs the global hub, instruction blocks and skill links. This proves installation health only, not runtime hook or mailbox behavior.

T3 Code has no integration in this repository. The only mention is a source citation at `caamp/src/core/registry/providers.ts:936`.

### What the inventory shows

1. **Capability facts live in several places and disagree.** The adapter manifest, the adapter class, the CAAMP registry and at least five hardcoded provider lists each answer "what can this host do". Codex spawn is `false` in its manifest and `true` in the registry.
2. **Booleans hide partial support.** `supportsHooks: true` covers both 14 events and 4.
3. **Workbenches do not fit.** Orca is not a provider, so no manifest describes it.
4. **Nothing runs the same behaviour test on two hosts.**

## Requirements

### Capability manifest

**REQ-001.** The CAAMP registry, `packages/caamp/providers/registry.json`, is the single authored source of host capabilities. Every host MUST have exactly one manifest, and every manifest MUST be generated from that file. No capability table is written by hand anywhere else.

- The registry gains one top-level `hosts` section, keyed by host id. It holds only what `providers` does not: kind, lifecycle, tested versions, and what CLEO has wired for each capability, plus detection for a host with no `providers` entry. It covers hosts that are not providers (Orca, OpenCode-Goal, T3 Code), which MUST NOT be added to `providers`, because CAAMP installs into those.
- `providers` says what the host can do. `hosts` says what CLEO has wired. The generator MUST fail when `hosts` declares spawn, parallel spawn, hooks, skills or an instruction file that the same id's `providers` entry does not support. The reverse, a host feature CLEO has not wired, is a valid gap and needs a `reason`.
- `packages/contracts/src/host-plugin/bundled.ts` is the generated output, so readers need neither CAAMP nor adapter code. It MUST carry a generated-file header and MUST NOT be edited by hand. CI MUST fail when regenerating it changes the file. The pattern is `caamp/scripts/generate-hook-types.ts`.
- T15452 delivers the `hosts` section, the generator and the drift check. T14306 AC3 extends the same generator to each adapter's `manifest.json`. The hardcoded provider lists then read the generated manifests.
- A test that compares a hand-written `bundled.ts` with the registry does not meet this requirement: it leaves two authored copies.

**REQ-002.** The manifest is data and MUST parse without loading adapter code.

```ts
type HostKind = 'harness' | 'workbench' | 'goal-runtime';

type HostCapabilityId =
  | 'tasks' | 'evidence' | 'goals' | 'identity' | 'presence'
  | 'hooks' | 'spawn' | 'resume' | 'context';

interface HostManifest {
  schema: 'cleo.host-manifest/v1';
  hostId: string;                       // the CAAMP provider id where one exists
  kind: HostKind;
  lifecycle: 'active' | 'frozen' | 'discovery';
  lifecycleReason?: string;             // required unless active
  adapterVersion: string;
  testedHostVersions: string | null;    // semver range; null means none tested
  detection: DetectionPattern[];        // existing contract type
  capabilities: Record<HostCapabilityId, HostCapabilityDeclaration>;
}

interface HostCapabilityDeclaration {
  contracts: number[];                  // major versions implemented; [] means none
  features: string[];                   // from the closed list for that capability
  reason?: string;                      // required when contracts is [] or a feature is missing
  fallback?: string;                    // what CLEO does instead
  task?: string;                        // the task that would close the gap
}
```

**REQ-003.** All nine capabilities MUST be present in every manifest. A missing key is a schema error, so a gap cannot be left out by accident.

**REQ-004.** Feature names are a closed list per capability, defined in the contracts package. An unknown feature in a CLEO-bundled manifest is a schema error.

**REQ-005.** Versions work at two levels.
- The `schema` major changes when the manifest shape breaks. A reader MUST refuse a major it does not know, and MUST ignore unknown optional fields within a known major.
- Each capability has its own integer contract version. An additive optional feature does not raise it. A changed meaning or a new required behaviour does.
- CLEO MUST support the current and the previous contract version of a capability for at least one stable release after a raise.

**REQ-006.** A host is `active`, `frozen` or `discovery`. A frozen or discovery host is listed and detected, and is never selected or installed into by this contract.
- Pi MUST be `frozen`, with ADR-098 as the reason. Its spawn declaration records the code as it is and MUST NOT list `lead-tool-strip` or `distinct-worker-session` (rows 14 and 15).
- Antigravity and T3 Code start as `discovery`. T15457 makes one `active` when it has a working adapter.

This manifest describes hosts. The product capability inventory in T15399 describes CLEO's own surface. They are different documents and MUST keep different names.

### Negotiation

**REQ-007.** Negotiation is a pure function in core over the manifest, CLEO's supported contract versions and the adapter's probe results. It MUST NOT read a host id to decide a state.

**REQ-008.** It MUST return one state per capability:

| State | When | CLEO's behaviour |
|---|---|---|
| `ready` | A common contract version exists, the probe passed on a tested host version, and no feature is missing | Use it |
| `degraded` | A common version exists and the probe passed, but a feature is missing | Use the rest, apply the declared fallback, report the gap |
| `unavailable` | `lifecycle` is `frozen` or `discovery`, `contracts` is empty, no common version exists, the host is absent, or the capability's probe failed | Do not call the port. Refuse a request that needs it with `E_HOST_CAPABILITY_UNAVAILABLE` |
| `unverified` | Declared, but the probe did not run, or the host version is outside the tested range | Treat as `degraded` for ordinary use and as `unavailable` for a safety feature |

When several rows match, the first match in this order wins: unavailable, unverified, degraded, ready. So all nine capabilities of a frozen or discovery host are `unavailable`, whatever its manifest declares.

**REQ-009.** Safety features fail closed. They are `lead-tool-strip`, `distinct-worker-session` and `exact-stop`. An operation that needs one MUST be refused unless the state is `ready` or the feature is present in a `degraded` result.

**REQ-010.** The chosen version is the highest one both sides support. There is no silent downgrade of behaviour: a lower version appears in the result.

```ts
interface HostNegotiation {
  hostId: string;
  hostVersion: string | null;
  capabilities: Record<HostCapabilityId, {
    state: 'ready' | 'degraded' | 'unavailable' | 'unverified';
    contract: number | null;
    missing: string[];
    reason: string | null;              // required unless ready
    fallback: string | null;
    fix: string | null;                 // a runnable command where one exists
  }>;
  probedAt: string;
}
```

**REQ-011.** Degraded capabilities MUST be visible in three places: one CLI report for the current host, one short briefing line when a capability the current task needs is not ready, and the error of any refused operation. T15452 picks the CLI surface. A capability MUST NOT be reported as working because a config file exists.

**REQ-012.** Negotiation runs at session attach and is cached under the host version, manifest digest and CLEO version. It MUST NOT add a host process launch to ordinary reads.

### Host stack

**REQ-013.** A session MAY run in several hosts. CLEO MUST negotiate each layer separately and MUST NOT merge their manifests.

**REQ-014.** Each capability has one provider in the stack:

| Capability | Provider in the stack |
|---|---|
| hooks, context, identity | The harness |
| spawn, stop | The workbench when its spawn state is `ready` or `degraded`, else the harness |
| goals | The goal runtime, delivered through the harness's hook |
| presence | AgentMBX first, then the workbench as extra detail |
| evidence | Each layer, for the receipts it produces: worker reports from the layer that spawned, hook runs from the harness, goal outcomes from the goal runtime. CLEO validates them all |
| tasks, resume | CLEO, reached by whichever layer has a shell |

An explicit workbench choice MUST NOT fall back to a native launch after an unknown start (T14460).

### Capability contracts

All types live in `packages/contracts/src/host-plugin/`. Existing contracts are reused by name, not redefined.

**REQ-015.** The adapter object is:

```ts
interface HostPlugin {
  readonly manifest: HostManifest;
  probe(ctx: HostProbeContext): Promise<HostProbeResult>;
  readonly ports: Partial<HostPorts>;   // one key per declared capability
}

interface HostPorts {
  tasks: HostTasksPort;
  evidence: HostEvidencePort;
  goals: HostGoalsPort;
  identity: HostIdentityPort;
  presence: HostPresencePort;
  hooks: HostHooksPort;
  spawn: HostSpawnPort;
  resume: HostResumePort;
  context: HostContextPort;
}
```

A capability with a non-empty `contracts` list MUST have a port, and a port MUST have a declaration. The optional methods `render`, `usage` and `transcript` MUST be present exactly when `board-view`, `usage` and `transcript` are declared. This object wraps `CLEOProviderAdapter` (`contracts/src/adapter.ts:53`) during migration and replaces it once every adapter has moved.

#### Probe

```ts
interface HostProbeContext {
  projectRoot: string;
  env: Readonly<Record<string, string | undefined>>;  // passed in, never read from the process
  timeoutMs: number;                                  // limit for the whole probe
}

interface HostProbeResult {
  hostPresent: boolean;
  hostVersion: string | null;           // null when the host does not report one
  versionTested: boolean;               // hostVersion is inside manifest.testedHostVersions
  probedAt: string;                     // ISO 8601
  capabilities: Partial<Record<HostCapabilityId, HostCapabilityProbe>>;  // a missing key means not run
}

interface HostCapabilityProbe {
  status: 'passed' | 'failed';
  reason?: string;                      // required when failed
}
```

- `probe` is read-only and is not a port method. It has no refusal: a failure is a result, so it is recorded in the capability's entry.
- A probe that runs out of time returns what it has. Capabilities it did not reach have no key and negotiate as `unverified`.
- `versionTested` MUST be `false` when `hostVersion` or `testedHostVersions` is null.

#### Results and refusals

**REQ-031.** Every port method MUST return `HostResult<T>`, directly or in a promise. It is `EngineResult<T>` (`contracts/src/engine-result.ts:96`) with a closed set of refusal codes and a required fix, and is assignable to it.

```ts
type HostResult<T> = EngineSuccess<T> | HostFailure;

interface HostFailure {
  readonly success: false;
  readonly error: HostRefusal;
}

interface HostRefusal extends EngineErrorPayload {
  code: HostRefusalCode;
  fix: string;                          // a runnable command where one exists
  nativeCode?: string;                  // the host's or wrapped client's own code, such as E_ORCA_CONTEXT
}

type HostRefusalCode =
  | 'E_HOST_CAPABILITY_UNAVAILABLE'
  | 'E_HOST_FEATURE_MISSING'
  | 'E_HOST_INPUT_INVALID'
  | 'E_HOST_UNREACHABLE'
  | 'E_HOST_TIMEOUT'
  | 'E_HOST_PROTOCOL'
  | 'E_HOST_OPERATION_FAILED'
  | 'E_HOST_ADMISSION_MISMATCH'
  | 'E_HOST_ADAPTER_FAULT'
  | 'E_SESSION_AMBIGUOUS'
  | 'E_LEAD_TOOLS_UNSTRIPPED';
```

| Code | Raised when | Raised by |
|---|---|---|
| `E_HOST_CAPABILITY_UNAVAILABLE` | The negotiated state is `unavailable`, or `unverified` for a safety feature | Core, before it calls the port |
| `E_HOST_FEATURE_MISSING` | The call needs a feature the manifest does not declare | Core or any method |
| `E_HOST_INPUT_INVALID` | An argument or native payload fails its schema | Any method |
| `E_HOST_UNREACHABLE` | The host, its binary or its server is not there | Any method |
| `E_HOST_TIMEOUT` | The host did not answer in time, and nothing was changed | Any method |
| `E_HOST_PROTOCOL` | The host answered with an unknown schema version or an unreadable reply | Any method |
| `E_HOST_OPERATION_FAILED` | The host understood the call and reported failure | Any method |
| `E_HOST_ADMISSION_MISMATCH` | The admission does not match the request | `spawn.start` |
| `E_HOST_ADAPTER_FAULT` | The method threw | Core, which wraps the call |
| `E_SESSION_AMBIGUOUS` (existing) | Two agents cannot be told apart | `identity.resolve` |
| `E_LEAD_TOOLS_UNSTRIPPED` (existing) | A lead would keep a denied tool. It is used instead of the two codes at the top of this table | Core or `spawn.preflight` |

**REQ-032.** These rules decide between a result and a refusal:

- A method MUST NOT throw. New codes are added to `contracts/src/exit-codes.ts` next to the existing ones.
- `null` in a success means "there is none". It never means "could not find out"; that is a refusal.
- A state the success type already names, such as `conflict` in `ProjectHookDeliveryResult`, is a success with that state.
- An unknown spawn outcome is never a refusal. A refusal from `spawn.start` proves that no process started. When that is not proven, `start` MUST succeed with `state: 'uncertain'`, and core MUST treat a throw from `start` or `stop` the same way.

#### 1. Tasks

```ts
interface HostTasksPort {
  /** How this host reaches CLEO: the shell CLI, MCP, or both. */
  access(): Promise<HostResult<{ route: 'cli' | 'mcp' | 'both'; cleoVersion: string }>>;
  /** Show the board in the host. Display only. */
  render?(view: ResumeSummary): Promise<HostResult<null>>;
}
```

- Features: `cli`, `mcp`, `board-view`.
- The host MUST read and write tasks only through CLEO operations. A host-side todo list is display state and never changes a CLEO task.
- Operation parity between CLI, local MCP and Nexus MCP belongs to T15436. This port cites that matrix and does not repeat it.

#### 2. Evidence

```ts
interface HostEvidencePort {
  /** Receipts the host can prove. Claims, never verdicts. */
  collect(ref: HostRunRef): Promise<HostResult<HostReceipt[]>>;
}

/** One host run, bound to the CLEO task and session it worked for. */
interface HostRunRef {
  hostId: string;
  taskId: string;
  sessionId: string;                    // the CLEO session
  nativeRef: string;                    // dispatch id, hook receipt id or run id
}

interface HostReceipt extends HostRunRef {
  kind: 'worker-report' | 'hook-run' | 'goal-outcome';
  original: string;                     // the exact text CLEO hashes and keeps; at most 65,536 bytes
  sha256: string;                       // digest of the UTF-8 bytes of original
  observedAt: string;                   // ISO 8601
}
```

- Features: `worker-report`, `hook-receipt`, `goal-outcome`.
- An empty list means the run produced no receipt.
- A receipt MUST carry the host, task, CLEO session and native reference of the `HostRunRef` it was collected for. CLEO MUST reject a receipt whose digest or identity does not match, and MUST accept a repeat of the same receipt once.
- A receipt never satisfies a gate by itself. CLEO's evidence validators decide.

#### 3. Goals

```ts
interface HostGoalsPort {
  install(projectRoot: string, opts: { dryRun: boolean }): Promise<HostResult<GoalRuntimeInstall>>;
  status(projectRoot: string): Promise<HostResult<GoalRuntimeStatus>>;
  /** The command the user or agent runs in this host to start a drafted goal. Null when it has none. */
  startCommand(contractPath: string): HostResult<string | null>;
}
```

- Features: `install`, `status`, `turn-end-tick`, `continuation`.
- OCG runs the loop. CLEO MUST NOT continue a turn, judge a goal or count a budget.
- CLEO reads only OCG's versioned JSON, never its files, and refuses an unknown schema version (ADR-097).
- T13875 adds the harness name and capability list to `GoalRuntimeStatus`. Those values MUST match the manifest's feature names.

#### 4. Mailbox and persona identity

```ts
interface HostIdentityPort {
  /** The native conversation this process belongs to. Null when it is not inside this host. */
  resolve(env: Readonly<Record<string, string | undefined>>): Promise<HostResult<HostSessionRef | null>>;
}

interface HostSessionRef {
  hostId: string;
  nativeSessionId: string | null;       // never logged, never sent off the machine
  stability: 'resumable' | 'stable' | 'process';
  agentKey: string | null;              // tells apart agents sharing one native session
}
```

- Features: `native-session-id`, `resumable-id`, `subagent-key`, `mailbox-claim`.
- CLEO binds one CLEO session to one `HostSessionRef`. AgentMBX binds a persona to a holder. CLEO stores the mailbox name as a reference only.
- When the host cannot tell two agents apart, `resolve` MUST refuse with `E_SESSION_AMBIGUOUS`, and the fix names an explicit session id. It MUST NOT guess the newest session.
- A process id alone is `process` stability and MUST NOT revive a session after that process ends.

#### 5. Presence

```ts
interface HostPresencePort {
  list(projectRoot: string): Promise<HostResult<HostPresence[]>>;
}

interface HostPresence {
  mailbox: string | null;
  hostId: string;
  state: 'working' | 'idle' | 'gone' | 'unknown';
  observedAt: string;
  taskId: string | null;                // from the CLEO claim, never from the host
}
```

- Features: `live-state`, `last-activity`.
- Presence is an expiring observation. It MUST NOT release a claim, close a task or prove a worker stopped.
- Only name, harness and status may leave the machine, as today.

#### 6. Hooks

```ts
interface HostHooksPort {
  sync(opts: { projectRoot: string; mode: 'preview' | 'apply' | 'remove' }):
    Promise<HostResult<ProjectHookDeliveryResult>>;
  /** Translate one native event. Null means CLEO does not handle it. */
  decode(native: HostNativeHookInput): HostResult<HostHookEvent | null>;
  /** Translate CLEO's answer to that event into the host's protocol. */
  encode(event: HostHookEvent, answer: HostHookAnswer): HostResult<ProjectHookNativeResult>;
}

interface HostNativeHookInput {
  event: string;                        // the canonical event the installed entry was registered for
  cwd: string;                          // used when the payload names no directory
  payload: HookJsonValue;               // the host's parsed input
}

interface HostHookEvent {
  request: ProjectHookNativeRequest;    // existing: host, directory, events, tool input, native session
  agentKey: string | null;              // as in HostSessionRef
  continuation: boolean;                // this turn was already continued by a block
  lastMessage: string | null;           // turn end only; private, never stored
}

type HostHookAnswer =
  | { action: 'allow' }
  | { action: 'block'; reason: string }
  | { action: 'rewrite'; input: HookJsonValue }
  | { action: 'context'; text: string };
```

- Features: `session-start`, `prompt-submit`, `pre-tool`, `pre-tool-rewrite`, `post-tool`, `turn-end`, `turn-end-block`, `session-end`, `subagent-start`, `pre-compact`.
- Event names map to the CAAMP canonical events. The adapter translates; CLEO's handlers hold the meaning. Core, not the adapter, resolves the checkout and its git directory from `request.cwd`.
- `encode` takes the event because hosts format the same answer differently per event. An answer the host cannot express for that event is `E_HOST_FEATURE_MISSING`.
- There MUST be one CLEO turn-end entry per host, in this order: goal tick, then ask-enforce. Turn end MUST NOT end the CLEO session.
- Hooks fail open for a CLEO error, including a refusal from `decode` or `encode`, and MUST answer within the host's timeout. CLEO MUST NOT block a turn end when `continuation` is true.
- `sync` MUST keep foreign entries byte-identical, MUST NOT write user-global config unless the user ran an explicit command, and MUST report native trust as unverified.

#### 7. Spawn

```ts
interface HostSpawnPort {
  /** Check everything that can refuse, without starting a process. */
  preflight(req: HostSpawnRequest): Promise<HostResult<HostSpawnAdmission>>;
  start(req: HostSpawnRequest, admission: HostSpawnAdmission): Promise<HostResult<HostAttempt>>;
  observe(attempt: HostAttempt): Promise<HostResult<HostAttempt>>;
  stop(attempt: HostAttempt): Promise<HostResult<HostAttempt>>;
}

interface HostSpawnRequest {
  context: SpawnContext;                // existing contract: task, prompt, worker session
  role: 'worker' | 'lead';
  worktreePath: string;                 // the CLEO worktree; the host never makes its own
  workerSessionId: string;
  attemptId: string;                    // idempotency key, stored before start
}

/** Proof that preflight passed for exactly this request. A refusal is a HostRefusal, not a field here. */
interface HostSpawnAdmission {
  hostId: string;
  attemptId: string;
  taskId: string;
  role: 'worker' | 'lead';
  worktreePath: string;
  workerSessionId: string;
  promptSha256: string;                 // digest of context.prompt
  warnings: string[];                   // gaps that do not refuse, such as an MCP profile not applied
}

interface HostAttempt {
  attemptId: string;
  nativeRef: string | null;
  state: 'starting' | 'running' | 'stopped' | 'failed' | 'uncertain';
  lastError: string | null;
}
```

- Features: `distinct-worker-session`, `lead-tool-strip`, `exact-stop`, `observe`, `mcp-profile`, `model-choice`, `parallel`.
- `start` MUST compare every shared field and the prompt digest with the request, and refuse a difference with `E_HOST_ADMISSION_MISMATCH`.
- A refusal from `observe` leaves the stored attempt unchanged. A stop that is not proven succeeds with `uncertain`.
- CLEO MUST store the attempt before `start`. A timeout or lost reply is `uncertain`, keeps the claim, and MUST NOT permit a second editor on the task.
- The worker MUST run as `workerSessionId`, never as its coordinator.
- A text-only model call is not a spawn.
- The Orca adapter wraps `OrcaExecutionAdapter` and its stored attempt. It does not replace them.

#### 8. Resume and handoff

```ts
interface HostResumePort {
  /** Put CLEO's resume text in front of a new or resumed conversation. */
  deliver(ref: HostSessionRef, text: string): Promise<HostResult<{ delivered: boolean; via: string }>>;
}
```

- Features: `auto-deliver`, `after-compact`.
- CLEO builds the text from its own store plus AgentMBX receipts, in the order ADR-100 section 2.7 sets. The host adds nothing to it.
- `delivered` is false when the host accepted the text and did not confirm it reached the conversation. A host that did not accept it refuses.
- With no automatic delivery, the fallback is the instruction file telling the agent to run `cleo briefing`. That is `degraded`, not `ready`.
- A handoff MUST work between two different hosts.

#### 9. Context

```ts
interface HostContextPort {
  syncInstructions(projectRoot: string, mode: 'preview' | 'apply'): Promise<HostResult<HostContextSync>>;
  usage?(ref: HostSessionRef):
    Promise<HostResult<{ usedTokens: number; limitTokens: number } | null>>;
  transcript?(ref: HostSessionRef): Promise<HostResult<string | null>>;
}

interface HostContextSync {
  state: 'planned' | 'current' | 'updated' | 'conflict';  // conflict: a managed block was changed by hand
  files: string[];                      // paths under the project root that differ or were written
  diagnostics: string[];                // no file contents
  nativeTrust: 'unverified';            // CLEO never reports host trust as granted
}
```

- Features: `instruction-file`, `reference-expansion`, `skills`, `agent-definitions`, `usage`, `transcript`.
- CAAMP owns managed blocks and skill files. Text outside a managed block MUST stay unchanged.
- `reference-expansion` means the host was observed to load an `@path` line. Without it, the managed block MUST be self-contained.
- A transcript is private, local and untrusted input. It is never evidence.

### Adapter boundary

**REQ-016.** State belongs on one side:

| Must be durable in CLEO | Stays in the host |
|---|---|
| Task, claim, acceptance and evidence | Todo lists, plan mode, checkboxes |
| CLEO session, and its binding to a native session (as a hash where it is stored) | The conversation, transcript and native session store |
| Spawn attempt, worker report and their digests | Terminals, panes, dispatch queues, process handles |
| Owner questions and answers | The ask dialog |
| Handoff and resume state | Compaction summaries |
| Policy: worker rules, admission, lead rules | Permission prompts, sandbox and native trust |
| Hook delivery receipt | The hook config file |
| Goal contract link, outcome receipt and evidence | Goal run ledger, budget and verifier state (OCG) |
| Mailbox name as a reference | Mail, personas and receipts (AgentMBX) |

**REQ-017.** The recovery test for the boundary: delete all host-local state, start a different supported host in the same project, and nothing on the left is lost.

**REQ-018.** Adapter code lives in `packages/adapters`. Shared types live in `packages/contracts`. Negotiation and policy live in `packages/core`, which MUST NOT branch on a host id where a capability answers the question. CLI handlers stay thin.

**REQ-019.** An adapter MUST NOT open a CLEO store, cache CLEO records past one call, or write a secret or native session id to a log, receipt or report.

### Conformance suite

**REQ-020.** There is one suite: `packages/adapters/src/conformance/`. It takes a `HostPlugin` and a host fixture and MUST NOT branch on the host id. Host differences come only from the manifest and the fixture.

**REQ-021.** Fixtures:

| Fixture | Contents |
|---|---|
| Project | A temporary git repository with its own CLEO home, one epic, three tasks with a dependency, and two registered sessions |
| Host | A scripted fake of the host's real boundary: a stub binary, a recorded CLI reply set or a native event payload, each labelled with the host version it was recorded from |
| Mailbox | A scripted AgentMBX runner injected through the existing client seam |
| Goal runtime | A stub `cleo-goal` that prints the versioned JSON |
| Broken adapters | Deliberate faults that prove the suite can fail |

Fixtures MUST NOT use a real home directory, credential or network. Temporary directories come from CLEO's scratch API. The Orca fixture reuses `adapters/src/__tests__/orca-execution-fixture.ts`.

**REQ-022.** Scenarios:

| Id | Capability | Must hold |
|---|---|---|
| C-01 | manifest | The manifest parses, lists all nine capabilities, equals the output generated from the CAAMP registry, and each declaration has its port |
| C-02 | negotiation | Every state in REQ-008 is reached with the right reason, and an unknown contract major gives `unavailable` |
| C-03 | tasks | Work started on host A shows the same board, claim and dependencies on host B |
| C-04 | tasks | A host-side "done" leaves the CLEO task open |
| C-05 | evidence | A valid receipt is stored once. A wrong digest, task or session is refused |
| C-06 | goals | Draft, status and close round-trip. An unproven outcome does not complete the task |
| C-07 | goals | One turn end triggers at most one goal tick |
| C-08 | identity | Two agents on one host get different sessions, or a refusal with a fix |
| C-09 | identity | A resumed conversation gets its own session back, and a new one never does |
| C-10 | identity | The mailbox reference survives a move from host A to host B |
| C-11 | presence | An expired observation reads `unknown` and releases no claim |
| C-12 | hooks | Each declared event decodes, and each answer encodes to the host's documented format |
| C-13 | hooks | Sync, repeat sync and remove leave foreign config byte-identical |
| C-14 | hooks | A CLEO crash or timeout lets the host continue |
| C-15 | spawn | The worker runs in its own CLEO session and in the CLEO worktree |
| C-16 | spawn | A lead launch strips the denied tools or is refused before any process starts |
| C-17 | spawn | A lost start reply gives `uncertain`, keeps the claim and blocks a second launch |
| C-18 | resume | After host state is deleted, another host recovers task, claim, evidence, next step and handoff |
| C-19 | context | Instructions arrive once, user text is unchanged, and missing expansion is reported |
| C-20 | visibility | Every state other than `ready` appears in the report with a reason, and every refusal carries a listed code and a fix |

**REQ-023.** Required scenarios depend on the host's kind and lifecycle:

- Every host, including a frozen or discovery one: C-01, C-02 and C-20. For a frozen or discovery host, every other scenario checks the refusal.
- An active harness: also C-03, C-04, C-05, C-08, C-10 and C-18.
- An active workbench: the same set, run with a fake harness inside it.
- An active goal runtime: also C-05 (its `goal-outcome` receipt), C-06 and C-07.

Any other scenario runs when its capability is declared. When it is not declared, or the host is not active, the suite MUST instead check that the call is refused with a reason. No scenario is silently skipped.

**REQ-024.** Each host has a checked-in expected report at `packages/adapters/src/conformance/expected/<host>.json`. It holds each capability's state and missing features, and each scenario's result: `pass` or `refused-as-declared`. A run that differs in either direction fails. A capability can therefore get worse only in a pull request that shows it.

**REQ-025.** The suite has three tiers:

| Tier | Runs | Proves | Does not prove |
|---|---|---|---|
| Contract | Every selected pull request, no credentials | CLEO and the adapter behave correctly at the recorded boundary | That today's host still behaves as recorded |
| Installed | Opt-in, on a machine with the host binary, no model call | Version, detection, hook file load and argument grammar | Model behaviour |
| Live | Opt-in, by a person or a pilot task, with credentials | A real session on a named host version | Other versions |

Only an installed or live run may widen `testedHostVersions`. Results use the existing `ProviderCapabilityAssessment` evidence shape. The runner in `cleo-os` (row 31) MUST move before ADR-098 deletes that package. Live goal pilots stay in T13822.

### Running it in CI

**REQ-026.** Each host gets one file, `packages/adapters/src/conformance/__tests__/<host>.conformance.test.ts`. It loads the adapter and fixture and calls the suite, so a failure names the host.

**REQ-027.** The files run in the existing sharded `Unit Tests` job through the root vitest config. There is no new workflow job and no new runner entry in gate 43. This keeps the open-PR and job limits as they are.

**REQ-028.** A change in `packages/contracts`, `packages/core`, `packages/caamp` or `packages/adapters` MUST select these files. T15453 proves this with `scripts/ci-affected-test-projects.mjs` and does not assume it.

**REQ-029.** A second-wave host starts with an honest manifest and expected report. CI passes when the declared gaps are real and refused correctly. "Passes conformance" and "fully supported" are different statements, and the report shows both.

**REQ-030.** The broken-adapter tests run beside the suite. Each of these MUST fail it: a worker running as its coordinator, a lead that keeps its tools, a host-local completion, and a degraded capability reported as `ready`.

## Expected starting states

This table is the plan's starting point, not a test result. T15453 replaces it with the expected reports.

| Host | Kind and lifecycle | Starting position |
|---|---|---|
| Claude Code | harness | Most capabilities present. `auto-deliver` is missing from resume |
| OpenCode | harness | Hooks and spawn degraded. Identity unavailable until two sessions in one server can be told apart |
| Orca | workbench | Spawn present for Claude Code, Codex and OpenCode. Hooks, context and identity come from the harness inside it |
| OpenCode-Goal | goal runtime | Goals, and evidence for `goal-outcome` only. The other seven capabilities are unavailable |
| Codex | harness | Four hook events. Native spawn unavailable until its manifest and code agree |
| Kimi | harness | Identity by process only. Hooks need manual setup. Spawn unavailable |
| Antigravity | harness, discovery | Registry data only. Everything unavailable |
| T3 Code | to be classified, discovery | No integration. Everything unavailable |
| Pi | harness, frozen | Frozen under ADR-098. Everything unavailable, including its partial spawn |

## Implementation tasks

| Task | Delivers | Waits for |
|---|---|---|
| T15452 | Contracts, the registry `hosts` section, its generator and drift check, negotiation function and report | |
| T15453 | Conformance suite, fixtures and expected reports | T15452 |
| T15454 | OpenCode adapter, with OpenCode-Goal as its goal runtime | T15453 |
| T15455 | Claude Code adapter | T15453 |
| T15456 | Orca adapter | T15453 |
| T15457 | Codex, Kimi, Antigravity and T3 Code | T15454, T15455, T15456 |

Existing work this builds on, and does not repeat: T14306 (adapter manifests from the same generator, worker environment), T15436 (CLI and MCP parity), T13875 (goal harness field), T13822 (live goal pilots), T15415 (Kimi turn end), T14459 (owner questions through Orca), T14460 (Orca harness and account policy), T14461 (CLEO onboarding in Orca).

## Compliance

A host adapter conforms when all of these hold:

1. Its manifest parses and equals the output generated from the CAAMP registry.
2. Every scenario passes or is refused as declared, and the run equals its expected report.
3. Every capability that is not `ready` shows a reason in the CLI report.
4. The boundary recovery test (C-18) passes against at least one other host.

An adapter that fails any of them MUST NOT be described as supported.

## Out-of-Scope

- Wiring the local MCP server. ADR-098 leaves that decision to the owner.
- Any change to `core/src/orchestrate/agentmbx-rpc.ts` or the relay transport.
- Cursor, Gemini CLI and the SDK adapters. They keep working through the current interface until a task moves them.
- Unfreezing Pi.
- Editor-only hosts in the CAAMP registry that are not named in D11306.
