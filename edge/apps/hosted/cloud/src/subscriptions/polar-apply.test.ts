import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createBillingHandoff } from "../migrations/billing-handoff.ts";
import { recordPolarDeliveryOrder } from "../migrations/polar-delivery-order.ts";
import { addSavedSearchAlertPause } from "../migrations/saved-search-alert-pause.ts";
import { createStripeBilling } from "../migrations/stripe.ts";
import { applyLivePolarEvent } from "./polar-apply.ts";

test("a live Polar downgrade only stops alerts for customers still billed by Polar", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createAuth;
      yield* createAlertPreferences;
      yield* addSavedSearchAlertPause;
      yield* createBillingHandoff;
      yield* recordPolarDeliveryOrder;
      yield* createStripeBilling;
      yield* sql`INSERT INTO alerts.search_alert_check(id,day,status,checked_through,started_at,last_progress_at,completed_at)
        VALUES ('check','2026-12-15','complete',now(),now(),now(),now())`;

      for (const user of ["polar", "stripe"]) {
        yield* sql`INSERT INTO auth."user"(id,name,email)
          VALUES(${user},'Test',${user + "@example.invalid"})`;
        yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_paused_for_billing)
          VALUES(${user},${user},'Test','','{}',true,true)`;
        yield* sql`INSERT INTO alerts.search_notification_intent
          (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload)
          VALUES(${user},'check',1,${user},${user},'email',1,1,'{}')`;

        if (user === "stripe")
          yield* sql`INSERT INTO billing.stripe_customer
            (user_id,customer_id,live,overview,subscription,paid_until,synced_at,digest)
            VALUES('stripe','cus_stripe',true,'active-full','{}',now()+interval '1 month',now(),repeat('a',64))`;

        const outcome = yield* applyLivePolarEvent({
          type: "customer.state_changed",
          deliveryId: user,
          digest: "b".repeat(64),
          occurredAt: "2026-12-15T00:00:00Z",
          organizationId: "org",
          externalId: user,
          customerId: "polar-" + user,
          productIds: [],
        });

        expect(outcome).toBe("applied");
      }

      expect(
        yield* sql`SELECT s.user_id, s.email_alerts_enabled, s.discord_alerts_paused_for_billing AS paused, i.status
          FROM alerts.saved_search s JOIN alerts.search_notification_intent i ON i.saved_search_id=s.id
          ORDER BY s.user_id`,
      ).toEqual([
        { user_id: "polar", email_alerts_enabled: false, paused: false, status: "cancelled" },
        { user_id: "stripe", email_alerts_enabled: true, paused: true, status: "pending" },
      ]);
      expect(
        yield* sql`SELECT delivery_id FROM billing.polar_effect WHERE kind='disable_alerts'`,
      ).toEqual([{ delivery_id: "polar" }]);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 15000);
