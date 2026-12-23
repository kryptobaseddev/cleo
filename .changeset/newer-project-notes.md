---
id: newer-project-notes
tasks: [T15593]
kind: fix
summary: "Warn returning agents when another project root has a later note than the saved continuation."
---

The startup preview lists the affected roots in `newerRootTaskIds`. Older
free-form instructions yield to a reminder to check `cleo session board --lead`
or `cleo_session_board` with `lead=true`. Both the original note and the
other sources stay available. A timestamp alone never grants authority.
