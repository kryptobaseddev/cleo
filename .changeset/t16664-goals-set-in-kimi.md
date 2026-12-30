---
id: t16664-goals-set-in-kimi
tasks: [T16664]
kind: feat
summary: Goals set with /goal in Kimi are found and stored like those of Claude Code and Codex
---

`cleo goal status --open`, `cleo resume` and `cleo briefing` show a goal set with `/goal` in Kimi with its text, state, reason of a stop, limits, usage and last turn. No hook is needed: the first CLEO command of any session of the project stores it, and it stays when the Kimi session ends or its files are gone.

CLEO only reads the goal lines of Kimi's session files and changes nothing in them. A session that wrote nothing for a week and was never read is left out, as with Claude Code. What cannot be read is named under `notRead`, beside every other goal.
