ALTER TABLE `page_store` ADD `everyone` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `page_store` ADD `open` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `page_store` ADD `postgres` text;--> statement-breakpoint
ALTER TABLE `page_store` ADD `changed_at` integer;--> statement-breakpoint
ALTER TABLE `page_store` ADD `paged` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `share` ADD `store` text REFERENCES page_store(id) ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX `share_store` ON `share` (`store`);--> statement-breakpoint
-- Nobody knows any more which of these had a page, so all of them count as if they had.
UPDATE `page_store` SET `paged` = true;
