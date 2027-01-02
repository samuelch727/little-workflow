CREATE TABLE `page_file` (
	`id` text PRIMARY KEY,
	`page` text,
	`store` text,
	`person` text,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`size` integer NOT NULL,
	`file` text NOT NULL,
	`at` integer NOT NULL,
	`lost_at` integer,
	CONSTRAINT `fk_page_file_page_page_id_fk` FOREIGN KEY (`page`) REFERENCES `page`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_page_file_store_page_store_id_fk` FOREIGN KEY (`store`) REFERENCES `page_store`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_page_file_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX `page_file_page` ON `page_file` (`page`);--> statement-breakpoint
CREATE INDEX `page_file_store` ON `page_file` (`store`);