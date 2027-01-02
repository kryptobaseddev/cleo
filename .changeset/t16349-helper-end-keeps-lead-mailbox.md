---
id: t16349-helper-end-keeps-lead-mailbox
tasks: [T16349]
kind: fix
summary: "'cleo session end' releases only a mailbox on record for that session: the one in its lead record or with its agent name. A helper that ends its own session in a lead's conversation no longer releases the lead's mailbox, and is no longer refused because of it."
---
