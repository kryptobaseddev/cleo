---
id: t15316-launchpad-status
tasks: [T15316]
kind: feat
summary: "`cleo launchpad status` says whether CLEO on this computer is new, in use or legacy, what it knows about the account, and the next question with the command behind each answer."
---

The answer comes from local files only: it asks nothing, writes nothing and uses no network. A stored sign-in is reported as `unknown` until CLEO keeps a server receipt. `cleo launchpad later` holds the question back for 7 days. A mark that an older version left in the home names the previous version. The first use of a new version is not recognised.
