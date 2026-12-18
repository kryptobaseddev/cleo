# BRAIN quality audit (cleocode store, 2026-12-18)

Task T15102 · epic T15100 · read-only audit.

## Question

How much of what BRAIN stores is junk, duplicated or never used, which writers produce it, which readers never surface memory, and what should change?

## Findings

Most of what BRAIN stores is machine output with no reuse value, and most readers either show none of it or show the wrong slice.

- 99.4% of `brain_patterns` is retired dispatch-trace rows.
- 91% of `brain_page_edges` point at nodes that do not exist.
- `brain_usage_log` holds no record of memory use at all: every one of its 13,266 rows is keyed by a task id.
- Consolidation, plasticity and weight history have been frozen since 2026-08-06.
- `cleo focus` and `cleo resume` surfaced 0 memory rows for this task. Tier-0 spawn prompts get none.

Owner decisions (`brain_decisions` written by `cleo ask` and the lead) are the one clean store: in a graded sample of current decisions, 21 of 30 were useful.

## Sources

- **Store copy.** `cleo backup add` produced snapshot-20261218-085024. Its `cleo.db` was copied to a scratch file and opened with `sqlite3 -readonly`. The live `.cleo/cleo.db` was never opened.
- **Readers.** They were exercised through CLEO commands on the live project: `cleo briefing`, `cleo focus T15102`, `cleo resume`, and `cleo memory find` (twice).
- **Code.** Writers and readers were traced with `rg` over `packages/*/src` (tests excluded) at a48fe2560.
- **Grading.** 30 random current rows per table were graded by hand, each as **useful**, **trivial**, **wrong** or **duplicate**. Definitions:
  - **useful:** a future agent would act differently after reading it.
  - **trivial:** a true but historical status line ("vX shipped", "N tasks closed").
  - **wrong:** stale or contradicts current protocol.
  - **duplicate:** the same fact as another row.

## Per-table counts

| Table | Rows | Current (invalid_at null) | Notes |
|---|---:|---:|---|
| brain_patterns | 14,769 | 89 | 14,680 dispatch traces, all invalidated; 14,634 prune_candidate |
| brain_observations | 6,291 | 5,638 | 5,112 prune_candidate never pruned; 3,006 rows have no content_hash |
| brain_learnings | 217 | 212 | 60 session-grade rows (28%) |
| brain_decisions | 268 | 172 | 83 AGT- rows are test fixtures (already invalidated) |
| brain_page_nodes | 33,074 | n/a | 18,486 pattern nodes, 18,405 of which mirror invalidated or absent patterns |
| brain_page_edges | 180,444 | n/a | 164,989 (91%) have a missing endpoint node; 141,822 are task_touches_symbol |
| brain_plasticity_events | 28,809 | n/a | all on 2026-08-06, 5 sessions |
| brain_weight_history | 50,000 | n/a | exactly 50,000 (capped); all 2026-08-06 |
| brain_retrieval_log | 2,703 | n/a | 2,198 find-rrf, 505 fetch; 3,660 distinct entries ever returned |
| brain_usage_log | 13,266 | n/a | 100% keyed by task id (T13938…), used=1 on every row |
| brain_consolidation_events | 250 | n/a | last run 2026-08-06; 0 rows with trigger maintenance |
| brain_observations_staging | 239 | n/a | one 2026-04/05 noise sweep; 103 applied, 136 skipped |
| brain_memory_links | 211 | n/a | |
| empty: attention, memory_trees, modulators, promotion_log, session_narrative, sticky_notes, task_observations, transcript_events, v2_candidate, deriver_queue, embeddings | 0 | n/a | features with no rows on this store |

### Observations by writer (source_type / type)

| Writer | Rows | Avg quality | Ever cited | Last write |
|---|---:|---:|---:|---|
| observer-compressed / change (observer-reflector) | 2,967 | 0.84 | 541 | 2026-08-20 |
| manual / bugfix, feature, discovery, refactor… (`cleo memory observe`) | 2,094 | 0.77–0.83 | 650 | 2026-12-18 |
| agent / change (incl. 421 "Consolidated: change observations (5 entries)") | 555 | 0.48 | 31 | 2026-09-23 |
| agent / feature, discovery | 426 | 0.55 | 56 | 2026-11-11 |
| agent / lesson (one bulk import 2026-10-25, 3 seconds) | 142 | 0.56 | 0 | 2026-10-25 |
| session-debrief / session-summary | 37 | 0.70 | 0 | 2026-12-17 |
| sleep-consolidation / change | 21 | 0.59 | 1 | 2026-08-06 |

Writes since 2026-12-01: 30 session-summary rows (30 are "Session summary: 0 completed, 0 created (global)") and 26 manual rows. More than half of this month's observation writes are empty session summaries.

**Age.** 4,837 observations (77%) predate 2026-07-01. Recall does not weight recency: `memory find "worktree"` ranks D004 ("T9269 prompt-caching … committed on worktree branch", 2026-05) first.

**Duplication.** 829 observations share an exact title with another row. Observer notes repeat a title up to 28 times. Decisions: 268 rows, 211 distinct texts. Patterns: 14,769 rows, 102 distinct 60-character prefixes.

## Graded samples (30 rows each, random, current rows)

| Table | Useful | Trivial | Wrong | Duplicate | Junk rate (not useful) |
|---|---:|---:|---:|---:|---:|
| observations | 6 | 17 | 0 | 7 | 80% |
| learnings | 2 | 11 | 15 | 2 | 93% |
| decisions | 21 | 8 | 1 | 0 | 30% |
| patterns (current only; all-rows sample was 30/30 invalidated dispatch traces) | 3 | 17 | 2 | 8 | 90% |
| Axiom observations | 6 | 7 | 0 | 17 | 80% |
| page_nodes | 0 | 3 | 0 | 27 (15 mirror invalidated traces, 12 mirror tasks/files/docs) | 100% |

### Sample notes

- **Observations.**
  - Useful: O-34f2a5c7 (ExitCode.AC_LOCKED), O-509e331b (nested npm cache trap), O-mpndvwe7-0 (evidence gate deadlock), O-c376834e (skipIf deflake), O-2f1097f8 (worktree commit reachability), O-mv88wgn6-0 (SDK drift gate).
  - Duplicate: O-d8b987c6, O-e041666d/O-f176a384, O-4a87c4d4, O-74226818, and two "Consolidated:" rows.
  - Trivial: the rest are release and closure status lines from 2026-04/05.
- **Learnings.**
  - Wrong: 14 rows are session-grade text ("session.end never called", "No query gateway calls", "No admin.help"). That advice refers to retired MCP-era operations and contradicts the current protocol, where ending a session is optional. L-5dc52afc states a rule that is not current.
  - Useful: L-3543fa70 (getCleoProjectRoot in worktrees), L-e67568f4 (merge before teardown).
- **Decisions.**
  - Useful: owner and lead decisions D11xxx.
  - Trivial: one-shot event records (D11220 cut canary, D11197 machine update, D11222 backfill done, D006/D007/D013 closures).
  - Wrong: D11184 (defer CleoOS retirement). D11227 overrides it, but D11184 is not marked superseded.
- **Patterns.**
  - Useful: P-b2e59bf4 (lead bypass; 708 citations, with P-75035d53 and P-131d64d2 as near copies), P-50adf8a9, P-3efa07f1.
  - Wrong: P-a6475ea9 (M6 refusal gate), P-3c0cbd73 (stale test counts as closure evidence).
  - Trivial: the rest are dream-cycle self-description ("Observations are merged…", "Dream cycles … 13-15 memories").

## Writer map (top junk writers first)

| # | Writer | file:line | Rows | Problem |
|---|---|---|---:|---|
| 1 | Dispatch-trace pattern writer (producer since removed; format kept) | packages/core/src/memory/dispatch-trace-format.ts:34 | 14,680 patterns + 18,405 page nodes | Retired and hidden from recall (eligibility.ts:69), never deleted |
| 2 | Nexus git-log task linker | packages/core/src/nexus/tasks-bridge.ts:138 | 141,822 edges | Writes task_touches_symbol edges to symbol ids that have no page node; mostly test files |
| 3 | Observer-reflector | packages/core/src/memory/observer-reflector.ts:438 | 2,967 | "[Observer pN]" status lines; same title stored up to 28× |
| 4 | Consolidation merge | packages/core/src/memory/brain-lifecycle.ts:322 | 421+ | Count-only title "Consolidated: change observations (N entries)" |
| 5 | Usage feedback | packages/cleo/src/dispatch/domains/tasks.ts:549, packages/cleo/src/dispatch/domains/check.ts:944 | 13,266 | Passes the task id as the memory id, so the usage log measures nothing (already filed: T14759) |
| 6 | Session grade → learnings | packages/core/src/sessions/session-grade.ts:316, :327 (via hooks/handlers/session-hooks.ts:70) | 60 | Two template learnings per session; advice is wrong for the current protocol |
| 7 | Agent execution learning | packages/core/src/agents/execution-learning.ts:179, :202 | 83 decisions | Test fixtures (T001, T002, T003, T999) written to the live store |
| 8 | Session memory bridge | packages/core/src/sessions/session-memory-bridge.ts:76 | 37 | Stores "0 completed, 0 created" summaries as verified with quality 0.7 |
| 9 | Sleep consolidation / dream patterns and learnings | packages/core/src/memory/sleep-consolidation.ts:1213 | 49 learnings, 41 optimization patterns | Self-referential meta-insights; frozen since 2026-08-06 |
| 10 | STDP plasticity | packages/core/src/memory/brain-stdp.ts:675 | 28,809 events, 50,000 history | One day of activity; nothing since |

Clean writers:
- `cleo memory observe` (manual source_type: 2,094 current rows, highest citation rate).
- Owner decisions via `cleo ask` / decision store.
- The 2026-10-25 lesson import, which briefing uses.

## Reader map (dead readers flagged)

| Reader | file:line | What it surfaces | Status |
|---|---|---|---|
| `cleo briefing` lessons | packages/core/src/sessions/briefing.ts:500-540 | 4 lessons + recent observations (searchBrainCompact query "session") | Works; this is the only memory most agents see |
| `cleo briefing` current guidance | packages/core/src/sessions/briefing.ts | latest decisions | Works; good signal |
| `cleo briefing` memory bundle / memoryContext | packages/core/src/sessions/briefing.ts:757 | PSYCHE bundle | Withheld by default (`_withheld.bundle` 3,143 B, `memoryContext` 2,211 B); agents never see it |
| `cleo focus <id>` brainContext | packages/cleo/src/dispatch/domains/focus.ts:212-214 | memory find on the literal task id | **Dead for new tasks:** focus T15102 returned 0/0/0 |
| `cleo resume` | packages/core/src/sessions/resume-board.ts | none | **Dead:** reads no memory (0 memory ids in a 66 KB envelope) |
| Spawn prompt memory | packages/core/src/orchestration/spawn.ts:755, spawn-prompt.ts:1891 | PSYCHE bundle | **Dead at tier 0** (the default lead dispatch, including this task); tier ≥ 1 only |
| `cleo memory find` | brain-retrieval / RRF | hybrid search | Works; no recency weight, so 2026-05 status rows outrank current facts |
| Quality feedback (correlateOutcomes) | packages/core/src/memory/quality-recompute.ts:176, :208 | usage log joined on entry id | **Dead:** usage log ids are task ids, so it never matches a memory row |
| Plasticity readers (memory explain stdp weights, nexus plasticity) | packages/cleo/src/dispatch/domains/memory.ts:1397, packages/core/src/memory/nexus-plasticity.ts:373 | stdp edges | Read data frozen since 2026-08-06 |
| Sentient brain ingester | packages/core/src/sentient/ingesters/brain-ingester.ts:22 | current rows minus auto-rows | Works; inherits the junk above minus the auto-row rules |

Retrieval reality: 3,660 distinct entries were ever returned, out of 21,545 memory rows (17%). Of patterns, 128 distinct rows were ever returned; 845 retrievals were a fixed query "pattern" in 2026-04/06 that no longer runs.

## Second data point: Axiom app store (snapshot-20261218-090306)

Method: `cleo backup add` was run from axiom-app and the snapshot was copied and opened read-only. That backup resumed an orphan Axiom session (ses_20261217053241_688559); this was its only side effect.

**Counts.**

| Table | Rows |
|---|---:|
| observations | 11,234 |
| decisions | 946 |
| patterns | 766 |
| learnings | 6 |
| page nodes | 23,056 |
| page edges | 178,073 |
| retrieval log | 11,627 |
| usage log | 4,468 |
| consolidation events | 0 |
| plasticity events | 0 |

**Same junk shapes:**
- 7,022 of 11,234 observations (63%) are "Doc attached:" rows. The attachment row already holds that link, and one doc slug appears up to 63 times.
- 766 of 766 patterns (100%) are dispatch traces.
- All 6 learnings are session-grade templates.

**Grade.** A 30-row sample of current observations: 6 useful, 7 trivial, 0 wrong, 17 duplicate ("Doc attached"). The junk rate is 80%, the same as cleocode.

**Retrieval is focus-shaped.** The top retrieval queries are bare task ids (T386 ×318, T1776 ×192): focus.ts:212 searches memory by the literal id.

### Why usageRate reads 1 and noiseRatio reads 0 while the content is poor

**usageRate (1.0).** It is `used=1 rows / all rows` in brain_usage_log (packages/core/src/memory/quality-feedback.ts:340-350). The only writers (tasks.ts:549, check.ts:944) always pass `used=true` and the task id as the memory id. Every row counts as used, so the ratio is 1 by construction. On Axiom all 4,468 rows are task ids; on cleocode, all 13,266. The metric measures the number of task completions and verifications, not memory use. Fixing it is T14759, with the metric in T15111.

**noiseRatio (0).** It is the share of rows with quality_score < 0.3 (quality-feedback.ts:481, :548). Writers assign defaults of 0.5 or more (agent doc-attachment rows average 0.56; session summaries are fixed at 0.7), and nothing lowers a score for being a template or a duplicate. On Axiom, 0 rows score below 0.3: 7,046 sit at 0.3–0.6 and 4,188 above 0.6. The score measures writer defaults, not content, so noise is invisible to it. T15105 (admission) and T15106 (dedupe) remove the cause; T15111 replaces the ratio with per-writer junk counts.

**Sentient and extraction.** The Axiom verifier reported memory extraction disabled since 2026-11-04 with no credential, and sentient stopped. This copy confirms 0 consolidation and 0 plasticity rows ever on Axiom, so no dream, consolidation or plasticity step has ever cleaned this store.

## Redesign proposals (each filed under T15100)

| Task | Change | Expected effect (measured on this store) |
|---|---|---|
| T15105 | **Admission gate** at the store write path: refuse empty or template rows (0/0 session summaries, grade learnings, count-only consolidation titles); machine writers never set verified | Removes 30 of 56 observation writes this month and 60 of 217 learnings; stops new wrong advice |
| T15106 | **Write-time dedupe:** normalized content hash on every row; exact or near duplicates merge into the existing row | Fixes 3,006 hashless observations; folds 829 same-title rows and the 57 duplicate decision texts |
| T15107 | **Reversible prune pass** (dry run, receipt, restore): invalidated dispatch traces, their page nodes, dangling edges, flagged prune candidates | patterns 14,769 → 89, page nodes 33,074 → about 14,600, edges 180,444 → about 15,500, observations −5,112 flagged; store size reported in the PR |
| T15108 | **Stop tests writing to the live brain** (AGT fixtures, task_touches_symbol "test" edges) | No new fixture rows; guard refuses fixture-shaped writes |
| T15112 | **Focus and resume inject task-relevant memory** (title and acceptance terms, parent epic, current-first) | focus on a new task returns hits instead of 0/0/0; resume gains a 3-row block; measured by T15103 |
| T15109 | **Tier-0 spawn prompts carry ≤ 3 relevant memory hits** under a fixed budget | Every dispatched worker sees relevant lessons and decisions instead of a pointer |
| T15110 | **Revive or retire consolidation and plasticity** (nothing since 2026-08-06; maintain trigger never recorded) | Either a running, measured job or about 80k fewer rows of dead tables |
| T15111 | **Quality metrics command:** per-writer written, refused, duplicate, invalidated, retrieved and used rates | Makes this audit a one-command check; relates T14759 |
| T14759 (existing, outside the epic) | Record real memory ids in brain_usage_log | Turns the used-rate signal from 0 to real; prerequisite of T15111's used rate |

### Injection rule proposed for all readers

Inject only current, non-auto, admitted rows, ranked:

1. owner decisions
2. lessons
3. manual observations matching the work

Give recency a weight, and fix the budget per surface:
- briefing: 4 lessons + 5 decisions
- focus and resume: 3
- spawn: 3

Everything else stays reachable through `cleo memory find` and `fetch`.

## Not checked

- The global (home) brain store was not audited; the cleocode and Axiom project stores were.
- Embedding tables were empty on this store, so vector recall was not assessed.
- The root cause of the 2026-08-06 stop is left to T15110.
- Grading is one reviewer's judgment on 30-row samples; the counts above are exact.
