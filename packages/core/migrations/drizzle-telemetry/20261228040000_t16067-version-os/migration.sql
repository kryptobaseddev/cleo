-- T16067: record version and OS family; remove the install ids stored so far.
ALTER TABLE `telemetry_events` ADD COLUMN `version` text;--> statement-breakpoint
ALTER TABLE `telemetry_events` ADD COLUMN `os` text;--> statement-breakpoint
UPDATE `telemetry_events` SET `anonymous_id` = '' WHERE `anonymous_id` <> '';
