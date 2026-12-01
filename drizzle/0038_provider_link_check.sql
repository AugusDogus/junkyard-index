CREATE TABLE `provider_link_check` (
	`source` text PRIMARY KEY NOT NULL,
	`outcome` text NOT NULL,
	`streak` integer NOT NULL,
	`since` integer NOT NULL,
	`checked_at` integer NOT NULL,
	`samples` text NOT NULL,
	CONSTRAINT "provider_link_check_outcome_check" CHECK(outcome in ('pass', 'partial', 'degraded', 'fail', 'inconclusive', 'skipped')),
	CONSTRAINT "provider_link_check_streak_check" CHECK(streak >= 1)
);
