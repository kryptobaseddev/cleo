---
id: t16067-local-usage-metrics
tasks: [T16067]
kind: feat
summary: Local usage metrics record version, OS family and a duration class, drop the install id, and can be deleted.
---

After `cleo diagnostics enable` each command adds one row on this machine: command, CLEO version, OS family, duration class, exit code and error code. The install id is no longer created, and ids stored so far are removed. `cleo diagnostics delete` removes every recorded event, and events older than 90 days are dropped when new ones are written. Nothing is sent.
