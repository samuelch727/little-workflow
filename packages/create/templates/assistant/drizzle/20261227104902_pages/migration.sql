CREATE TABLE `page` (
	`id` text PRIMARY KEY,
	`owner` text NOT NULL,
	`sharing` text NOT NULL,
	CONSTRAINT `fk_page_owner_user_id_fk` FOREIGN KEY (`owner`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `page_version` (
	`page` text NOT NULL,
	`version` integer NOT NULL,
	`title` text NOT NULL,
	`source` text NOT NULL,
	`data` text,
	`at` integer NOT NULL,
	CONSTRAINT `page_version_pk` PRIMARY KEY(`page`, `version`),
	CONSTRAINT `fk_page_version_page_page_id_fk` FOREIGN KEY (`page`) REFERENCES `page`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `page_owner` ON `page` (`owner`);