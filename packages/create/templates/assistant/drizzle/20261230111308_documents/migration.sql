CREATE TABLE `document` (
	`id` text PRIMARY KEY,
	`owner` text NOT NULL,
	`name` text NOT NULL,
	`sharing` text NOT NULL,
	`open` integer DEFAULT false NOT NULL,
	`words` text DEFAULT '' NOT NULL,
	`written` integer,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_document_owner_user_id_fk` FOREIGN KEY (`owner`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `document_picture` (
	`id` text PRIMARY KEY,
	`document` text NOT NULL,
	`file` text NOT NULL,
	`media_type` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_document_picture_document_document_id_fk` FOREIGN KEY (`document`) REFERENCES `document`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `document_version` (
	`document` text NOT NULL,
	`version` integer NOT NULL,
	`file` text NOT NULL,
	`size` integer NOT NULL,
	`person` text,
	`assistant` integer NOT NULL,
	`begun` integer NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT `document_version_pk` PRIMARY KEY(`document`, `version`),
	CONSTRAINT `fk_document_version_document_document_id_fk` FOREIGN KEY (`document`) REFERENCES `document`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_version_person_user_id_fk` FOREIGN KEY (`person`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX `document_owner` ON `document` (`owner`);--> statement-breakpoint
CREATE INDEX `document_picture_document` ON `document_picture` (`document`);