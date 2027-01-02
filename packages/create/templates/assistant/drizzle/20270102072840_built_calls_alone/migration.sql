ALTER TABLE `built_call` ADD `alone` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `built_call` SET `alone` = true WHERE `method` IN ('GET', 'HEAD') OR `method` = 'MCP' AND NOT `asks`;
