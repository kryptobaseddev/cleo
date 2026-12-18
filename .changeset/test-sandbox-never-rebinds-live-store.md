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

A test process (one under vitest, one scoped by `CLEO_TEST_ALLOWED_DB_ROOTS`,
or one whose CLEO home is a marked test sandbox) now opens any store outside
its isolated roots with sync off. Every explicit bind and rebind (project
link, device re-enrolment, vault restore, the rebind at a pull's head) refuses
such a store through the same check. `CLEO_TEST_ALLOW_PROJECT_DB=true` no
longer lets a test open a store outside its sandbox, and saga-T9787 seeds its
own sandbox project. A store copied to another path still rebinds, and so does
a store that came from another machine.
