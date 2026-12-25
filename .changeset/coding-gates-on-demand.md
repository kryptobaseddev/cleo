---
id: coding-gates-on-demand
tasks: [T15669]
kind: perf
summary: "cleo briefing inject --section also prints a project's own AGENTS-REFERENCE.md sections, and this repo's gate table moved there out of every session's startup context"
---

- `AGENTS-REFERENCE.md` beside a project's `AGENTS.md` can hold on-demand
  sections with the same markers as `CLEO-REFERENCE.md`. A project section never
  replaces a protocol section of the same name.
- No-hands leads may run `cleo briefing inject --section <name>`.
- The per-code evidence error table moved from `CLEO-INJECTION.md` to the
  `evidence` section.
