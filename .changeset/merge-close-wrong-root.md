---
id: merge-close-wrong-root
tasks: [T14711]
kind: fix
summary: "the merge sweep refuses, posting nothing, unless the repository gh targets is the store's own, and reports a task this store does not hold as a mapping note instead of a failing cleo/merge-close status"
---

A merge sweep run against the wrong CLEO root judged another project's PRs
and set a failing `cleo/merge-close` status on every one ("T3684 is not a
task in this store").

- Every merge-sweep `gh` call runs without `GH_REPO` or `GH_HOST`, so `gh`
  targets the repository of the checkout it runs in.
- Before reading any PR, the sweep refuses (`swept: false` with the reason; no
  status, comment or record) when the checkout `gh` runs in carries a
  different tracked project id (`.cleo/project.json`, legacy
  `.cleo/project-id`), or when `gh repo view` from it names a repository other
  than the store's own `origin` remote, or either cannot be resolved. A
  checkout with no tracked id of its own (a declared `evidence.gitRoot`, or a
  store that is the parent of its checkout) still sweeps; there both remotes
  come from that checkout, so the remote check adds nothing.
- `cleo merge train` holds a PR whose `Closes:`/`Refs:` names a task the
  store does not hold, as it holds a waiting or refused one.
- A `Closes:`/`Refs:` line naming a task the store does not hold is a mapping
  note: the held tasks' status posts as before with the note appended. When no
  named task is held, no verdict is posted (`state: "unmapped"`), and a status
  this store posted earlier on that PR is superseded by a neutral `pending`
  one. A merged PR's outcome for such a task is `action: "unmapped"`, with no
  refusal comment.
- The posted-status check reads every page of the head's statuses, so a head
  with more than one page of contexts is no longer re-posted every sweep.
