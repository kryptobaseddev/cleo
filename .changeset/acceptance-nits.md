---
id: acceptance-nits
tasks: [T14813]
kind: fix
summary: "cleo add and update keep an --acceptance value that starts with -- and add a repeated identical value once"
---

Follow-up to the T14809 review. A value that begins with `--` but is not a bare flag name (for example `--acceptance "--files only the named files"`) is kept as a criterion on `cleo add` and `cleo update`; a bare `--name` or `--name=value` still starts the next flag. A repeated identical `--acceptance` value counts once, in the order first given. `cleo update` gains a command-level test for repeated and stray arguments.
