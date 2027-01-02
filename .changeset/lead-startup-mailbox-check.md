---
id: lead-startup-mailbox-check
tasks: [T15782]
kind: fix
summary: "Tell returning leads when Cleo skipped the mailbox identity check at startup."
---

The lead SessionStart greeting now names the skipped `mbx_whoami` check,
including when project evidence is unavailable. A lead checks its current
mailbox before claiming or registering one, even if an earlier startup
message suggested it was unbound.
