---
id: t16577-save-command
tasks: [T16577]
kind: feat
summary: cleo save keeps the whole present state of any agent in one step, from an argument or stdin, without a session
---

`cleo save "<text>"` or a pipe (`cleo save -`) stores the state and answers with its id and the command that prints it. `cleo save --list` shows the current state of every agent, `--history` the replaced ones too. A JSON object with `text`, `task` and `parts` also puts parts into other projects.
