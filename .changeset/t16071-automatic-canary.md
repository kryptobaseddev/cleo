---
id: t16071-automatic-canary
tasks: [T16071]
kind: feat
summary: Every fully tested main commit can reach the canary channel within hours, with no manual step
---

A scheduled workflow tags the newest main commit whose required, recovery and unit jobs all
passed as the next `-canary.N` and starts release.yml, at most once an hour. `latest` is not
touched, and the repository variable `AUTO_CANARY=off` stops it. A running canary no longer
blocks `cleo release cut` for a stable version, and the release candidate of a stable version
uses its own `candidate` dist-tag. release.yml runs one release at a time and never drops a waiting
one, and a canary whose start failed is started again with the same tag. CI on main now compares
each push with the newest earlier green commit, so a failed path-gated job is run again on the next
commit instead of being skipped there.
