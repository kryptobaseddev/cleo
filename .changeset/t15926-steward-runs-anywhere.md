---
id: t15926-steward-runs-anywhere
tasks: [T15926]
kind: fix
summary: "The scheduled cleo maintain works outside a project, a sandbox CLEO_HOME can no longer replace the owner's scheduler unit, and a unit that was changed or stopped working is reported."
---

The scheduled `cleo maintain` failed on every run with "No CLEO project found", because launchd and systemd start it in `/` and reading the machine-wide project registry needed a project. Registry reads now work from any directory.

`cleo init`, `cleo upgrade` and `cleo maintain --install-unit` leave the scheduler unit alone when `CLEO_HOME` points away from the default CLEO home. Before, a test run with its own `CLEO_HOME` under the real `HOME` replaced the owner's unit. The unit also pins Homebrew's stable node link instead of a versioned path that the next `brew upgrade` deletes.

`cleo briefing` and `cleo doctor` now compare the unit file with its record, and report a unit whose last pass failed or that has not run for a day, with the command that fixes it.

Because the scheduled pass now really runs, it is limited to what nobody has to approve: it never calls an AI model (`cleo memory dream` still does), and it skips a store that opening would migrate, naming it with `E_MAINTAIN_MIGRATION_PENDING`.
