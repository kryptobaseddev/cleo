---
id: t16138-handoff-echo
tasks: [T16138]
kind: fix
summary: A device that receives a synced session handoff no longer sends the session back as its own newer change
---

Applying a session handoff fills the session's handoff text through a local
trigger. A receiving device sealed that copy as a change of its own with a newer
clock, sent the text back to every device, and could restore a text the first
device had already emptied. The column is now declared as trigger-derived, so a
receiver never sends it.
