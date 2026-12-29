CREATE TABLE `assistant_person` (
	`assistant` text NOT NULL,
	`person` text NOT NULL,
	CONSTRAINT `assistant_person_pk` PRIMARY KEY(`assistant`, `person`),
	CONSTRAINT `fk_assistant_person_assistant_shared_assistant_id_fk` FOREIGN KEY (`assistant`) REFERENCES `shared_assistant`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_assistant_person_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `local_note` (
	`notes` text NOT NULL,
	`file` text NOT NULL,
	`person` text NOT NULL,
	CONSTRAINT `local_note_pk` PRIMARY KEY(`notes`, `file`)
);
--> statement-breakpoint
CREATE TABLE `memory_writer` (
	`memory` text NOT NULL,
	`person` text NOT NULL,
	CONSTRAINT `memory_writer_pk` PRIMARY KEY(`memory`, `person`),
	CONSTRAINT `fk_memory_writer_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `shared_assistant` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`does` text NOT NULL,
	`stone` integer NOT NULL,
	`owner` text,
	`team` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_shared_assistant_owner_user_id_fk` FOREIGN KEY (`owner`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `talk` (
	`person` text NOT NULL,
	`assistant` text NOT NULL,
	`chat` text NOT NULL,
	`notes` text NOT NULL,
	`since` integer NOT NULL,
	`looked` integer,
	CONSTRAINT `talk_pk` PRIMARY KEY(`person`, `assistant`),
	CONSTRAINT `fk_talk_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `talk` (`person`, `assistant`, `chat`, `notes`, `since`)
	SELECT `person`, 'own', CASE `number` WHEN 1 THEN 'main' ELSE 'main-' || `number` END, `notes`, `since` FROM `main_chat`;
--> statement-breakpoint
DROP TABLE `main_chat`;