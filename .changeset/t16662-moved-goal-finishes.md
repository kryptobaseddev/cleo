---
id: t16662-moved-goal-finishes
tasks: [T16662]
kind: fix
summary: "A goal set with /goal and continued with `cleo goal resume` can be finished in a project where files in `.cleo` are new or changed. Until now such a file counted as a change in a protected path, and the goal never passed."
---
