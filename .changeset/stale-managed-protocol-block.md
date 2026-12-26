---
id: stale-managed-protocol-block
tasks: [T15040]
kind: fix
summary: "cleo doctor flags a stale CAAMP-managed protocol block in a project AGENTS.md or CLAUDE.md, and cleo doctor --fix refreshes it"
---

A project AGENTS.md or CLAUDE.md can carry an embedded copy of the CLEO protocol
(`CAAMP:SOURCE` stamps). Once a stamped source changes or no longer exists, for
example a block embedded on another machine, the copy is an older protocol
version that agents load beside the current global one: axiom-app shipped
protocol 2.7.0 next to the global 2.37.0. `checkInjection` now hashes every
stamped source and reports such a block as `injection_health` (also in the
default `cleo doctor` list) with the fix `cleo doctor --fix`, whose existing
fixer refreshes it the way `cleo upgrade` does: `@path` references for a
git-tracked file, a fresh embedded delivery for an untracked one.
