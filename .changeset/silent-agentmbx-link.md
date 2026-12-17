---
id: silent-agentmbx-link
tasks: [T15015]
kind: feat
summary: "A host signed in to Cleo Nexus links AgentMBX by itself, with no second sign-in, and says so when it cannot"
---

A host whose `cleo login` predates the AgentMBX handoff (T14917) had AgentMBX unlinked and
no agents in the hub. CLEO now repairs it without an owner command or a browser: on
`cleo login`, on `cleo doctor --fix`, and in a detached child of any `cleo` call (at most
once an hour), it links the AgentMBX account with a minted Nexus assertion when
`cloud.account` is empty, then enrols the host on the Nexus API origin
(`POST /v1/host/enrolments` with the device credential) and runs
`agentmbx nexus link --enrolment <id> --api-url <origin>`. The account step runs against the
production Nexus only, which is the key set agentmbx-cloud trusts; a Nexus without
device-credential enrolments yet is skipped with a warning. Every skipped or failed step is a
warning with its repair (`cleo doctor --fix`) in `cleo login`, `cleo cloud status`
(`W_AGENTMBX_NOT_LINKED`) and `cleo doctor` (check `agentmbx_link`).
