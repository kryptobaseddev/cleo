---
id: t16024-launcher-parent
tasks: [T16024]
kind: fix
summary: "The installed cleo lets a lead or worker that calls it directly keep writing while ps hangs or fails. Its launcher now tells the CLI which process called it."
---

The CLI uses that value only for its own launcher and only when ps cannot read it, then removes it from its environment. A second copy of the conversation is still refused. So is a lead whose harness keeps a shell between itself and cleo, until ps answers.

`cleo resume` and `cleo session board --lead` now count unsaved work after they have read the store, so a large store no longer makes them say that it could not be checked.
