CREATE TABLE `local_file` (
	`session` text NOT NULL,
	`hash` text NOT NULL,
	`media_type` text NOT NULL,
	`data` blob NOT NULL,
	CONSTRAINT `local_file_pk` PRIMARY KEY(`session`, `hash`)
);
