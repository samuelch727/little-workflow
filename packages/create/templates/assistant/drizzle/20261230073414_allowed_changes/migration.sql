CREATE TABLE `allowed` (
	`id` integer PRIMARY KEY,
	`tool` text NOT NULL,
	`what` text NOT NULL,
	`person` text NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `allowed` (`id`, `tool`, `what`, `person`, `at`) SELECT `id`, 'add_order_note', json_object('order', `order_id`, 'note', `note`), `person`, `at` FROM `order_note`;
--> statement-breakpoint
DROP TABLE `order_note`;