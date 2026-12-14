---
id: named-reviewer-durable
tasks: [T14806]
kind: feat
summary: "cleo review request names a PR's reviewer durably; the merge train keeps waiting even if the Reviewer: line is edited away, and reads headings, bold, backticks, no-break spaces and trailing notes"
---

`cleo review request <pr> --task T#### --reviewer <agent>` stores the named reviewer on the task (audit action `review.request`); `--withdraw --reason` removes it again and is audited. The merge train unions the stored names with the PR body's `Reviewer:` lines and stores a body-named reviewer on its first execute run, so deleting or renaming the line cannot release the gate. The parser now reads `## Reviewer: x`, `**Reviewer:** x`, backticks, no-break spaces, a `## Reviewer` heading with the name below it, and drops a trailing note such as `(SQL only)` or ` - after CI`.
