---
id: redact-raw-at-doc-order
tasks: [T14808]
kind: fix
summary: "redactSecrets leaves no tail of a URL password that contains a raw @; the worktree command doc comment lists preserve-reports and publish separately"
---

`redactSecrets` now treats everything before the last @ of a URL authority as credentials, so a password with a raw @ no longer leaks its tail into a push-failure message. A path that contains @ is left alone. The doc comment of `cleo worktree` no longer splits the preserve-reports entry around the publish entry.
