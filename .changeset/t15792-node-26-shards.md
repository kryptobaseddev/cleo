---
id: t15792-node-26-shards
tasks: [T15792]
kind: perf
summary: Main pushes start eight fewer CI jobs by moving Node 26 unit tests to nightly runs and release preparation.
---

Main still runs all eight Linux unit shards on the supported Node floor and type-checks both Node versions. Release preparation always tests Node 26, even when it can reuse the floor results from main. Pull request checks are unchanged.
