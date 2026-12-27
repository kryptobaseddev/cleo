---
id: t15967-remote-caller-checks
tasks: [T15967]
kind: fix
summary: Tighten remote caller checks
---

Every remote mutation over cleo-rpc needs a verified mutation grant. Cleo Nexus already requests one for each mutation, so no client change is needed.
