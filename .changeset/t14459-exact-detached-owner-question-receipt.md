---
id: t14459-exact-detached-owner-question-receipt
tasks: [T14459]
kind: fix
summary: "detached owner question answers require an exact signed receipt from the enrolled project owner, without claiming a native provider response"
---

`cleo ask relay <decisionId>` prepares an exact parked task question in a
verified orchestrator-admitted detached lead with exact live holder proof. A generic OWNER-signed
AgentMBX message is no longer sufficient for `--via mbx-owner`. The
structured signed answer, task decision and one-use receipt commit together;
matching retry returns the prior result without reapplying the answer.
Interactive and unknown provider contexts remain unsupported by this detached
route; other adapters need explicit verified detached admission evidence. Existing local owner answers and matched native hooks remain separate.
