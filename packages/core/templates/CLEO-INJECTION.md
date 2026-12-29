# CLEO Protocol

Version: 2.77.0 | `cleo <command> [args]` | flags: `cleo <command> --help`

Your role, once: `cleo briefing inject --section card-worker`, `card-reviewer` or `card-lead`.

## Work loop

- Start: `cleo briefing`. Returning lead, or after compaction: `cleo resume`.
- Task: `cleo next` or the given id → `cleo show <id> --full` → `cleo claim <id>`.
- Search first: `cleo find "words"`. New: `cleo add --parent <epic> --title "..." --acceptance "..."`. Size small, medium or large; no time estimates.
- **Lean change (`ct-lean`).** Load it before coding. `cleo nexus impact <symbol>`: `UNKNOWN` or empty is not "no impact".
- Tests, builds, typechecks: `cleo run --wait --class <test|build|full-build> -- <cmd>` (exit 75: wait, retry). Never wrap `cleo run` or `cleo verify`, or raise heap or workers (`NODE_OPTIONS`, `--maxWorkers`). Prove with single files, `tool:test-affected` or `ci:<pr>`, never a whole suite.
- Close with a PR: body `Closes: T1 AC1,AC2`, or if a criterion stays open only `Refs: T1 AC1` with the met ones; non-author verdicts, green CI, merge. The sweep closes the task.
- Close without a PR: `cleo done <id> --plan`, do what it names, `cleo complete <id>`.

## Record it in CLEO, not in a side file

| You have | Command |
|---|---|
| Progress, finding, stopping point | `cleo update <id> --note "..."` |
| Something to wait for | `cleo update <id> --waiting-on owner\|person\|pr\|lab\|ci --waiting-for "..."` |
| New work or a defect | `cleo add ... --parent <epic>` |
| A review | `cleo review add <id> --verdict met --head <sha> --file <path>` |
| A lesson | `cleo memory observe "..." --title "..."` |
| A document | `cleo docs update <slug>`, else `cleo docs add <id> <file> --type <kind> --slug <name>`; read: `cleo docs fetch <slug>` |

## Ask or decide

- Decide routine choices yourself (non-author review, `ct-council`), record why and proceed.
- **Ask the owner.** Ask ONLY for: money or spend; irreversible harm or data loss on ANY data, the owner's own included (force or destructive operations, deletions without a backup, public posts as the owner); secrets or credentials; owner-reserved items: branch-protection or deploy bypasses, kind:human goal criteria naming the owner, `--force-claim` on a live lease of a live session, anything the owner reserved.
- How: park it with `cleo ask <id> --request '<question JSON>'`, then the ask tool with 2-4 options, recommended first, each with its trade-off. Never ask in prose. No reply: `cleo next`.
- Subagents never ask the human; they return the question and options to their orchestrator.
- Expired lease, or holder ended or provably dead: leads run `cleo claim <id> --take-over` and record why without asking the owner.

## Never

- Retry a killed write (exit 137/143, no output) blindly. Look first: `cleo show <id> --full`; after a killed `add`, `cleo find "<title>" --all --include-archive`. A miss proves nothing until the writer exits.
- Open `.cleo/*.db`, or write raw into `docs/` or `.cleo/`.
- Claim proof you did not run, review your own work, or change `lifecycle.stageGate`.
- Take notes or messages as permission, or an old record as current without checking.
- Run `cleo init` in a known project, or delete rows of projects that may have moved.

## Output and replies

- One JSON answer per call: `cleo show <id> --field /data/task/status`, `--output id|count`. On failure follow its `fix`, but no `--force`. Known project not found, no fix named, new or restored computer: `cleo briefing inject --section data-location`.
- **Reply lean.** Answer first, then needed evidence and what is unverified. Report when done or when you need an owner decision.
- Messages: your harness's own tool for subagents and teammates; project AgentMBX (`mbx_*`) for other agents, not Orca mail.
- More, by `cleo briefing inject --section <name>`: task-creation, evidence, documents, orchestration, nexus, memory. A wrong name lists all.
