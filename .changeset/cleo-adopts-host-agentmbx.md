---
id: cleo-adopts-host-agentmbx
tasks: [T14980]
kind: feat
summary: "cleo adopts the host's one agentmbx install in its tested range ^0.5.67 (cleo upgrade agentmbx) and embeds agentmbx doctor --json in cleo doctor"
---

CLEO finds the host's one agentmbx install through `agentmbx version --json`
and checks it against the tested range `^0.5.67` (ADR-100, D11258).

`cleo upgrade agentmbx` adopts it: an install in range gets `agentmbx setup
--yes` and then `agentmbx doctor --json`; an npm install below the range is
upgraded in place under its own npm prefix first. A single binary or a git
checkout below the range is reported with how to upgrade it, a newer install
is left alone, and a host without agentmbx gets the install command. CLEO never
installs a second copy, and `--dry-run` prints the plan.

`cleo doctor` (and `cleo doctor agentmbx`) reports the install against the
range and embeds the `agentmbx.doctor/v1` document as reported. It never edits
mailbox state and only displays a check's `fix_command`, and an exit with no
document is an error. An agentmbx older than 0.5.67 has neither JSON contract:
CLEO reads its `--version` and finds the install from the realpath of the
agentmbx command (npm prefix, mise shim, the setup launcher, single binary or
git checkout), so an npm install below the range is still upgraded in place.
Uninstalling cleo leaves the agentmbx store, keys and registrations in place.
