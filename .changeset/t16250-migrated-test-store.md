---
id: t16250-migrated-test-store
tasks: [T16250]
kind: test
summary: Tests start from a copy of one migrated store instead of migrating a new one each time
---

Every test that needs a project store ran all migrations for it. The two-device sync tests ran the older task migrations with sync capture on, which took about 10 seconds per device. No change for users.
