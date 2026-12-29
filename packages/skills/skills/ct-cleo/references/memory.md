<!-- Merged from the ct-memory skill into ct-cleo (T12649, D11157). -->

# Memory (BRAIN) — progressive recall

## Purpose

Ensures LLM agents never start conversations with amnesia. Provides structured memory access through CLEO's brain system using progressive disclosure.

## Tier 0: Session Start (ALWAYS run on first interaction)

Use CLI (`cleo`) for all memory operations.

1. `cleo briefing` (or `cleo memory digest`) gives the live project memory summary.
   The file bridge (`.cleo/memory-bridge.md`) is a legacy opt-in
   (`brain.memoryBridge.mode = "file"`); do not assume it was loaded.
2. On its first page, `cleo resume --board` can show `taskMemory` for the focused
   task, open continuation or first listed task. With a typed lead handoff, bare
   `cleo resume` shows the handoff view instead, without `taskMemory`. It includes up to two decisions and
   two lessons from the project. Check `proposed` and `superseded` before acting.
   Fetch the cited entry to inspect its full text.
3. For the task at hand, search:
   - `cleo memory find "session task decision" --limit 10`
4. Check for anti-patterns to avoid:
   - `cleo memory find "mistake error avoid warning" --limit 5`
5. If results are relevant, fetch details:
   - `cleo memory fetch O-xxx O-yyy`

## Tier 1: During Work (run when topic-relevant)

### Before Making Decisions

- `cleo memory find "decision ADR architecture" --limit 5`
- Check if a similar decision was already made

### Before Repeating Work

- `cleo memory find "{current-topic}" --limit 10`
- The CLI marks fallback hits with `partial: true` by default. Use
  `cleo memory find "{current-topic}" --exact-only` to omit them. Pattern type,
  confidence and actionable filters keep their existing strict searches. If a
  brain cannot be read, the default returns the other one's hits with
  `unavailableScopes` and a `fix`; an explicit `--include-partial` refuses.
- `weakMatch: true` means that every hit is a partial match and none holds
  enough of the question's words: ask again in other words, or treat the hits
  as unproven.
- `cleo memory find "{current-topic}"` also searches the docs store, ranked
  with the BRAIN hits (a full-text index, so it is fast); `--no-docs` leaves
  docs out, `--type doc` searches docs alone, and `--type <brain-type> --docs`
  adds them to one BRAIN table. Only current docs come back: a match on a
  superseded doc returns the doc that replaced it (`replaces` names the old
  slug). Read one with `cleo docs fetch <slug>`.

### After Completing Significant Work

- `cleo memory observe "Completed X using approach Y. Key learning: Z" --title "Work completion"`

### Anti-Hallucination Protocol

Before stating facts about the codebase or project:

1. Search brain:
   - `cleo memory find "{claim-topic}" --limit 5`
2. If results exist, verify your claim matches stored knowledge
3. If no results, state your uncertainty clearly

## Tier 2: Deep Recall (run when specifically needed)

### Full Timeline

- `cleo memory timeline O-xxx --before 5 --after 5`
- Understand chronological context around a specific observation

### Cross-Project Knowledge (via NEXUS)

- `cleo nexus search "pattern"` (add `--project <id>` to narrow to one project)
- Search the symbol graph across CLEO-managed projects

## Token Budget Guidelines

| Operation | ~Tokens | When |
|-----------|---------|------|
| `cleo memory digest` | 200-400 | Session start |
| `cleo memory find` | 50/hit | Discovery |
| `cleo memory fetch` | 500/entry | Details |
| `cleo memory timeline` | 200-500 | Context |

Stay within LAFS MVI budget: start minimal, escalate only when needed.

## BRAIN Decision-Store — Durable Architecture Decisions

Architectural decisions belong in the BRAIN decision-store, not in adrs markdown
blobs or agent-outputs ledgers. Use `cleo memory` commands to create, find, and
cite decisions by durable BRAIN decision IDs.

| Need | Command |
|------|---------|
| Store a decision | `cleo memory decision-store --decision "..." --rationale "..."` |
| Search decisions | `cleo memory decision-find --query <term>` |
| Find by type | `cleo memory find <term> --type decision` (`--compact`, `--limit`; default 10 hits) |
| Fetch full record | `cleo memory fetch <decisionId>` |
| Find by epic | `cleo memory decision-find "<epicId>"` (no epic filter — query text, then verify `source_table`/`source_rowid`) |
| Check status and recorder | `cleo memory decision-get <id>` → `confirmationState`, `supersededBy`, `recorder` (`agentId` is a same-user convention, not an attestation, T15383) |

**Why BRAIN decisions over markdown ledgers:**
- Decisions are durable, queryable, and have source provenance (`source_table`, `source_rowid`)
- Decision IDs disambiguate overloaded D0xx/AGT-* identifiers via provenance tracking
- Replace a decision with `--supersedes <id>`: an accepted one stays current until its successor is accepted too. Correct a lesson with `cleo memory lesson-replace <id> "<why>" --title "<rule>"`, or drop it with `cleo memory lesson-retire <id> --reason "..."`
- Memory link pattern: cite a BRAIN decision ID in task descriptions, then `cleo memory fetch <id>` for full context

**Migration rule:** When you encounter a decision ONLY in a markdown ledger
(`.cleo/adrs/`, `.cleo/agent-outputs/`), store it in the BRAIN with
`cleo memory decision-store --decision "..." --rationale "..."` and cite the
BRAIN ID going forward.
