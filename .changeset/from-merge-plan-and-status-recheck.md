---
id: from-merge-plan-and-status-recheck
tasks: [T14722]
kind: fix
summary: "cleo done --from-merge refuses --plan and names --dry-run; the merge-close status is re-posted when GitHub shows a different one"
---

- `cleo done --from-merge <pr|all> --plan` ignored `--plan` and ran the live
  sweep. It is now refused with `E_INVALID_INPUT` and the fix
  `cleo done --from-merge <pr|all> --dry-run`, the sweep's own preview.
- The pre-merge check skipped posting the `cleo/merge-close` status whenever
  its cached key matched, even after another store's sweep had overwritten
  the status on GitHub, so a wrong FAIL could stay on a PR head. When the
  cache matches, the sweep now reads the status GitHub holds and posts again
  when it differs.
