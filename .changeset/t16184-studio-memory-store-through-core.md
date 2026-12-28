---
id: t16184-studio-memory-store-through-core
tasks: [T16184]
kind: fix
summary: decisions, learnings and patterns stored in Studio get the same links, duplicate rules and refusals as from the command line
---

The Studio routes for decisions, learnings and patterns wrote their rows with raw SQL, so an entry stored there had no links, no quality score and a rule for duplicates of its own. They now call the same core operations as `cleo memory store` and `cleo memory decision-store`.

An entry goes to the project Studio shows, also when the server was started with another project in `CLEO_DIR`. No session or agent is credited, because the person in the browser is not the session that started the server. The reply for a learning or pattern also carries `originLinks`.

Core's refusals reach the page with a matching HTTP status: 404 for a decision that names an unknown task or epic, 422 for a malformed id or a learning core turns down. New decisions get core's ids (`D001`) and are recorded as made by an agent, as on the command line, until they are verified. A project without a store still answers 503. An older store is migrated when the first entry is stored, because core opens it.
