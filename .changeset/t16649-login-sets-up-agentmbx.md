---
id: t16649-login-sets-up-agentmbx
tasks: [T16649]
kind: feat
summary: cleo login nexus sets up the AgentMBX that comes with CLEO, so a new computer has mail and tools for its agents without another command
---

It runs once, on a computer without AgentMBX, and makes no owner key, so no system dialog or passphrase appears. It listens on this computer only and announces nothing in the local network. A terminal is asked first. An AgentMBX that is already there, also outside the PATH, is left as it is. The sign-in names the agents to restart, and a failed set-up only warns, with the next step.
