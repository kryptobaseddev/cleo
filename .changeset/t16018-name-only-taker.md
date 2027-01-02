---
id: t16018-name-only-taker
tasks: [T16018]
kind: fix
summary: 'On a store written by 2026.12.19, a plain shell that gives only the lead''s agent name no longer takes the session from a lead that still runs in another process: it is refused with that process id. With no other recorded process alive it gets the session, as before.'
---
