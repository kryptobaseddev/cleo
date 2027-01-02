---
id: t16321-remote-queue
tasks: [T16321]
kind: feat
summary: A remote run that fits into the time left starts before one that does not, and can state its time limit
---

`scripts/remote/run --minutes N` ends a run after N minutes and lets it start as soon as that time is free on the host. A waiting job that does not fit no longer holds back the jobs behind it, and it opens the next block. `--studio` builds Studio with the steps of the release build. A job whose machine fails, or has to make room for CI, before any of its steps ran gets another machine by itself.
