---
id: t16071-automatic-canary
tasks: [T16071]
kind: feat
summary: Every fully tested main commit can reach the canary channel within hours, with no manual step
---

A scheduled workflow tags the newest main commit whose required, recovery and unit jobs all
passed as the next `-canary.N` and starts release.yml, at most once an hour. `latest` is not
touched, and the repository variable `AUTO_CANARY=off` stops it. A running canary no longer
blocks `cleo release cut` for a stable version.
