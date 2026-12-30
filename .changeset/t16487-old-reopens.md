---
id: t16487-old-reopens
tasks: [T16487]
kind: feat
summary: "Cloud status names old-style reopens that sync will refuse, before they are applied."
---

A task reopened before v2026.12.25 may have been written as a plain update.
Sync refuses that reopen and the evidence written after it. `cleo cloud
conflicts` now lists such tasks while their changes still wait, received or
unsent, and `cleo cloud status` warns about them. Nothing is lost: refused
values stay in the conflict records.
