---
id: t16152-release-before-macos-run
tasks: [T16152]
kind: perf
summary: A release no longer waits behind the scheduled macOS test run
---

A release whose native bundles are not cached cancels the scheduled macOS run, and a scheduled
run ends at once while a release still needs macOS runners. The cleo-supervisor binaries are now
cached by source like the other native bundles, so a release with unchanged native sources starts
no macOS job.
