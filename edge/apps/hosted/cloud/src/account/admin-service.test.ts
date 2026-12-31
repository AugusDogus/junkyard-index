import { describe, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createBillingHandoff } from "../migrations/billing-handoff.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createStripeBilling } from "../migrations/stripe.ts";
import type { AdminSourceRow } from "./admin-contract.ts";
import { readPausedSources } from "../source-pause.ts";
import {
  isCheckpointResumeMessage,
  loadAdminState,
  setSourcePause,
  sourceSeverity,
} from "./admin-service.ts";

function row(overrides: Partial<AdminSourceRow>): AdminSourceRow {
  return {
    source: "sample",
    todayDay: "2026-12-16",
    todayPublished: false,
    todayRejected: false,
    todayResuming: false,
    todayAttempts: 1,
    lastError: null,
    lastCompletedAt: 1797447000000,
    latestPublishedAt: 1797360000000,
    liveVehicles: 100,
    liveYards: 1,
    runs14d: 14,
    published14d: 14,
    rejected14d: 0,
    ownerPaused: false,
    flagPaused: false,
    ...overrides,
  };
}

const SAMPLE_DIGEST_1 = "1".repeat(64);
const SAMPLE_DIGEST_2 = "2".repeat(64);
const SAMPLE_DIGEST_3 = "3".repeat(64);
const SAMPLE_DIGEST_4 = "4".repeat(64);

describe("admin source status classification", () => {
  test("recognizes soft-deadline and cooldown checkpoint messages as resuming", () => {
    expect(
      isCheckpointResumeMessage("Pass soft deadline reached; checkpoint saved for resume."),
    ).toBe(true);
    expect(
      isCheckpointResumeMessage("Pass cooldown saved; checkpoint resumes after 300000 ms."),
    ).toBe(true);
    expect(
      isCheckpointResumeMessage("Pass cooldown saved; checkpoint resumes after 600000 ms."),
    ).toBe(true);
    expect(
      isCheckpointResumeMessage(
        "Pass cooldown saved; checkpoint resumes after 60000 ms (container unavailable 1/6).",
      ),
    ).toBe(true);
    expect(isCheckpointResumeMessage("Container returned HTTP 500: boom")).toBe(false);
    expect(isCheckpointResumeMessage(null)).toBe(false);
  });

  test("sorts real errors and rejections ahead of paused, resuming, pending, and published", () => {
    const errored = row({ source: "allied", lastError: "Allied request timeout" });
    const rejected = row({ source: "oem", todayRejected: true });
    const paused = row({ source: "alsauto", flagPaused: true });

    const resuming = row({
      source: "hollanderstores",
      todayResuming: true,
      lastError: "Pass soft deadline reached; checkpoint saved for resume.",
    });

    const pending = row({ source: "pickapartva" });
    const published = row({ source: "pyp", todayPublished: true });

    expect(sourceSeverity(errored)).toBe(0);
    expect(sourceSeverity(rejected)).toBe(1);
    expect(sourceSeverity(paused)).toBe(2);
    expect(sourceSeverity(resuming)).toBe(3);
    expect(sourceSeverity(pending)).toBe(4);
    expect(sourceSeverity(published)).toBe(5);
  });
});

describe("admin analytics projection", () => {
  test("combines Stripe + legacy Polar subscriptions, billing events, and parts bounties", async () => {
    const state = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* createInventory;
        yield* createSourcePause;
        yield* createIngestionSourceDay;
        yield* createCrawlerPublication;
        yield* addPublicationClock;
        yield* createAuth;
        yield* createAlertPreferences;
        yield* createAlertHandoff;
        yield* createBillingHandoff;
        yield* createStripeBilling;
        yield* createBountyBoard;
        yield* addOfferDeliveryMethod;

        yield* sql`
          INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
          VALUES
            ('u-stripe-full', 'Stripe Full', 's1@example.invalid', true, now(), now()),
            ('u-stripe-trial', 'Stripe Trial', 's2@example.invalid', true, now(), now()),
            ('u-stripe-attn', 'Stripe PastDue', 's3@example.invalid', true, now(), now()),
            ('u-stripe-checkout', 'Stripe Checkout', 's4@example.invalid', false, now(), now()),
            ('u-polar-full', 'Polar Full', 'p1@example.invalid', true, now(), now()),
            ('u-polar-free', 'Polar Free', 'p2@example.invalid', true, now(), now()),
            ('deleted-user', 'Deleted user', 'deleted-user', false, now(), now())
        `;

        yield* sql`
          INSERT INTO billing.stripe_customer(
            user_id, customer_id, live, overview, subscription, paid_until, digest, synced_at,
            checkout_key, checkout_price, checkout_expires_at
          ) VALUES
            (
              'u-stripe-full', 'cus_full1', true, 'active-full',
              '{"id":"sub_1","status":"active","cancel_at_period_end":false}'::jsonb,
              now() + interval '30 days', ${SAMPLE_DIGEST_1}, '2026-12-20T18:00:00Z'::timestamptz,
              NULL, NULL, NULL
            ),
            (
              'u-stripe-trial', 'cus_trial1', true, 'active-full',
              '{"id":"sub_2","status":"trialing","cancel_at_period_end":false}'::jsonb,
              now() + interval '7 days', ${SAMPLE_DIGEST_2}, '2026-12-21T12:00:00Z'::timestamptz,
              NULL, NULL, NULL
            ),
            (
              'u-stripe-attn', 'cus_attn1', true, 'needs_attention',
              '{"id":"sub_3","status":"past_due","cancel_at_period_end":false}'::jsonb,
              NULL, ${SAMPLE_DIGEST_3}, '2026-12-19T09:00:00Z'::timestamptz,
              NULL, NULL, NULL
            ),
            (
              'u-stripe-checkout', 'cus_chk1', true, 'none',
              NULL, NULL, NULL, NULL,
              '00000000-0000-4000-8000-000000000001'::uuid, 'price_full_m', now() + interval '30 minutes'
            )
        `;

        yield* sql`
          INSERT INTO billing.polar_customer(user_id, customer_id, tier)
          VALUES
            ('u-polar-full', 'pol_1', 'full'),
            ('u-polar-free', 'pol_2', 'free')
        `;

        yield* sql`
          INSERT INTO billing.polar_delivery(delivery_id, digest, event, outcome, received_at)
          VALUES (
            'pol-del-1',
            ${SAMPLE_DIGEST_4},
            '{"type":"subscription.updated"}'::jsonb,
            'applied',
            '2026-12-20T22:00:00Z'::timestamptz
          )
        `;

        yield* sql`
          INSERT INTO bounties.puller_profile(
            user_id, display_name, home_zip, metro_area, frequent_yards, payout_status
          ) VALUES
            ('u-stripe-full', 'Sam Puller', '07059', 'Warren, NJ', 'Central Auto', 'enabled'),
            ('u-polar-free', 'Alex Puller', '60448', 'Mokena, IL', 'Joliet U-Pull-It', 'pending')
        `;

        yield* sql`
          INSERT INTO bounties.bounty(
            id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max,
            make, model, destination_zip, bounty_cents, shipping_cents, platform_fee_bps,
            platform_fee_cents, escrow_status
          ) VALUES
            (
              '10000000-0000-4000-8000-000000000001'::uuid,
              'u-polar-full', 'Vincent V.', 'open', 'Oil pump plate', 2006, 2006,
              'Subaru', 'B9 Tribeca', '07059', 10000, 3500, 1500, 1500, 'unfunded'
            ),
            (
              '10000000-0000-4000-8000-000000000002'::uuid,
              'u-stripe-full', 'Claude G.', 'claimed', 'Wheel / Rim', 2004, 2004,
              'Ford', 'Mustang', '60448', 12000, 3000, 1500, 1800, 'funded_held'
            ),
            (
              '10000000-0000-4000-8000-000000000003'::uuid,
              'u-stripe-trial', 'Pat B.', 'completed', 'LED Headlight', 2018, 2018,
              'BMW', '330i', '78701', 20000, 4000, 1500, 3000, 'payout_released'
            )
        `;

        yield* sql`
          INSERT INTO bounties.offer(
            bounty_id, puller_user_id, puller_display_name, offer_cents, shipping_cents,
            yard_name, eta_days, status
          ) VALUES (
            '10000000-0000-4000-8000-000000000001'::uuid,
            'u-stripe-full', 'Sam Puller', 10000, 3500, 'Central Auto', 2, 'pending'
          )
        `;

        return yield* loadAdminState();
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    expect(state.analytics.usersTotal).toBe(6);
    expect(state.analytics.usersVerified).toBe(5);

    expect(state.analytics.paidByTier).toEqual([
      { provider: "stripe", tier: "full", count: 1 },
      { provider: "stripe", tier: "full (trial)", count: 1 },
      { provider: "stripe", tier: "needs_attention", count: 1 },
      { provider: "stripe", tier: "none", count: 1 },
      { provider: "polar", tier: "full", count: 1 },
      { provider: "polar", tier: "free", count: 1 },
    ]);

    expect(
      state.analytics.recentDeliveries.map((d) => [d.provider, d.eventType, d.outcome]),
    ).toEqual([
      ["stripe", "checkout.started", "checkout_open"],
      ["stripe", "subscription.trialing (full)", "synced"],
      ["polar", "subscription.updated", "applied"],
      ["stripe", "subscription.active (full)", "synced"],
      ["stripe", "subscription.past_due", "needs_attention"],
    ]);

    expect(state.analytics.bounties).toEqual({
      openCount: 1,
      openGrossCents: 13500,
      inProgressCount: 1,
      fundedEscrowCount: 1,
      fundedEscrowCents: 15000,
      completedCount: 1,
      completedGrossCents: 24000,
      completedPlatformFeeCents: 3000,
      pendingOffersCount: 1,
      pullersTotal: 2,
      pullersPayoutReady: 1,
    });
  });

  test("excludes internal QA accounts from user, saved-search, paid-tier, and billing-event KPIs", async () => {
    const state = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* createInventory;
        yield* createSourcePause;
        yield* createIngestionSourceDay;
        yield* createCrawlerPublication;
        yield* addPublicationClock;
        yield* createAuth;
        yield* createAlertPreferences;
        yield* createAlertHandoff;
        yield* createBillingHandoff;
        yield* createStripeBilling;
        yield* createBountyBoard;
        yield* addOfferDeliveryMethod;

        yield* sql`
          INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
          VALUES
            ('u-real-full', 'Real Customer', 'customer@example.invalid', true, now(), now()),
            ('u-qa-full', 'QA Full', 'qa-full@junkyardindex.com', true, now(), now()),
            ('u-qa-flagged', 'QA Flagged', 'qa-alt@example.invalid', true, now(), now())
        `;

        yield* sql`
          INSERT INTO billing.stripe_customer(
            user_id, customer_id, live, overview, subscription, paid_until, digest, synced_at,
            checkout_key, checkout_price, checkout_expires_at
          ) VALUES
            (
              'u-real-full', 'cus_real1', true, 'active-full',
              '{"id":"sub_real","status":"active","cancel_at_period_end":false}'::jsonb,
              now() + interval '30 days', ${SAMPLE_DIGEST_1}, '2026-12-22T12:00:00Z'::timestamptz,
              NULL, NULL, NULL
            ),
            (
              'u-qa-full', 'cus_qa_internal_full', true, 'active-full',
              '{"status":"active","qa":true}'::jsonb,
              '2099-01-01T00:00:00Z'::timestamptz, ${SAMPLE_DIGEST_2}, '2026-12-22T16:00:00Z'::timestamptz,
              NULL, NULL, NULL
            ),
            (
              'u-qa-flagged', 'cus_qa_internal_alt', true, 'active-lite',
              '{"status":"active","qa":true}'::jsonb,
              '2099-01-01T00:00:00Z'::timestamptz, ${SAMPLE_DIGEST_3}, '2026-12-22T16:05:00Z'::timestamptz,
              NULL, NULL, NULL
            )
        `;

        yield* sql`
          INSERT INTO billing.polar_customer(user_id, customer_id, tier)
          VALUES ('u-qa-full', 'pol_qa', 'full')
        `;

        yield* sql`
          INSERT INTO alerts.saved_search(id, user_id, name, query, filters, email_alerts_enabled)
          VALUES
            ('ss-real', 'u-real-full', 'Real Civic', 'Civic', '{}', true),
            ('ss-qa', 'u-qa-full', 'QA Civic', 'Civic', '{}', true)
        `;

        return yield* loadAdminState();
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    // u-qa-full is excluded by email; u-qa-flagged has non-QA email so counts as user,
    // but its cus_qa_internal_* / qa:true subscription is excluded from paidByTier and deliveries.
    expect(state.analytics.usersTotal).toBe(2);
    expect(state.analytics.usersVerified).toBe(2);
    expect(state.analytics.signups7d).toBe(2);
    expect(state.analytics.signups30d).toBe(2);
    expect(state.alerts.savedSearchesTotal).toBe(1);
    expect(state.alerts.emailEnabled).toBe(1);
    expect(state.analytics.paidByTier).toEqual([{ provider: "stripe", tier: "full", count: 1 }]);
    expect(state.analytics.recentDeliveries).toHaveLength(1);
    expect(state.analytics.recentDeliveries[0]?.deliveryId).toContain("cus_real1");
  });
});

describe("admin source pause", () => {
  const withPauses = <A, E>(
    authority: "incumbent" | "native",
    use: Effect.Effect<A, E, SqlClient.SqlClient>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`CREATE SCHEMA inventory`;
        yield* createSourcePause;
        yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
          VALUES (true, 1, '["upullrparts"]'::jsonb, '[]'::jsonb, ${authority})`;

        return yield* use;
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

  test("pauses and resumes a source, and leaves the other pauses alone", async () => {
    const seen = await withPauses(
      "native",
      Effect.gen(function* () {
        const pause = yield* setSourcePause("pratt", true);
        const paused = yield* readPausedSources(Date.now());
        const resume = yield* setSourcePause("pratt", false);
        const resumed = yield* readPausedSources(Date.now());

        return { pause, paused, resume, resumed };
      }),
    );

    expect(seen.pause).toBeNull();
    expect([...seen.paused].sort()).toEqual(["pratt", "upullrparts"]);
    expect(seen.resume).toBeNull();
    expect([...seen.resumed]).toEqual(["upullrparts"]);
  });

  test("refuses unknown and retired sources, and controls owned elsewhere", async () => {
    const native = await withPauses(
      "native",
      Effect.gen(function* () {
        const unknown = yield* setSourcePause("not-a-yard", true);
        const retired = yield* setSourcePause("brandywine", true);

        return { unknown, retired, paused: yield* readPausedSources(Date.now()) };
      }),
    );

    expect(native.unknown).toContain("Unknown source");
    expect(native.retired).toContain("retired");
    expect([...native.paused]).toEqual(["upullrparts"]);
    expect(await withPauses("incumbent", setSourcePause("pratt", true))).toContain("incumbent");
  });
});
