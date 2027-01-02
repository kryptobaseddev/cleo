---
id: t16869-worker-limits
tasks: [T16869]
kind: feat
summary: "Background workers have a dollar limit and a time limit, and their real cost is kept."
---

`cleo sentient workers on` now needs `--max-usd`: what one worker may use, by Claude Code's own
estimate. `--max-minutes` (default 30) ends a worker that runs too long, with everything it started, also
when the daemon or the terminal that started it is gone. What a worker leaves behind is ended within about a minute. A worker ended by a limit is not started
again by itself. `cleo sentient workers status` shows what the workers of the last 24 hours cost; a
missing figure reads "unknown", never 0. `cleo sentient workers off --now` also ends the running
workers and names them. Only claude-code can be used, as only its cost can be limited.
