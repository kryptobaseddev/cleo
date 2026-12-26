---
id: g11-nexus-key-org-binding
tasks: [T14903]
kind: fix
summary: cleo cloud listen trusts a Nexus relay key only for the org this host serves, on the live path too (G11)
---

The Nexus relay key set carries `org_id` / `org_slug` per key (`*` or absent = the deployment's shared key).
`getSenderKeyIds({ orgId })` drops keys bound to another org and `getSenderKeyBinding` resolves a signer's binding.
`cleo cloud listen` now builds one org-bound sender policy (`createNexusOrgSenderPolicy`): the handler's allowed key
list is org-filtered (or exactly the `--signer-key` pins), and the opened mail's signer is checked live with
`verifiedCloudSigner(row, orgCheck)`, which refuses another org's key and a per-org key on any host other than
`nexus-<org_slug>`. Pins do not bypass the org check (a pinned key Nexus publishes for another org is refused; an
unpublished pin is trusted; a key-set outage retries the mail). Relay-direct sender key ids get the org check too.
