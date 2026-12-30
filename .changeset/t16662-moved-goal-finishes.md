---
id: t16662-moved-goal-finishes
tasks: [T16662]
kind: fix
summary: "A goal that was set with /goal and continued with `cleo goal resume`, or drafted with `cleo goal draft`, can be finished in a project where files in `.cleo` are new or changed. Until now each such file counted as a change in a protected path, and the goal never passed. For goals that already have this protection `cleo goal resume` names the line and the way to repair it."
---
