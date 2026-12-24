---
id: t15648-atomic-session-end
tasks: [T15648]
kind: fix
summary: "cleo session end now saves, releases, commits and reads back as one verified sequence, or names the step that failed and stays active"
---

`cleo session end` used to mark the session ended first and save its handoff
and debrief afterwards, so a failed save could still report `ended: true`.

- The note and next action are saved first. The handoff, debrief, status and
  claim release then commit in one transaction, and a separate process reads
  them back before `ended: true` is returned.
- The lead's AgentMBX mailbox and the project office seat are released before
  that commit. The mailbox is found from the session's own record, not the
  current environment, and counts as released only on a completed AgentMBX
  receipt for that exact mailbox and provider session. A co-use, detach-only,
  mismatched, pending or empty receipt fails the end.
- Any failed step returns an error with `failedStep` and a `fix`, and the
  session stays active. Rerunning finishes it, with the saved note kept and
  the mailbox released with a receipt. One that is merely gone by then stays
  `unresolved`, and each later end looks its AgentMBX receipt up by id.
- When the end is refused, Claude Code's `SessionEnd` hook now exits 2 with a
  visible `E_SESSION_NOT_ENDED` warning instead of exiting 0 silently.
- `cleo orchestrate handoff` reports an unconfirmed end as `ended: "unknown"`
  with the step to resume at.
- Ending a resumed session again stores the new note (it was dropped), and an
  end without a note keeps the earlier one.
- The result lists `claimsReleased`, `mailbox` and the registered jobs to
  `rearm`.
