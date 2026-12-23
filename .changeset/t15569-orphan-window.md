---
id: t15569-orphan-window
tasks: [T15569]
kind: fix
summary: Recover older claims even when hundreds of newer orphan sessions have empty claim lists
---

Cleo now pages through indexed handoff suffixes until it finds up to 20 adoptable sessions or reaches the end. It skips full reads for proven empty claim lists and keeps the existing ownership checks.
