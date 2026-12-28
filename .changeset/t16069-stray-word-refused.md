---
id: t16069-stray-word-refused
tasks: [T16069]
kind: fix
summary: A command given a word it does not read now refuses it instead of ignoring it and running.
---

`cleo maintain status` ran the whole memory consolidation. Every command now refuses an extra word with `E_UNEXPECTED_ARGUMENT` (an unknown subcommand keeps `E_UNKNOWN_COMMAND`) before the startup work, so no store is opened. A value after a switch, such as `--yes false`, is refused too. `show`, `done`, `memory fetch`, `export-tasks`, `run` and `hook run` still take several words, and `export-tasks T1 T2` now exports every named task instead of only the first.
