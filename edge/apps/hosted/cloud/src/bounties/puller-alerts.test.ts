import { describe, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import type { SavedSearchRow } from "@junkyard-index/search/saved-search";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createPullerAlerts } from "../migrations/bounty-puller-alert.ts";
import {
  createVisibility,
  hideSources,
  publishEverySource,
} from "../search-visibility-fixtures.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPullerEmailAlerts } from "../migrations/puller-email-alerts.ts";
import { createSearch } from "../migrations/search.ts";
import { findNearbyBountiesForSavedSearches } from "./nearby.ts";
import {
  formatNewBountyPullerAlertEmail,
  matchPullersForBounty,
  notifyMatchingPullersForNewBounty,
  notifyPullersOfChange,
  type LiveDonorYard,
  type NewBountyAlertTarget,
  type PullerEmailSender,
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

const vegasPickup: NewBountyAlertTarget = {
  ...sampleBounty,
  yearMin: 2001,
  yearMax: 2005,
  make: "Honda",
  model: "Civic",
  preferredYard: "Nevada Pic-A-Part North Las Vegas",
  destinationZip: "89030",
  destinationCity: "North Las Vegas",
  destinationState: "NV",
  destinationLat: 36.22,
  destinationLng: -115.12,
  deliveryPreference: "local_pickup",
  shippingCents: 0,
};

function civicYard(locationCity: string, stateAbbr: string, lat: number, lng: number) {
  return {
    locationName: locationCity + " Auto",
    locationCity,
    stateAbbr,
    lat,
    lng,
    vehicleCount: 1,
  };
}

const vegasYard = {
  ...civicYard("North Las Vegas", "NV", 36.24, -115.1),
  locationName: "Nevada Pic-A-Part North Las Vegas",
};

// Synthetic locations 2,043, 2,065, 1,936, 1,381, 195 and 376 miles from the buyer.
const newYork = civicYard("Farmington", "NY", 42.87, -77.412);

const remoteYards = [
  newYork,
  civicYard("Richmond", "VA", 37.5, -77.552),
  civicYard("Savannah", "GA", 32.1, -81.454),
  civicYard("Geneseo", "IL", 41.6, -90.279),
  civicYard("Riverside", "CA", 33.97, -117.202),
  civicYard("Santa Cruz", "CA", 36.97, -121.834),
];

function pullerAt(yard: LiveDonorYard): RegisteredPullerCandidate {
  return {
    userId: yard.locationCity,
    email: yard.locationCity.replaceAll(" ", "") + "@example.invalid",
    displayName: yard.locationCity,
    stateAbbr: yard.stateAbbr,
    lat: yard.lat,
    lng: yard.lng,
    frequentYards: yard.locationName,
    canShip: true,
    emailAlertsEnabled: true,
  };
}

describe("North Las Vegas Civic pickup", () => {
  test("a matching Civic near a distant puller cannot qualify them for pickup", () => {
    const pullers = remoteYards.map(pullerAt);
    expect(matchPullersForBounty(vegasPickup, [vegasYard, ...remoteYards], pullers)).toEqual([]);
    const shippingOptions: NewBountyAlertTarget["deliveryPreference"][] = ["either", "ship_to_me"];

    for (const deliveryPreference of shippingOptions) {
      const bounty = { ...vegasPickup, deliveryPreference };
      expect(matchPullersForBounty(bounty, remoteYards, pullers)).toHaveLength(6);
      expect(
        matchPullersForBounty(bounty, remoteYards, [{ ...pullerAt(newYork), canShip: false }]),
      ).toEqual([]);
    }
  });

  test.each([
    { deliveryPreference: "local_pickup", canShip: true },
    { deliveryPreference: "either", canShip: false },
  ])(
    "distant favorites must name the full pickup yard for $deliveryPreference",
    ({ deliveryPreference, canShip }) => {
      const branch = { ...vegasYard, locationName: "Pick-n-Pull Las Vegas" };
      const auto = { ...vegasYard, locationName: "Vegas Auto" };

      const bounty: NewBountyAlertTarget = {
        ...vegasPickup,
        deliveryPreference,
        preferredYard: null,
      };

      for (const home of [newYork, civicYard("Sacramento", "CA", 38.58, -121.49)]) {
        const puller = (frequentYards: string) => ({ ...pullerAt(home), canShip, frequentYards });

        for (const favorite of ["Pick", "Pull", "Auto", "Pick-n-Pull"]) {
          expect(matchPullersForBounty(bounty, [branch, auto], [puller(favorite)])).toEqual([]);
        }

        const named = { ...bounty, preferredYard: branch.locationName };
        expect(matchPullersForBounty(named, [], [puller("Pick")])).toEqual([]);
        expect(
          matchPullersForBounty(
            { ...bounty, preferredYard: "Pick-n-Pull" },
            [],
            [puller("Pick-n-Pull Rochester")],
          ),
        ).toEqual([]);

        const regular = puller("PICK N PULL Las Vegas");
        expect(matchPullersForBounty(named, [], [regular])).toHaveLength(1);
        expect(matchPullersForBounty(bounty, [branch], [regular])).toHaveLength(1);
      }
    },
  );

  test.each(["local_pickup", "either"])(
    "matching chain names alone cannot qualify a distant non-shipper for %s",
    (deliveryPreference) => {
      const branch = { ...vegasYard, locationName: "Pick-n-Pull Las Vegas" };
      const puller = { ...pullerAt(newYork), canShip: false };

      for (const donors of [[], [branch], [{ ...vegasYard, locationName: "Pick-n-Pull" }]]) {
        const matches = (preferredYard: string) =>
          matchPullersForBounty({ ...vegasPickup, deliveryPreference, preferredYard }, donors, [
            { ...puller, frequentYards: preferredYard },
          ]);

        for (const name of [
          "Pick-n-Pull",
          "Pick and Pull",
          "Pick & Pull",
          "Pull & Save",
          "PullAPart",
          "WrenchAPart",
          "UPullIt",
          "LKQ",
          "Nevada Pic-A-Part",
          "Auto Parts",
          "Junk Yard",
          "Salvage",
          "Used Auto Parts",
          "Auto Recyclers",
        ]) {
          expect(matches(name), name).toHaveLength(0);
        }

        expect(matches(branch.locationName)).toHaveLength(1);
        expect(matches("Nevada Pic-A-Part North Las Vegas")).toHaveLength(1);
        expect(matches("Wrench-A-Part Austin")).toHaveLength(1);
        expect(matches("Central Auto Liquidators")).toHaveLength(1);
      }
    },
  );

  test("a partial favorite still ranks a local or shipping match", () => {
    const branch = { ...vegasYard, locationName: "Pick-n-Pull Las Vegas" };
    const regular = { ...pullerAt(newYork), frequentYards: "Pick-n-Pull" };
    const local = { ...pullerAt(vegasYard), frequentYards: "Pick-n-Pull" };
    const [nearby] = matchPullersForBounty(vegasPickup, [branch], [local]);
    expect(nearby?.matchedByFavoriteYard).toBe(true);

    const shipping: NewBountyAlertTarget["deliveryPreference"][] = ["ship_to_me", "either"];

    for (const deliveryPreference of shipping) {
      const bounty = { ...vegasPickup, deliveryPreference };
      const [match] = matchPullersForBounty(bounty, [branch], [regular]);
      expect(match?.matchedByFavoriteYard).toBe(true);
    }
  });

  test("qualifies nearby pullers and preferred yard regulars even without donors", () => {
    const henderson = pullerAt(civicYard("Henderson", "NV", 36.04, -114.98));
    const arizona = pullerAt(civicYard("Willow Beach", "AZ", 35.87, -114.66));
    const regular = { ...pullerAt(newYork), frequentYards: vegasYard.locationName };
    const renoYard = civicYard("Reno", "NV", 39.53, -119.81);
    const reno = pullerAt(renoYard);
    const unknown = { ...reno, userId: "unknown", lat: null };
    const pullers = [henderson, arizona, regular, reno, unknown];

    const ids = (yards: readonly LiveDonorYard[]) =>
      matchPullersForBounty(vegasPickup, yards, pullers)
        .map(({ puller }) => puller.userId)
        .sort();

    const expected = ["Farmington", "Henderson", "Willow Beach", "unknown"];
    expect(ids([])).toEqual(expected);
    expect(
      ids([vegasYard, renoYard, { ...vegasYard, locationName: "Other Yard", lat: null }]),
    ).toEqual(expected);
  });

  test("uses the named yard outside the radius and falls back to state for missing coordinates", () => {
    const reno = civicYard("Reno", "NV", 39.53, -119.81);
    const renoPuller = { ...pullerAt(reno), frequentYards: "" };
    const named = { ...vegasPickup, preferredYard: "RENO-AUTO" };
    expect(matchPullersForBounty(named, [reno], [renoPuller])).toHaveLength(1);

    for (const preferredYard of ["Reno", "Reno Auto North"]) {
      expect(
        matchPullersForBounty({ ...vegasPickup, preferredYard }, [reno], [renoPuller]),
      ).toEqual([]);
    }

    const unknown = { ...vegasPickup, destinationLat: null, preferredYard: null };
    const regular = { ...pullerAt(newYork), frequentYards: vegasYard.locationName };
    const [match] = matchPullersForBounty(unknown, [newYork, vegasYard], [regular]);
    expect(match?.matchedYards.map((yard) => yard.locationName)).toEqual([vegasYard.locationName]);
    expect(matchPullersForBounty(unknown, [newYork], [pullerAt(newYork)])).toEqual([]);
  });

  test("a shared pickup area yard can reach a puller outside the buyer radius", () => {
    const kingman = { ...pullerAt(civicYard("Kingman", "AZ", 35.19, -114.05)), canShip: false };
    const shared = civicYard("Willow Beach", "AZ", 35.87, -114.66);
    const either: NewBountyAlertTarget = { ...vegasPickup, deliveryPreference: "either" };
    expect(matchPullersForBounty(either, [], [kingman])).toEqual([]);
    expect(matchPullersForBounty(either, [shared], [kingman])).toHaveLength(1);
    expect(matchPullersForBounty(either, [shared], [kingman], { radiusMiles: 25 })).toEqual([]);
  });

  test("pickup emails count and name only local donors even for a remote regular", () => {
    const regular = {
      ...pullerAt(newYork),
      frequentYards: newYork.locationName + ", " + vegasYard.locationName,
    };

    const [match] = matchPullersForBounty(vegasPickup, [newYork, vegasYard], [regular]);

    if (match === undefined) throw new Error("Missing preferred yard match");
    expect(match.matchedYards.map((yard) => yard.locationName)).toEqual([vegasYard.locationName]);
    expect(match.closestDistanceMiles).toBeGreaterThan(2000);
    const email = formatNewBountyPullerAlertEmail(vegasPickup, match, 2);

    for (const body of [email.text, email.html]) {
      expect(body).toContain("1 car");
      expect(body).toContain(vegasYard.locationName);
      expect(body).not.toContain(newYork.locationName);
      expect(body).toContain("local pickup");
      expect(body).not.toContain("shipping");
    }
  });
});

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

const seedCivicScenario = Effect.fnUntraced(function* (
  yards: readonly LiveDonorYard[],
  pullerHomes = yards,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* createAuth;
  yield* createInventory;
  yield* createVisibility;
  yield* createSearch;
  yield* createYardPoints;
  yield* createBountyBoard;
  yield* addPullerEmailAlerts;
  yield* createPullerAlerts;
  yield* sql`INSERT INTO auth."user" (id, name, email) VALUES ('buyer-1', 'Buyer', 'buyer@example.invalid')`;
  yield* sql`INSERT INTO bounties.bounty (
      id, buyer_user_id, buyer_display_name, part_name, year_min, year_max, make, model,
      preferred_yard, destination_zip, destination_state, destination_lat, destination_lng,
      delivery_preference, bounty_cents, platform_fee_cents
    ) VALUES (${vegasPickup.id}::uuid, 'buyer-1', 'Buyer', 'Hood', 2001, 2005, 'Honda', 'Civic',
      ${vegasPickup.preferredYard}, '89030', 'NV', 36.22, -115.12, 'local_pickup', 10000, 1500)`;

  for (const yard of pullerHomes) {
    const { locationCity: city, locationName: name, stateAbbr: state, lat, lng } = yard;
    const { email } = pullerAt(yard);
    yield* sql`INSERT INTO auth."user" (id, name, email) VALUES (${city}, ${city}, ${email})`;
    yield* sql`INSERT INTO bounties.puller_profile
      (user_id, display_name, home_zip, metro_area, state_abbr, lat, lng, frequent_yards, can_ship)
      VALUES (${city}, ${city}, '00000', ${city}, ${state}, ${lat}, ${lng}, ${name}, true)`;
  }

  for (const yard of yards) {
    const { locationCity: city, locationName: name, stateAbbr: state, lat, lng } = yard;
    yield* sql`INSERT INTO inventory.yard (source, code, name, city, state, lat, lng, updated_at)
      VALUES ('row52', ${city}, ${name}, ${city}, ${state}, ${lat}, ${lng}, 1)`;
    yield* sql`INSERT INTO inventory.vehicle (
        vin, source, year, make, model, location_code, location_name, state, state_abbr,
        lat, lng, first_seen_at, last_seen_at
      ) VALUES (${city}, 'row52', 2003, 'Honda', 'Civic', ${city}, ${name}, ${state}, ${state}, ${lat}, ${lng}, 1, 1)`;
    yield* sql`INSERT INTO search.vehicle (
        vin, search_vin, source, location_code, service, make, make_aliases, year, known,
        arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
      ) VALUES (${city}, ${city}, 'row52', ${city}, 'self_service', 'Honda', ARRAY['honda'], 2003,
        1, 1, 1, true, ARRAY[]::text[], ARRAY['honda', 'civic'], to_tsvector('simple', 'Honda Civic'),
        ${JSON.stringify({ objectID: city, model: "Civic", locationName: name, stateAbbr: state, _geoloc: { lat, lng } })}::jsonb)`;
  }
});

const seedCivics = seedCivicScenario([vegasYard, ...remoteYards]);

describe("PGlite puller alerts & saved-search discovery integration", () => {
  test("a shared Las Vegas yard reaches local and Kingman pullers among 260 Civic yards", async () => {
    const shared = {
      ...civicYard("Las Vegas", "NV", 35.99, -114.92),
      locationName: "Pick-n-Pull Las Vegas",
    };

    const kingman = civicYard("Kingman", "AZ", 35.19, -114.05);

    const distant = Array.from({ length: 259 }, (_, i) =>
      civicYard("Albany " + i, "NY", newYork.lat, newYork.lng),
    );

    const messages = new Map<string, string>();

    const sender: PullerEmailSender = ({ to, text }) => {
      messages.set(to, text);

      return Effect.void;
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedCivicScenario([...distant, shared], [vegasYard, kingman, newYork]);
        const sql = yield* SqlClient.SqlClient;
        // A sorted group plan puts the shared yard last without explicit distance ordering.
        yield* sql`SET enable_hashagg = off`;
        yield* notifyMatchingPullersForNewBounty(vegasPickup.id, sender);
        expect(messages.size).toBe(2);

        for (const home of [vegasYard, kingman]) {
          expect(messages.get(pullerAt(home).email)).toContain("1 car at " + shared.locationName);
        }

        yield* sql`UPDATE bounties.bounty SET delivery_preference = 'ship_to_me'`;
        yield* notifyPullersOfChange(vegasPickup.id, "local_pickup", sender);
        expect(messages.get(pullerAt(newYork).email)).toContain("260 cars in yards");
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test.each(["ship_to_me", "either"])(
    "remote Civic pullers first qualify when pickup changes to %s",
    async (delivery) => {
      const recipients: string[] = [];

      const sender: PullerEmailSender = ({ to }) =>
        Effect.sync(() => {
          recipients.push(to);
        });

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* seedCivics;
          const sql = yield* SqlClient.SqlClient;
          yield* notifyMatchingPullersForNewBounty(vegasPickup.id, sender);
          expect(recipients).toEqual([pullerAt(vegasYard).email]);
          yield* sql`UPDATE bounties.bounty SET delivery_preference = ${delivery}`;
          const changed = yield* notifyPullersOfChange(vegasPickup.id, "local_pickup", sender);
          expect(changed.sent).toBe(6);
          expect(recipients.slice(1).sort()).toEqual(
            remoteYards.map((yard) => pullerAt(yard).email).sort(),
          );
          expect((yield* notifyPullersOfChange(vegasPickup.id, "local_pickup", sender)).sent).toBe(
            0,
          );
        }).pipe(Effect.provide(PgliteClient.layer({}))),
      );
    },
  );

  test("saved searches only discover pickup donors in the buyer area", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedCivics;
        const sql = yield* SqlClient.SqlClient;

        const search = (filters: SavedSearchRow["filters"]) =>
          findNearbyBountiesForSavedSearches(newYork.locationCity, [
            {
              id: "civic",
              name: "Civics",
              query: "Honda Civic",
              filters,
              emailAlertsEnabled: true,
              discordAlertsEnabled: false,
            },
          ]);

        const nearNY: SavedSearchRow["filters"] = {
          near: { lat: newYork.lat, lng: newYork.lng, radiusMiles: 50 },
        };

        const watchedNY = { salvageYards: [newYork.locationName], states: ["NY"] };
        expect(yield* search(nearNY)).toEqual([]);
        expect(yield* search(watchedNY)).toEqual([]);
        expect(yield* search({ states: ["NV"] })).toHaveLength(1);
        expect(
          yield* search({ near: { lat: vegasYard.lat, lng: vegasYard.lng, radiusMiles: 50 } }),
        ).toHaveLength(1);
        yield* sql`UPDATE bounties.bounty SET delivery_preference = 'ship_to_me'`;
        expect(yield* search(nearNY)).toHaveLength(1);
        expect(yield* search(watchedNY)).toHaveLength(1);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("a failed visibility read still emails pullers near the destination, with no yard", async () => {
    const messages = new Map<string, string>();

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedCivics;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM inventory.search_visibility`;
        yield* notifyMatchingPullersForNewBounty(vegasPickup.id, ({ to, text }) =>
          Effect.sync(() => {
            messages.set(to, text);
          }),
        );
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    expect([...messages.keys()]).toEqual([pullerAt(vegasYard).email]);
    expect(messages.get(pullerAt(vegasYard).email)).not.toContain("Live matching donors");
  });

  test("an alert lists the visible yard and leaves out the hidden one beside it", async () => {
    const henderson = civicYard("Henderson", "NV", 36.04, -114.98);
    const messages = new Map<string, string>();

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedCivicScenario([vegasYard, henderson], [vegasYard]);
        const sql = yield* SqlClient.SqlClient;
        // Henderson goes stale beside a fresh yard of the same source.
        const now = yield* Clock.currentTimeMillis;
        yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
          SELECT source, code, 'self_service', lat, lng, 1 FROM inventory.yard
          ON CONFLICT (source, location_code, service, lat, lng) DO NOTHING`;
        yield* sql`UPDATE inventory.yard SET updated_at = ${now} WHERE code <> 'Henderson'`;
        yield* publishEverySource(now);
        yield* notifyMatchingPullersForNewBounty(vegasPickup.id, ({ to, text }) =>
          Effect.sync(() => {
            messages.set(to, text);
          }),
        );
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    const text = messages.get(pullerAt(vegasYard).email);
    expect(text).toContain("1 car at " + vegasYard.locationName);
    expect(text).not.toContain(henderson.locationName);
  });

  test("persists email_alerts_enabled, isolates send failures, and surfaces nearby bounties for saved searches", async () => {
    const delivered: { readonly to: string; readonly subject: string; readonly text: string }[] =
      [];

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createInventory;
        yield* createVisibility;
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

        // The same request finds no puller through a hidden yard.
        yield* hideSources(["wrenchapart"]);

        const hiddenFanout = yield* notifyMatchingPullersForNewBounty(created.id, () =>
          Effect.die("A hidden yard must not be emailed about"),
        );

        expect(hiddenFanout).toEqual({ attempted: 0, sent: 0, failed: 0 });
        yield* hideSources([]);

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
