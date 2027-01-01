CREATE TABLE `page_device` (
	`endpoint` text PRIMARY KEY,
	`person` text NOT NULL,
	`page` text NOT NULL,
	`session` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`site` text NOT NULL,
	`said` text,
	`said_at` integer NOT NULL,
	`over` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_page_device_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_page_device_page_page_id_fk` FOREIGN KEY (`page`) REFERENCES `page`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `function_answer` ADD `notify` text;--> statement-breakpoint
ALTER TABLE `page` ADD `icon` text;--> statement-breakpoint
ALTER TABLE `page_function` ADD `notifies` text;--> statement-breakpoint
CREATE INDEX `page_device_page` ON `page_device` (`page`);--> statement-breakpoint
CREATE INDEX `page_device_session` ON `page_device` (`session`);