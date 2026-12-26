---
id: cleo-login-links-agentmbx
tasks: [T14917]
kind: feat
summary: "cleo login links AgentMBX to the same Cleo Nexus account, and cleo cloud fleet shows the AgentMBX fleet view"
---

`cleo login` is now the single sign-in for AgentMBX (AgentMBX D048). After a Cleo Nexus
sign-in with device credentials, CLEO reads this host's AgentMBX key
(`agentmbx login --print-host-jwk`), asks Cleo Nexus for a short-lived device assertion
bound to it (`POST /v1/devices/self/identity-assertion`, audience `agentmbx-cloud`), and
hands the assertion to `agentmbx login --from-cleo` on stdin, never in argv. The `cnx_d1_`
device credential goes to Cleo Nexus only. A failure there is a warning
(`W_AGENTMBX_LINK`) and the result's `agentmbx` field; it never fails the login. Without
agentmbx, or against a Nexus that does not issue the assertion yet, the step is skipped.
`cleo login --help` names AgentMBX, so plain `agentmbx login` defers to `cleo login`.

`cleo cloud fleet` shows the AgentMBX fleet view (sync contract 4): every device of the
account with its health and agents, as the AgentMBX cloud last sent it to this host.
