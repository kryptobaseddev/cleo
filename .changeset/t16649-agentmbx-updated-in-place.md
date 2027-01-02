---
id: t16649-agentmbx-updated-in-place
tasks: [T16649, T16845]
kind: feat
summary: cleo upgrade and cleo login nexus now update an older global npm install of AgentMBX in place
prs: [4146]
---

Plain `cleo upgrade` does this without asking, except in CI and in a dry run. `cleo login nexus` asks first at a terminal. Mail, keys and signed policies stay. An AgentMBX from another installer is not changed; CLEO says how to update it.

The running AgentMBX daemon keeps its old version until it is restarted, and CLEO does not restart it. CLEO then names the step: restart the daemon (`launchctl kickstart -k gui/$(id -u)/com.agentmbx.daemon` on a Mac, `systemctl --user restart agentmbx` on Linux), then run `cleo upgrade agentmbx`. `cleo login nexus` links an existing AgentMBX also when it could not be updated.
