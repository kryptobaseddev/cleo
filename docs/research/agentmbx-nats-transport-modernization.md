# AgentMBX and NATS transport modernization inventory

## Summary

AgentMBX already supplies persistent signed mailboxes, multi-recipient and role/task/project routing, local SQLite transactions, daemon-hosted MCP sessions, offline outboxes, relay replay, idempotent sends, and provider-neutral claim/release continuity. CLEO already treats AgentMBX as its messaging layer and retains the task ledger. The first modernization slice should remove CLEO's per-operation CLI process overhead through a versioned daemon socket API while preserving CLI fallback and existing security boundaries.

NATS contributes architectural patterns, not a runtime dependency: separate ephemeral notification from durable streams, make consumer progress explicit, bound pulls by count and bytes, propagate only declared interest across an outbound edge link, and keep tenant and authority boundaries explicit.

## Evidence classes

- **Source evidence:** file and symbol references in cleocode and agentmbx checkouts listed below.
- **Maintainer evidence:** agentmbx-lead message 01MAAQQEE2TQJX7JQGACTK1TYF accepted the ownership split and supplied approximate CLI/daemon costs.
- **Live observation:** AgentMBX 0.5.92 on macOS arm64 reported a reachable daemon, 41 relayed and 39 in-process MCP sessions, connector skew, stranded backlogs, one unreachable LAN peer, and one relay delivery awaiting receipt. `agentmbx doctor --json` exited 2 because warnings exist; this is a diagnostic observation, not a clean bill of health.
- **Runtime performance evidence:** the unchanged local baseline and T929 checkpoint are recorded below with artifact hashes, versions, workloads, and independent review. The first attempted synthetic benchmark did not start because CLEO returned exit 75, `E_RESOURCE_EXTERNAL_PRESSURE`, after 120 seconds; later admitted runs produced the recorded results. The locked local direct and group results exceed 100x; cloud and two-host edge results remain unmeasured.

## Current message architecture

### Local send and persistence

1. MCP `mbx_send`, CLI send, and `agentmbx/core` converge on `MbxNode.send` in the AgentMBX node module.
2. Routing resolves direct names, multiple recipients, `role:`, `task:`, project aliases, lead tokens, and paired hosts before the host signature is finalized.
3. Message, local deliveries, remote outbox rows, and the optional idempotency key commit in one SQLite transaction. A duplicate key returns the original send outcome rather than creating a second message.
4. Local delivery updates notification markers. Wake policy then uses harness hooks or MCP notifications. Informational full reads auto-ack; requests and work remain open until answered or explicitly acked.

The store is host-side and persistent. Personas survive release and subsequent claims. Identity leases, signed host envelopes, owner policy, origin provenance, and writer fences remain separate from message content.

### Daemon and harness connections

The daemon listens on loopback TCP and a private Unix socket. The MCP relay in the AgentMBX relay module hosts per-session MCP servers on the daemon's store connection while session shims forward stdio over Unix sockets. The same socket already answers Claude prompt and post-tool fast paths. This is the existing architectural precedent for a CLEO request/response API.

The live doctor observation identifies a first-class optimization target: 39 in-process MCP servers still consume approximately 2 GiB in aggregate, while 41 sessions use the daemon relay. These are sessions whose connector predates the relay or whose harness launched `agentmbx mcp` directly. Migrating them is part of the performance and memory work, and matches the external memory pressure observed by CLEO. Performance and conformance fixtures must record connector version and path rather than assuming all sessions use the daemon.

### CLEO adapter paths

CLEO's default adapter in `packages/core/src/orchestrate/agentmbx.ts` uses `execFile` with argv, a 3-second default deadline, and no shell interpolation. Sends retry timeout/busy outcomes at most three times with the same idempotency key. The same file also has an `agentmbx/core` adapter for send and inbox, but it opens and closes a mailbox and SQLite store per operation.

Current operation inventory:

| CLEO operation | Current AgentMBX calls |
|---|---|
| Send | One CLI process per attempt; at most three for timeout/busy with an unchanged idempotency key |
| Inbox/status | One process per read |
| Identity claim/release | One process per mutation |
| Resolve lead mailbox | Identity list plus status when a holder exists |
| Guarded lead dispatch | Status check plus lead resolution; up to three calls before a spawn, with some spawn paths repeating resolution |
| Orca worker report | One to three sends using the durable report key |
| Briefing stuck-agent check | Identity list and agents roster in parallel |
| Nexus host presence | Identity list once per 60-second presence pass |
| Account/link status | Account status and Nexus status in parallel |
| Resume task mail | Current source batches up to ten task IDs into one `search --tasks`; an early and optional follow-up read may occur. Legacy fallback probes once and runs remaining searches concurrently |

T15265's ten sequential MBX calls describe installed CLEO 2026.12.13. Current source already contains batching and concurrent fallback. Comparison runs must name both CLEO and AgentMBX versions and SHAs so an installed improvement already present in source is not misattributed to the socket work.

### Cross-host and cloud relay

The LAN outbox retries due rows with backoff. After two failed LAN attempts, relay v2 persists sealed wire bytes before its first push and reuses those bytes for retries. A sender removes an outbox row only after a valid relay accept signed by the pinned relay key, then tracks delivery receipts and expiry. Receiving applies or quarantines messages, checkpoints, and acknowledges through a contiguous sequence. Epoch changes and restores cause explicit replay/re-push behavior. Delivery remains at least once and relies on idempotent application and deduplication.

The stateless relay client supports cloud identities without a local AgentMBX store. CLEO's relay-direct RPC adapter pulls, opens, holds, replies, and cumulatively acknowledges through completed sequence numbers. PR #3436 adds durable grant and operation-result stores that preserve replay and recovery across listener restarts, including owner-certified and reusable-grant outcomes; an unresolved pending outcome fails closed without redispatch.

Nexus issues identity assertions and relay grants and stores presence. It does not read sealed bodies or become the mailbox authority. CLEO host presence currently posts at 60-second intervals with a 180-second TTL. Private keys stay host-side.

### Catch-up and task coordination

Replay uses mailbox visibility sequence numbers, epoch-bounded cursors, finite snapshots, page limits, byte limits, and scan limits. Oversized items become stable omission IDs retrievable through a full read. Catch-up checkpoints advance monotonically only after the caller captures a page. Replay and catch-up never acknowledge work or grant authority.

Task/v1 already defines signed intent, applied, and refused stages for claim, release, progress, block, unblock, decompose, handoff, review request, verdict, and done. Signed metadata contains operation, task, sequence, project, optional epoch, expiry, and operation-specific control fields. Actor attribution comes from verified envelope identity, not payload claims. CLEO remains the ledger and authority.

## Daemon RPC v1 contract

AgentMBX T929, branch `t929-daemon-rpc`, defines the draft `MBXRPC1` transport; its PR becomes authoritative when opened. One request uses one connection to `$MBX_HOME/mcp.sock`. The caller sends `MBXRPC1 <base64(JSON request)>\n` and half-closes; the daemon answers `<base64(JSON response)>\n` and closes. The existing header-size bound applies. The daemon derives caller pid from peer credentials, never request arguments.

The request carries `v`, caller correlation `id`, `verb`, CLI-shaped `args`, and `deadline_ms`. Initial verbs are version, send, inbox, status, identity.list, identity.claim, identity.release, agents, and search.tasks. Version returns supported RPC versions and verbs and may be cached per CLEO process until a connection error. Login, Nexus, fleet, setup, and doctor stay on the CLI initially.

A successful response echoes the correlation id and returns data byte-identical to CLI `--json`. An error carries code, message, optional fix, and outcome `none`, `unknown`, or `committed`. `none` permits retry or CLI fallback. `unknown` permits fallback only for send with the same idempotency key. `committed` reports that the write happened even if post-processing failed. Connection failure, missing socket, missing response line, or transport timeout falls back to CLI; a send fallback always reuses its original idempotency key. Busy storage returns `E_BUSY` with outcome `none`. Deadlines remain bounded independently for every call.

## Reliability and interoperability gaps

1. CLEO pays Node startup, module loading, SQLite open, and process teardown for each ordinary CLI operation. Maintainer measurements are approximately 130 ms for `--version`, 400 ms for a real command, and under 1 ms for an equivalent daemon answer. These numbers motivate measurement; they are not this lane's benchmark result.
2. `mbx_reply` lacks an idempotency key. A timed-out send has an unknown outcome, so callers must inspect thread/receipt state rather than blindly resend.
3. Durable consumer progress, backlog floor, and acknowledgement visibility need the T928 contract. T928 implementation and two-host conformance belong to their existing owners.
4. The baseline now covers local direct/group delivery, notification latency, and 10,000-item replay with token accounting. Equivalent daemon comparisons, catch-up latency-versus-backlog runs, and cloud/two-host measurements remain open.
5. Large historical backlogs need reversible archive behavior (AgentMBX T927). Resume-time provenance failures are tracked separately in AgentMBX T914.
6. Since T913 (0.5.91+), forwarded and owner-transferred mail never wakes, never counts as needs-reply, and is never auto-acked; counts split live from forwarded mail. Stranded personas, reversible archive, and remaining live-backlog accounting still need reliability coverage.
7. Group routing exists through fan-out and role/task/project addresses, but durable group/thread membership, per-member progress, and portable group catch-up need explicit conformance coverage.
8. A versioned provider-neutral conformance suite must prove release-and-claim continuity across at least two harnesses without copying lease credentials or relying on harness-local memory.

Maintainer-reported fixed behavior also needs regression evidence: since T922, notified mail stays quiet across MCP key rotation on the same thread and self-sent mail never wakes. AgentMBX 0.5.91+ has had no duplicate wakes reported from the former replay-storm behavior.

## NATS design comparison

Sources: https://nats.io/ , https://docs.nats.io/concepts/jetstream , https://docs.nats.io/learn/jetstream/pull-consumers , and https://docs.nats.io/learn/topologies/leaf-nodes .

| NATS mechanism | Decision for AgentMBX | Rationale and application |
|---|---|---|
| Core publish/subscribe | Adapt | Keep wake/interest notification ephemeral and separate from durable mail. A missed wake must leave the durable inbox unchanged. |
| Subject-based routing | Adapt | Use versioned mailbox, project, thread, role, and task addressing with authorization checks. Do not expose arbitrary unauthenticated subject wildcards. |
| JetStream streams | Adapt | Model durable mailbox history as a sequenced stream with explicit retention and restore epochs. Existing SQLite and relay storage remain the implementation. |
| Durable consumers | Adopt concept | Persist per-persona/group replay positions independently of read and acknowledgement state. Commit only after durable capture. |
| Explicit acknowledgement | Adopt concept | Separate delivered, read, processed/acked, and refused. Redeliver unacked work without treating duplicates as new intent. |
| Pull batch and expiry | Adopt concept | Bound every read by message count, bytes, scan work, and deadline. Empty pages and partial batches are normal outcomes. |
| Max acknowledgement pending | Adapt | Add byte-aware in-flight limits and backpressure so a large batch cannot exhaust memory or hide live obligations behind backlog. |
| Queue groups/worker pools | Adapt carefully | Support coordinated workers only when task authority and per-recipient semantics remain explicit; group conversation must not become competing-consumer delivery. |
| Leaf nodes | Adapt | A host/edge daemon initiates an outbound relay connection, hides local clients behind it, and carries only declared project/mailbox interest. Offline operation continues locally. |
| Accounts and tenant isolation | Adopt concept | Keep project/org scope in signed admission and conformance tests. Relay-readable metadata never expands authority. |
| Key-value/object stores | Defer | Existing CLEO/BRAIN/docs stores own these concerns. Do not duplicate them into the messaging protocol without a measured requirement. |
| NATS server or client dependency | Reject | Reuse protocols and design lessons while preserving AgentMBX's standalone implementation and current wire compatibility. |

## Joint baseline contract

Use two isolated homes and the existing pair-host fixtures. Record machine, OS, CPU, Node, CLEO and AgentMBX versions, source SHAs, connector path, relay version, payload bytes, recipient count, concurrency, durability, warm/cold state, network profile, warm-up, sample count, and randomization seed.

Scenarios agreed with agentmbx-lead:

1. CLEO send to a local agent: CLI process versus daemon socket.
2. Send to recipient hook/notification latency.
3. Inbox and status reads against a 1,000-unread mailbox.
4. Cross-host send to remote apply through the relay.
5. Catch-up after 10,000 historical items, including bytes/tokens and stable-ID retrieval.

Report p50, p95, p99, throughput, CPU, memory, storage, retries, duplicates, loss, and invalid runs. Direct and group workloads remain separate. The target is 100× lower p95 for each applicable scenario; where network or storage floors prevent it, report the measured floor and best result rather than averaging it into a misleading aggregate.

## Ownership and implementation sequence

- **AgentMBX lead:** T929 versioned daemon socket API on `t929-daemon-rpc`, store/delivery semantics, T914, T927, and reply idempotency follow-up.
- **CLEO messaging optimizer:** CLEO call inventory, socket adapter with CLI fallback, and comparison harness.
- **Axiom recovery verifier:** T928 relay consumer conformance and independent verification.
- **CLEO lead:** sync, Nexus presence and lease coordination, and CLEO review.

ADR-100 remains the ownership and security baseline. Any change to its interfaces or invariants requires its recorded owner-decision amendment process. Production deployment and live-data migration are outside this work's autonomous scope.

Initial sequence: finish the socket request/response and unknown-outcome contract; implement the unchanged comparison harness; record valid baselines; add the CLEO socket adapter with CLI fallback; run correctness and reliability tests before performance comparisons; then apply the measured path to resume, spawn, lead dispatch, reporting, presence, and catch-up consumers.

## Question

Which changes to AgentMBX and CLEO produce verifiable improvements in delivery latency, reliability, interoperability, and catch-up cost while preserving ADR-100 authority, encryption, and ownership boundaries?

## Findings

The durable store, signed envelope, relay, persona, replay, and task-coordination foundations already exist. The first measured optimization candidate is CLEO's CLI process boundary: the daemon already provides the low-latency local path needed for a versioned adapter. NATS contributes durable-consumer, bounded-pull, explicit-acknowledgement, backpressure, and outbound leaf-link patterns. The locked local benchmark establishes more than 100x lower direct and group p95 and more than 50% fewer replay tokens. Two-host cloud/edge performance and the remaining conformance criteria stay open.

## Sources

- CLEO: packages/core/src/orchestrate/agentmbx.ts; packages/core/src/sessions/resume-intent.ts; packages/core/src/sessions/resume-board.ts; packages/core/src/orchestrate/lead.ts; packages/core/src/orchestration/lead-command-runner.ts; packages/core/src/orchestrate/orca-execution.ts; packages/core/src/cloud/nexus-agentmbx-link.ts; packages/core/src/cloud/nexus-host-presence.ts; packages/runtime/src/gateway/mcp/cleo-rpc-agentmbx.ts; packages/runtime/src/gateway/mcp/cleo-rpc-relay-direct.ts; docs/adr/adr-100-cleo-and-agentmbx-joint-architecture.md.
- AgentMBX: src/core.ts; src/node.ts; src/store.ts; src/mcp-relay.ts; src/sync-daemon.ts; src/relay-v2.ts; src/relay-stateless.ts; src/replay.ts; src/catchup.ts; src/task-coord.ts; scripts/benchmark-mailbox.mjs; scripts/bench-prompt-hook.mjs; scripts/bench-mcp-writes.mjs; AgentMBX PR #522 (T929 daemon RPC).
- NATS: https://nats.io/ ; https://docs.nats.io/concepts/jetstream ; https://docs.nats.io/learn/jetstream/pull-consumers ; https://docs.nats.io/learn/topologies/leaf-nodes .
- Maintainer coordination: AgentMBX messages 01MAAQ7CE6JY7VSS4C2PVQAEBJ, 01MAAQQEE2TQJX7JQGACTK1TYF, 01MAAQWYSTHEM04N1A84GK9WQS, and 01MAAR469RTH5HC1NZB8H1JPRH; CLEO coordination message 01MAAQ8ES81PX0G7NQ01SXVQFR; independent replay receipt f4ac1b29.

## Measured baseline and T929 checkpoint

The unchanged CLEO baseline is PR #3359 head 9fa9fb5c1, with artifact SHA-256 0481101f6c96894f945292ada80158fcc967db22be97a813160ec9d561e6d596. On an Apple M5 Pro with Node 26.12.1, AgentMBX 0.5.92, 10 runs, 1 KiB payloads, 1,000-message backlog and 10,000-message history, direct p95 is 624.375 ms, group p95 435.905 ms and notification p95 145.693 ms. Full replay verified 10,011 stable IDs and exact bodies, including 10,000 required facts, with 5,831,424 cl100k input tokens. Independent replay passed and all five baseline criteria have non-author verdicts. These are baseline measurements, not a claimed improvement.

T929 head 4081046e20240aa9d3cd94c401361727e32c573d also passed the isolated CLEO direct-send adapter integration with no CLI fallback; that fixture does not exercise group RPC. Its own 30-run benchmark reports RPC versus CLI p95: version 0.2/147.5 ms, identity.list 0.7/186.8 ms, agents 0.3/192.0 ms, status 51.7/187.5 ms, leased inbox 190.4/329.4 ms and leased send 168.1/406.5 ms. Thus send is 2.42x and status 3.63x, while 100x remains open. Peer lookup, ancestry/lease inspection, store/statement reuse and the send transaction are the next profiling targets.

Cloud and two-host edge performance remain unmeasured; no network floor or deployment claim is inferred. The durable adapter comparison must use the unchanged baseline workload and retain full replay and recall checks.

## Verified local optimization and task coordination checkpoint

The checked-in candidate receipt is scripts/bench/agentmbx-rpc-0.5.104-candidate.json at PR #3441 commit 12251b680, with provenance commit 2419195f087e4c76ff6b873350950b2205bbaceb. Direct and group p95 figures use 10 runs and therefore sit close to the slowest run; replay p95 uses 201 runs. The acknowledgement check is one 166.240 ms sample and restart-recovery is one 334.797 ms sample; these count-1 observations are not percentile estimates. Its comparison baseline is scripts/bench/agentmbx-baseline.json at CLEO commit 8150f27: direct p95 344.038 ms and 5,741,700 replay tokens, distinct from the original #3359 baseline above. Against that baseline with unchanged workload and durability settings, direct p95 is 2.974 ms (115.682x lower), and group p95 is 2.588 ms versus 363.809 ms (140.575x lower). Replay p95 is 209.559 ms (4.652x lower). Replay, acknowledgement, and restart-recovery checks all ran on the CLI transport rather than RPC. Replay uses 2,750,325 cl100k tokens versus 5,741,700 (52.099% fewer), with all 10,012 stable identifiers and exact bodies passing. Throughput, p99, CPU, memory, and storage overhead remain separately recorded in the artifact rather than being averaged into the headline figures.

Task coordination is implemented in PR #3436. It includes durable single-use grant consumption, restart replay, listener ownership and atomic stale recovery, full reconciliation of expired applied intents, retained-epoch and active-holder checks across guarded task/v1 writes, with applied markers on every guarded write, continued draining after task-pending rows, caller-scoped reverse-projection dedupe, local-refusal coalescing, and suppression of every dry-run response. The canonical T14981 changeset records the protocol and its verification.

The Nexus mutation grant is carried only as an opaque compact JWS in the sealed task-body/v1 mutation_grant field, with no relay-readable metadata fallback; AgentMBX PR #561 merged that parser contract. Overrides are capability-scoped: `tasks.claim:takeover` authorizes expired-lease takeover, `tasks.update:force` authorizes forced blocked/pending updates, and `tasks.unclaim:force` authorizes forced release. Takeover remains fail-closed until Nexus #147 issues `rule_id` and those exact capability strings; lead-delegated overrides also remain closed until authoritative lead registration lands. Independent AgentMBX and CLEO verdicts remain pending on the corrected heads. Four-harness adversarial coordination is recorded below; a real two-host cloud/edge run remains open because no approved second host is available. Live CLI/model evaluation is not-run.

## Cross-harness adversarial coordination proof

The MCP task-metadata path requires AgentMBX ≥ 0.5.108, the release that carries signed metadata through mbx_send. Older installs must be upgraded before using this integration.

T15475 report version 1 executes the real Claude Code, OpenCode, Codex and Kimi provider adapter modules and MCP transports in separate OS processes against an MbxNode and MCP relay started from AgentMBX source, isolated CLEO stores, native identity leases and real Ed25519-signed grants. The fixture does not exercise the shipped `agentmbx daemon` entrypoint or the Nexus JWKS verifier; grants are verified by a local Ed25519 fixture verifier. Sender allow-lists are pinned to the registered host's current and retired key fingerprints and are never learned from incoming envelopes. All four harnesses pass all nine shared scenarios: cross-harness persona refusal, clean release and restart re-claim without a task-epoch change; authorized claim and done application; actual inbound results reported to the orchestrator task group; duplicate and redelivery replay protection; stale-epoch refusal; signed handoff; unauthenticated-sender drop with no signed reply; and an actual SIGKILL after CLEO commits but before the operation-result audit, followed by listener restart and exactly-once applied recovery.

Signed result metadata is verified, including applied handoff and E_TASK_OP_UNSUPPORTED for a role-targeted handoff. Live CLI/model execution is not-run; these are protocol and transport proofs, not model-harness evaluations. T3 Code and Antigravity remain discovery-tier, and Pi remains frozen under ADR-098. A physical two-host cloud/edge run remains open.
