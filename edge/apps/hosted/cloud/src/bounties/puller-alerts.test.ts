import { describe, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPullerEmailAlerts } from "../migrations/puller-email-alerts.ts";
import { createSearch } from "../migrations/search.ts";
import { findNearbyBountiesForSavedSearches } from "./nearby.ts";
import {
  formatNewBountyPullerAlertEmail,
  matchPullersForBounty,
  notifyMatchingPullersForNewBounty,
  type LiveDonorYard,
  type NewBountyAlertTarget,
  type RegisteredPullerCandidate,
} from "./puller-alerts.ts";
import { listBountyBoard, mutateBounty, type ZipGeoLookup } from "./store.ts";

const sampleBounty: NewBountyAlertTarget = {
  id: "10000000-0000-4000-8000-000000000099",
  buyerUserId: "buyer-1",
  partName: "Oil pump plate and gears",
  yearMin: 2006,
  yearMax: 2006,
  make: "Subaru",
  model: "B9 Tribeca",
  preferredYard: null,
  destinationZip: "07059",
  destinationCity: "Warren",
  destinationState: "NJ",
  destinationLat: 40.634,
  destinationLng: -74.501,
  deliveryPreference: "ship_to_me",
  bountyCents: 10000,
  platformFeeCents: 1500,
  shippingCents: 3500,
};

const sampleDonorYards: readonly LiveDonorYard[] = [
  {
    locationName: "Central Auto Liquidators",
    locationCity: "Franklin",
    stateAbbr: "NJ",
    lat: 40.5,
    lng: -74.55,
    vehicleCount: 3,
  },
  {
    locationName: "Wrench-A-Part Austin",
    locationCity: "Austin",
    stateAbbr: "TX",
    lat: 30.35,
    lng: -97.7,
    vehicleCount: 2,
  },
];

describe("matchPullersForBounty", () => {
  test("matches by radius, state, and favorite yard while excluding creator, opted-out, and non-shippers", () => {
    const pullers: readonly RegisteredPullerCandidate[] = [
      {
        userId: "buyer-1",
        email: "buyer@example.invalid",
        displayName: "Creator",
        stateAbbr: "NJ",
        lat: 40.52,
        lng: -74.54,
        frequentYards: "Central Auto Liquidators",
        canShip: true,
        emailAlertsEnabled: true,
      },
      {
        userId: "puller-opted-out",
        email: "off@example.invalid",
        displayName: "Paused Puller",
        stateAbbr: "NJ",
        lat: 40.52,
        lng: -74.54,
        frequentYards: "Central Auto Liquidators",
        canShip: true,
        emailAlertsEnabled: false,
      },
      {
        userId: "puller-local-only",
        email: "noship@example.invalid",
        displayName: "Local Only",
        stateAbbr: "NJ",
        lat: 40.52,
        lng: -74.54,
        frequentYards: "Central Auto Liquidators",
        canShip: false,
        emailAlertsEnabled: true,
      },
      {
        userId: "puller-radius-tx",
        email: "tx-radius@example.invalid",
        displayName: "Austin Puller",
        stateAbbr: "TX",
        lat: 30.27,
        lng: -97.74,
        frequentYards: "LKQ Austin",
        canShip: true,
        emailAlertsEnabled: true,
      },
      {
        userId: "puller-fav-yard",
        email: "fav@example.invalid",
        displayName: "Fav Yard Puller",
        stateAbbr: "PA",
        lat: null,
        lng: null,
        frequentYards: "Harry's U-Pull It, Central Auto Liquidators",
        canShip: true,
        emailAlertsEnabled: true,
      },
      {
        userId: "puller-state-only",
        email: "state@example.invalid",
        displayName: "State Puller",
        stateAbbr: "NJ",
        lat: null,
        lng: null,
        frequentYards: "Other Yard",
        canShip: true,
        emailAlertsEnabled: true,
      },
      {
        userId: "puller-far",
        email: "far@example.invalid",
        displayName: "Seattle Puller",
        stateAbbr: "WA",
        lat: 47.6,
        lng: -122.33,
        frequentYards: "Pick-n-Pull Seattle",
        canShip: true,
        emailAlertsEnabled: true,
      },
    ];

    const matches = matchPullersForBounty(sampleBounty, sampleDonorYards, pullers);
    const matchedIds = matches.map((m) => m.puller.userId);

    expect(matchedIds).toEqual(["puller-fav-yard", "puller-radius-tx", "puller-state-only"]);
  });

  test("caps matched recipients at maxRecipients", () => {
    const pullers: RegisteredPullerCandidate[] = Array.from({ length: 65 }, (_, index) => ({
      userId: `puller-${String(index).padStart(2, "0")}`,
      email: `p${index}@example.invalid`,
      displayName: `Puller ${index}`,
      stateAbbr: "NJ",
      lat: 40.5,
      lng: -74.55,
      frequentYards: "Central Auto Liquidators",
      canShip: true,
      emailAlertsEnabled: true,
    }));

    const matches = matchPullersForBounty(sampleBounty, sampleDonorYards, pullers);
    expect(matches.length).toBe(50);
  });
});

describe("formatNewBountyPullerAlertEmail", () => {
  test("names the destination by city and state, then state, then three ZIP digits", () => {
    const text = (destinationCity: string | null, destinationState: string | null) =>
      formatNewBountyPullerAlertEmail(
        { ...sampleBounty, destinationCity, destinationState },
        {
          puller: {
            userId: "puller-1",
            email: "puller@example.invalid",
            displayName: "Pat",
            stateAbbr: "NJ",
            lat: null,
            lng: null,
            frequentYards: "",
            canShip: true,
            emailAlertsEnabled: true,
          },
          matchedYards: [],
          closestDistanceMiles: null,
          matchedByFavoriteYard: false,
        },
        0,
      ).text;

    expect(text("Warren", "NJ")).toContain("Destination: Warren, NJ.");
    expect(text(null, "NJ")).toContain("Destination: NJ.");
    expect(text(null, null)).toContain("Destination: 070xx.");
    expect(text("Warren", "NJ") + text(null, null)).not.toContain("07059");
  });

  test("formats net puller payout separately from shipping with zero em dashes and deep links", () => {
    const email = formatNewBountyPullerAlertEmail(
      sampleBounty,
      {
        puller: {
          userId: "puller-1",
          email: "sam@example.invalid",
          displayName: "Sam Puller",
          stateAbbr: "NJ",
          lat: 40.5,
          lng: -74.55,
          frequentYards: "Central Auto Liquidators",
          canShip: true,
          emailAlertsEnabled: true,
        },
        matchedYards: [
          {
            locationName: "Central Auto Liquidators",
            locationCity: "Franklin",
            stateAbbr: "NJ",
            distanceMiles: 9,
            vehicleCount: 3,
          },
        ],
        closestDistanceMiles: 9,
        matchedByFavoriteYard: true,
      },
      5,
    );

    expect(email.subject).toContain("$85 net");
    expect(email.subject).toContain("2006 Subaru B9 Tribeca");
    expect(email.subject).not.toContain("$100");
    expect(email.subject).not.toContain("$120");
    expect(email.subject).not.toContain("$135");
    expect(email.subject).not.toContain("—");

    expect(email.text).toContain("You earn $85 + $35 shipping");
    expect(email.text).not.toContain("$120");
    expect(email.text).not.toContain("$135");
    expect(email.text).not.toContain("—");
    expect(email.text).toContain("5 cars in yards");
    expect(email.text).toContain("Central Auto Liquidators");
    expect(email.text).toContain(
      "https://junkyardindex.com/bounties?bounty=10000000-0000-4000-8000-000000000099",
    );
    expect(email.text).toContain("https://junkyardindex.com/bounties?action=become-puller");
    expect(email.html).not.toContain("—");
    expect(email.html).toContain("https://junkyardindex.com/icon.png");
    expect(email.html).toContain("View request");
    expect(Buffer.byteLength(email.html, "utf8")).toBeLessThan(102_400);
  });

  test("escapes XSS characters in puller, part, and yard names inside shared layout", () => {
    const xss = `<script>alert("x" & 'y')</script>`;

    const email = formatNewBountyPullerAlertEmail(
      { ...sampleBounty, partName: `Headlight ${xss}` },
      {
        puller: {
          userId: "puller-xss",
          email: "sam@example.invalid",
          displayName: `Sam ${xss}`,
          stateAbbr: "NJ",
          lat: 40.5,
          lng: -74.55,
          frequentYards: "Central",
          canShip: true,
          emailAlertsEnabled: true,
        },
        matchedYards: [
          {
            locationName: `Yard ${xss}`,
            locationCity: "Franklin",
            stateAbbr: "NJ",
            distanceMiles: 5,
            vehicleCount: 1,
          },
        ],
        closestDistanceMiles: 5,
        matchedByFavoriteYard: true,
      },
      1,
    );

    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain(
      "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;",
    );
    expect(email.html).not.toContain("\u2014");
    expect(Buffer.byteLength(email.html, "utf8")).toBeLessThan(102_400);
  });
});

const stubZip: ZipGeoLookup = (zip) => {
  switch (zip) {
    case "78701":
      return Effect.succeed({ city: "Austin", stateAbbr: "TX", lat: 30.2672, lng: -97.7431 });
    case "07059":
      return Effect.succeed({ city: "Warren", stateAbbr: "NJ", lat: 40.634, lng: -74.501 });
    default:
      return Effect.succeed({ city: "Seattle", stateAbbr: "WA", lat: 47.6062, lng: -122.3321 });
  }
};

describe("PGlite puller alerts & saved-search discovery integration", () => {
  test("persists email_alerts_enabled, isolates send failures, and surfaces nearby bounties for saved searches", async () => {
    const delivered: { readonly to: string; readonly subject: string; readonly text: string }[] =
      [];

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createInventory;
        yield* createSearch;
        yield* createYardPoints;
        yield* createAuth;
        yield* createBountyBoard;
        yield* addOfferDeliveryMethod;
        yield* createBountyProblems;
        yield* addPullerEmailAlerts;

        yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, location_zip_code, location_lat, location_lng, created_at, updated_at)
          VALUES
            ('buyer-1', 'Rob Buyer', 'rob@example.invalid', true, '07059', 40.634, -74.501, now(), now()),
            ('puller-ok', 'Sam Puller', 'sam@example.invalid', true, '78701', 30.2672, -97.7431, now(), now()),
            ('puller-fail', 'Flaky Puller', 'flaky@example.invalid', true, '78701', 30.27, -97.74, now(), now()),
            ('puller-off', 'Quiet Puller', 'quiet@example.invalid', true, '78701', 30.27, -97.74, now(), now())`;

        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
          VALUES ('wrenchapart', 'austin', 'Wrench-A-Part Austin', 'Austin', 'Texas', 30.35, -97.70, 1000)`;

        yield* sql`INSERT INTO inventory.vehicle(
          vin, source, year, make, model, location_code, location_name, state, state_abbr,
          lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          'WBA8B9G56JNU12345', 'wrenchapart', 2018, 'BMW', '330i', 'austin',
          'Wrench-A-Part Austin', 'Texas', 'TX', 30.35, -97.70, 1000, 1000
        )`;

        yield* sql`INSERT INTO search.vehicle(
          vin, search_vin, source, location_code, service, make, make_aliases, year, color,
          known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
        ) VALUES (
          'WBA8B9G56JNU12345', 'WBA8B9G56JNU12345', 'wrenchapart', 'austin', 'self_service',
          'BMW', ARRAY['bmw'], 2018, 'Black', 1, 1790000000, 1790000000, true,
          ARRAY[]::text[], ARRAY['bmw', '330i'], to_tsvector('simple', 'BMW 330i'),
          ${JSON.stringify({
            objectID: "WBA8B9G56JNU12345",
            vin: "WBA8B9G56JNU12345",
            year: 2018,
            make: "BMW",
            model: "330i",
            trim: "M Sport",
            locationName: "Wrench-A-Part Austin",
            locationCity: "Austin",
            stateAbbr: "TX",
            row: "14",
            _geoloc: { lat: 30.35, lng: -97.7 },
          })}::jsonb
        )`;

        // Buyer also has a puller profile (must never receive alert for own bounty)
        yield* mutateBounty(
          "buyer-1",
          "Rob B.",
          {
            action: "save_puller_profile",
            displayName: "Rob Puller",
            homeZip: "78701",
            metroArea: "Austin, TX",
            frequentYards: "Wrench-A-Part Austin",
            canShip: true,
            emailAlertsEnabled: true,
          },
          stubZip,
        );

        // Two enabled pullers + one opted-out puller
        yield* mutateBounty(
          "puller-ok",
          "Sam P.",
          {
            action: "save_puller_profile",
            displayName: "Sam Puller",
            homeZip: "78701",
            metroArea: "Austin, TX",
            frequentYards: "Wrench-A-Part Austin",
            canShip: true,
            emailAlertsEnabled: true,
          },
          stubZip,
        );

        yield* mutateBounty(
          "puller-fail",
          "Flaky P.",
          {
            action: "save_puller_profile",
            displayName: "Flaky Puller",
            homeZip: "78701",
            metroArea: "Austin, TX",
            frequentYards: "Wrench-A-Part Austin",
            canShip: true,
            emailAlertsEnabled: true,
          },
          stubZip,
        );

        yield* mutateBounty(
          "puller-off",
          "Quiet P.",
          {
            action: "save_puller_profile",
            displayName: "Quiet Puller",
            homeZip: "78701",
            metroArea: "Austin, TX",
            frequentYards: "Wrench-A-Part Austin",
            canShip: true,
            emailAlertsEnabled: false,
          },
          stubZip,
        );

        const quietBoard = yield* listBountyBoard(
          { status: "open" },
          { id: "puller-off", displayName: "Quiet P." },
          true,
        );

        const created = yield* mutateBounty(
          "buyer-1",
          "Rob B.",
          {
            action: "create_bounty",
            partName: "Adaptive LED headlight",
            yearMin: 2016,
            yearMax: 2019,
            make: "BMW",
            model: "330i",
            destinationZip: "07059",
            deliveryPreference: "ship_to_me",
            bountyCents: 10000,
            shippingCents: 3500,
          },
          stubZip,
        );

        const fanout = yield* notifyMatchingPullersForNewBounty(created.id, (params) => {
          if (params.to === "flaky@example.invalid") {
            return Effect.fail(new Error("Simulated SMTP outage"));
          }

          delivered.push({ to: params.to, subject: params.subject, text: params.text });

          return Effect.void;
        });

        // Saved-search discovery for Sam (Austin) vs buyer (excluded from own bounty)
        const forSam = yield* findNearbyBountiesForSavedSearches("puller-ok", [
          {
            id: "s-1",
            name: "Austin BMWs",
            query: "bmw",
            filters: { salvageYards: ["Wrench-A-Part Austin"] },
            emailAlertsEnabled: true,
            discordAlertsEnabled: false,
          },
        ]);

        const forBuyer = yield* findNearbyBountiesForSavedSearches("buyer-1", [
          {
            id: "s-2",
            name: "Own search",
            query: "bmw",
            filters: { near: { lat: 30.35, lng: -97.7, radiusMiles: 50 } },
            emailAlertsEnabled: true,
            discordAlertsEnabled: false,
          },
        ]);

        return { quietBoard, fanout, forSam, forBuyer, createdId: created.id };
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    expect(
      result.quietBoard.viewer.kind === "account"
        ? result.quietBoard.viewer.pullerProfile?.emailAlertsEnabled
        : null,
    ).toBe(false);

    expect(result.fanout).toEqual({ attempted: 2, sent: 1, failed: 1 });
    expect(delivered.length).toBe(1);
    expect(delivered[0]?.to).toBe("sam@example.invalid");
    expect(delivered[0]?.text).toContain("You earn $85 + $35 shipping");
    expect(delivered[0]?.text).toContain(
      `https://junkyardindex.com/bounties?bounty=${result.createdId}`,
    );

    expect(result.forBuyer).toEqual([]);
    expect(result.forSam).toEqual([
      {
        id: result.createdId,
        partName: "Adaptive LED headlight",
        yearMin: 2016,
        yearMax: 2019,
        make: "BMW",
        model: "330i",
        pullerPayoutCents: 8500,
        shippingCents: 3500,
        distanceMiles: 6,
      },
    ]);
  });
});
