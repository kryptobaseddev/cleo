---
id: lead-startup
tasks: [T15596]
kind: feat
summary: "Read lead evidence in a native SessionStart hook before the first reply."
---

The Cleo Claude Code lead launcher requests passive evidence at SessionStart when it finds an absolute Cleo binary. Other hosts can configure a synchronous SessionStart hook with `CLEO_AGENT_ROLE=lead cleo hook run --source agent --provider codex --event SessionStart`. Use `--provider claude-code` for Claude Code. Allow space for the whole board and its end marker. Missing evidence or a truncated reply requires a fresh `cleo session board --lead --prs` read.

Startup preserves the source notes, holds and PR heads alongside the generated answer. A long-running host can use the same board query over CLI or MCP and recheck a retained cursor before reuse. No persistent provider settings are changed. The read grants no authority to take over.
