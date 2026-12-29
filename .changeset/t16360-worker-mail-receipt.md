---
id: t16360-worker-mail-receipt
tasks: [T16360]
kind: fix
summary: The start receipt says whether a worker can be reached by mail, and --lead-mbx takes a full address
---

`cleo orchestrate spawn-execute` reported a worker as ready although no mailbox existed for it, so mail to its `agentId` was refused. The receipt now has `workerMail`: no address until one exists, the reason, and how to reach the worker instead. `--lead-mbx` also accepts the full address of a mailbox on this machine, such as `cleocode-lead@macbook`; an address on another machine is refused and names this one.
