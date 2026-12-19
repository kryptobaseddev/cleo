-- T15167 — `office` and `office_event`: the office record, one ownership
-- primitive for every scope (project, saga, epic, task, reviewer seat, deputy,
-- orchestrator) with designation, claim, duty and history. Rules live in
-- packages/core/src/agents/office.ts.
--
-- ## Journal probe (T12541)
--
-- Pure CREATE TABLE + CREATE INDEX: the DDL probe sees the missing tables on a
-- store at main's state and lets drizzle run this file, and marks it applied on
-- a store that already has them. IF NOT EXISTS keeps a re-run harmless. No data
-- is touched.
--
-- @task T15167
-- @epic T15150

CREATE TABLE IF NOT EXISTS `office` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_kind` text NOT NULL,
	`project_id` text NOT NULL DEFAULT '',
	`scope_ref` text NOT NULL DEFAULT '',
	`epoch` integer NOT NULL DEFAULT 0,
	`holder` text,
	`claimed_at` text,
	`designee` text,
	`designated_by` text,
	`designated_at` text,
	`expires_at` text,
	`reminded_7d_at` text,
	`reminded_48h_at` text,
	`lapsed_at` text,
	`pending_designee` text,
	`pending_designated_by` text,
	`pending_designated_at` text,
	`pending_expires_at` text,
	`prior_designee` text,
	`offer_agent` text,
	`offer_epoch` integer,
	`offered_at` text,
	`offer_expires_at` text,
	`vacant_since` text,
	`seat_backend` text NOT NULL DEFAULT 'local',
	`duty_threshold_ms` integer NOT NULL DEFAULT 3600000,
	`duty_verdict` text NOT NULL DEFAULT 'unsampled',
	`duty_oldest_unacked_at` text,
	`duty_backlog` integer,
	`duty_sampled_at` text,
	`created_at` text NOT NULL DEFAULT (datetime('now')),
	`updated_at` text NOT NULL DEFAULT (datetime('now')),
	CHECK ("scope_kind" IN ('project', 'saga', 'epic', 'task', 'reviewer-seat', 'deputy', 'orchestrator')),
	CHECK ("claimed_at" IS NULL OR "claimed_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("designated_at" IS NULL OR "designated_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("expires_at" IS NULL OR "expires_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("reminded_7d_at" IS NULL OR "reminded_7d_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("reminded_48h_at" IS NULL OR "reminded_48h_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("lapsed_at" IS NULL OR "lapsed_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("pending_designated_at" IS NULL OR "pending_designated_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("pending_expires_at" IS NULL OR "pending_expires_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("offered_at" IS NULL OR "offered_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("offer_expires_at" IS NULL OR "offer_expires_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("seat_backend" IN ('local', 'nexus-lease')),
	CHECK ("duty_verdict" IN ('ok', 'breach', 'idle-backlog', 'unsampled')),
	CHECK ("duty_oldest_unacked_at" IS NULL OR "duty_oldest_unacked_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("duty_sampled_at" IS NULL OR "duty_sampled_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("created_at" IS NULL OR "created_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	CHECK ("updated_at" IS NULL OR "updated_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_office_scope` ON `office` (`scope_kind`, `project_id`, `scope_ref`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_office_holder` ON `office` (`holder`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `office_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`office_id` text NOT NULL,
	`kind` text NOT NULL,
	`epoch` integer NOT NULL,
	`agent` text,
	`actor` text,
	`detail` text,
	`at` text NOT NULL,
	CHECK ("kind" IN ('designate', 'renew', 'offer', 'claim', 'decline', 'release', 'remind', 'lapse', 'duty'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_office_event_office_at` ON `office_event` (`office_id`, `at`);
