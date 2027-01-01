---
id: t16755-dead-agentmbx-launcher
tasks: [T16755]
kind: fix
summary: After a switch of Node, cleo login nexus sets AgentMBX up again, and on Windows it names the agents to restart and the command that undoes the set-up
---

The AgentMBX command names the Node and the CLEO of the day it was set up. When one of them was deleted, the sign-in took the command for an install that works. It now sets AgentMBX up again from the present CLEO, with the same question as the first time, and says so only after the command and its background service answered. Messages and keys stay. A command that works is left as it is. One that CLEO did not set up, one beside another install, and one whose service still runs are also left, and the sign-in names the command that repairs it. One that found another Node by itself is linked as usual, and the sign-in warns that it may not start again after the computer restarts.
