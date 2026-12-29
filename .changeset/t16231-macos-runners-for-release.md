---
id: t16231-macos-runners-for-release
tasks: [T16231, T16241]
kind: chore
summary: "Pull requests and the scheduled macOS run use at most three Mac runners at once for unit tests, so a release does not wait for one, and the Linux shards no longer wait for the macOS build"
---
