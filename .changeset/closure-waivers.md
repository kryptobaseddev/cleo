---
id: closure-waivers
tasks: [T14812]
kind: feat
summary: "cleo verify --waive records an approved, audited closure waiver for pr-unverified and ac-mapping-needed; cleo complete --waive-ac takes --approved-by"
---

`cleo verify <id> --waive <pr-unverified|ac-mapping-needed> --approved-by <name> --reason "<20+ characters>"` settles the two blockers no evidence can clear (a PR merged before CI existed; criteria on a cancelled task or a merged head with no recordable review verdict). It records who approved it, why and when in `verification.closedByWaiver`, `.cleo/audit/closure-waiver.jsonl`, the task audit log (`verify.waiver`) and a task note, and `cleo verify`, `cleo show` and `cleo done --plan` list it. The waiver is scoped to one task and one gate: no other gate is relaxed, there is no global switch, and `project-context.json` is never touched. `waiver:<id>` is its own evidence atom and counts toward no gate, so it never stands in for `implemented`. `cleo complete --waive-ac` also takes `--approved-by`, recorded in `ac-waiver.jsonl`.

A waiver is accepted only for a blocker the task has (its done plan lists it) and not from the recording agent itself. A pr-unverified waiver replaces only the PR evidence: red or unfinished merged CI, a required gate recorded as failed and a failed typed gate still refuse completion. The task update is written first and the audit rows after it; a concurrent duplicate returns the first waiver.
