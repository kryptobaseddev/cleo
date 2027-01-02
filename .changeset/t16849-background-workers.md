---
id: t16849-background-workers
tasks: [T16849]
kind: fix
summary: "The background runner now really starts workers, but only after you switch it on with an adapter and a limit."
---

Until now the sentient daemon prepared a worker, never started one, and counted the task as done.
It now starts real Claude Code workers, at most one per tick, and follows them to their
end. This is off by default. `cleo sentient workers on --adapter <name> --limit <number> --max-usd <dollars> --epic <id>`
turns it on for the tasks below one epic (`--all` for every ready task), `cleo sentient workers off`
turns it off, and `cleo sentient workers status` shows what runs and what is left out. At most ten
workers start in 24 hours; `--per-day` sets another number. Tasks that wait for somebody are left
out, and a closed epic starts nothing. The same work is not paid for twice: a task whose worker
finished, failed the check or ended without a result is held until you ask for another try, and three
workers in a row without a result pause the runner. Changes to the daemon's state file by several
processes at once no longer get lost. On Linux a worker started from a service or a cron job no
longer dies at once because the systemd user bus is missing there. All `cleo sentient` commands now mean the project's
main checkout, also from a subfolder or a linked worktree, and refuse a folder outside every project.
