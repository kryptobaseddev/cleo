# ADR-101: Runtime and Language Strategy — Rust Hot-Path Kernel & Native Daemon with Thin Node.js Shell

## Status

Proposed (Draft for owner decision).

## Date

2026-12-21

## Scope and Lineage

- **Saga:** `T15354` (`SG-CLEO-SIMPLIFY`) · **Epic:** `T15357` · **Task:** `T15379`
- **Amends:** `ADR-004` (TypeScript-First Architecture), `ADR-010` (SQL Engine & ORM Layer Selection — extends store engine layer to include bundled `rusqlite` for hot paths alongside `node:sqlite`), `ADR-078` (Boundary Registry — promotes `store` hot paths and `daemon/mcp` read transport to Rust)
- **Companion Research:** [runtime-language-strategy-benchmarks](../research/runtime-language-strategy-benchmarks.md) (`cleo docs fetch runtime-language-strategy-benchmarks`)
- **Related:** `ADR-087` (Worktree FFI Topology), `ADR-097-A1` (`adr-097-a1-integrate-goal-runtime`), `T15341` (Performance Scorecard), `T15358` (Baseline & Parity Suite), `T15360` (`cleo-simplify-baseline-loc-duplicates`), `T15378` (Lazy SQLite Extension Loading)

---

## Context

Owner directive (2026-12-21) asks for an evidence-backed decision on whether CLEO should stay on Node.js, switch to Bun, or move to a Rust-first architecture to achieve saga `T15354`'s targets: half the code, 100% of capabilities preserved, up to 100x faster, and substantially lower memory footprint across macOS, Linux, Windows, and agent harnesses.

Baseline measurements at commit `1cdd0c16a9427f7d41154cd3234256bebc067c77` (full tables and exact commands in `runtime-language-strategy-benchmarks`, reproducible under `spikes/runtime-strategy/`):

- **Codebase shape (`T15360`):** `1,084,236` non-test TS source LOC (+ `40,270` Svelte + `843,840` TS test LOC across `2,588` Vitest files) vs `38,971` Rust source LOC across 10 crates.
- **Root cause of CLI slowness (Apple M5 Pro, 405-task synthetic store matching `T15341`):**
  - Bare Node `v24.21.0` floor is `33.5 ms` (`42.2 MiB`), and a zero-bundle `node:sqlite` `show` spike runs in `38.2 ms` (`49.2 MiB`).
  - Real cold `cleo show T003` takes `311.8 ms` (`132.5 MiB`) and `cleo find planner` takes `325.1 ms` (`139.8 MiB`) — **88% of cold latency (`~274 ms`) is CLEO's ~390-module JS/ESM graph**, not V8 boot or SQLite.
  - Real `cleo briefing` takes `878.5 ms` (`206.4 MiB`, **32 child spawns** on `T15341` CI); `done --plan` takes `609.0 ms` (**27 child spawns**).
  - One stdio Node MCP server (`cleo_session_board`) burns **346.6–435.4 MiB RSS** (`1,262–1,941 ms` cold boot + 1st call).
- **Bun `1.4.2` measured reality:**
  - Every real CLEO DB command (`show`, `find`, `resume`, `briefing`, `mcp:session-board`) **crashes on macOS** with `ERR_LOAD_SQLITE_EXTENSION` (`SQLITE_OMIT_LOAD_EXTENSION`) because Bun links Apple system SQLite and `dual-scope-db.ts` passes `allowExtension: true` (`T15378`).
  - Even on a zero-bundle `bun:sqlite` spike, `show` is `25.6 ms` (`25.2 MiB`) vs Node `38.2 ms` (`49.2 MiB`) — **1.49x** (and only **1.15x** on the 2.1 GiB real store: `57.0 ms` vs `65.4 ms`).
  - **361 test files** use Vitest-only APIs (`vi.advanceTimersByTimeAsync`, `vi.hoisted`, `vi.resetModules`, `vi.doMock`, `vi.importActual`) that break under `bun test` (verified live on `first-run-detection.test.ts`).
- **Rust `1.94.0` + bundled `rusqlite 0.32.1` measured reality:**
  - Stripped `2.0 MiB` native spike runs cold `show` in **`9.80 ms` (`4.69 MiB`)** and `find` in **`9.46 ms` (`4.89 MiB`)** — **31.8x–34.4x faster** and **28x less RAM** than cold Node `cleo`, and faster than the existing warm Node daemon (`15.06 ms`, `190.8 MiB` resident) with zero daemon.
  - Bundled `rusqlite` supports dynamic extension loading (`sqlite-vec`) identically on macOS, Linux, and Windows.
  - On the real **2.1 GiB / 251-table** snapshot (`8,290` tasks, `39,983` ACs), `sqlite_schema` parsing inside C `libsqlite3` takes **`24.97 ms`** on every cold open across all languages, whereas a second query on an open handle takes **`0.015 ms` (15 µs — 1,665x faster)**.
  - Existing `napi-rs` addons (`cant-napi`, `worktree-napi`) load and execute identically on Node 24, Node 26, AND Bun 1.4.2 at **`0.88–0.99 µs` per FFI call**.

---

## Decision

Adopt **Option D — Rust Hot-Path Kernel & Native Daemon with a Thin Node.js `>=24.16` TypeScript Shell**, with **Bun `>=1.4` supported as an embedder/host runtime** (not the primary CLI runtime).

### 1. Runtime & Language Policy

1. **Node.js `>=24.16.0` remains the canonical JS/TS runtime** for the TypeScript shell, orchestration, LLM SDKs, provider adapters, SvelteKit Studio, release tooling, and the 2,588-file Vitest test suite. CLEO will **not** migrate its primary CLI runtime or test runner to Bun.
2. **Bun `>=1.4` is a supported host runtime** for embedded harness consumers (specifically OpenCode plugins and `packages/goal` per `ADR-097-A1`). Compatibility is guaranteed in two layers:
   - Immediate: lazy extension loading (`T15378`) so read-only / non-vector paths open without `allowExtension: true`.
   - Strategic (Stage 3): `crates/cleo-store-napi` exposing bundled `rusqlite` (+ optional statically linked `sqlite-vec`) over N-API v4+, which runs natively inside Bun at `~0.9 µs/call` without macOS `setCustomSQLite`.
3. **Rust (`edition 2024`, MSRV `1.94`, bundled `rusqlite`) owns the hot-path kernel, native CLI front door, and resident daemon/MCP read server.** No big-bang rewrite of the ~1.08M TS codebase is authorized; every Rust migration is staged, measured, and parity-gated.
4. **SQL migrations remain the cross-language schema SSoT.** Drizzle SQL migration files (`packages/core/migrations/`) and SQLite invariant triggers (`Gate 36/37/38`) remain authoritative so both Rust (`rusqlite`) and TS (`node:sqlite` + Drizzle) operate safely on the exact same `cleo.db`.

### 2. Language Ownership Split (Amends `ADR-078` Boundary Registry)

- **Move to / expand in Rust:**
  - `crates/cleo-store` (new) — SQLite read queries, FTS5/vector search, hot-path task & goal store accessors, change-journal/sync writers (`rusqlite` bundled).
  - `crates/cleo-native` (evolved from `crates/cleo-warm-client`) — single stripped native CLI front-door binary (`~2–3 MiB`) handling hot read verbs directly and `exec`-falling back to `node bin/cleo.js` for all other verbs.
  - `crates/cleo-daemon` (consolidates `crates/cleo-supervisor` + `cleo-warm` daemon + stdio MCP read server) — single `~10–20 MiB` resident process holding persistent `rusqlite` connections and serving CLI socket requests, `resume`/`briefing`/`verify --plan`, and MCP `cleo_session_board`.
  - `crates/cleo-store-napi` (new, Stage 3) — N-API v4+ bindings so Node (`@cleocode/core`) and Bun (`@cleocode/goal`) share the Rust store kernel.
  - `crates/nexus-core` (new, Stage 3) — CPU-bound AST (`tree-sitter`) + graph (`petgraph`) indexing, retiring JS `graphology` and the 10 optional `tree-sitter-*` npm native builds.
  - Existing Rust cores stay canonical: `cant-core`/`cant-napi`/`cant-runtime`, `worktrunk-core`/`worktree-napi`, `lafs-core`/`lafs-napi`.
- **Stay TypeScript on Node `>=24.16` (consolidated & slimmed by `T15355`/`T15356`):**
  - `packages/studio` (SvelteKit frontend — TS always).
  - `packages/core/src/{llm,cloud,release,setup,init,orchestrate,doctor}` (LLM SDKs, cloud sync, GitHub/npm release orchestration, interactive wizards — network/I/O bound).
  - `packages/adapters` & `packages/caamp` (provider/harness config glue).
  - `packages/contracts` (TypeScript types, Zod v4 schemas, and JSON Schema SSoT).
  - `packages/goal` (subtree-imported from `open-goal` per `ADR-097-A1`; runs on both Node and Bun/OpenCode via `@cleocode/core/goal`).
  - `packages/cleo` thin CLI fallback for non-hot-path commands + `packages/skills`, `packages/agents`, `packages/git-shim`.

### 3. Staged, Independently Shippable Migration Path

Every stage ships independently, keeps instant fallback to `node bin/cleo.js`, and is **hard-gated** by:
- **`T15358` Capability Manifest & Parity Suite** (canonical LAFS JSON & exit-code equivalence between Rust and TS),
- **`T15341` Performance Scorecard** (measured wall-time & RSS win on identical fixture and hardware), and
- **`ADR-078` Boundary Registry** (amending `packages/contracts/src/boundary.ts` and removing superseded TS duplicates so dual implementations do not persist).

| Stage | Deliverable | Independently Shippable Value | Hard Exit Gate |
|---|---|---|---|
| **Stage 0** *(in flight)* | `T15358` parity suite, `T15341` `main` baseline, `T15378` lazy extension loading, `T15355`/`T15356` duplicate deletions | Unblocks OpenCode/Bun immediately; deletes ~159k+ duplicate/dead TS LOC before porting anything | `T15358` parity green; `T15378` Bun smoke green; `T15341` baseline committed |
| **Stage 1** | `crates/cleo-store` (read-only) + `crates/cleo-native` (evolved `cleo-warm-client`, 5-target npm bundle) for `show`, `find`, `list`, `current`, `next`, `docs fetch`, `memory find`, `session status` | Cold hot-path reads drop from `312–556 ms / 132–173 MiB` to **`~9–12 ms / ~5 MiB`** (**25x–35x faster, ~28x less RAM**) with zero daemon; works natively on Windows too | `T15358` byte-equivalent LAFS parity on all 8 verbs; `T15341` ≥25x cold speedup & ≥20x RSS reduction |
| **Stage 2** | `crates/cleo-daemon` (unified warm daemon + stdio MCP read server + native `resume`, `briefing`, `done --plan` without 7–32 child spawns) | Steady-state reads drop to **`1–5 ms`** (**60x–150x** over bare Node, amortizing 2.1 GiB 251-table schema parse to `15 µs`); replaces `191 MiB` Node warm daemon & `347–435 MiB` Node MCP server with one **`~15–20 MiB`** Rust daemon | `T15358` parity green for `resume`, `briefing`, `done --plan`, `cleo_session_board`; daemon/MCP RSS ≤25 MiB |
| **Stage 3** | `crates/cleo-store-napi` (hot mutations + `tasks_goal` + static `sqlite-vec`) & `crates/nexus-core` (`tree-sitter` + `petgraph`), deleting superseded TS store/nexus duplicates | Both Node and Bun/OpenCode share one Rust SQLite+vector engine at `~0.9 µs` FFI cost; removes 10 `tree-sitter-*` optional npm deps; completes `ADR-078` CPU-bound promotions | Gates 28/36/37/38 green; `T15358` parity green on Node 24, Node 26, and Bun 1.4; dual-impl gate green |

### 4. Distribution Policy

- **Stage 1–2:** Reuse the proven `warm-prebuild` 5-target CI matrix (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, plus `musl` for Alpine) and `install-launcher.js` probe-before-enable pattern inside `@cleocode/cleo`. Keep `bin/cleo.js` `#!/usr/bin/env node` intact for BusyBox/musl safety.
- **Package size guardrail:** Keep a single consolidated native CLI/daemon binary (`cleo-native` / `cleo-daemon`) rather than proliferating separate multi-MB binaries per crate. If total bundled native size in `@cleocode/cleo` exceeds **15 MiB unpacked**, transition to per-platform npm `optionalDependencies` packages or GitHub Release asset download with SHA-256 verification (the `cleo-supervisor` Pattern P2 from `T14179`) and seamless Node fallback.

---

## Alternatives Considered

1. **Option A — Stay Node-only (TS + `node:sqlite` + warm Node daemon):** Rejected as the end state. Warm Node daemon only covers 5 verbs while holding `191 MiB` resident RSS; cold commands remain `300–900 ms`, `briefing`/`verify` still spawn 27–32 subprocesses, and each Node MCP server holds `347–435 MiB` RSS. Fails the 100x and multi-agent memory goals.
2. **Option B — Switch primary CLI and test runtime to Bun:** Rejected. Breaks all CLEO DB commands on macOS (`SQLITE_OMIT_LOAD_EXTENSION`), yields only `1.15x–1.49x` on minimal SQLite spikes while leaving >150 ms of module-graph load intact, breaks 361+ Vitest test files (`vi.advanceTimersByTimeAsync`, `vi.hoisted`, etc.), and forces users/CI to install Bun alongside Node. Bun is instead supported cleanly as a host runtime (OpenCode) via `T15378` + `napi-rs`.
3. **Option C — Full big-bang Rust rewrite of ~1.08M TS LOC:** Rejected. 18–36+ month rewrite risk across LLM SDKs, adapters, SvelteKit Studio, and 2,588 test suites for diminishing returns on I/O-bound paths, while Stage 1–3 of Option D captures ~90–95% of the latency and memory gains at ~15–20% of the cost.

---

## Consequences

### Positive
- Delivers **25x–35x** cold CLI speedup (Stage 1) and **60x–150x** steady-state speedup (Stage 2) with **15x–30x lower memory per process/daemon/MCP server** — directly addressing host RAM pressure under concurrent agents.
- Preserves 100% of existing TS capabilities, npm install ergonomics (`npm install -g @cleocode/cleo`), Vitest test investment, Drizzle SQL migrations, and LLM SDK ecosystem.
- Permanently resolves OpenCode/Bun compatibility (immediate via `T15378`, complete with `sqlite-vec` via Stage 3 `cleo-store-napi`).
- Every stage is independently shippable and reversible via the existing `cleo-native → node bin/cleo.js` fallback.

### Negative / Trade-Offs
- Maintains a dual-language (Rust + TypeScript) monorepo with cross-language parity discipline (`T15358` + `ADR-078` dual-implementation gate) until superseded TS hot-path code is deleted at each stage exit.
- Adds SQLite query maintenance in Rust (`rusqlite`) for ported paths alongside Drizzle schemas, mitigated by keeping Drizzle `.sql` migrations + SQLite triggers as the single schema SSoT and gating every schema migration against both TS and Rust test suites.
- Release pipeline compiles and ships native binaries for 5+ targets (infrastructure already exists and runs in `28–197 s` in parallel in `release.yml`, with source-hash caching skipping unchanged crates in `11–16 s`).

---

## Open Questions for the Owner

1. **Confirm Option D (Rust hot-path kernel + native daemon, thin Node `>=24.16` TS shell, Bun supported as host runtime)** vs Option A (Node-only), Option B (Bun primary), or Option C (full Rust rewrite)? *(Recommended: Option D.)*
2. **Stage 1 native binary distribution:** bundle the ~2 MiB `cleo-native` binary for all 5 targets directly inside `@cleocode/cleo` (~10 MiB unpacked, zero install network calls, matches `cleo-warm` today — *Recommended for Stage 1*), or fetch per-platform binary from GitHub Releases at `postinstall` (smaller npm tarball, requires network at install, falls back to Node when offline)?
3. **Stage 3 `nexus-core` timing:** include `crates/nexus-core` (Rust `tree-sitter` + `petgraph`) in Stage 3 under saga `T15354`, or defer it to a follow-up epic after Stages 1–2 ship and `T15356` consolidation completes *(Recommended: defer until Stage 2 ships and `T15341` scorecard confirms next bottleneck)*?

---

## References

- Research & raw measurements: [runtime-language-strategy-benchmarks](../research/runtime-language-strategy-benchmarks.md) (`cleo docs fetch runtime-language-strategy-benchmarks`, `spikes/runtime-strategy/measurements-m5-pro-2026-12-21.json`)
- LOC & duplicate baseline (`T15360`): `cleo docs fetch cleo-simplify-baseline-loc-duplicates`
- Goal runtime integration: `cleo docs fetch adr-097-a1-integrate-goal-runtime`
- Prior ADRs: `docs/adr/adr-004-typescript-first-architecture.md`, `docs/adr/adr-010-node-sqlite-engine-choice.md`, `docs/adr/ADR-078-boundary-registry.md`, `docs/adr/ADR-087-worktree-ffi-topology.md`
- Performance Scorecard (`T15341`, PR #3373): GitHub Actions run `50755445984`

## Amendment of 2027-01-02 under D11321

Only this amendment is accepted. The preceding proposal remains proposed wherever this amendment does not explicitly adopt it.

Reviewed by the second CLEO lead, the AgentMBX lead and the AKB-core lead.

AgentMBX owns the message transport, in TypeScript today with Rust as the target, and the signed bytes, replay rules, leases, mail policy and owner approval of messages. CLEO never writes the mail store or signs an envelope. Require identical signed bytes against the same test vectors. Run no Rust writer beside the current daemon. Keep the macOS signing helper outside CLEO. AKB-core defines knowledge and memory revision semantics and enforces policy for the actor and grants supplied by the host. CLEO Docs retains its revisions, approvals and access rules under D11312. SQLite remains authoritative for memory until T16339 proves the switch. llmtxt supplies exact LTXP and LMD projections. A digest verifies content only. The host rechecks grants at delivery and returns indistinguishable responses for revoked and missing material.

NEXUS owns the global registry and cross-project control plane. Keep CANT and its language server separate. Move one operation at a time. Record the hardware, workload, fixture digest and rollback plan. Require T15358 parity on outputs, stable identifiers, exit codes, authorization, retries and crash recovery, then compare matched workloads under T15341. Report latency, memory, bytes, provider tokens and cost separately against the 100× target. Repair broken functions. Retire only superseded or duplicate implementations after independent review of parity, performance, restore and rollback evidence. Preserve migration utilities and archive legacy data with a manifest.
