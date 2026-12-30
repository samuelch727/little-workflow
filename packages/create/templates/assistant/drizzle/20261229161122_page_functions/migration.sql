CREATE TABLE `function_answer` (
	`function_id` text NOT NULL,
	`input` text NOT NULL,
	`person` text NOT NULL,
	`answer` text,
	`at` integer,
	`ran_at` integer NOT NULL,
	`error` text,
	CONSTRAINT `function_answer_pk` PRIMARY KEY(`function_id`, `input`, `person`),
	CONSTRAINT `fk_function_answer_function_id_page_function_id_fk` FOREIGN KEY (`function_id`) REFERENCES `page_function`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `page_function` (
	`id` text PRIMARY KEY,
	`owner` text,
	`title` text NOT NULL,
	`code` text NOT NULL,
	`input` text NOT NULL,
	`per_person` integer NOT NULL,
	`wakes` text,
	CONSTRAINT `fk_page_function_owner_user_id_fk` FOREIGN KEY (`owner`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `page_wake` (
	`person` text NOT NULL,
	`page` text NOT NULL,
	`on` integer NOT NULL,
	`time_zone` text,
	`told` integer DEFAULT false NOT NULL,
	`woke_at` integer,
	CONSTRAINT `page_wake_pk` PRIMARY KEY(`person`, `page`),
	CONSTRAINT `fk_page_wake_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_page_wake_page_page_id_fk` FOREIGN KEY (`page`) REFERENCES `page`(`id`) ON DELETE CASCADE
);
