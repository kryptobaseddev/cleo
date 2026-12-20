# Owner brain gap matrix: D11287 mapped onto SG-CLEO-ORCHESTRATOR

Task T15194 (epic T15152, saga T15151). Source vision: owner decision D11287 (cleocode store) and spec `owner-brain-operating-vision`. Cloud mechanics: cleo-nexus decisions D017 (cloud is the source of truth once paired; memory at owner and project level) and D019 (one-way first sync, plain Postgres rows with RLS, personal memory visible only to its owner). Model calls stay agent-delegated (T15164).

## Question

Which clauses of D11287 are already built in CleoCode, which are covered by existing tasks, and what must be filed so that the local owner brain is built first?

## Summary

The owner brain substrate exists but is not reachable or used: the owner profile table (`nexus_user_profile`) already stores, scopes and supersedes traits, and the global store already holds owner-wide observations, decisions and lessons. What is missing is the agent path to them (no CLI verb for the profile operations, almost nothing over MCP), the move of knowledge between project and owner scope (no promote, no read-down from outside a project), default delivery of the profile into agent context, and an agent-delegated learning loop. Seven tasks were filed (T15196 to T15202); everything else maps to existing tasks. Build order puts the local owner brain first.

Evidence base: main at 8f3eaf80d (2026-12-19), installed CLI 2026.12.13, task store read through the CLI.

## Findings

The gap matrix below gives, for each clause, the current code with file and line, the existing task, and the gap.

Status key: **built** (in main), **partial** (substrate in main, agent path or behavior missing), **open** (not in main), **PR** (open pull request).

### Clause 1: owner brain at the system tier, local-only on one unsynced install

| Sub-clause | Current code | Existing task | Gap | Status |
|---|---|---|---|---|
| System-tier store beside settings | Global `cleo.db` opened by `openDualScopeDb('global')` (packages/core/src/memory/global-brain.ts:31-34); CLEO home per spec cleo-orchestrator section 3 | T15166 (PR #3288 open: orchestrator record and `cleo orchestrator status`) | Orchestrator record not yet in main | PR |
| Owner preferences and traits | `nexus_user_profile` with source, confidence, scope, projectId and supersededBy (packages/core/src/store/schema/cleo-global/nexus.ts:478-530); upsert, reinforce, supersede, scope (packages/core/src/nexus/user-profile.ts:186, :290, :380, :261) | T15155, T15171, T11567, T11564 | T15171 designs a new `owner_profile_fact` table that would duplicate this one (owner question Q1) | partial |
| Agents can read and grow the profile | Registry ops nexus.profile.view/get/import/export/reinforce/upsert/supersede (packages/contracts/src/dispatch/operations-registry.ts:7419-7551) dispatched by packages/cleo/src/dispatch/domains/nexus.ts | none | No CLI verb (`cleo nexus profile` returns E_UNKNOWN_COMMAND on 2026.12.13); none mcpExposed. Only `memory prune-traits` and `memory set-trait-scope` touch traits (packages/cleo/src/cli/commands/memory.ts:1692, :1743) | **new T15196** |
| Tech stack and environment | none | T15170 (environment table) | Not built | open |
| Owner-wide decisions stored owner-wide | `decision-store --scope global` (packages/cleo/src/cli/commands/memory.ts:636-663) writes `storeGlobalDecision` (global-brain.ts:124); accepted global decisions reach every briefing (packages/core/src/sessions/briefing.ts:561-569) | T15183 (owner authority must be proven) | Default scope is project: D11287 itself is a project-scope row in the cleocode store (peerScope project), so no other project sees it (owner question Q2) | partial |
| Works fully local | Global store is local SQLite; no network needed for find/fetch (packages/core/src/memory/engine-compat.ts:868, :985) | T15201 proof | No test proves continuity with networking and credentials absent | **new T15201** |

### Clause 2: cross-project awareness, read down and pull up; provider-agnostic orchestrator over all projects

| Sub-clause | Current code | Existing task | Gap | Status |
|---|---|---|---|---|
| Owner-perspective lessons | Lessons default to global scope (packages/cleo/src/cli/commands/memory.ts:376; packages/core/src/memory/lessons.ts:105-125) | T15139 (global receipts) | Built for new lessons | built |
| Pull up an existing project memory | `observeGlobalBrain` and `storeGlobalDecision` write only new entries (global-brain.ts:51, :124); `promote-explain` explains tier promotion only | T11567 AC2 (distill before promote, leak guard) | No verb lifts a project decision, lesson or observation into the owner brain with source project and id | **new T15197** |
| Read down into any project | find/fetch read the current project plus global (engine-compat.ts:868, :985); `nexus.search` searches tasks only (operations-registry.ts:6836) | T11624 (scope-free peer_id read leak) | The orchestrator outside a project cannot search a project's memory; this audit had to change directory into cleo-nexus to read D017 and D019 | **new T15198** |
| Traverse all projects | `nexus_project_registry` (nexus.ts:123); `cleo nexus projects list` returned 54 registered projects on this Mac | T15166, T15121 (rename local Nexus to cleo project) | Traversal of tasks exists; memory traversal is T15198 | partial |
| Provider-agnostic | Harness-agnostic orchestrator design (spec cleo-orchestrator section 1); model sites via registry (packages/core/src/decide/sites/registry.ts, 23 sites) | T15164, T15152 | Covered by existing tasks | open |
| Leakage guard | Cold pass reads profile with peer_id global (packages/core/src/memory/retrieval/build-retrieval-bundle.ts:92-101) | T11624, T11567 AC3 | Must land before the profile is injected by default (T15199 depends on T11624) | open |

### Clause 3: Nexus Cloud brings up brain, settings, behaviors; Cloud Cleo manages all devices and agents

| Sub-clause | Current code | Existing task | Gap | Status |
|---|---|---|---|---|
| Global memory syncs on the home stream | global-brain.ts header (T13370): writes captured and sealed onto `home:<user>` | T15146 (global genesis refused, no repair for global), T15186 (sync on at sign-in) | Global stream not attached on this Mac (T15146) | open |
| Owner profile syncs | `nexus_user_profile` classified portable-personal, status draft (packages/core/src/store/table-classification.ts:2160); ROW_IDENTITY_EXEMPT | T12916 (row identity for nexus tables) | Profile does not replicate until T12916 lands | open |
| Offices and orchestrator in cloud | `office`, `office_event` local-only (table-classification.ts:2161-2172; packages/core/src/store/schema/cleo-global/office.ts:24, :109) | T15150 follow-up, T15154, T15174 | Covered by existing tasks | open |
| Manage all devices and agents | none in main | T15154, T15174 (lease, cross-device directory), T14935 | Covered | open |
| Cloud source of truth and privacy | cleo-nexus side | cleo-nexus D017, D019 (cleo-nexus store) | Out of this repo; no new CleoCode task | n/a |

### Clause 4: agent-first, strict MCP and CLI parity

See the parity section. New task T15202; the profile surface is T15196; the remote cleo-rpc allowlist is T14847.

### Clause 5: learns its owner like a brain; profile as with Honcho; supersedes past knowledge

| Sub-clause | Current code | Existing task | Gap | Status |
|---|---|---|---|---|
| Supersede, never overwrite | Traits: supersededBy (nexus.ts:504-505), `supersedeTrait` (user-profile.ts:380); decisions: --supersedes/--superseded-by on decision-store; observations: packages/core/src/memory/observation-supersede.ts, temporal-supersession.ts | T15171, T15155 | Built for traits and decisions | built |
| Learn from observed work | Dialectic evaluator writes global traits (packages/core/src/memory/dialectic-evaluator.ts:611) but needs a model backend | T11621 (local model fallback), T15164 (agent-delegated) | T11621 and T15164 conflict (owner question Q3); no agent-delegated trait path | **new T15200** |
| Profile used in every session | Briefing includes traits only with --with-profile (packages/core/src/sessions/briefing.ts:767; packages/cleo/src/cli/commands/briefing.ts:231); spawn builds the bundle only at tier >= 1 with a session (packages/core/src/orchestration/spawn.ts:755) | T15109 (tier 0 memory hits, not profile), T15112 | Default agents never see the owner profile | **new T15199** |
| Memory of everything, kept useful | BRAIN quality audit (doc brain-quality-audit) found heavy junk | T15100 children T15105-T15112, T15103 | Covered | open |
| Consolidation (Honcho dreams) | Two dream cycles: packages/core/src/memory/dream-cycle.ts and packages/core/src/sentient/dream-cycle.ts | T15124 (merge), T11637 (consolidation mutex) | Covered | open |
| Owner vs agent authority | `--decided-by owner` unauthenticated | T15183, T15127, T15116 | Covered | open |

## Honcho comparison

| Honcho mechanism | Cleo substrate today | Gap and task |
|---|---|---|
| Peer per human and agent | `PeerKind` has orchestrator, lead, worker, subagent only (packages/contracts/src/peer.ts:32) | Owner as a first-class peer: T11564 |
| Peer card (current representation) | Sigils (`nexus_sigils`), profile traits | Derived bounded owner summary with sources: T15200 AC3 |
| Conclusions from observed messages | Dialectic evaluator traits (dialectic-evaluator.ts:611) | Agent-delegated producer: T15200 |
| Dreams (background consolidation) | Two dream cycles | T15124; no background model spend (T15164) |
| Recall by question (chat) | `memory find`, `memory fetch`, briefing | Profile in context by default: T15199 |
| Cloud-hosted service | Local SQLite first; Nexus optional (D017) | No Honcho dependency; local-first is the requirement |

## MCP and CLI parity (AC3)

Measured from packages/contracts/src/dispatch/operations-registry.ts on main 8f3eaf80d; the stdio MCP server lists only ops with `mcpExposed: true` (packages/runtime/src/gateway/mcp/tools-list.ts:28), and the remote cleo-rpc path applies the same filter plus a 51-op tasks/check/pipeline allowlist (packages/runtime/src/gateway/mcp/cleo-rpc.ts:14-16).

| Domain | Registry ops | mcpExposed |
|---|---|---|
| memory | 47 | 8 (find, timeline, fetch, decision.find, pattern.find, learning.find, recent, lessons) |
| nexus (includes profile.*, projects.*) | 63 | 0 |
| orchestrate | 27 | 0 |
| session | 17 | 6 |
| tasks | 70 | 40 |

Gaps:

1. No memory write over MCP: observe, decision.store, learning.store, pattern.store, verify, link (T15202).
2. Owner profile ops have neither a CLI verb nor an MCP tool (T15196).
3. 18 `cleo memory` verbs name an operation with no registry entry, so MCP cannot reach them: stats, usage.report, consolidate, dream, dream.status, reflect, quarantine-auto-rows, supersede-rollback, contradiction-rollback, import-lessons, prune-stubs, prune-traits, set-trait-scope, dedup-scan, import, tier.stats, tier.promote, tier.demote (heuristic from the operation labels in packages/cleo/src/cli/commands/memory.ts; T15202 AC3 confirms each).
4. 5 registry memory ops have no CLI verb: quality, code.link, bridge, promote-explain, backfill.list (T15202 AC3).
5. No scope or project parameter on the MCP memory tools (T15198 AC4, T15202 AC1).
6. Orchestrator status and project registry list are not over MCP, so an MCP-only agent cannot traverse projects (T15202 AC2 covers orchestrator ops).
7. Remote (cleo-rpc) memory access is denied by allowlist; widening it is an owner decision (Q4), tracked with T14847.

## Build order (local owner brain first)

1. T15183: bind owner authority to a verifiable receipt (prerequisite for owner facts).
2. T15166 (PR #3288): orchestrator record and status in the system tier.
3. **T15196**: owner profile CLI and MCP surface over the existing operations.
4. T15171: owner-profile facts with supersede, after Q1 is answered (recommended: evolve `nexus_user_profile`).
5. T11624: close the cross-project leak in the cold pass.
6. **T15199**: profile in every agent context by default (depends T11624, T15196).
7. **T15197**: promote project memory to the owner brain (pull-up).
8. **T15198**: read down into any registered project from outside it.
9. **T15202**: MCP parity for memory, profile and orchestrator ops, with a parity test.
10. T15164 then **T15200**: agent-delegated owner-profile learning.
11. **T15201**: local-only continuity proof (the acceptance test for steps 1-10).
12. T15170, T15172, T15173: environment, offices and caretaker, acknowledged alerts.
13. Cloud: T12916 (profile row identity), T15146 (global genesis), T15186 (sync at sign-in), T15174 and T15154 (lease and cross-device directory).

## Owner questions

Q1. Owner profile store. Options: (a, recommended) T15171 evolves `nexus_user_profile`, which already has source, confidence, scope and supersededBy, adding kind and observedAt; no second store, no migration of data. Trade-off: keeps the legacy nexus_ table name until T15121 renames. (b) New `owner_profile_fact` table as T15171 says, seeded from `nexus_user_profile`. Trade-off: two stores until the old one is retired, and a data migration.

Q2. Where owner-wide decisions live. Options: (a, recommended) an owner-receipted decision (T15183) defaults to the global store; project decisions stay project; existing owner decisions such as D11287 are promoted with T15197, originals kept. Trade-off: needs T15183 first. (b) Keep project as the default and promote by hand. Trade-off: owner decisions stay invisible to other projects unless an agent remembers to promote.

Q3. Model backend for profile learning. Options: (a, recommended) T15164 governs: the calling agent does the model work, rule-based fallback otherwise; rescope T11621 to the no-agent BYOK case only. Trade-off: learning happens only while an agent runs. (b) Keep T11621 local model fallback (Ollama or transformers.js) as a background learner. Trade-off: local compute and install weight, and it contradicts no background LLM spend.

Q4. Meaning of strict MCP and CLI parity. Options: (a, recommended) every memory, profile and orchestrator op is on both surfaces locally (stdio MCP), with a parity test; remote cleo-rpc stays allowlisted and widens only by owner decision. Trade-off: remote agents still cannot write memory. (b) Full parity on stdio and remote. Trade-off: memory writes from the cloud need grants and owner-certified callers on every write path.

## Sources

- Owner decision D11287 (cleocode store, `cleo memory fetch D11287`).
- cleo-nexus decisions D017 and D019 (cleo-nexus store).
- Spec `owner-brain-operating-vision`; spec `cleo-orchestrator` (T15166); research `agent-first-system-audit` (T15098); `brain-quality-audit` (T15102).
- Tasks: T15151, T15150, T15152-T15155, T15166, T15170-T15174, T15100 and children, T15164, T11567, T11564, T11621, T11624, T11637, T12916, T14847, T15146, T15183, T15186.
- Code: main 8f3eaf80d, paths cited inline.

## Not done

No source changes (research task). Live Codex, Claude and Kimi MCP runs were not executed; the parity numbers are from the registry, not from a running server.
