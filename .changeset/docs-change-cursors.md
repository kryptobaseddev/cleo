---
id: docs-change-cursors
tasks: [T15961]
kind: feat
summary: "Resume project Docs and Pages changes with a body-free cursor"
---

Local Studio clients and agents can start with `GET /api/docs?project=PROJECT&changes=1` and append `&cursor=TOKEN` on later reads. The baseline marks the point to start reading. A delta reports the latest added, edited, renamed or removed heads since that point, including their version and content hash when available. Unchanged documents send no body. These are current differences, not a replay log. A busy store returns 503. Expired, unknown and wrong-project cursors return 410 and require a new authorized baseline and refresh.
