---
id: lead-command-runner
tasks: [T14374]
kind: feat
summary: "The no-hands lead runs allow-listed cleo and gh commands through one MCP tool (cleo_run, served by cleo orchestrate lead-runner) that takes an argv array, never a shell string"
---

A lead has no Bash (`LEAD_DENIED_TOOLS`), yet it dispatches and reviews
through `cleo` and `gh`. It now has one narrow command route:

- **Allow-list (contracts).** `LEAD_COMMAND_ALLOWLIST` names the verbs a lead
  may run: `cleo orchestrate` (except `worktree-complete`, `approve`, `reject`
  and `lead-runner`), `show`, `find`, `list`, `review packet|check|verdict`,
  `done --from-merge --dry-run`, `memory find|fetch`, `briefing`,
  `session status` and `decide ask`; `gh pr view|list|checks|diff|comment` and
  `gh run list|view`. `LEAD_RUNNER_TOOL` is the tool's provider name.
- **Runner (core).** `runLeadCommand` checks argv against the allow-list,
  refuses any other binary, verb or shell metacharacter before a process
  starts, and runs the rest with `execFile` (no shell, no stdin).
  `serveLeadCommandRunner` serves it as a one-tool MCP stdio server.
- **Entry (CLI).** `cleo orchestrate lead-runner` starts that server.
- **Lead definition.** Delivery re-applies `LEAD_DENIED_TOOLS` to every lead
  definition, adds the runner tool to its tools, and declares the runner's MCP
  server in the Claude Code agent file (`mcpServers`).
