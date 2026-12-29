---
id: t16551-release-record
tasks: [T16551]
kind: feat
summary: '`cleo release record <version> --data <JSON> [--live]` stores what any project needs to run a release and to undo it, also when it publishes no package: live version, targets, commit, build file, approval, smoke result, restart, rollback, data checks, follow-ups and own fields. A release can only be recorded as live with its rollback, or the reason why there is none. `cleo resume` and the lead board show the live release and its open follow-ups, and `cleo release rollback` returns the recorded command.'
---
