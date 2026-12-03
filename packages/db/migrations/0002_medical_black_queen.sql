ALTER TABLE `staff_users` ADD `invite_token_hash` text;--> statement-breakpoint
CREATE UNIQUE INDEX `staff_users_invite_token_hash_unique` ON `staff_users` (`invite_token_hash`);