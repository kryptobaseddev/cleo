---
id: t16238-gate-stage
tasks: [T16238]
kind: fix
summary: Reject unknown lifecycle gate stages before creating a task or pipeline.
---

Gate pass and fail now return an input error with a valid example such as
`research-review`. Invalid stage prefixes leave no placeholder task and
the error omits database statements and parameters.
