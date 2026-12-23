---
id: goal-in-process-status-tick
tasks: [T15534, T15563]
kind: perf
summary: "Run cleo goal status and the Stop hook's goal tick in-process when the installed CLEO Goal exports them."
---

With `@cleocode/goal` 0.14.3 or newer installed, `cleo goal status` and
`cleo hook stop` load the runtime's own `status` and `tick` exports instead of
starting its bin. An older runtime is still started as before. Output is the
same either way.
