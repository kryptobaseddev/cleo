---
id: t16902-upgrade-outside-project
tasks: [T16902, T16897]
kind: fix
summary: "cleo upgrade runs the global part outside a project, its envelope agrees with its exit code, and it recognises a project whose store is cleo.db."
---

- Outside a CLEO project, `cleo upgrade` upgrades the global data, says that no
  project was found here and that a project is upgraded from inside it, and
  exits 0. It no longer fails with "No CLEO project found".
- A failed `cleo upgrade` prints a failure envelope (`E_UPGRADE_FAILED`) with
  the failed step's message and fix. It no longer prints `"success":true` and
  then exits 1.
- The progress lines show only the steps that ran, and stop at a failed step.
- A project whose only store is `cleo.db` is recognised as having data and gets
  its structural repairs. The upgrade no longer reports "No data found. Run
  cleo init" there.
- `cleo upgrade --help` says that it updates project and global data, and that
  the CLI itself is updated with `cleo self-update`.
