---
id: worktree-list-fast-store-proof
tasks: [T15016]
kind: fix
summary: "cleo worktree list reads each worktree's pnpm store without one lstat per store file, and reads commit times and merge state in one git call each"
---

`cleo worktree list --json` took 20-32 s on a repo with dozens of worktrees.
About 18 s of it went to the disposal proof of done-task worktrees: proving
each 2 GB `.pnpm-store` called lstat on every one of its ~56k files. The
proof now takes entry types from the directory read itself, which never
follows a symlink, so it accepts and refuses exactly what it did before.
Commit times and merge state for every worktree come from one `git log`
and one `git rev-list`, not one call of each per worktree. The listing's
output is unchanged.
