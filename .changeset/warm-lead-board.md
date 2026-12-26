---
id: warm-lead-board
tasks: [T15594]
kind: perf
summary: "Reuse the warm CLI process for passive lead board reads and rechecks."
---

`cleo session board --lead` can use the running daemon with optional
`--no-mbx` followed by an optional `--cursor` and lead digest. Each request
reads the project again. Other session operations keep their direct route.
