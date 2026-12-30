CREATE TABLE `page_store` (
	`id` text PRIMARY KEY,
	`owner` text,
	`name` text NOT NULL,
	CONSTRAINT `fk_page_store_owner_user_id_fk` FOREIGN KEY (`owner`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
ALTER TABLE `function_answer` ADD `planned_at` integer;--> statement-breakpoint
ALTER TABLE `function_answer` ADD `wake` text;--> statement-breakpoint
ALTER TABLE `page` ADD `paused` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `page_function` ADD `store` text REFERENCES page_store(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `page_function` ADD `schedule` text;--> statement-breakpoint
ALTER TABLE `page_function` ADD `time_zone` text;--> statement-breakpoint
CREATE UNIQUE INDEX `page_store_name` ON `page_store` (`owner`,`name`);