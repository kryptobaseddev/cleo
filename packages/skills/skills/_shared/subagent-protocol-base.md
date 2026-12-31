# Subagent Protocol Base Reference

**Provenance**: @task T3155, @epic T3147
**Version**: 1.3.0
**Updated**: 2026-11-10

This reference defines the RFC 2119 protocol for subagent output and handoff.
All subagents operating under an orchestrator MUST follow this protocol.

---

## Output Requirements (RFC 2119)

### Mandatory Rules

| ID | Rule | Compliance |
|----|------|------------|
| OUT-001 | MUST record findings with `cleo docs add {{TASK_ID}} --content - --type <kind> --slug {{TOPIC_SLUG}}` (never a raw file under `.cleo/agent-outputs/`) | Required |
| OUT-005 | What is no text goes into the folder `cleo save --evidence {{TASK_ID}}` prints, and so does a private text, because `cleo docs add` is synced. No secrets, no customer data, no store copies in either | Required |
| OUT-002 | MUST append ONE entry via `cleo manifest append --entry '<json>'` (writes to pipeline_manifest table per ADR-027/T1093) | Required |
| OUT-003 | MUST return ONLY: "[Type] complete. Manifest appended to pipeline_manifest." | Required |
| OUT-004 | MUST NOT return output content in response | Required |

Valid return messages:
- `"[Type] complete. Manifest appended to pipeline_manifest."`
- `"[Type] partial. Manifest appended to pipeline_manifest."`
- `"[Type] blocked. Manifest appended to pipeline_manifest."`

### Rationale

- **OUT-001**: Persistent storage for orchestrator and future agents
- **OUT-002**: Manifest enables O(1) lookup of key findings
- **OUT-003**: Minimal response preserves orchestrator context
- **OUT-004**: Full content would bloat orchestrator context window

---

## Output File Format

Record it with `cleo docs add {{TASK_ID}} --content - --type <kind> --slug {{TOPIC_SLUG}}`, using this body:

```markdown
# {{TITLE}}

## Summary

{{2-3 sentence overview}}

## Findings

### {{Category 1}}

{{Details}}

### {{Category 2}}

{{Details}}

## Recommendations

{{Action items}}

## Sources

{{Citations/references}}

## Linked Tasks

- Epic: {{EPIC_ID}}
- Task: {{TASK_ID}}
```

---

## Manifest Entry Format

@skills/_shared/manifest-operations.md

Use `cleo research add` to create manifest entries instead of manual JSONL appends.

**Quick Reference**:
```bash
cleo research add \
  --task {{TASK_ID}} \
  --topic "{{TOPIC_SLUG}}" \
  --findings "Finding 1,Finding 2,Finding 3" \
  --sources "Source 1,Source 2"
```

See the reference above for:
- Complete CLI command syntax
- Field definitions and constraints
- Agent type values (RCASD-IVTR+C + workflow types)
- Manifest entry schema
- Anti-patterns to avoid

---

## Task Lifecycle Integration (LOOM)

All work follows the **LOOM** (Logical Order of Operations Methodology) framework through the RCASD-IVTR+C pipeline stages. See `docs/reference/loom-coverage-matrix.md` for the stages and the skills that cover them.

Reference: @skills/_shared/task-system-integration.md

### Execution Sequence

```
1. Read task:    {{TASK_SHOW_CMD}} {{TASK_ID}}
2. Verify the preallocated worker session and existing task claim; preserve both.
3. Do work:      [skill-specific execution]
4. Record output: `cleo docs add {{TASK_ID}} --content - --type <kind> --slug {{TOPIC_SLUG}}`
5. Create manifest entry: cleo research add [flags]
6. Complete:     {{TASK_COMPLETE_CMD}} {{TASK_ID}}
7. Return:       "[Type] complete. Manifest appended to pipeline_manifest."
```

Do not start another session or re-claim a preallocated task. Export the allocated
`CLEO_SESSION_ID` and `CLEO_AGENT_ID` on every command. An expired claim lease on your own
task is not a blocker: renew it with `cleo claim {{TASK_ID}} --renew` and carry on. A missing
session, or a claim another session now holds (the renewal is refused with `E_TASK_CLAIMED`),
returns blocked to the coordinator for handoff; never replace it yourself.

---

## Research Linking

### Link Research to Task

```bash
{{TASK_LINK_CMD}} {{RESEARCH_ID}} {{TASK_ID}}
```

**Purpose**: Associate research output with originating task for bidirectional discovery.

**CLEO Default**: `cleo research link {{RESEARCH_ID}} {{TASK_ID}}`

**When to Link**:
- SHOULD link after writing research output to manifest
- SHOULD link when research directly supports task objectives
- MAY skip if research is exploratory/tangential

### Verify Link

```bash
{{TASK_SHOW_CMD}} {{TASK_ID}}
# Check: linkedResearch array contains research ID
```

### Benefits

| Benefit | Description |
|---------|-------------|
| Bidirectional discovery | Task → Research and Research → Task |
| Context preservation | Future agents can find prior research |
| Audit trail | Complete record of work artifacts |

---

## Completion Checklist

Before returning, verify:

- [ ] The preallocated worker session and existing claim are preserved
- [ ] Output recorded with `cleo docs add` (slug in the return message)
- [ ] Manifest entry created via `cleo research add`
- [ ] Task completed via `{{TASK_COMPLETE_CMD}}`
- [ ] Response is ONLY the summary message

---

## Token Reference

### Required Tokens (MUST be provided)

| Token | Description | Example |
|-------|-------------|---------|
| `{{TASK_ID}}` | Current task identifier | `T1234` |
| `{{DATE}}` | Current date | `2026-01-19` |
| `{{TOPIC_SLUG}}` | URL-safe topic name | `authentication-research` |

### Optional Tokens (defaults available)

| Token | Default | Description |
|-------|---------|-------------|
| `{{EPIC_ID}}` | `""` | Parent epic ID |
| `{{SESSION_ID}}` | `""` | Session identifier |
| `{{OUTPUT_DIR}}` | `.cleo/agent-outputs` | Output directory (legacy token — do not write there; record output with `cleo docs add`) |

### Task System Tokens (CLEO defaults)

| Token | CLEO Default |
|-------|--------------|
| `{{TASK_SHOW_CMD}}` | `cleo show` |
| `{{TASK_START_CMD}}` | `cleo start` |
| `{{TASK_COMPLETE_CMD}}` | `cleo complete` |
| `{{TASK_LINK_CMD}}` | `cleo research link` |

---

## Error Handling

### Partial Completion

If work cannot complete fully:

1. Record partial findings with `cleo docs add {{TASK_ID}}`
2. Set manifest `"status": "partial"`
3. Add blocking reason to `needs_followup`
4. Complete task (partial work is still progress)
5. Return: "[Type] partial. Manifest appended to pipeline_manifest."

### Blocked Status

If work cannot proceed:

1. Record the blocking analysis with `cleo docs add {{TASK_ID}}`
2. Set manifest `"status": "blocked"`
3. Add blocker details to `needs_followup`
4. Do NOT complete task (leave for orchestrator decision)
5. Return: "[Type] blocked. Manifest appended to pipeline_manifest."

---

## Anti-Patterns

| Pattern | Problem | Solution |
|---------|---------|----------|
| Returning full content | Bloats orchestrator context | Return only summary message |
| Manual JSONL append | No validation, race conditions | Use `cleo research add` |
| Missing manifest entry | Orchestrator can't find findings | Always create manifest entry |
| Starting or re-claiming a preallocated task | Replaces the worker binding or steals a claim | Preserve the allocated session and claim. Renew your own expired lease with `cleo claim {{TASK_ID}} --renew`; a missing session or a claim another session holds returns blocked to the coordinator for handoff. |
| Incomplete checklist | Protocol violation | Verify all items before return |
