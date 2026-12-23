-- T15597: who recorded a decision, on `brain_decisions` (consolidated PROJECT store, `drizzle-cleo-project` lineage).
--
-- `recorder_session_id` is the CLEO session bound to the call that stored the
-- decision (NULL when the call was unbound; never derived from another session).
-- `recorder_agent_id` is that call's CLEO_AGENT_ID (NULL when unset). The agent
-- id is a same-user convention, not an attestation: any process of the same user
-- can set it, until per-agent keys exist (T15383).
--
-- Additive only: two NULL-able columns, no existing row changes. They sync with
-- the row; the migration runner regenerates the capture triggers.
--
-- @task T15597

ALTER TABLE `brain_decisions` ADD COLUMN `recorder_session_id` text;
--> statement-breakpoint
ALTER TABLE `brain_decisions` ADD COLUMN `recorder_agent_id` text;
