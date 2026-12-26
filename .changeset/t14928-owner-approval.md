---
id: t14928-owner-approval
tasks: [T14928]
kind: feat
summary: "cleo config owner-approve lets the owner sign one approval for a task and gate list that a lead session redeems per task"
---

`CLEO_OWNER_OVERRIDE=1` counts only in the owner's own terminal, so a lead
driving a batch had to stop and ask the owner to run every override. The owner
now signs ONE approval instead:

    cleo config owner-approve --tasks T1,T2 --gates qaPassed,documented --expires 7d --reason "<why>"

It goes through the same owner check as `cleo release authorize` (terminal,
`--owner-auth` session password, enrolled owner key), is signed with the
enrolled key, and is kept in `.cleo/owner-approvals.json` and the global store.

- A lead redeems it per task with
  `CLEO_OWNER_APPROVAL=<id> cleo verify <task> --gate <gate> --evidence "<atoms>"`.
  The gate is recorded as an owner override whose reason names the approval;
  critical gates still need hard evidence (T9245).
- A task or gate outside the approval, an expired or hand-edited approval, and
  an unbound session are refused.
- Every grant, redemption and refusal is appended to
  `.cleo/audit/owner-approvals.jsonl`; a redeemed gate is also written to
  `.cleo/audit/force-bypass.jsonl`. Redemptions do not count toward the
  per-session override cap: the signed list bounds them.
- `--list` shows each approval as active, expired or tampered.
