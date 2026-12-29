---
id: t16064-issue-public-text
tasks: [T16064]
kind: fix
summary: cleo issue no longer puts your install path in the public issue, and works outside a CLEO project.
---

The issue names only the kind of installation (npm, Homebrew, mise or other), home folders in the title and text become `~`, and the complete text is printed before it is sent. The space after `[Bug]:` in the title is back.
