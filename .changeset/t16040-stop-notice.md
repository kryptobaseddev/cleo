---
id: t16040-stop-notice
tasks: [T16040]
kind: fix
summary: The stop notice of a supervised server names the job, not its command line
---

When a supervised server is stopped, the note on its task now names the job id, the reason and the log, not the command. Before, a returning lead could read the command of a server on hold in that note. Notes already written stay as they are. With `--human`, `cleo session job remove` prints the hold instead of "[object Object]", and `cleo session board --lead --crash-checkpoint` shows each hold and how to lift it.
