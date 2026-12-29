---
id: t16450-release-needs-no-mac
tasks: [T16450]
kind: improvement
summary: A release with unchanged Rust source takes the verified builds of the warm client and the supervisor from the cache instead of waiting for a Mac, rests on a full macOS suite of the last 24 hours, stops a running full macOS suite while its own Mac builds wait for a machine, and an automatic canary waits for joint pull requests.
---
