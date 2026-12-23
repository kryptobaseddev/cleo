---
id: lead-live-queue-drift
tasks: [T15590]
kind: fix
summary: "Withhold a saved lead action if another pull request has changed in the declared queue, even when the target revision is still open."
---

Use `cleo session board --lead --prs` or `cleo_session_board` with `lead=true`
and `prs=true`. Reconcile the current queue before saving another action.
Offline reads still show historical evidence.
