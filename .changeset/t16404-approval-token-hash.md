---
id: t16404-approval-token-hash
tasks: [T16404]
kind: fix
summary: "a playbook approval stores only the hash of its token, and an approval from another computer no longer continues a run"
---

- The approval row and the receipt of a resume hold the hash of the approval
  token. Existing rows are changed once, when the store is next opened. The
  hash is not accepted as a token.
- `cleo orchestrate pending` still shows the owner the token of a gate this
  computer asked for. A gate of another computer is shown without one.
- Only the computer that asked for a gate can approve it and continue the run.
  `cleo playbook resume` refuses an approval that arrived by sync, or that was
  given before this version, with `E_APPROVAL_NOT_LOCAL`. The owner confirms it
  with `cleo orchestrate approve <resumeToken>` on the computer that runs the
  playbook.
- A run whose bindings changed after the approval, for example by a sync, does
  not continue: `E_PLAYBOOK_RESUME_BLOCKED`. Start a new run.
- An old gate or an old receipt is cleared by its id:
  `cleo orchestrate reject <approvalId> --reason "..."`.
