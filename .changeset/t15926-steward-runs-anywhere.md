---
id: t15926-steward-runs-anywhere
tasks: [T15926]
kind: fix
summary: "The scheduled cleo maintain works outside a project, a sandbox CLEO_HOME can no longer replace the owner's scheduler unit, and a unit that was changed or stopped working is reported."
---

The scheduled `cleo maintain` failed on every run with "No CLEO project found", because launchd and systemd start it in `/` and reading the machine-wide project registry needed a project. Registry reads now work from any directory.

`cleo init`, `cleo upgrade` and `cleo maintain --install-unit` leave the scheduler unit alone when `CLEO_HOME` points away from the default CLEO home. Before, a test run with its own `CLEO_HOME` under the real `HOME` replaced the owner's unit. The unit also pins Homebrew's stable node link instead of a versioned path that the next `brew upgrade` deletes.

`cleo briefing` and `cleo doctor` now compare the unit file with its record, and report a unit whose last pass failed or that has not run for a day, with the command that fixes it.

`cleo maintain`, which the scheduler runs, now only checks that every registered store can be read and is at its current schema. It changes no memory. Consolidation moves to `cleo maintain --consolidate`, which first says what it would change and starts only with `--yes`: measured on copies of two real stores it overran its time budget, hid verified memories and queued 232,000 sync rows (T15928). Started that way it calls no AI model (`cleo memory dream` still does) and skips a store that opening would migrate, with `E_MAINTAIN_MIGRATION_PENDING`. The briefing no longer tells every session to run overdue consolidation; `cleo doctor` still notes it.
