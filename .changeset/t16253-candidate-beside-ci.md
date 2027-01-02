---
id: t16253-candidate-beside-ci
tasks: [T16253]
kind: perf
summary: A main commit can be published and tested as a release candidate while its CI still runs
---

A stable release waited for npm to serve a candidate of its own commit: 17 of the 50 minutes of v2026.12.25. A tag `v<next version>-rc.candidate.<n>` on a main commit now does that round beside the commit's CI, and the stable release of exactly that commit skips it. The stable release still needs green CI on main.
