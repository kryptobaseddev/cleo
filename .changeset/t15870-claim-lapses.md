---
id: t15870-claim-lapses
tasks: [T15870]
kind: fix
summary: cleo resume reports lapsed claims held by active sessions and gives the holder an exact renewal command
---

`cleo resume` now distinguishes a lapsed lease held by an active session from an
unverified holder, retains its linked open PR and review verdicts, and returns
`cleo claim <id> --renew` without offering a respawn. Renewal tests cover active,
pending, blocked and waiting work and prove that reviving a lapsed claim keeps
the original session, agent and claim timestamp.
