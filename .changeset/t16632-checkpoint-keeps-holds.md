---
id: t16632-checkpoint-keeps-holds
tasks: [T16632]
kind: fix
summary: A new lead checkpoint never retires a STOP or HOLD; only cleo session directive retire with a reason does
---

- A checkpoint used to retire every STOP and HOLD on its task that it did not repeat word for word, and said so only in its reply. Now each one stands beside it until `cleo session directive retire <id> --reason "<why>"`. That command also takes a hold a checkpoint carries (`T123#4.2`). What older checkpoints retired stays retired.
- For a hold that names the owner or a decision, the reason must name the owner or the decision that ends it. Otherwise the command is refused with the text of the hold.
- `--retire-handoff` and `cleo session directive replace` need `--reason`. `--retire-handoff` is refused, with the text, while the handoff carries a STOP or HOLD.
- `cleo resume` shows the holds that name the owner or a decision before all others.
- The save reply lists the holds that still stand beside the checkpoint under `keptHolds`. `retiredHolds` is gone from it.
