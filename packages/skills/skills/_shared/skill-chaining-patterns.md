# Skill Chaining Patterns

> **Reference status**: Not directly `@`-referenced by any ct-* skill SKILL.md. Referenced
> in ct-epic-architect's `references/skill-aware-execution.md` as a prose pointer. Available
> for skill authors and orchestrators that need multi-level delegation patterns.

This reference defines patterns for multi-level skill invocation and context propagation across agent boundaries.

---

## Pattern Overview

| Pattern | Description | Use Case |
|---------|-------------|----------|
| Single-level | Orchestrator spawns one skill | Simple task delegation |
| Skill chaining | Skill invokes other skills | Workflow orchestration |
| Multi-level | Subagent becomes orchestrator | Complex nested workflows |

---

## Pattern 1: Single-Level Spawning

The orchestrator delegates work to a subagent via `orchestrate.spawn` with skill injection.

### Flow

```
┌─────────────────┐
│   ORCHESTRATOR  │
│  (ct-orchestrator)
└────────┬────────┘
         │ orchestrate.spawn → provider adapter
         ▼
┌─────────────────┐
│    SUBAGENT     │
│ (ct-research-agent)
└─────────────────┘
```

### Implementation

```bash
# Generate fully-resolved spawn prompt
cleo orchestrate spawn T1234 --json

# Provider adapter executes the prompt using its native mechanism
#    - Claude Code: Task tool with cleo-subagent type
#    - OpenCode: config-driven agent spawn
#    - Codex: SDK agent creation
#    - Others: file-based prompt handoff
```

### Context Propagation

- **Input**: Task ID, skill template, previous manifest key_findings
- **Output**: Manifest entry with key_findings for next agent
- **Response**: "[Type] complete. Manifest appended to pipeline_manifest."

---

## Pattern 2: Skill Chaining

A skill invokes other skills to complete workflow phases. The loaded skill maintains context while delegating specialized work.

### Example: ct-documentor

```
┌─────────────────────┐
│   ct-documentor     │ ← Loaded by user request
│  (Documentation     │
│   Specialist)       │
└─────────┬───────────┘
          │
    ┌─────┴─────┬────────────┐
    ▼           ▼            ▼
┌───────┐  ┌────────┐  ┌─────────┐
│lookup │  │ write  │  │ review  │
│(Phase │  │(Phase  │  │(Phase   │
│   1)  │  │   3)   │  │   4)    │
└───────┘  └────────┘  └─────────┘
```

### Skill Invocation Methods

```markdown
# Via Skill tool (programmatic)
Skill(skill="ct-documentor")   # writing + review references

# Via slash command (user-facing)
/ct-documentor
```

### When to Use Skill Chaining

| Scenario | Pattern |
|----------|---------|
| Workflow has distinct phases | Chain skills for each phase |
| Skills share common context | Parent skill maintains state |
| Quality gates between phases | Invoke review skill before completion |
| Specialized expertise needed | Delegate to domain-specific skill |

### Context Management

**Within skill chain (same agent)**:
- Skills share the agent's context window
- State persists between skill invocations
- No manifest needed for internal handoffs

**Across agent boundaries**:
- Use manifest for key_findings only
- Write detailed output to files
- Return minimal response to preserve parent context

---

## Pattern 3: Multi-Level Orchestration

A subagent can itself become an orchestrator, spawning further subagents for complex nested workflows.

### Flow

```
┌─────────────────────┐
│    ORCHESTRATOR     │  Level 0: Main workflow
│   (ct-orchestrator) │
└─────────┬───────────┘
          │ orchestrate.spawn
          ▼
┌─────────────────────┐
│ SUB-ORCHESTRATOR    │  Level 1: Epic decomposition
│ (ct-epic-architect) │
└─────────┬───────────┘
          │ orchestrate.spawn
          ▼
┌─────────────────────┐
│    WORKER AGENT     │  Level 2: Task execution
│ (ct-task-executor)  │
└─────────────────────┘
```

### Guidelines for Multi-Level

1. **Depth limit**: SHOULD NOT exceed 3 levels (diminishing returns)
2. **Context budget**: Each level MUST stay under 10K tokens
3. **Manifest propagation**: Each level writes to shared manifest
4. **Response contract**: Each level returns only summary message

### When Multi-Level is Appropriate

| Use Case | Levels | Structure |
|----------|--------|-----------|
| Simple research | 1 | Orchestrator → Researcher |
| Epic planning | 2 | Orchestrator → Architect → Executor |
| Complex pipeline | 3 | Orchestrator → Coordinator → Workers |

---

## Context Boundary Rules

### Rule 1: Manifest for Handoffs (MUST)

```json
// Subagent appends ONE entry via cleo manifest append
{"id":"topic-2026-01-20","key_findings":["Finding 1","Finding 2"],"needs_followup":["T1235"]}
```

Parent reads only key_findings, not full research files.

### Rule 2: Minimal Response (MUST)

```
Subagent MUST return ONLY: "[Type] complete/partial/blocked. Manifest appended to pipeline_manifest."
Subagent MUST NOT return output content in response.
```

### Rule 3: Details on the Task (MUST)

Detailed findings go on the task, not into the manifest or the response:
- Full analysis → `cleo docs add <taskId> --content - --type research --slug <topic>`
- Summary only → pipeline_manifest key_findings (via `cleo manifest append`)

### Rule 4: Token Injection (SHOULD)

All tokens are resolved before prompt injection via `orchestrate.spawn`:

```
# Required tokens for all subagents
TASK_ID       # Current task identifier
DATE          # Execution date (YYYY-MM-DD)
TOPIC_SLUG    # URL-safe topic name
```

---

## Anti-Patterns

| Pattern | Problem | Solution |
|---------|---------|----------|
| Reading full files at parent | Context explosion | Use manifest key_findings |
| Returning research content | Context bloat | Return summary message only |
| Parallel subagent spawning | Race conditions | Sequential spawning only |
| Deep nesting (4+ levels) | Coordination overhead | Flatten to 3 levels max |
| Skipping manifest entry | Lost handoff | Always append manifest |

---

## Implementation Checklist

Before spawning subagent:
- [ ] Identify appropriate skill for task type
- [ ] Prepare token context (TASK_ID, DATE, TOPIC_SLUG)
- [ ] `cleo orchestrate spawn <taskId> --json`
- [ ] Verify token resolution is complete (`tokenResolution.fullyResolved`)

Before chaining to another skill:
- [ ] Determine if skill shares context (same agent) or needs delegation
- [ ] For same-agent: Use `Skill(skill="name")` or `/skill-name`
- [ ] For new agent: Use `orchestrate.spawn` with full protocol injection

Before completion:
- [ ] Verify manifest entry appended
- [ ] Confirm the findings are on the task (`cleo docs list --task <id>`)
- [ ] Return ONLY the summary message

---

## Reference Skills

| Skill | Demonstrates |
|-------|--------------|
| `ct-orchestrator` | Single-level spawning via orchestrate.spawn |
| `ct-documentor` | Skill chaining (lookup → write → review) |
| `ct-epic-architect` | Potential multi-level orchestration |

See also:
- @skills/_shared/subagent-protocol-base.md
- @skills/_shared/task-system-integration.md
