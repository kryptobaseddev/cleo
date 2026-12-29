---
id: t16632-checkpoint-keeps-holds
tasks: [T16632]
kind: fix
summary: A new lead checkpoint never retires a STOP or HOLD; only cleo session directive retire with a reason does
---

- A checkpoint used to retire every STOP and HOLD on its task that it did not repeat word for word, and said so only in its reply. Now each one stands beside it until `cleo session directive retire <id> --reason "<why>"`. That command also takes a hold a checkpoint carries (`T123#4.2`). What older checkpoints retired stays retired.
- `--retire-handoff` is refused, with the text, while the handoff carries a hold that names the owner.
- `cleo resume` shows the holds that name the owner before all others.
- The save reply no longer has `keep`: there is nothing to keep by hand.
