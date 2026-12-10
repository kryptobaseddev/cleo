---
id: agentmbx-reissue-followup
tasks: [T14811]
kind: fix
summary: "agentmbx adapter: a receipt_token_reissued flag counts only on a duplicate:true answer; a reissue that prints no token keeps the cached one; a busy (exit 5) retry keeps the old token"
---

Follow-up to the AgentMBX 0.5.62 adapter. `receipt_token_reissued` swaps the cached receipt token only when the retry succeeds with `duplicate: true`; a retry that exits 5 (busy) leaves the old token, which still works; and a reissue that carries no `receipt_token` returns the token the client holds instead of null.
