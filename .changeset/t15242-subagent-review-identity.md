---
id: t15242-subagent-review-identity
tasks: [T15242]
kind: fix
summary: Claude Code subagents record reviews under their own CLEO sessions, including when heavy commands are disabled or a parent session is inherited
---

An independent reviewer can use a reviewer-prefixed name without a dispatch secret. Dispatched and shadow reviews keep their identity and secret checks. When only a filer or assignee is known, CLEO returns `E_AUTHOR_UNPROVEN` and tells the implementer how to establish authorship. Verdicts and dispatches use the same identity comparison to prevent self-review.
