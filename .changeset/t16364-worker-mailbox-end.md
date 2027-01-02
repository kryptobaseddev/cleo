---
id: t16364-worker-mailbox-end
tasks: [T16364]
kind: fix
summary: The mailbox of a finished worker is given back once, and its lead is told about unread mail in it
---

CLEO did not record which mailbox a worker had. After the worker's end nobody gave the mailbox back or looked at mail that arrived too late, and `cleo session end` of a worker could refuse its mailbox as unknown. The worker record now has `mailbox`, also for Orca workers. After the stored exit CLEO releases it with AgentMBX's lease proof, at most once; a lost answer is looked up by its receipt. A mailbox held by a session that nothing ties to the worker is left alone. `cleo orchestrate status` shows the outcome under `mailboxEnd`. Unread mail stays in the mailbox and the lead gets one message with the count and the command that moves it.
