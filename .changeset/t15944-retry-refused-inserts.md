---
id: t15944-retry-refused-inserts
tasks: [T15944]
kind: feat
summary: cleo cloud conflicts retry restores rows a sync refused
---

`cleo cloud conflicts retry` applies again the inserts a guard refused, from the change still kept in the store, with their original identity and time, so nothing new is synced. It is a dry run unless `--apply` is given; then it writes a backup first, shows row and conflict counts before and after, and closes a conflict only once its row is read back. An insert that is still refused changes nothing and stays listed. Project store only.
