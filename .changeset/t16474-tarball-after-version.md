---
id: t16474-tarball-after-version
tasks: [T16474]
kind: perf
summary: The release waits one look longer before it asks npm for a new tarball
---

npm lists a new version a few seconds before it stores the tarball. When the release check asked in between, npm answered 404 for the next five minutes, and the release waited for nothing. The check now asks for the tarball 15 seconds after it first sees a version that was missing before.
