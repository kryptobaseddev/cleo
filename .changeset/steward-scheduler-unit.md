---
id: steward-scheduler-unit
tasks: [T14750]
kind: feat
summary: "cleo init and cleo upgrade install and re-pin a per-machine launchd or systemd unit that runs cleo maintain every six hours"
---

`cleo init` and `cleo upgrade` now install, idempotently, one scheduler unit
per machine that runs `cleo maintain`: a LaunchAgent on macOS
(`io.cleocode.maintain`), a systemd user service and timer on Linux
(`cleo-maintain.timer`, `Persistent=true`). The unit pins the absolute node
binary and CLI entry of the running CLI, and a later init or upgrade re-pins
them when they changed (nvm, fnm, a moved install). Windows gets the Task
Scheduler steps in the result and in `docs/guide/install.md`.

- The outcome is returned as `stewardUnit` and recorded per machine; a machine
  where no unit could be installed is shown in `cleo briefing` as
  `W_STEWARD_UNIT` with the fix, never skipped silently.
- `cleo maintain --uninstall-unit` removes the unit and records the opt-out,
  which later inits and upgrades respect; `cleo maintain --install-unit`
  reinstalls it.
- Only a global install (the CLI package under `npm root -g`, `pnpm root -g`,
  the node prefix as with Homebrew, nvm or mise, or Volta, and outside the
  CLEO worktrees dir and any CLEO source checkout) running with the real
  `HOME` installs or re-pins the unit; a worktree build or sandbox `HOME`
  reports `skipped`. CI jobs and `CLEO_STEWARD_UNIT_DISABLE=1` skip it too.
  Refusals are recorded; a refused real install shows as
  `W_STEWARD_UNIT not-installed` in the briefing.
- `W_STEWARD_UNIT stale-path` in the briefing names a pinned node or CLI that
  no longer exists; `maintain.log` rotates past 5 MB.
- No CLI lifecycle event runs consolidation.
