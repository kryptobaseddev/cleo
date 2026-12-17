# CLEO plugin for Orca

Open **CLEO Tasks** in Orca 1.4.309 or later. The panel follows an exact local
workspace ID. When Orca cannot establish focus, use the workspace selector.
Choosing a workspace manually pauses follow mode. Turn **Follow Orca focus** back on to resume.
Remote workspaces and duplicate identifiers are blocked.

## Views

- **Portfolio** joins the CLEO registry to Orca projects by local path. Counts
  populate in the background. A dash means data is unavailable. Add to Orca
  imports a registered local project after checking its path again. Open in Orca
  selects the unique local checkout for an existing project.
- **Epics** shows a paginated task tree. Select a task to inspect acceptance
  criteria, verification gates and worker claims in **Task**. Select an epic
  and choose **Show waves** to see dependency order and blockers.
- **Agents** shows current agents and local history. Resume checks the session,
  workspace and branch again before asking Orca to reopen a stopped session.

The status bar counts dependency-ready tasks and blocked tasks. Its attention
count covers agents waiting or blocked in the focused workspace. It excludes
Nexus approvals and evidence reviews. Agent notifications describe terminal
activity only. CLEO owns verification and completion.

## Actions and access

**Start**, **Add note**, **Block**, **Complete**, **Verify**, **Dispatch if ready**
and **Adopt worktree** request a new CLEO
terminal. Close the previous dispatch terminal before starting another action.
An opened terminal confirms only the launch request. Check its output for the
result. Block and Complete require confirmation. Completion checks evidence and
skips integration, but may prune a worktree that CLEO verifies is safe to remove.
The plugin never types into a running terminal. Dispatch requires an
Orca terminal context. Adoption is limited to a matching task branch.

**Sync card** updates the bound local Orca worktree's comment and status and
sets a PR when CLEO has one unambiguous implemented PR. Enabling **syncCards**
also applies these updates on agent transitions. This replaces existing
comments and statuses. Automatic sync defaults to off.

The worker reads CLEO JSON via an executable on PATH or an absolute **cleoPath**.
Terminal actions require a shell-safe path. Two CLI reads may run concurrently.
Refresh clears cached results. No database is opened by the plugin.

The plugin contributes AgentMBX and Nexus MCP servers. A launch hook can supply
a cached task ID and mailbox name for a bound worktree. It preserves existing
identities and never supplies a CLEO session. History, terminal, launch,
notification, agent, workspace and settings capabilities require Orca approval.
The worker runs with the local account's privileges.

## Loading it (owner decision)

Orca refuses to load a plugin that runs code until its owner approves the exact access. That
approval is the owner's step; nothing in this repository performs it.

```sh
orca plugin validate packages/adapters/orca-plugin --json   # offline manifest check
orca plugin inspect  packages/adapters/orca-plugin --json   # contributions, access, content hash
orca plugin dev load packages/adapters/orca-plugin --json   # exits 3 and prints the approval fingerprint
orca plugin dev load packages/adapters/orca-plugin --approve <fingerprint> --json
orca plugin open local.cleo --panel tasks
```

Approve only the fingerprint Orca prints for this folder. An approved development folder runs
later edits to its files without asking again, and new capabilities or commands need a new
approval. `orca plugin dev unload packages/adapters/orca-plugin` removes it.

## Packaging

The plugin is this folder: `orca-plugin.json`, `src/`, this README. Orca loads the `.ts` and
`.tsx` files as written, so there is no build step, no bundle and no `node_modules`; that is also
why the folder imports nothing from the CLEO workspace packages and checks every envelope itself.
`.orca/` holds typings Orca generates for your installed version and is not committed.

It lives in `packages/adapters` because it is host integration for one agent environment, and it
is not part of the `@cleocode/adapters` npm package. Loading it today means loading this folder
from a checkout. Publishing it to an Orca catalog is a separate owner decision.

## Developer checks

Type-check the plugin against the committed Orca 1.4.309 snapshot. Run the
two adapter Vitest files individually, then validate the manifest and render
the panel scenarios with Orca. Use a disposable plugin copy for the Orca test
entry so the host-only test runtime stays outside Vitest discovery.

```sh
p=packages/adapters/orca-plugin
cleo run --wait --class build -- pnpm exec tsc -p "$p"
for name in orca-plugin orca-plugin-panel; do
  cleo run --wait --class test -- pnpm --filter @cleocode/adapters exec vitest run "src/__tests__/$name.test.ts"
done
orca plugin validate "$p"
cleo run --wait --class test -- orca plugin check "$p"
node "$p/src/portfolio.check.ts"
scratch=$(mktemp -d)
cp -R "$p" "$scratch/cleo"
echo "import './src/agents.check.ts';" > "$scratch/cleo/entry.test.ts"
cleo run --wait --class test -- orca plugin test "$scratch/cleo"
```
