---
id: review-author-fallback-fetch-origin
tasks: [T14850]
kind: fix
summary: A task filed but never claimed no longer refuses every reviewer; cleo done --pr fetches origin once before merge-commit-missing
---

A reviewer recording a verdict on a task its author filed with `cleo add` but never
`cleo claim`ed (and whose PR commits carried no `Cleo-Session:` trailer) got
"T<id> has no recorded author", because `reviewAuthors` only read claims and trailers
and ignored the filer `cleo add` records. The verdict path now presumes the task's
assignee, else its filer (provenance, or the session on its `task_created` audit row),
only when no claim or trailer names an author, and records the presumption in
`authors.fallback`. The presumed author is still refused as reviewer, by session and by
agent id; a proven author is never replaced; dispatch and request routing stay strict.
A task with no author at all is still refused, and the error now names the exact
`cleo claim` command. `cleo add` also records the bound session's agent handle as the
filer when `CLEO_AGENT_ID` is unset.

`cleo done --pr N` right after `gh pr merge` blocked with `merge-commit-missing` because
the merge commit was not fetched yet. It now runs `git fetch origin` once and rechecks
before blocking; a failed fetch or a still-missing commit keeps the blocker.

