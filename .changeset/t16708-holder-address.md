---
id: t16708-holder-address
tasks: [T16708]
kind: fix
summary: A claim by an agent with a bare name is announced to the agents on the task
---

The notice is signed and needs the holder as name@host. CLEO now asks AgentMBX for the address of a bare name. The name must be a mailbox registered for the project on this computer, and the conversation that made the claim must hold it now. A claim that came over a server gets no address, because it may be from another computer. Otherwise there is no notice, as before, and the claim itself is not affected.
