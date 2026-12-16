---
id: cleo-adopts-host-agentmbx
tasks: [T14980]
kind: feat
summary: "cleo depends on agentmbx ^0.5.67, adopts the host's one install (cleo upgrade agentmbx) and embeds agentmbx doctor --json in cleo doctor"
---

`@cleocode/cleo` now declares `agentmbx` in its tested range (`^0.5.67`) as a
regular dependency (ADR-100, D11258). CLEO finds the host's one install through
`agentmbx version --json`.

`cleo upgrade agentmbx` adopts it: an install in range gets `agentmbx setup
--yes` and then `agentmbx doctor --json`; an npm install below the range is
upgraded in place under its own npm prefix first. A single binary or a git
checkout below the range is reported with how to upgrade it, a newer install
is left alone, and a host without agentmbx gets the install command. CLEO never
installs a second copy, and `--dry-run` prints the plan.

`cleo doctor` (and `cleo doctor agentmbx`) reports the install against the
range and embeds the `agentmbx.doctor/v1` document as reported. It never edits
mailbox state and only displays a check's `fix_command`. An agentmbx older than
0.5.67 has neither JSON contract and is reported as needing an upgrade.
Uninstalling cleo leaves the agentmbx store, keys and registrations in place.
