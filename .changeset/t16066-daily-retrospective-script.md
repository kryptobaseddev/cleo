---
id: t16066-daily-retrospective-script
tasks: [T16066]
kind: feat
summary: Maintainers can print a read-only daily report of what to make faster, more durable or easier for agents.
---

`node scripts/daily-retrospective.mjs [--date YYYY-MM-DD]` reads merged PRs, CI results, releases, tasks, field reports and doctor warnings. Every finding has a fixed key, and a source that cannot be read is named as not read.
