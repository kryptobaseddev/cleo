---
id: t16849-background-workers
tasks: [T16849]
kind: fix
summary: "The background runner now really starts workers, but only after you switch it on with an adapter and a limit."
---

Until now the sentient daemon prepared a worker, never started one, and counted the task as done.
It now starts real Claude Code or Codex workers, at most one per tick, and follows them to their
end. This is off by default. `cleo sentient workers on --adapter <name> --limit <number> --epic <id>`
turns it on for the tasks of one epic (`--all` for every ready task), `cleo sentient workers off` turns it off, and `cleo sentient workers status` shows what runs.
On Linux a worker started from a service or a cron job no longer dies at once because the systemd
user bus is missing there. A task whose worker ended without a result is held until you ask for another try, so the same
work is not paid for twice.
