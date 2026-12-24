---
id: t15648-atomic-session-end
tasks: [T15648]
kind: fix
summary: "cleo session end now saves, releases, commits and reads back as one verified sequence, or names the step that failed and stays active"
---

`cleo session end` used to mark the session ended first and save its handoff
and debrief afterwards, so a failed save could still report `ended: true`.

- The handoff, debrief, status and claim release now commit in one transaction,
  and are read back over a new connection before `ended: true` is returned.
- The calling harness's AgentMBX mailbox and the project office seat are
  released before that commit. A mailbox that is still held fails the end.
- Any failed step returns an error with `failedStep` and a `fix`, and the
  session stays active. Rerunning finishes it, with the saved note kept.
- Ending a resumed session again stores the new note (it was dropped), and an
  end without a note keeps the earlier one.
- The result lists `claimsReleased`, `mailbox` and the registered jobs to
  `rearm`.
