---
id: t16914-refused-queries
tasks: [T16914, T16913]
kind: fix
summary: "A dream knows which patterns exist before it builds new ones. A test now finds queries that the database refuses."
---

Pattern building asked for a column no store has, and the error was taken for
"there are no patterns". The model now sees the patterns that exist, and the
same lessons are not put to it again in every dream.

A new test runs a whole consolidation on a real store and fails on any query
that SQLite refuses. Four parts of consolidation had been dead for months
because such an error was swallowed.
