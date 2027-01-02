---
id: t16351-mail-route
tasks: [T16351]
kind: fix
summary: cleo mbx, mail and message name the way to AgentMBX
---

These words are no CLEO commands, and the CLI answered with look-alikes such as `cleo map`. It now names what works: the mbx tools of the harness, or `agentmbx send` in a shell. The help of `cleo agent` no longer promises messaging, and the help of `cleo agentmbx` says that it only checks the installation.
