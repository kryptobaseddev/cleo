---
id: t16896-link-weight
tasks: [T16896]
kind: fix
summary: "cleo memory find no longer lets linked memories push better matches down. Links are followed by weight, and a dropped link leads nowhere."
---

A memory that is only linked to a hit counted as much as the best match, however
weak the link was, and a link that learning had dropped still counted. Linked
memories now come after all matches, the strongest link first, at most five for
one hit. Measured with 148 real searches: the entry that was opened next stands
higher in 12 of them and lower in 2.
