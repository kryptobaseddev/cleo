---
id: t16875-restore-names-what-stays
tasks: [T16875]
kind: feat
summary: "`cleo cloud restore` names every table whose rows in the snapshot it did not take over, with the reason."
---

The answer has `leftOut`: table, number of rows and reason, work first. Before, such tables were left empty on a new computer without a word. Goals and saved records are in no snapshot made since v2026.12.34, so it cannot name them.
