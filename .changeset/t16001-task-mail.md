---
id: t16001-task-mail
tasks: [T16001]
kind: fix
summary: Include visible AgentMBX updates beyond the first ten tasks on recovery boards
---

The board checks mail in batches of up to ten tasks. On timeout, busy store or invalid reply it keeps earlier results and reports how many tasks still need a check. If the mailbox denies access, it discards earlier mail results for the page.
