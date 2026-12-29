CREATE TABLE `group_assistant` (
	`group_id` text NOT NULL,
	`assistant` text NOT NULL,
	`chat` text NOT NULL,
	`notes` text NOT NULL,
	`told` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `group_assistant_pk` PRIMARY KEY(`group_id`, `assistant`),
	CONSTRAINT `fk_group_assistant_group_id_group_chat_id_fk` FOREIGN KEY (`group_id`) REFERENCES `group_chat`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_group_assistant_assistant_shared_assistant_id_fk` FOREIGN KEY (`assistant`) REFERENCES `shared_assistant`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `group_chat` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`owner` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_group_chat_owner_user_id_fk` FOREIGN KEY (`owner`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `group_message` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`group_id` text NOT NULL,
	`person` text,
	`assistant` text,
	`state` text,
	`text` text NOT NULL,
	`parts` text,
	`reply_to` integer,
	`at` integer NOT NULL,
	CONSTRAINT `fk_group_message_group_id_group_chat_id_fk` FOREIGN KEY (`group_id`) REFERENCES `group_chat`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_group_message_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_group_message_assistant_shared_assistant_id_fk` FOREIGN KEY (`assistant`) REFERENCES `shared_assistant`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `group_person` (
	`group_id` text NOT NULL,
	`person` text NOT NULL,
	`seen` integer DEFAULT 0 NOT NULL,
	`added_at` integer NOT NULL,
	CONSTRAINT `group_person_pk` PRIMARY KEY(`group_id`, `person`),
	CONSTRAINT `fk_group_person_group_id_group_chat_id_fk` FOREIGN KEY (`group_id`) REFERENCES `group_chat`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_group_person_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `group_message_group` ON `group_message` (`group_id`,`id`);