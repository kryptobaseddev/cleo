---
id: t16458-end-dates-for-replaced-observations
tasks: [T16458]
kind: feat
summary: "cleo doctor knowledge gives replaced observations their missing end date"
---

An older observation can have a replacement but no end date. It is hidden on this device, but
another device may show it as current. `cleo doctor knowledge` now counts and lists such rows
in the project and the global store. One command repairs them all:

```
cleo doctor knowledge --scope global --links "all=end-date"
```

- This is a preview. Add `--fix --actor <name>` to apply, and undo it with
  `cleo memory supersede-rollback <receipt>`.
- Each row gets the date its replacement was created, or its own if later. Two devices write
  the same date, so it does no harm when both repair at once.
- A row whose replacement is missing or loops, or whose dates cannot be read, is not changed.
