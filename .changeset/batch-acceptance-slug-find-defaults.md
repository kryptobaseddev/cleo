---
id: batch-acceptance-slug-find-defaults
tasks: [T14929]
kind: feat
summary: "add-batch accepts pipe-separated acceptance, docs add --apply-suggested takes the suggested slug, and cleo find searches open tasks by default"
---

`cleo add-batch` accepts each task's `acceptance` as a JSON array or as one pipe-separated string, split the same way `cleo add --acceptance "AC1|AC2"` splits it. `cleo docs add --apply-suggested` uses the naming rule's suggested slug instead of refusing with E_DOC_NAME_RULE, and the refusal's fix names the flag. `cleo find` now leaves out done, cancelled and archived tasks unless `--all` (every status and every match) or `--status` is given; a bare task id still resolves in any status, equal scores rank the most recently updated task first, and an empty result says how many terminal tasks matched.
