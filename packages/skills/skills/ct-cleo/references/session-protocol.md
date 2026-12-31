# Session Protocol (Detailed)

Sessions track work context across agent interactions.

## Multi-Session Requirements

**Multi-session is scoped per agent handle (`--agent <handle>`).** `--scope` and `--name` are optional (T14864): `--scope` defaults to `global`, `--name` to the `--agent` handle (or `CLEO_AGENT_ID`), and `--note "<text>"` records a note on the session. Explicit values win.

```bash
ct session start --agent worker-1 --note "picking up T001"
ct session start --scope epic:T001 --auto-focus --name "Name"   # explicit scope and name still work
```

## CLI Session Protocol

### START (ALWAYS first)

```bash
ct session list                # Check existing sessions
ct session status              # Current session
ct session resume <id>         # Resume existing
# OR (only if no suitable session):
ct session start --scope epic:T001 --auto-focus --name "Work"
```

### WORK

```bash
ct current                     # Show active task
ct next                        # Task suggestion
ct add "Task" --depends T005   # Add related
ct complete T005               # Complete task
ct start T006                  # Start next task
```

### Background jobs

Register external work against a task or PR to show it in `cleo resume`.
Use the real local PID when available. Keep secrets out of commands.

```bash
cleo session job add --kind watcher --owner lead --target '#42' --command './watch 42' --purpose 'Watch PR checks' --restart './watch 42' --pid 4242
cleo session job add --kind remote --host lab --remote-id run-7 --owner lead --target T321 --command './submit' --purpose 'Run checks' --restart './submit'
cleo session job list --gone       # includes jobs on hold
cleo session job remove job_1a2b3c4d   # stopped for good, or restarted and re-registered
```

Use `--kind worker` with an Orca dispatch ID in `--remote-id`, or
`--kind background` for a loop. The owner defaults to the registering
session. The machine-local registry lives in `.cleo/background-jobs.json`.

Check `harnessJobs.items` for the target, owner, status and re-arm command.
A local exit, reused PID or reboot marks the job gone. A missing start
identity, remote job or different host gives unknown status. Check those
jobs with their owner. Resume never executes the command. It withholds
commands for held jobs. The typed handoff view lists gone, unknown,
then live jobs in the room its notes and tasks leave. `rearmBytes` marks a cut
command. For it, or for omitted jobs, run `cleo session job list`. A held
job there shows its hold and `releaseCommand` instead of its command, and
`cleo session job remove` leaves the command out too. So does the lead crash
checkpoint, which checks the hold when it is read; `hold unknown, check the job`
means the registry no longer has that job or cannot be read.

### Standing directives

A lasting instruction belongs in a directive, not only in a task note. `cleo resume`,
`cleo session board --lead` and the lead hooks show current directives whole, every STOP
and HOLD first, whatever is noted later.

```bash
cleo session directive add "Ship stable releases, not only canaries"   # --task T123 picks the root
cleo session directive list                                           # with ids and states
cleo session directive replace <id> "<new text>" --reason "<why>"     # the old one stays listed as superseded
cleo session directive retire <id> --reason "<why>"                   # stays listed as retired
cleo session directive retire <taskId>#<note> --reason "<why>"        # one STOP or HOLD of a task note or checkpoint
```

An `add` is never refused for size. A read short of room drops each row's source, then its id
(`list` has both), then the other directives, before any STOP or HOLD. It counts what is left out
(`directives.omitted`, or `omitted[]` in `cleo resume`): run its `read` before acting. While a
STOP or HOLD is out of sight, `handoffState` (or `status` in `cleo resume`) is not `current` or
`checked` but `partial`, and there is no cursor. A `STOP` or `HOLD`
line in a session-end note or blocker is kept as a directive automatically (`source: session-end`). Retire it once it is resolved.

A STOP or HOLD in a note on a root, on any open task below a root, or on the task or PR task the
next action names, also stands until it is retired. Later notes and a checkpoint on another task
never hide it. `holdsTotal` counts them, the same in every view. `outsideHolds` counts all others
in one line: on closed tasks, on tasks moved out of the roots, and on those below the source only.
They do not change `status` or `handoffState`. `cleo session directive list` shows them under
`outside`, each with the task's status and the command that retires it. `standingHolds` lists those the saved action does not name: check that none covers
it. Only the command above retires one. No checkpoint does: a hold it does not name stands beside
it, so a reworded hold stands twice until you retire the old one. A checkpoint can carry several,
so there the id ends with the number of the text (`T123#4.2`). The save reply lists what still
stands beside it under `keptHolds`. For a hold that names the owner or a decision, the reason must
name the owner or the decision that ends it. `--retire-handoff` needs `--reason` and is refused, with
the text, while the handoff carries a hold. `cleo resume` shows the holds that name the owner or a
decision first.

To find holds that predate the directive ledger, the lead board walks a partial index of
ended sessions, newest first. Each batch starts after the previous end time and session ID.
It checks handoffs and debriefs, skips harmless matches and already recorded instructions,
and stops after 51 unresolved matches or the end of the index. It can show up to 50.
Follow `sessionHoldsIncomplete` before acting. `unscannedSessions` counts older sessions
with handoff data beyond the page boundary. Some may contain no hold.

Memory use for the walk stays bounded to a batch plus the results. Source reads can grow
linearly with the number of candidates. The T15726 review measured 43 ms for 5,000 false
positives on its local fixture. A missing or incompatible index prevents cursor reuse.

### STOP (nothing required)

```bash
ct complete <id>               # Complete current, when it is done
```

Stopping needs no session end and no handoff (D11268, T14997): a crash or a
forgotten `session end` loses nothing. `cleo resume --board` shows each
in-flight task's latest intent drawn from what you already write (with a typed
lead handoff, bare `cleo resume` shows only the tasks the roots name). Keep it current with
normal work:

```bash
cleo update T123 --note "rebasing on main, then rerun CI on #456"   # what next, why
cleo update T123 --waiting-on person --waiting-for "kimi-dev replies" --waiting-until 2026-12-17T09:00:00Z
cleo memory decision-store --decision "do not merge #456 until #455 lands" --rationale "shared migration" --linked-task T123
```

Commits, PR bodies, review verdicts, `cleo ask` questions and mbx threads that
cite the task count too. `cleo session end` stays available and optional; its
`--note` and structured continuation flags (T14959: `--changed`,
`--next-action`, `--blocker`, `--branch`, `--worktree`, `--pr-head`,
`--ref`) are shown by `cleo resume --board` (`continuity[].continuation`) and
`cleo briefing` when given.

Sessions are terminal-bound: from a terminal that did not start/resume the
session, `session end` fails with `E_SESSION_UNBOUND` rather than ending the
newest session. Bind (`cleo session resume <id>`, `CLEO_SESSION_ID=<id>`) or pass
`--session <id>`. Scripts and CI must export `CLEO_SESSION_ID`.

A spawned worker that exits is retired for you: its session is marked
`orphaned` and its worktree task locks are released. An Orca worker keeps its
session while its dispatch holds resources or the session holds any claim on
an open task, expired included: a follow-up dispatch reopened on it reuses that
session, renews the claim (`cleo claim <task> --renew`) and retries. It is
retired on the next observation of its released dispatch once its report is
ingested and the claim is released or the task closed. Nothing runs when the
merge sweep releases the claim, so `session gc --workers` is the cleanup path
for those sessions and for workers that died earlier. Preview, then sweep:

```bash
cleo session gc --workers --max-age 3 --dry-run   # list only; writes nothing
cleo session gc --workers --max-age 3             # orphan them, free their worktree locks
```

`--workers` selects only spawned worker sessions idle past `--max-age` with
no live claim lease, no live worker pid or agent lease, and every Orca
dispatch released. It never selects a lead (named by a lead record, spawned
for an epic or saga, or the spawner of other sessions) or a human session,
and takes no backup snapshot. Every `session gc` skips the caller's own
session and any session active in the last hour.

When `cleo doctor` warns `store_size`, move old session debrief/handoff
payloads out of `cleo.db` into a JSONL file; nothing is deleted and handoff
entries are untouched:

```bash
cleo session archive --dry-run          # list only; writes nothing
cleo session archive [--vacuum]         # ended sessions >30d old, keeps the newest 50
cleo session archive-restore <file>     # undo: put the payloads back
```

To end many stale sessions of any kind without deleting them (`session gc`
also removes old ended sessions), bulk-end by idle age:

```bash
cleo session end --stale 7d --dry-run   # list only (the default); writes nothing
cleo session end --stale 7d --apply     # mark them ended; one backup for the batch
```

It selects every active session idle past the age and lists each session it
keeps with its reason: your own (`caller`), one holding a live claim lease
(`live-claim`), one a live worker pid or agent lease runs (`live-agent`), one
with an unreleased Orca dispatch (`orca-custody`, as `session gc --workers`),
one bound to a harness or shell process (`harness:` / `proc:` binding) whose
pid is alive with its recorded start time (`live-harness`), and one with a
terminal binding that records no process to check: a provider session id such
as `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`, or a pane or tab key with no
harness binding scoped to it (`liveness-unknown`). A session is ended only
when every binding names a dead process or it has none; absence of proof never
ends one. Sessions active within the age or the last hour are never selected. If a write fails partway, the error
names the sessions already ended, and the batch backup is still taken. Records
stay; `cleo session resume <id>` reopens one.

## Research & Manifest Operations

### Output Requirements

Subagent output, recorded with `cleo docs add`, has this structure:

```markdown
# <Title>

**Task**: T####
**Epic**: T####
**Date**: YYYY-MM-DD
**Status**: complete | partial | blocked

---

## Summary
<2-3 sentence executive summary>

## Content
<main deliverable>
```

### Manifest Entry (pipeline_manifest)

Append ONE line (no pretty-printing):

```json
{"id":"T####-slug","file":"path","title":"...","date":"YYYY-MM-DD","status":"complete","agent_type":"research","topics":[],"key_findings":[],"actionable":true,"needs_followup":[],"linked_tasks":["T####"]}
```

### Status Classification

| Status | Condition | Action |
|--------|-----------|--------|
| `complete` | All objectives achieved | Complete normally |
| `partial` | Some objectives achieved | Populate `needs_followup` |
| `blocked` | Cannot proceed | Document blocker |

## Token System

Orchestrators resolve ALL tokens before spawning subagents. Subagents CANNOT resolve `@` references or `{{TOKEN}}` patterns.

### Standard Tokens

| Token | Description |
|-------|-------------|
| `{{TASK_ID}}` | Current task identifier |
| `{{EPIC_ID}}` | Parent epic identifier |
| `{{DATE}}` | Current date (ISO) |
| `{{TOPIC_SLUG}}` | URL-safe topic name |
| `{{OUTPUT_DIR}}` | Legacy output directory — record output with `cleo docs add` instead |
| `{{TASK_TITLE}}` | Task title |
| `{{TASK_DESCRIPTION}}` | Task description |

### Command Tokens

| Token | Default |
|-------|---------|
| `{{TASK_SHOW_CMD}}` | `cleo show` |
| `{{TASK_START_CMD}}` | `cleo start` |
| `{{TASK_COMPLETE_CMD}}` | `cleo complete` |
| `{{TASK_LINK_CMD}}` | `cleo research link` |

## Skill Ecosystem

Skills are **context injections, NOT agents**. The orchestrator selects and injects skill content into `cleo-subagent`.

### Discovery

```bash
cleo skills list
cleo skills info ct-orchestrator
```

### Key Skills

| Skill | Category | Use Case |
|-------|----------|----------|
| `ct-orchestrator` | orchestration | Multi-agent coordination |
| `ct-epic-architect` | planning | Epic decomposition |
| `ct-task-executor` | execution | General task execution |
| `ct-research-agent` | research | Information gathering |
| `ct-spec-writer` | specification | Document creation |
| `ct-validator` | validation | Quality checks |
| `ct-documentor` | documentation | Documentation generation |
| `ct-test-writer-bats` | testing | BATS test creation |

### Dispatch Priority

1. **Label-based**: Task labels match skill tags
2. **Catalog-based**: CAAMP dispatch matrix
3. **Type-based**: Task type maps to protocol
4. **Keyword-based**: Title/description matches triggers
5. **Fallback**: `ct-task-executor`

## Release Workflow

A release is one command (ADR-099). Merge all code through PRs first; `cut`
picks the newest commit on `origin/main` whose `CI` is green, builds the notes
from the changesets since the last tag, and creates the tag that starts
`release.yml`. Provenance is reconciled automatically by the merge sweep.

```bash
cleo release cut v2026.MM.N --dry-run         # sha, CI run, notes, packages, task report
cleo release cut v2026.MM.N                   # tag and publish
```

## Project Context

When available, project-specific configuration is loaded from `.cleo/project-context.json` (generated by `cleo init --detect`). Contains detected project type, testing framework, and LLM hints.
