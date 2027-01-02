ALTER TABLE `page_device` ADD `told` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `page_device` DROP COLUMN `said`;--> statement-breakpoint
ALTER TABLE `page_device` DROP COLUMN `over`;