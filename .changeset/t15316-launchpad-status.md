---
id: t15316-launchpad-status
tasks: [T15316]
kind: feat
summary: "`cleo launchpad status` says whether CLEO on this computer is new, updated or legacy, what it knows about the account, and the next question with the command behind each answer."
---

The answer comes from local files only: it asks nothing, writes nothing and uses no network. A stored sign-in is reported as `unknown` until CLEO keeps a server receipt. `cleo launchpad later` holds the question back for 7 days. The per-version mark of the startup clean-up now also names the previous version, and is no longer written in CI.
