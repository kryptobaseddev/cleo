---
id: plain-note-keeps-lead-handoff
tasks: [T15639]
kind: fix
summary: "A plain cleo update --note no longer hides a task's saved lead handoff"
---

The handoff is stored as a note, and every reader accepted it only while it was
the newest one, so any later note made the next action and its blockers
disappear from the lead board and `cleo resume`. Readers now take the newest
handoff that was not retired and show later notes beside it. A handoff whose
evidence changed is labelled `drifted` instead of hidden. Only a new checkpoint
or the new `--retire-handoff` flag changes it, and the update result says
whether the handoff was saved, kept, replaced or retired.

A HOLD or STOP outranks the saved action, whether it was saved in the checkpoint's own note or
blockers or written later on any open root, even within the same second. The lead board, `cleo resume` and the briefing then report `handoffState: held`, quote the
hold first and keep it visible until a new checkpoint or a retirement clears it.
