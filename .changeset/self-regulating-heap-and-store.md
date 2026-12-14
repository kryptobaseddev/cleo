---
id: self-regulating-heap-and-store
tasks: [T14856]
kind: fix
summary: cleo sizes its heap from the machine, reports heap pressure as a typed error instead of exit 134, flags bloated stores in doctor, and can archive old session payloads reversibly
---

No agent needs `CLEO_MAX_OLD_SPACE_MB` any more. `bin/cleo.js` now picks the
V8 old-space cap from the host (`bin/heap-cap.js`): a quarter of total RAM,
between 1536 MB (the old fixed default, so no host gets less than before) and
4096 MB, shrinking toward free RAM under real pressure but never below the
floor. The variable still works as an optional override.

A CLI child that still aborts is reported as an `E_CLI_ABORTED` JSON envelope
with exit 1 and a next step, not a re-raised SIGABRT / exit 134. An unfiltered
session read that would not fit the remaining heap is refused up front with a
typed `E_HEAP_PRESSURE` error (`resources/heap-guard.ts`), measured with
`octet_length` so the check never loads the payloads.

`cleo doctor` gains a `store_size` check (file size, session and handoff-entry
payload bytes, how much is archivable). `cleo session archive` moves old ended
sessions' debrief and handoff payloads to `.cleo/archive/session-payloads/*.jsonl`
(fsynced before any row changes; no row is deleted, write-once handoff entries
are untouched; `--dry-run`, `--older-than-days`, `--keep`, `--vacuum`) and
`cleo session archive-restore <file>` puts them back. On axiom-app that is
777 MB of debriefs.

Test forks now drop inherited CLEO_* identity variables (`vitest.env-sanitize.ts`
from `vitest.setup.ts`): a shell's `CLEO_AGENT_ID`/`CLEO_SESSION_ID` had bound
every local test to a live session and hidden 13 CI failures on PR #3110.
