---
id: t15889-renew-owner
tasks: [T15889]
kind: fix
summary: Explicit claim renewal requires the stored agent identity, even within one session
---

`cleo claim --renew` now refuses a different named agent in the same session
instead of transferring authorship. The refusal stays typed as `E_TASK_CLAIMED`
and tells the worker to coordinate or wait while the lease is live. After
expiry it offers the audited `cleo claim <id> --take-over` remedy. Release
behavior is unchanged, and renewal by the recorded agent preserves the original claim.
