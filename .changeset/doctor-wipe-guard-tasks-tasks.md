---
id: doctor-wipe-guard-tasks-tasks
tasks: [T14858]
kind: fix
summary: "cleo doctor no longer raises a false WIPE ALERT on stores whose tasks live in tasks_tasks"
---

The tasks wipe guard counted only the legacy tasks table, which is empty on every store migrated to the consolidated cleo.db, so any such project that had backups read as wiped (seen on cleo-nexus with 139 tasks present). It now counts tasks_tasks and the legacy table and takes the larger count. The WIPE ALERT still fires when both are empty and a backup exists.
