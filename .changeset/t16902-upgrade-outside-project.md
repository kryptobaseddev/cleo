---
id: t16902-upgrade-outside-project
tasks: [T16902, T16897]
kind: fix
summary: "cleo upgrade runs the global part outside a project, its envelope agrees with its exit code, it recognises a project whose store is cleo.db, and it no longer deletes old task files or dates cancelled tasks as completed."
---

- Outside a CLEO project, `cleo upgrade` upgrades the global data (global
  config, orchestrator record, global schemas, agent registry, core skills),
  names the directory it searched, says that a project is upgraded from inside
  it, and exits 0. It leaves AgentMBX alone there. A flag that needs a project
  (`--name`, `--detect`, `--map-codebase`, `--track-cleo-files`,
  `--github-templates`, `--no-auto-migrate`, `--migrate-hierarchy-defaults`,
  `--clear-false-completed-at`) is refused by name.
- A failed `cleo upgrade` or `cleo upgrade --diagnose` prints a failure
  envelope (`E_UPGRADE_FAILED`, `E_UPGRADE_DIAGNOSE_FAILED`) with the failed
  step's message and fix; in human format the actions and backups are listed
  too. It no longer prints `"success":true` and then exits 1.
- The progress lines show only the steps that ran, and stop at a failed step.
  A run that fails before its maintenance step installs neither the steward
  unit nor AgentMBX.
- A `.cleo` directory that cannot be read is an error that names it.
- A project whose only store is `cleo.db` is recognised as having data, gets
  its structural repairs, and `cleo upgrade --diagnose` checks it. The upgrade
  no longer reports "No data found. Run cleo init" there.
- Old task files (`todo.json`, `todo-archive.json`, `sessions.json`) are never
  deleted. The upgrade names them and says whether the store holds every entry
  id of theirs; with an empty store it migrates them, and reports an error when
  the entries do not reach `cleo.db` (for example while
  `CLEO_DISABLE_EXODUS_ON_OPEN` is set). Beside a `cleo.db` they no longer
  count as a pending storage migration in `cleo doctor` or `cleo self-update`.
- Before a structural repair changes a row, the store is backed up and the
  backup is named. Without a backup of the store itself no repair writes.
- The completion-time repair no longer dates cancelled tasks. A done task
  without a completion time gets the time of its last change.
  `cleo upgrade --clear-false-completed-at` clears the completion time an
  older upgrade stamped on cancelled tasks; preview it with `--dry-run`. Its
  backup is kept from rotation, its result lists each cleared task with the
  time it held, and it fails when it cannot back up first.
- `cleo upgrade --help` says that it updates project and global data, and that
  the CLI itself is updated with `cleo self-update`.
- Showing or checking the task id sequence (`cleo admin sequence`) no longer
  renames the legacy `.sequence` files or writes the store; `cleo upgrade`
  takes them over and renames them to `.migrated`, as before.
