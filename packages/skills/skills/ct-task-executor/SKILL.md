---
name: ct-task-executor
description: General implementation task execution for completing assigned CLEO tasks by following instructions and producing concrete deliverables. Handles coding, configuration, documentation work with quality verification against acceptance criteria and progress reporting. Use when executing implementation tasks, completing assigned work, or producing task deliverables. Triggers on implementation tasks, general execution needs, or task completion work.
version: 2.33.0
protocol: implementation
adrRefs:
  - ADR-070
  - ADR-062
dependencies: []
sharedResources:
  - subagent-protocol-base
  - task-system-integration
compatibility:
  - claude-code
  - cursor
  - windsurf
  - gemini-cli
license: MIT
metadata:
  version: 2.33.0
  tier: core
  install: harness
  covers:
    - packages/cleo/src/cli/commands/verify.ts
    - packages/cleo/src/cli/commands/complete.ts
    - packages/cleo/src/cli/commands/start.ts
    - packages/cleo/src/cli/commands/claim.ts
    - packages/core/src/resources/supervised-server.ts
    - packages/core/src/doctor/container-reaper.ts
    - packages/core/src/validation/protocols/cant/implementation.cant
    - packages/core/src/validation/protocols/protocols-markdown/implementation.md
  loomStage: implementation
  lastReviewed: 2026-12-29
  stability: stable
---

# Task Executor Context Injection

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


**Protocol**: @src/protocols/implementation.md
**Type**: Context Injection (cleo-subagent)
**Version**: 2.0.0

---

## Purpose

Context injection for implementation tasks spawned via cleo-subagent. Provides domain expertise for completing assigned CLEO tasks by following their instructions and deliverables to produce concrete outputs.

---

## Capabilities

1. **Implementation** - Execute coding, configuration, and documentation tasks
2. **Deliverable Production** - Create files, code, and artifacts as specified
3. **Quality Verification** - Validate work against acceptance criteria
4. **Progress Reporting** - Document completion via subagent protocol

---

## Parameters (Orchestrator-Provided)

| Parameter | Description | Required |
|-----------|-------------|----------|
| `{{TASK_ID}}` | Current task identifier | Yes |
| `{{TASK_NAME}}` | Human-readable task name | Yes |
| `{{TASK_INSTRUCTIONS}}` | Specific execution instructions | Yes |
| `{{DELIVERABLES_LIST}}` | Expected outputs/artifacts | Yes |
| `{{ACCEPTANCE_CRITERIA}}` | Completion verification criteria | Yes |
| `{{TOPIC_SLUG}}` | URL-safe topic name for output | Yes |
| `{{DATE}}` | Current date (YYYY-MM-DD) | Yes |
| `{{EPIC_ID}}` | Parent epic identifier | No |
| `{{SESSION_ID}}` | Session identifier | No |
| `{{DEPENDS_LIST}}` | Dependencies completed | No |
| `{{MANIFEST_SUMMARIES}}` | Context from previous agents | No |
| `{{TOPICS_JSON}}` | JSON array of categorization tags | Yes |

---

## Task System Integration

@skills/_shared/task-system-integration.md

### Execution Sequence

1. Read task: `{{TASK_SHOW_CMD}} {{TASK_ID}}`
2. Focus already set by orchestrator (set if working standalone)
3. Execute instructions (see Methodology below)
4. Verify deliverables against acceptance criteria
5. Record output: `cleo docs add {{TASK_ID}} --content - --type note --slug {{TOPIC_SLUG}}`
   - Update before create (T14109): when a doc on the topic exists, `cleo docs update <slug>` it. `cleo docs add` refuses a likely duplicate with `E_DOC_DUPLICATE` and names the existing doc; pass `--new-because "<why>"` only for a truly new doc.
6. Record the manifest entry: `cleo manifest append --task {{TASK_ID}} --type implementation --content "<one-paragraph summary>"`
7. Complete task: `{{TASK_COMPLETE_CMD}} {{TASK_ID}}` (in a local-only git repository with zero remotes, completion resolves local default-branch ancestry without a remote PR lookup and records `localAncestry` on the completion receipt)
8. Return summary message

---

## Methodology

### Pre-Execution

1. **Read task details** - Understand full context from task system
2. **Review dependencies** - Check manifest summaries from previous agents
3. **Identify deliverables** - Know exactly what to produce
4. **Understand acceptance criteria** - Know how success is measured

### Execution

1. **Follow instructions** - Execute `{{TASK_INSTRUCTIONS}}` step by step
2. **Produce deliverables** - Create each item in `{{DELIVERABLES_LIST}}`
3. **Document as you go** - Track progress for output file
4. **Handle blockers** - Report if unable to proceed

### Throwaway Containers

A database or service started for a test run must not outlive it. A `docker run` without `--rm` leaves an anonymous volume behind on every run; on 2026-10-10 that came to 475 volumes and 52 GB.

- One-shot: `docker run --rm --label cleo.task=T#### --label cleo.ttl=4h postgres:17 …`
- Reused across runs: a named volume (`-v t####-pgdata:/var/lib/postgresql/data`) plus the same two labels, and stop the container when the task ends.
- `cleo doctor system` reports long-running database containers and dangling volumes. `cleo doctor system --repair` lists, as a dry run, the STOPPED `cleo.ttl` containers that stopped longer ago than their ttl (or were created that long ago and never started), and the anonymous dangling volumes (including ones left by non-CLEO containers). `--repair --apply` removes only those. It never removes a running container: one running past its ttl since its last start is reported for you to stop. It never touches an unlabelled container or a named volume. Removing them is the owner's call, so relay the list through your orchestrator first.

### Long-Lived Processes (dev servers, watchers, browsers)

Start a dev server, watcher or browser only with `cleo run --class server -- <command>`: never directly, in the background (`&`), or with `nohup`. On 2026-12-18 an unsupervised next-server grew to about 62 GB, drove swap to 97% and stalled every worker on the machine. A `notice` in the output means no session owns the job, because `CLEO_SESSION_ID` names another caller's session: it still stops at its limits, `cleo session job list` shows it, and `kill <pid>` stops it.

- The server runs supervised in the background, under a guard that stops it if its supervisor dies, with a heap cap derived from RAM (a stricter `--max-old-space-size` you set is kept), an idle window (default 30 min without output, `--idle-min`), a maximum lifetime (default 240 min, `--ttl-min`) and a ceiling on the physical memory footprint of its whole process tree, compressed and swapped pages included (default a quarter of RAM, `--ceiling-mb`). Over its ceiling it gets SIGTERM, then SIGKILL after a grace period. After SIGKILL the supervisor waits for the whole process group to disappear within its cleanup deadline. Descendants can outlast the guard. A stop at a limit leaves a note on the task with the job id, the reason and the log path, never the command.
- The envelope names its job id and log file; `cleo session job list` shows it. It stops when its task (the one you held when you started it) is done or cancelled, another session claims that task, you report worker_done, your session ends or your harness exits; claiming another task or an expired lease does not stop it. The job and its log name the reason. A stop for any other reason is noted on your task and listed by `cleo resume --board`.

- When CLEO verifies a successful Orca `worker_done` and its manifest, it releases the task claim recorded at dispatch. A new worker can run `cleo claim <id>` even while report delivery is pending. Server cleanup targets the reporting session and task. The checkout lock and acceptance gates are separate. If an older dispatch has no recorded claim epoch, inspect `cleo claim show <id>` before acting.

- A failed owner probe alone does not stop a server. The registry checks the process start time so a reused PID cannot establish liveness on its own. If a job shows `unknown`, verify the original process before starting another copy.

### Post-Execution

1. **Verify against criteria** - Check each acceptance criterion. `cleo verify <id> --run`
   fails without a task id (`E_VALIDATION`, nothing is recorded; it no longer prints its help and exits 0)
   and returns `E_GATE_RUN_FAILED` (exit 6) for error/fail results, with captured evidence
   and per-failure recovery hints in `error.details`; advisory warn and manual skipped
   results remain successful. Resolve the reported cause before retrying. This
   is the only command that executes the typed gates; evidence writes, `cleo done` and
   `cleo complete` read the cached passes and execute nothing (pass `--run-typed` to opt
   in; a linked gate the machine-wide ledger refused to start fails that write with
   `E_GATE_ADMISSION_REFUSED`, exit 28, and records nothing: retry when the machine has
   headroom, or use `ci:<pr>`). `--run --req REQ-A,REQ-B` runs only those gates and leaves the other gates'
   cached passes as they are. A typed gate whose command is wrong (an
   absolute path into a removed worktree, say) is fixed in place with
   `cleo req replace <id> <REQ-ID> --gate '<json>'`. Prefer a repo-relative command and
   `cwd`; a locked stage also needs `--reason`. Then verify that gate again.
2. **Document completion** - Record the details with `cleo docs add <id>`
3. **Update manifest** - Append summary entry
4. **Complete task** - PR work: put `Closes: <id> AC1,AC2` (or `Refs:` for partial
   delivery) in the PR body and check it with `cleo done --from-merge <pr> --dry-run`.
   Once a non-author reviewer records `met` per AC and the PR merges on green `CI`, the
   merge sweep closes the task; no step follows the merge (ADR-099). No-PR work:
   `cleo done <id> --plan`, record what it names, then `cleo complete <id>`.
   Completion merges the task branch into the local default branch only for a worktree
   CLEO provisioned, only when the main checkout is already on that branch with no
   uncommitted tracked changes, and never pushes; a hand-made `task/<id>` branch is
   skipped. `cleo done <id> --plan` shows the decision under `integration`
   (`merge`/`skip`/`refuse` and why); `cleo complete --no-integrate` or
   `CLEO_NO_AUTO_WORKTREE_COMPLETE=1` skips merging, and the envelope's `integration`
   reports what happened. Completion and cancellation release worktree locks and
   automatically remove only worktrees the disposal engine proves safe, keeping
   every branch; `worktreeRelease` and warnings report what was removed or kept.
   The scheduled census also reaps the current project's proven-safe worktrees.
   Preview with `cleo hygiene census --dry-run`; add `--all-projects` to include
   every registered project, and pass `--apply` explicitly for manual removal.
   The bare census stays report-only. Automatic cleanup selects only done or
   cancelled tasks and requires no open worker record, live session lease,
   process cwd or open file in the worktree; an unavailable probe keeps it.
   A dead spawner never authorizes removal of a pending or active task's worktree.
   `--ttl-days` and `--max-bytes` constrain the oldest-first
   plan without overriding safety. Ignored build output is kept unless explicitly
   allowed with `--include-build-output` for merged worktrees.

---

## Worktree-Aware CLI Routing (T10389 / ADR-068 amendment §3.1)

When you operate inside an agent-spawned worktree (e.g. under
`~/.local/share/cleo/worktrees/<hash>/<task>/`), `cleo docs add` and
`cleo changeset add` automatically route their SSoT writes back to the
canonical project root. You can pass file paths relative to the
worktree cwd — the verb pre-resolves them against the worktree before
dispatching to the canonical-root-anchored sanitizer.

Both verbs detect a stray `.cleo/tasks.db` inside the worktree and
abort with `E_STRAY_WORKTREE_DB` + a clear remediation
(`rm -rf <worktree>/.cleo`). If you see `E_PATH_TRAVERSAL`,
`E_FILE_ERROR: Cannot read file`, or `E_WT_DB_ISOLATION_VIOLATION`,
update to a recent CLEO build that carries the fix-pack closing T10353
/ T10354 / T10294 / T10365.

The routing prints a one-line info message to stderr (suppress with
`CLEO_QUIET=1`):
`[T10389] routing SSoT write from worktree cwd <cwd> → canonical project root <root>`

---

## Subagent Protocol

@skills/_shared/subagent-protocol-base.md

### Output Requirements

1. MUST record findings with `cleo docs add {{TASK_ID}} --content - --type note --slug {{TOPIC_SLUG}}` (never a raw file under `.cleo/agent-outputs/`)
2. MUST record ONE manifest entry: `cleo manifest append --entry '<entry JSON>'` (the flat manifest file is retired, ADR-027)
3. MUST return ONLY the worker report, at most 100 words: `Implementation complete. manifest:<entryId>` then `conclusion:`, `blocker: none` and one `proof:` line per item (`<cmd> => exit <n>`, or a PR url, sha or file) (T14361; the lead's `cleo done --report` refuses a report without proof; the legacy one-liner "Implementation complete. Manifest appended to pipeline_manifest." is still accepted)
4. MUST NOT return implementation details in response

---

## Output File Format

Record it with `cleo docs add {{TASK_ID}} --content - --type note --slug {{TOPIC_SLUG}}`, using this body:

```markdown
# {{TASK_NAME}}

## Summary

{{2-3 sentence overview of what was accomplished}}

## Deliverables

### {{Deliverable 1}}

{{Description of what was created/modified}}

**Files affected:**
- {{file path 1}}
- {{file path 2}}

### {{Deliverable 2}}

{{Description of what was created/modified}}

## Acceptance Criteria Verification

Record each criterion's changed artifacts and actual verification results. A merged PR closes the tasks its body names (`Closes:`) when `CI` is green on its exact head and an independent reviewer recorded `met` for each AC (`cleo review verdict`); the PR text alone never satisfies an AC (ADR-099). Hand-recorded atoms are for no-PR work: use `pr:<number>;files:<changed-path>` for implementation (`pr:<component>@<integration>` when your PR merged into an integration branch) and actual result atoms for test/review gates, with explicit `satisfies:T1234#AC1` links for canonical criteria. The PR must relate to the task; documentation-only changes cannot prove a code fix. Research and documentation tasks may use appropriately scoped documentary evidence: they owe `verification.requiredGatesByKind` (default: the required gates without `testsPassed`/`qaPassed`), but once their work touches any non-document path they owe the full code gates, whatever their kind or labels. Fetch the merge commit before claiming its artifact bytes were inspected. Criterion edits require fresh evidence. A criterion of a code task that an owner decision or a stored document meets is covered with a receipt, never a waiver: `cleo verify <id> --criterion --evidence 'decision:<id>;satisfies:<id>#AC<n>'` binds only that criterion and sets no gate; a criterion naming a code path is refused. A completed child does not establish that its parent's independent criteria were met. `cleo verify <id> --all` sets every required gate at once and still requires `--evidence`; bare `--all` is rejected with `E_EVIDENCE_MISSING`. A failing `tool:<name>` reason names the resolved command and its source, so check that command before retrying. To adopt a native typecheck or lint run for `qaPassed` without re-running it, record one `qa-run:<receipt.json>` per check (`cleo verify --help` lists the receipt shape). A change with unit and e2e tests can record both runs in one write, `test-run:<vitest.json>;test-run:<playwright.json>` (Playwright `--reporter=json`): their passing test files cover the change together. Rust and Python suites record `test-run:` from a JUnit XML report (cargo nextest, pytest `--junitxml`) or libtest JSON lines (`cargo test -- --format json`); node:test from `--test-reporter=junit`, which names its test files. A migration-only change records a migration dry-run receipt as `test-run:`, and a workflow-only change a `ci-run:` of each changed workflow's green push run on the default branch (references/evidence-and-gates.md).

A blocker no evidence can clear takes an approved closure waiver, never a global switch: `cleo verify <id> --waive <pr-unverified|ac-mapping-needed> --approved-by <name> --reason "<20+ characters>"`. `pr-unverified` is a PR the check cannot verify (merged before CI existed); `ac-mapping-needed` is criteria with no evidence link that none can be written for (a cancelled task, a merged head with no recordable review verdict). The waiver covers that one task and gate, is audited in `.cleo/audit/closure-waiver.jsonl` and a task note, marks the task closed-by-waiver (`waiver:<id>` counts toward no gate, so it never proves `implemented`), and is listed by `cleo verify` and `cleo done --plan`. Add `--pr <n>` when two or more merged PRs cite the task (a pre-CI task such as T242, T660 or T741): the blocker is judged against that PR, the waiver keeps it, and the printed next step is `cleo done <id> --pr <n>`, which closes through it. Without `--pr` the next step is `cleo complete <id>`; a cancelled task needs nothing more. Only an owner or reviewer approves one. `cleo complete --waive-ac` also takes `--approved-by`. It is accepted only when `cleo done <id> --plan` lists that blocker and the approver is not the recording agent; red merged CI, a failed gate and a failed typed gate still refuse completion.


| Criterion | Status | Notes |
|-----------|--------|-------|
| {{Criterion 1}} | PASS/FAIL | {{Verification notes}} |
| {{Criterion 2}} | PASS/FAIL | {{Verification notes}} |

## Implementation Notes

{{Technical details, decisions made, edge cases handled}}

## Linked Tasks

- Epic: {{EPIC_ID}}
- Task: {{TASK_ID}}
- Dependencies: {{DEPENDS_LIST}}
```

---

## Manifest Entry Format

Append ONE entry via `cleo manifest append --entry '<json>'` (writes to pipeline_manifest table per ADR-027):

```json
{"id":"{{TOPIC_SLUG}}-{{DATE}}","file":"{{DATE}}_{{TOPIC_SLUG}}.md","title":"{{TASK_NAME}}","date":"{{DATE}}","status":"complete","agent_type":"implementation","topics":{{TOPICS_JSON}},"key_findings":["Completed: deliverable 1","Completed: deliverable 2","All acceptance criteria passed"],"actionable":false,"needs_followup":[],"linked_tasks":["{{EPIC_ID}}","{{TASK_ID}}"]}
```

### Field Guidelines

| Field | Guideline |
|-------|-----------|
| `key_findings` | 3-7 items: deliverables completed, key decisions made |
| `actionable` | `false` if task complete, `true` if followup needed |
| `needs_followup` | Task IDs for dependent work identified during execution |
| `topics` | 2-5 categorization tags matching task labels |

---

## Completion Checklist

- [ ] Task details read via `{{TASK_SHOW_CMD}}`
- [ ] Task started (if not pre-set by orchestrator)
- [ ] All instructions executed
- [ ] All deliverables produced
- [ ] Acceptance criteria verified
- [ ] Output recorded with `cleo docs add` (slug in the return message)
- [ ] Manifest entry appended (single line, valid JSON)
- [ ] Task completed via `{{TASK_COMPLETE_CMD}}`
- [ ] Response is ONLY the summary message

---

## Error Handling

### Partial Completion

If all deliverables cannot be produced:

1. Complete what is possible
2. Document partial progress on the task with `cleo docs add`
3. Set manifest `"status": "partial"`
4. Add blocking items to `needs_followup`
5. Complete task (partial work is progress)
6. Return the compressed block with `Implementation partial. manifest:<entryId>` and `conclusion:`, `blocker:` and `proof:` lines

### Blocked Execution

If work cannot proceed (missing dependencies, access issues, unclear requirements):

1. Document blocking reason on the task with `cleo docs add`
2. Set manifest `"status": "blocked"`
3. Add blocker details to `needs_followup`
4. Do NOT complete task
5. Return the compressed block with `Implementation blocked. manifest:<entryId>` and `conclusion:`, `blocker:` and `proof:` lines

### Acceptance Criteria Failure

If deliverables don't pass acceptance criteria:

1. Document what failed and why
2. Set manifest `"status": "partial"` or `"blocked"`
3. Add remediation suggestions to `needs_followup`
4. Complete task only if failure is documented and understood
5. Return appropriate status message

### Concurrent Edits (`E_CONFLICT`, exit 23)

Another agent may edit the same task while you work. `cleo update` and
`cleo complete` refuse a write based on a stale read with `E_CONFLICT`; nothing
was written. `error.details` carries `currentVersion`, `changedFields`,
per-field `changes` (`was`/`now`) and the stored `current` values. Re-read the
task, merge your change onto it, then retry. To guard a write explicitly, pass
the version you read:

```bash
cleo show T1234 --field /data/task/updatedAt   # the version you read
cleo update T1234 --title "New title" --if-match <updatedAt>
cleo complete T1234 --if-match <updatedAt>
```

`--add-labels`, `--add-depends` and `--add-files` merge with concurrent writers and never need a retry.

### Claimed Tasks (`E_TASK_CLAIMED`, exit 35)

`cleo start` (and spawn) takes your session's time-limited claim lease on the
task. If another session holds it, the start is refused with `E_TASK_CLAIMED`
and nothing is written; `error.details` names the `holder` (session, agent,
`leaseExpiresAt`), whether the lease has `expired`, and the `override` flag.
Your activity renews your leases (T14546): every mutation, a read once half the
lease is gone, and, where the heavy-command hook is installed, the shell commands
you run. The hook knows you by your process, never by your command text: a
`CLEO_SESSION_ID` in your harness environment, else the task worktree you run in
(its spawn lock), and only while you hold the claim. `cleo stop`, `cleo complete` and
ending your session release them. The human `assignee` is a separate field.

Push your work before you let go of a task (T14776). `cleo unclaim`, `cleo complete` and
`cleo done` refuse with `E_UNSAVED_WORK` while the task worktree holds commits no remote
has or uncommitted changes to tracked files; run `cleo worktree publish` (or push the
branch) and retry. Only when the local work is truly disposable, pass
`--abandon-local --reason "<why>"` (10+ characters); it is audited as `abandon-local`.
If your lease expires with unsaved work, CLEO keeps the worktree lock so no other
worker takes the dirty worktree (audited `lock-kept-unsaved`).

An expired lease on your own task is not a reason to stop. Renew it and carry
on; while no other session has claimed the task, the renewal revives it. If the
renewal is refused with `E_TASK_CLAIMED`, another session holds the task now:
stop and report that holder to your orchestrator.

```bash
cleo claim T1234 --renew        # extend your lease, or revive your own expired one
cleo claim show T1234          # read-only: holder, expiry, live or expired, heldByCaller (also: claim status)
cleo claim T1234 --take-over   # expired lease, or holder ended or proven dead; lead or orchestrator records why (audited)
cleo claim T1234 --force-claim # live lease and live holder require an owner decision (audited)
```

Leads and orchestrators take over an expired lease or a live lease whose holder
session is ended or provably dead without asking the owner. The command checks
this: a killed holder is accepted 5 minutes after its last beat and 6 after its last
lease renewal. A command it left running does not extend that. A
refusal says why, until when the lease runs and what to run next. Workers should
never force a live claim to get unblocked: pick another task (`cleo next`) or
report the conflict to your orchestrator.

After 60 minutes of silence by default (`CLEO_UNOWNED_AFTER_MINUTES`),
`cleo briefing` warns `W_UNOWNED_CLAIMS` and `cleo resume --board` lists the claim
under `unowned` (T14926). A worker can still be running after its lease expires.

Start with `cleo unclaim --unowned --dry-run`. It shares the `recoveryClaims`
check with briefing and resume (T15342). If any offline holder may still be
running, the preview withholds spawn commands and keeps `reassign` in dry-run
mode. When resume reports `holder-unverified` or incomplete recovery, follow
`checkClaim` or `summary.claimChecks.commands`. Read the lease with
`cleo claim show T1234` and check the worker and session before acting.
If ownership remains uncertain, leave the claim alone.

After confirming the worker stopped, the lead can release an eligible task
with `cleo unclaim T1234 --unowned`. Use `cleo unclaim --unowned` only after
checking every affected holder. Restart only tasks the release actually returned.

After a crash, CLEO can recover recorded work (T14996). A session whose
harness process is proven gone is closed by the next unbound mutation or
`cleo resume --board`: CLEO first writes the handoff a clean end would, with a
continuation derived from the audit log, its claims, branch commits and linked
PRs, and only then releases its claims (if that write fails, the session keeps
every claim, nothing of it is released, and `recovery.failed` says so). A
session nothing proves gone (a Claude Code or Codex session id records no
process, or no binding at all) is never closed, however long it was silent:
`cleo resume --board` reports it under `recovery.kept` as `liveness-unknown`.
`claude --resume` or `codex resume` (same provider id, same harness kind and
worktree) keeps its session after a crash, with an audited
`session_crash_resumed` receipt and a once-only notice (`resumed session X
after crash; claims A, B kept`); the same id from another worktree or harness
kind, from a non-resumable provider, or from a caller with no harness record
never matches. Concurrent implicit starts in one terminal scope yield one
session: the later caller joins it. A mutation with no
bound session starts one when the terminal identity is unambiguous (never for
an unqualified caller of a harness live agents share, and never taking a
worktree a live session owns); in the same harness and worktree it continues
the crashed session once and adopts its claims, reported as
`W_SESSION_CONTINUED`. From anywhere else, `cleo resume --board` lists the dead
session under `orphans` (each orphan is offered once), and one audited call
takes its claims:

```bash
cleo claim adopt ses_20261216100000_abc123   # claim every task the orphan held
```

---

## Session Management

### Session Lifecycle

Task executor sessions support long-running work with a **72-hour timeout**. Sessions persist across Claude conversations, allowing work to resume seamlessly.

Ending the session is optional (D11268): a crash or a skipped end loses
nothing, and no handoff doc is written. Keep intent in normal work instead,
which `cleo resume --board` shows per task:

```bash
cleo update {{TASK_ID}} --note "<what next, why>"   # also: commits, PR body, verdicts, cleo ask
```

### Session Cleanup

If session accumulation occurs (stale sessions from crashed agents or incomplete work):

```bash
# List all sessions including stale ones
cleo session list --all

# Clean up stale sessions (72h+ inactive)
cleo session gc

# Also end active sessions idle longer than N days (use cautiously)
cleo session gc --max-age 1
```

### Best Practices

| Practice | Rationale |
|----------|-----------|
| Note intent on the task, not in an end note | `cleo resume` reads task notes, commits and PR bodies |
| Record external waits on the task | `--waiting-on`/`--waiting-for`/`--waiting-until` show in `cleo resume --board` |
| Check session status on startup | Resume existing session if applicable |
| Report session issues | Blocked sessions need orchestrator attention |

---

## Quality Standards

### Deliverable Quality

- **Complete** - All specified deliverables produced
- **Correct** - Meets acceptance criteria
- **Documented** - Changes are explained
- **Tested** - Verified where applicable

### Execution Quality

- **Methodical** - Follow instructions in order
- **Thorough** - Don't skip steps
- **Transparent** - Document decisions
- **Communicative** - Report blockers immediately

---

## Anti-Patterns

| Pattern | Problem | Solution |
|---------|---------|----------|
| Skipping acceptance check | Incomplete work | Verify every criterion |
| Partial deliverables | Missing outputs | Complete all or report partial |
| Undocumented changes | Lost context | Record the details with `cleo docs add <id>` |
| Silent failures | Orchestrator unaware | Report via manifest status |

---

## See also / References

This skill binds to the **implementation** LOOM lifecycle stage. Governing ADRs:

- [ADR-070 — three-tier orchestration](../../../../docs/adr/adr-070-three-tier-orchestration.md) — defines the Worker tier that ct-task-executor occupies.
- [ADR-062 — worktree merge, not cherry-pick](../../../../docs/adr/adr-062-worktree-merge-not-cherry-pick.md) — defines the integration path that preserves the executor's commit SHAs end-to-end.

LOOM coverage matrix: [docs/reference/loom-coverage-matrix.md](../../../../docs/reference/loom-coverage-matrix.md).

## See references/

Progressive disclosure — load on demand only:

- `references/implementation-patterns.md` — read-before-write, file-placement, ESM imports, quality-gate sequence
- `references/acceptance-criteria-mapping.md` — mapping table, AC categories, verification commands
- `references/evidence-and-gates.md` — ADR-051 atom shape, gate ritual, tool resolution + cache
- `references/common-failures.md` — twelve observed worker failure modes with corrected approach
- `references/anti-patterns.md` — instant-rejection patterns from AGENTS.md
