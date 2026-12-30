---
id: t16087-row-author
tasks: [T16087]
kind: feat
summary: "the upload reader takes the owner of a row from its insert"
---

- The reader for the first readable upload takes the owner of a
  `portable-personal` row from the replica that inserted it. It took every
  replica that changed the row before.
- A row whose insert is not known is counted and stays on the device.
