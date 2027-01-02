---
id: t16858-goal-of-another-project
tasks: [T16858]
kind: fix
summary: A goal of another project is never shown as the goal or the next step of a plan
---

When a plan named another project on this computer and a goal there, `cleo focus`, `cleo briefing` and `cleo plan` gave that goal as the current one, with a command to continue it, and its first open criterion as the next step. The next step could also be that of a save which an agent of another project had sent here. An agent that followed this worked in the wrong project. They now say apart which goal the plan names in which project, without a command: `elsewhere` in `plans.current`, and `goalElsewhere` in `cleo plan` in place of `goalMissing`. The next step comes from this project.

A next step taken from a save now says how old the save is, and after more than a day to check first whether it is done.
