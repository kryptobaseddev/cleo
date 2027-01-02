---
id: scaffold-store-diagnostics
tasks: [T16939]
kind: fix
summary: Check both project database diagnostics against cleo.db
---

Project doctor keeps both diagnostic IDs and reports the same project store
for each. A retired file cannot pass the check. A directory or unreadable
store no longer prompts initialization.
