# CLEO terminology register

Inventory of every name CLEO, Cleo Nexus and AgentMBX use for its memory, graph, cloud, sync and messaging concepts. Each concept has a proposed canonical name and a rename or merge path. **Nothing here is applied.** The renames wait for the owner's decisions in "Owner decisions needed".

Measured 2026-12-18 on `main` at a48fe2560 (cleocode), and on the working trees of `~/projects/cleo-nexus` and `~/projects/agentmbx`. Read-only. Task T15101, epic T15100.

## Question

Which names do CLEO, Cleo Nexus and AgentMBX use for local Nexus (project registry, code symbol graph, cross-project layer), Nexus cloud (API, cleocode.dev, vault, sync, device keys), BRAIN (patterns, learnings, observations, decisions, page graph), memory, sentient, dream cycle, deriver, conduit, the docs store and MBX? Where does each name appear, what does its code do, where do names overlap or conflict, and what single name should each concept have?

## Method

- Counts are case-insensitive regex matches (`rg -o -i -c`). They exclude `__tests__/`, `*.test.ts`, `node_modules/` and `dist/`. Each cell is `occurrences/files`, and `0` means none.
- Surfaces: **cli** `packages/cleo/src` · **core** `packages/core/src` · **contracts** `packages/contracts/src` · **pkgs** `packages/{brain,nexus,studio,cleo-os,runtime,caamp,agents,adapters,playbooks}/src` · **skills** `packages/skills/skills` · **inject** `packages/core/templates/CLEO-INJECTION.md` · **docs** `docs/{concept,guide,migration,note,plan,reference,research,spec}` · **adr** `docs/adr` · **nexusRepo** cleo-nexus `apps/ packages/ docs/ README.md` (API, web, client) · **mbxRepo** agentmbx `src/ docs/ skill/ README.md`.
- Generic words such as `memory`, `sync` and `brain` also count unrelated uses, for example heap memory. Read those rows as an upper bound. Table-name rows such as `brain_patterns` are exact.
- Code owners were read from module headers, CLI `meta` descriptions, ADR-009, -021, -037, -069, -072, -100, and cleo-nexus `docs/ARCHITECTURE-core-vs-nexus.md` and agentmbx `docs/IDENTITY.md`.

## Name counts by surface

| term | cli | core | contracts | pkgs | skills | inject | docs | adr | nexusRepo | mbxRepo |
|---|---|---|---|---|---|---|---|---|---|---|
| nexus | 1069/56f | 2651/305f | 764/52f | 530/98f | 77/16f | 4/1f | 368/29f | 462/39f | 814/133f | 167/19f |
| project registry | 14/4f | 405/47f | 4/3f | 19/9f | 0 | 0 | 27/9f | 20/7f | 8/4f | 1/1f |
| symbol graph | 3/3f | 0 | 0 | 1/1f | 2/2f | 1/1f | 1/1f | 0 | 0 | 3/3f |
| code graph | 11/5f | 34/17f | 11/7f | 9/8f | 5/3f | 0 | 12/5f | 1/1f | 15/9f | 0 |
| code intelligence | 15/5f | 32/14f | 13/6f | 32/20f | 2/2f | 0 | 15/4f | 3/2f | 0 | 0 |
| gitnexus | 5/2f | 31/7f | 1/1f | 48/25f | 10/4f | 0 | 4/1f | 10/2f | 0 | 0 |
| federation | 83/5f | 282/13f | 32/3f | 54/4f | 1/1f | 0 | 67/3f | 28/5f | 0 | 1/1f |
| cross-project | 45/10f | 152/55f | 41/8f | 15/12f | 5/5f | 0 | 70/11f | 75/23f | 9/3f | 6/4f |
| cleo-nexus | 2/2f | 67/28f | 21/6f | 5/3f | 0 | 0 | 19/7f | 13/2f | 228/80f | 10/3f |
| cleocode.dev | 8/4f | 28/12f | 7/3f | 8/4f | 0 | 0 | 1/1f | 11/2f | 82/22f | 14/5f |
| nexus cloud | 34/3f | 221/17f | 92/5f | 0 | 0 | 0 | 0 | 1/1f | 9/5f | 3/3f |
| cleo cloud | 82/10f | 174/36f | 43/4f | 1/1f | 2/2f | 0 | 6/3f | 0 | 78/20f | 2/1f |
| vault | 52/12f | 799/71f | 57/16f | 33/3f | 1/1f | 0 | 2/2f | 12/2f | 80/15f | 1/1f |
| sync stream | 6/2f | 35/6f | 10/4f | 0 | 0 | 0 | 0 | 0 | 1/1f | 0 |
| change journal | 5/3f | 60/22f | 8/6f | 0 | 0 | 0 | 7/4f | 0 | 4/3f | 0 |
| device key | 0 | 32/10f | 6/3f | 0 | 0 | 0 | 5/1f | 0 | 578/41f | 0 |
| cloud sync | 14/3f | 146/22f | 38/5f | 1/1f | 1/1f | 0 | 0 | 24/1f | 6/2f | 2/2f |
| brain | 454/56f | 2543/357f | 467/56f | 593/112f | 57/26f | 2/1f | 614/25f | 494/40f | 101/12f | 0 |
| brain.db | 78/27f | 505/150f | 57/18f | 44/24f | 5/4f | 0 | 61/12f | 114/25f | 12/5f | 0 |
| patterns | 3/1f | 207/56f | 5/3f | 16/7f | 0 | 0 | 29/6f | 5/3f | 90/17f | 0 |
| learnings | 3/1f | 185/53f | 4/2f | 15/7f | 0 | 0 | 23/6f | 5/3f | 86/14f | 0 |
| observations | 18/2f | 412/89f | 15/7f | 31/9f | 0 | 0 | 27/7f | 12/6f | 109/15f | 0 |
| decisions | 3/1f | 288/67f | 14/5f | 23/9f | 0 | 0 | 32/7f | 14/6f | 91/14f | 0 |
| page graph | 20/4f | 477/46f | 15/8f | 71/7f | 0 | 0 | 80/7f | 12/4f | 35/14f | 4/3f |
| memory (word) | 807/64f | 2387/426f | 566/70f | 382/132f | 117/39f | 5/1f | 642/37f | 502/45f | 90/29f | 57/31f |
| cleo memory | 125/7f | 102/52f | 14/7f | 10/8f | 48/16f | 2/1f | 76/11f | 23/8f | 1/1f | 1/1f |
| sentient | 310/22f | 1144/111f | 99/21f | 75/7f | 0 | 0 | 55/9f | 49/13f | 46/37f | 0 |
| dream | 40/11f | 454/41f | 18/4f | 0 | 0 | 0 | 42/2f | 11/3f | 0 | 0 |
| deriver | 0 | 219/22f | 5/2f | 0 | 0 | 0 | 10/2f | 2/2f | 34/13f | 0 |
| conduit | 64/11f | 2282/142f | 189/29f | 194/40f | 11/5f | 0 | 254/21f | 347/25f | 296/15f | 53/12f |
| signaldock | 75/15f | 517/75f | 98/17f | 66/20f | 4/2f | 0 | 44/13f | 265/19f | 31/7f | 126/19f |
| docs store | 14/7f | 82/44f | 14/12f | 0 | 22/7f | 0 | 9/4f | 1/1f | 0 | 0 |
| blob manifest | 0 | 17/9f | 1/1f | 0 | 0 | 0 | 1/1f | 1/1f | 2/2f | 0 |
| attachments | 288/16f | 2052/129f | 391/32f | 2/2f | 19/6f | 0 | 46/9f | 48/8f | 139/53f | 14/7f |
| llmtxt | 33/6f | 474/54f | 72/13f | 8/4f | 105/12f | 0 | 6/2f | 93/6f | 52/11f | 1/1f |
| mbx | 32/7f | 74/12f | 13/4f | 41/5f | 31/7f | 0 | 5/3f | 9/1f | 182/32f | 699/92f |
| agentmbx | 209/15f | 805/28f | 36/9f | 112/14f | 46/8f | 0 | 36/12f | 93/3f | 127/26f | 1934/144f |
| honcho | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| curator | 57/4f | 108/7f | 0 | 25/1f | 0 | 0 | 2/1f | 1/1f | 0 | 1/1f |
| self-improve | 70/8f | 308/30f | 17/3f | 0 | 0 | 0 | 2/2f | 0 | 20/14f | 0 |
| intelligence | 87/10f | 82/31f | 68/13f | 51/28f | 3/3f | 0 | 58/8f | 38/7f | 0 | 0 |
| reason | 5/1f | 0 | 0 | 0 | 0 | 0 | 17/2f | 2/1f | 0 | 0 |
| knowledge | 31/8f | 155/50f | 27/14f | 41/18f | 24/10f | 3/1f | 28/7f | 33/14f | 12/10f | 1/1f |

Dispatch domains, by count of operations declared in contracts: `nexus` 63, `memory` 47, `docs` 29, `sentient` 11, `intelligence` 5, `attention` 3, `selfimprove` 2. There is no `brain`, `cloud`, `conduit` or `sync` domain.

## Findings

Each concept lists its names, the code that owns it, what that code does, and its conflicts.

### C1. Project registry (local)
- **Names:** NEXUS, nexus, "project registry", "global registry", `nexus-registry.db`, `project_registry`.
- **Code owner:** `packages/nexus/src/registry`, `packages/core/src/nexus` (registry, permissions, legacy-alias). CLI: `cleo nexus init|register|unregister|list|status|permission|sync`, the nested `cleo nexus projects list|register|remove|scan|clean`, and `cleo project`.
- **What it does:** a global list of projects on this machine, with ids, aliases, permissions and metadata (ADR-072 §A).
- **Conflicts:** `register`, `list` and `status` exist twice inside `cleo nexus`. `nexus sync` only refreshes project metadata, and `sync` means other things elsewhere (C6). The name "Nexus" is shared with C2, C3 and C4.

### C2. Code symbol graph
- **Names:** nexus (`nexus_nodes`, `nexus_relations`, `nexus-graph/<projectId>.db`), "code graph", "symbol graph", "code intelligence", "gitnexus", `cleo graph`, `cleo code`, `cleo map`.
- **Code owner:** `packages/nexus/src/{code,pipeline,intelligence}` and `packages/core/src/{nexus,code,codebase-map}`. CLI: `cleo graph` ("Project-scoped code intelligence: symbol graph, impact analysis, clusters, flows"); about 30 code verbs under `cleo nexus` (`context`, `impact`, `clusters`, `flows`, `analyze`, `query`, `search-code`, `hot-paths`, `wiki` …); `cleo code` (tree-sitter outline, search, unfold); `cleo map` (codebase map, optionally stored to BRAIN).
- **What it does:** builds and queries a per-project code graph for impact, callers, clusters and flows. The graph is derived data and never journalled (cleo-nexus ARCHITECTURE §3).
- **Conflicts:** `cleo nexus graph` is the cross-project **task dependency** graph, while `cleo graph` is the **code symbol** graph. "Intelligence" names both code intelligence (`packages/nexus/src/intelligence`) and `cleo intelligence` (task risk prediction from `brain_patterns`, C8). The code verbs are split across four CLI groups.

### C3. Cross-project layer
- **Names:** "cross-project", "federation", "living brain", nexus share/transfer, "sharing", sigils.
- **Code owner:** `packages/core/src/nexus` (`sharing/`, `living-brain.ts`, deps, critical-path). `cleo federation` (peers in `~/.cleo/federation.json`). `cleo nexus share|transfer|transfer-preview|share-status|deps|critical-path|blocking|orphans|graph`.
- **What it does:** queries and transfers tasks across registered projects. Living Brain is a traversal across five substrates (NEXUS, BRAIN, TASKS, SENTIENT, CONDUIT), and `cleo nexus full-context`, `task-footprint` and `brain-anchors` expose it.
- **Conflicts:** "Living Brain" is a Nexus module whose name says BRAIN. Federation peers (a URL trust list) and Nexus-cloud project sharing are two unrelated sharing models.

### C4. Cleo Nexus cloud service
- **Names:** "Cleo Nexus", "cleo-nexus", "cleocode.dev", "api.cleocode.dev", "Nexus cloud", "Cleo Cloud", `cleo cloud`, `cleo login nexus`, `cleo agents` ("the Cleo Nexus hub agent directory").
- **Code owner:** the cleo-nexus repo (`apps/api` on Railway, `apps/web` at cleocode.dev, `packages/client`). Client side in `packages/core/src/cloud/nexus-*.ts` (35 files); contracts `nexus-cloud.ts`, `nexus-account.ts`, `nexus-first-run.ts`, `cloud/`. CLI: `cleo cloud status|whoami|devices|fleet|projects|sync|push|pull|restore|verify|vault|lease|activity|conflicts|listen|rotate`.
- **What it does:** accounts, devices, the project-by-device registry, E2E-encrypted backups and journal transport, leases, and the lead directory (ADR-100 §1).
- **Conflicts:** the product is "Cleo Nexus" but its CLI verb is `cloud`, while `cleo nexus` is the local registry and graph (C1, C2). "Cleo Cloud" appears 82 times in the CLI and 174 times in core as a second product name. `cleo login` serves both the Nexus account and LLM providers.

### C5. Vault
- **Names:** "vault", "cloud vault", `nexus-vault`, `cleo-vault`, "service vault", "universal service vault", `VaultError`.
- **Code owner:** (a) the **cloud vault**: `core/src/cloud/nexus-vault-keys.ts`, contracts `nexus-vault.ts`, `cleo cloud vault`; E2E-encrypted snapshots in R2 (cleo-nexus README, Stage B). (b) The **service vault**: `core/src/store/service-*.ts`, `openServiceVaultAtPath`, contracts `vault/` (epic T11765, saga SG-VAULT-CORE T10409); a local encrypted credential store with policy-before-decrypt egress.
- **Conflicts:** one word names two unrelated stores, an encrypted backup store and a local credential store.

### C6. Sync and replication
- **Names:** "sync", "change journal", "replication journal", "sync stream", "cloud sync", "auto-sync", `refs/cleo/ledger`, `cleo remote`.
- **Code owner:** `core/src/store/sync/` (journal machinery, triggers), `core/src/cloud/{journal,auto-sync}.ts`, contracts `sync-schema.ts` and `task-sync.ts`. CLI verbs:
  - `cleo sync links|reconcile`: external task providers (Linear, Jira, GitHub).
  - `cleo sync enable push|disable`: journal flags.
  - `cleo cloud sync|push|pull`: the Nexus transport.
  - `cleo nexus sync`: project metadata.
  - `cleo docs sync`: ingests a git file as a blob version, or runs a legacy drift check.
  - `cleo doctor sync-journal`.
  - `cleo remote add|remove|list`: a git remote on `.cleo/.git` "for shared state syncing".
- **What it does:** captures changes to portable rows into a journal and moves them over git or Nexus (ARCHITECTURE §2).
- **Conflicts:** `sync` names five different operations. `cleo sync` mixes external-provider import with journal flags. `cleo remote` describes a pre-journal sync model.

### C7. Device keys
- **Names:** "device key" (cleo-nexus: 578 matches in 41 files; core: 32), "device", "device assertion", `machine-key` (local-only).
- **Code owner:** `core/src/cloud/{keys,nexus-device,nexus-enrol,nexus-rotate}.ts`, and cleo-nexus `/connect` with device records.
- **Conflicts:** minor. The cloud device key differs from the local `machine-key`, which never leaves the machine (ARCHITECTURE §3). The register keeps both names.

### C8. BRAIN and memory (the long-term knowledge store)
- **Names:** BRAIN, brain, `brain.db`, memory, "memories", `cleo memory`, `cleo brain`, `@cleocode/brain`, `memory-schema.ts`, `brain_*` tables. Record kinds: patterns (`brain_patterns`), learnings, observations, decisions (`brain_decisions`), lessons, traits, diary, and the page graph (`brain_page_nodes`, `brain_page_edges`; CLI `memory graph-*`).
- **Code owner:** `packages/core/src/memory/` (about 40 `brain-*.ts` modules), `core/src/brain-tools/` (`searchBrain`, `observeBrain` …), `packages/brain` (adapters and connections), `core/src/store/schema/memory-schema.ts`, contracts `brain.ts`, `brain-graph.ts`, `memory/`. The dispatch domain is `memory` (47 ops).
- **CLI:** `cleo memory` has about 58 verbs: `store`, `find`, `observe`, `fetch`, `decision-*`, `graph-*`, `reason-*`, `consolidate`, `dream`, `reflect`, `backfill`, `stats` … `cleo brain` has 10: `maintenance`, `compact`, `backfill`, `purge`, `stats`, `plasticity`, `quality`, `export` ….
- **What it does:** the per-project and global store of observations and extracted knowledge, with FTS and vector retrieval, decay, tiers and a graph.
- **Conflicts:**
  - Two CLI groups cover one store, and both define `backfill` and `stats`.
  - The package is "brain", the domain "memory" and the schema file "memory-schema".
  - The ADR-069 table still lists `.cleo/brain.db` as a file, though the live store is `cleo.db` with prefixed tables (AGENTS.md, T12095).
  - "decision" also means an owner decision (D####, `cleo ask`, `core/src/decide`) and an ADR decision.
  - "pattern" also means `cleo intelligence` patterns, which are stored in the same table.

### C9. Working memory (short-lived notes)
- **Names:** "attention", "working-memory jots", sticky, note, "memory bridge" (`.cleo/memory-bridge.md`, `cleo refresh-memory`), `cleo memory digest`.
- **Code owner:** `core/src/memory/attention*.ts`, `core/src/sticky`, `cleo note`, `cleo refresh-memory`.
- **Conflicts:** four short-term note surfaces (`attention`, `sticky`, `note`, `memory observe`) overlap, and "memory bridge" is a generated file, not a store.

### C10. Background cognition (sentient, dream, deriver, curator)
- **Names:** sentient, "sentient daemon", "dream cycle", "auto-dream", "sleep consolidation", consolidate, reflect, deriver, "derivation queue", PSYCHE, curator, selfimprove, `cleo daemon` (GC daemon), `brain maintenance`.
- **Code owner:**
  - `core/src/sentient/`: Tier-1/2/3 loop, proposals, kill switch, `dream-cycle.ts` (LLM synthesis every 4 h), curator.
  - `core/src/memory/dream-cycle.ts` + `dream-lock.ts` + `sleep-consolidation.ts`: the auto-dream dedupe and evict cycle (`cleo memory dream`, "DESTRUCTIVE").
  - `core/src/deriver/`: a durable queue that writes deriver-synthesized observations (no CLI).
  - `core/src/selfimprove/`, `cleo curator` (skill lifecycle), `cleo daemon` (GC).
- **Conflicts:**
  - Two modules are named `dream-cycle.ts` and do different things.
  - Consolidation is reachable by four verbs: `memory consolidate`, `memory dream`, `brain maintenance` and the sentient tick.
  - There are two daemons, `cleo sentient start` and `cleo daemon start`.
  - The deriver has no user surface but appears in the cleo-nexus table research (`deriver_queue` and `brain_deriver_queue` twins).

### C11. Docs store
- **Names:** docs, "docs store", attachments, "blob manifest", llmtxt, publications, `cleo research` (research entries), manifest (`pipeline_manifest`), agent-outputs.
- **Code owner:** `core/src/docs/`, `.cleo/attachments`, `.cleo/blobs`, `docs_publications` (AGENTS.md "Docs Storage Surfaces"), contracts `attachment*.ts`, `docs-*.ts`. CLI: `cleo docs` (20 verbs), `cleo research`, `cleo manifest`.
- **Conflicts:** `cleo research add` writes research *entries*, while `cleo docs add --type research` writes research *docs*. "Attachment" is the internal word for a doc. The manifest is a third output channel.

### C12. Agent messaging
- **Names:** conduit, `conduit.db`, SignalDock, `signaldock.db`, AgentMBX, MBX, `mbx_*`, `cleo agent`, `cleo agents`, "hub", `doctor agentmbx`, "nexus-agentmbx link".
- **Code owner:**
  - `core/src/conduit/`: the ConduitClient and transports; SignalDock hosts are refused (D008, D11176, T13169).
  - The agentmbx repo: daemon, owner keys, relay (ADR-100 §1).
  - `core/src/cloud/nexus-agentmbx-link.ts`.
  - CLI: `cleo agent` ("Agent lifecycle, credentials, and messaging"; local registry with `sk_live_` keys from the SignalDock era) and `cleo agents` (the Nexus hub directory).
- **What it does:** per agentmbx `docs/IDENTITY.md`, conduit is CLEO's application layer (topics, conversations) and MBX is the transport underneath (`MbxTransport`).
- **Conflicts:**
  - `agent` and `agents` are two groups that differ by one letter.
  - The global `signaldock.db` keeps a retired product name (ADR-037).
  - "Conduit" names a CLEO module, a DB and a cross-repo conformance target.

## Proposal: one canonical name per concept

Costs are sized small, medium or large, from the counts in §2 and the command surface. The CLI already supports root aliases (`packages/cleo/src/cli/index.ts` `alias()`, for example `rm`, `ls`, `tags`), so every CLI rename can keep the old verb as an alias that prints a stderr deprecation for two stable releases. Table names, DB file names and dispatch op ids are **not** renamed in any proposal. They are internal, and renaming them breaks sync journals, migrations and gate baselines for no user value.

| # | Concept | Canonical name | Merge or rename steps | Cost | Compatibility path |
|---|---|---|---|---|---|
| C1 | Project registry | **project registry**, CLI `cleo project` | Move `nexus init/register/unregister/list/status/permission/sync` and `nexus projects *` under `cleo project` (`list`, `register`, `remove`, `scan`, `clean`, `refresh`). Drop the duplicate verbs. | medium (about 12 verbs, skills ct-cleo and ct-orchestrator, CLEO-INJECTION triggers that name `cleo nexus projects clean`) | `cleo nexus <verb>` aliases with deprecation; keep `nexus.*` op ids |
| C2 | Code symbol graph | **code graph**, CLI `cleo code` | Merge `cleo graph`, `cleo map` and the about 30 code verbs of `cleo nexus` into `cleo code`. Rename `cleo nexus graph` (task deps) to `cleo project deps`. | large (`nexus.ts` is about 3,400 lines; gate 39 startup budgets; the nexus skill and injection section) | aliases `cleo graph` and `cleo nexus <code-verb>` for two releases; a doc note in the `nexus` briefing section |
| C3 | Cross-project layer | **cross-project** (verbs under `cleo project`); keep "Living Brain" only as an internal module name, or rename it to `cross-substrate context` | `federation` stays separate until C4 sharing ships, then is deprecated if Nexus sharing replaces it (owner Q4) | small | alias |
| C4 | Cloud service | **Cleo Nexus** (product), CLI `cleo nexus` once C1 and C2 have moved, **or** keep `cleo cloud` (owner Q1) | Drop "Cleo Cloud" from strings (82 in CLI, 174 in core). Make `cleo login nexus` canonical. | medium | `cleo cloud` kept as an alias if the verb moves |
| C5 | Vault | **vault** = the Nexus cloud vault (E2E snapshots); the local credential store becomes **credential store** (`cleo credentials`) | Rename the service-vault user strings and CLI verbs; keep `openServiceVaultAtPath` exported as a deprecated alias | small to medium (core 799 matches, but about 70 user-facing) | deprecated SDK export aliases for one major |
| C6 | Sync | **sync** = the replication journal only (`cleo sync status/enable/disable`, `cleo nexus push/pull`). External providers become `cleo import --provider` or `cleo links`. `nexus sync` becomes `cleo project refresh`. `docs sync --from` becomes `cleo docs ingest`. `cleo remote` is deprecated (owner Q3). | medium | aliases; `cleo remote` warns, then is retired |
| C7 | Device keys | **device key** (cloud), **machine key** (local) | none, document only | small | none |
| C8 | Long-term knowledge | **memory** for every user-facing surface; **BRAIN** only as the architecture name in ADRs (owner Q2) | Fold `cleo brain *` into `cleo memory` (`memory maintain`, `memory compact`, `memory purge`, `memory export` …), remove duplicate `backfill` and `stats`. Name the record kinds "memory decision" versus **owner decision** (D####), and "page graph" as **memory graph**. Fix ADR-069's `brain.db` row. | medium (cli 454, skills 57, docs 614, but most are ADR history and stay) | `cleo brain` alias for two releases; `@cleocode/brain` keeps its package name |
| C9 | Working memory | **notes**: `cleo note` (task notes) and `cleo attention` (scoped jots); sticky is folded into attention | Merge `cleo sticky` into `cleo attention`; rename `refresh-memory` to `cleo memory bridge` | small to medium (data migration for sticky rows) | aliases; sticky rows migrated, not dropped |
| C10 | Background cognition | **sentient** = the one background daemon; **dream cycle** = one consolidation cycle with an optional LLM synthesis step; **deriver** stays internal, no rename | Merge the two `dream-cycle.ts` modules behind one entry point; make `memory consolidate` and `brain maintenance` steps of it. Decide whether the GC daemon joins the sentient daemon (owner Q5). | large (behaviour change, and the destructive `memory dream` path needs its guard kept) | old verbs become aliases of the merged cycle with the same flags |
| C11 | Docs store | **docs** (user), **attachment** (internal only) | Deprecate `cleo research add` in favour of `cleo docs add --type research`; the manifest stays as the agent-output ledger | small | `cleo research` alias that writes a doc |
| C12 | Agent messaging | **MBX** (transport and mailbox), **conduit** (CLEO's application layer, internal); **SignalDock** retired from every user string | Rename `cleo agent` to `cleo agent-registry`, or fold its local credential verbs into `cleo agents` (owner Q4); keep `signaldock.db` until a migration task moves the global tier | medium | `cleo agent` alias for two releases |

## Owner decisions needed

These go to the lead as options. Recommended option first.

**Q1. What does "Nexus" mean?**
- **A (recommended): Nexus = the cloud product only.** Move the local registry to `cleo project` and the code graph to `cleo code`; then `cleo nexus` becomes the cloud verb and `cleo cloud` an alias. Matches cleocode.dev branding and the web app's "Cleo Nexus". Cost: large (about 70 nexus verbs move), done in two releases behind aliases.
- **B: Nexus = local registry plus code graph; the cloud is "Cleo Cloud".** Rename the product in cleo-nexus web and docs (228 `cleo-nexus` and 82 `cleocode.dev` matches there). Smaller CLI change, but it contradicts the shipped web brand and ADR-095 and ADR-100.
- **C: Leave it.** Zero cost. Agents and users keep confusing `cleo nexus` (local) with Cleo Nexus (cloud).

**Q2. BRAIN or memory as the user-facing name?**
- **A (recommended): "memory" everywhere a user or agent types.** Fold `cleo brain` into `cleo memory`. BRAIN remains the architecture name in ADRs. Cost: medium.
- **B: "BRAIN" everywhere.** Rename `cleo memory` to `cleo brain` and the `memory` dispatch domain. This touches 47 ops, `cleo memory observe` in CLEO-INJECTION and every skill. Cost: large.
- **C: Keep both groups and only remove duplicate verbs.** Cost: small. The naming split remains.

**Q3. What does "sync" mean?**
- **A (recommended): sync = the replication journal only.** External providers move to `cleo import --provider` / `cleo links`, `nexus sync` becomes `project refresh`, `docs sync --from` becomes `docs ingest`, and `cleo remote` is deprecated. Cost: medium.
- **B: Keep `cleo sync` for external providers and give the journal a new verb (`cleo replicate`).** Cost: medium. Conflicts with "Sync activity" in the Nexus web app.
- **C: Leave it.** Cost: zero. Five meanings remain.

**Q4. Agent and sharing surfaces: `cleo agent` versus `cleo agents`, and federation versus Nexus sharing.**
- **A (recommended): one `cleo agents` group.** Local credentials become `cleo agents local …`; `cleo agent` becomes an alias. Federation is deprecated once Nexus project sharing ships. Cost: medium.
- **B: Rename only `cleo agent` to `cleo agent-registry` and keep federation.** Cost: small. Two sharing models remain.
- **C: Leave it.** Cost: zero.

**Q5. Background cognition: one daemon and one dream cycle?**
- **A (recommended): merge the two dream cycles behind one `cleo memory dream` (dedupe, evict, then optional LLM synthesis), run by the sentient daemon, and keep the GC daemon separate.** It does disk safety (ADR-047) and must run even with sentient disabled. Cost: large; it changes behaviour, so it needs its own epic and tests.
- **B: Also fold the GC daemon into sentient.** One process. Cost: large, and it couples disk safety to the sentient kill switch.
- **C: Rename only.** Call the sentient one "dream synthesis" and the memory one "dream consolidation". Cost: small. Two code paths remain.

## Sources

- cleocode at a48fe2560: `packages/cleo/src/cli/commands/{nexus,graph,code,map,memory,brain,attention,sticky,note,refresh-memory,sentient,daemon,curator,selfimprove,cloud,login,sync,remote,federation,docs,research,agent,agents}.ts`, `packages/cleo/src/cli/index.ts` (`alias()`).
- Module headers: `packages/core/src/{nexus/index.ts,nexus/living-brain.ts,nexus/legacy-alias.ts,cloud/index.ts,conduit/index.ts,conduit/cloud-endpoint.ts,deriver/deriver.ts,sentient/index.ts,sentient/dream-cycle.ts,memory/dream-cycle.ts,intelligence/index.ts,brain-tools/index.ts,docs/index.ts,store/service-injection.ts}`.
- ADRs: `docs/adr/adr-009`, `adr-021`, `adr-037`, `adr-069`, `ADR-072`, `ADR-086`, `adr-100`.
- cleo-nexus: `README.md`, `docs/ARCHITECTURE-core-vs-nexus.md`, `apps/web/src` labels, `docs/research/table-classification-draft.md`.
- agentmbx: `docs/IDENTITY.md`, `docs/CONDUIT-CONFORMANCE.md`.
- AGENTS.md (Docs Storage Surfaces, "The store is cleo.db").

## Not covered

- The cleo-nexus web was sampled for labels and titles only, not every string. AgentMBX was counted from its docs and source, not its macOS app.
- Counts of generic words (`memory`, `sync`, `brain`, `vault`) include unrelated uses and are upper bounds.
- No rename was made. Per-verb migration lists, with exact files, are left to the tasks filed after the owner decides.
