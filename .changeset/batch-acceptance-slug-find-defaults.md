---
id: batch-acceptance-slug-find-defaults
tasks: [T14929]
kind: feat
summary: "add-batch accepts pipe-separated acceptance, docs add --apply-suggested takes the suggested slug, and cleo find searches open tasks by default"
---

`cleo add-batch` accepts each task's `acceptance` as a JSON array or as one pipe-separated string, split the same way `cleo add --acceptance "AC1|AC2"` splits it. `cleo docs add --apply-suggested` uses the naming rule's suggested slug instead of refusing with E_DOC_NAME_RULE, and the refusal's fix is the same `cleo docs add` command with `--apply-suggested`. `cleo find` now leaves out done and cancelled tasks unless `--all` (every status and every match) is given. An explicit `--status`, an `--exact` title lookup (dedupe) and a bare task id see every status, and `--include-archive` still returns archived rows. Equal scores rank the most recently updated task first, and the output says how many done, cancelled or archived matches were hidden.
