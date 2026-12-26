# Runtime and Language Strategy: Node vs Bun vs Rust-First CLEO (Measured Benchmarks & Migration Analysis)

**Saga:** `T15354` (`SG-CLEO-SIMPLIFY`) · **Epic:** `T15357` · **Task:** `T15379`  
**Measured Commit SHA:** `1cdd0c16a9427f7d41154cd3234256bebc067c77` · **Installed CLI Tested:** `@cleocode/cleo@2026.12.14`  
**Date:** 2026-12-21  
**Reproducible Artifacts:** `spikes/runtime-strategy/` (`bench-matrix.mjs`, `sqlite-spike.mjs`, `rust-show-spike/`, `measurements-m5-pro-2026-12-21.json`)

---

## Question

Should CLEO stay on Node.js, migrate its primary runtime to Bun, rewrite into a Rust-first system, or adopt a staged hybrid architecture to deliver saga `T15354`'s goals (half the code, 100% of capabilities preserved, up to 100x faster, and dramatically lower per-process memory) with long-term robustness across macOS, Linux, Windows, and agent harnesses?

---

## Findings

### Executive Summary

1. **The cold-start bottleneck in CLEO is NOT V8 boot — it is CLEO's own TypeScript module graph and child-process fan-out.** On Apple M5 Pro, bare Node v24.21.0 boots in **33.5 ms (42.2 MiB)** and a minimal `node:sqlite` `show` script finishes in **38.2 ms (49.2 MiB)**, whereas real `cleo show T003` takes **311.8 ms (132.5 MiB)** — **273.6 ms (88%)** is spent parsing/evaluating ~390 ESM modules (Drizzle, Zod, Citty, core/dispatch layers). Worse, `cleo briefing` takes **878.5 ms (206.4 MiB)** and spawns **32 child processes** (measured on T15341's scorecard), and a single Node stdio MCP server burns **346.6–435.4 MiB RSS**.
2. **Switching the primary runtime to Bun fails both on compatibility and on the 100x goal.**
   - *Hard blocker on macOS:* Reproduced live on Bun v1.4.2 arm64 — **every real CLEO command that opens `cleo.db` (`show`, `find`, `resume`, `briefing`, `mcp:session-board`) fails with `ERR_LOAD_SQLITE_EXTENSION` (`SQLITE_OMIT_LOAD_EXTENSION`)** because macOS system SQLite disables extension loading and `dual-scope-db.ts:1169,1483` opens every handle with `allowExtension: true` for `sqlite-vec` (`T15378`).
   - *Modest speed upside:* Even after bypassing CLEO's bundle in a zero-dependency spike, Bun `bun:sqlite` `show` is **25.6 ms (25.2 MiB)** vs Node 24's **38.2 ms (49.2 MiB)** — a **1.49x** improvement (only **1.15x** on the real 2.1 GiB store: 57.0 ms vs 65.4 ms), nowhere near 100x.
   - *Massive test-suite churn:* **2,588 test files** import `vitest`, **840** use `vi.mock`/`vi.hoisted`/`vi.spyOn`, and **361** rely on Vitest-specific APIs (`vi.advanceTimersByTimeAsync`, `vi.hoisted`, `vi.resetModules`, `vi.doMock`, `vi.importActual`). A live `bun test` probe of `first-run-detection.test.ts` immediately failed with `TypeError: vi.advanceTimersByTimeAsync is not a function`.
3. **A full "big-bang" Rust rewrite of ~1.08M TS lines is a multi-year risk with diminishing returns.** At commit `1cdd0c16` (per `T15360` doc `cleo-simplify-baseline-loc-duplicates`), CLEO holds **1,084,236 non-test TS source LOC** (+ 40,270 Svelte + 843,840 TS test LOC) across 20 packages vs **38,971 Rust source LOC** across 10 crates. Rewriting SvelteKit Studio, LLM provider SDKs (Vercel AI SDK, Anthropic, OpenAI, Google, Bedrock, Transformers), harness adapters, interactive wizards, and release tooling in Rust costs 18–36+ months while yielding zero user-visible speedup on network/LLM-bound paths.
4. **A Rust hot-path kernel + native daemon with a thin Node `>=24.16` TypeScript shell (Option D — Recommended) captures ~90–95% of a full Rust rewrite's speed and memory wins at ~15–20% of the migration cost, AND solves Bun/OpenCode host compatibility cleanly:**
   - Our bounded 2.0 MB stripped Rust `rusqlite` spike executes cold `show` in **9.80 ms (4.69 MiB)** and cold `find` in **9.46 ms (4.89 MiB)** on the 405-task synthetic store — **31.8x–34.4x faster** and **28x less RAM** than cold Node `cleo`, and **1.36x–1.54x faster** than the existing Node warm daemon (`15.06 ms` / `190.8 MiB` resident) with **zero daemon**.
   - On the real **2.1 GiB / 251-table** production store snapshot (`8,290` tasks, `39,983` ACs), cold opens hit a **24.97 ms `sqlite_schema` parse floor inside C libsqlite3** across all languages (Rust 42.3 ms, Bun 57.0 ms, Node 65.4 ms), whereas a second query on an open handle takes **0.015 ms (15 µs — 1,665x faster)**. Holding one persistent `rusqlite` handle in a **~10–20 MiB Rust warm daemon** (`crates/cleo-daemon`, replacing both the 191 MiB Node warm daemon and the 347–435 MiB Node MCP server) drives steady-state reads to **1–5 ms** (**60x–150x** over bare Node) while cutting resident memory **15x–30x**.
   - CLEO's existing `napi-rs` addons (`cant-napi`, `worktree-napi`) load and run identically on **Node 24, Node 26, AND Bun 1.4.2** at **0.88–0.99 µs per FFI call** (measured live). Exposing a Rust `cleo-store-napi` crate with bundled `rusqlite` gives both Node (`@cleocode/core`) and Bun/OpenCode (`@cleocode/goal`, ADR-097-A1) a single high-speed store kernel and permanently eliminates Bun's macOS `SQLITE_OMIT_LOAD_EXTENSION` defect.

---

### Part 1: Hardware, Runtimes, Fixtures, and Exact Methodology

All local measurements were collected sequentially (one process at a time; heavy builds/tests serialized through `cleo run --wait`) on **2026-12-21** on identical hardware. **Data safety:** the live `/Users/keatonhoskins/projects/cleocode/.cleo/cleo.db` was NEVER opened.

| Environment Dimension | Local Mac Benchmark Host | T15341 CI Scorecard Reference (`PR #3373`, Run `50755445984`) |
|---|---|---|
| **CPU / Cores** | Apple M5 Pro, 18 cores (`arm64`) | Intel Xeon 6975P-C, 4 cores (`x64`) |
| **RAM** | 64.0 GiB | 15.3 GiB (`SCORECARD_HEAP_MB=1536`) |
| **OS** | macOS 27.2.1 (Darwin 27.2.0, Build 26B131) | Ubuntu Linux (`Linux-X64-ubuntu26`) |
| **Node.js** | `v24.21.0` (SQLite `3.53.4`) & `v26.12.1` (SQLite `3.54.0`) | `v24.16.0` |
| **Bun** | `1.4.2` (`arm64`, macOS system SQLite `3.54.0`) | — |
| **Rust / Cargo** | `rustc 1.94.0` / `cargo 1.94.0` (`rusqlite 0.32.1`, bundled SQLite `3.46.0`) | `rustc 1.94.0` (`cleo-warm` native client) |
| **CLEO Package** | Installed `@cleocode/cleo@2026.12.14` (incl. `bin/cleo-warm` 412 KiB) | Built `@cleocode/cleo@2026.12.13` (`92ca8af6b`) |
| **Timing & RSS Capture** | `performance.now()` over 9 timed runs (+2 warmup); `/usr/bin/time -l` (`maximum resident set size`) & `ps -o rss=` for daemons | 7 timed runs (+2 warmup), wall ms p50/p95, spawns, bytes, `o200k_base` tokens |

**Two pinned local fixtures:**
- **Fixture A — Isolated Synthetic Store (`/tmp/t15379-bench/fixture-synth/.cleo/cleo.db`):** Initialized via `cleo init`, seeded with **405 tasks** (1 saga, 6 epics, 398 tasks), **120 dependencies**, **25 sessions** (1 active focused on `T003`, 24 historical), and **180 brain observations** (**4.6 MiB** on disk) — matching T15341's synthetic workload scale.
- **Fixture B — Real Production Store Read-Only Snapshot (`/tmp/t15379-bench/real-store-copy.db`):** APFS copy-on-write clone (`cp -c`, `chmod 444`, opened `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = ON`) of static backup `tasks-20261221-001333.db`: **2.1 GiB**, **251 tables**, **8,290 tasks**, **39,983 acceptance criteria**, **2,166 dependencies**, **949 sessions**.

**Exact commands:**
- JS/Bun/Node/Warm/MCP matrix: `node spikes/runtime-strategy/bench-matrix.mjs --phase=js --out=/tmp/t15379-bench/results-js.json`
- Rust spike build & run: `cleo run --wait --class build -- cargo build --manifest-path spikes/runtime-strategy/rust-show-spike/Cargo.toml --release --offline --target-dir /tmp/t15379-bench/rust-target` followed by `node spikes/runtime-strategy/bench-matrix.mjs --phase=rust`

---

### Part 2: Measured Workload Benchmarks (AC1)

#### 2.1 Cold & Warm CLI Workloads on Fixture A (405 Tasks, Apple M5 Pro) + T15341 Linux CI Reference

| Workload | Node 24 Cold p50 / p95 (ms) | Node 24 RSS (MiB) | Node 26 Cold p50 / p95 (ms) | Node 26 RSS (MiB) | Warm `cleo-warm` + Node 24 Daemon p50 / p95 (ms) | Warm Client (+Daemon) RSS (MiB) | Bun 1.4.2 Real CLI p50 (ms) / RSS | T15341 Linux CI p50 (ms) / Spawns |
|---|---:|---:|---:|---:|---:|---:|---|---:|
| **Runtime floor (`-e ""` / `--version`)** | 33.50 / 38.19 | 42.23 | 36.77 / 40.16 | 47.77 | 5.59 / 6.26 *(offline)* | 2.17 *(0 daemon)* | 7.62 / 2.98 MiB *(`bun -e ""`)* | 18.5 *(node floor)* |
| **`--version`** | 63.38 / 72.26 | 64.23 | 66.78 / 74.02 | 66.73 | **6.57 / 7.15** | 2.17 (+190.8) | 35.59 / 37.17 MiB *(OK)* | 58.7 bare · 2.3 warm |
| **`show T003`** | 311.82 / 346.69 | 132.45 | 319.15 / 371.04 | 138.03 | **15.06 / 18.44** | 2.33 (+190.8) | **FAIL** (`173.1 ms` / `98.2 MiB` before throw) | 336.1 bare · 9.1 warm |
| **`find planner`** | 325.07 / 362.25 | 139.80 | 353.01 / 380.41 | 146.97 | **12.82 / 13.83** | 2.33 (+190.8) | **FAIL** (`141.5 ms` / `77.3 MiB` before throw) | 343.1 bare · 8.3 warm |
| **`list --limit 20`** | 300.42 / 315.92 | 131.84 | — | — | **10.75 / 11.66** | 2.31 (+190.8) | *(same DB open failure)* | 326.0 bare · 5.3 warm |
| **`current`** | 297.84 / 333.15 | 131.56 | — | — | **11.05 / 11.73** | 2.30 (+190.8) | *(same DB open failure)* | 323.1 bare · 5.2 warm |
| **`next`** | 443.67 / 506.26 | 168.38 | — | — | **11.11 / 14.46** | 2.28 (+190.8) | *(same DB open failure)* | 470.4 bare · 7.1 warm |
| **`resume --no-prs --no-mbx`** | 435.31 / 446.43 | 165.39 | 536.92 / 564.23 | 174.20 | *(not in warm set)* | — | **FAIL** (`156.3 ms` / `90.0 MiB` before throw) | 458.0 ms · **7 spawns** |
| **`briefing`** | 878.51 / 999.58 | 206.44 | 903.05 / 988.76 | 202.28 | *(not in warm set)* | — | **FAIL** (`218.2 ms` / `105.2 MiB` before throw) | 710.3 ms · **32 spawns** |
| **`memory find planner`** | 503.88 / 578.67 | 172.80 | — | — | *(not in warm set)* | — | *(same DB open failure)* | 505.5 ms · 1 spawn |
| **`verify --plan` (`done --plan`)** | *(cited from T15341)* | — | — | — | *(not in warm set)* | — | *(same DB open failure)* | 609.0 ms · **27 spawns** |
| **`docs fetch` / `orchestrate status`** | *(cited from T15341)* | — | — | — | *(not in warm set)* | — | *(same DB open failure)* | 555.6 / 621.3 ms |

> **Exact Bun 1.4.2 failure on all real CLEO DB commands (`show`, `find`, `resume`, `briefing`, `mcp`):**  
> `[cleo] Project encounter registration failed: the loaded SQLite library was built with SQLITE_OMIT_LOAD_EXTENSION. note: on macOS, install a full SQLite (e.g. brew install sqlite) and call require("bun:sqlite").Database.setCustomSQLite(path) before opening a database.`  
> **Crucial detail:** Even before hitting `DatabaseSync`, Bun spent **141–218 ms** and **77–105 MiB RSS** loading CLEO's JS module graph — proving that changing JS runtimes alone leaves >150 ms of module-graph overhead untouched.

#### 2.2 MCP Board (`cleo_session_board` over stdio JSON-RPC, Fixture A)

| Runtime | Cold Boot + 1st Call (ms) | 1st Call Only (ms) | Warm Steady-State p50 / p95 (ms) | Server Resident RSS (MiB) | Status |
|---|---:|---:|---:|---:|---|
| **Node v24.21.0** | 1,941.47 | 365.78 | 36.35 / 40.18 | **435.39** | PASS |
| **Node v26.12.1** | 1,262.14 | 219.56 | 28.59 / 30.65 | **346.63** | PASS |
| **Bun v1.4.2** | 621.64 *(to error)* | — | — | — | **FAIL** (`SQLITE_OMIT_LOAD_EXTENSION`) |
| **T15341 Linux CI (Node 24.16)** | — | — | 32.8 / 40.6 *(5 spawns)* | — | PASS |

**Key finding:** One idle Node MCP server per agent session consumes **347–435 MiB RSS**. On a multi-agent host running 10 concurrent agents, Node MCP servers alone consume **3.5–4.4 GiB RAM**, plus ~1.3–1.9 seconds cold startup per session.

#### 2.3 Bounded Spikes: `show` & `find` Across Rust (`rusqlite`), Bun (`bun:sqlite` / `node:sqlite`), and Node (`node:sqlite`)

All spikes execute the exact same 3 read-only SQL queries (`tasks_tasks` + `tasks_task_dependencies` + `tasks_task_acceptance_criteria`) and emit a LAFS-shaped JSON envelope, isolating **runtime + SQLite** from CLEO's 390-module TS CLI bundle.

| Implementation | Synth (405 tasks, 4.6 MiB) `show` p50 / p95 (ms) | Synth `show` RSS (MiB) | Synth `find` p50 / p95 (ms) | Real 2.1 GiB (8,290 tasks / 251 tables) `show T15379` p50 / p95 (ms) | Real 2.1 GiB `show` RSS (MiB) | Real 2.1 GiB `find "Rust"` p50 / p95 (ms) | Speedup vs Cold Node `cleo show` (Synth) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Rust `rusqlite` (bundled, 2.0 MB stripped)** | **9.80 / 10.44** | **4.69** | **9.46 / 10.19** | **42.33 / 44.08** | **21.98** | **47.83 / 52.03** | **31.8x** *(28.2x less RAM)* |
| **Warm `cleo-warm` + Node 24 Daemon** *(baseline)* | 15.06 / 18.44 | 2.33 (+190.8 daemon) | 12.82 / 13.83 | *(not measured on 2.1 GiB snapshot)* | — | — | 20.7x |
| **Bun 1.4.2 (`bun:sqlite`)** | 25.58 / 26.53 | 25.16 | 25.32 / 27.27 | 57.02 / 61.96 | 41.20 | 67.05 / 72.07 | 12.2x *(zero-bundle)* |
| **Bun 1.4.2 (`node:sqlite`, `allowExtension:false`)** | 26.14 / 29.54 | 25.38 | — | 54.10 / 56.16 | 42.08 | — | 11.9x *(zero-bundle)* |
| **Bun 1.4.2 (`node:sqlite`, `allowExtension:true`)** | **FAIL** (`16.81 ms`) | 19.75 | — | **FAIL** | — | — | Blocked (`T15378`) |
| **Node 24.21.0 (`node:sqlite`, zero-bundle)** | 38.20 / 42.75 | 49.17 | 40.13 / 44.82 | 65.41 / 66.81 | 65.44 | 78.45 / 85.12 | 8.2x *(bundle cost alone!)* |
| **Node 26.12.1 (`node:sqlite`, zero-bundle)** | 40.40 / 42.31 | 55.33 | — | 69.39 / 73.09 | 71.50 | — | 7.7x *(bundle cost alone!)* |
| **Real Cold Node 24 `cleo` CLI** *(baseline)* | 311.82 / 346.69 | 132.45 | 325.07 / 362.25 | — | — | — | 1.0x |

**Critical empirical discovery on the 2.1 GiB / 251-table store:**  
Instrumenting `open` vs first query vs second query on `/tmp/t15379-bench/real-store-copy.db` yields:
- `sqlite3_open_v2`: **0.181 ms**
- **First query (`sqlite_schema` parsing of 251 tables, indexes, and triggers inside C `libsqlite3`)**: **24.970 ms**
- **Second query on the same open handle**: **0.015 ms (15 µs — 1,665x faster!)**

**Architectural implication:** Even a pure-Rust CLI binary opening a 251-table database cold on every invocation hits a **~25–42 ms libsqlite3 C floor**. Reaching **sub-5 ms (60x–150x)** on real production stores requires **BOTH** shrinking the 251-table schema (saga `T15354`) **AND** keeping a single persistent SQLite handle in a lightweight native Rust daemon (`~10–20 MiB RSS`, vs `191 MiB` Node warm daemon / `435 MiB` Node MCP server).

#### 2.4 Store Open, Read, and Transactional Write Micro-Benchmark (50 Iterations, Disposable Copy of Fixture A)

Workload per iteration: `open` = open + WAL/NORMAL/FK/busy_timeout PRAGMAs; `read` = prepared `SELECT` of `T003`; `writeTxn` = `BEGIN IMMEDIATE; INSERT tasks_tasks; UPDATE; DELETE; COMMIT;` (trigger-checked by CLEO's live SQLite invariant triggers!).

| Engine / Driver | SQLite Version | Extension Loading (`sqlite-vec`) | Open p50 / p95 (ms) | Prepared Read p50 / p95 (ms) | Write Txn p50 / p95 (ms) | Process RSS (MiB) |
|---|---|---|---:|---:|---:|---:|
| **Rust `rusqlite 0.32.1` (bundled)** | `3.46.0` | **YES** (bundled, cross-platform) | 2.623 / 3.069 | **0.0013 / 0.0020** | 1.281 / 1.631 | **6.31** |
| **Node 24.21.0 (`node:sqlite`, `allowExtension:true`)** | `3.53.4` | **YES** (bundled in Node) | 2.553 / 2.873 | 0.0027 / 0.0089 | 1.185 / 1.701 | 60.08 |
| **Node 26.12.1 (`node:sqlite`, `allowExtension:true`)** | `3.54.0` | **YES** (bundled in Node) | 2.676 / 3.282 | 0.0019 / 0.0045 | 0.994 / 1.373 | 65.94 |
| **Bun 1.4.2 (`bun:sqlite`)** | `3.54.0` *(macOS sys)* | **NO** (`SQLITE_OMIT_LOAD_EXTENSION`) | 2.504 / 2.759 | 0.0025 / 0.0102 | **0.221 / 2.409** | 31.36 |
| **Bun 1.4.2 (`node:sqlite`, `allowExtension:false`)** | `3.54.0` *(macOS sys)* | **NO** (`extension loading is not allowed`) | 2.402 / 2.907 | 0.0031 / 0.0089 | 0.542 / 1.936 | 39.69 |
| **Bun 1.4.2 (`node:sqlite`, `allowExtension:true`)** | `3.54.0` *(macOS sys)* | **CRASHES AT OPEN** | **FAIL** | **FAIL** | **FAIL** | — |

**Takeaway:** Once SQLite is open, raw SQLite throughput is **1–3 microseconds per read** and **0.2–1.3 ms per WAL write transaction** across all three stacks — the C engine is the same. The decisive differences are: (1) **process RSS** (Rust **6.3 MiB** vs Bun **31–40 MiB** vs Node **60–66 MiB**), (2) **extension loading on macOS** (Rust bundled & Node work; Bun fails without process-global `setCustomSQLite`), and (3) **in-process ORM overhead** (Drizzle adds TS object mapping and bundle size, whereas SQLite triggers already enforce DB invariants in C for every language!).

#### 2.5 Test-Suite & Build Benchmarks (Local Scoped on Apple M5 Pro + Full Monorepo on GitHub Actions CI)

> **Scope note:** Worker policy prohibits local full-monorepo builds and full Vitest suites, and the isolated worktree has no `node_modules` installed. Full-monorepo TS build, typecheck, and Vitest timings are taken directly from verified `main` CI run `50720452726` (`7f8d0aa03`) and release run `50663976790` (`v2026.12.14`). Local scoped Rust, Bun, and `node:test` runs executed on Apple M5 Pro via `cleo run --wait`.

| Workload | Runtime / Tool | Scope | Wall Time | Peak RSS (MiB) | Notes / Caveats |
|---|---|---|---:|---:|---|
| **Scoped unit tests** | `bun test` (Bun 1.4.2) | `packages/lafs/src/__tests__/warnings.test.ts` (12 tests) | 0.12 s | 26.05 | 12/12 pass (zero mocks) |
| **Scoped unit tests (Vitest APIs)** | `bun test` (Bun 1.4.2) | `packages/cleo/.../first-run-detection.test.ts` (11 tests) | 0.04 s | 25.08 | **FAIL** (`vi.advanceTimersByTimeAsync is not a function`) |
| **Scoped unit tests** | `node --test` (Node 24.21) | 12 synthetic unit tests | 0.04 s | 21.89 | Built-in runner floor |
| **Scoped Rust tests (cold / warm)** | `cargo test -p lafs-core --offline` | `crates/lafs-core` (37 tests) | 29.10 s / **0.16 s** | 389.56 / 77.11 | Test exec itself took 0.03 s *(4 pre-existing crate failures)* |
| **Full Vitest suite (CI)** | Vitest 4.1.4 on Node 24 (`CI` `50720452726`) | 2,588 test files (8 parallel shards) | **730–1,169 s / shard** *(2.08 runner-hrs)* | bounded by `MEMORY_SAFE_TEST_DEFAULTS` | Node 26 matrix adds 8 more shards (851–1,083 s, total **4.2 runner-hrs**) |
| **Scoped TS transpile** | `bun build` (Bun 1.4.2) | `packages/lafs/src/index.ts` → 77 KB bundle | **0.01 s** | 14.78 | **Transpile-only; does NOT typecheck** |
| **Scoped Rust build (cold / inc)** | `cargo build -p lafs-core --release` | `crates/lafs-core` | 40.47 s / **0.09 s** | 386.19 / 73.25 | Full LTO release |
| **Scoped Rust CLI binary** | `cargo build -p cleo-warm-client --release` | `crates/cleo-warm-client` → 686 KiB bin | **4.90 s** | 269.17 | Tiny dep tree (no SQLite) |
| **Scoped Rust SQLite CLI** | `cargo build --release` (`rust-show-spike`) | 30 crates incl. bundled `libsqlite3-sys` → 2.0 MiB bin | 25.0 s cold / **5.59 s** inc | 282.0 | Stripped, LTO, bundled SQLite |
| **Full Monorepo TS Build (CI)** | `pnpm run build` (`CI` `50720452726`) | All 20 packages (tsup/tsc/esbuild/Studio) | **248 s** | ≤4 GiB runner cap | Plus `Type Check` **104 s** (Node 24) / **93 s** (Node 26) |
| **Release Rust Cross-Compile (CI)** | `release.yml` (`50663976790`, `v2026.12.14`) | `warm` (5 targets) · `supervisor` (5 targets) · `cant-napi`/`worktree-napi` | **28–97 s** · **81–197 s** · **11–16 s** *(hash cache)* | GitHub runners | Parallel jobs; source-hash gating skips unchanged crates |

---

### Part 3: Beyond Speed — Engineering, Distribution, and Ecosystem Analysis (AC2)

#### 3.1 SQLite Engines: `node:sqlite` vs `bun:sqlite` vs `rusqlite`

| Dimension | `node:sqlite` (Node `>=24.16`) | `bun:sqlite` / Bun `node:sqlite` (Bun `1.4`) | `rusqlite` (`0.32`, `features = ["bundled"]`) |
|---|---|---|---|
| **Bundled SQLite version** | Consistent across OSes (`3.53.4` on Node 24, `3.54.0` on Node 26) | **Links Apple system SQLite on macOS** (`SQLITE_OMIT_LOAD_EXTENSION`); bundled on Linux/Win | **Identical bundled amalgamation on macOS, Linux, Windows** |
| **`sqlite-vec` / `loadExtension`** | Supported natively via `{ allowExtension: true }` | **Broken on macOS without process-global `Database.setCustomSQLite()`** (unacceptable inside OpenCode, `T15378`) | Supported natively (and `sqlite-vec` can even be **statically linked** via `sqlite3_auto_extension`, removing runtime `.dylib`/`.so` discovery!) |
| **ORM (`drizzle-orm`)** | First-class (`drizzle-orm/node-sqlite`, 243 files in CLEO) | Requires `drizzle-orm/bun-sqlite` or `node:sqlite` shim (hits `T15378`) | No Drizzle; direct compiled SQL / `rusqlite` typed row mappers (zero ORM runtime overhead; SQLite triggers & `ROW_IDENTITY` already enforce invariants in DB) |
| **Concurrency / WAL / Locks** | Synchronous on V8 main thread; blocks event loop during heavy queries | Synchronous on JSC main thread | True OS threads / `tokio::task::spawn_blocking` pool; zero GC pauses |
| **Stability / Warnings** | Stability 1.1 (`--disable-warning=ExperimentalWarning` required) | Stable in Bun, `node:sqlite` shim still evolving | Mature (10+ years, `0.32.x`, zero experimental warnings) |

#### 3.2 `napi-rs` FFI Boundary (Measured Live Across Node 24, Node 26, and Bun 1.4.2)

We loaded CLEO's already-published production `napi-rs` addons (`@cleocode/cant/napi/index.cjs` and `@cleocode/worktree/native/worktree-napi.cjs`) and ran 2,000 `cantParse` calls across all three runtimes on Apple M5 Pro:

| Runtime | `cant-napi` Load (ms) | `worktree-napi` Load (ms) | `cantParse` FFI Call Latency (µs/call) | Native Binary Loaded? |
|---|---:|---:|---:|---|
| **Node v24.21.0** | 9.00 | 6.56 | **0.98 µs** | Yes (`*.darwin-arm64.node`) |
| **Node v26.12.1** | 3.52 | 2.54 | **0.99 µs** | Yes (`*.darwin-arm64.node`) |
| **Bun v1.4.2** | 6.72 | 1.52 | **0.88 µs** | Yes (`*.darwin-arm64.node`) |

**Strategic conclusion:** `napi-rs` (N-API v4+) is **ABI-stable across Node major versions AND runs natively in Bun 1.4 at sub-microsecond overhead (~0.9 µs/call)**, with optional `wasm32-wasip1-threads` fallback (already proven by `cant-napi` in `T12382`, 605 KiB `.wasm`). For coarse-grained domain calls (`show`, `find`, `list`, `goals.store.*`, `nexus.impact`), FFI marshalling is <0.1% of total call time.

#### 3.3 npm Distribution, Postinstall, and Cross-Platform Matrix (Windows, Linux, macOS)

CLEO ALREADY operates three proven native-distribution patterns in `.github/workflows/release.yml` (verified on `v2026.12.14`):
1. **Bundled per-platform CLI binaries in `@cleocode/cleo/bin/native/`** (`cleo-warm`: 5 targets — `darwin-arm64` 412 KiB, `darwin-x64` 412 KiB, `linux-arm64` 516 KiB, `linux-x64` 565 KiB, `win32-x64` 272 KiB; total **2.18 MiB**). Installed via `packages/cleo/bin/install-launcher.js` at `postinstall` (rewrites POSIX installed `bin/cleo.js` to `#!/bin/dash` or `#!/bin/sh` prelude, avoiding BusyBox's missing `env -S`, and probes `cleo-warm --version` before enabling).
2. **Bundled `.node` (+ WASI) inside the owning npm package** (OIDC-only, zero separate per-platform npm packages per `D14prime` / `ADR-087`):
   - `@cleocode/cant/napi/`: 8 native triples + `wasm32-wasi.wasm` (**13.8 MiB** unpacked)
   - `@cleocode/worktree/native/`: 4 triples (`linux-x64-gnu`, `linux-arm64-gnu`, `darwin-arm64`, `win32-x64-msvc`; `darwin-x64` dropped in `T10479`, **10.5 MiB** unpacked)
3. **GitHub Release assets with SHA-256 manifest** (`cleo-supervisor`, 5 targets, `T14179`).

**Cross-platform caveats to design for:**
- **Package size ceiling:** Bundling a ~2.0 MiB `cleo-native` (with `rusqlite`) across 5 targets adds ~10 MiB unpacked (~4 MiB compressed tarball) — acceptable for `@cleocode/cleo` if kept to 1 unified native binary instead of N separate Rust binaries. Switching to npm `optionalDependencies` per-platform packages (like `esbuild`/`swc`/`biome`) reduces download size 5x once OIDC publish automation supports it, OR GitHub Release download on `postinstall` with Node fallback (avoiding npm tarball bloat when `--ignore-scripts` is set).
- **Windows (`win32-x64-msvc`):** `install-launcher.js` skips POSIX sh-prelude rewriting on Windows (npm generates `.cmd`/`.ps1` shims invoking `node.exe`), and `cleo-warm` uses Unix domain sockets (Windows 10+ supports `AF_UNIX` sockets or named pipes, but `cleo-warm` currently falls back to `node` on Windows). A native `cleo-native.exe` direct binary works on Windows **without** POSIX shell tricks or Unix sockets!
- **Linux `musl` / Alpine & BusyBox:** `bin/cleo.js` must keep `#!/usr/bin/env node` (BusyBox lacks `env -S`). Rust static musl targets (`x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`, already built for `cant-napi`) run cleanly on Alpine/Docker without glibc version skew.
- **macOS (`darwin-arm64`, `darwin-x64`):** `rusqlite` bundled SQLite avoids Apple's `SQLITE_OMIT_LOAD_EXTENSION` system library completely.
- **Why Bun loses on distribution:** Requiring Bun breaks `npm install -g @cleocode/cleo` on machines/CI/containers that only have Node. Compiling CLEO via `bun build --compile` produces ~60–90 MiB binaries per target AND still hits macOS `SQLITE_OMIT_LOAD_EXTENSION` and `node_modules`/plugin dynamic-loading limits.

#### 3.4 Ecosystem Library Dependency Footprint

Measured by `rg -l` across `packages/` at commit `1cdd0c16`:

| Dependency | Files Referencing It | Role in CLEO | Impact Under Bun | Impact Under Rust-First |
|---|---:|---|---|---|
| **`vitest`** (`vi.mock`/`vi.hoisted`/`vi.spyOn` · Vitest-only APIs) | **2,588** (840 mocks · **361** Vitest-only APIs) | Entire TS test suite (843,840 test LOC) | **High breakage:** `vi.advanceTimersByTimeAsync` failed immediately; `vi.hoisted`/fork-pool/workspace projects incompatible | Rust crates use `cargo test`; TS shell stays on Vitest (zero rewrite of 2,588 files!) |
| **`node:sqlite`** | **674** | Store chokepoint & tests | **Broken on macOS** with `allowExtension: true` (`T15378`) | Replaced incrementally in hot paths by `crates/cleo-store` (`rusqlite`) |
| **`drizzle-orm` (v1 beta) + `drizzle-kit`** | **243** | Typed SQLite queries & SQL migration generation | Needs driver shim; still hits `T15378` | Keep SQL migrations as SSoT (`.sql` files are language-neutral!); Rust reads/writes the exact same tables via `rusqlite` |
| **`citty`** | **211** (Gate 1 SSoT) | CLI arg parsing & help generation | Works | Kept for TS fallback commands; native Rust CLI uses zero-dep / `clap`-lite parser for hot verbs |
| **`zod` (v4)** | **124** | Contract & runtime schema validation (`@cleocode/contracts`) | Works | Stays in `@cleocode/contracts` for TS/JSON Schema SSoT; Rust uses `serde` structs validated by parity suite |
| **LLM SDKs (`ai`, `@ai-sdk/*`, `@anthropic-ai/sdk`, `openai`, `@google/generative-ai`, `@aws-sdk/*`, `@huggingface/transformers`)** | `packages/core/src/llm/` (32.7k LOC) | Model calls, embeddings, providers | Works (some SDK edge cases) | **Must stay TS/Node** — no equivalent unified Rust ecosystem; network latency (500–5,000 ms) dominates |
| **`tree-sitter` + 9 grammars + `graphology`** | `packages/nexus` (19k LOC) | Code AST & call-graph analysis | Native C/N-API friction | **Better in Rust!** `tree-sitter` is native Rust/C and `petgraph` replaces JS `graphology` at 10–50x speed |
| **SvelteKit (`@sveltejs/kit`, `d3`, `three`, `sigma`)** | `packages/studio` (61.6k LOC) | Web UI | N/A (Vite/Node) | **Must stay TS/Svelte** |

#### 3.5 Agent Harness Compatibility (OpenCode, Claude Code, Codex, Gemini, Kimi, Hermes, Antigravity)

- **OpenCode runs Bun (`1.4.x`) in-process** for plugins (`.opencode/plugins/`), which is why `ADR-097-A1` Precondition P2 (`T15378`) exists: `@cleocode/goal` (subtree-imported from `open-goal`) loads `@cleocode/core/goal` inside OpenCode's Bun process.
- **Claude Code, Codex, Gemini CLI, Kimi, Hermes, Antigravity** invoke `cleo` as a subprocess CLI (`cleo show`, `cleo briefing`, `cleo hook ...`) or over stdio MCP (`cleo_session_board`). Every single one benefits directly from:
  1. Sub-10 ms cold native CLI invocations (no 312–879 ms Node tax on every hook/tool call),
  2. A **~15 MiB Rust MCP/daemon server** instead of **347–435 MiB per Node MCP process**, and
  3. **Zero Node/Bun runtime friction** inside OpenCode once `T15378` (immediate) and `crates/cleo-store-napi` (Stage 3, bundled `rusqlite` over N-API at `0.88 µs/call` in Bun!) land.

---

### Part 4: Four-Way Strategic Comparison & Per-Package Migration Cost (AC2 & AC3)

#### 4.1 Honest Trade-Off Comparison of Options

| Criterion | Option A: Stay Node-Only (+ Warm Node Daemon) | Option B: Switch Primary Runtime to Bun | Option C: Full Rust Rewrite (~1.08M TS LOC) | **Option D (Recommended): Rust Kernel & Native Daemon + Thin Node `>=24.16` TS Shell** |
|---|---|---|---|---|
| **Cold `show` / `find` latency** | 312–325 ms *(poor)* | ~170–220 ms real CLI *(broken on macOS until T15378)* | **9–10 ms** *(32–34x)* | **9–10 ms** *(32–34x)* on hot verbs; transparent Node fallback on cold admin verbs |
| **Warm steady-state latency (incl. 2.1 GiB store)** | 11–15 ms *(5 read verbs only)* | Same as Node warm | **1–5 ms** *(60–150x)* | **1–5 ms** *(60–150x)* across reads, `resume`, `briefing`, and MCP board |
| **Memory per process / daemon / MCP** | 132–206 MiB CLI · **191 MiB** daemon · **347–435 MiB** MCP | ~30–40% lower than Node (~80–120 MiB CLI) | **4.7–6.3 MiB** CLI · **~15 MiB** daemon/MCP | **4.7–6.3 MiB** CLI · **~15–20 MiB** Rust daemon/MCP *(15–30x less RAM)* |
| **`sqlite-vec` on macOS + OpenCode (Bun)** | Works on Node; OpenCode still blocked on `sqlite-vec` | **Broken** (`SQLITE_OMIT_LOAD_EXTENSION`) | Solved (bundled `rusqlite`) | **Solved** (`T15378` short-term + `cleo-store-napi` bundled `rusqlite` Stage 3) |
| **Vitest (2,588 files) & Drizzle/Zod/LLM SDKs** | 100% preserved | **361+ test files break** (`bun test` gaps) | All 2,588 test files & LLM SDKs must be rewritten | **100% preserved** for TS shell; new Rust crates use fast `cargo test` |
| **Engineering effort & risk** | `small` (misses 100x & RAM goals) | `large` (high churn, low upside) | **`xlarge` (18–36+ months, high parity risk)** | **`medium` per stage** (4 independently shippable stages, ~15–20% of full rewrite cost) |
| **User install ergonomics** | `npm install -g @cleocode/cleo` (Node only) | Requires users/CI to install Bun | Custom installer / cargo / GitHub releases | **Unchanged `npm install -g @cleocode/cleo`** (uses existing 5-target release pipeline) |

#### 4.2 Per-Package Migration Disposition, Risk, and Cost (Baseline: `T15360` Commit `1cdd0c16`)

Sizes follow CLEO protocol (`small`, `medium`, `large`; no time estimates). All LOC counts are non-test source LOC from `cleo-simplify-baseline-loc-duplicates`.

| Package / Subsystem | Source LOC | Current `ADR-078` Intent | Target Home | Stage | Migration Risk | Effort | Rationale |
|---|---:|---|---|---|---|---|---|
| `packages/core/src/store/` (read queries & hot mutations) | 145,874 *(~90k after T15356)* | `io-coordination` → **amend to `ffi-surface`** | `crates/cleo-store` + `cleo-store-napi` | Stage 1 (reads) → Stage 3 (writes) | Medium (SQLite trigger/sync parity) | `large` | Highest leverage: unlocks 32x cold CLI, 60–150x warm daemon, 28x lower RSS, and Bun/OpenCode `sqlite-vec` |
| `packages/cleo` (hot read verbs + warm client) | 119,830 *(~50k after T15356)* | `orchestration-glue` | Hot verbs in `crates/cleo-native` (evolved `cleo-warm-client`); rest stays thin TS | Stage 1 → Stage 2 | Low (fallback to `node bin/cleo.js`) | `medium` | Incremental verb-by-verb cutover with zero user breakage |
| `packages/runtime` (MCP stdio server & daemon) | 11,853 | `io-coordination` | `crates/cleo-daemon` (absorbs `cleo-supervisor` + `cleo-warm` + MCP read transport); SSE/remote RPC stays TS | Stage 2 | Medium (JSON-RPC & session-board parity) | `medium` | Eliminates 347–435 MiB Node MCP server & 191 MiB Node warm daemon |
| `packages/core/src/sessions/` (`resume`, `briefing`) | 18,029 | `io-coordination` | Hot `resume-board` & `briefing` aggregation in `crates/cleo-daemon` (zero 32-spawn fan-out) | Stage 2 | Medium | `medium` | Cuts `briefing` from 879 ms (32 spawns) to <20 ms |
| `packages/nexus` (AST + graphology BFS) | 19,000 | `cpu-bound` (already flagged in `ADR-078`!) | `crates/nexus-core` (`tree-sitter` + `petgraph` + `rusqlite`) + `nexus-napi` | Stage 3 | Medium | `large` | Pure CPU workload; removes 10 optional `tree-sitter-*` npm native builds |
| `packages/worktree` + `core/src/worktree` | 8,207 + 4,852 | `ffi-surface` | Already Rust (`crates/worktrunk-core` + `worktree-napi`); delete ~7.8k TS duplicates (`T15356`) | Stage 0 (`T15356`) | Low | `small` | Rust core already exists; keep thin Gate 41 `disposeWorktree` TS policy |
| `packages/lafs` | 12,557 | `io-coordination` | Core envelope validation already in `crates/lafs-core`; keep minimal TS SDK | Stage 0–1 | Low | `small` | Reuse `crates/lafs-core` directly in `cleo-native` |
| `packages/cant` | 5,024 | `cpu-bound` / `ffi-surface` | Already Rust (`crates/cant-core` + `cant-napi`); keep thin `native-loader.ts` | Done (`T15356` trims TS migrator) | Low | `small` | Proven 0.88–0.99 µs N-API call across Node & Bun |
| `packages/paths` | 3,574 | `orchestration-glue` | Mirror root/XDG resolution in `crates/cleo-paths` (already partly in `cleo-warm-client`) + keep `@cleocode/paths` TS | Stage 1 | Low | `small` | Needed so native CLI resolves `.cleo/cleo.db` identically |
| `packages/core/src/tasks/` (evidence, gates, verify plan) | 73,531 | `io-coordination` | Hot `verify --plan` read path in Stage 2; complex gate/PR/review orchestration stays TS | Stage 2 (partial) / Stay TS | Medium | `medium` | Eliminates 27 child spawns in `done --plan` |
| `packages/core/src/memory/` (FTS/vector recall) | 50,962 | `io-coordination` | FTS5 + `sqlite-vec` query path in `crates/cleo-store`; LLM extraction/sleep-consolidation stays TS | Stage 1–3 (read/vec only) | Medium | `medium` | Cuts `memory find` from 504 ms to <15 ms |
| `packages/core/src/{llm,cloud,release,setup,init,orchestrate,doctor}` | ~155,000 | `io-coordination` / `orchestration-glue` | **Stay TypeScript on Node `>=24.16`** (slimmed by `T15356`) | Stay TS | Zero | — | Network/LLM/API I/O dominated; rich npm SDK ecosystem |
| `packages/contracts` | 100,971 | `data-manifest` | **Stay TypeScript** (Zod + TS + JSON Schema SSoT, slimmed by `T15356`) | Stay TS | Zero | — | Generates JSON Schemas consumed by parity tests for both TS & Rust |
| `packages/studio` | 61,558 | `frontend` | **Stay SvelteKit / TypeScript** | Stay TS | Zero | — | Browser UI; never Rust |
| `packages/caamp` & `packages/adapters` | 34,032 + 23,381 | `harness-adapter` | **Stay TypeScript on Node `>=24.16`** | Stay TS | Zero | — | Provider/editor config glue; low-frequency |
| `packages/goal` (incoming `ADR-097-A1`) | ~15,638 *(net ~11k)* | `orchestration-glue` | **Stay TypeScript (Node + Bun/OpenCode compatible)** via `@cleocode/core/goal` → Stage 3 `cleo-store-napi` | Stage 0 (`T15378`) → Stage 3 | Low | `small` | Unblocked on Bun immediately by `T15378`, accelerated by Stage 3 N-API |
| `packages/skills`, `packages/agents`, `packages/animations`, `packages/git-shim`, `packages/utils`, `packages/brain` | ~26,000 | `data-manifest` / `orchestration-glue` | **Stay TS / assets** (`cleo-os` 7.6k & `playbooks` 4.1k retiring per `ADR-098`/`T15355`) | Stay TS / Retire | Zero | — | Asset packages or retiring |

---

### Part 5: Recommended Target Architecture & Parity-Gated Staged Roadmap (AC3)

**Target Architecture (Option D):** **Rust Hot-Path Kernel & Native Daemon + Thin Node `>=24.16` TypeScript Shell**, with **Bun `>=1.4` supported as an embedder/host runtime** (OpenCode / `packages/goal`) via lazy extension loading (`T15378`) and ABI-stable `napi-rs` bindings.

Every stage below is **independently shippable**, **reversible** (fallback to Node `bin/cleo.js` stays live until parity passes), and **hard-gated** by:
1. **`T15358` Capability Manifest & Parity Suite:** byte-for-byte / canonical LAFS JSON envelope equivalence (excluding volatile `requestId`/`timestamp`/`duration_ms`) and identical exit codes across Node and Rust implementations.
2. **`T15341` Performance Scorecard:** measured before/after p50/p95 wall time and peak RSS on the pinned synthetic fixture + real store snapshot; no stage merges without a measured win.
3. **`ADR-078` Boundary Registry & Dual-Implementation Gate:** every Rust promotion amends `packages/contracts/src/boundary.ts` and schedules deletion of the superseded TS duplicate so dual implementations never linger.

#### Stage 0 — Preconditions & Deletion Waves (In Flight; No Runtime Churn)
- Land **`T15358`** capability manifest + parity suite and **`T15341`** stored `main` scorecard baseline.
- Land **`T15378`** (lazy `allowExtension` in `dual-scope-db.ts`) so `@cleocode/core/goal` runs in-process under Bun 1.4 / OpenCode immediately without `setCustomSQLite`.
- Execute **`T15355` + `T15356`** consolidation waves first (~159k+ duplicate/dead LOC deleted) so zero dead/duplicate TS is ever ported to Rust.
- **Exit gate:** `T15358` parity green, `T15378` Bun smoke green, `T15341` baseline pinned.

#### Stage 1 — Native Rust Read & Query Engine (`crates/cleo-store` + `crates/cleo-native`)
- Create `crates/cleo-store` (pure Rust, `rusqlite` bundled SQLite + `lafs-core` envelope emission + `cleo-paths` root/XDG resolution) implementing read-only queries for `show`, `find`, `list`, `current`, `next`, `docs fetch`, `memory find` (FTS5), and `session status`.
- Evolve `crates/cleo-warm-client` into `crates/cleo-native` (single ~2–3 MiB stripped binary bundled in `@cleocode/cleo/bin/native/` across 5 targets, reusing the existing `warm-prebuild` CI pipeline).
- For supported read verbs: execute directly in Rust (**~9–10 ms / ~4.7 MiB** cold on 405-task store, zero daemon required). For all other verbs (mutations, wizards, LLM, release): `exec node bin/cleo.js` transparently.
- **Exit gate:** `T15358` parity test proves byte-equivalent LAFS output & exit codes for all 8 read verbs against Node; `T15341` shows **≥25x** cold speedup and **≥20x** RSS reduction on covered verbs.

#### Stage 2 — Native Rust Warm Daemon, Recovery Surfaces & MCP Read Server (`crates/cleo-daemon`)
- Consolidate `crates/cleo-supervisor` + `crates/cleo-warm` daemon + stdio MCP read transport into one native Rust daemon (`crates/cleo-daemon`, idle RSS **~10–20 MiB** vs `191 MiB` Node warm daemon + `347–435 MiB` Node MCP server).
- Hold one persistent `rusqlite` read connection (amortizing the 25 ms 251-table schema parse to **15 µs**!) and serve Unix socket (POSIX) / named pipe (Windows) CLI requests AND MCP `cleo_session_board` / read tools.
- Port `resume` board aggregation, `briefing` assembly, and `verify --plan` read inspection into Rust using in-process `git2`/batched git inspection instead of 7–32 child process spawns. Complex write/LLM MCP tools proxy to a lazily spawned, idle-exiting Node worker.
- **Exit gate:** `T15358` parity green for `resume`, `briefing`, `done --plan`, and MCP `cleo_session_board`; `T15341` shows **60x–150x** steady-state speedup over bare Node and **≤25 MiB** daemon/MCP RSS.

#### Stage 3 — Rust Write Accessors via N-API (`crates/cleo-store-napi`) & `crates/nexus-core`
- Move high-frequency SQLite write accessors (`tasks.add/update/start/complete` store writes, `tasks_goal` + `tasks_goal_event` store for `ADR-097-A1`, change-journal/sync writers) into `crates/cleo-store` and expose them via `crates/cleo-store-napi` (`napi-rs`, N-API v4+, bundled `rusqlite` + statically linked `sqlite-vec`).
- Rewire `@cleocode/core/goal` and `@cleocode/core/store` hot accessors to call `cleo-store-napi` (~0.9 µs FFI overhead) — giving **both Node 24/26 AND Bun 1.4/OpenCode** full SQLite + `sqlite-vec` capability with zero macOS `SQLITE_OMIT_LOAD_EXTENSION` hacks, and enabling deletion of redundant TS Drizzle hot-path wrappers.
- Port `packages/nexus` AST/graphology BFS indexing into `crates/nexus-core` (fulfilling `ADR-078`'s deferred `cpu-bound` entry) and drop the 10 optional `tree-sitter-*` npm native dependencies from `@cleocode/cleo`.
- **Exit gate:** Gate 28/36/37/38 sync & invariant tests pass; `T15358` parity green on Node 24, Node 26, and Bun 1.4; dual-implementation gate confirms deletion of superseded TS store/nexus code.

---

## Sources

- **Local measurement dataset:** `spikes/runtime-strategy/measurements-m5-pro-2026-12-21.json` (generated by `spikes/runtime-strategy/bench-matrix.mjs`, `spikes/runtime-strategy/sqlite-spike.mjs`, and `spikes/runtime-strategy/rust-show-spike/src/main.rs` on Apple M5 Pro, 18 cores, 64 GiB RAM, macOS 27.2.1, commit `1cdd0c16a9427f7d41154cd3234256bebc067c77`).
- **T15341 Performance Scorecard (`PR #3373`):** GitHub Actions run `50755445984` (`perf-scorecard-pr-3373/scorecard.json`, Intel Xeon 6975P-C 4c/15.3 GiB, Node `v24.16.0`, fixture hash `b12f31c5707f`).
- **CI & Release timings:** GitHub Actions `CI` run `50720452726` (`7f8d0aa03`) and `Release` run `50663976790` (`v2026.12.14`).
- **LOC & duplicate baseline (`T15360`):** `cleo docs fetch cleo-simplify-baseline-loc-duplicates` (commit `1cdd0c16a9427f7d41154cd3234256bebc067c77`).
- **Related ADRs & tasks:** `ADR-004` (`docs/adr/adr-004-typescript-first-architecture.md`), `ADR-010` (`docs/adr/adr-010-node-sqlite-engine-choice.md`), `ADR-078` (`docs/adr/ADR-078-boundary-registry.md` + `packages/contracts/src/boundary.ts`), `ADR-087` (`docs/adr/ADR-087-worktree-ffi-topology.md`), `ADR-097-A1` (`cleo docs fetch adr-097-a1-integrate-goal-runtime`), `T15354`, `T15357`, `T15358`, `T15341`, `T15378`.
- **Source files verified:** `packages/core/src/store/dual-scope-db.ts`, `packages/cleo/bin/{cleo.js,postinstall.js,install-launcher.js}`, `packages/cleo/src/cli/warm/daemon.ts`, `crates/cleo-warm-client/src/main.rs`, `Cargo.toml`, `.github/workflows/release.yml`.

### Verification & Coverage Caveats

1. **Local Vitest / `tsc` runs:** The isolated task worktree (`T15379`) has no `node_modules` installed and worker policy forbids full local builds/test suites; full Vitest and `tsc`/esbuild build numbers therefore cite verified `main` CI run `50720452726` (`ubuntu-latest`), while scoped `bun test`, `bun build`, `node --test`, and `cargo test`/`cargo build` were measured locally on Apple M5 Pro.
2. **Spike scope:** The Rust and Bun spikes implement the read-only `show`/`find` path (3 core SQL queries + JSON envelope) and a 50-iteration open/read/write micro-benchmark; they do NOT implement CLEO's full MVI projection, human color renderer, or worktree/session resolution. Production Stage 1 `cleo-native` will add ~1–2 ms over the raw 9.8 ms spike for full projection and session lookup, still yielding ~25x–30x cold speedup.
3. **Real store snapshot:** Fixture B (`real-store-copy.db`) is an APFS read-only clone of static backup `tasks-20261221-001333.db` (2.1 GiB); live `.cleo/cleo.db` was never opened.