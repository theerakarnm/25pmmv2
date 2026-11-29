ALTER TABLE `organizations` ADD `line_bot_user_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `organizations_line_bot_user_id_unique` ON `organizations` (`line_bot_user_id`);--> statement-breakpoint
ALTER TABLE `webhook_events` ADD `line_user_id` text;--> statement-breakpoint
ALTER TABLE `webhook_events` ADD `occurred_at` integer;--> statement-breakpoint
ALTER TABLE `webhook_events` ADD `processed_at` integer;--> statement-breakpoint
CREATE INDEX `webhook_events_org_line_user_occurred_at_idx` ON `webhook_events` (`organization_id`,`line_user_id`,`occurred_at`);