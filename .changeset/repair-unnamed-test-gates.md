---
id: repair-unnamed-test-gates
tasks: [T15785]
kind: fix
summary: "Give an unnamed acceptance gate a REQ-ID without discarding its history."
---

Use `cleo req replace T123 AC4 --gate '{"req":"HOOK-01","kind":"test","command":"node","args":["--test","test/hook.test.ts"],"env":{"AGENTMBX_DEV":"1"},"expect":"pass","description":"Check the hook"}'` to repair an unnamed gate. Names such as AC4 are reserved for selecting criteria. Use the assigned REQ-ID for later replacements. Run the corrected gate again to record fresh evidence.
