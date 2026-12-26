---
id: task-waiting-on
tasks: [T14921]
kind: feat
summary: "Tasks record what they wait on (--waiting-on owner|person|pr|lab|ci) and cleo resume groups the board by it; cleo add and update warn when a title starts with a registered agent name"
---

Work titled by the agent lane that runs it ("codex-2: fix the importer")
hid under its goal epic, and what a task waited on lived only in prose.

- `cleo add --waiting-on <owner|person|pr|lab|ci>` and `cleo update
  --waiting-on <value|none>` store a new `waiting_on` task column
  (forward-only migration; NULL for every existing row).
- `cleo resume` carries each task's `waitingOn` and a summary group per
  value (count and up to 20 ids); a task waiting on `owner` is classed
  waiting-on-owner.
- `cleo add` and `cleo update` warn (never refuse) when a title starts with
  a registered agent id or name (`W_AGENT_NAME_IN_TITLE` on update).
