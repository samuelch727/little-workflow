CREATE TABLE `begun_sign_in` (
	`state` text PRIMARY KEY,
	`app` text NOT NULL,
	`person` text NOT NULL,
	`sealed` text NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT `fk_begun_sign_in_app_built_app_id_fk` FOREIGN KEY (`app`) REFERENCES `built_app`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_begun_sign_in_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `built_app` (
	`id` text PRIMARY KEY,
	`owner` text,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`url` text NOT NULL,
	`about` text DEFAULT '' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`sign_in` text,
	`wanted` text,
	`secret` text,
	`sharing` text,
	`team` text,
	`site` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_built_app_owner_user_id_fk` FOREIGN KEY (`owner`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `built_call` (
	`app` text NOT NULL,
	`name` text NOT NULL,
	`title` text NOT NULL,
	`about` text DEFAULT '' NOT NULL,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`input` text NOT NULL,
	`places` text NOT NULL,
	`asks` integer NOT NULL,
	`on` integer DEFAULT false NOT NULL,
	`found` integer NOT NULL,
	`place` integer NOT NULL,
	CONSTRAINT `built_call_pk` PRIMARY KEY(`app`, `name`),
	CONSTRAINT `fk_built_call_app_built_app_id_fk` FOREIGN KEY (`app`) REFERENCES `built_app`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `built_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`app` text NOT NULL,
	`person` text,
	`at` integer NOT NULL,
	`what` text NOT NULL,
	`status` integer,
	`ms` integer,
	`problem` text,
	`asked` text,
	`answer` text,
	CONSTRAINT `fk_built_log_app_built_app_id_fk` FOREIGN KEY (`app`) REFERENCES `built_app`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_built_log_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `built_sign_in` (
	`app` text NOT NULL,
	`person` text NOT NULL,
	`sealed` text NOT NULL,
	`until` integer,
	`over` integer DEFAULT false NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT `built_sign_in_pk` PRIMARY KEY(`app`, `person`),
	CONSTRAINT `fk_built_sign_in_app_built_app_id_fk` FOREIGN KEY (`app`) REFERENCES `built_app`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_built_sign_in_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `inside_address` (
	`host` text PRIMARY KEY,
	`wanted_by` text,
	`allowed` integer NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT `fk_inside_address_wanted_by_user_id_fk` FOREIGN KEY (`wanted_by`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
ALTER TABLE `user` ADD `builds` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `built_app_owner` ON `built_app` (`owner`);--> statement-breakpoint
CREATE INDEX `built_log_app` ON `built_log` (`app`,`id`);