---
id: find-next-summary-rows
tasks: [T15079]
kind: perf
summary: "cleo find, cleo next and cleo current read only the task columns they use"
---

`cleo next` ranked every task from whole rows, reading and JSON-parsing each
task's description, notes, acceptance, files and verification, none of which
the ranking reads. It now reads summary rows.

`cleo find` read every task whole before matching. It now reads summary rows
plus only the text its search scores (`description`, or `notes` with
`--field notes`), and reads whole records only for the rows it prints, so
their `_withheld` sizes are unchanged; `--verbose` and `--fields` reuse those
records instead of reading each row again. `--include-archive` still reads
whole rows.

`cleo current` (and every reader of the focus pointer) reads the pointed
task's status column instead of loading and parsing the whole task.
