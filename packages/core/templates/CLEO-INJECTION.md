# CLEO Protocol

Version: 2.38.0 | CLI-only dispatch | `cleo <command> [args]`

<!-- CLEO-INJECTION:section=session-start -->
## Universal protocol

1. **Orient.** Confirm project/worktree; run `cleo briefing` and `cleo focus <id>`. Follow user scope, provider safety and repo instructions. Failed briefing is a diagnostic, not proof of absent history.
2. **Check authority and coverage.** Distinguish current evidence, historical guidance, conflicting claims and missing knowledge. Fetch cited records and their sourced successors. Recency or similarity alone does not establish authority.
3. **Inspect evidence.** Before editing, inspect impact and its coverage. `UNKNOWN` means assessment is incomplete; `NONE` means no impact detected in the assessed graph. Static analysis cannot prove all runtime callers. Resolve ambiguous symbols by qualified candidate identifiers, verified against source.
4. **Act.** Use the repair matrix: scope, evidence, repair class, proposed operation, prerequisites, verification and recovery. Automatic repairs must be bounded and reversible. The calling agent supplies sourced resolutions for ambiguous findings; owner decisions stay explicit. No background LLM is required for repair.
5. **Verify.** Run relevant checks, record validated evidence, then complete. Report unresolved and failed findings and missing coverage instead of claiming success.
6. **Learn.** Log incidents (source, project, revision, observation, correction, verification) via `cleo memory observe`; rules as `--type lesson`. Preserve historical handoffs; present corrections separately. Avoid empty completion traces.
7. **Ask the owner.** Every owner answer, decision, approval or choice goes through the ask tool (`AskUserQuestion` or the provider equivalent) with concrete selectable options, recommended first, each stating what happens and trade-offs. Never ask in prose or bury a question in a response. Subagents never ask the human; they return the question and options to their orchestrator, which asks. No ask tool or answer yet: park it with `cleo ask <taskId> --request '<question JSON>'` and continue with `cleo next`; `cleo ask answer <decisionId> --option <label>` (`--via ask-tool` when relaying) returns it to pending.
8. **Reply lean.** Answer first: line one is the result, answer or decision; then only the evidence the reader needs and what was skipped or unverified. No preamble, recap or routine status chatter: report when done or when a decision is needed. Owner questions go only through the ask tool (step 7), with 2-4 populated options.

Use `cleo <command> --help` and `ct-cleo` for details. Bare `cleo show <id>` withholds description and verification, listed in `_withheld`; use `cleo show <id> --full`. No `_withheld` means the record is complete.
<!-- /CLEO-INJECTION:section=session-start -->

## On-demand reference

Everything else is one command away — print a section with `cleo briefing inject --section <name>` before acting there:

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
| `projection` · `knowledge-repair` | read budgets, mutation receipts; `cleo doctor knowledge` repair jobs |

<!-- CLEO-INJECTION:section=work-loop -->
## Work Loop

1. `cleo current` or `cleo next` → pick task
2. `cleo focus {id}` → orient: identity + blockers + ready wave + docs + brain context
3. Check authority, coverage and source evidence; do the work
4. Close it. PR work: on a branch, open a PR whose body has `Closes: T#### AC1,AC2` (`Refs:` for partial delivery), get a non-author per-AC verdict (`cleo review verdict`), merge on green `CI`; the merge sweep closes the task (ADR-099). No-PR work: `cleo done {id} --plan`, record what it names, then `cleo complete {id}`
5. `cleo next` → continue, or just stop: nothing to end or hand off (`cleo resume` derives the next step)

Discovery: `cleo find "query"` to search open tasks (page 20; `--all`: every status), `cleo list --parent <id>` for direct children only — never bare `cleo list` for browsing. Create: `cleo add --type task --parent <epicId> --title "..." --acceptance "..."` (`--acceptance` required on every task). Before editing a symbol: `cleo nexus impact <symbol>`; an empty footprint alone never establishes `NONE`.
<!-- /CLEO-INJECTION:section=work-loop -->

<!-- CLEO-INJECTION:section=triggers -->
## Triggers (when to call what)

| Signal | Action |
|--------|--------|
| After `cleo complete <id>` on a non-trivial task | Run `cleo memory observe "..." --title "..."` with what you learned |
| Task acceptance criterion contains "test" | Propose an `AcceptanceGate` with `kind:"test"` via `cleo req add` |
| Changing course, stopping, or session budget ≈ 80% | Commit, or `cleo update <id> --note "<what next, why>"`; no handoff doc: `cleo resume` shows each task's latest intent from notes, commits, PR bodies, verdicts, asks, decisions and mbx |
| Waiting on someone or something outside | `cleo update <id> --waiting-on person --waiting-for "<party or condition>" --waiting-until <ISO>` (or owner, pr, lab, ci) |
| Owner fence ("do not X until Y") or mid-flight decision | `cleo ask <id>`, or `cleo memory decision-store --decision "..." --rationale "..." --linked-task <id>` |
| Multiple related tasks ready in parallel | Run `cleo orchestrate ready <epicId>` for the wave set |
| Before merging a PR | `cleo done --from-merge <pr> --dry-run` checks its `Closes:`/`Refs:` lines against the store |
| No-PR work, about to call `cleo complete` | `cleo done <id> --plan`, record what it names, then complete |
| Writing a canonical doc (spec/adr/research/handoff/note/llm-readme) | Update the existing doc first (`cleo docs update <slug>`); else `cleo docs add --type <kind> --slug <kebab-handle>` — NEVER raw fs write to `.cleo/adrs/`, `.cleo/research/`, `.cleo/agent-outputs/`, or `docs/` |
| Reading an ADR/spec/research note/handoff | `cleo docs fetch <slug>` — never grep the filesystem for them |
| New device, restore or migration; known repo "Not inside a CLEO project"; unreachable registry path; nexus `ENOENT` | `cleo doctor global-delivery` (hub + skills resolve; `--repair`), `cleo doctor projects` (dry run; `--apply`/`--rollback <id>`), `cleo doctor project-identity`, `cleo doctor --all-projects`, `cleo nexus projects clean --orphans --dry-run` (`--dry-run` mandatory: it deletes moved projects), `cleo doctor credentials`; report. Never delete rows of projects that may have moved |
<!-- /CLEO-INJECTION:section=triggers -->

<!-- CLEO-INJECTION:section=session-commands -->
## Session Commands

| Goal | Command |
|------|---------|
| Check session | `cleo session status` |
| Resume context | `cleo resume` (whole board) · `cleo briefing` |
| Start session | `cleo session start --scope global --name "<what you are doing>"` (flags have defaults) |
| End session (optional: a crash or skipped end loses nothing) | `cleo session end` |

Sessions are terminal-bound: to a linked git worktree (bound by start/resume/claim/spawn; no env needed there), the agent harness, pane, tab, CI job or ssh login, and a known single-agent harness process (Kimi, aider, …) across its `bash -c` calls; in a human's tab it has its own identity and runs `cleo session start`. Orchestrators, IDE hosts, `opencode serve`, daemons identify nobody: multi-agent hosts and multi-step scripts set `CLEO_SESSION_ID` per agent (`CLEO_AGENT_ID` in long-lived hosts only). `E_SESSION_UNBOUND` → `cleo session start`, `cleo session resume <id>`, `CLEO_SESSION_ID=<id>` or `--session <id>`; one-shot `ssh` calls must export `CLEO_SESSION_ID`. Claude Code adopts a session started in its tab; Agent-tool subagents inherit the parent's `CLAUDE_CODE_SESSION_ID`: each in its own worktree resolves its own session, else sets `CLEO_AGENT_ID=<name>`; with two or more named agents live and no session of its own on the parent key, unnamed mutations get `E_SESSION_AMBIGUOUS`.
<!-- /CLEO-INJECTION:section=session-commands -->

<!-- CLEO-INJECTION:section=output-contract -->
## CLI Output Contract (ADR-086)

`cleo` stdout = ONE LAFS envelope per call (single JSON object + `\n`). All logs/progress → stderr. NEVER pipe through `tail`/`jq`/`python` — use flags.

| Need | Flag | Example |
|------|------|---------|
| Scalar extract | `--field <jsonpointer>` | mutate: `id=$(cleo add 'X' --acceptance "..." --field /data/created/0)` · read: `st=$(cleo show T123 --field /data/task/status)` |
| ID-only pipeline | `--output id` | `cleo list --parent EPIC --output id --limit 0` — **`--limit 0` means EVERY match on BOTH `list` and `find`** (find: open tasks unless `--all`); without it list returns 10, find 20 |
| Returned/affected count | `--output count` | `cleo list --parent EPIC --status pending --output count` |
| TSV / silent / 1-line | `--output table` · `--output silent` · `--summary` | `cleo update T123 --status done --output silent` |
| Suppress stderr / full record | `--quiet` · `--full` | `cleo show T123 --full` |

**READ/MUTATE nesting differs:** mutations are FLAT; reads nest: `cleo show` uses `/data/task/status`, NEVER `/data/status`. Unresolvable pointers fail with `E_FIELD_NOT_FOUND` and list valid pointers to use instead of guessing. `cleo verify` returns the full `verification` object at `--field /data/verification`.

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
| — | `E_EVIDENCE_MISSING` / `E_EVIDENCE_INSUFFICIENT` | `cleo verify … --evidence <atoms>` with every atom kind the gate needs (e.g. `commit:<sha>` + `files:<list>` for `implemented`) |
| — | `E_EVIDENCE_TESTS_FAILED` / `E_EVIDENCE_TOOL_FAILED` | Fix the source or failing tests, then re-verify |
| — | `E_EVIDENCE_TOOL_VACUOUS` | Tool exited 0 but provably checked nothing (e.g. `tsc` without `-b` on a references-only tsconfig); run it in a covering mode |
| — | `E_EVIDENCE_STALE` | Files/commits changed since `verify`; re-verify with fresh evidence |
| — | `E_EVIDENCE_GIT_ROOT` | CLEO root is not a git checkout; declare `"evidence": { "gitRoot": "<subdir>" }` in `.cleo/project-context.json` or set `CLEO_EVIDENCE_GIT_ROOT=<repo>` |
| — | `E_FLAG_REMOVED` | `cleo complete --force` removed per ADR-051. Use `--evidence` |
| — | `E_IDEMPOTENCY_UNSUPPORTED` | That verb ignores `--idempotency-key` (list below); query before retrying |
| 143 / 137 | *(killed — no code)* | **Outcome unknown; see below** |

### A killed write is not a failed write

Missing output is equally inconclusive; teardown may hang after commit. **Never retry a killed mutation blindly.** Read `cleo show <id> --full`: a HIT proves presence even while the writer hangs; a MISS proves nothing until it exits. For discovery use `cleo find "<title>" --include-archive --all` or `cleo list --parent <id> --limit 0`. `add`/`add-batch`/`update`/`docs add`/`memory observe`/`relates add` reject `--idempotency-key`; it cannot make their retries safe.
<!-- /CLEO-INJECTION:section=error-handling -->

<!-- CLEO-INJECTION:section=pre-complete-gate -->
## Pre-Complete Gate Ritual (ADR-051 — evidence required)

PR work: the merge sweep records `pr:`, `ci:` and reviewer-bound `satisfies:` when it closes a PR's `Closes:` tasks, so no agent step follows the merge (ADR-099). No-PR work, typed gates no CI job runs, and PRs merged before the sweep: `cleo done <id> --plan`, then record each gate it names with `cleo verify T### --gate <gate> --evidence "<atoms>;satisfies:T####AC1"` (bare `cleo verify --all` rejects with `E_EVIDENCE_MISSING`), then `cleo complete T###`, which re-validates every hard atom (tampering → `E_EVIDENCE_STALE`). Record `testsPassed` and `qaPassed` separately with actual verification results and explicit criterion links. Documentation-only PRs cannot implement a code-fix task; changed criteria require fresh evidence, and a child waiver does not waive parent criteria. Atoms per gate, typed gates (`cleo verify --run`), `pr:` rules and the audited owner override: `cleo briefing inject --section evidence`.

Anti-patterns: completing without running tests · self-attesting without programmatic proof · running tests by hand, then again via `tool:test` · modifying files between `cleo verify` and `cleo complete`.
<!-- /CLEO-INJECTION:section=pre-complete-gate -->

<!-- CLEO-INJECTION:section=rules -->
## Rules

- No time estimates — use `small`, `medium`, `large` sizing
- Heavy work (tests, typechecks, builds): one at a time via `cleo run --wait --class <test|build|full-build> -- <cmd>` (exit 75: wait, retry). Never wrap `cleo run`/`cleo verify` in another queue or raise heap/workers (`NODE_OPTIONS`, `--maxWorkers`). Prove with single files, `tool:test-affected` or `ci:<pr>`, never a whole suite
- **Lean change (`ct-lean`).** Smallest complete change: reuse before writing, nothing unrequested, fix roots once, finish every caller and test it breaks. Never cut validation, data safety, security, evidence or the package boundary. Load `ct-lean` before coding
- Skip full task details for tasks you won't work on
- Never read `.cleo/*.db` directly — the store is `.cleo/cleo.db` (prefixed tables); `tasks.db` and `tasks-*.db` snapshots are decoys. Ask the CLI (`cleo doctor superseded-store`)
<!-- /CLEO-INJECTION:section=rules -->

<!-- CLEO-INJECTION:section=escalation -->
## Escalation

- Load **ct-cleo** skill for protocol details
- Load **ct-orchestrator** skill for multi-agent workflows
<!-- /CLEO-INJECTION:section=escalation -->
