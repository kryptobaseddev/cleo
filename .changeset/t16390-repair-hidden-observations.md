---
id: t16390-repair-hidden-observations
tasks: [T16390]
kind: feat
summary: "cleo doctor knowledge --links repairs observations hidden behind a replacement that is missing or loops"
---

`cleo doctor knowledge` already lists such observations. You choose what becomes of each:

```
cleo doctor knowledge --scope project --links "O-1=restore,O-2=end,O-3=O-9"
```

- `restore` brings the row back, `end` keeps it hidden with an end date, and an id names
  the current observation that replaces it. CLEO never chooses for you.
- This is a preview. Add `--fix --actor <name>` to apply. It names every row it changes, with
  the values before and after, and changes all of them or none.
- A row whose replacement exists is refused, so a valid replacement is never undone. If that
  replacement is itself broken, repair it first.
- `cleo memory supersede-rollback <receipt>` takes the repair back. A row that was changed again
  since stays as it is; the command then fails and names it. The receipt lies in `.cleo/backups/brain-supersede` of the
  project where you ran the repair, also for the global store.
- With cloud sync, a replacement can be missing only because it has not arrived yet. The doctor
  and the preview say so; `cleo cloud status` shows whether sync is behind. While received
  changes still wait on this device, `restore` for a missing replacement is refused unless you
  add `--confirm-missing`.
- In the global store, another device may show a row as current when its replacement is missing
  and it has no end date. `end` hides it there too.
