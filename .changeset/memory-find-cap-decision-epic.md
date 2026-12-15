---
id: memory-find-cap-decision-epic
tasks: [T14930]
kind: feat
summary: "cleo memory find ranks and caps broad-term results with a truncation notice; cleo memory decision-find accepts --epic"
---

`cleo memory find` merged the project brain, the docs store, the main brain and
lessons, each read up to `--limit`, so a broad term came back several limits
long in source order. The merged hits are now ranked by how many query words
their title holds (each source's own order breaks ties) and cut to `--limit`.
When hits were cut, the result carries `truncated: { shown, matched, notice }`
and `total` is the matched count; `--limit 0` still returns every match.

`cleo memory decision-find --epic <id>` keeps only decisions linked to that
epic (`context_epic_id`) or to a task under it (`context_task_id` in its
subtree), with or without a query. An unknown epic is refused with
`E_NOT_FOUND`.
