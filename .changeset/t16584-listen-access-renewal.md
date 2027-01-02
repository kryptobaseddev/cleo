---
id: t16584-listen-access-renewal
tasks: [T16584]
kind: fix
summary: cleo cloud listen recovers from a stuck or refused access renewal and no longer uses an expired grant
prs: [4155]
---

This concerns a listener that reads from the relay directly. A renewal now ends after 15 seconds and is tried again with growing pauses of at most five minutes. During an outage a grant that is still valid stays in use; after a refusal it does not.
