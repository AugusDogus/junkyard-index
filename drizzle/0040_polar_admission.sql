CREATE TABLE IF NOT EXISTS `polar_admission_checkout` (
	`user_id` text PRIMARY KEY NOT NULL,
	`checkout_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `billing_operation`(`user_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `polar_admission_checkout_checkout_id_unique` ON `polar_admission_checkout` (`checkout_id`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `polar_admission_customer` (
	`user_id` text PRIMARY KEY NOT NULL,
	`customer_id` text,
	`tier` text NOT NULL,
	`state_at` text,
	`state_products` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "polar_customer_state" CHECK("polar_admission_customer"."tier" IN ('free','lite','full') AND ("polar_admission_customer"."customer_id" IS NOT NULL OR "polar_admission_customer"."tier"='free') AND (("polar_admission_customer"."state_at" IS NULL)=("polar_admission_customer"."state_products" IS NULL)))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `polar_admission_customer_customer_id_unique` ON `polar_admission_customer` (`customer_id`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `polar_admission_delivery` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`digest` text NOT NULL,
	`event` text NOT NULL,
	`business_key` text NOT NULL,
	`canonical_delivery_id` text NOT NULL,
	`outcome` text NOT NULL,
	`source` text NOT NULL,
	`tier` text NOT NULL,
	`active_count` integer NOT NULL,
	`received_at` text NOT NULL,
	CONSTRAINT "polar_delivery_record" CHECK(length("polar_admission_delivery"."digest")=64 AND "polar_admission_delivery"."digest" NOT GLOB '*[^a-f0-9]*' AND "polar_admission_delivery"."active_count">=0 AND "polar_admission_delivery"."tier" IN ('free','lite','full') AND "polar_admission_delivery"."outcome" IN ('applied','stale','repeated') AND "polar_admission_delivery"."source" IN ('legacy','candidate') AND ("polar_admission_delivery"."delivery_id"="polar_admission_delivery"."canonical_delivery_id" OR "polar_admission_delivery"."outcome"='repeated'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `polar_first_business_receipt` ON `polar_admission_delivery` (`business_key`) WHERE "polar_admission_delivery"."delivery_id"="polar_admission_delivery"."canonical_delivery_id";--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `polar_admission_effect` (
	`delivery_id` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`claim_token` text,
	`evidence_sha256` text,
	`evidence_json` text,
	PRIMARY KEY(`delivery_id`, `kind`),
	FOREIGN KEY (`delivery_id`) REFERENCES `polar_admission_delivery`(`delivery_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "polar_effect_disposition" CHECK(
    "polar_admission_effect"."kind" IN ('checkout_completion','disable_alerts','subscription_created','subscription_state_changed','conversion') AND
    (("polar_admission_effect"."status"='pending' AND "polar_admission_effect"."claim_token" IS NULL AND "polar_admission_effect"."evidence_sha256" IS NULL)
      OR ("polar_admission_effect"."status"='claimed' AND "polar_admission_effect"."claim_token" IS NOT NULL AND "polar_admission_effect"."evidence_sha256" IS NULL)
      OR ("polar_admission_effect"."status" IN ('confirmed','uncertain','disabled') AND "polar_admission_effect"."claim_token" IS NULL AND "polar_admission_effect"."evidence_sha256" IS NOT NULL
        AND length("polar_admission_effect"."evidence_sha256")=64 AND "polar_admission_effect"."evidence_sha256" NOT GLOB '*[^a-f0-9]*'))
    AND ("polar_admission_effect"."status" NOT IN ('pending','claimed') OR "polar_admission_effect"."evidence_json" IS NULL)
    AND ("polar_admission_effect"."kind" NOT IN ('checkout_completion','disable_alerts') OR "polar_admission_effect"."status"='confirmed')
    AND ("polar_admission_effect"."status"!='disabled' OR "polar_admission_effect"."kind"='conversion'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `polar_admission_generation` (
	`singleton` integer PRIMARY KEY NOT NULL,
	`generation` text NOT NULL,
	`environment` text NOT NULL,
	`organization_id` text NOT NULL,
	`read_end` text NOT NULL,
	`mode` text NOT NULL,
	`grant_id` text,
	CONSTRAINT "polar_single_generation" CHECK("polar_admission_generation"."singleton"=1 AND length("polar_admission_generation"."generation")>0 AND length("polar_admission_generation"."organization_id")>0 AND "polar_admission_generation"."environment" IN ('sandbox','production') AND "polar_admission_generation"."mode" IN ('active','fenced') AND (("polar_admission_generation"."grant_id" IS NULL AND "polar_admission_generation"."mode"='fenced') OR ("polar_admission_generation"."grant_id" IS NOT NULL AND length("polar_admission_generation"."grant_id")>0)))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `polar_admission_product` (
	`product_id` text PRIMARY KEY NOT NULL,
	`tier` text NOT NULL,
	CONSTRAINT "polar_paid_product" CHECK("polar_admission_product"."tier" IN ('lite','full'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `polar_admission_subscription` (
	`subscription_id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`customer_id` text NOT NULL,
	`product_id` text NOT NULL,
	`checkout_id` text,
	FOREIGN KEY (`product_id`) REFERENCES `polar_admission_product`(`product_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `polar_admission_subscription_checkout_id_unique` ON `polar_admission_subscription` (`checkout_id`);