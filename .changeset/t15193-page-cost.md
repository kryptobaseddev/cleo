---
id: t15193-page-cost
tasks: [T15193]
kind: perf
summary: Syncing back a large backlog of a device's own changes takes minutes, not days
---

After the first change that needed a closer look, every later one of a large
backlog cost seconds. A page of changes now keeps going for as long as its
preparation took, cleans up once at its end, and no longer searches the whole
backlog again for each change.
