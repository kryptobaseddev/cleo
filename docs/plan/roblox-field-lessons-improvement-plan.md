# Roblox Field-Lessons Sequenced 100x Improvement Plan

**Epic:** `T15238` · **Synthesis Task:** `T15249` · **Owner Decisions Recorded:** `D11295` (Q1, Q2, Q4, Q5 answered; Q3 and Q6–Q9 open) · **Source Investigations:** `T15246` (`docs-size-limits-council-ingest-research`), `T15247` (`research-multi-repo-evidence-ci`), `T15248` (`reviewer-identity-and-external-pressure-admission`) · **Field Report:** `roblox-studio-games-lead` (2026-12-20, seven field lessons, CLEO `2026.12.13`)

---

## Goal

Synthesize the three parallel Roblox field-lessons investigations (`T15246`, `T15247`, `T15248`) into one deduplicated, dependency-ordered 100x improvement plan for Epic `T15238` that resolves all seven field lessons from `roblox-studio-games-lead` and every related defect audited across CLEO, maps every item to an implementation task with measured or expected improvement, and presents all owner decisions as selectable options.

All three investigations audited CLEO's source against live reproductions on `/Users/keatonhoskins/projects/roblox-studio-games` (`ohio-extraction`, 64 GiB macOS workstation, CLEO `2026.12.13`). Every field failure traced to concrete, measurable root causes — plus 20+ sibling defects of the same classes across CLEO:

1. **Docs store & `ct-council` (Lessons 1 & 7 — `T15239`, `T15245`, `T15252`, `T15254`, `T15256`):** The docs store already supports 64–100 MiB blobs and `##` Loro CRDT sections, but blanket dispatch sanitization (`packages/core/src/security/input-sanitization.ts:54,437-444`) hard-refuses inline `content` past 65,536 chars while `run_council.py ingest` silently drops failures (40% of real Roblox runs lost) and `docs-fts.ts` / `docs-ops.ts` silently blind search past 64 KiB (0% recall on Phase 3 Chairman verdicts). Meanwhile `ct-council` lacks `assemble` and carries five compounding validator and telemetry bugs.
2. **Multi-repo evidence, path-filtered CI & worktree command paths (Lessons 2, 3 & 6 — `T15244`, `T15241`, `T15240`, `T15259`, `T15260`):** CLEO already has `evidence.repositories` and repository-qualified `pr:`/`ci:` atoms, but `merge-close`, `done-plan`, `change-set`, `merge-train`, `review-dispatch`, `review-verdict`, and `review-request` collapse a project to one root and bare PR numbers, path-filtered docs-only workflows emit no check so `pr:` fails before `ci:` can judge, and 6 command emitters `cd` into a raw worktree without pinning `CLEO_PROJECT_ROOT` + `CLEO_EVIDENCE_GIT_ROOT`.
3. **Reviewer identity & external memory pressure (Lessons 4 & 5 — `T15242`, `T15243`, `T15251`, `T15253`, `T15255`, `T15257`):** Claude Code's `PreToolUse` shell pre-filter omits `cleo` and `"agent_id"`, dropping 100% of T14341 `subagentIdentity` rewrites and starving `claimHeartbeat`; `SubagentStart` discards `agent_id`; `ensureAgentSession` bails on `!provider` or inherited `CLEO_SESSION_ID`; `review-verdict.ts` traps `reviewer-*` names and checks `reviewerIsAuthor()` before `authors.fallback` (blaming filers when `commit-msg` stamped zero trailers). On admission, `/usr/bin/top` takes `2.28s` against a `2.0s` timeout (100% `ETIMEDOUT`, permanently falling back to `ps` RSS which misses the #1 3.15 GiB Roblox Studio window), `externalSince` resets on light latch runs or brief pressure flickers (turning 2m fail-fast into 10–20m stalls), `measuredSmall` is mathematically impossible (`>= 1 GiB` and `< 1 GiB`), and `stylua` (2.83 MiB) is charged `12 GiB` (4,342x overcharge) with no bounded `--class light`.

This plan deduplicates all seven overlaps across the three investigations, sequences all **16 implementation tasks** into **4 execution waves** ordered by leverage, dependency graph, and risk, maps every audited defect to a single owning task, notes the orthogonal packaging guardrail from `T15263`, records owner decisions `D11295` (Q1, Q2, Q4, Q5), and presents the remaining **5 open owner questions** (Q3, Q6–Q9) as selectable options.

---

## Cross-Investigation Deduplication and Ownership Matrix

Combining `T15246`, `T15247`, and `T15248` exposed seven concrete overlaps where independent task execution would either duplicate contracts or create merge conflicts. Each overlap is resolved below and encoded in `T15238` task dependencies:

| # | Overlap Found Across Investigations | Conflicting Tasks | Deduplicated Ownership & Dependency Rule |
|---|---|---|---|
| **D1** | **Repository-qualified PR identity (`PrRef`) in review tables** (`ReviewPacket`, `ReviewVerdict`, `ReviewDispatch`, `ReviewRequestRow`, `ReviewRecord`) appeared in both `T15247` (`T15259`) and `T15248` (`T15257`). | `T15240`, `T15259`, `T15257` | **`T15240`** defines contracts-level `PrRef` (`{ host, owner, repo, number }`) and threads it through merge-close, done, evidence, change-set, caches, and closure-required review lookups. **`T15259`** propagates `PrRef` through `review-verdict.ts`, `review-request.ts`, `review-dispatch.ts`, `merge-train.ts`, `resume-merge-order.ts`, `evidence-graph-links.ts`, and descendant CI revalidation. **`T15257`** depends on `T15259` + `T15242` and binds ephemeral reviewer tokens to `(parentSession, agentId, prRef, headSha, role, expiresAt)` instead of re-keying review tables. |
| **D2** | **Nested-repo `commit-msg` hook installation** (`ohio-extraction/.git/hooks` missing hooks) needs the declared nested-repo list from `T15240`. | `T15240`, `T15251` | **`T15240`** establishes `evidence.repositories` as the versioned trust allowlist. **`T15251`** depends on `T15242` + `T15240` and installs/verifies managed `commit-msg` hooks strictly for declared `evidence.repositories` entries (never scanning arbitrary clones). |
| **D3** | **`ct-council` `telemetry.py` (`open_questions_count`) and `run_council.py` edits** overlap between `T15239` (AC3) and `T15245` (AC1, AC4). | `T15239`, `T15245` | **`T15239`** owns `input-sanitization.ts`, `sanitizer.ts`, the streaming byte-capped stdin reader in `packages/cleo/src/cli/commands/docs.ts:114-122,426,1458`, the new payload-limits contract in `packages/contracts/src/`, `run_council.py ingest` fail-loud/fallback + `INDEX.jsonl` `docs_store` receipt, and `cmd_reindex` `docs_slug` preservation. **`T15245`** runs directly after `T15239` (zero `run_council.py` merge conflict) and owns `run_council.py assemble`, all `validate.py` hardening, and all four `telemetry.py` fixes (`open_questions_count`, start-anchored `confidence`, bulleted `Conditions`, `run.json` `run_id`). If `T15239` ships standalone first, it includes only the one-line `open_questions_count` regex fix for its AC3 and `T15245` completes the remaining three telemetry bugs. |
| **D4** | **Payload limits SSoT (new `limits.ts` module in `packages/contracts/src/`)** introduced in `T15239` and expanded across CLEO in `T15256`. | `T15239`, `T15256` | **`T15239`** creates the contracts limits module (`limits.ts` under `packages/contracts/src/`) with `DOCS_MAX_INLINE_CONTENT_BYTES` (`16 MiB`, enforced via streaming byte count in `readDocBodyFromStdin` before full buffering) and `DOCS_MAX_FILE_BYTES` (`64 MiB`, matching `D11295`). **`T15256`** depends on `T15239` and folds all remaining scattered caps (`DOC_NAME_MAX_LENGTH` 64 vs `SLUG_MAX_LEN` 80, `orca-execution`, `brief-map`, `session-narrative`, silent 120-char title truncation) into that same contract while eliminating silent `catch {}` swallowers and adding durable recovery for deferred/stale doc heads. |
| **D5** | **Shared command-context edits in `done-plan.ts` and `merge-close.ts`** span `T15244` and `T15240`. | `T15244`, `T15240` | **`T15244`** lands first in Wave 1, introducing the single command-context renderer (`storeRoot`, `executionRoot`, optional `repo`) across all 6 emitters. **`T15240`** depends on `T15244` and passes resolved `PrRef`/repository context into that shared renderer without reworking shell prefixes. |
| **D6** | **Layered edits to `review-verdict.ts`, `review-dispatch.ts`, and `review-request.ts`** span four tasks. | `T15242`, `T15251`, `T15259`, `T15257` | Strict single-concern layering: **`T15242`** fixes `authors.fallback` order (`review-verdict.ts:1040-1063`), removes `reviewer-*` trap (`:1072`), and fixes `review-dispatch.ts:305` `reviewerIsAuthor()`; **`T15251`** fixes `auto-author.ts:156` and unconditional commit-trailer reading at `review-request.ts:175`; **`T15259`** (depends `T15240`, `T15242`) switches bare numeric PR lookups to `PrRef`; **`T15257`** (depends `T15242`, `T15259`) adds ephemeral tokens and audit provenance. |
| **D7** | **Admission core vs. telemetry/native probe + npm packaging constraint (`T15263`).** | `T15243`, `T15255`, `T15263` | **`T15243`** fixes shared `admit()`, `pressure-gate.ts`, `top-memory.ts`, `measuredSmall`, and bounded `--class light` (immediately improving `cleo run`, `tool-semaphore.ts`, and `governor.ts`). **`T15255`** depends on `T15243` and adds native `<5ms` macOS `proc_pid_rusage`, exit-time `ru_maxrss` calibration, `tool-semaphore.ts` `E_RESOURCE_EXTERNAL_PRESSURE` parity, `doctor tool-locks` live holders, and macOS dynamic-swap threshold refinement. **Guardrail from `T15263`** (orthogonal epic task consolidating CLEO's 18 npm packages into 1–2): `T15255` MUST fold its macOS `proc_pid_rusage` probe into an existing/consolidated native module (`worktree-napi` or `cleo-supervisor`) and NEVER add a 19th npm package. |

---

## Steps

The 16 implementation tasks execute in **4 waves** ordered by leverage, dependency graph, and risk. Tasks within Wave 1 (Orders 1–5) touch disjoint subsystems and can be dispatched in parallel immediately; Order 6 (`T15245`) runs right after Order 1 (`T15239`) to avoid conflicts on `run_council.py`.

### Master Sequence Table

| Order | Wave | Task ID | Lesson(s) | Priority / Size / Risk | Depends On | Summary of Work | Measured Baseline -> Expected Improvement |
|---:|:---:|---|---|---:|---|---|---|
| **1** | W1 | `T15239` | L1 | Critical · M · Low | — | Exempt `docs.add`/`docs.update`/`docs.citations` inline `content` from 64 KiB `sanitizeParams` cap using the new contracts limits SSoT (`16 MiB` inline / `64 MiB` file, measured in bytes per `D11295`, zero byte mutation, actionable `fix`); replace unbounded stdin buffering in `readDocBodyFromStdin()` (`packages/cleo/src/cli/commands/docs.ts:114-122`, called at `:426` and `:1458`) with a streaming `Buffer` byte-counting cap that aborts immediately past `16 MiB` before UTF-8 decode or dispatch; make `run_council.py ingest` fail non-zero by default (with explicit `--fallback-verdict` policy per `D11295`) and stamp `docs_store` receipt in `INDEX.jsonl`; preserve `docs_slug`/`docs_store` in `cmd_reindex`. | **40% -> 0%** silent council run loss (2/5 Roblox runs dropped at `76,731` & `79,904` chars); **256x** inline headroom (`64 KiB -> 16 MiB`) with bounded `<=16 MiB` CLI stdin memory; `--content -` matches `<file>`. |
| **2** | W1 | `T15244` | L6 | Critical · S · Low | — | Build one task-bound command-context renderer (`storeRoot`, `executionRoot`, optional `repo`) using structured `cwd`/`env` for process execution and safe shell quoting (`CLEO_PROJECT_ROOT` + `CLEO_EVIDENCE_GIT_ROOT`) for printed fallback commands; migrate all 6 emitters (`done-plan`, `done-record`, `gate-runner`, `merge-close`). | Measured T215 external Orca worktree plan changes from **exit 4 (`E_CLEO_NOT_FOUND`, 0.605s) -> exit 0**; eliminates up to 3 cwd failures per 3-gate code task across 6 emitters. |
| **3** | W1 | `T15242` | L4 | Critical · M · Med | — | Pass `"agent_id"` and `cleo` through Claude Code `PreToolUse` shell pre-filter; match qualified `cleo` paths and run `subagentIdentity()` even when heavy-hook mode is `off`; provision/bind subagent session in `SubagentStart`; allow `ensureAgentSession` when `!provider` or explicit `CLEO_AGENT_ID` differs from inherited `CLEO_SESSION_ID`; drop broad `reviewer-*` dispatch-secret trap; check `authors.fallback` before `reviewerIsAuthor()` (`E_AUTHOR_UNPROVEN`, never blaming filer); use `reviewerIsAuthor()` in `review-dispatch.ts:305`. | Agent-tool subagent `cleo review verdict` success **0% -> 100%** (was 100% pre-filter drop); false "filer is author" refusals (`T219, T309, T193, T241`) **100% eliminated**; self-review guard **100% preserved**. |
| **4** | W1 | `T15243` | L5 | Critical · M · Med | — | Print `queuePosition` (`N of M`) and aggregated live `seenDoc` external memory holders at `t=0`; raise `TOP_MEMORY_TIMEOUT_MS` `2s -> 5s` with 120s cooldown (removing permanent `topFailed` poison) and aggregate multi-process apps (`RobloxStudio x 3`); fix `externallyHeld()` so latch light runs and brief score dips do not reset the 2m `externalSince` timer; fix impossible `measuredSmall` predicate (`<= LIGHT_FOOTPRINT_BYTES`, allow peaks down to `256 MiB`); add bounded `--class light` (`lint`/`check`, `512 MiB–1 GiB` charge, `1 GiB` heap, `1` worker, `1.5 GiB` tree `phys_footprint` watchdog ceiling) with 1 slot under non-critical external pressure (`reclaimable >= 2 GiB`). | Queue/blocker visibility **60s blind -> <1s**; top-1 macOS holder accuracy **0% (100% `top` timeout + `ps` RSS miss) -> 100%** (`phys_footprint`); heavy fail-fast **10–20 min stalls -> deterministic 2 min (5–10x faster)**; light charge **12 GiB -> 0.5–1.0 GiB (12–24x lower)**; local lint & single-file vitest under Roblox Studio pressure **0% -> 100% admitted** inside hard 1.5 GiB ceiling. |
| **5** | W1 | `T15241` | L3 | Critical · S · Med | — | Define signed-by-run CI scope-manifest contract and explicit `not-applicable` state (per `D11295`); support pinned always-running aggregate check in `pr-evidence.ts` and `ci-evidence.ts` (persisting run ID + manifest SHA, never inferring N/A from absent/failed/cancelled/pending/unreadable checks); ship reusable workflow template, apply to `ohio-extraction` (removing top-level `paths-ignore`), and include a pinned historical-SHA backfill workflow entry point (see Historical Backfill Step below) for pre-scope-gate merged PRs. | **New** docs-only PRs close **0% -> 100%** via normal sweep with **0 heavy CI minutes** and **3x fewer** per-PR evidence resolutions (`implemented`/`testsPassed`/`qaPassed` share one scope verdict). Already-merged nested PRs `#224` (`T129`) and `#226` (`T179`) close only after Wave 2 `T15240` nested routing + the one-time historical backfill step below. |
| **6** | W1 | `T15245` | L7 | Critical · S · Low | `T15239` (coord) | Add `run_council.py assemble <run-dir>` to deterministically build `output.md` with canonical `## Phase 1` / `## Phase 2` H2 headers; harden `validate.py` (enforce H2 phase boundaries, count only top-level non-fenced list items, accept verbatim owner-quote/decision evidence items, widen file-extension regex to cover `.luau`, `.json`, `.yaml`, etc.); fix all 4 `telemetry.py` bugs (`open_questions_count` bulleted+numbered, start-anchored `confidence` regex so `"high-weight"` cannot override `"medium"`, `render_tldr` `Conditions` bulleted+numbered, `run.json` `run_id` join). | Manual assembly failures on repro `774e2af6` **24 violations (23 bogus Evidence-pack errors) -> 0**; verbatim owner-quote acceptance **0% -> 100%** without fake file citations; telemetry accuracy **0/4 -> 4/4** fields accurate and joinable. |
| **7** | W2 | `T15240` | L2 | Critical · M · Med-High | `T15244` | Extend versioned `evidence.repositories` with origin identity validation (per `D11295`, refusing undeclared/malformed/other-CLEO-project checkouts); introduce contracts `PrRef`; make `pr:`/`ci:` repo selectors route to the declared checkout; thread `PrRef` through `merge-close`, `done --from-merge`, `change-set`, caches, per-repo cursors/waiting state, and closure-required review lookups; support `cleo done --from-merge owner/repo#275 --dry-run`; execute the one-time historical backfill closure for already-merged `ohio-extraction` docs-only PRs `#224` (`T129`) and `#226` (`T179`) once paired with `T15241`. | Field-reported **33 nested-repo tasks** (plus `T129`/`T179` after backfill) move from manual recovery to automatic sweep closure; **O(T x R) -> O(R + merged PRs + matched tasks)** (~33 task-level scans removed per pass); 0% cross-repo collision on identical PR numbers while T14711 guard stays green. |
| **8** | W2 | `T15252` | L1 (100x) | High · M · Low-Med | `T15239` | Replace 64 KiB silent truncation in `docs-fts.ts` (`DOCS_FTS_MAX_BYTES`) and `docs-ops.ts` (`SEARCH_MAX_BYTES_PER_DOC`) by indexing one `docs_fts` row per `##` section (using existing `splitDocIntoSections`/`sectionIds`) with zero prefix truncation; return `sectionId`, `heading`, and BM25 snippet in `docs query` and `memory find --docs`; replace `duplicate-check.ts` O(N) 1 MiB disk reads with an FTS5/SimHash candidate pre-filter. | Post-64 KiB doc recall (Phase 3 verdicts at chars 62,163–76,731) **0% -> 100%**; **`10–50x faster`** `cleo docs add` on large vaults (`O(log N)` pre-filter vs `O(N)` 1 MiB reads); section-level hit precision. |
| **9** | W2 | `T15253` | L4 (sib) | High · S · Low | `T15242` | Decouple `claimHeartbeat` and identity fast path from `HEAVY_TOOL_WORDS` across Claude Code, Codex, and OpenCode plugins using a lightweight shell mtime throttle (e.g., 5 min) before spawning `cleo`. | Silent mid-task claim-lease expiration during `git`/`gh`/`stylua` loops **100% eliminated** across all 3 harnesses; fast-path shell overhead stays **<5ms** (0 Node spawns on throttled calls). |
| **10** | W2 | `T15251` | L4 + L2 | High · M · Med | `T15242`, `T15240` | Teach `packages/core/templates/git-hooks/commit-msg:130` to resolve worktree/terminal-bound sessions when env vars are unset; install/verify managed `commit-msg` hooks in declared `evidence.repositories` nested repos; fix `auto-author.ts:156` so `publish` and `review request` backfill from worktree/branch/PR signals even when `task_created` exists; read PR commit trailers unconditionally in `review-request.ts:175`. | Valid `Cleo-Session`/`Cleo-Agent` commit trailer coverage **0% -> >95%** across worktrees and nested repos; eliminates manual retroactive `cleo claim` workarounds while preserving self-review refusal. |
| **11** | W2 | `T15259` | L2 (sib) | Critical · M · Med | `T15240`, `T15242` | Propagate `PrRef` through all remaining single-root / bare-number automation: `review-dispatch.ts:531-558`, `merge-train.ts:1041-1104`, `review-verdict.ts` and `review-request.ts` lookups + `packages/contracts/src/review-verdict.ts`, `resume-merge-order.ts:259-294`, `evidence-graph-links.ts:383-395`, and `evidence.ts:5261-5274` descendant revalidation (keeping legacy primary-repo rows readable). | **100% repo-qualified PR identity** across review, merge train, resume, and BRAIN links; **0% cross-repo verdict leak** on colliding PR numbers; repository-first dispatch stays **O(R + open PRs)**. |
| **12** | W3 | `T15254` | L1 (100x) | High · M · Low-Med | `T15239` | Add `cleo docs fetch <slug> --toc` (section IDs, headings, byte/token counts) and `--section <id>`; fix `--no-content` to skip reading blob bytes from disk; add `cleo docs update <slug> --section <id> --content -` wired into `projectDocUpdateThroughSections` + `SectionLeaseManager` for concurrent CRDT section writes. | **5–20x token reduction** reading large docs (`78.8 KB -> 0.3 KB` TOC or `14 KB` verdict section); **~5x faster** `--no-content` fetches; true concurrent multi-agent section authoring. |
| **13** | W3 | `T15256` | L1 (hyg) | Medium · M · Low | `T15239` | Centralize all payload caps in the `packages/contracts/src/` limits SSoT (resolving `DOC_NAME_MAX_LENGTH` 64 vs `SLUG_MAX_LEN` 80 drift); replace empty `catch {}` in `packages/cleo/src/dispatch/domains/docs.ts` (`blobMirror.put`, `writeAuditEntry`), `docs-ops.ts` (unreadable blobs), `attachment-store-accessor.ts` (`SlugCollisionError` strip), and `cleo-cant-bridge.ts:1224` with structured warnings/`skippedCount`; add durable retry/reconcile recovery for stale update heads (`packages/core/src/docs/docs-update.ts:1291-1299,1380-1391`, `W_DOC_PROJECTION_FAILED`) and missing add heads (`packages/cleo/src/dispatch/domains/docs.ts:289-308`, `W_DOC_HEAD_DEFERRED`); disclose silent slices in `nexus/brief-map.ts:213`, `memory/session-narrative.ts:275`, `export-document.ts:351`, `transcript-extractor.ts:722`, and silent 120-char/200-char/300-char auto-derived title/summary truncations (`packages/core/src/memory/retrieval/observe.ts:244`, `decisions.ts:657,681`, `quality-feedback.ts:609,667`, `graph-memory-bridge.ts:1304`, `manifest-builder.ts:116`, `memory-bridge.ts:169,191,203,216`). | **100% elimination** of silent cap drift, silent 120-char title truncation, bare `catch {}` store-write swallowers, and unrecovered deferred/stale doc heads across every audited site; single auditable limits contract matching CLEO's `_capped` MVI standard. |
| **14** | W4 | `T15255` | L5 (100x) | High · L · Med-High | `T15243` *(align `T15263`)* | Add native `<5ms` macOS `proc_pid_rusage(RUSAGE_INFO_V4)` probe (folded into existing/consolidated native target per `T15263`, no new npm package); record child exit peak memory (`wait4`/`ru_maxrss`) so `<10s` tools (`stylua` 30ms/2.83 MiB, `selene` 2.86 MiB, `biome` 13ms/13.6 MiB, single `vitest` 1.5s/329.7 MiB) auto-calibrate via `max(4 MiB, ceil(peak * 1.5))` (strictly `<=2x` actual peak for any command `>=2.1 MiB`, replacing the broken `128 MiB` floor that overcharged `stylua` 45x; sub-2 MiB helpers hit the negligible `4 MiB` OS floor); unify `tool-semaphore.ts` (`cleo verify --evidence tool:*`) to emit structured `E_RESOURCE_EXTERNAL_PRESSURE` + queue position; add live aggregated external holders to `cleo doctor tool-locks`; refine `criticalMemoryReason()` (`pressure-gate.ts:278`) so dynamic macOS swap `>=90%` vetoes light checks only with `<2 GiB` reclaimable or kernel `critical`. | Memory-holder probe latency **`2,300ms` (100% timeout) -> `<5ms` (~450x faster)**; fast-tool charge accuracy **`4,342x` overcharge -> `<=2x` actual peak** (`stylua` `12 GiB -> 5 MiB` [1.77x], `biome` `12 GiB -> 21 MiB` [1.54x], single `vitest` `6 GiB -> 495 MiB` [1.50x] — **~2,450x** tighter on `stylua`); **~100x reduction** in false waits & CI fallbacks on loaded 64 GiB Macs. |
| **15** | W4 | `T15257` | L4 (100x) | High · L · Med-High | `T15242`, `T15259` | Mint short-lived, cryptographically bound workload-scoped reviewer identity tokens at `SubagentStart` (Claude Code) and `orchestrate spawn` / `orca worker-start` (Codex, Kimi, Antigravity, Orca), bound to `(parentSession, agentId, prRef, headSha, role, expiresAt)` in a `0600` handle so any subsequent push or force-push to the same PR invalidates prior tokens; verify tokens + current `headSha` in `resolveReviewer()` and log structured provenance (`harness`, `parentSessionId`, `subagentId`, `authMethod`, `repoRef`, `headSha`) on every `review.verdict` / `review.record` row. | **100% harness-neutral** independent reviewer identity across 5 harnesses; **0% reliance** on Bash `PreToolUse` string rewriting or permission modes; cryptographic prevention of cross-session, cross-repo, and cross-push (stale-head) token replay. |
| **16** | W4 | `T15260` | L2 + L3 (100x) | Critical · L · High | `T15240`, `T15241`, `T15259` | Replace repeated task-first repo probes and 3-gate PR/CI re-derivation with event-driven, content-addressed evidence-scope manifests (PR, check-run, push, merge events + cursor reconciliation) indexed by `(repo, PR head, merge SHA, affected criteria)` and task-binding index (explicit repo, declared-file path, parent epic, declared-repo enumeration with ambiguity refusal); reuse validated manifests across `done`, `verify`, `complete`, `review`, `merge-train`, and `merge-close`; emit lag/reuse/read metrics. | Modeled **`97.5x` fewer primary operations** (`T=100, R=13, M=20`: `1,300 x 3` task-repo-gate probes -> `40` operations); benchmark target **>=95% fewer repeated GitHub PR/CI reads** and **>=100x fewer manual operator recovery steps** with 0 missed-event skips. |

### Historical Backfill Step (Already-Merged Hub PRs `#224` and `#226`)

Hub tasks `T129` (merged docs-only PR `#224`) and `T179` (merged docs-only PR `#226`) live in nested repository `ohio-extraction` and were merged **before** the always-on scope gate existed (`research-multi-repo-evidence-ci` measured `(none)` workflows run on both their PR heads and merge commits, and `packages/core/src/tasks/merge-close.ts:2273-2282` rejects `ohio-extraction` until Wave 2 `T15240` ships). Wave 1 `T15241` alone therefore proves closure on **new** docs-only PRs and fixtures; closing `#224` and `#226` without weakening fail-closed missing-check rules requires three ordered steps:

1. **Wave 1 (`T15241`):** Ship the pinned always-running CI scope gate and include a `workflow_dispatch` historical-backfill entry point in the reusable template that accepts an already-merged commit SHA + PR number, verifies the commit's diff against the pinned workflow definition on `main`, and publishes a signed-by-run scope manifest bound to that exact merge SHA.
2. **Wave 2 (`T15240`):** Register `ohio-extraction` in the Roblox hub's `evidence.repositories` (validated against `origin`) so `merge-close` and `done --from-merge` route `kryptobaseddev/ohio-extraction#224` and `#226` without `CLEO_EVIDENCE_GIT_ROOT` overrides.
3. **One-time Backfill Sweep (Post-Wave 2):** Dispatch the pinned backfill scope job in `ohio-extraction` for `#224` and `#226` (emitting signed `not-applicable` manifests for their merge SHAs), then run `cleo done --from-merge kryptobaseddev/ohio-extraction#224` and `#226` so the normal sweep closes `T129` and `T179` with full audit provenance and zero policy waivers.

### Parallel Dispatch Graph

```mermaid
flowchart LR
  subgraph W1["Wave 1 — Immediate Unblocks (5 Parallel Lanes + T15245)"]
    T15239["#1 T15239\nDocs 64K cap + ingest"]
    T15245["#6 T15245\nCouncil assemble/val/tel"]
    T15244["#2 T15244\nCommand context renderer"]
    T15242["#3 T15242\nSubagent/filer reviewer"]
    T15243["#4 T15243\nQueue + --class light"]
    T15241["#5 T15241\nCI scope gate (docs-only)"]
    T15239 --> T15245
  end

  subgraph W2["Wave 2 — Multi-Repo & Root-Cause Siblings"]
    T15240["#7 T15240\nNested repos + PrRef"]
    T15252["#8 T15252\nSection FTS5 + pre-filter"]
    T15253["#9 T15253\nDecouple hook heartbeat"]
    T15251["#10 T15251\nWorktree/nested trailers"]
    T15259["#11 T15259\nPrRef adjacent automation"]
  end

  subgraph W3["Wave 3 — Progressive Disclosure & Hygiene"]
    T15254["#12 T15254\nDocs --toc / --section"]
    T15256["#13 T15256\nLimits SSoT + no swallow"]
  end

  subgraph W4["Wave 4 — 100x Architectural Multipliers"]
    T15255["#14 T15255\nNative <5ms probe + rusage"]
    T15257["#15 T15257\nScoped reviewer tokens"]
    T15260["#16 T15260\nEvent-driven scope manifests"]
  end

  T15244 --> T15240
  T15239 --> T15252
  T15239 --> T15254
  T15239 --> T15256
  T15242 --> T15253
  T15242 --> T15251
  T15240 --> T15251
  T15240 --> T15259
  T15242 --> T15259
  T15243 --> T15255
  T15242 --> T15257
  T15259 --> T15257
  T15240 --> T15260
  T15241 --> T15260
  T15259 --> T15260
```

> **Note on `T15263` inside Epic `T15238`:** `T15263` (*Plan: consolidate CLEO's 18 published npm packages into one (two at most)*, filed from the owner decision on `T15232`) lives under `T15238` as an orthogonal packaging initiative rather than one of the seven Roblox field lessons. It runs independently on its own track and acts as a packaging guardrail on Order 14 (`T15255`): any native macOS `proc_pid_rusage` helper must fold into an existing/consolidated native module rather than adding a new published npm package.

---

## Complete Defect-to-Task Coverage Verification

Every defect instance surfaced across the three codebase audits (`T15246`, `T15247`, `T15248`) is mapped below to confirm zero unowned defects:

| Investigation & Defect Class | Audited Code Sites | Owning Task(s) |
|---|---|---|
| **T15246 — Blanket 64 KiB inline doc refusal, unbounded stdin buffering & silent council drops** | `packages/core/src/security/input-sanitization.ts:54,132-148,437-444`, `packages/cleo/src/dispatch/middleware/sanitizer.ts:30-60`, `packages/cleo/src/cli/commands/docs.ts:114-122,426,1458`, `packages/skills/skills/ct-council/scripts/run_council.py:274-368,476-486,631` | `T15239` (Order 1) |
| **T15246 — `ct-council` missing `assemble`, validator bleed/quotes/extensions & 4 telemetry bugs** | `packages/skills/skills/ct-council/scripts/run_council.py:34,650-735`, `SKILL.md:142`, `validate.py:72-104,120-137`, `telemetry.py:203-216,254,348` | `T15245` (Order 6) |
| **T15246 — Silent 64 KiB FTS5/query search truncation & O(N) duplicate scan** | `packages/core/src/docs/docs-fts.ts:44,209`, `packages/core/src/docs/docs-ops.ts:327,462,632,673`, `packages/core/src/docs/duplicate-check.ts:41,281-315` | `T15252` (Order 8) |
| **T15246 — Full-envelope fetch bloat, `--no-content` blob read & no `--section` CLI write** | `packages/core/src/docs/fetch-result.ts:46,161`, `packages/cleo/src/cli/commands/docs.ts:718-724`, `packages/core/src/docs/docs-update.ts`, `section-write-path.ts`, `section-merge.ts` | `T15254` (Order 12) |
| **T15246 — Scattered payload caps, slug drift (64 vs 80), bare `catch {}` swallowers, deferred/stale conduit heads & silent slices/title truncations** | `packages/core/src/docs/doc-name-rule.ts:19` vs `packages/cleo/src/dispatch/domains/docs.ts:289-308,399,1744-1783,1900-1931`, `packages/core/src/docs/docs-update.ts:1291-1299,1380-1391`, `docs-ops.ts:464,675`, `attachment-store-accessor.ts:171-188`, `packages/core/src/nexus/brief-map.ts:213`, `packages/core/src/memory/session-narrative.ts:59,275`, `packages/core/src/memory/retrieval/observe.ts:244`, `packages/core/src/memory/decisions.ts:657,681`, `packages/core/src/memory/quality-feedback.ts:609,667`, `packages/core/src/memory/graph-memory-bridge.ts:1304`, `packages/core/src/memory/manifest-builder.ts:116`, `packages/core/src/memory/memory-bridge.ts:169,191,203,216`, `export-document.ts:351`, `transcript-extractor.ts:722`, `packages/cleo-os/extensions/cleo-cant-bridge.ts:1224` | `T15256` (Order 13) |
| **T15247 — Generated commands dropping `CLEO_PROJECT_ROOT` / `CLEO_EVIDENCE_GIT_ROOT`** | `packages/core/src/tasks/done-plan.ts:303,321,356-368,403-410,821-827,1669-1717`, `done-record.ts:259-292`, `gate-runner.ts:1010-1040,1564-1584`, `merge-close.ts:1187-1192` | `T15244` (Order 2) |
| **T15247 — Path-filtered docs-only CI absent-check refusal & 14-day retry churn** | `packages/core/src/release/pr-evidence.ts:1231-1378,1631-1688`, `packages/core/src/release/ci-evidence.ts:868-955,3988-4007,4148-4166`, `packages/core/src/tasks/merge-close.ts:122-129` | `T15241` (Order 5) |
| **T15247 — Single-root merge sweep, non-routing repo selectors & bare PR waiting state** | `packages/core/src/tasks/merge-close.ts:1761-1765,2273-2282,2297-2339,2366-2388,2403-2439,2767-2808,2991-3024`, `packages/contracts/src/merge-close.ts`, `packages/core/src/tasks/evidence.ts:578-607,2044-2062`, `change-set.ts:1667-1687,1945-1961` | `T15240` (Order 7) |
| **T15247 — Adjacent single-root / bare-PR automation (review, train, resume, BRAIN, descendant CI)** | `packages/core/src/tasks/review-dispatch.ts:531-558`, `merge-train.ts:1041-1104`, `review-verdict.ts:323-335,398-454,591-633,1209-1218,1302-1353`, `review-request.ts:26-32,150-178,197-216,269-335`, `packages/contracts/src/review-verdict.ts`, `resume-merge-order.ts:259-294`, `evidence-graph-links.ts:383-395`, `evidence.ts:5261-5274` | `T15259` (Order 11) |
| **T15247 — Task-first O(T x R) polling & 3-gate PR/CI re-derivation** | Multi-repo event receipts, content-addressed scope manifests, indexed task bindings, cursor reconciliation | `T15260` (Order 16) |
| **T15248 — PreToolUse drop, `SubagentStart` drop, `ensureAgentSession` bail (7 callers), `reviewer-*` trap & filer-vs-author order** | `packages/adapters/src/providers/shared/heavy-command-hook-install.ts:80-112,261`, `packages/cleo/src/cli/hook-entry.ts:898,914-923,1055,1080`, `subagent-start-entry.ts:68-89`, `packages/core/src/store/session-store.ts:1461-1474,2044,2357`, `review-verdict.ts:82,166,731-752,895,1040-1073,1513`, `review-record.ts:90`, `review-request.ts:163`, `review-dispatch.ts:305`, `claims.ts:76`, `focus-state-store.ts:344`, `orphan-recovery.ts:987` | `T15242` (Order 3) |
| **T15248 — Blind pressure waits, `top` 2s timeout + sticky `topFailed`, `externalSince` resets, impossible `measuredSmall`, no bounded `--class light`** | `packages/core/src/resources/pressure-gate.ts:451-467`, `admission-ledger.ts:566-588,619,1477,2607,2979,2993-3000,3027,3120-3123`, `top-memory.ts:19,87,118-127`, `run-class.ts:23-35,1388-1455`, `run-governed.ts:711`, `governor.ts:547,650`, `packages/contracts/src/resource-governor.ts:44-53` | `T15243` (Order 4) |
| **T15248 — `claimHeartbeat` starvation behind `HEAVY_TOOL_WORDS` (Claude Code, Codex, OpenCode)** | `packages/adapters/src/providers/shared/heavy-command-hook-install.ts:80-112,261,1388-1460`, `packages/cleo/src/cli/hook-entry.ts:1007` | `T15253` (Order 9) |
| **T15248 — Missing worktree/nested `commit-msg` trailers, blocked `auto-author` backfill & conditional trailer read** | `packages/core/templates/git-hooks/commit-msg:130`, `packages/core/src/tasks/auto-author.ts:155-171`, `packages/core/src/tasks/review-request.ts:175` | `T15251` (Order 10) |
| **T15248 — Slow `top` probe, `<10s` uncalibrated tools, `tool-semaphore` error wrapping, `doctor tool-locks` & dynamic swap veto** | `packages/core/src/resources/top-memory.ts`, `run-governed.ts:1066,1085`, `hook-footprint.ts:66`, `pressure-gate.ts:278-296`, `packages/core/src/tasks/tool-semaphore.ts:206,265,290`, `packages/cleo/src/cli/commands/doctor-tool-locks.ts` | `T15255` (Order 14) |
| **T15248 — Harness-dependent Bash string rewriting & missing cryptographic reviewer provenance** | Ephemeral workload-scoped reviewer tokens across `SubagentStart`, `orchestrate spawn`, `orca worker-start`, `resolveReviewer`, and review audit rows | `T15257` (Order 15) |

---

## Non-Negotiable Safety Invariants

Every implementation PR in Waves 1–4 MUST preserve these invariants:

1. **Evidence fail-closed (Lessons 2 & 3):** Missing, failed, cancelled, pending, or unreadable checks NEVER mean `not-applicable`. Only a successful, app/workflow-pinned scope check binding exact diff and workflow definition SHAs may issue `not-applicable`. Mixed docs/code diffs and markdown under runtime/template roots follow code rules. Workflow-editing PRs keep default-branch push-only trust.
2. **Repository trust boundary (Lesson 2):** Undeclared nested clones and checkouts belonging to another CLEO project remain refused (T14711). Every persisted PR, sweep, cache, and review record carries repository identity; dry runs never mutate receipts, cursors, or task state.
3. **Independent review & non-self-review (Lesson 4):** Separating filer provenance from delivery authorship must never allow an author to review their own code. Unproven delivery authorship fails closed with `E_AUTHOR_UNPROVEN`. Workload-scoped reviewer tokens bind `(parentSession, agentId, prRef, headSha, role, expiresAt)` and reject cross-session, cross-repo, and stale-head replay after any push.
4. **Hard OOM protection on light runs (Lesson 5):** `--class light` is never unbounded: every admitted light run carries heap, worker, and active `1.5 GiB` tree `phys_footprint` watchdog ceilings and stays blocked at kernel `critical` pressure or `<2 GiB` reclaimable RAM.
5. **No silent storage, memory, or search loss (Lessons 1 & 7):** Inline stdin reads enforce the `16 MiB` byte limit while streaming (never buffering unbounded input first); document bytes are never silently mutated by input sanitization; search and duplicate engines never silently truncate past 64 KiB; deferred/stale doc heads have durable reconciliation; store refusals never exit `0` without an explicit opt-in fallback policy (`--fallback-verdict`) and machine-readable receipt in `INDEX.jsonl`.

---

## Owners

- **Epic & Release Owner (`T15238`):** Project owner (signs off on the 9 policy decisions below and accepts final hub verification with `roblox-studio-games-lead`).
- **Execution Coordinator:** `cleocode-lead` orchestrates wave dispatch (5 parallel Wave 1 lanes -> Wave 2 -> Wave 3 -> Wave 4), enforces independent non-author reviews, and coordinates `T15255`'s native probe placement with `T15263`.
- **Field Verification Partner:** `roblox-studio-games-lead` confirms each wave in `/Users/keatonhoskins/projects/roblox-studio-games` (`ohio-extraction` nested repo, `ct-council` run `774e2af6`, docs-only PRs `#224`/`#226`, external worktree `bream`, Agent-tool subagent review, and Roblox Studio memory pressure).
- **Per-Task Delivery Ownership:** One worker per task ID (`T15239`–`T15245`, `T15251`–`T15257`, `T15259`–`T15260`), strictly following the single-concern file boundaries in the Deduplication and Ownership Matrix above.

### Answered Owner Decisions (`D11295`, 2026-12-20)

The owner answered **Q1, Q2, Q4, and Q5** in decision `D11295` (selecting Option A on each). Those four questions are **closed** and locked into Wave 1–2 implementation:

| Question | Decision (`D11295`) | Status | Locked Behavior & Task |
|---|---|---|---|
| **Q1** — `run_council.py ingest` failure policy | **Option A:** Fail non-zero by default with a retry command, record failure in `INDEX.jsonl`, and store `verdict.md` + `tldr.md` only when `--fallback-verdict` is explicitly passed; never silent. | **Answered (`D11295`)** | Enforced in `T15239` (Order 1). |
| **Q2** — Inline doc payload ceiling | **Option A:** `16 MiB` inline (`--content` / stdin, enforced via streaming byte count in `packages/cleo/src/cli/commands/docs.ts:114-122`) and `64 MiB` file (`<file>`, matching `packages/core/src/cloud/doc-bytes.ts` `MAX_DOC_BYTES`), measured in bytes and defined once in the contracts limits module. | **Answered (`D11295`)** | Enforced in `T15239` (Order 1) and consolidated in `T15256` (Order 13). |
| **Q4** — Docs-only `not-applicable` CI evidence | **Option A:** Always-on pinned CI scope job in each repo that classifies changed paths and publishes a signed-by-run manifest marking tests/QA `not-applicable` for docs-only diffs; missing checks stay fail-closed. | **Answered (`D11295`)** | Enforced in `T15241` (Order 5), plus historical backfill for `#224`/`#226` after `T15240`. |
| **Q5** — Nested repository admission | **Option A:** Nested repos are declared in versioned `evidence.repositories` and validated against their git `origin`; no auto-discovery of arbitrary nested clones. | **Answered (`D11295`)** | Enforced in `T15240` (Order 7) and consumed by `T15251` (Order 10). |

### Open Owner Questions (Q3, Q6–Q9 — Awaiting Owner Selection)

Questions **Q3, Q6, Q7, Q8, and Q9** remain **open** for owner selection (`cleocode-lead` will ask the owner via the ask tool). Each lists its recommended default so Wave 1 is unblocked in the meantime.

#### Q3. [OPEN] How should Epic `T15238` scope Waves 2–4 (the 9 follow-up / 100x tasks)?
- **Option A (Recommended): Keep Waves 1–3 (`T15239`–`T15245`, `T15251`–`T15254`, `T15256`, `T15259`) inside `T15238`, and decide whether Wave 4 (`T15255`, `T15257`, `T15260`) stays in `T15238` or spins into a dedicated `100x` follow-on epic once Wave 1 is verified in the Roblox hub.**
  - *What happens:* Delivers every field-lesson fix plus zero-truncation search, multi-repo review parity, worktree trailers, and `--toc`/`--section` in one cohesive release without holding epic closure hostage to the 3 largest structural rewrites if the owner wants `T15238` closed sooner.
  - *Trade-off:* Requires one lightweight reparenting step if Wave 4 splits later.
- **Option B: Keep all 16 tasks (Waves 1–4) inside `T15238` until the full 100x architecture lands.**
  - *What happens:* Single epic tracks the entire end-to-end 100x program from immediate unblocks through event-driven manifests and native probes.
  - *Trade-off:* `T15238` stays open longer while the 3 large Wave 4 tasks complete.
- **Option C: Scope `T15238` strictly to the 7 original field-lesson tasks (`T15239`–`T15245`) and move all 9 follow-up/100x tasks (`T15251`–`T15260`) to a new epic now.**
  - *What happens:* Fastest closure for `T15238`.
  - *Trade-off:* Risks leaving Phase 3 verdicts unsearchable past 64 KiB (`T15252`) and bare-PR collisions in `review-dispatch` (`T15259`) deprioritized after `T15238` closes.

#### Q6. [OPEN] How should tasks bind to a repository in a multi-repo hub?
- **Option A (Recommended): Explicit task repository binding with declared-file path and parent-epic inheritance fallback.**
  - *What happens:* Explicit tasks are unambiguous; declared files and game/product epics eliminate repetitive per-task metadata; ambiguous candidates fail closed instead of guessing.
  - *Trade-off:* Adds an optional repository binding field in Wave 4 (`T15260`), while Wave 2 (`T15240`) works immediately via repository enumeration and qualified `PrRef`s with no task-table migration.
- **Option B: Declared-file paths only.**
  - *What happens:* No task metadata field needed.
  - *Trade-off:* Research, measurement, and cross-repo tasks often have no declared file list.
- **Option C: Search every declared repository on every task operation.**
  - *What happens:* Zero task metadata.
  - *Trade-off:* Higher latency (`O(T x R)`) and frequent ambiguity on colliding branch names or PR numbers.

#### Q7. [OPEN] How should `cleo review verdict` behave when a task has only a filer (no claim, no commit trailers)?
- **Option A (Recommended): Auto-capture delivery authorship (`T15251`) and fail closed with `E_AUTHOR_UNPROVEN` (checked before `reviewerIsAuthor()`, never blaming the filer).**
  - *What happens:* Worktree/terminal `commit-msg` trailers and `auto-author` backfill give >95% of PRs a proven implementer automatically; when genuinely absent, CLEO returns `E_AUTHOR_UNPROVEN` instructing the implementer to claim instead of falsely refusing the lead filer as author.
  - *Trade-off:* Preserves strict non-author independence while removing misleading refusals and nearly all manual claim friction.
- **Option B: Allow a filer to review with an explicit `--implementer <agent>` attestation when commits lack trailers.**
  - *What happens:* Unblocks unhooked legacy repos in one command.
  - *Trade-off:* Weakens independence enforcement because a single agent could attest another name.
- **Option C: Keep strict fail-closed refusal requiring manual `cleo claim` before review.**
  - *What happens:* Strongest invariant with minimal change.
  - *Trade-off:* Leads keep hitting manual claim friction on unhooked or nested repos.

#### Q8. [OPEN] Which subagent reviewer identity trust model should CLEO standardize on?
- **Option A (Recommended): Fix Claude Code `PreToolUse` + `SubagentStart` auto-session and drop the `reviewer-*` prefix trap now (`T15242`), then roll out harness-minted ephemeral scoped tokens bound to `(parentSession, agentId, prRef, headSha, role, expiresAt)` in Wave 4 (`T15257`).**
  - *What happens:* Zero-friction independent Agent-tool reviews work immediately under Claude Code with real distinct sessions; Wave 4 brings cryptographic workload-scoped, head-SHA-bound tokens to Claude Code, Codex, Kimi, Antigravity, and Orca.
  - *Trade-off:* Narrow Phase 1 trust window if a malicious author manually overrides `CLEO_AGENT_ID` (mitigated by separate session binding in Wave 1 and closed cryptographically in Wave 4).
- **Option B: Require explicit `cleo review request` or `cleo review dispatch` before any subagent can record a counted verdict.**
  - *What happens:* Lead pre-authorizes every reviewer identity explicitly.
  - *Trade-off:* Adds 1–2 CLI round trips to every Agent-tool review and keeps daily friction high.
- **Option C: Accept a self-declared `--reviewer <id>` flag on `cleo review verdict`.**
  - *What happens:* Works immediately across all harnesses with no hook setup.
  - *Trade-off:* Self-declared identity is trivially spoofable by an author without session isolation.

#### Q9. [OPEN] What memory bound and macOS dynamic-swap policy should govern `--class light` under external pressure?
- **Option A (Recommended): Bounded `--class light` (`512 MiB–1 GiB` static fallback before 3 runs, calibrating via `max(4 MiB, ceil(peak * 1.5))` in `T15255`; `1 GiB` V8 heap, `1` worker, hard `1.5 GiB` tree `phys_footprint` watchdog kill ceiling) covering native linters AND single-file unit tests, 1 concurrent slot when `reclaimable >= 2 GiB` and `pressureLevel !== critical`.**
  - *What happens:* Unblocks both fast linters (`stylua`/`selene`/`biome`, 2.8–14 MiB) and single-file unit tests (`vitest`, measured 330 MiB) while Roblox Studio holds RAM, with active OOM enforcement killing any runaway job past 1.5 GiB.
  - *Trade-off:* A single-file test uses ~330 MiB transiently while Roblox Studio is open, safely bounded by the 1.5 GiB ceiling and 2 GiB reclaimable floor.
- **Option B: Strict `512 MiB` bound for native linters/formatters only (`stylua`, `selene`, `biome`, `ruff`); single-file `vitest` stays in `test-run` (blocked under external pressure).**
  - *What happens:* Lowest possible memory footprint under pressure.
  - *Trade-off:* Agents still have to fall back to CI for every single unit-test file whenever Roblox Studio is open.
- **Option C: Option A plus exempt macOS dynamic swap `>=90%` from blocking `--class light` when `pressureLevel <= warning` and `reclaimable >= 4 GiB`.**
  - *What happens:* Eliminates false critical vetoes on Macs with small dynamic swapfiles (measured `87.8%` of `8 GiB` swap with `14.7 GiB` reclaimable RAM), keeping `--class light` available near swap-expansion boundaries.
  - *Trade-off:* Slightly higher tolerance for running one bounded light check as macOS expands swap (already scheduled for Wave 4 in `T15255`; selecting Option C pulls this rule into Wave 1 `T15243`).

---

## Sources

- **Investigation 1 (`T15246`, Lessons 1 & 7):** Canonical research doc `docs-size-limits-council-ingest-research`
- **Investigation 2 (`T15247`, Lessons 2, 3 & 6):** Canonical research doc `research-multi-repo-evidence-ci` (PR `#3307` on branch `task/T15247`)
- **Investigation 3 (`T15248`, Lessons 4 & 5):** Canonical research doc `reviewer-identity-and-external-pressure-admission`
- **Owner Decisions:** `D11295` (2026-12-20, answering Q1, Q2, Q4, Q5; Q3 and Q6–Q9 remain open)
- **Epic & Child Tasks:** `T15238` (parent epic), `T15239`–`T15245` (seven field lessons), `T15246`–`T15248` (investigations), `T15249` (this synthesis), `T15251`–`T15257`, `T15259`, `T15260` (follow-ups & 100x architecture), `T15263` (orthogonal npm packaging consolidation guardrail)
