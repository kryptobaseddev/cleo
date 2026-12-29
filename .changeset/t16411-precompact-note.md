---
id: t16411-precompact-note
tasks: [T16411]
kind: fix
summary: the pre-compact hook is gone, the briefing keeps the notes of the open session, and safestop --commit is refused
---

- CLEO installs no pre-compact hook any more. It waited for a `.current-session` file that nothing writes, and had it run, it would have ended a session whose agent goes on in the same conversation. Its other call, `cleo memory precompact-flush`, had nothing to flush from a new process. After a compaction, `cleo resume` and `cleo briefing` carry the state.
- Removed with it from `@cleocode/adapters`: `installProviderHookTemplates`, `getProviderHookTemplatePath`, `getSharedHookCorePath` and their types. The command `cleo memory precompact-flush` stays. The host manifests of Claude Code and OpenCode no longer declare `pre-compact`.
- `cleo briefing` shows the three newest notes agents wrote on your own open session as `sessionNotes`, marked as historical text written by an agent. A note takes at most 200 bytes and a cut one ends in `…`, with the command that prints them in full. The default size limit keeps the field: only a briefing that still does not fit after its root records are shortened drops it. Without notes there is no field.
- `cleo safestop --commit` is refused by name. It was accepted and did nothing. The shell version ran `git add -A` and `git commit --no-verify` on the whole working tree. Commit your files with git instead.

Copies of the hook installed earlier stay in the project (`.claude/hooks`, `.cursor/hooks`, `.opencode/plugins`). They still find no `.current-session`, do nothing but log a line, and can be deleted.
