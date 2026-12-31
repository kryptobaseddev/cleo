# CLEO Protocol

Version: 2.78.1 | CLI-only dispatch | `cleo <command> [args]`

<!-- CLEO-INJECTION:section=session-start -->
## Universal protocol

1. **Orient.** Confirm project/worktree. Run `cleo briefing`. Leads verify the incumbent via `cleo session board --lead`, read `checkpointAge.text` and its recovery preview there or `leadCheckpoint` on bare resume, and use `cleo session board --lead --crash-checkpoint` for the full checkpoint and expansion commands. Checkpoint age proves neither death nor transfer authority. Read `resume.projectAnchors` continuation and rootNotes (see `projection`). Then `cleo focus <id>`. Honor scope, safety and repo rules. Failed briefing leaves history unknown.
2. **Check authority and coverage.** Distinguish current evidence, historical guidance, conflicting claims and missing knowledge. Fetch cited records and their sourced successors. Recency or similarity alone does not establish authority.
3. **Inspect evidence.** Before editing, inspect impact and its coverage. `UNKNOWN` means assessment is incomplete; `NONE` means no impact detected in the assessed graph. Static analysis cannot prove all runtime callers. Resolve ambiguous symbols by qualified candidate identifiers, verified against source.
4. **Act.** Use the repair matrix: scope, evidence, repair class, proposed operation, prerequisites, verification and recovery. Automatic repairs must be bounded and reversible. The calling agent supplies sourced resolutions for ambiguous findings; owner decisions stay explicit. No background LLM is required for repair.
5. **Verify.** Run relevant checks, record validated evidence, then complete. Report unresolved or failed findings and missing coverage, not success.
6. **Learn.** Log incidents via `cleo memory observe` (source, project, revision, observation, correction, verification). Lessons default to global. Use `--type lesson --scope project` for project rules. Preserve historical handoffs and present corrections separately. Avoid empty completion traces.
7. **Ask the owner.** Decide routine choices yourself with a decision tool (`ct-council`, `ct-consensus-voter`, non-author review, goal engine), record why and proceed. For an expired lease or a live lease whose holder session is ended or provably dead, leads and orchestrators run the audited `cleo claim <id> --take-over` and record why without asking the owner. Only `--force-claim` on a live lease held by a live session requires an owner decision. Ask ONLY for: money or spend; irreversible harm or data loss on ANY data, the owner's own included (force or destructive operations, deletions without a backup, public posts as the owner); secrets or credentials; owner-reserved items: branch-protection or deploy bypasses, kind:human goal criteria naming the owner, anything the owner explicitly reserved. If the native ask tool is actually available in this interactive session, use it (`AskUserQuestion` or the provider equivalent) with concrete selectable options, recommended first, with trade-offs. Never ask in prose or bury a question in a response. Subagents never ask the human; they return the question and options to their orchestrator, which selects the available owner channel. First park it with `cleo ask <taskId> --request '<question JSON>'`. Await its ID before display. No reply or no native tool? Continue independent ready work with `cleo next`. Only relay the exact native choice with `cleo ask answer <decisionId> --option <label> --via ask-tool`. A verified detached lead instead uses `cleo ask request` and `cleo ask relay`, sends the exact request once to the encrypted owner mailbox, and requires an exact signed owner receipt via `--via mbx-owner`. If proof or signer is unavailable, keep the task parked; do not retry blindly or infer a choice.
8. **Reply lean.** Answer first: line one is the result, answer or decision; then only needed evidence and what was skipped or unverified. No preamble, recap or routine status chatter: report only when done or step 7 applies.

See `cleo <command> --help`. `cleo show <id>` names hidden fields in `_withheld`; `--full` shows them. No `_withheld` means a complete record.
<!-- /CLEO-INJECTION:section=session-start -->

## On-demand reference

Before acting: `cleo briefing inject --section <name>`.

| Section | Load it when you |
|---------|------------------|
| `task-creation` | file tasks, batches, sagas, subtasks; hit acceptance, priority or depth errors |
| `task-discovery` | search, dedupe, reconcile overlap, read `data.population` |
| `task-relationships` | add `depends` / `blockedBy` / `relates` |
| `memory` · `memory-jit` | search/fetch BRAIN, look up decisions |
| `nexus` | query the symbol graph (`impact`, `context`, freshness) |
| `data-location` | suspect store corruption or read `.cleo/*.db` |
| `orchestration` · `playbooks` · `spawn-tiers` | run an epic, spawn workers, worktrees, playbooks, HITL tokens |
| `documents` · `human-render` | attach/publish canonical docs; renderers |
| `evidence` | typed gates, `pr:` atoms, tool cache/timeouts, owner override |
| `projection` · `knowledge-repair` | session reads, budgets, mutation receipts; `cleo doctor knowledge` repair jobs |

<!-- CLEO-INJECTION:section=work-loop -->
## Work Loop

1. `cleo current` or `cleo next` → pick task
2. `cleo focus {id}` → orient: identity + blockers + ready wave + docs + brain context
3. PR work: first `cleo worktree create {id}`. Check authority, coverage and source evidence; do the work
4. Close it. PR work: open a PR with body `Closes: T#### AC1,AC2` (`Refs:` if partial), get a non-author per-AC verdict (`cleo review verdict`), merge on green `CI`; the merge sweep closes the task. No-PR work: record evidence from `cleo done {id} --plan`. In strict mode a non-author first checks `cleo review packet local --task {id}` and records `met` per AC via `cleo review verdict local`.
5. `cleo next` → continue or stop

Discovery: `cleo find "query"` to search open tasks (page 20; `--all`: every status), `cleo list --parent <id>` for direct children; never browse with bare `cleo list`. Create: `cleo add --type task --parent <epicId> --title "..." --acceptance "..."`. Before editing a symbol: `cleo nexus impact <symbol>`; an empty footprint alone never establishes `NONE`.
<!-- /CLEO-INJECTION:section=work-loop -->

<!-- CLEO-INJECTION:section=triggers -->
## Triggers (when to call what)

| Signal | Action |
|--------|--------|
| After `cleo complete <id>` on a non-trivial task | `cleo memory observe "..." --title "..."` with what you learned |
| Task acceptance criterion contains "test" | Propose a `kind:"test"` gate via `cleo req add` |
| Stopping or budget ≈ 80% | No handoff: commit, `cleo save "<state>"`; `cleo resume` derives it |
| Related tasks ready in parallel | `cleo orchestrate ready <epicId>` lists the wave |
| Before merging a PR | `cleo done --from-merge <pr> --dry-run` checks its `Closes:`/`Refs:` lines |
| Before no-PR completion | `cleo done <id> --plan` → evidence → local verdicts (strict) → `cleo complete <id>` |
| Writing a canonical doc (spec/adr/research/handoff/note/llm-readme) | Update the existing doc first (`cleo docs update <slug>`); else `cleo docs add --type <kind> --slug <kebab-handle>` — NEVER write raw to `.cleo/adrs/`, `.cleo/research/`, `.cleo/agent-outputs/`, or `docs/` |
| Reading a canonical doc | `cleo docs fetch <slug>` — never grep the filesystem |
| New device, restore or migration; known repo "Not inside a CLEO project"; unreachable registry path; nexus `ENOENT` | `cleo doctor global-delivery` (hub + skills resolve; `--repair`), `cleo doctor projects` (dry run; `--apply`/`--rollback <id>`), `cleo doctor project-identity`, `cleo doctor --all-projects`, `cleo nexus projects clean --orphans --dry-run` (`--dry-run` mandatory: it deletes moved projects), `cleo doctor credentials`; report. Never delete rows of projects that may have moved |
<!-- /CLEO-INJECTION:section=triggers -->

<!-- CLEO-INJECTION:section=session-commands -->
## Session Commands

| Goal | Command |
|------|---------|
| Check session | `cleo session status` (`--session <id>` reads active/ended without rebinding; `--full`: debrief) |
| Resume | `cleo resume` reads the lead handoff; `--board` shows all and may release claims. `cleo briefing` → `_withheldFetch.projectHandoff` |
| Start session | `cleo session start` (`--scope`/`--name` default) |
| End (optional) | `cleo session ready`, then `cleo session end` |

Sessions bind to a linked worktree (no env needed), harness, pane, tab, CI job, ssh login, or single-agent harness process (Kimi, aider, …) across `bash -c` calls; in a human tab it runs `cleo session start`. Orchestrators, IDE hosts, `opencode serve` and daemons identify nobody: multi-agent hosts/scripts set `CLEO_SESSION_ID` per agent (`CLEO_AGENT_ID` in long-lived hosts only). `E_SESSION_UNBOUND` → `cleo session start`, `cleo session resume <id>`, `CLEO_SESSION_ID=<id>` or `--session <id>`; one-shot `ssh` exports `CLEO_SESSION_ID`. Claude Code adopts a tab's session; Agent-tool subagents inherit `CLAUDE_CODE_SESSION_ID` (own worktree resolves its session, else set `CLEO_AGENT_ID=<name>`; 2+ named agents live without an own session → `E_SESSION_AMBIGUOUS`).
<!-- /CLEO-INJECTION:section=session-commands -->

<!-- CLEO-INJECTION:section=output-contract -->
## CLI Output Contract (ADR-086)

`cleo` stdout = ONE LAFS envelope per call. Logs → stderr. With `--field` or `--output id` a failure prints nothing there; safe form: `id=$(cleo add 'X' --acceptance "..." --field /data/created/0) || exit 1`. NEVER pipe through `tail`/`jq`/`python` — use flags.

| Need | Flag | Example |
|------|------|---------|
| Scalar extract | `--field <jsonpointer>` | `st=$(cleo show T123 --field /data/task/status)` |
| ID-only pipeline | `--output id` | `cleo list --parent EPIC --output id --limit 0` — **`--limit 0` means EVERY match on BOTH `list` and `find`** (find: open tasks unless `--all`); without it list returns 10, find 20 |
| Returned/affected count | `--output count` | `cleo list --parent EPIC --status pending --output count` |
| TSV / silent / 1-line | `--output table` · `--output silent` · `--summary` | `cleo update T123 --status done --output silent` |
| Suppress stderr / full record | `--quiet` · `--full` | `cleo show T123 --full` |

**Mutations are FLAT; reads nest:** `cleo show` uses `/data/task/status`, NEVER `/data/status`. A wrong pointer fails with `E_FIELD_NOT_FOUND` and lists the valid ones. `cleo verify` returns its full object at `--field /data/verification`.

Mutations (`add`, `add-batch`, `update`, `complete`, `delete`, `cancel`, `restore`) return `{count, created[], updated[], deleted[], ids[]}`: use `/data/created/0`, `/data/updated/0`, `/data/deleted/0`, `/data/count` (`ids[]` is deprecated). Deletion is a soft archive: `cleo delete <id> --cascade` includes descendants; `--force` alone orphans children and permits dependents; without either, parents with children are rejected.
<!-- /CLEO-INJECTION:section=output-contract -->

<!-- CLEO-INJECTION:section=error-handling -->
## Error Handling

Check exit code and JSON `success` each call.

| Exit | Code | Fix |
|:----:|------|-----|
| 4 | `E_NOT_FOUND` | `cleo find` to verify ID |
| 3 | `E_DB_CORRUPT` | `cleo doctor repair-store` |
| 6 | `E_VALIDATION` | Check field lengths |
| 6 | `E_GATE_RUN_FAILED` | A typed gate failed: apply each `error.details.failures[].fix`, rerun `cleo verify <id> --run` |
| 10 | `E_PARENT_NOT_FOUND` | `cleo exists <id>` |
| 80 | `E_LIFECYCLE_GATE_FAILED` | Unproven evidence gates (strict): `cleo done <id> --plan`, record what it names, retry. Names a planning-stage parent epic: tell the lead; never change `lifecycle.stageGate` |
| — | `E_EVIDENCE_*` · `E_FLAG_REMOVED` | Fix per code: `cleo briefing inject --section evidence` |
| — | `E_IDEMPOTENCY_UNSUPPORTED` | That verb ignores `--idempotency-key` (list below); query before retrying |
| 143 / 137 | *(killed — no code)* | **Outcome unknown; see below** |

### A killed write is not a failed write

Missing output proves nothing; teardown may hang after commit. **Never retry a killed mutation blindly.** Read `cleo show <id> --full`: a HIT proves presence even while the writer hangs; a MISS proves nothing until it exits. Discover with `cleo find "<title>" --include-archive --all` or `cleo list --parent <id> --limit 0`. `add`/`add-batch`/`update`/`docs add`/`memory observe`/`relates add` reject `--idempotency-key`; it cannot make their retries safe.
<!-- /CLEO-INJECTION:section=error-handling -->

<!-- CLEO-INJECTION:section=pre-complete-gate -->
## Pre-Complete Gate Ritual (ADR-051 — evidence required)

PR work: the merge sweep records `pr:`, `ci:` and reviewer-bound `satisfies:` when it closes a PR's `Closes:` tasks, so no agent step follows the merge. No-PR work, typed gates no CI job runs, and PRs merged before the sweep: `cleo done <id> --plan`, then record each gate it names with `cleo verify T### --gate <gate> --evidence "<atoms>;satisfies:T####AC1"` (bare `cleo verify --all` rejects with `E_EVIDENCE_MISSING`), then `cleo complete T###`, which re-validates every hard atom (tampering → `E_EVIDENCE_STALE`). Record `testsPassed` and `qaPassed` separately with actual verification results and explicit criterion links. Documentation-only PRs cannot implement a code-fix task; changed criteria require fresh evidence, and a child waiver does not waive parent criteria. Atoms per gate, typed gates (`cleo verify --run`), `pr:` rules and the audited owner override: `cleo briefing inject --section evidence`.

Anti-patterns: completing without running tests · self-attesting without programmatic proof · running tests by hand, then again via `tool:test` · modifying files between `cleo verify` and `cleo complete`.
<!-- /CLEO-INJECTION:section=pre-complete-gate -->

<!-- CLEO-INJECTION:section=rules -->
## Rules

- No time estimates; size `small`, `medium` or `large`
- Heavy work (tests, typechecks, builds): one at a time via `cleo run --wait --class <test|build|full-build> -- <cmd>` (exit 75: wait, retry). Never wrap `cleo run`/`cleo verify` in another queue or raise heap/workers (`NODE_OPTIONS`, `--maxWorkers`). Prove with single files, `tool:test-affected` or `ci:<pr>`, never a whole suite
- **Lean change (`ct-lean`).** Smallest complete change: reuse before writing, nothing unrequested, fix roots once, finish every caller and test it breaks. Never cut validation, data safety, security, evidence or the package boundary. Load it before coding
- Subagents and teammates of one harness: built-in tool or return the result. Other agents: project AgentMBX (`mbx_*`) first; no mailbox: read the task result, then assign a newly named agent. Running in Orca is no request for Orca mail. Orca workers' final report: CLEO bridge only
- Skip full details of other tasks
- Never read `.cleo/*.db`: the store is `.cleo/cleo.db`, `tasks.db` and `tasks-*.db` are decoys. Ask `cleo doctor superseded-store`
- Files worth keeping: `cleo docs add` (synced); private or no text: `cleo save --evidence <id>`
<!-- /CLEO-INJECTION:section=rules -->

<!-- CLEO-INJECTION:section=escalation -->
## Escalation

- Load skills: **ct-cleo** (protocol), **ct-orchestrator** (multi-agent work)
<!-- /CLEO-INJECTION:section=escalation -->
