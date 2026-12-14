---
id: add-keeps-every-acceptance
tasks: [T14809]
kind: fix
summary: "cleo add and cleo update keep every repeated --acceptance value and refuse a stray positional argument instead of ignoring it"
---

The argument parser kept only the last value of a repeated string flag and ignored extra positional words, so a second criterion was dropped without a word. `cleo add` and `cleo update` now join every `--acceptance` value (both `--acceptance x` and `--acceptance=x`), and an extra positional argument is refused with E_VALIDATION_FAILED naming it.
