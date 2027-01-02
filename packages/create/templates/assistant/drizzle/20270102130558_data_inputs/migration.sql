CREATE TABLE `arrival` (
	`input` text NOT NULL,
	`sent` text NOT NULL,
	`at` integer NOT NULL,
	`what` text NOT NULL,
	`taken` integer DEFAULT false NOT NULL,
	`refused_by` text,
	`problem` text,
	CONSTRAINT `arrival_pk` PRIMARY KEY(`input`, `sent`),
	CONSTRAINT `fk_arrival_input_data_input_id_fk` FOREIGN KEY (`input`) REFERENCES `data_input`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `data_input` (
	`id` text PRIMARY KEY,
	`person` text NOT NULL,
	`name` text NOT NULL,
	`from` text NOT NULL,
	`steps` text NOT NULL,
	`shortcut` text,
	`key` text,
	`sealed` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_data_input_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `page_function` ADD `receives` text;--> statement-breakpoint
CREATE UNIQUE INDEX `data_input_key` ON `data_input` (`key`);