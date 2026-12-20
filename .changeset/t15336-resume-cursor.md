---
id: t15336-resume-cursor
tasks: [T15336]
kind: fix
summary: If a task moves between pages, cleo resume and cleo_session_board now return E_CURSOR_STALE. Restart without the task cursor to avoid skipping or repeating work. Older task cursors also require a restart.
---
