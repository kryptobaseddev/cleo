---
id: t16115-akb-pilot-contract
tasks: [T16115]
kind: chore
summary: "brain.backend has a type and an off-by-default setting for the AKB memory pilot"
---

Types for a second memory backend, and the setting that would name it. It is off by
default and no command reads memory through it. A config that cannot be read counts
as sqlite and is reported, without its path or content, instead of being taken as unset.
