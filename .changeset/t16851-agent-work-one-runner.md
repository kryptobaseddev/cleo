---
id: t16851-agent-work-one-runner
tasks: [T16851]
kind: fix
summary: "cleo agent work --execute now really starts workers, through the one background runner and under its switch."
---

`cleo agent work <agent> --execute` never picked a task: it stopped when `cleo current` printed
anything, and it looked for the next task in the wrong place. It now runs the same background runner
as the sentient daemon. So it starts nothing until `cleo sentient workers on` allows it, and a loop
and a daemon together keep to one limit. `--epic` narrows what it works on, and `--adapter` only
checks which adapter is set. Without `--execute` it names the next ready task and starts nothing.
Ctrl-C ends the loop after the round under way; running workers go on.
