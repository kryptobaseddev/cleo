---
id: t15880-unbound-mailbox
tasks: [T15880]
kind: fix
summary: Distinguish an unbound AgentMBX mailbox from an empty inbox on resume
---

A released lead mailbox keeps resume read-only. The lead board and resume give the authorized lead the observed name and epoch for manual recovery. Missing caller leases leave unread counts unknown.
