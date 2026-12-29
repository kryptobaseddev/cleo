# Session Protocol (Detailed)

Sessions track work context across agent interactions.

## Returning as lead

Returning leads run `cleo resume` first: next action, every STOP and HOLD, blockers, PR and tasks in a few KB. Run each `omitted[].read`. A `notice` means read only: another live session leads, or the seat is free and the notice gives the one command that takes it. No such command: do not take the seat. `handoffState=held`: obey `holds.notes`, never the saved action. Check `standingHolds` first; only the lead's checkpoint on that task or `cleo session directive retire` ends a hold. No transfer. After a crash, `cleo session board --lead` adds `checkpointAge`, and `--crash-checkpoint` reads every saved item with its expansion commands. It grants no authority.

`cleo session status` → `cleo briefing`. `cleo session status --session <id>` inspects even an ended session without rebinding. Add `--full` for the complete debrief. `cleo session start --briefing` embeds the briefing in the new session record. Returning leads use `cleo session board --lead` for incumbent evidence and current anchored notes. Add `--no-mbx` offline. Unknown or skipped evidence never grants authority. Use `cleo session board --no-prs --no-mbx --no-git-page --limit 10` for passive inspection. Bare `cleo resume` is read-only and leads with the typed handoff when one exists. `cleo resume --board` prints the full board, runs project recovery and may release claims. Get the bare view with `cleo session board --resume` (MCP `cleo_session_board` with `resume=true`).

Read omitted holds on `partial`. Paging never clears `unconfirmed` or `superseded`. Save decisions and actions before `cleo session end --session <id>`. Check PR heads with `cleo session board --lead --prs` and local Orca dispatches separately with `cleo session board --workers` (MCP `cleo_session_board` with `workers=true`). Check coverage, binding and liveness. Ready does not prove completion. Reuse only on `unchanged=true`. Repeat the same project and flags with `--cursor <recheckCursor>` to reject changes. With `--prs`, prefer `--cursor <refreshCursor>` if offered. Replace the whole board on change and discard it on error. Use `cleo briefing --prs` to check saved actions. Verify authority separately.

## Which session a call belongs to (T12500)

`cleo session start` binds the calling agent process (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, …), pane (`TMUX_PANE`, …), tab (`TERM_SESSION_ID`, …), CI job (`GITHUB_RUN_ID`+`GITHUB_RUN_ATTEMPT`+`GITHUB_JOB`, `CI_JOB_ID`) or ssh login tty (`SSH_TTY`+`SSH_CONNECTION`).
With no provider key it also walks the process tree (T12864): a known single-agent harness (Kimi, aider, amp, cursor-agent, … — past its per-call `bash -c` shells) or an interactive / script shell becomes the identity, so `session start` then `cleo start` in separate `bash -c` calls share one session; a harness below a human's tab / pane, an ssh login or a CI job gets its own, more specific key, so it must run `cleo session start` itself.
Any other host (a node / python orchestrator, an IDE extension host, a daemon, anything under pid 1) identifies nobody, even after it ran `cleo session start`: multi-agent hosts and multi-step scripts must set `CLEO_SESSION_ID` (or `CLEO_AGENT_ID`, only in a long-lived host process: under a short-lived one such as `make` the key changes per call) per agent. A caller with no conversation id cannot resume a session another live conversation holds. An idle conversation retains its own binding when its provider id still matches.
On `E_SESSION_UNBOUND`, find your session with `cleo session find --status active --query <handle>` or `cleo_session_find`. Results include title matches. Check `parentSessionId` and `cleo session status --session <id>`. Leads check `cleo session board --lead` first. Use `cleo session start`, `cleo session resume <id>`, `CLEO_SESSION_ID=<id>` or `--session <id>`. After a crash the id alone does not hand a named session to a new conversation or to an agent program without a conversation id: run `cleo session resume <id>` once (a conversation that AgentMBX shows as the live holder of the lead seat, or of the mailbox named like the session's agent, needs none with its `CLEO_AGENT_ID` set). Export `CLEO_SESSION_ID` for separate one-shot `ssh host 'cleo …'` calls.
Check `bindingSource` in `cleo session status` after a restart. A conflicting agent or conversation leaves the caller unbound and blocks writes. Start your own session with `cleo session start --agent <handle>`. When `CLEO_AGENT_ID` differs from the handle, the session still resolves for that caller; if that name already has a live session, the start is refused and prints the command to use. In another live session's conversation, a start leaves the conversation there: run its `exportCommand` before every later `cleo` command. `W_SESSION_DISPUTED`, `W_SESSION_ACTING` and a refused write name both sessions; to act as the other one, run `cleo session resume <id>`. After a crash, a new conversation's first write is refused with that resume command, or `W_SESSION_ACTING` names the crashed session once you started your own; the resume moves it only when its harness is proven dead, or after `/clear` in the same Claude Code process. A session started by name only gets `W_SESSION_ACTING` on every write until the caller sets `CLEO_SESSION_ID` or `CLEO_AGENT_ID`. With no session of your own there, run `cleo session start --agent <name>` and put `export CLEO_AGENT_ID=<name>` before every later command.

- A session a human started in a tab is adopted by Claude Code in that tab
  (also after a Claude restart). An adopter works in it but cannot end it without
  `--session <id>`, and starting its own session never takes over the tab. A
  session Claude started can be ended from the tab.
- Two Claude instances that each start a session stay isolated; a sibling tmux
  pane never sees another pane's session.
- Agent-tool subagents inherit the parent's `CLAUDE_CODE_SESSION_ID`; each sets
  `CLEO_AGENT_ID` for its own session and claims (else `E_SESSION_AMBIGUOUS`).

## Ending a session

Use `cleo session end --next-action "Check the queue" --next-action "Report the result"` to save ordered steps. Check `nextActionTruncation` for cuts over 500 characters. Read `continuation.nextActions` and `continuation.blockers` in `cleo session handoff` for the latest end or `cleo session show <id> --include debrief --full` for a specific writer. The `nextAction` hint may show only one step. Use up to 50 distinct items per list. Other fields over 500 characters fail before end. Keep `--stale` separate. For task notes, repeat `--note` on `cleo update` or pass a JSON `notes` array to append a batch in order. A linked checkpoint takes one action. On `E_EXPORT_FAILED`, the end already succeeded. Read the recorded session instead of repeating the end. The end saves the handoff and debrief, releases the harness's mailbox and your claims, commits, and reads the result back. Only `ended: true` means it ended: on an error, follow `fix` for the `failedStep` it names (usually rerun the same command; the saved note is kept). The mailbox comes from the session's own record (lead record, bound harness, agent name) and counts as released only on a verified AgentMBX receipt; one that cannot be placed, fails with a fix. One gone without a receipt is `unresolved`: rerun the end later, which looks the receipt up itself; never claim or release it by hand. On `mailbox.state: open` the session ended but this conversation still holds the mailbox, which AgentMBX could not verify from here: release it with `mbx_identity` after your last mail. On `mailbox.state: unchecked` nothing was released: read `reason`. Restart the jobs in `rearm` in the next session.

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

Before stopping a watcher, run `cleo session job hold <id> --reason "<condition>"`. Check ownership, liveness and the hold with `cleo session job list --id <id>`: a held job shows its reason and `releaseCommand`, never its command or restart hint. Once the condition is met, `cleo session job release <id> --hold-id <restartHold.id>` restores restart suggestions. Neither command controls a process.

### Standing directives

A lasting instruction belongs in a directive, not only in a task note. `cleo resume`,
`cleo session board --lead` and the lead hooks show current directives whole, every STOP
and HOLD first, whatever is noted later.

```bash
cleo session directive add "Ship stable releases, not only canaries"   # --task T123 picks the root
cleo session directive list                                           # with ids and states
cleo session directive replace <id> "<new text>" --reason "<why>"     # the old one stays listed as superseded
cleo session directive retire <id> --reason "<why>"                   # stays listed as retired
cleo session directive retire <taskId>#<note> --reason "<why>"        # the STOP or HOLD of one task note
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
it. Only a checkpoint the verified lead saves on the same task, or the command above, retires one.
That checkpoint keeps a hold only when an action, blocker or queue line repeats the whole
instruction as a STOP or HOLD. Mentioning it retires it. Any other checkpoint retires nothing. The save reply lists
`retiredHolds` first, each with `keep` (add it to the save) and `undo`.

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

Subagent output files follow this structure:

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
