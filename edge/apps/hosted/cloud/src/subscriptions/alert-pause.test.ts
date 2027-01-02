import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { PgliteClient } from "@effect/sql-pglite";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { ConfigProvider, Effect, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { mutateSavedSearch } from "../account/saved-searches/store.ts";
import { readInboxEntitlement } from "../alert-inbox/entitlement.ts";
import { tickInboxWindow } from "../alert-inbox/window.ts";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { addSavedSearchAlertPause } from "../migrations/saved-search-alert-pause.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSearch } from "../migrations/search.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createStripeBilling } from "../migrations/stripe.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { projectSearchRows } from "../search/publish.ts";
import { billingOverview, receiveStripeWebhook } from "./billing-service.ts";
import { syncStripeCustomer } from "./stripe-store.ts";
import { stripeKey, type StripeBilling } from "./stripe.ts";
import { unsubscribe, type Unsubscribe } from "./unsubscribe.ts";

const db = ManagedRuntime.make(PgliteClient.layer());

const prices = {
  liteMonthly: "price_L1",
  liteAnnual: "price_L2",
  fullMonthly: "price_F1",
  fullAnnual: "price_F2",
};

let stripe = { status: "active", price: prices.fullMonthly };

const transport: StripeBilling["transport"] = async (url) => {
  if (url.pathname === "/v1/subscriptions/sub_1")
    return Response.json({
      status: stripe.status,
      metadata: {},
      default_payment_method: "pm_1",
    });

  if (url.pathname === "/v1/payment_methods/pm_1")
    return Response.json({ card: { funding: "credit" } });

  expect(url.pathname).toBe("/v1/subscriptions");

  return Response.json({
    has_more: false,
    data: [
      {
        id: "sub_1",
        customer: "cus_1",
        status: stripe.status,
        cancel_at_period_end: false,
        items: {
          has_more: false,
          data: [{ price: { id: stripe.price }, current_period_end: 2100000000 }],
        },
      },
    ],
  });
};

const billing: StripeBilling = {
  token: Redacted.make("fixture"),
  webhookSecret: Redacted.make("whsec_fixture"),
  portalConfiguration: "bpc_1",
  live: true,
  checkout: true,
  prices,
  transport,
};

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    JUNKYARD_PRODUCTION_WRITES: "true",
    [stripeKey]: JSON.stringify({
      secretKey: "rk_live_fixture",
      webhookSecret: "whsec_fixture",
      portalConfiguration: "bpc_1",
      checkout: true,
      prices,
    }),
  }),
);

const sync = Effect.fnUntraced(function* (status: string, price = prices.fullMonthly) {
  stripe = { status, price };

  return yield* syncStripeCustomer(billing, "cus_1");
});

const save = Effect.fnUntraced(function* (id: string, email: boolean, discord: boolean) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled)
    VALUES(${id},'user',${id},'corolla','{}',${email},${discord})`;
});

// "on" channels, "paused" channels and [email, discord] version and start values.
const searches = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`SELECT id,
    concat_ws('+', CASE WHEN email_alerts_enabled THEN 'email' END, CASE WHEN discord_alerts_enabled THEN 'discord' END) AS on,
    concat_ws('+', CASE WHEN email_alerts_paused_for_billing THEN 'email' END,
      CASE WHEN discord_alerts_paused_for_billing THEN 'discord' END) AS paused,
    ARRAY[email_config_version,discord_config_version] AS versions,
    ARRAY[email_start_sequence,discord_start_sequence]::int[] AS starts
    FROM alerts.saved_search ORDER BY id`;
});

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  db.runPromise(effect.pipe(Effect.provide(config)));

beforeAll(
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createInventory;
        yield* createSearch;
        yield* createYardPoints;
        yield* addVehicleSpecFilters;
        yield* addYardLastSeenAt;
        yield* createReconciliations;
        yield* createCrawlerPublication;
        yield* addPublicationClock;
        yield* createSearchVisibility;
        yield* createAuth;
        yield* createAlertPreferences;
        yield* createAlertHandoff;
        yield* createAlertInbox;
        yield* createSourceCensus;
        yield* sql`CREATE SCHEMA billing`;
        yield* createStripeBilling;
        yield* addSavedSearchAlertPause;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'test','auth','fixture',40,40,0,0)`;
        yield* sql`INSERT INTO alerts.search_alert_check(id,day,status,checked_through,started_at,last_progress_at,completed_at)
          VALUES('check','2025-11-01','complete',now(),now(),now(),now())`;
      }),
    ),
  30_000,
);

beforeEach(() =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM billing.stripe_customer`;
      yield* sql`DELETE FROM auth."user"`;
      yield* sql`INSERT INTO auth."user"(id,name,email,discord_id,discord_app_installed)
        VALUES('user','Fixture','fixture@example.invalid','424242',true)`;
      yield* sql`INSERT INTO billing.stripe_customer(user_id,customer_id,live) VALUES('user','cus_1',true)`;
    }),
  ),
);

afterAll(() => db.dispose());

test("a failed payment pauses exactly what was on, and the next payment restores it once", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sync("active");
      yield* save("both", true, true);
      yield* save("discord", false, true);
      yield* save("email", true, false);
      yield* save("neither", false, false);
      yield* sql`INSERT INTO alerts.search_notification_intent(id,alert_check_id,publication_sequence,saved_search_id,
        user_id,channel,search_match_version,channel_config_version,payload)
        VALUES('queued','check',1,'email','user','email',1,1,'{}')`;

      expect(yield* sync("past_due")).toBe("needs_attention");
      const starts = [0, 0];

      const paused = [
        { id: "both", on: "", paused: "email+discord", versions: [2, 2], starts },
        { id: "discord", on: "", paused: "discord", versions: [1, 2], starts },
        { id: "email", on: "", paused: "email", versions: [2, 1], starts },
        { id: "neither", on: "", paused: "", versions: [1, 1], starts },
      ];

      expect(yield* searches).toEqual(paused);
      expect(yield* sql`SELECT status,last_error FROM alerts.search_notification_intent`).toEqual([
        { status: "cancelled", last_error: "alert_entitlement_ended" },
      ]);

      // Access while past due is unchanged.
      expect(yield* billingOverview("user")).toBe("needs_attention");
      expect((yield* readInboxEntitlement("user", "2030-01-01T00:00:00Z"))?.tier).toBe("free");

      // Stripe retries the card several times. Each failure syncs again.
      yield* sync("past_due");
      yield* sync("past_due", prices.fullAnnual);
      expect(yield* searches).toEqual(paused);

      expect(yield* sync("active")).toBe("active-full");

      const restored = [
        { id: "both", on: "email+discord", paused: "", versions: [3, 3], starts: [40, 40] },
        { id: "discord", on: "discord", paused: "", versions: [1, 3], starts: [0, 40] },
        { id: "email", on: "email", paused: "", versions: [3, 1], starts: [40, 0] },
        { id: "neither", on: "", paused: "", versions: [1, 1], starts },
      ];

      expect(yield* searches).toEqual(restored);

      yield* mutateSavedSearch(
        "user",
        "full",
        { action: "alerts", id: "email", channel: "email", enabled: false },
        Effect.succeed(40),
      );
      yield* sync("active");
      expect(yield* searches).toEqual(
        restored.map((row) => (row.id === "email" ? { ...row, on: "", versions: [4, 1] } : row)),
      );
    }),
  ));

test("alerts set during a trial survive a failed first payment", () =>
  run(
    Effect.gen(function* () {
      expect(yield* sync("trialing")).toBe("active-full");
      yield* save("trial", true, true);
      yield* sync("past_due");
      expect(yield* searches).toMatchObject([{ on: "", paused: "email+discord" }]);
      yield* sync("active");
      expect(yield* searches).toMatchObject([{ on: "email+discord", paused: "" }]);
    }),
  ));

test("Discord alerts stay off after recovery when Discord is no longer set up", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sync("active");
      yield* save("both", true, true);
      yield* save("discord", false, true);
      yield* sync("past_due");
      yield* sql`UPDATE auth."user" SET discord_app_installed=false`;
      yield* sync("active");
      expect(yield* searches).toEqual([
        { id: "both", on: "email", paused: "", versions: [3, 2], starts: [40, 0] },
        { id: "discord", on: "", paused: "", versions: [1, 2], starts: [0, 0] },
      ]);
      expect(
        yield* sql`SELECT id FROM alerts.saved_search WHERE last_checked_at IS NOT NULL`,
      ).toEqual([{ id: "both" }]);
    }),
  ));

test("edits made while paused are kept, and alerts come back unless the edit turned them off", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const camry = { query: "camry", filters: { minYear: 2004 } };

      for (const [edit, on] of [
        [camry, "email+discord"],
        [{ query: "", filters: {} }, ""],
        [{ ...camry, emailAlertsEnabled: false }, "discord"],
        [{ ...camry, discordAlertsEnabled: false }, "email"],
      ] as const) {
        yield* sql`DELETE FROM alerts.saved_search`;
        yield* sync("active");
        yield* save("both", true, true);
        yield* sync("past_due");
        yield* mutateSavedSearch(
          "user",
          "free",
          { action: "update", id: "both", name: "both", ...edit },
          Effect.succeed(40),
        );
        yield* sync("active");
        expect(yield* searches).toMatchObject([{ on, paused: "" }]);
        expect(yield* sql`SELECT query,filters FROM alerts.saved_search`).toEqual([
          { query: edit.query, filters: JSON.stringify(edit.filters) },
        ]);
      }
    }),
  ));

for (const [name, status, price] of [
  ["a cancelled plan", "canceled", prices.fullMonthly],
  ["an expired first payment", "incomplete_expired", prices.fullMonthly],
  ["the last failed retry", "unpaid", prices.fullMonthly],
  ["an incomplete plan", "incomplete", prices.fullMonthly],
  ["a paused plan", "paused", prices.fullMonthly],
  ["a move to Lite", "active", prices.liteMonthly],
  ["an unpaid Lite plan", "past_due", prices.liteAnnual],
] as const)
  test(name + " turns alerts off for good, from active or past due", () =>
    run(
      Effect.gen(function* () {
        for (const pastDueFirst of [false, true]) {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM alerts.saved_search`;
          yield* sync("active");
          yield* save("both", true, true);

          if (pastDueFirst) yield* sync("past_due");
          yield* sync(status, price);
          const off = [{ id: "both", on: "", paused: "", versions: [2, 2], starts: [0, 0] }];
          expect(yield* searches).toEqual(off);
          yield* sync("active");
          expect(yield* searches).toEqual(off);
        }
      }),
    ),
  );

test("starting a first checkout leaves saved alert choices alone", () =>
  run(
    Effect.gen(function* () {
      yield* save("both", true, true);
      expect(yield* sync("canceled")).toBe("none");
      expect(yield* searches).toMatchObject([{ on: "email+discord", versions: [1, 1] }]);
    }),
  ));

test("a late payment failure webhook changes nothing once Stripe says active", () =>
  run(
    Effect.gen(function* () {
      const deliver = (type: string) => {
        const body = JSON.stringify({
          id: "evt_1",
          livemode: true,
          type,
          data: { object: { id: "in_1", customer: "cus_1", status: "open" } },
        });

        const time = Math.floor(Date.now() / 1000);
        const hash = createHmac("sha256", "whsec_fixture").update(`${time}.${body}`).digest("hex");

        return receiveStripeWebhook(
          new TextEncoder().encode(body).slice().buffer,
          `t=${time},v1=${hash}`,
          { stripeTransport: transport },
        );
      };

      stripe = { status: "active", price: prices.fullMonthly };
      yield* deliver("customer.subscription.updated");
      yield* save("both", true, true);
      const before = yield* searches;
      expect(yield* deliver("invoice.payment_failed")).toBe(204);
      expect(yield* searches).toEqual(before);

      stripe = { status: "past_due", price: prices.fullMonthly };
      expect(yield* deliver("invoice.payment_failed")).toBe(204);
      expect(yield* searches).toMatchObject([{ on: "", paused: "email+discord" }]);
      stripe = { status: "active", price: prices.fullMonthly };
      expect(yield* deliver("invoice.paid")).toBe(204);
      const restored = yield* searches;
      expect(restored).toMatchObject([{ on: "email+discord", paused: "", versions: [3, 3] }]);
      expect(yield* deliver("invoice.payment_failed")).toBe(204);
      expect(yield* searches).toEqual(restored);
    }),
  ));

test("unsubscribing while paused keeps email off after recovery and leaves Discord paused", () =>
  run(
    Effect.gen(function* () {
      const key = "unsubscribe-fixture";

      const request = (mode: (typeof Unsubscribe.Type)["mode"], id: string) => {
        const scope =
          mode === "disable-user"
            ? createHmac("sha256", key).update("junkyard-index:user-unsubscribe:key").digest()
            : key;

        return unsubscribe(
          { mode, id, token: createHmac("sha256", scope).update(id).digest("hex") },
          Redacted.make(key),
        );
      };

      yield* sync("active");
      yield* save("a", true, true);
      yield* save("b", true, true);
      yield* sync("past_due");

      expect(yield* request("inspect", "a")).toEqual({ kind: "confirm", name: "a" });
      expect(yield* request("disable", "a")).toEqual({ kind: "done" });
      expect(yield* request("inspect", "a")).toEqual({ kind: "already", name: "a" });
      expect(yield* searches).toMatchObject([
        { id: "a", on: "", paused: "discord" },
        { id: "b", on: "", paused: "email+discord" },
      ]);

      expect(yield* request("disable-user", "user")).toEqual({ kind: "done" });
      expect(yield* searches).toMatchObject([{ paused: "discord" }, { paused: "discord" }]);
      yield* sync("active");
      expect(yield* searches).toMatchObject([{ on: "discord" }, { on: "discord" }]);
    }),
  ));

test(
  "nothing is queued while paused, and recovery alerts only on cars that arrive afterwards",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const day = 86_400_000;
        const hour = 3_600_000;
        const first = Date.parse("2025-12-01T18:00:00Z");

        const arrive = Effect.fnUntraced(function* (vin: string, stamp: number) {
          yield* sql`INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,
          first_seen_at,last_seen_at,missing_run_count,first_sighting)
          VALUES(${vin},'pyp',2005,'Toyota','Corolla','a','Test Yard','Ohio','OH',0,0,${stamp},${stamp},0,'arrival')`;
          yield* projectSearchRows(sql`(SELECT * FROM inventory.vehicle WHERE vin=${vin}) v`);
        });

        const publish = (date: string, committed: number) =>
          sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
          VALUES('pyp','a',${date},0,repeat('b',64),1,1,${committed})`;

        const queued = sql`SELECT i.channel, i.payload::jsonb->'match'->'count' AS count,
        i.payload::jsonb->'match'->'previewVehicles'->0->>'vin' AS vin, q.cancellation
        FROM alerts.inbox_intent i JOIN alerts.inbox_queue q ON q.id='window:' || i.id
        ORDER BY i.publication_sequence, i.channel`;

        yield* sql`INSERT INTO inventory.seed(singleton,sha256,yards,vehicles) VALUES(true,repeat('a',64),1,4)`;
        yield* sql`INSERT INTO inventory.search_visibility VALUES(true,${first - day},'[]','[{"source":"pyp","publishedAt":null}]')`;
        yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES('pyp','a','Test Yard','Dayton','Ohio',0)`;
        yield* sync("active");
        yield* save("both", true, true);
        yield* sql`UPDATE alerts.saved_search SET last_checked_at=to_timestamp(${(first - day) / 1000}::float8)`;

        // Day 1 is paid, so a new car queues both channels.
        yield* arrive("1TEST000000000001", first - hour);
        yield* publish("2025-12-01", first - hour);
        expect((yield* tickInboxWindow(first)).intentsCreated).toBe(2);
        const before = { count: 1, vin: "1TEST000000000001" };
        expect(yield* queued).toEqual([
          { channel: "discord", ...before, cancellation: null },
          { channel: "email", ...before, cancellation: null },
        ]);

        // The payment fails before they are sent. Day 2's car queues nothing.
        yield* sync("past_due");
        const cancellation = "channel_no_longer_eligible";

        const cancelled = [
          { channel: "discord", ...before, cancellation },
          { channel: "email", ...before, cancellation },
        ];

        expect(yield* queued).toEqual(cancelled);
        yield* arrive("1TEST000000000002", first + day - hour);
        yield* publish("2025-12-02", first + day - hour);
        expect(yield* tickInboxWindow(first + day)).toMatchObject({
          status: "complete",
          searchesProcessed: 0,
          intentsCreated: 0,
        });

        // Another car arrives, then the payment goes through on the evening of day 2.
        yield* arrive("1TEST000000000003", first + day + hour);
        const started = Date.now();
        yield* sync("active");
        expect(yield* searches).toMatchObject([
          { on: "email+discord", versions: [3, 3], starts: [42, 42] },
        ]);

        const [resumed] = yield* sql<{ at: number }>`
        SELECT (extract(epoch FROM last_checked_at)*1000)::float8 AS at FROM alerts.saved_search`;

        expect(resumed?.at).toBeGreaterThanOrEqual(started - 1000);
        expect(resumed?.at).toBeLessThanOrEqual(Date.now() + 1000);
        // Recovery stamped the real clock. Move that moment onto this test's calendar.
        yield* sql`UPDATE alerts.saved_search SET last_checked_at=to_timestamp(${(first + day + 2 * hour) / 1000}::float8)`;

        // Day 3 publishes with nothing new: no backlog, and the old queue stays cancelled.
        yield* publish("2025-12-03", first + 2 * day - hour);
        expect(yield* tickInboxWindow(first + 2 * day)).toMatchObject({
          status: "complete",
          searchesProcessed: 1,
          intentsCreated: 0,
        });
        expect(yield* queued).toEqual(cancelled);

        yield* arrive("1TEST000000000004", first + 3 * day - hour);
        yield* publish("2025-12-04", first + 3 * day - hour);
        expect((yield* tickInboxWindow(first + 3 * day)).intentsCreated).toBe(2);
        const after = { count: 1, vin: "1TEST000000000004", cancellation: null };
        expect(yield* queued).toEqual([
          ...cancelled,
          { channel: "discord", ...after },
          { channel: "email", ...after },
        ]);
      }),
    ),
  30_000,
);
