---
id: system-tier-orchestrator
tasks: [T15166]
kind: feat
summary: "install and upgrade register the system-tier Cleo orchestrator once, and cleo orchestrator status shows it with the device, every registered project and the live sessions from any directory"
---

The owner's single Cleo orchestrator now has a record in the CLEO system tier,
`<cleoHome>/orchestrator.json`, outside every project. The npm postinstall
(`bootstrapGlobalCleo`) and `cleo upgrade` create it once under the name the owner
chose, `cleo` (D11286); later runs leave it byte-for-byte unchanged, and an
unreadable record is reported as a skipped step, never replaced, and never fails
the upgrade. `cleo orchestrator register --name <name>` records
the owner's chosen name. `cleo orchestrator status` reads only the global store
and lists the persona, this device, the project registry and the active
session rows from the cross-project session manifest (a never-ended session still
shows; AgentMBX-only agents are not seen yet). Spec: `cleo docs fetch cleo-orchestrator`.
