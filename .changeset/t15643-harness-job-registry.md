---
id: t15643-harness-job-registry
tasks: [T15643]
kind: feat
summary: "Show registered harness jobs with their target, owner, state and re-arm command on resume, and redact more credentials from stored commands."
prs: [3513]
---

`cleo session job add` accepts `--kind`, `--owner`, `--target`, `--host` and
`--remote-id`. Jobs with a task or PR target appear under `harnessJobs` in
`cleo resume` and on the lead board, which marks the ones that need a manual
re-arm. CLEO never runs the command.

Stored job commands redact the value of any variable, option or header named like
a credential, such as `DB_PASS`, `--client-secret` or `X-Auth-Token`. Plain `$VAR`
and `$(...)` references stay as written. Audit text redaction is unchanged.
