CREATE TABLE `audit_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`entity` text NOT NULL,
	`before_json` text,
	`after_json` text,
	`at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `organizations` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`line_channel_id` text NOT NULL,
	`line_channel_secret` text NOT NULL,
	`line_channel_token` text NOT NULL,
	`key_version` integer NOT NULL,
	`timezone` text DEFAULT 'Asia/Bangkok' NOT NULL,
	`line_basic_id` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "organizations_timezone_check" CHECK("timezone" IN ('Asia/Bangkok', 'Asia/Singapore', 'Asia/Tokyo'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organizations_line_channel_id_unique` ON `organizations` (`line_channel_id`);--> statement-breakpoint
CREATE TABLE `protocol_details` (
	`id` text PRIMARY KEY NOT NULL,
	`protocol_id` text NOT NULL,
	`order` integer NOT NULL,
	`message_type` text NOT NULL,
	`content` text NOT NULL,
	`repeat_type` text NOT NULL,
	`send_time` text NOT NULL,
	`day_of_week` integer,
	`day_of_month` integer,
	`repeat_until` text NOT NULL,
	`repeat_value` text,
	`preview_url` text,
	`alt_text` text,
	FOREIGN KEY (`protocol_id`) REFERENCES `protocols`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "protocol_details_message_type_check" CHECK("message_type" IN ('TEXT', 'IMAGE', 'VIDEO', 'FLEX')),
	CONSTRAINT "protocol_details_repeat_type_check" CHECK("repeat_type" IN ('ONCE', 'DAILY', 'WEEKLY', 'MONTHLY')),
	CONSTRAINT "protocol_details_repeat_until_check" CHECK("repeat_until" IN ('PROTOCOL_EXPIRY', 'N_TIMES', 'CUSTOM_DATE')),
	CONSTRAINT "protocol_details_alt_text_check" CHECK("alt_text" IS NULL OR length("alt_text") <= 400)
);
--> statement-breakpoint
CREATE TABLE `protocols` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`name` text NOT NULL,
	`condition` text NOT NULL,
	`description` text,
	`expiry_days` integer NOT NULL,
	`archived_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `scheduled_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_protocol_id` text NOT NULL,
	`detail_id` text NOT NULL,
	`message_type` text NOT NULL,
	`content` text NOT NULL,
	`preview_url` text,
	`alt_text` text,
	`status` text NOT NULL,
	`scheduled_at` integer NOT NULL,
	`queued_at` integer,
	`sent_at` integer,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	FOREIGN KEY (`user_protocol_id`) REFERENCES `user_protocols`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`detail_id`) REFERENCES `protocol_details`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "scheduled_jobs_message_type_check" CHECK("message_type" IN ('TEXT', 'IMAGE', 'VIDEO', 'FLEX')),
	CONSTRAINT "scheduled_jobs_status_check" CHECK("status" IN ('PENDING', 'QUEUED', 'SENT', 'FAILED', 'SKIPPED')),
	CONSTRAINT "scheduled_jobs_alt_text_check" CHECK("alt_text" IS NULL OR length("alt_text") <= 400)
);
--> statement-breakpoint
CREATE INDEX `scheduled_jobs_status_scheduled_at_idx` ON `scheduled_jobs` (`status`,`scheduled_at`);--> statement-breakpoint
CREATE INDEX `scheduled_jobs_user_protocol_id_status_idx` ON `scheduled_jobs` (`user_protocol_id`,`status`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`staff_user_id` text NOT NULL,
	`session_id_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`staff_user_id`) REFERENCES `staff_users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_session_id_hash_unique` ON `sessions` (`session_id_hash`);--> statement-breakpoint
CREATE TABLE `staff_users` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`email` text NOT NULL,
	`password_hash` text,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`status` text NOT NULL,
	`invite_expiry` integer,
	`last_sign_in` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "staff_users_role_check" CHECK("role" IN ('ADMIN', 'STAFF')),
	CONSTRAINT "staff_users_status_check" CHECK("status" IN ('ACTIVE', 'INVITED')),
	CONSTRAINT "staff_users_active_has_password_check" CHECK("status" = 'INVITED' OR "password_hash" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `staff_users_email_unique` ON `staff_users` (`email`);--> statement-breakpoint
CREATE TABLE `user_protocols` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`protocol_id` text NOT NULL,
	`applied_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`status` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`protocol_id`) REFERENCES `protocols`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "user_protocols_status_check" CHECK("status" IN ('ACTIVE', 'COMPLETED', 'CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`line_user_id` text NOT NULL,
	`display_name` text NOT NULL,
	`picture_url` text,
	`custom_name` text,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "users_status_check" CHECK("status" IN ('ACTIVE', 'BLOCKED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_organization_id_line_user_id_unique` ON `users` (`organization_id`,`line_user_id`);--> statement-breakpoint
CREATE TABLE `webhook_events` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`line_event_id` text NOT NULL,
	`event_type` text NOT NULL,
	`received_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_events_organization_id_line_event_id_unique` ON `webhook_events` (`organization_id`,`line_event_id`);