---
id: login-files-stay-out-of-snapshots
tasks: [T16873]
kind: fix
summary: "A cloud snapshot or portable bundle no longer takes login files: the agent directory login, the daemon token, reviewer secrets, .env files and audit keys in copied folders, old config copies, and any small file whose content is a login. They stay on the computer, push and status name them, and a restore does not place one that an older snapshot holds. Judging by content is a help, no guarantee: files over 64 KB and document texts are not judged. Only a login in a file that a restore needs, such as config.json, stops the copy."
---
