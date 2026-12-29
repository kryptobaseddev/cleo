---
name: ct-cleo
description: CLEO task management protocol - session, task, and workflow guidance. Use when managing tasks, sessions, or multi-agent workflows with the CLEO CLI protocol, and when asked to ask, tell, message, notify or reply to another agent in a CLEO project (project AgentMBX first, not Orca mail).
metadata:
  version: 2.77.0
  tier: core
  install: harness
  covers:
    - packages/cleo/src/cli/commands/session.ts
    - packages/cleo/src/cli/commands/focus.ts
    - packages/cleo/src/cli/commands/sticky.ts
  lastReviewed: 2026-12-29
  stability: stable
---

# CLEO Protocol Guide

<!-- thin-pointer: full protocol is in CLEO-INJECTION.md (T9148) -->
The rules of every turn are in `~/.cleo/templates/CLEO-INJECTION.md`, already loaded in your session. If it is not, read it first. This guide holds only what that text leaves out: where each detail is, the owner-question steps and the commands by need.

## Asking the owner (HITL ask tool)

Decide routine choices yourself (merge order, fixes, scope splits, design, reviewers) with `ct-council`, `ct-consensus-voter`, a non-author review or the goal engine (`cleo goal`). Record why (`cleo memory decision-store` or `cleo update <id> --note`) and proceed.
For an expired lease or a live lease whose holder session is ended or provably dead, leads and orchestrators run the audited `cleo claim <id> --take-over` and record why without asking the owner. Only `--force-claim` on a live lease held by a live session requires an owner decision.
Ask the owner ONLY for: money or spend; irreversible harm or data loss on ANY data, the owner's own included (force or destructive operations, deletions without a backup, public posts as the owner); secrets or credentials; and owner-reserved items: branch-protection or deploy bypasses, kind:human goal criteria that name the owner, and anything the owner explicitly reserved.

1. Before opening any dialog, park it with `cleo ask <taskId> --request '<question JSON>'` and wait for its decision ID.
2. Show the same question with the ask tool (`AskUserQuestion` in Claude Code, or the provider equivalent in CAAMP's `PROVIDER_ASK_TOOLS`): 2-4 concrete options, recommended first, each stating what happens and its trade-offs. Never ask inside a response or bury a question in prose.
3. Relay only the owner's choice: `cleo ask answer <decisionId> --option <label> --via ask-tool`. With no tool or answer, leave it parked and continue with `cleo next`.
4. After a crash, follow `pendingQuestions.read` or check `ownerInput`, run `cleo ask show <decisionId>` and reuse the ID.

- **Subagents never ask the human.** Return a closed-list question to your orchestrator (`blocked` plus `{question, options[{label, description}], recommended}` in the manifest); the orchestrator asks via its ask tool.
- Answer first in every reply: the result, answer or decision, then only needed evidence and what is unverified.
- **Messaging another agent:** subagents and teammates of one harness session share a mailbox identity, so they use the built-in message tool or return the result. For every other agent, project AgentMBX first (`mbx_whoami`, `mbx_send`, `mbx_inbox`). No mailbox: read the task result, then assign a newly named agent. Running in Orca is no request for Orca mail; Orca workers still hand their final report to the CLEO bridge (`worker_done --report-path`) and do not mail it again.

## Quick Reference

| Need | Command |
|------|---------|
| Start or check a session | `cleo session status` → `cleo briefing`; `cleo session start` |
| Return as lead | `cleo resume` first, then `cleo session board --lead`. A `notice` means read only; `handoffState=held` means obey `holds.notes`, not the saved action |
| Find work | `cleo next` → `cleo focus <id>`; `cleo find "query"` |
| Read a task before editing it | `cleo show <id> --full` |
| Complete a task | PR: `Closes: T### AC1,AC2` in the body, merge on green. No PR: `cleo done T### --plan` → `cleo verify …` → non-author `cleo review verdict local` per AC in strict mode → `cleo complete T###` |
| Run typed gates | `cleo verify T### --run [--req A,B]` |
| Save memory | `cleo memory observe "why" --title "rule"`; project rules add `--type lesson --scope project` |
| Spawn a subagent | `cleo orchestrate spawn <taskId> --tier 2` |
| Dev server, watcher or browser | `cleo run --class server -- <cmd>`: supervised, listed by `cleo session job list`, stopped when the task or session ends |
| Saga | `cleo saga create --title "..." --acceptance "..."`; `cleo saga members <sagaId>`; `cleo orchestrate ready <sagaId>` |
| Documents | `cleo docs add T### file.md --type note --slug handle`; `cleo docs fetch <slug>`; `cleo docs list --task T###` |
| Typed yes/no, choice or score | `cleo decide ask --state <text> --noul <q>` |

## Skill-Specific Extensions

### Protocol sections: `cleo briefing inject --section <name>`

| Section | Load it when you |
|---------|------------------|
| `card-worker` · `card-reviewer` · `card-lead` | start in that role |
| `task-creation` · `task-discovery` · `task-relationships` | file tasks or batches; search and read `data.population`; link tasks |
| `session-commands` · `projection` | bind or end a session; read `_withheld`, budgets and receipts |
| `output-contract` · `error-handling` | read `--field` paths and mutation receipts; get an error that names no fix |
| `pre-complete-gate` · `evidence` | close a task without a PR; pick evidence atoms |
| `memory` · `memory-jit` · `documents` · `human-render` | recall or record knowledge; attach or publish docs |
| `nexus` | check what an edit affects, and whether the index is fresh |
| `orchestration` · `playbooks` · `spawn-tiers` | run an epic, worktrees, playbooks, spawn prompts |
| `data-location` · `knowledge-repair` | use a new or moved computer or project; suspect the store; repair BRAIN findings |

The sections ship in the package's `CLEO-REFERENCE.md`; a project's own are in its root `AGENTS-REFERENCE.md`.

### Reference files

| File | Load it when you |
|------|------------------|
| `references/session-protocol.md` | return as lead; get `E_SESSION_UNBOUND` or a `W_SESSION_*` warning; end a session; register or hold a watcher |
| `references/task-model.md` | choose between `depends`, `blockedBy` and `relates`; parent a task; plan a saga; use WorkGraph or a task context pack |
| `references/orchestrator-constraints.md` | spawn subagents from an orchestrator |
| `references/planning-loop.md` | plan an epic, run its waves, verify its tasks |
| `references/anti-patterns.md` | check a plan against known mistakes |
| `references/memory.md` | recall or record BRAIN memory; store, replace or cite a decision |
| `references/decide.md` | set up `cleo decide` |
| `references/sticky-notes.md` | capture a thought before it is a task: `cleo sticky jot "..."`, then `cleo sticky convert <id> --to-task` |
