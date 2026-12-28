---
id: t16184-studio-memory-store-through-core
tasks: [T16184]
kind: fix
summary: Studio stores and verifies memory entries as the command line does, and a repeated decision is linked to the task it names
---

The Studio routes for decisions, learnings and patterns wrote their rows with raw SQL, so an entry stored there had no links, no quality score and a rule for duplicates of its own. They now call the same core operations as `cleo memory store` and `cleo memory decision-store`.

Verifying in Studio uses the same core function as `cleo memory verify`, so it takes decisions with either form of id (`D001` or the older `D-…`). An unknown id answers 404, whatever its form.

Storing a decision again with a task or epic it did not have links the existing decision to it, from Studio and from the command line. It used to be dropped without a word. A task or epic the decision already has is never replaced, and the reply says what was linked in `originLinks`. A task you name is linked even with `brain.autoCapture` off. When another caller adds the task, or accepts the decision for another task than the one it keeps, the decision no longer names a single recorder.

An entry goes to the project Studio shows, also when the server was started with another project in `CLEO_DIR`. No session or agent is credited, because the person in the browser is not the session that started the server. The reply for a learning or pattern also carries `originLinks`.

Core's refusals reach the page with a matching HTTP status: 404 for a decision that names an unknown task or epic, 422 for a malformed id or a learning core turns down. New decisions get core's ids (`D001`) and are recorded as made by an agent, as on the command line, until they are verified. A project without a store still answers 503. An older store is migrated when the first entry is stored, because core opens it.
