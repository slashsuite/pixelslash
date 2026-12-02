ALTER TABLE `unchanged_shots` ADD `reviewed_by` text REFERENCES users(id);--> statement-breakpoint
ALTER TABLE `unchanged_shots` ADD `reviewed_at` integer;