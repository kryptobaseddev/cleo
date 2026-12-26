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
  reads that one section (not the whole briefing) and prints it as JSON
  bounded to 2000 tokens. Over the bound, its values are shortened, so the
  text stays valid JSON. The output also gives `totalTokens`, `truncated`, and
  `full`, the command that prints the uncut record (`--full`). `--scope`
  filters `lastSession` and `memoryContext` the way `cleo briefing --scope` does.
- A briefing whose token budget dropped a recovery section, or whose byte cap
  shortened one, carries `_withheldFetch` beside `_withheld`. It maps each such
  section to its exact inject command, including the briefing's `--scope`.
