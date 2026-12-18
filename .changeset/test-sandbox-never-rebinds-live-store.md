---
id: test-sandbox-never-rebinds-live-store
tasks: [T15087]
kind: fix
summary: "A test run no longer rebinds the live project store to a new replica, so cleo sync enable push stops needing a relink"
---

The live cleocode store's replica changed after test runs (01a287b9…,
01a2880f…, 01a28810…), each time refusing `cleo sync enable push` with
E_NEXUS_SYNC_REFUSED until `cleo project link`. Each vitest fork has its own
CLEO home and so its own device id. A test that spawns `cleo` against the
main checkout's store (`saga-T9787-multi-agent-race`) opened that store live,
the open pass saw another device and rebound it, and the next real command
rebound it back. Every rebind was `foreign-device` on the same file.

A process whose CLEO home is a test sandbox now opens any store outside that
sandbox with sync off: it never binds, rebinds or touches capture triggers
there. A store copied to another path still rebinds, and so does a store that
came from another machine.
