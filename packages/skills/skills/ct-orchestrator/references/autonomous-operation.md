# Autonomous Operation Quick Reference

**Spec**: [AUTONOMOUS-ORCHESTRATION-SPEC.md](../../../docs/specs/AUTONOMOUS-ORCHESTRATION-SPEC.md)

## Corrected Injection Template

Use this protocol block when operating autonomously:

```markdown
## Autonomous Orchestration Protocol

### IMMUTABLE CONSTRAINTS

| ID | Level | Rule |
|----|-------|------|
| AUTO-001 | MUST | Spawn ALL subagents (subagents MUST NOT spawn other subagents) |
| AUTO-002 | MUST | Read manifest `key_findings` for handoff (NOT full output files) |
| AUTO-003 | MUST | Decomposition is separate from orchestration |
| AUTO-004 | MUST | Verify manifest entry BEFORE spawning next agent |
| AUTO-005 | MUST | Compute dependency waves; spawn in wave order |
| AUTO-006 | MUST | Handle partial/blocked by creating followup tasks |
| CTX-002 | MUST | Auto-stop at 80% context at a commit; no handoff doc (`cleo resume` derives intent) |
| SESS-001 | MUST | Start with `cleo session list` |
| TOOL-001 | MUST NOT | Use TaskOutput tool (read manifest key_findings only) |

### WORKFLOW

1. **Session**: `cleo session list` → resume OR start with `--scope epic:T####`
2. **Waves**: `cleo orchestrate analyze T####` → compute dependency waves
3. **Spawn Loop**:
   - Spawn subagent via Task tool (subagent_type: cleo-subagent)
   - Wait for return message
   - Verify: `cleo research show <id>` → manifest entry exists
   - Link: `cleo research link T#### <id>`
   - Check wave dependencies before next spawn
4. **Context**: `cleo context` before each spawn → check threshold
5. **Stop**: commit, or `cleo update T#### --note "<what next, why>"`; `cleo session end` is optional

### PROHIBITED

- Subagent spawning subagents
- Reading full output files (use manifest summaries)
- Using TaskOutput tool to read subagent results (use manifest summaries only)
- Skipping manifest verification between spawns
- Continuing past 80% context
- Spawning out of dependency wave order
- Making architectural decisions without a decision tool and a recorded rationale
```

## Common Corrections

| Wrong Pattern | Correct Pattern | Constraint |
|---------------|-----------------|------------|
| "subagent hands off to subagent" | Orchestrator spawns ALL agents | AUTO-001 |
| "NEVER read Task Output" | Read manifest summaries only | AUTO-002 |
| "epic-architect creates full chain" | Decomposition is spawned subagent | AUTO-003 |
| Skip verification between spawns | Verify manifest before next spawn | AUTO-004 |
| No wave ordering | Use `cleo orchestrate analyze` | AUTO-005 |
| "Read TaskOutput for results" | Read manifest key_findings only | TOOL-001 |

## Decision Trees

### Should I Continue Autonomously?

```
┌─────────────────────────────────────────────┐
│ Is this an architectural decision?          │
└─────────────────────┬───────────────────────┘
                      │
          ┌───────────┴───────────┐
          │ YES                   │ NO
          ▼                       ▼
    ┌───────────┐         ┌─────────────────────────┐
    │ STOP      │         │ Is context >= 80%?      │
    │ HITL Gate │         └───────────┬─────────────┘
    └───────────┘                     │
                          ┌───────────┴───────────┐
                          │ YES                   │ NO
                          ▼                       ▼
                    ┌───────────┐         ┌─────────────────────┐
                    │ Generate  │         │ Are all dependencies│
                    │ Handoff   │         │ in wave resolved?   │
                    └───────────┘         └───────────┬─────────┘
                                                      │
                                          ┌───────────┴───────────┐
                                          │ YES                   │ NO
                                          ▼                       ▼
                                    ┌───────────┐         ┌───────────┐
                                    │ CONTINUE  │         │ WAIT for  │
                                    │ Spawn next│         │ blocking  │
                                    └───────────┘         │ tasks     │
                                                          └───────────┘
```

### When to Stop?

```
STOP CONDITIONS (stop at a commit if ANY):
├─ Context usage >= 80%
├─ User requests stop
├─ HITL gate reached (closed-list item) and no other task is ready
├─ Wave boundary AND user requested pause
├─ Unrecoverable error
└─ Scope complete (all tasks done)
```

No handoff doc is written (D11268, T14997). What the next agent needs is
already in normal work: task notes, commits, PR bodies, review verdicts,
`cleo ask` questions, linked decisions and mbx threads.

### How to Resume?

```bash
# 1. The whole board: each in-flight task's latest intent, wait, decisions, PR heads
cleo resume

# 2. Continue from the ready wave
cleo orchestrate next <epic_id>
```

## Exit Codes

| Code | Constant | Meaning | Recovery |
|------|----------|---------|----------|
| 64 | EXIT_AUTONOMOUS_BOUNDARY | HITL gate reached | Wait for human decision |
| 65 | EXIT_HANDOFF_REQUIRED | Must stop (context limit) | Stop at a commit; no handoff doc (`cleo resume` derives intent) |
| 66 | EXIT_RESUME_FAILED | Resume failed | Run `cleo resume` and check its warnings |
| 67 | EXIT_CONCURRENT_SESSION | Scope conflict | Wait or use different scope |

## Scope Boundaries

### Autonomous (proceed without HITL)

- Task execution within epic scope
- Dependency resolution and wave computation
- Manifest writing and status updates
- Spawning subagents in wave order
- Creating followup tasks for partial/blocked
- Small scope adjustments within epic
- Architectural decisions, breaking changes, scope expansion, cross-epic work and new
  epics, once decided with a decision tool (`ct-council`, `ct-consensus-voter`,
  non-author review, goal engine) and the rationale is recorded

### Requires HITL

Only this closed list, through the ask tool:

- Money or spend
- Irreversible external harm (deleting others' data, public posts as the owner)
- Secrets or credentials
- Items the owner explicitly reserved

Never push to main/master directly, with or without HITL: open a PR.

## Stopping Mid-Epic

No `session_handoff` manifest entry is written (D11268, T14997). Stop at a
commit, record anything the work itself does not show with
`cleo update T#### --note "<what next, why>"`, and the next agent runs
`cleo resume`.
