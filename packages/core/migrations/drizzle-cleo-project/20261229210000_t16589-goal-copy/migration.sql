-- T16589: the store keeps a full copy of a goal, so a deleted goal folder loses nothing.
--
-- This lineage runs before the one that created tasks_goal (T11377), so a new
-- store creates the table here first. The older migration then finds it.
CREATE TABLE IF NOT EXISTS `tasks_goal` (
  `idempotency_key` text PRIMARY KEY NOT NULL,
  `session_id` text,
  `agent_id` text,
  `parent_goal_id` text,
  `goal_kind` blob NOT NULL,
  `intent` text NOT NULL,
  `criteria` blob DEFAULT (jsonb('[]')) NOT NULL,
  `status` text DEFAULT 'active' NOT NULL,
  `turn_budget` integer NOT NULL,
  `turns_used` integer DEFAULT 0 NOT NULL,
  `paused_reason` text,
  `last_verdict` blob,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `tasks_goal` ADD COLUMN `title` text;
--> statement-breakpoint
ALTER TABLE `tasks_goal` ADD COLUMN `run` blob;
--> statement-breakpoint
ALTER TABLE `tasks_goal` ADD COLUMN `files` blob;
--> statement-breakpoint
ALTER TABLE `tasks_goal` ADD COLUMN `revision` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `tasks_goal` ADD COLUMN `uid` text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uq_tasks_goal_uid` ON `tasks_goal` (`uid`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `tasks_goal_file` (
  `id` text PRIMARY KEY NOT NULL,
  `goal_id` text NOT NULL,
  `path` text NOT NULL,
  `part` integer NOT NULL,
  `body` blob NOT NULL,
  `sha256` text NOT NULL,
  `uid` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_tasks_goal_file_goal`
  ON `tasks_goal_file` (`goal_id`, `path`, `part`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uq_tasks_goal_file_uid` ON `tasks_goal_file` (`uid`);
