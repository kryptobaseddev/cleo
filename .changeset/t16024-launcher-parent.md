---
id: t16024-launcher-parent
tasks: [T16024]
kind: fix
summary: "The installed cleo lets the lead and its workers keep writing while ps hangs or fails. Its launcher now tells the CLI which process called it."
---

The CLI uses that value only for its own launcher and only when ps cannot read it, then removes it from its environment. A second copy of the conversation is still refused.
