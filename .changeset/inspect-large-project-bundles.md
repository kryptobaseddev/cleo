---
id: inspect-large-project-bundles
tasks: [T15965]
kind: fix
summary: "Inspect large portable backups without loading the whole archive into memory."
---

Backup inspection now streams the archive and reports how many projects, sections, files and databases the manifest lists. A matching manifest hash does not verify the contents of each file.
