---
id: t16652-goals-set-in-codex
tasks: [T16652]
kind: feat
summary: Goals set with /goal in Codex are found and stored like those of Claude Code
---

`cleo goal status --open`, `cleo resume` and `cleo briefing` show a goal set with `/goal` in Codex with its full text, state, token limit, usage and last turn. No hook and no trust in Codex is needed: the first CLEO command of any session of the project stores it, so it stays when the Codex session ends or its files are gone.

CLEO reads a private copy of Codex's databases and changes nothing in its files or settings. It follows `sqlite_home`, which Orca uses to share one place among several accounts. When the databases cannot be read, the list says so under `notRead` and still shows every other goal.

A goal that was only typed as normal text has no record in Codex and is not found.
