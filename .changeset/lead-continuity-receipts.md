---
id: lead-continuity-receipts
tasks: [T15651, T15664, T15640]
kind: fix
summary: "Append ordered task notes together, validate handoffs before ending a session and verify lead mailbox releases."
---

Repeat `--note` or `--notes` on `cleo update`, or pass a JSON array in
`notes`. Each entry stays separate and the batch appends in one update.
A checkpoint still takes one action.

Session end refuses ambiguous flags and continuation lists that would
silently lose instructions. The handoff and its optional Markdown view
include the recorded claims, ordered steps and holds. If the export fails
after the end succeeded, the error retains the end receipt.

An orchestrated handoff checks the predecessor's saved note and next
action before spawning the successor. If the session ended but the
instructions cannot be verified, the receipt tells the caller where
to recover them without repeating session end.

Lead cleanup checks the mailbox holder before requesting release. A
replacement holder, an unavailable lookup or a detach-only reply keeps
the recovery record for a later check.
