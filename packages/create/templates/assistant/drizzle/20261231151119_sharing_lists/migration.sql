CREATE TABLE `share` (
	`id` integer PRIMARY KEY,
	`page` text,
	`document` text,
	`person` text,
	`team` text,
	CONSTRAINT `fk_share_page_page_id_fk` FOREIGN KEY (`page`) REFERENCES `page`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_share_document_document_id_fk` FOREIGN KEY (`document`) REFERENCES `document`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_share_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `document` ADD `everyone` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `page` ADD `everyone` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `share_page` ON `share` (`page`);--> statement-breakpoint
CREATE INDEX `share_document` ON `share` (`document`);--> statement-breakpoint
UPDATE `document` SET `everyone` = true WHERE `sharing` = 'all';--> statement-breakpoint
UPDATE `page` SET `everyone` = true WHERE `sharing` = 'all';--> statement-breakpoint
INSERT INTO `share` (`document`, `team`) SELECT `document`.`id`, `user`.`team` FROM `document` JOIN `user` ON `user`.`id` = `document`.`owner` WHERE `document`.`sharing` = 'team';--> statement-breakpoint
INSERT INTO `share` (`page`, `team`) SELECT `page`.`id`, `user`.`team` FROM `page` JOIN `user` ON `user`.`id` = `page`.`owner` WHERE `page`.`sharing` = 'team';--> statement-breakpoint
ALTER TABLE `document` DROP COLUMN `sharing`;--> statement-breakpoint
ALTER TABLE `page` DROP COLUMN `sharing`;