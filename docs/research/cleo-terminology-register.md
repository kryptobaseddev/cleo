# CLEO terminology register

Inventory of every name CLEO, Cleo Nexus and AgentMBX use for its memory, graph, cloud, sync and messaging concepts. Each concept has a proposed canonical name and a rename or merge path. **Nothing here is applied.** The renames wait for the owner's decisions in "Owner decisions needed".

Measured 2026-12-18 on `main` at a48fe2560 (cleocode), and on the working trees of `~/projects/cleo-nexus` and `~/projects/agentmbx`. Read-only. Task T15101, epic T15100.

## Question

Which names do CLEO, Cleo Nexus and AgentMBX use for local Nexus (project registry, code symbol graph, cross-project layer), Nexus cloud (API, cleocode.dev, vault, sync, device keys), BRAIN (patterns, learnings, observations, decisions, page graph), memory, sentient, dream cycle, deriver, conduit, the docs store and MBX? Where does each name appear, what does its code do, where do names overlap or conflict, and what single name should each concept have?

## Method

- Counts are case-insensitive, **word-bounded** matches: `rg -o -i -w -c -e <regex>`, with the regex shown in the first column of the table. The total is the sum of per-file counts. `-w` treats `_` as a word character, so for example `vault` does not match `nexus_vault` or `nexusVault`, and `reason` does not match `reasoning`. Counts exclude `__tests__/`, `*.test.ts`, `*.spec.ts`, `node_modules/`, `dist/` and this doc. Each cell is `occurrences/files`, and `0` means none.
- **Both external repositories are counted**, in the last two columns: **nexusRepo** is `~/projects/cleo-nexus` at c4313b2 (working tree with 1 uncommitted path) and **mbxRepo** is `~/projects/agentmbx` at fc87a16 (working tree with 15 uncommitted paths). Their counts reflect those working trees, not a published release.
- Surfaces: **cli** `packages/cleo/src` · **core** `packages/core/src` · **contracts** `packages/contracts/src` · **pkgs** `packages/{brain,nexus,studio,cleo-os,runtime,caamp,adapters,playbooks}/src` · **skills** `packages/skills/skills` · **inject** `packages/core/templates/CLEO-INJECTION.md` · **docs** `docs/{concept,guide,migration,note,plan,reference,research,spec}` · **adr** `docs/adr` · **nexusRepo** cleo-nexus `apps/ packages/ docs/ README.md` (API, web, client) · **mbxRepo** agentmbx `src/ docs/ skill/ README.md`.
- Generic words such as `memory`, `sync` and `brain` also count unrelated uses, for example heap memory. Read those rows as an upper bound. Table-name rows such as `brain_patterns` are exact.
- Code owners were read from module headers, CLI `meta` descriptions, ADR-009, -021, -037, -069, -072, -100, and cleo-nexus `docs/ARCHITECTURE-core-vs-nexus.md` and agentmbx `docs/IDENTITY.md`.

## Name counts by surface

| term (regex) | cli | core | contracts | pkgs | skills | inject | docs | adr | nexusRepo | mbxRepo |
|---|---|---|---|---|---|---|---|---|---|---|
| nexus (`nexus`) | 1069/56 | 2651/305 | 764/52 | 530/98 | 77/16 | 4/1 | 368/29 | 462/39 | 814/133 | 167/19 |
| project registry (`project[ _-]?registry`) | 8/3 | 281/33 | 4/3 | 13/9 | 0 | 0 | 14/8 | 20/7 | 4/3 | 0 |
| symbol graph (`symbol[ _-]?graph`) | 3/3 | 0 | 0 | 1/1 | 2/2 | 1/1 | 1/1 | 0 | 0 | 3/3 |
| code graph (`code[ _-]?graph`) | 11/5 | 34/17 | 11/7 | 9/8 | 5/3 | 0 | 12/5 | 1/1 | 15/9 | 0 |
| code intelligence (`code[ _-]?intelligence`) | 15/5 | 32/14 | 13/6 | 32/20 | 2/2 | 0 | 15/4 | 3/2 | 0 | 0 |
| gitnexus (`gitnexus`) | 3/2 | 22/4 | 1/1 | 48/25 | 2/2 | 0 | 4/1 | 10/2 | 0 | 0 |
| federation (`federation`) | 50/4 | 95/10 | 10/2 | 31/4 | 1/1 | 0 | 42/2 | 18/4 | 0 | 1/1 |
| cross-project (`cross[ _-]?project`) | 30/10 | 110/50 | 35/8 | 8/7 | 4/4 | 0 | 58/10 | 67/22 | 6/2 | 6/4 |
| Living Brain (`living[ _-]?brain`) | 16/3 | 28/10 | 26/7 | 14/11 | 0 | 0 | 19/3 | 0 | 0 | 0 |
| cleo-nexus (`cleo-nexus`) | 2/2 | 67/28 | 21/6 | 5/3 | 0 | 0 | 19/7 | 13/2 | 224/80 | 10/3 |
| cleocode.dev (`cleocode\.dev`) | 8/4 | 28/12 | 7/3 | 8/4 | 0 | 0 | 1/1 | 11/2 | 82/22 | 14/5 |
| nexus cloud (`nexus[ _-]?cloud`) | 18/3 | 30/17 | 5/4 | 0 | 0 | 0 | 0 | 1/1 | 5/3 | 3/3 |
| cleo cloud (`cleo[ _-]cloud`) | 78/10 | 174/36 | 43/4 | 1/1 | 2/2 | 0 | 6/3 | 0 | 78/20 | 2/1 |
| vault (`vault`) | 40/12 | 436/70 | 56/16 | 21/3 | 1/1 | 0 | 2/2 | 12/2 | 49/15 | 1/1 |
| cleo service (`cleo service`) | 15/3 | 3/3 | 5/4 | 7/2 | 0 | 0 | 0 | 0 | 0 | 0 |
| sync stream (`sync[ _-]?streams?`) | 0 | 5/4 | 0 | 0 | 0 | 0 | 0 | 0 | 1/1 | 0 |
| change journal (`change[ _-]?journal`) | 5/3 | 58/20 | 8/6 | 0 | 0 | 0 | 7/4 | 0 | 4/3 | 0 |
| device key (`device[ _-]?keys?`) | 0 | 20/10 | 3/3 | 0 | 0 | 0 | 4/1 | 0 | 433/41 | 0 |
| machine-key (`machine[ _-]?key`) | 9/4 | 154/24 | 7/3 | 0 | 0 | 0 | 9/2 | 35/4 | 26/8 | 1/1 |
| cloud sync (`cloud[ _-]?sync`) | 5/2 | 76/19 | 10/4 | 1/1 | 1/1 | 0 | 0 | 24/1 | 5/2 | 1/1 |
| brain (`brain`) | 454/56 | 2543/357 | 467/56 | 593/112 | 57/26 | 2/1 | 614/25 | 494/40 | 101/12 | 0 |
| brain.db (`brain\.db`) | 78/27 | 505/150 | 57/18 | 44/24 | 5/4 | 0 | 61/12 | 114/25 | 12/5 | 0 |
| brain_patterns (`brain_patterns`) | 3/1 | 163/56 | 5/3 | 16/7 | 0 | 0 | 28/6 | 5/3 | 26/17 | 0 |
| brain_learnings (`brain_learnings`) | 3/1 | 145/53 | 4/2 | 15/7 | 0 | 0 | 22/6 | 5/3 | 22/14 | 0 |
| brain_observations (`brain_observations`) | 14/2 | 309/87 | 15/7 | 31/9 | 0 | 0 | 24/7 | 12/6 | 30/15 | 0 |
| brain_decisions (`brain_decisions`) | 3/1 | 224/67 | 14/5 | 23/9 | 0 | 0 | 31/7 | 14/6 | 27/14 | 0 |
| page graph (`(brain_)?page[ _-]?(graph\|nodes?\|edges?)`) | 15/4 | 261/41 | 12/7 | 60/7 | 0 | 0 | 79/7 | 12/4 | 35/14 | 0 |
| memory (`memory`) | 807/64 | 2387/426 | 566/70 | 382/132 | 117/39 | 5/1 | 642/37 | 502/45 | 90/29 | 58/32 |
| cleo memory (`cleo memory`) | 125/7 | 102/52 | 14/7 | 10/8 | 48/16 | 2/1 | 76/11 | 23/8 | 1/1 | 1/1 |
| attention (`attention`) | 66/11 | 113/28 | 41/9 | 0 | 7/7 | 0 | 9/6 | 2/2 | 16/5 | 16/6 |
| sticky (`sticky`) | 120/9 | 352/40 | 90/7 | 8/5 | 29/9 | 0 | 143/10 | 11/5 | 1/1 | 0 |
| sentient (`sentient`) | 190/22 | 586/110 | 93/21 | 33/6 | 0 | 0 | 45/9 | 48/13 | 46/37 | 0 |
| dream (`dream`) | 37/11 | 266/39 | 18/4 | 0 | 0 | 0 | 41/2 | 11/3 | 0 | 0 |
| deriver (`deriver`) | 0 | 85/16 | 5/2 | 0 | 0 | 0 | 6/1 | 2/2 | 3/1 | 0 |
| PSYCHE (`psyche`) | 1/1 | 115/36 | 29/9 | 10/4 | 0 | 0 | 0 | 2/2 | 0 | 0 |
| conduit (`conduit`) | 40/11 | 785/128 | 109/29 | 140/37 | 9/5 | 0 | 191/21 | 330/24 | 12/3 | 53/12 |
| signaldock (`signaldock`) | 60/15 | 394/72 | 92/16 | 53/20 | 4/2 | 0 | 41/13 | 251/19 | 30/7 | 126/19 |
| docs store (`docs?[ _-]?store`) | 14/7 | 65/38 | 12/11 | 0 | 3/2 | 0 | 9/4 | 1/1 | 0 | 0 |
| blob manifest (`blob[ _-]?manifest`) | 0 | 15/8 | 1/1 | 0 | 0 | 0 | 1/1 | 0 | 2/2 | 0 |
| attachment (`attachments?`) | 145/15 | 1176/126 | 260/31 | 1/1 | 16/6 | 0 | 27/8 | 36/8 | 117/53 | 14/7 |
| llmtxt (`llmtxt`) | 22/6 | 393/53 | 63/12 | 8/4 | 47/11 | 0 | 6/2 | 86/6 | 48/11 | 1/1 |
| mbx (`mbx`) | 32/7 | 74/12 | 13/4 | 41/5 | 31/7 | 0 | 5/3 | 9/1 | 182/32 | 699/92 |
| agentmbx (`agentmbx`) | 138/15 | 415/28 | 31/8 | 76/14 | 46/8 | 0 | 36/12 | 93/3 | 108/26 | 1870/144 |
| curator (`curator`) | 42/4 | 47/7 | 0 | 9/1 | 0 | 0 | 2/1 | 1/1 | 0 | 1/1 |
| selfimprove (`self[ _-]?improve`) | 31/6 | 95/23 | 9/3 | 0 | 0 | 0 | 2/2 | 0 | 2/1 | 0 |
| intelligence (`intelligence`) | 87/10 | 82/31 | 68/13 | 51/28 | 3/3 | 0 | 58/8 | 38/7 | 0 | 0 |
| reason (`reason`) | 534/80 | 4304/525 | 450/91 | 390/75 | 89/43 | 0 | 118/31 | 65/25 | 371/64 | 727/72 |
| knowledge (`knowledge`) | 31/8 | 155/50 | 27/14 | 41/18 | 24/10 | 3/1 | 28/7 | 33/14 | 12/10 | 1/1 |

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
- **Conflicts:** the product is "Cleo Nexus" but its CLI verb is `cloud`, while `cleo nexus` is the local registry and graph (C1, C2). "Cleo Cloud" appears 78 times in the CLI and 174 times in core as a second product name. `cleo login` serves both the Nexus account and LLM providers.

### C5. Vault
- **Names:** "vault", "cloud vault", `nexus-vault`, `cleo-vault`, "service vault", "universal service vault", `VaultError`, `cleo service`.
- **Code owner:** (a) the **cloud vault**: `core/src/cloud/nexus-vault-keys.ts`, contracts `nexus-vault.ts`, `cleo cloud vault`. It holds E2E-encrypted snapshots in R2 (cleo-nexus README, Stage B). (b) The **service vault**: `core/src/store/service-connections-accessor.ts`, `service-oauth.ts`, `service-injection.ts`, `service-host-matcher.ts`, `openServiceVaultAtPath`, contracts `vault/` and `SERVICE_PROVIDERS` (epic T11765, saga SG-VAULT-CORE T10409). It is a local encrypted store of third-party service credentials (github, google, notion …) with policy-before-decrypt egress. Its CLI is `cleo service connect|list|revoke|status` (`packages/cleo/src/cli/commands/service.ts`, help text "Connect, list, revoke, and inspect service-vault credentials"); each verb delegates to a core `service.*` op.
- **Conflicts:** one word names two unrelated stores: an encrypted backup store reached through `cleo cloud vault`, and a local credential store reached through `cleo service`. Neither CLI name says which vault it is.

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
- **Names:** "device key" (cleo-nexus: 433 matches in 41 files; core: 20), "device", "device assertion", `machine-key` (local-only).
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
| C4 | Cloud service | **Cleo Nexus** (product), CLI `cleo nexus` once C1 and C2 have moved, **or** keep `cleo cloud` (owner Q1) | Drop "Cleo Cloud" from strings (78 in CLI, 174 in core). Make `cleo login nexus` canonical. | medium | `cleo cloud` kept as an alias if the verb moves |
| C5 | Vault | **vault** = the Nexus cloud vault only (E2E snapshots, `cleo cloud vault`); the local store becomes **service credentials**, keeping the existing `cleo service` CLI | Keep `cleo service connect/list/revoke/status` unchanged. Replace "service-vault" with "service credentials" in its help text and in user-facing strings. Keep `openServiceVaultAtPath` exported as a deprecated alias of a renamed export. | small (the CLI verbs stay; core has 436 word-bounded `vault` matches, but only `service.ts` help and about 15 `cleo service` mentions are user-facing) | no CLI alias needed; deprecated SDK export alias for one major |
| C6 | Sync | **sync** = the replication journal only (`cleo sync status/enable/disable`, `cleo nexus push/pull`) | External-provider links (`cleo sync links`, `links remove`, `reconcile`) move to a new top-level `cleo links` group (`list`, `remove`, `reconcile --provider`). Not `cleo import`: that verb already imports tasks from an export package (`import.ts`: "Import tasks from export package"), so adding provider reconcile there would overload it. `links` exists today only as a subcommand (`sync links`, `research links`, `review links`), never as a root verb, so the new group clashes with nothing. `nexus sync` becomes `cleo project refresh`. `docs sync --from` becomes `cleo docs ingest`. `cleo remote` is deprecated (owner Q3). | medium | aliases; `cleo remote` warns, then is retired |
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
- **B: Nexus = local registry plus code graph; the cloud is "Cleo Cloud".** Rename the product in cleo-nexus web and docs (224 `cleo-nexus` and 82 `cleocode.dev` matches there). Smaller CLI change, but it contradicts the shipped web brand and ADR-095 and ADR-100.
- **C: Leave it.** Zero cost. Agents and users keep confusing `cleo nexus` (local) with Cleo Nexus (cloud).

**Q2. BRAIN or memory as the user-facing name?**
- **A (recommended): "memory" everywhere a user or agent types.** Fold `cleo brain` into `cleo memory`. BRAIN remains the architecture name in ADRs. Cost: medium.
- **B: "BRAIN" everywhere.** Rename `cleo memory` to `cleo brain` and the `memory` dispatch domain. This touches 47 ops, `cleo memory observe` in CLEO-INJECTION and every skill. Cost: large.
- **C: Keep both groups and only remove duplicate verbs.** Cost: small. The naming split remains.

**Q3. What does "sync" mean?**
- **A (recommended): sync = the replication journal only.** External-provider links move to a new top-level `cleo links` group (not `cleo import`, which already imports tasks from an export package), `nexus sync` becomes `project refresh`, `docs sync --from` becomes `docs ingest`, and `cleo remote` is deprecated. Cost: medium.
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
