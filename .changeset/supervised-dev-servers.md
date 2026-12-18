---
id: supervised-dev-servers
tasks: [T15059]
kind: feat
summary: "cleo run --class server starts a dev server, watcher or browser under supervision: heap cap, idle and maximum lifetime, memory ceiling, and a stop when the worker's task or session ends"
---

On 2026-12-18 a worker's next-server grew to about 62 GB and drove swap to
97%, so CLEO refused every worker on every project until a lead killed it by
hand. Long-lived processes now have one governed path.

- `cleo run --class server -- <cmd>` registers the server as a background job
  (`cleo session job list`) and starts a detached supervisor, which runs it as
  its own process group with a RAM-derived `--max-old-space-size` in
  NODE_OPTIONS and its output in `.cleo/logs/servers/`.
- The supervisor stops the server (SIGTERM, then SIGKILL after 10 s) when its
  process tree goes over its memory ceiling (default a quarter of RAM, at least
  2 GiB, `--ceiling-mb`, never above half of RAM), after 30 min without output
  (`--idle-min`), after 240 min in total (`--ttl-min`), or when the agent
  process that started it exits. The stop is written to the log, noted on the
  owning task for its lead, and listed by `cleo session resume`.
- `cleo complete`, the merge sweep and `cleo session end` stop the servers
  their worker started.
- The spawn prompt, ct-task-executor and ct-orchestrator tell workers to start
  servers only this way, and `cleo run`'s refusal of a bare watch or dev
  command names it.
