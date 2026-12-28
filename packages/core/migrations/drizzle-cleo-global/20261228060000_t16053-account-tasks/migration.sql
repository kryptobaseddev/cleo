-- T16053: `account_tasks`, tasks that belong to no project. Rules live in
-- packages/core/src/tasks/account-tasks.ts.
--
-- Pure CREATE TABLE + CREATE INDEX; IF NOT EXISTS keeps a re-run harmless. No
-- data is touched.
--
-- @task T16053

CREATE TABLE IF NOT EXISTS `account_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`note` text,
	`status` text NOT NULL DEFAULT 'pending',
	`priority` text NOT NULL DEFAULT 'medium',
	`outcome` text,
	`created_at` text NOT NULL DEFAULT (datetime('now')),
	`updated_at` text NOT NULL DEFAULT (datetime('now')),
	`closed_at` text,
	`uid` text,
	CHECK ("status" IN ('pending', 'active', 'blocked', 'done', 'cancelled')),
	CHECK ("priority" IN ('critical', 'high', 'medium', 'low')),
	CHECK ("created_at" IS NULL OR "created_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("updated_at" IS NULL OR "updated_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("closed_at" IS NULL OR "closed_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uq_account_tasks_uid` ON `account_tasks` (`uid`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_account_tasks_status` ON `account_tasks` (`status`);
