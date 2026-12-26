---
id: unowned-claims
tasks: [T14926]
kind: feat
summary: "Tasks claimed by an agent offline past a threshold surface as unowned in cleo briefing and cleo resume, and cleo unclaim --unowned releases them all for reassignment in one audited command"
---

A claim names a session, not a living agent. When the agent behind it goes
offline, its claims strand their tasks: mail to it only queues, and a new
spawn is refused with `E_TASK_CLAIMED`.

- A claim is unowned once its holder shows no sign of life (session activity,
  lease renewal or session end) for 60 minutes, or `CLEO_UNOWNED_AFTER_MINUTES`.
- `cleo briefing` carries `unownedClaims` and a `W_UNOWNED_CLAIMS` warning;
  `cleo resume` carries `unowned` with the release command.
- `cleo unclaim --unowned` releases every unowned claim (or the named task's),
  audited as `task_claim_force_release`, and prints the `cleo orchestrate spawn`
  command for each. `--dry-run` lists them; `--offline-minutes` sets the threshold.
