---
id: lead-startup-evidence
tasks: [T15635]
kind: fix
summary: "Keep PR root links, historical blockers and the local Orca lookup on passive lead startup."
---

The host preserves the original board evidence before a model responds.
A linked revision must point to a separate resolved root. The host only
accepts the standard read-only worker lookup, and a malformed optional
lookup cannot hide other evidence. A saved hold never grants a transfer.
