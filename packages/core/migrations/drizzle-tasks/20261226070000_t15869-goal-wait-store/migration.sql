-- T15869 — Durable CLEO/OpenGoal external waits.
--
-- Descriptors and terminal outcomes live in the project store so a goal run can
-- recover after a process crash, harness switch, or device transition. Both
-- tables carry portable natural row identities keyed by their stable IDs.

CREATE TABLE IF NOT EXISTS `tasks_goal_wait` (
  `wait_id` text PRIMARY KEY NOT NULL,
  `goal_slug` text NOT NULL,
  `run_id` text NOT NULL,
  `generation` integer NOT NULL,
  `kind` text NOT NULL,
  `descriptor` blob NOT NULL,
  `status` text DEFAULT 'waiting' NOT NULL,
  `outcome` blob,
  `abandonment_reason` text,
  `next_check_at` integer NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  `uid` text,
  `birth_fp` text
);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS `idx_tasks_goal_wait_due`
  ON `tasks_goal_wait` (`goal_slug`, `run_id`, `status`, `next_check_at`);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS `idx_tasks_goal_wait_holder_live`
  ON `tasks_goal_wait` (`goal_slug`, `run_id`)
  WHERE `status` IN ('waiting', 'outcome');
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS `idx_tasks_goal_wait_uid`
  ON `tasks_goal_wait` (`uid`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `tasks_goal_wait_outcome` (
  `event_id` text PRIMARY KEY NOT NULL,
  `wait_id` text NOT NULL,
  `generation` integer NOT NULL,
  `outcome_kind` text NOT NULL,
  `observed_at` integer NOT NULL,
  `payload` blob NOT NULL,
  `uid` text,
  `birth_fp` text
);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS `idx_tasks_goal_wait_outcome_once`
  ON `tasks_goal_wait_outcome` (`wait_id`, `generation`);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS `idx_tasks_goal_wait_outcome_uid`
  ON `tasks_goal_wait_outcome` (`uid`);
