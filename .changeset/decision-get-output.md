---
id: decision-get-output
tasks: [T16154]
kind: fix
summary: "Show decision status, replacement and recorder fields to agents and SDK clients"
---

Agents can check whether a decision still applies and follow a replacement in the same store.
The response describes which session and agent recorded the decision, including when either ID is missing.
