---
id: briefing-inject-recovery-sections
tasks: [T15051]
kind: feat
summary: "cleo briefing inject --section prints the withheld recovery sections (projectHandoff, lastSession, resume, memoryContext) token-bounded, and a truncated briefing names that command for each"
---

`cleo briefing` keeps its envelope under its token ceiling, so the large
recovery sections were dropped and named only in `_withheld`, with no bounded
way to read them during a cold recovery.

- `cleo briefing inject --section projectHandoff|lastSession|resume|memoryContext`
  computes the briefing and prints that one section as JSON, cut to 2000
  tokens, with `totalTokens`, `truncated` and `full`: the command that prints
  the uncut record (`--full`).
- A truncated briefing carries `_withheldFetch` beside `_withheld`, mapping each
  withheld recovery section to its exact inject command.
