---
id: t16145-severity-refusal
tasks: [T16145]
kind: fix
summary: A refused --severity now says what to do instead
---

`cleo add` and `cleo update` sign a severity, and only a lead or worker that `cleo orchestrate` started has a key for that. Any other agent got "no registered ancestor root" with no way out. The refusal now says to leave out `--severity`, use `--priority`, and who can set the severity later. The task reference no longer tells agents to file bugs with `--severity`.
