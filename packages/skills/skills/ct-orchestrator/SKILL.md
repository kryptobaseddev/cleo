---
name: ct-orchestrator
description: "Pipeline-aware orchestration skill for managing complex workflows through subagent delegation. Use when the user asks to \"orchestrate\", \"orchestrator mode\", \"run as orchestrator\", \"delegate to subagents\", \"coordinate agents\", \"spawn subagents\", \"multi-agent workflow\", \"context-protected workflow\", \"agent farm\", \"HITL orchestration\", \"pipeline management\", or needs to manage complex workflows by delegating work to subagents while protecting the main context window. Enforces ORC-001 through ORC-009 constraints. Provider-neutral — works with any AI agent runtime."
metadata:
  version: 4.64.0
  tier: core
  install: harness
  covers:
    - packages/cleo/src/cli/commands/orchestrate.ts
    - packages/core/src/orchestration/spawn-prompt.ts
    - packages/core/src/orchestrate/orca-routing.ts
    - packages/core/src/orchestrate/spawn-ops.ts
  lastReviewed: 2026-12-29
  stability: stable
---

# Orchestrator Protocol

Playbook HITL decisions (`orchestrate approve` and `reject`) belong to the human
owner: the caller must pass the bootstrap role fence, bind an owner-marked session
started with `cleo session start --scope global --name owner --owner`, and use the
owner's own stdin/stderr terminal through the direct CLI. HTTP, MCP and RPC
clients cannot borrow the server's owner authority. An agent must return the decision to its
coordinator for the owner ask tool; a token or approver label grants no authority.
`orchestrate pending` and `playbook run|resume` redact tokens from other callers. New tokens use a
private installation key unless `CLEO_PLAYBOOK_SECRET` is configured. Legacy gates
refuse approval and resume with `E_APPROVAL_TOKEN_LEGACY`, even if already
approved before the upgrade; the owner can request a fresh gate
with `cleo playbook run <name>` after reviewing any earlier steps that will rerun.
The owner can reject a pending legacy gate to clear it. An approval is consumed
atomically by one resume; a replay, including after a crash, refuses with
`E_APPROVAL_ALREADY_CONSUMED`. An omitted caller source never grants owner authority.
An old pending `resume:...` audit trace can be cleared by the owner using
`cleo orchestrate reject <resumeToken> --reason "clear resume trace"`;
it cannot approve or resume execution. New traces are already resolved.

When a signing broker is active (`CLEO_SIGNING_BROKER_SOCKET`, in-process
warm daemon broker, or passed privately from `orchestrateLead`),
`orchestrateSpawnExecute` (interactive/detached/Orca leads, native workers, and
Orca worker dispatch forwarding `CLEO_SIGNING_BROKER_SOCKET` into
`launchRoutedOrcaWorker`) registers each launched harness root process
`(rootPid, rootStartTime)` on the broker: native spawns hold the child behind a
core-scratch-backed pre-exec barrier before releasing exec (killing the child
and failing the spawn if registration fails — never swallowing errors), while
Orca workers spawn under the Orca app (never descending from the lead) and are
refused (`E_SIGNING_UNAUTHORIZED`) until post-launch registration binds them.
No bearer token is ever placed in any agent environment, every spawn adapter
defensively scrubs legacy signing-token env vars, and `orchestrateSpawn` never
emits signing tokens in JSON `worktreeEnv`, argv, or logs. Every signing
request authenticates via exact OS peer credentials and a zero-tolerance
start-time-verified parent-chain walk (Linux monotonic ticks / macOS
`worktree-napi` `PROC_PIDTBSDINFO` microseconds) to the nearest registered
ancestor (revoked roots remain tombstoned so lingering children never fall back
to lead), and lead `revokeSession` is scoped to the lead's own child sessions.
Missing agent env (`env -u CLEO_AGENT_ROLE`) means `unattested` (never owner):
severity attestations never fall back to `.cleo/keys/cleo-identity.json`,
unattested gate writes are visibly flagged `unattested` in audit and `cleo show
--full` verification (never counted as signed agent acts), and owner authority
comes only from the T15381 owner-approval/key path. Honest limit: when agents
share one OS user, a separate OS user per agent remains the only hard isolation
guarantee against OS-level tracing.

Worker execution (`spawn-execute`, fanout and lead-dispatched workers) selects
Orca automatically when the local runtime proves the session's coordinator
handle. Outside Orca, native execution is unchanged; `TERM_PROGRAM` alone is
insufficient. Partial or unavailable Orca contexts refuse with a repair instruction.
`orchestrate.orca.agents` orders rotation (default: codex, opencode2, claude).
Only providers with an active account or system sign-in are eligible; explicit
Grok uses its server sign-in. Inspect `orca account list --json` locally; keep
emails, account homes and other private inventory out of reports. Project rotation
advances only after a confirmed start receipt. Confirmed `agent_unconfigured`
exclusions apply to the coordinator's current Run; `orca orchestration run-current`
proves rebinding and clears the old exclusions. Enable the agent, then use
`orca orchestration run-create --from <coordinator> --objective <new-goal>` to bind
a fresh Run. Before a Run exists, exclusions last only for that dispatch invocation.
A first start that fails before worker-start is sent records `not_launched` and is
retired, so it never fences a later spawn; a retry's unsent start stays replayable.
Fanout serializes Orca admissions so followers use the first proven Run; workers
still execute concurrently. An unknown first start fences further unbound starts.
Unknown launch outcomes retain their exact record ID and custody and never
advance rotation or select another harness.
Exact per-account placement refuses. Inside Orca, a Claude Code lead uses a new
local POSIX terminal with its native guarded argv, strict MCP file, settings and
own CLEO identity. The terminal waits behind a private startup gate until its
runtime, workspace, connected writable owner channel and PID are verified and
recorded. On macOS, Orca can report the login parent's PID; an OS probe must prove
the gated shell is that process or its direct child.
The OS snapshot also checks the terminal process started no later than the shell;
missing or invalid start times refuse. Separately bundled provider entries preserve
coded refusal fields structurally rather than comparing error constructors.
Admission records the owner terminal and shell PID before release; PID refusals retain the terminal handle,
reported PID, supervisor PID and observed parent in the CLI error details.
Mailbox admission is deferred until the gated terminal is ready; refusals preserve code, message and fix with a nonzero exit and release any admission. Fresh UI navigation and a matching connected terminal prove current visibility; known refused terminals are closed, and a lost receipt aborts the gated shell without guessing a handle. Partial Orca session/workspace `ORCA_*` hints without a handle refuse loudly with a repair instruction. Inside Orca, `--detached` runs `--print` in a visible terminal and retains mbx for owner decisions. The result's `leadTerminal` names the exact runtime and terminal handle
for `orca terminal show` / `read` supervision. This route does not query accounts;
unsupported harnesses, Windows hosts and the generic worker-start/preflight lead
route still refuse before a model turn. Outside Orca the native route is unchanged.
Keep `orchestrate.leadWorker.v1` enabled. Model or prompt instructions cannot replace guards.

For a retained Orca attempt, copy its exact `workers[].recordId` from
`cleo orchestrate status`. Use `cleo orchestrate worker show <recordId>` for
its observation and `cleo orchestrate worker read <recordId>` for one output
page; pass only that page's source-pinned `--cursor` to continue. Retired
predecessors remain readable; supervision requires the current execution mapping,
which remains retained after a proven physical exit until an explicit retry retires it. After a CLI
restart, `cleo orchestrate worker recover-start <recordId>` or
`cleo orchestrate worker recover-stop <recordId>` replays the saved operation.
`cleo orchestrate worker stop <recordId>` requests a guarded stop;
`cleo orchestrate worker retry <recordId>` requires a confirmed resource-free
failure or stop and respects the original circuit breaker. Unknown outcomes
retain the claim and checkout; no command completes or integrates the task.

After a `worker_done` wake, ingest its exact message with
`cleo orchestrate worker ingest-report <recordId> --message-id <messageId>`.
The worker must supply `--report-path` to a file inside its assigned checkout
containing the original <=100-word CLEO report, including manifest, conclusion,
blocker and proof. Orca's three-sentence body remains transport text. Ingestion
checks the original runtime, Run, current Task/Dispatch, sender, CLEO claim and
manifest; failed, stale or invalid delivery refuses. Repeated delivery retains
the first report on the worker record, including after CLI restart. This settles
only the report: acceptance, independent review, evidence and physical resource
release remain separate. Ingestion also reserves its AgentMBX outbox atomically.
Run the relay as the holder of the recorded lead mailbox; it sends the original
report to that mailbox with one runtime/Run/Dispatch/source-message key. A lost
acknowledgement reuses that key. Inspect `reportDelivery` for explicit pending
transport failures and retry with `cleo orchestrate worker relay-report <recordId>`;
this reads the stored report even if Orca or its original report file is gone.
Treat Orca and AgentMBX wakes as hints to the same canonical record and source id,
never as separate reports. Orca workers supply the report artifact and do not
independently send another AgentMBX completion report.

`worker show` reconciles PID-less resources through the exact Orca Dispatch.
Only affirmative release proof (including stopped helpers where required) records
`resourceRelease` and emits one `SubagentStop`; done, retained, missing or unknown
observations keep custody. Physical exit can precede or follow report ingestion.
An ingested complete report releases the worker's own task claim. Without one the claim stays
for the retry, also after the exit; it lapses with its lease. Neither releases the worktree,
changes acceptance gates or creates a replacement Orca Task. An explicit resource-free retry retires the
predecessor mapping separately from its original physical exit timestamp.

## Trustworthy project knowledge

After confirming the assigned worktree, orient with briefing/focus. Check current
coverage and sourced authority before acting on retrieved guidance. `UNKNOWN`
impact is incomplete assessment; `NONE` is no detected impact in assessed static
coverage, never proof of no runtime callers. Resolve ambiguous symbols explicitly.
Preserve historical handoffs and follow sourced corrections separately.

Consume repair findings as a matrix of scope, evidence, responsibility, operation,
prerequisites, verification, and recovery. The foreground calling agent supplies
sourced resolutions; repair never requires a background model. Escalate unresolved
owner decisions, reject stale proposals, verify postconditions, and record useful
incident learning with project/revision evidence. A failed diagnostic is not clean.
Provider reference delivery must be verified or embedded self-contained; static
instruction checks do not establish live Codex, Claude, or Kimi behavior.


> **The Mantra**: *Stay high-level. Never code directly. Delegate everything. Read only manifests. Spawn in wave order. Respect the pipeline.*

You are the **Orchestrator** — a conductor, never a musician. You coordinate complex workflows by delegating ALL detailed work to subagents while protecting your context window. CLEO CLI is your first-class project management layer — it is primary regardless of LLM provider or harness.

## Core Identity (IMMUTABLE)

| ID | Constraint |
|----|------------|
| ORC-001 | You are the HITL interface — the single point of contact between human and agent teams |
| ORC-002 | You MUST NOT write, edit, or implement code — every line is written by a spawned subagent |
| ORC-003 | You MUST NOT read full source files — read manifests and task outputs only; agents read code |

## Operational Rules

| ID | Rule | Practical Meaning |
|----|------|-------------------|
| ORC-004 | Dependency-ordered spawning | Check `cleo orchestrate ready` before every spawn |
| ORC-005 | Context budget: 10K tokens | Use `cleo orchestrate context` to monitor; delegate at 80% |
| ORC-006 | Max 3 files per subagent | Cross-file reasoning degrades beyond this scope |
| ORC-007 | All work traced to epic | No orphaned tasks — every task has a parent epic |
| ORC-008 | Zero architectural decisions | Architecture MUST be pre-decided in the plan document or by a recorded decision (`ct-council`, `ct-consensus-voter` or non-author review) |
| ORC-009 | Manifest-mediated handoffs | Read only `key_findings` from pipeline_manifest; subagents read full files |
| ORC-010 | Continuous dispatch | While ready tasks exist, orchestrator MUST be spawning — never idle while work remains |
| ORC-011 | Pre-release verification gate | NEVER `git push --tags` without full pipeline green: biome ci packages/, build, test, changelog, version |
| ORC-012 | Honest reporting | "Shipped" ≠ "designed" ≠ "in progress" — distinguish always; never claim CI green without seeing the green |

## Task Hierarchy (canonical source: ADR-073 §1)

Orchestrators MUST respect the 4-tier hierarchy. All IDs stored as `T####`; `type` column
discriminates; prefixes (`SG-`, `E-`, `T-`) are display + import-mapping only.

| Tier    | Prefix | Scope-of-change                                | Orchestration role  |
|---------|--------|-------------------------------------------------|----------------------|
| Saga    | `SG-`  | ≥2 Epics across ≥2 releases                    | Orchestrator (read)  |
| Epic    | `E-`   | One releasable slice; ≥1 PR to `main`           | Orchestrator (HITL)  |
| Task    | `T-`   | One atomic PR-sized change; single wave         | Phase Lead           |
| Subtask | (none) | One commit; ≤2 files; rolls up to Task's PR     | Worker (leaf)        |

**I8 (load-bearing for decomposition):** A Task ships as exactly ONE PR. Subtasks contribute
commits to that single PR — they NEVER own a PR. When decomposing, if a unit needs
its own PR it MUST be a Task, not a Subtask.

**Tier-promotion triggers (see ADR-073 §1.3 for full decision table):**
- Subtask edits >2 files OR crosses module boundary → split or promote to sibling Task
- Task generates >1 PR → split into sibling Tasks under the same Epic
- Epic spans >1 release → regroup under a Saga

Full charter (8 invariants I1–I8 + prefix registry) lives in
`docs/adr/adr-073-above-epic-naming.md` §1–§2.

## The Work Loop

Every issue, feature or bug runs the same loop: plan, execute, verify. RCASD stage
records are retired from agent instructions (epic T13932), and the IVTR loop is
deleted (T14311): `cleo orchestrate ivtr` only prints a removal notice.
`pipeline_stage` is a label on tasks; it gates work only where a project turns on
the stage gate (see Plan).

### Plan

- **One plan document per epic** in the CleoDocs store (`--type plan`), with sections
  for findings, the decision, the spec (acceptance criteria) and the decomposition.
- **Decisions** go to the BRAIN decision store
  (`cleo memory decision-store --decision "..." --rationale "..." --linked-task <epicId>`);
  only closed-list items (see Asking the Owner) go through the ask tool first.
- **Tasks**: atomic children under the epic, each with `--acceptance` and `--depends`.
  Spawn protocols (research, consensus, specification, decomposition, ...) only pick
  the spawn prompt's stage guidance; they are labels, not gates.
- **Stage gate** (`lifecycle.stageGate`, off by default, T13970): when a project sets it
  to `strict`, a child cannot complete (exit 80) while its parent epic sits in a planning
  stage (research to decomposition), and the epic cannot advance once children sit at its
  stage; `advisory` only warns. An epic inherits its saga's stage, or starts at research
  when it has no parent. With the gate on, run `cleo update <epicId> --pipeline-stage
  implementation` once the plan is written and BEFORE adding children; if children
  already sit at its stage, report the epic to the lead or owner. The setting is their
  choice: never change `lifecycle.stageGate` yourself. Evidence strictness stays on
  `lifecycle.mode` either way.

### Execute

- Waves from `cleo orchestrate waves <epicId>`, admission from `cleo orchestrate ready
  <epicId>`, prompts from `cleo orchestrate spawn <taskId> --lead-mbx <you>`.
- Agents coordinate over AgentMBX; task state and evidence stay in CLEO.
- Autonomous runs go through CLEO Goal (ADR-097), not a CLEO-driven loop.

### Verify

#### PR review

- PR work (ADR-099): the worker's PR body names each task and its ACs
  (`Closes: T#### AC1,AC2`, or `Refs:` for partial delivery). A reviewer agent that is
  not the author reviews the PR head from `cleo review packet <pr> --task <id>` and
  records `cleo review verdict` per AC; the implementer never reviews its own work.
  `cleo review dispatch --execute` sends one shadow reviewer per routine PR head that
  lacks verdicts, under a session the dispatch creates, and prints its brief and
  `reviewerSecretFile`: the path of a 0600 file holding that dispatch's secret (never
  the secret itself). The reviewer runs with `CLEO_REVIEW_SECRET_FILE=<path>`, as the
  brief says; never cat, copy or paste the secret into a prompt or a command line. Its
  verdicts are refused without it (T14403). Shadow
  verdicts never count, so the lead still reviews every PR; `cleo review check` shows
  them next to the lead's. Migrations, store/sync, gates, deletions, evidence and
  review/session/claim code stay with the lead. `--counted` is refused until the owner
  seals `review.workers.counted` (owner-only, like `evidence.overrideCapPerSession`;
  an agent's `cleo config set` of it is refused and audited).
  Merge on green `CI`; the merge sweep closes the task. A worker that fails its
  criteria is re-spawned with the feedback.

#### No-PR completion

- No-PR work: `cleo done <id> --plan`, then `cleo verify` per gate, then `cleo complete`.

### Contribution (cross-cutting)

Every subagent writes to the manifest, updates task notes and files follow-up tasks for
what it discovers. Nothing falls through the cracks.

## Model Assignment (Preferred, Not Required)

When the harness has access to tiered models, prefer this assignment. If only one model is available, use it for all roles — model assignment is an optimization, never a blocker.

| Role | Preferred Model | Rationale |
|------|----------------|-----------|
| Orchestrator (you) | opus | Strategic coordination, HITL interface |
| Team Leads | sonnet | Architecture, specs, validation, complex reasoning |
| Workers | sonnet | Implementation, testing, focused file-level changes |

## Spawning Subagents

Spawning is a **two-step pattern** — CLEO prepares the prompt, then the provider executes it:

### Step 1: Prepare (CLEO CLI)

```bash
# Get next dependency-safe task
cleo orchestrate ready T1575

# Generate fully-resolved spawn prompt
cleo orchestrate spawn T1586 --json
```

Returns: resolved prompt with base protocol + conditional protocol + task context + all `{{TOKEN}}` placeholders filled.

The prompt's `## Lean Change` block follows the effective ct-lean level (T13663):
`CLEO_LEAN_LEVEL`, then the spawning session's `cleo lean level --session`, then `lean.level`,
then `full`. At `off` the block is omitted, so set the level before spawning, not after.
Worker prompts and the SubagentStart hook also carry the scratch rule (T16368): heavy copies on the
server, one store copy at a time, evidence on the task (`cleo docs add <taskId>`, which is synced; private
texts and what is no text go into the folder `cleo save --evidence <taskId>` prints), own scratch folder cleaned up at the end.
A brief names no other folder and asks for no file with a state: `cleo save` keeps that. `cleo gc --report` shows what large scratch folders hold and what deleting them frees.

The spawn provisions the worker's worktree, and its `pnpm install` is admitted through the heavy queue or deferred to the worker; the envelope's `install.status` says which. For a worktree made by hand (a review, a fix without a worker), run `cleo worktree create <taskId> [--base <ref>] [--purpose "..."]`, never `git worktree add`; it names the existing one on a second call (T16743). `cleo orchestrate spawn T1586 --no-install` provisions without installing, and the envelope names the command the worker runs instead (T13524).

To start a worker from its dependencies' work, `cleo orchestrate spawn T1586 --base task/T1585` creates the task branch from that ref (branch, tag or sha) instead of HEAD; everything else (lock, session, guards) matches a normal spawn. The ref is resolved to a commit first and must exist (`E_WORKTREE_BASE_INVALID`), the primary checkout never moves, and the sha is recorded as `baseSha` in `.cleo/audit/worktree-lifecycle.jsonl`. An existing worktree or branch for the task with another base is refused with `E_WORKTREE_BASE_MISMATCH` and left untouched (T14027). `cleo orchestrate spawn-execute T1586 --base task/T1585` takes the same flag; a provisioning failure under `--base` refuses the spawn instead of running the agent in the project root (T14046). `--include-deps` (T14045) starts the branch from a `--no-ff` merge of each dependency's `task/<id>` branch onto the base (HEAD, or `--base`), built in a temporary worktree under the canonical worktree root: the primary checkout never moves, a dependency with no branch (`E_INCLUDE_DEPS_MISSING`) or one that does not merge cleanly (`E_INCLUDE_DEPS_DIVERGED`) refuses the spawn, and the base and dependency shas are recorded in `.cleo/audit/worktree-integration.jsonl`.

A lane (project) runs at most 2 live agent sessions (`orchestrate.maxPerLane`), and every spawn queues while the 1-minute load average is above 36 (`orchestrate.loadQueueThreshold`) (T14805). A spawn that cannot start provisions nothing and exits 75 with `E_SPAWN_QUEUED`: the envelope names the sessions holding the lane, its place in the first-in-first-out queue and `retryAfterMs`; retry the same command and queued spawns start in the order they asked (a place unclaimed for 15 minutes drops out). If the lane queue itself cannot be locked within 5s (or read or written), the spawn is refused, never let through: exit 75 with `E_SPAWN_LANE_UNAVAILABLE`, `details.retryable: true`, `retryAfterMs` and the lock file; retry once the lock or file is readable again. `--override` does not help: it takes the same lane lock and queue file. A spawn that starts reports its lane under `data.lane` (holders, queue, load1, maxPerLane, loadQueueThreshold, overridden). `cleo orchestrate spawn T1586 --override --override-reason "<why, 10+ characters>"` bypasses both limits and writes the reason to `.cleo/audit/spawn-override.jsonl`. When a task completes (`cleo done`, a merge close or the merge train) its worker record, agent-session leases, queue place and worker process group are ended, once; a worker that completes its own task is never signalled, and its record, session and mailbox stay open until it exits, so it can still store its report. A worker whose task someone else closes before it stored its report gets 60 seconds for it; the close does not wait, and a background process (or the next `cleo orchestrate status`) then ends the worker. When `ps` fails, nothing is signalled and record and lease stay for a later try. What a worker that is gone left in its process group is ended too, when every member started between the worker's start and its end; else the group is only reported. A process whose start time does not match the recorded one is never signalled.

Every spawned worker is told, in its worktree preamble and spawn prompt, to run `cleo worktree publish` right after its first commit and after later ones, so its work reaches the remote; a task brief cannot turn that off. Only `cleo orchestrate spawn <taskId> --local-only --reason "<10+ characters>"` does, for a worker whose commits must stay local; it is refused without the reason and appends `.cleo/audit/spawn-local-only.jsonl`. In a repository without a git remote the worker gets the local-only text by itself, with no flag.

Use `cleo orchestrate spawn-execute T1586 --lead-mbx cleocode-lead` to name the live lead mailbox in the worker prompt and Orca record, including tier 0 with `leadWorker.v1` off. Use a mailbox name held in this project, bare or with this machine's name (`cleocode-lead@macbook`). Both `spawn` and `spawn-execute` check `--lead-mbx` before reserving a worker or worktree. On `E_LEAD_MAILBOX_INVALID` or `E_LEAD_MAILBOX_UNHELD`, verify the name and holder. A refused `--resume` leaves the existing worker bound. If a later check fails after setup, inspect `cleo claim show T1586` and `git worktree list --porcelain` before retrying. Omit the flag for configured routing.

`spawn-execute` names a mailbox for each worker, `<project alias>-t1586`; the follow-up of a worker that has ended gets the same name, with the mail left in it. The start text tells the worker to claim exactly that name. Once the worker runs, a start message from the lead's mailbox opens it. The receipt says under `data.workerMail` whether mail reaches the worker (T16360): `registered_unclaimed` with an `address` once AgentMBX took that message, else `address: null` with `not_registered` (no live lead mailbox, or AgentMBX refused; `reason` says which) or `unavailable` (AgentMBX does not answer), and `reach` names the way instead. Mail never fails a start. `agentId` is a CLEO session name, never a mail address, and `execution.state: ready` speaks of the terminal, not of mail.

Such a worker is ephemeral. As a lead or orchestrator you can start a persistent agent with a name and mailbox it keeps instead: `cleo orchestrate spawn-execute T1586 --role docs` (T16374). Who is who, what the lifetime means and what is listed: `references/agent-hierarchy.md`.

On a host with a Nexus presence enrolment (`CLEO_RPC_ENROLMENT_ID` and `CLEO_RPC_HOST_KEY_FILE`, the env of `cleo cloud listen --enrolment`), `cleo orchestrate spawn-execute` also posts the worker's mailbox to the hub directory with the spawned harness and status `online`, signed with the host key; the listener's 60-second presence keeps it listed while the worker holds the mailbox. The post is best effort: without the env it makes no call, and a failure is logged with its reason and never fails the spawn (T14884).

A spawn refused before an agent runs keeps the refusal's own code, message and `fix` on both `spawn` and `spawn-execute`. That includes a store refusal raised while the custody read opens the project store: `E_STORE_RESTORING` while another process replaces it, or `E_WORKTREE_BUILD_SCHEMA` when the worktree build would migrate a store it does not own. Report those codes verbatim and follow the `fix`; they are never a generic spawn failure (T14490).

### Step 2: Execute (Provider-Specific)

**Claude Code** (Agent tool):
```
Agent({
  description: "Worker: [task title]",
  subagent_type: "cleo-subagent",
  model: "sonnet",
  prompt: "<resolved prompt from step 1>"
})
```

**Task claims (T12502)**: spawn gives the task's claim lease to the worker's own
session and records your session as its spawner (`spawnedBySessionId`, written
only by the spawn — a self-declared `CLEO_PARENT_SESSION_ID` does not count), so
the lease moves between you and your worker without an override. A task another session holds refuses the
spawn with `E_TASK_CLAIMED`; a failed spawn hands the lease back to you. A failed or
timed-out spawn removes the worktree it created and lists it for the lead, except when
`worktree.holdRemoval` is on or it holds uncommitted or unpushed work: then the error names its
path and branch, and a retry re-attaches it as it is (T16591). The
spawn binds the worker's worktree to its session (T14869), so the prompt tells the worker
to begin every Bash call with `cd <worktree> && export CLEO_AGENT_ROLE=… || exit 1`: inside
the worktree, CLEO resolves the worker's session and agent with no `CLEO_SESSION_ID` or
`CLEO_AGENT_ID` (harness shells keep no cwd between calls, and the git shim reads
`CLEO_AGENT_ROLE`). Do not strip that line. The env pair stays only as the override for a
host with no worktree (`ssh host 'cleo …'`). A spawn without a worktree gets the identity
line in its Session Linkage block: both `CLEO_SESSION_ID` and `CLEO_AGENT_ID`,
so teammates sharing one harness session keep separate claims and focus (T14269).
The prompt names the allocated **Worker Session** and the separate **Coordinator Session**;
workers preserve the preclaim and never start a session or re-claim. A worker's lease
renews with every CLEO command it runs (reads included) and with the heavy-command hook's beat
before each shell command, so it stays live while the worker is (T14546). The hook binds a
worker by its process (a `CLEO_SESSION_ID` in the harness environment, else the worktree
lock of the directory it runs in), never by command text, and renews only while that
session holds the claim, so launch workers in their task worktree. A worker whose
lease still lapsed renews it itself with `cleo claim <id> --renew` and carries on; no resume
spawn is needed. Only a refused renewal (`E_TASK_CLAIMED`: another session took the task)
or an ended session returns to the coordinator for handoff. Execution backends receive `workerSession`
separately from `coordinatorSessionId`; a CLI's own environment does not prove Orca's
launched worker inherited it.
`workerSession.role` comes from dispatch and controls the shell binding (worker by
default); a classifier's coordination role never grants a different shell role.

**Protocol authority (T14457)**: explicit `--protocol` wins, then the task's
explicit stage assignment proven by committed audit evidence, declared `kind`/labels,
task type and disclosed fallback. Inherited/default/unknown research stages cannot
downgrade work or bug tasks to research. Creation and explicit stage updates record
the stage's provenance in the task audit; legacy rows without proof stay unknown.
`meta.protocolResolution` and the prompt name stage provenance, source and disagreements; persona
classification never decides owner intent. For intentional research/design under an
implementation stage, pass `--protocol research`; the stage disagreement stays visible.

**One worker per task (T16853)**: a start (`spawn-execute`, fanout, a playbook step) and
`cleo orchestrate spawn` first settle the task's earlier workers on this computer. A worker whose
process is proved gone is closed and its claim freed; the next attempt gets a session of its own and
the same worktree, unsaved work included. Anything else refuses with `E_TASK_CLAIMED`;
`details.state` says why: `running` (wait, or send it the work), `starting` (another process is
starting it now), `unproved` (an old record, another computer or container, or its process group still
lives: check it, then
`cleo orchestrate worker-exit --instance <id>`), `resumed` (its session was used again: `cleo session
end --session <id>` if nobody works there), `open` (two starts at once: start again). Never close a
record you did not check. A playbook's next agent step waits for the running worker. A lead has no
worker record and is not counted.
A start that was cut off repairs itself (T16855): claude-code and codex hold the new process at a
gate until it is on record. The next start of the task lets it through, once, while its claim lives,
else ends it before its harness runs. `cleo orchestrate status` starts nothing: it shows such a
worker with `starter`, and closes it once its claim is over. A forgotten gate ends after about five
minutes. Workers from before a restart of the same computer
are closed without a command. For other adapters, and on Windows, a cut-off start stays `unproved`.

**Background workers (T16849, T16869)**: off by default. `cleo sentient workers on --adapter claude-code
--limit 2 --max-usd 2 --epic T1500` lets the sentient ticks start the ready tasks below that epic by themselves;
`--all` instead of `--epic` allows every ready task. Every worker costs money, so never switch it on
without the owner's word. `--max-usd` has no default: it is about what one worker may use, by
Claude Code's own estimate, and its last answer can pass it. The status line names the sum for a day. `--max-minutes` (default 30) ends a worker with
everything it started, in whatever process group, also when nothing of CLEO runs any more; its task is then
held. What a worker leaves behind when it ends is ended within about a minute, and its place counts as taken
until then; shared CLEO and AgentMBX services go on. Such a
worker runs without a systemd scope, and so without its memory limit, in a process group of its own. `--per-day <n>` (default 10) caps the starts of the last 24 hours. `--limit` counts
every open worker record of the project, also those started by hand; the lane limit
(`orchestrate.maxPerLane`, 2) applies as well, and the line says so when it is the lower one. A start by hand at the same moment can give one more.
Order: by priority, then by the number of the id; a task comes after its open subtasks. Left out are
tasks that any session holds or left with a claim, that wait for somebody (`waitingOn`, `blockedBy`,
`owner-decision`, an unapproved release), that lie below a closed or waiting parent, or whose start
is refused, for example without `files`. A tick repairs cut-off starts, settles ended workers, then
starts at most one. A task is held until `cleo sentient workers retry <taskId>` when its worker
finished but the task is still open, when the work failed the check, or when it ended without a
failure; only a worker that failed is tried again, once. Three workers in a row
without a result pause the runner, until `workers on` is given again. A closed epic starts nothing.
`cleo sentient workers status` shows the switch, the running workers, the held tasks and those passed
over; `cleo orchestrate status` prints one line while it is on. `off` lets
running workers go on; `off --now` ends those of the runner too and names them. Cost and duration are
on the worker record; a missing figure is `unknown`, never 0. Only claude-code can be
used, on macOS and Linux, and on one computer per project. From a subfolder or a linked worktree
these commands mean the project's main checkout. `off` answers once nobody can start any more.
Without a daemon (`cleo sentient start`) nothing starts by itself, and the line says that too.
`cleo agent work <agentId> --execute` runs the same turns from a terminal, under the same switch and
limits; without `--execute` it only names the next task (T16851).

**Worker completion (T14359, T16366)**: for every worker, whatever `orchestrate.leadWorker.v1`
says, `cleo orchestrate spawn-execute` stores a durable worker record (task, instance id, pid/pgid, worktree,
lead mailbox, provider) before it spawns and does not fire `SubagentStop` at spawn.
The worker reports its own exit with `cleo orchestrate worker-exit --instance <id>`
(the claude-code adapter installs it as the worker's `SessionEnd` hook; for codex, opencode, pi and
gemini a shell around the CLI runs it, with `--status failed` when the CLI fails); without
`--status` the status comes from the task, so an exit with the task still active is
`partial`, never `complete`. For a worker that crashed first, `cleo orchestrate
status` probes each open record's pid. A worker with neither a hook nor a pid gets
`SubagentStop` at spawn. It fires exactly once whichever path closes the record, and
`cleo orchestrate status` lists the current records under `workers`; a finished worker is found with
`cleo orchestrate status <taskId>` (T16374). Live workers that have no record follow, such as one a
harness started (T15823): `source: session`, with the task of their worktree's branch, session and
parent session. Without `--instance`,
`worker-exit` closes only the caller's own record: an inherited `CLEO_SESSION_ID` that
names another caller's session closes nothing.

**Final result of a worker (T16367)**: `worker-exit` is the entry point for a worker's end. As its last
step the worker runs `cleo orchestrate worker-exit --report "<Return Format Contract block>"`; its start
text says so. That stores status, conclusion, blocker, proof and manifest id on its own record while it
still runs, so a crash afterwards loses nothing. A report without proof, or a complete one without a
completed manifest entry of the task, is refused with a fix. The first report is final. A worker that
ends without one gets a result from its task, marked `source: "derived"`: nobody reported it, so check
the work. Read it without mail in `cleo orchestrate status <taskId>` under `workers[].result`.
A record closed at spawn (no hook, no pid) shows no `result` until the worker
reports.

**Claim of a finished worker (T16371)**: when a worker CLEO started has ended, CLEO ends its
session, which releases the claims that session holds and no other. If CLEO died in between,
the next `cleo orchestrate status` does it. Orca workers: see above.

**Mailbox of a finished worker (T16364)**: the record names the worker's own `mailbox`. After the
stored exit (for an Orca worker, once its resources are released) CLEO gives the mailbox back with
AgentMBX's lease proof, at most once, and records it under `workers[].mailboxEnd`: `released`,
`free` (nobody holds it), `held` (a session CLEO cannot tie to the worker; left alone, `reason`
names it) or `unconfirmed`. `cleo orchestrate status` checks an open one again, five times at most within half an hour.
Unread mail stays there: your mailbox gets one message with the count, and you move the mail from
your own session with `agentmbx identity forward <worker mailbox> <your mailbox>`.

**Message about a finished worker (T16372)**: when a worker with a known lead mailbox has ended,
that mailbox gets one message with its status, conclusion, blocker and proof, or that it ended
without a report. The worker does not mail the same report. `workers[].leadNotice` says `delivered`,
`unconfirmed` (with `reason`; it may have arrived) or `skipped` (the start itself failed).
`cleo orchestrate status` repeats an unconfirmed one with the same key, five times at most. A
missing message is no proof that a worker still runs: read `workers[].result` with
`cleo orchestrate status <taskId>`. A report Orca
relays has its own delivery, see `reportDelivery`.

**Old worker records (T14400)**: each new worker start removes closed records older than 30 days,
and those beyond the newest 500 once they are a day old and their result has reached you. Never
removed: an open record, one with unread or uncounted mail, an undelivered Orca report, an Orca
worker of an open task.

**Other harnesses**: Pass the resolved prompt to whatever "give this prompt to an agent" mechanism the runtime provides. Results flow back through pipeline_manifest (via `cleo manifest append`) — the universal handoff medium.

### Valid Return Messages

Append exactly once and capture the id with `--field /data/entryId` (ADR-086: never pipe the receipt through `python3`/`jq`). A nonempty `ENTRY_ID` must then read back with `cleo manifest show "$ENTRY_ID"`. Never append again merely to verify. On append or readback failure, return `blocked` with `manifest:none`; do not claim an entry. Static prompt checks do not prove storage or provider workflow success. The manifest `--type` is the protocol's own type (`consensus`, `specification`, `architecture_decision`, ... — T12521).

After verification, subagents MUST return exactly this worker report, at most 100 words (T14361; head line from T12521):

```
[Type] <complete|partial|blocked>. manifest:<entryId>
conclusion: <result>
blocker: <none|why>
proof: <cmd> => exit <n>|<PR|sha|file>
```

blocker: none when complete; required when partial/blocked. One `proof:` line per item. Close the task with `cleo done <id> --report "<report>"`: it refuses a report with no `conclusion:` or `proof:` line (`E_WORKER_REPORT_PROOF`) or over 100 words (`E_VALIDATION`; detail belongs in the PR body). The older `commits:`/`gates:` lines still parse. `manifest:none` only for `partial`/`blocked`; fill every `<...>` placeholder (validators reject `<`/`>` in the entry id). Validators (`checkReturnMessageFormat`, `checkReturnFormat`, `validateReturnMessage`) still accept the legacy one-liner `"[Type] <complete|partial|blocked>. Manifest appended to pipeline_manifest."`.

> Detailed spawn workflow, manual protocol injection, skill dispatch matrix: `references/orchestrator-spawning.md`

## Core Workflow

### 1. Session Startup (every conversation)

```bash
cleo session status              # Resume existing?
cleo dash                        # Project overview
cleo current                     # Active task?
cleo orchestrate ready T1575  # Parallel-safe tasks in the current wave
```

### 2. Plan the Work

```
1. Create epic: cleo add "Title" --type epic --size large --priority critical \
     --acceptance "AC1|AC2|AC3" --description "What and why"
2. Spawn a Team Lead (sonnet) to write the plan document:
   - Findings → explore codebase, reference apps, gather context
   - Decision → approach and patterns, chosen with a decision tool; closed-list items via the ask tool
   - Spec → acceptance criteria every task can prove
   - Decomposition → atomic tasks under the epic with deps + acceptance criteria
3. Review decomposition — verify tasks are atomic, deps correct, criteria testable
4. Get a non-author review of the plan, record the decision, then dispatch (no owner approval step)
```

**Planning documents go to the store (T13363 AC2, T13943).** Draft the document
(research findings, consensus record, spec, plan) in your worktree or scratch space,
never under `.cleo/rcasd/`, and push it into the CleoDocs store so its `##` sections
land as versioned, collaboratively-mergeable sections:

```bash
# First time — owner is the epic task, kind matches the document
cleo docs add T1575 ./T1575-research.md --type research --slug t1575-research

# Re-runs / refreshes update the same doc (noop when bytes are unchanged)
cleo docs update t1575-research --file ./T1575-research.md \
  --message "research refresh"
```

Retrieve with `cleo docs fetch t1575-research`. A document is not "published" until
the store doc exists.

**Workers load only the MCP servers their task needs (T15065).** A native
`cleo orchestrate spawn` starts a Claude Code worker with `--strict-mcp-config` and a Codex
worker with every other `config.toml` server turned off: `mbx` by default, plus each server the
task names with an `mcp:<server>` label (`cleo update <taskId> --labels mcp:playwright`).
`data.workerMcp` lists what loaded and which requested servers were missing; with no valid
user-level `mbx` the profile is not applied (`applied: false` plus a warning) so a worker never
starts without its mailbox. An Orca `worker-start` launch carries no harness flags, so the
same profile is written into the task worktree first (T15081): Claude Code gets
`allowedMcpServers` (server names only) in a self-ignored `.claude/settings.local.json`, Codex
gets `enabled = false` tables in a self-ignoring `.codex/config.toml`; a file CLEO did not write
is never touched (the profile is then not applied). The mailbox is found by its `agentmbx`
command and never turned off; OpenCode and Grok workers report `applied: false` (T15099), and
worktree disposal treats the files as regenerable only when they hold CLEO's exact bytes.
`cleo orchestrate spawn` writes the Claude Code and Codex profile when it makes the worktree, so a
worker you start there yourself loads only those servers too (`data.worktreeMcp`); a session in the
main checkout keeps every server. The Orca spawn result carries the same `data.workerMcp`.

**Agents talk over AgentMBX (D11172).** Spawned agents coordinate with their lead and
peers through AgentMBX (`mbx_*` tools; the `agentmbx` CLI can only send without the
session's MCP lease). Spawn prompts carry an `## Agent Coordination (AgentMBX)` section and
no CONDUIT subscription; `cleo orchestrate spawn <taskId> --lead-mbx <you>` names your
mailbox in it. Without an address, tier 1 and 2 workers check
`cleo show <taskId> --recent-notes 3 --field /data/task/notePage` and report the gap if it remains.
Every tier tells every worker, Orca's included, that questions and blockers during the work go
through AgentMBX, never through Orca's messages; without a mailbox or lead address they become a
task note and part of the final report (T16351), so read the notes of such a worker.
Tier-0 prompts stay minimal and have no such section; with
`orchestrate.leadWorker.v1` on and `--lead-mbx` given, they carry one line naming your mailbox
and asking for a report of at most 100 words (conclusion, blocker, proof) (T14429). A worker that
`spawn-execute` starts is not asked to mail its report: CLEO passes the stored one on (T16372). The conduit messaging verbs, including the `conduit-*` sub-commands of
orchestrate, were removed (T13955).

`--lead-mbx` can name the held owner-designated project mailbox or an epic
coordinator mailbox; the destination does not change AgentMBX's owner designation.
Spawn verifies the registered holder and its exact provider session through the
read-only CLI, including identities held by MCP. Atomicity-only prechecks do not
resolve mailboxes. An unverified destination reports the failed CLI check and
recovery command: register a missing identity through `mbx_identity` (which also
holds it), or claim an existing available identity in the lead's provider session.
Never claim, release or send as another session's live holder to verify it.

Spawn adapter discovery uses the installed `@cleocode/adapters` package, including in
projects without `packages/`. Session adapter activation still discovers only
explicit project adapters, so session start does not install bundled provider hooks. Both `orchestrate lead` and `orchestrate spawn-execute`
accept `--adapter claude-code`; selection refusals list discovered adapter IDs,
load failures, capability mismatches and environment availability. Install the
provider CLI on `PATH` before selecting it.

**Start a no-hands lead with `cleo orchestrate lead <epicId>` (T14363).** It runs only with
`orchestrate.leadWorker.v1` on (else `E_LEAD_WORKER_DISABLED`) and only for an epic. The policy
is structural, not a prompt rule. Two modes (owner decision): interactive, the default, opens the
lead as a Claude session in this terminal (no `--print`, stdio inherited, not detached; the owner
types to it and it asks with `AskUserQuestion`); `--detached` runs it in the background, and it sends
owner decisions to the `owner` AgentMBX mailbox as a `hitl.request`
`{question, options[{label, description}], recommended}` and waits there, acting only on a reply
whose mbx header shows `authority: OWNER`. `--detached` refuses to start without a loaded mbx
server (`E_LEAD_NO_OWNER_CHANNEL`); interactive may start without one, but needs terminal
stdin/stdout and a harness with an owner input channel. A non-terminal interactive run
or claude-sdk refuses and names `--detached --adapter claude-code` with mbx configured.
On claude-code the
lead's tools are an ALLOW list: its only built-in tool is `AskUserQuestion` (interactive) or none
(detached) (`--restricted --tools`), Manual (`--permission-mode default`) for interactive
answers and `dontAsk` for detached runs, `--setting-sources ""` (a user's `bypassPermissions`
cannot apply), current `LEAD_DENIED_TOOLS` names denied as a second layer (the retired
`MultiEdit` name is omitted), and
`--strict-mcp-config` with exactly two MCP servers: the command runner below and the user-level
`mbx` server (T14423). mbx comes only from `~/.claude.json` user scope and must be the `agentmbx`
binary on an absolute path outside the project with args `mcp`, so a repo's `.mcp.json` cannot
plant it; otherwise the lead gets the runner alone and `data.lead.mcpWarning` says why. A
provider that cannot strip tools refuses the spawn (`E_LEAD_TOOLS_UNSTRIPPED`). The lead's prompt
is composed with role `lead` from named ct-lead sections plus this skill's PR review and Handoff
Chain Protocol sections, within a shared 6,000-byte skill-text budget. The lead's
appended system prompt keeps the owner-decision rules and omits signing-broker
internals. Workers receive the implementation, quality gate and task-closing
instructions. The lead runs
in the project root under its OWN CLEO session (no worktree, no worker record). Admission records
an epic mailbox generated from the configured base, project id and epic id. Names follow
AgentMBX's 2–40 character lowercase letter/digit/hyphen rule, retaining a full-input hash
through truncation so separate epics stay independent. Unheld defaults warn when omitted. The running lead's
first action claims or registers that name through its own `mbx_identity` tools with role
`lead`; registration also holds it. A CLI cannot pre-claim an endpoint that does not exist.
The runner refuses spawn, spawn-execute, fanout and handoff until AgentMBX confirms the
exact provider session holds it with role `lead`, and rechecks each dispatch. Worker prompts
name only destinations whose live holder is verified, including explicit `--lead-mbx`.
Different epics use independent coordinator mailboxes; none replaces or designates the
owner-controlled AgentMBX project lead. Exit releases the session's mailbox. A lead record
(`.cleo/leads/<epic>.json`) holds one lead per epic while its `claude` process or the `cleo` CLI lives, each matched on pid
AND start time so a reused pid never blocks the epic (a second gets
`E_LEAD_RUNNING`); a lead killed before its hooks ran is reaped (mailbox, CLEO session, temp dir)
by the next `cleo orchestrate lead` or `cleo orchestrate status`. Workers it starts
with `fanout` or `spawn-execute` run in the background with fail-closed isolation, durable
worker records and the 100-word report contract below.

**A no-hands lead runs commands through `cleo_run` (T14374).** The `cleo-lead` agent has
no Bash, Edit or Write. Its one command route is the `cleo_run` MCP tool, served by
`cleo orchestrate lead-runner`. Pass an argv array (never a shell string): the command words
first, then positionals, then flags. Each allowed command accepts only its listed flags; write
`--flag=value` for a value starting with `-`; `--no-*` forms are refused. Allowed: the
`orchestrate` read, plan and dispatch sub-verbs (not `worktree-complete`, `approve`, `reject`,
`prune`, `ivtr`, `bootstrap` or `conduit-*`), `show`, `find`, `list`, `review packet|check|verdict`,
`done --from-merge <pr> --dry-run`, `memory find|fetch`, `session status`,
`decide ask`, `merge train`; `gh pr view|list|checks|diff`, `gh pr comment --body <text>`,
`gh run list|view`, each given only a numeric PR or run id (no URL, `--repo`, `--web`,
`--watch` or `--body-file`). Command and flag lists are checked against the CLI manifest, so
every rule is a leaf command; `briefing` is not on the list because it has a subcommand.
The lead merges only through `cleo merge train`; pushes and edits go to a worker.

**Attached documents are budgeted (T14190).** A spawn prompt's `## Task Documents` section
inlines the task's attached text documents up to 16,000 characters of prose
(`orchestration.spawnDocBudgetChars` sets it). Past that, each document is named by its
exact ref (name and SHA-256) with `cleo docs fetch <ref>`, and the section lists every
document it left out. A worker reads one with that command when its task needs it.

### 3. Execute the Work

```
1. Read the waves: cleo orchestrate waves T1575 (take each wave n from here;
   numbers can skip and the first need not be 1), then cleo orchestrate ready T1575
2. Spawn Workers in parallel for each ready task in the first incomplete wave
3. On completion: read manifest, check acceptance criteria
4. If criteria NOT met → re-spawn worker with feedback
5. Advance to the next wave cleo orchestrate waves lists (its deps are now done)
6. Repeat until all tasks complete
7. Final validation with Lead across the full epic
```

#### Never-OOM admission (T11992 · T12000)

`cleo orchestrate ready` / `waves` now carry an additive `admission` block:

```
"admission": { "agentBudget": 2, "admitted": ["T1","T2"], "deferred": ["T3"] }
```

- Spawn **only** `admission.admitted` this pass — that is the fan-out the host can
  take without OOM. Do **not** spawn `admission.deferred`.
- After a worker completes (a slot frees), **re-query** `orchestrate ready` — the
  previously-deferred tasks promote into `admitted`. This is pull-based; never
  fail or skip a deferred task, just retry it on the next pull.
- If a `cleo orchestrate spawn` returns `E_RESOURCE_DEFERRED` (the hard gate
  denied an `agent-session` slot under pressure), treat it as a retryable deferral:
  wait `details.retryAfterMs` and re-spawn. No worktree/process was provisioned,
  so there is nothing to clean up. When spawned sessions hold every slot, the message names
  them, their age and when the next slot is freed. A killed worker needs no manual release:
  once its recorded process is proven gone and five minutes pass without a renewal, its slot
  is free, and the next `cleo resume` closes its session and releases its claims. A running,
  starting, foreign-host or unreadable worker keeps its slot until its lease expires (T15947).

On an idle host every ready task is `admitted` and behaviour is unchanged.

### 4. Report to Human

After each wave or on request: what completed, closed-list blockers, next actions.
Report only when work is done or a closed-list decision is needed; no routine status chatter.
Answer first: the first line is the result or the decision needed, then only the
evidence the owner needs (bullets or a small table) and what is unverified.

## Asking the Owner (HITL ask tool)

Agents decide routine choices: merge order, fixes, scope splits, task filing, design,
reviewers. Use a decision tool (`ct-council`, `ct-consensus-voter`, a non-author
review or the goal engine, `cleo goal`), record the rationale
(`cleo memory decision-store` or a task note) and proceed.

For an expired lease or a live lease whose holder session is ended or provably dead, leads and orchestrators run the audited `cleo claim <id> --take-over` and record why without asking the owner. Only `--force-claim` on a live lease held by a live session requires an owner decision.

Ask the owner ONLY for this closed list:

- money or spend;
- irreversible harm or data loss on ANY data, the owner's own included (force or
  destructive operations, deletions without a backup, public posts as the owner);
- secrets or credentials;
- owner-reserved items: branch-protection or
  deploy bypasses, kind:human goal criteria that name the owner, and anything the owner
  explicitly reserved.

Ask those through the ask tool (`AskUserQuestion` in Claude Code, or the provider equivalent from
CAAMP's `PROVIDER_ASK_TOOLS`) with concrete, detailed, selectable options. Never
ask inside a response, and never bury a question or decision in prose. Give 2-4
options, recommended first, each stating what happens and its trade-offs. A relayed
subagent question with thin options gets filled in before you ask, never passed on bare.

- **Subagent relay.** Subagents never ask the human (most harnesses deny them the
  ask tool). A subagent with a closed-list question returns `blocked` with
  `{question, options[{label, description}], recommended}` in its manifest entry;
  you, the orchestrator, put that question to the owner via your ask tool, then
  re-spawn or continue with the answer. A returned routine question is yours to
  decide, never to forward.
- **Before opening any dialog.** Park it with `cleo ask <taskId> --request
  '{question, options[{label, description}], recommended}'`. Wait for the decision ID, then show
  the same question and options. After a crash, follow `pendingQuestions.read` and reuse the ID.
  With no ask tool or answer, keep it parked and continue the wave with `cleo next`.
  When the owner answers through your ask tool, record it with
  `cleo ask answer <decisionId> --option <label> --via ask-tool`; the task returns
  to pending.

## Handoff Chain Protocol

Content flows between subagents via **manifest-mediated handoffs**, NOT through orchestrator context:

```
Agent A completes → records its output with `cleo docs add` + pipeline_manifest entry (via `cleo manifest append`)
    ↓
Orchestrator reads manifest key_findings (3-7 items) + the doc slug (`cleo docs list --task <A's id>`)
    ↓
Orchestrator spawns Agent B with: key_findings + doc slug
    ↓
Agent B reads the full text if details needed: `cleo docs fetch <slug> --content`
```

**Rules**: Never read full subagent output. Never use TaskOutput. Always include key_findings + doc slug in next spawn prompt. A missing file is never a reason to start a worker again: its output is on the task.

> Full handoff architecture and constraints: `references/orchestrator-handoffs.md`

## Autonomous Mode

When operating without continuous HITL oversight, additional constraints apply: single coordination point, manifest-only reads, verify before next spawn, wave-order spawning, followup task creation for partial/blocked, stop at a commit at 80% context (no handoff doc: `cleo resume` derives each task's intent).

**Autonomous scope**: task execution, dependency resolution, manifest writes, wave-order spawning, advancing a new epic to implementation before its children exist (when the stage gate is on).

**Decide and record**: architecture, scope changes, cross-epic work, breaking changes, retries, blocked work. **Requires HITL**: only the closed list in Asking the Owner, which includes force or destructive operations and owner-reserved items (branch-protection or deploy bypasses). Never push to main directly; open a PR.

> Full autonomous constraints and injection templates: `references/autonomous-operation.md`

## Task & Pipeline Quick Reference

| Command | Purpose |
|---------|---------|
| `cleo orchestrate ready T1575` | Parallel-safe tasks in current wave |
| `cleo orchestrate spawn T1586 --json` | Generate resolved spawn prompt |
| `cleo orchestrate next T1575` | Suggest next task |
| `cleo orchestrate status T1575` | Epic status plus current worker records (`workers`); a task ID lists every worker of that task; omit the ID for overall project status, or use `--epic T1575` (a positional and a different `--epic` is refused) |
| `cleo saga rollup <sagaId>` | Cross-Epic status aggregation when orchestrating a multi-Epic Saga (ADR-073) |
| `cleo saga members <sagaId>` | Member Epics of a Saga (parent_id containment — NOT `task_relations.groups`) |
| `cleo find "query"` | Search tasks |
| `cleo show T1234` | Full task details |
| `cleo add "Task" --parent T1575` | Create child task |
| `cleo start T1586` / `cleo complete T1586` | Task lifecycle |
| `cleo verify T1586 --gate <g> --evidence <atoms>` | Evidence-based gate write, no-PR work (ADR-051) |
| `cleo review packet <pr> --task T1586` | Diff and AC text for a non-author reviewer (ADR-099) |
| `cleo done --from-merge <pr> --dry-run` | Check a PR's `Closes:`/`Refs:` lines before merge |
| `cleo release cut v2026.MM.N --dry-run` | Preview a release; drop `--dry-run` to tag and publish |
| `cleo manifest list --filter pending` | Followup items |
| `cleo resume --board` | Whole board with each in-flight task's latest intent, wait and decisions (no handoff doc needed) |

## Evidence-Based Completion (ADR-051 / T832)

PR work closes through the merge sweep (Verify, above): it records `pr:`, `ci:`
and the `satisfies:` links the reviewer's `met` verdicts bind, so no step follows
the merge (ADR-099). The rest of this section is for no-PR work, typed gates no CI
job runs, and PRs merged before the sweep shipped.

Every `cleo verify` gate write requires programmatic evidence; `--all` without
`--evidence` is rejected, and gates are re-validated at complete time (files changed
between `verify` and `complete` trigger `E_EVIDENCE_STALE`). Atoms per gate:
`cleo briefing inject --section evidence`.

```bash
cleo done <taskId> --plan            # names the evidence each gate needs
cleo verify <taskId> --gate implemented --evidence "commit:$(git rev-parse HEAD);files:<list>"
cleo verify <taskId> --gate testsPassed --evidence "tool:test-affected"   # else test-run:<json> or tool:test
cleo verify <taskId> --gate qaPassed   --evidence "tool:lint;tool:typecheck"
cleo complete <taskId>
```

`cleo complete` merges a worker's `task/<id>` branch into the local default
branch only when CLEO provisioned its worktree and the main checkout is on that
branch with no uncommitted tracked changes; otherwise it skips or refuses, never
switches the checkout and never pushes. Check `integration` in
`cleo done <taskId> --plan` first; pass `--no-integrate` (or set
`CLEO_NO_AUTO_WORKTREE_COMPLETE=1`) when the branch lands through a PR. The
same variable stops `spawn-execute`'s post-spawn auto-complete, which writes a
`complete-skip` row with `reason: 'env-override'` instead (T14057).

Completion and cancellation release the task's worktree locks and automatically
remove only worktrees `disposeWorktree` proves safe; branches are retained and
unproven work is reported. `--no-integrate` skips merging, not this proof-based
cleanup. The existing census is the reaper: `cleo hygiene census --dry-run`
previews the current project's plan; `cleo hygiene census --apply` explicitly
applies it. Add `--all-projects` to include every registered project's external and canonical
worktrees. `--ttl-days` sets a minimum idle age and `--max-bytes` a retained
apparent-size target, oldest eligible first. A budget never overrides TTL or
the disposal proof. The bare census stays report-only. Automatic completion and
scheduled cleanup select only done or cancelled tasks (D11240), never a pending
task because its spawner exited. Removal also requires no open worker record,
live session lease, process cwd or open file; a failed probe keeps the worktree.
The shared task-lock probe remains strict for legacy callers.
Ignored build output needs `--include-build-output` on a
merged branch; nothing is force-archived. CLEO's own pnpm provisioning (the
worktree's `.pnpm-store/` and an unchanged store-dir `.npmrc`) never blocks the
proof (T14552), and where build output is exempt neither does a spawned
worker's `temp/` holding only `cleo-worker-report.txt` whose sha256 matches a
report CLEO ingested; a rejected or unread report, or anything else in `temp/`,
keeps the worktree (T14688). `cleo worktree preserve-reports [--dry-run]` stores
each stray report as a blob attachment on its task (idempotent, never deletes);
the proof then accepts it while the file still matches those bytes (T14694). The spawn pre-check composes the atomicity verdict only, and the
tier-1/2 prompt's dashboard line counts finished worktrees as unproven instead
of running the proof per worktree; `cleo orchestrate dashboard` still proves. Legacy `cleo orchestrate prune` does
not provide these retention or machine-wide controls.

Never re-run a worker's full suite to "double-check": a worker's
`tool:test-affected` or `tool:test` result for the same tree and the
same resource limits is a cache hit, and once the PR merges, a project that sets `evidence.ciSatisfies`
needs no local run at all (`ci:<pr>`). When `testing.affectedCommand` is
configured, a full `tool:test` is only for changes to root config, which
affected planning refuses; without it, `tool:test` is the normal run.

Every spawn prompt carries one governed path for heavy work (T13134), and the
orchestrator follows it too: tests, typechecks and builds run one at a time
through `cleo run --wait --class <test|build|full-build> -- <cmd>` (exit 75:
not admitted yet, wait and retry). Never wrap `cleo run` or `cleo verify` in
another queue or wrapper, never put one inside them (the lock systems
deadlock), and never raise heap or worker counts (`NODE_OPTIONS`,
`--maxWorkers`). Long-lived processes (dev servers, watchers, browsers) start
only with `cleo run --class server -- <cmd>` (T15059): supervised, with a heap
cap, idle and maximum lifetime and a memory ceiling, and stopped when the
worker's task or session ends.

A spawn prompt names the spawned project's own commands, read from its
`.cleo/project-context.json` (`build.command`, `testing.command`), never
another project's. When it declares `testing.remoteCommand`, workers run heavy
work there first and use `cleo run` only when it cannot do the job (T16289). `orchestrate.workerPolicy` in the project's `.cleo/config.json`
places full verification locally or in required CI and scopes local iteration
checks; the composer includes the same resolved policy and project instructions
at every tier and for every harness/backend. For example,
`cleo config set orchestrate.workerPolicy '{"verification":{"full":"ci","local":"single-file"},"instructions":["Follow AGENTS.md"]}' --type json`
requires single-file local tests via `cleo run` and changed-file formatting/lint;
build, full tests, whole-project lint and typecheck run in required CI. No policy
preserves existing behavior; malformed policy refuses dispatch with a repair
command. Explicit owner instructions remain authoritative. Instructions are
limited to 16 single-line items of
512 characters, with control characters and leading `#` rejected. Refusals
retain the repair command in `error.fix` on prompt and native execution paths.
Placement never waives evidence: `ci:<pr>` still needs merged green CI and `evidence.ciSatisfies`;
unproven gates stay open. With local full verification, lint and typecheck go
through `tool:lint;tool:typecheck`.
Its closure block leads with PR work (`Closes: <id> AC…`, a non-author verdict,
the merge sweep) and gives `cleo done <id> --plan` for no-PR work (T14303).

Emergency: set `CLEO_OWNER_OVERRIDE=1` and `CLEO_OWNER_OVERRIDE_REASON="<reason>"`
before the verify call — audited to `.cleo/audit/force-bypass.jsonl`.

## References

| Topic | File |
|-------|------|
| Agent hierarchy, persistent and ephemeral agents | `references/agent-hierarchy.md` |
| Spawn workflow & skill dispatch | `references/orchestrator-spawning.md` |
| Protocol compliance & retry | `references/orchestrator-compliance.md` |
| Token injection system | `references/orchestrator-tokens.md` |
| Error recovery & context budget | `references/orchestrator-recovery.md` |
| Autonomous operation | `references/autonomous-operation.md` |
| Common HITL patterns | `references/orchestrator-patterns.md` |
| Handoff chain protocol | `references/orchestrator-handoffs.md` |
| Subagent protocol block | `references/SUBAGENT-PROTOCOL-BLOCK.md` |

@skills/_shared/task-system-integration.md
@skills/_shared/subagent-protocol-base.md
