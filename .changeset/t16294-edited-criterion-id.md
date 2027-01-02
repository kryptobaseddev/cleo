---
id: t16294-edited-criterion-id
tasks: [T16294]
kind: fix
summary: sync keeps every acceptance criterion when an edited one frees its id for a new one
---

Editing an acceptance criterion gives it a new id, but the change CLEO sends names
only the new text. When a later criterion was added with the old text, it took the
freed id, and a device that applied both refused the second one. Every device now
derives the edited criterion's id again, also when it replays its own changes, and
a criterion that an earlier version left under its old id gives it up. When one
edit gives a criterion the text another one had, each change now goes out for its
own criterion; before, one of the two was sent as deleted.
