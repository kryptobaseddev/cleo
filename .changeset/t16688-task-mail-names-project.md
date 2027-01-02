---
id: t16688-task-mail-names-project
tasks: [T16688]
kind: fix
summary: Notices about a task reach the agents working on it again with AgentMBX 0.5.115 or newer, and a refused one is shown
---

AgentMBX asks for the project of a task address since 0.5.115, and CLEO did not name it, so every notice was refused and only a log line said so. CLEO now names the project. When a notice still fails, the answer of the command carries the warning W_TASK_NOTICE_FAILED with the reason, and the command itself succeeds. When nobody works on the task, nothing is reported.
