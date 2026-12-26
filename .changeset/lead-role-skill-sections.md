---
id: lead-role-skill-sections
tasks: [T15670]
kind: fix
summary: "no-hands lead prompts select role-relevant skill sections within 6,000 bytes"
---

Tier-1 lead prompts now embed complete named sections for mailbox setup,
parallel fan-out, convergence, PR review and handoff. They no longer receive
the first 6,000 characters of ct-cleo and ct-lead, which included signing-broker
internals while cutting off the lead's operating rules. Tier-2 prefix excerpts
are unchanged.
