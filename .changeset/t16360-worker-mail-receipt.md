---
id: t16360-worker-mail-receipt
tasks: [T16360]
kind: fix
summary: A started worker has a mailbox of its own from the start, and the start receipt says whether mail reaches it
---

`cleo orchestrate spawn-execute` reported a worker as ready although no mailbox existed for it, so mail to its `agentId` was refused. Each worker now gets a mailbox name of its own, `<project alias>-t123`, and `<project alias>-t123-2` for a second worker of the same task. Its start text tells it to claim that name, and a start message from the lead opens the mailbox. The receipt has `workerMail`: the address with "registered, not claimed yet" once AgentMBX took the message, otherwise no address, the reason, and how to reach the worker instead. Mail never fails a start. `--lead-mbx` also accepts the full address of a mailbox on this machine, such as `cleocode-lead@macbook`; an address on another machine is refused and names this one.
