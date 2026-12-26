---
id: goal-status-fast-path
tasks: [T15623]
kind: perf
summary: "Answer cleo goal status and the Stop hook without a goal in about a third to half the time, opening no store."
---

A plain `cleo goal status` (also with `--json` or `--task`) is answered without
the CLI bootstrap and opens the task store only when a goal's `cleo:` block needs
it. The Stop hook loads its config and ask-tool registry only for a turn that ends
with a question. Output on stdout is unchanged.
