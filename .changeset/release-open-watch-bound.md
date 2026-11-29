---
id: release-open-watch-bound
tasks: [T14684]
kind: fix
summary: "cleo release open --watch waits up to 120 minutes for the release workflow instead of being killed after 60 seconds"
---

`cleo release open --watch` ran `gh run watch` under the 60-second subprocess
default, so the watch was SIGKILLed a minute in and reported failure on every
healthy release. The watch is now bounded by `RELEASE_WATCH_TIMEOUT_MS`
(120 minutes), sized to `release-prepare.yml`'s longest job chain (93 minutes
of job timeouts) plus runner-queue margin; SDK callers can size it with
`watchTimeoutMs`. A hung watch is still killed at the bound.
