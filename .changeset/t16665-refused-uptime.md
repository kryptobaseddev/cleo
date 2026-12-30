---
id: t16665-refused-uptime
tasks: [T16665]
kind: fix
summary: cleo briefing works in a sandbox that refuses the uptime of the machine
---

In the sandbox of Codex on macOS, `cleo briefing` ended with "uv_uptime returned EPERM". A refused uptime is now an unknown boot time: no job, session or scheduled pass is called gone or silent because of it, and the crash report names the gap.
