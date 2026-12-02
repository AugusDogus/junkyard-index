-- Public DDL from the reviewed Turso catalog, preserving physical column order.
CREATE TABLE "ingestion_projector_checkpoint" (
	"name" text PRIMARY KEY NOT NULL,
	"last_processed_change_id" integer DEFAULT 0 NOT NULL,
	"updated_at" integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
, `kind` text DEFAULT 'publication' NOT NULL, `job_cursor` text, `job_day` text, `blocked_until` integer, `failure_count` integer DEFAULT 0 NOT NULL, `last_error_tag` text, `last_success_at` integer);

CREATE TABLE `ingestion_run` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`status` text NOT NULL,
	`vehicles_upserted` integer DEFAULT 0,
	`vehicles_deleted` integer DEFAULT 0,
	`errors` text,
	`started_at` integer NOT NULL,
	`completed_at` integer
, schedule_key text, workflow_run_id text, stage text not null default 'sources', active_slot integer, reconciliation_cursor text, projector_cursor integer not null default 0, full_reindex_required integer not null default 0, full_reindex_cursor text, full_reindex_move_task_id integer, alert_match_cursor text, accepted_sources text, inventory_outcome text, publication_sequence integer, published_vehicle_count integer, published_yard_count integer, execution_errors text, last_progress_at integer not null default 0, inventory_published_at integer, search_published_at integer, alert_matching_completed_at integer, released_at integer, `commit_started_at` integer, `execution_failures` integer DEFAULT 0 NOT NULL, `ready_at` integer);

CREATE TABLE "saved_search" (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`query` text NOT NULL,
	`filters` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL, `email_alerts_enabled` integer DEFAULT false NOT NULL, `last_checked_at` integer, `processing_lock` integer, `discord_alerts_enabled` integer DEFAULT false NOT NULL, search_match_version integer not null default 1, email_config_version integer not null default 1, discord_config_version integer not null default 1, email_start_sequence integer not null default 0, discord_start_sequence integer not null default 0, last_matched_publication_sequence integer not null default 0, alert_quarantined_at integer, alert_quarantine_reason text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `search_alert_check` (
	`id` text PRIMARY KEY NOT NULL,
	`day` text NOT NULL,
	`status` text NOT NULL,
	`checked_through` integer NOT NULL,
	`search_cursor` text,
	`started_at` integer NOT NULL,
	`last_progress_at` integer NOT NULL,
	`completed_at` integer
);

CREATE TABLE `search_notification_delivery` (
	`user_id` text NOT NULL,
	`channel` text NOT NULL,
	`delivered_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `channel`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE "search_notification_intent" (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text,
	`alert_check_id` text,
	`publication_sequence` integer NOT NULL,
	`saved_search_id` text NOT NULL,
	`user_id` text NOT NULL,
	`channel` text NOT NULL,
	`search_match_version` integer NOT NULL,
	`channel_config_version` integer NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`delivery_group_id` text,
	`claim_token` text,
	`claimed_at` integer,
	`next_attempt_at` integer,
	`last_error` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`delivered_at` integer,
	`cancelled_at` integer,
	FOREIGN KEY (`run_id`) REFERENCES `ingestion_run`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`alert_check_id`) REFERENCES `search_alert_check`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`saved_search_id`) REFERENCES `saved_search`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "search_notification_intent_owner_check" CHECK((run_id is null) <> (alert_check_id is null))
);

CREATE TABLE vehicle_change_v2 (
  id integer primary key autoincrement,
  run_id text not null references ingestion_run(id) on delete cascade,
  vin text not null,
  change_type text not null,
  payload text,
  payload_version integer not null default 1,
  created_at integer not null default (cast(unixepoch('subsecond') * 1000 as integer)),
  processed_at integer
);

CREATE INDEX `ingestion_run_active_commit_idx` ON `ingestion_run` (`active_slot`,`commit_started_at`,`source`);

CREATE UNIQUE INDEX `ingestion_run_active_source_idx` ON `ingestion_run` (`source`,`active_slot`);

CREATE INDEX `ingestion_run_admin_idx` ON `ingestion_run` (`id`,`status`,`stage`,`inventory_published_at`);

CREATE INDEX `ingestion_run_commit_queue_idx` ON `ingestion_run` (`active_slot`,`commit_started_at`,`ready_at`);

CREATE INDEX `ingestion_run_full_reindex_required_idx` ON `ingestion_run` (`full_reindex_required`);

CREATE INDEX `ingestion_run_publication_sequence_idx` ON `ingestion_run` (`publication_sequence`);

CREATE INDEX `ingestion_run_retention_idx` ON `ingestion_run` (`completed_at`) WHERE active_slot is null;

CREATE INDEX ingestion_run_schedule_key_idx on ingestion_run(schedule_key);

CREATE INDEX ingestion_run_search_published_at_idx
  on ingestion_run(search_published_at);

CREATE INDEX ingestion_run_stage_idx on ingestion_run(stage);

CREATE INDEX `saved_search_discordAlertsEnabled_idx` ON `saved_search` (`discord_alerts_enabled`);

CREATE INDEX `saved_search_emailAlertsEnabled_idx` ON `saved_search` (`email_alerts_enabled`);

CREATE INDEX `saved_search_userId_idx` ON `saved_search` (`user_id`);

CREATE UNIQUE INDEX `search_alert_check_day_idx` ON `search_alert_check` (`day`);

CREATE INDEX `search_notification_intent_alert_check_idx` ON `search_notification_intent` (`alert_check_id`);

CREATE INDEX `search_notification_intent_created_idx` ON `search_notification_intent` (`created_at`);

CREATE UNIQUE INDEX `search_notification_intent_dedupe_idx` ON `search_notification_intent` (`saved_search_id`,`publication_sequence`,`channel`);

CREATE INDEX `search_notification_intent_delivery_idx` ON `search_notification_intent` (`status`,`claimed_at`,`id`);

CREATE INDEX `search_notification_intent_recipient_idx` ON `search_notification_intent` (`user_id`,`channel`,`status`);

CREATE INDEX `search_notification_intent_run_idx` ON `search_notification_intent` (`run_id`);

CREATE INDEX vehicle_change_v2_processed_at_idx
  on vehicle_change_v2(processed_at, id);

CREATE INDEX vehicle_change_v2_run_id_idx on vehicle_change_v2(run_id);

CREATE UNIQUE INDEX vehicle_change_v2_run_vin_type_idx
  on vehicle_change_v2(run_id, vin, change_type)
  where processed_at is null;

CREATE INDEX vehicle_change_v2_vin_idx on vehicle_change_v2(vin);
