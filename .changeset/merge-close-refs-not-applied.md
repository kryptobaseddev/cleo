---
id: merge-close-refs-not-applied
tasks: [T14820]
kind: fix
summary: "merge-close no longer lets a Refs: binding hide a Closes: line of the same PR, and says how to close after a Refs-only PR"
---

`cleo done --from-merge` answered "PR #N was already applied" for a task whose PR used a
`Refs:` line, and counted that binding as applied for every later line of the same PR. Only
a closing row now counts for a `Closes:` line, a waiting or refused closure writes no row and
is judged again on the next sweep, and the `Refs:` answer says that `Refs:` lines bind and
never close and names the `cleo done <task> --satisfies` command that does.
