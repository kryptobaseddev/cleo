---
id: t15622-later-test-verdict
tasks: [T15622]
kind: fix
summary: 'A task merged before CI kept per-file test results closes without a local run although its test file changed since: a reviewer who is not an author accepts the newer test with cleo review verdict --commit --files, and its green run on main then proves the typed test gate. The waiting reason prints that command.'
---
