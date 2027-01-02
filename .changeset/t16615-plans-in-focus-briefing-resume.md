---
id: t16615-plans-in-focus-briefing-resume
tasks: [T16615]
kind: feat
summary: Focus, briefing and resume name the open plans
---

`cleo focus` names the current plans of a task, and `cleo briefing` and `cleo resume` name the open plans of the project, under `plans`. Each plan has one line with its title, owner task, state and the command that opens it. A plan that waits for the owner says so and comes first: it is `proposed`, or its task waits on the owner or has an open owner question.

At most three lines are shown. `count` gives the total and `read` the command that lists every plan. In a full view, plan lines give way to the goal, the holds and the saved action.
