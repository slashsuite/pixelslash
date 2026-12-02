CREATE TABLE `unchanged_shots` (
	`build_id` text NOT NULL,
	`name` text NOT NULL,
	`platform` text NOT NULL,
	`browser` text NOT NULL,
	`viewport` text NOT NULL,
	`theme` text NOT NULL,
	`baseline_snapshot_id` text NOT NULL,
	`review_state` text DEFAULT 'pending' NOT NULL,
	`main_baseline_snapshot_id` text,
	`main_diff_status` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	PRIMARY KEY(`build_id`, `name`, `platform`, `browser`, `viewport`, `theme`),
	FOREIGN KEY (`build_id`) REFERENCES `builds`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `unchanged_baseline_idx` ON `unchanged_shots` (`baseline_snapshot_id`);