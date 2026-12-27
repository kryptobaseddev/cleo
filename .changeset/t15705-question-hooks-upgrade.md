---
id: t15705-question-hooks-upgrade
tasks: [T15705]
kind: fix
summary: Install the Claude question hooks on init and upgrade, so a recovered lead sees a waiting owner question.
---

A project set up with v2026.12.19 never got the hooks that record when Claude Code is waiting for the owner's answer, and neither did a freshly initialised one, so another lead read the wait as unknown. `cleo init`, `cleo upgrade` and `cleo doctor heavy-command-hook --fix` now add them to the project's `.claude/settings.local.json`, once, beside your own hooks. A settings file that cannot be read is reported and left as it was. The doctor reports missing question hooks, and `cleo session board --lead --crash-checkpoint` names the command that installs them; the wait itself stays unknown. Open questions of a crashed Claude Code lead can stay unknown until `cleo doctor heavy-command-hook --fix` or `cleo upgrade` has run in this project, so run one of them once in every project you already have; the briefing says so where it is needed.
