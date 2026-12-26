---
id: heap-cap-available-memory-test-flake
tasks: [T15182]
kind: fix
summary: "readAvailableBytes takes injectable readers; its test no longer compares against a second live memory sample"
---

The heap-cap test checked `readAvailableBytes()` against a later live
`os.freemem()` and `process.availableMemory()` read. Host memory moves
between the two samples, so the test failed whenever free memory rose by a few
hundred KB in between (flaky-quarantine #3166). `readAvailableBytes` now takes
its two readers as optional parameters (defaults unchanged), and the test
injects fixed readings to pin the rule: the larger reading wins, a missing or
throwing reader counts as no reading.
