---
id: t16046-reference-source-safety
tasks: [T16046]
kind: fix
summary: "Briefing reports missing or damaged public instructions during optional AKB reference lookup"
---

With optional AKB reference lookup enabled, `cleo briefing inject` checks the
reader and reference data on each lookup. If either changes, the command can
still use the current public instructions in `CLEO-REFERENCE.md`.

If the requested public section is missing, unreadable, malformed or empty,
the command explains how to restore it and exits with an error, including
with `--field` or an adapter format. A project section with the same name
cannot replace it. Unrelated project sections and recovery commands stay
available.
