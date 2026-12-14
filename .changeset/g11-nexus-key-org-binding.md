---
id: g11-nexus-key-org-binding
tasks: [T14903]
kind: fix
summary: cleo cloud listen trusts a Nexus relay key only for the org this host serves (G11)
---

The Nexus relay key set now carries `org_id` / `org_slug` per key (`*` or absent = the deployment's shared key).
`getSenderKeyIds({ orgId })` drops keys bound to another org, `getSenderKeyBinding` resolves a signer's binding, and
`verifiedCloudSigner(row, orgCheck)` refuses another org's key and a per-org key on any host other than
`nexus-<org_slug>`. A malformed or duplicated binding trusts nobody. Without an org the old behaviour is unchanged.
