---
id: done-pr-waiver-missing-checks
tasks: [T14831]
kind: fix
summary: "cleo done --pr closes through a pr-unverified waiver when the PR's required checks were never found"
---

A task with an approved pr-unverified closure waiver closed with cleo complete, but cleo done --pr <n> refused it because the named PR's required checks were never found (it merged before CI existed). With that waiver, completion now treats required checks that were never found as missing evidence the waiver covers. Checks that ran and failed, and checks still pending, still refuse, and without a waiver nothing changes.
