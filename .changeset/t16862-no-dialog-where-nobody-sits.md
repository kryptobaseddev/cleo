---
id: t16862-no-dialog-where-nobody-sits
tasks: [T16862]
kind: feat
summary: An agent no longer stops at a question dialog in a session where nobody sits
---

An open question dialog stops an agent until somebody answers. In Claude Code, CLEO now keeps a dialog closed when no person typed or answered in that session for 30 minutes. An approved plan counts, too. Mail, task notifications and messages of other agents do not count as a person. `CLEO_ASK_PERSON_MINUTES` sets another limit, and `CLEO_ASK_ENFORCE=off` turns this off.

- The question is stored, and the agent goes on with other work. What the question is about stays undone until it is answered. When the question could not be stored, the agent is told so plainly.
- The stored question is shown once at the next prompt of a person in that session, and stays in `cleo briefing` until it is answered.
- `cleo ask` says with the stored question whether to open a dialog: `dialog.open` is `open`, `skip` or `unknown`, with the reason and the next step.
- Where CLEO cannot tell whether a person is there, it says so, and a dialog opens as before.
- What a dialog returns after it closed by itself is never recorded as the owner's answer. After a refused dialog no relayed answer counts until the owner answered one.
- Only a clear no of CLEO keeps a dialog closed. When the hook is missing, crashes, gets no input or takes longer than about ten seconds, the dialog opens, and the person and the agent read that the question may not be stored. Where nobody sits it stays closed at that time limit, too, also while a store is locked. A subagent's dialog stays closed.

Run `cleo upgrade` in a project to get the new hooks.
