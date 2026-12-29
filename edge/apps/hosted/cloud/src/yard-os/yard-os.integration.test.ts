import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { DAY_MS } from "@junkyard-index/inventory/yard-freshness";
import { Effect, ManagedRuntime, Result } from "effect";
import { SqlClient } from "effect/sql";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { createSearch } from "../migrations/search.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createYardOs } from "../migrations/yard-os.ts";
import { readLocalBuyerDemand } from "./demand.ts";
import {
  crushYardOsVehicle,
  moveYardOsVehicleRow,
  publishYardOsVehicle,
  restoreYardOsVehicle,
} from "./publish.ts";
import {
  acceptYardInvite,
  createYardInvite,
  createYardProfile,
  hashInviteToken,
  previewYardInvite,
  readYardOsWorkspace,
  revokeYardMember,
  uploadYardOsPhoto,
  type YardOsOperator,
} from "./service.ts";

const db = ManagedRuntime.make(PgliteClient.layer());

const admin: YardOsOperator = {
  userId: "u-admin",
  email: "admin@junkyardindex.com",
  name: "Augie Admin",
  isAdmin: true,
};

const worker: YardOsOperator = {
  userId: "u-worker",
  email: "worker@circusparts.test",
  name: "Lot Worker",
  isAdmin: false,
};

const outsider: YardOsOperator = {
  userId: "u-outsider",
  email: "outsider@example.test",
  name: "Outsider",
  isAdmin: false,
};

// Minimal valid JPEG SOI + EOI bytes
const TINY_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
]);

beforeAll(
  () =>
    db.runPromise(
      Effect.gen(function* () {
        yield* createInventory;
        yield* createSearch;
        yield* addVehicleSpecFilters;
        yield* createCrawlerPublication;
        yield* createDefaultCountReceipt;
        yield* createYardPoints;
        yield* verifyFromYardPoints;
        yield* createAuth;
        yield* createAlertPreferences;
        yield* createYardOs;
        yield* addYardLastSeenAt;

        const sql = yield* SqlClient.SqlClient;

        // Seed operators and local/far buyers for demand testing (Circus Auto Parts is ~41.633, -87.633)
        yield* sql`
          INSERT INTO auth."user" (id, name, email, location_lat, location_lng) VALUES
            ('u-admin', 'Augie Admin', 'admin@junkyardindex.com', NULL, NULL),
            ('u-worker', 'Lot Worker', 'worker@circusparts.test', NULL, NULL),
            ('u-outsider', 'Outsider', 'outsider@example.test', NULL, NULL),
            ('u-near', 'Near Buyer', 'near@example.test', 41.75, -87.65),
            ('u-mid', 'Mid Buyer', 'mid@example.test', 42.35, -88.25),
            ('u-far', 'Far Buyer', 'far@example.test', 30.26, -97.74)
        `;

        yield* sql`
          INSERT INTO alerts.saved_search (id, user_id, name, query, filters, email_alerts_enabled, discord_alerts_enabled) VALUES
            ('ss-near', 'u-near', 'Honda near Riverdale', '', '{"makes":["HONDA","ACURA"],"near":{"lat":41.75,"lng":-87.65,"radiusMiles":50}}', true, false),
            ('ss-mid', 'u-mid', 'Ford trucks', '', '{"makes":["FORD"],"near":{"lat":42.35,"lng":-88.25,"radiusMiles":100}}', false, true),
            ('ss-far', 'u-far', 'Austin Honda', '', '{"makes":["HONDA"],"near":{"lat":30.26,"lng":-97.74,"radiusMiles":50}}', true, false)
        `;

        // Seed a scraped row52 yard + vehicle to verify VIN collision safety
        yield* sql`
          INSERT INTO inventory.yard (source, code, name, city, state, lat, lng, updated_at)
          VALUES ('row52', '99', 'Other Scraped Yard', 'Aurora', 'IL', 41.76, -88.32, 1700000000000)
        `;

        yield* sql`
          INSERT INTO inventory.vehicle (
            vin, source, year, make, model, location_code, location_name, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at, location_city, first_sighting
          ) VALUES (
            '1FTFW1ET9DFC10312', 'row52', 2013, 'Ford', 'F-150', '99', 'Other Scraped Yard',
            'Illinois', 'IL', 41.76, -88.32, 1700000000000, 1700000000000, 'Aurora', 'arrival'
          )
        `;
      }),
    ),
  30000,
);

afterAll(() => db.dispose());

describe("Yard OS live lifecycle (PGlite integration)", () => {
  let yardId = "";
  let vehicleId = "";
  let uploadedSha = "";

  test("only admins can bootstrap a yard profile, creating inventory.yard and owner membership", async () => {
    const denied = await db.runPromise(
      Effect.result(
        createYardProfile(worker, {
          slug: "unauthorized-yard",
          name: "Unauthorized Yard",
          serviceType: "self_service",
          address: null,
          city: "Chicago",
          state: "IL",
          postalCode: null,
          lat: 41.633,
          lng: -87.633,
          phone: null,
          websiteUrl: null,
          status: "active",
          sections: ["Import"],
        }),
      ),
    );

    expect(Result.isFailure(denied)).toBe(true);

    const created = await db.runPromise(
      createYardProfile(admin, {
        slug: "circus-auto-parts",
        name: "Circus Auto Parts",
        serviceType: "self_service",
        address: "13900 S Halsted St",
        city: "Riverdale",
        state: "IL",
        postalCode: "60827",
        lat: 41.633,
        lng: -87.633,
        phone: "(708) 555-0142",
        websiteUrl: "https://circusparts.example",
        status: "active",
        sections: ["Fresh Drop", "Import", "Domestic"],
      }),
    );

    yardId = created.yardId;
    expect(created.slug).toBe("circus-auto-parts");

    const yardRows = await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql`SELECT source, code, name FROM inventory.yard WHERE source = 'yard_os' AND code = 'circus-auto-parts'`;
      }),
    );

    expect(yardRows.length).toBe(1);
  });

  test("QR invites hash tokens at rest, grant single-use membership, and block replay", async () => {
    const issued = await db.runPromise(
      createYardInvite(admin, {
        yardId,
        role: "intake",
        email: null,
        expiresInHours: 48,
      }),
    );

    expect(issued.invitePath).toBe(`/yard-os/invite/${issued.token}`);

    // Confirm raw token is not stored in DB, only its SHA-256 hash
    const storedHash = await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql<{
          token_hash: string;
        }>`SELECT token_hash FROM yard_os.yard_invite WHERE id = ${issued.invite.id}`;
      }),
    );

    expect(storedHash[0]?.token_hash).toBe(hashInviteToken(issued.token));

    const preview = await db.runPromise(previewYardInvite(issued.token, worker));
    expect(preview.kind).toBe("valid");

    if (preview.kind === "valid") {
      expect(preview.yardName).toBe("Circus Auto Parts");
      expect(preview.role).toBe("intake");
      expect(preview.alreadyMember).toBe(false);
    }

    const accepted = await db.runPromise(acceptYardInvite(issued.token, worker));
    expect(accepted.yardId).toBe(yardId);
    expect(accepted.role).toBe("intake");

    // Replaying single-use token must fail
    const replay = await db.runPromise(Effect.result(acceptYardInvite(issued.token, outsider)));
    expect(Result.isFailure(replay)).toBe(true);
  });

  test("authenticated member uploads photo to R2 writer, outsider is rejected", async () => {
    const storedObjects = new Map<string, Uint8Array>();

    const fakeBucket = {
      put: (key: string, value: Uint8Array) =>
        Effect.sync(() => {
          storedObjects.set(key, value);
        }),
    };

    const outsiderUpload = await db.runPromise(
      Effect.result(uploadYardOsPhoto(outsider, yardId, TINY_JPEG, fakeBucket)),
    );

    expect(Result.isFailure(outsiderUpload)).toBe(true);

    const uploaded = await db.runPromise(uploadYardOsPhoto(worker, yardId, TINY_JPEG, fakeBucket));
    uploadedSha = uploaded.sha256;
    expect(uploaded.contentType).toBe("image/jpeg");
    expect(uploaded.url).toBe(`/api/inventory-photos/${uploaded.sha256}`);
    expect(storedObjects.has(`donor-photos/${uploaded.sha256}`)).toBe(true);
  });

  test("publishes vehicle atomically into inventory.vehicle, search.vehicle, and facets, with idempotency", async () => {
    const first = await db.runPromise(
      publishYardOsVehicle(worker.userId, {
        yardId,
        vin: "1HGCM82633A004352",
        year: 2003,
        make: "HONDA",
        model: "Accord",
        trim: "EX-V6",
        engine: "3.0L",
        transmission: "5-Speed Automatic",
        driveType: "FWD",
        bodyClass: "Coupe",
        color: "Silver",
        stockNumber: "C-2001",
        section: "Import",
        row: "14",
        space: null,
        conditionNotes: "Motor intact",
        decodeSource: "vpic_live",
        clientIdempotencyKey: "offline-key-1",
        photos: [
          {
            sha256: uploadedSha,
            contentType: "image/jpeg",
            bytes: TINY_JPEG.byteLength,
            width: 1280,
            height: 960,
          },
        ],
      }),
    );

    vehicleId = first.vehicle.id;
    expect(first.livePublished).toBe(true);
    expect(first.idempotent).toBe(false);
    expect(first.vehicle.make).toBe("Honda");
    expect(first.vehicle.photos.length).toBe(1);

    // Retry with same idempotency key produces zero duplicates
    const retry = await db.runPromise(
      publishYardOsVehicle(worker.userId, {
        yardId,
        vin: "1HGCM82633A004352",
        year: 2003,
        make: "HONDA",
        model: "Accord",
        trim: "EX-V6",
        engine: "3.0L",
        transmission: "5-Speed Automatic",
        driveType: "FWD",
        bodyClass: "Coupe",
        color: "Silver",
        stockNumber: "C-2001",
        section: "Import",
        row: "14",
        space: null,
        conditionNotes: "Motor intact",
        decodeSource: "vpic_live",
        clientIdempotencyKey: "offline-key-1",
        photos: [],
      }),
    );

    expect(retry.idempotent).toBe(true);
    expect(retry.vehicle.id).toBe(vehicleId);

    const searchRows = await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql<{
          source: string;
          alert_eligible: boolean;
          row_val: string | null;
          image_url: string | null;
          drivetrain: string | null;
          transmission_kind: string | null;
        }>`
          SELECT source, alert_eligible, card->>'row' AS row_val, card->>'imageUrl' AS image_url,
            drivetrain, transmission_kind
          FROM search.vehicle
          WHERE vin = '1HGCM82633A004352'
        `;
      }),
    );

    expect(searchRows.length).toBe(1);
    expect(searchRows[0]?.source).toBe("yard_os");
    expect(searchRows[0]?.alert_eligible).toBe(true);
    expect(searchRows[0]?.row_val).toBe("14");
    expect(searchRows[0]?.image_url).toBe(`/api/inventory-photos/${uploadedSha}`);
    expect(searchRows[0]?.drivetrain).toBe("FWD");
    expect(searchRows[0]?.transmission_kind).toBe("Automatic");
  });

  test("refuses to overwrite a scraped vehicle owned by a different yard (409 Conflict)", async () => {
    const conflict = await db.runPromise(
      Effect.result(
        publishYardOsVehicle(worker.userId, {
          yardId,
          vin: "1FTFW1ET9DFC10312",
          year: 2013,
          make: "Ford",
          model: "F-150",
          trim: null,
          engine: "3.5L V6",
          transmission: null,
          driveType: "4WD",
          bodyClass: "Pickup",
          color: "White",
          stockNumber: null,
          section: "Domestic",
          row: "9",
          space: null,
          conditionNotes: null,
          decodeSource: "vpic_live",
          clientIdempotencyKey: "conflict-key-1",
          photos: [],
        }),
      ),
    );

    expect(Result.isFailure(conflict)).toBe(true);

    // Verify scraped row52 vehicle remains untouched
    const stillRow52 = await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql<{
          source: string;
        }>`SELECT source FROM inventory.vehicle WHERE vin = '1FTFW1ET9DFC10312'`;
      }),
    );

    expect(stillRow52[0]?.source).toBe("row52");
  });

  test("moves row, crushes vehicle with departure logging, and restores back to live search", async () => {
    const moved = await db.runPromise(
      moveYardOsVehicleRow(worker.userId, {
        yardId,
        vehicleId,
        section: "Fresh Drop",
        row: "22",
        space: "B",
      }),
    );

    expect(moved.row).toBe("22");
    expect(moved.section).toBe("Fresh Drop");

    const crushed = await db.runPromise(
      crushYardOsVehicle(worker.userId, {
        yardId,
        vehicleId,
        reason: "crushed",
      }),
    );

    expect(crushed.status).toBe("crushed");
    expect(crushed.crushedAt).not.toBeNull();

    const [searchCountAfterCrush, departures] = await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const s = yield* sql`SELECT vin FROM search.vehicle WHERE vin = '1HGCM82633A004352'`;

        const d =
          yield* sql`SELECT vin FROM inventory.vehicle_departure WHERE vin = '1HGCM82633A004352'`;

        return [s.length, d.length] as const;
      }),
    );

    expect(searchCountAfterCrush).toBe(0);
    expect(departures).toBe(1);

    const restored = await db.runPromise(
      restoreYardOsVehicle(worker.userId, { yardId, vehicleId }),
    );

    expect(restored.status).toBe("on_lot");

    const searchAfterRestore = await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql`SELECT vin FROM search.vehicle WHERE vin = '1HGCM82633A004352'`;
      }),
    );

    expect(searchAfterRestore.length).toBe(1);
  });

  test("publishing a yard-os vehicle with stale kept_last_seen_at clears kept_last_seen_at and resolves fresh date", async () => {
    const staleAt = Date.now() - 20 * DAY_MS;

    await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE inventory.vehicle
          SET first_seen_at = ${staleAt}, last_seen_at = ${staleAt}, kept_last_seen_at = ${staleAt}
          WHERE vin = '1HGCM82633A004352'`;
      }),
    );

    const beforePublishMs = Date.now();

    const republished = await db.runPromise(
      publishYardOsVehicle(worker.userId, {
        yardId,
        vin: "1HGCM82633A004352",
        year: 2003,
        make: "HONDA",
        model: "Accord",
        trim: "EX-V6",
        engine: "3.0L",
        transmission: "5-Speed Automatic",
        driveType: "FWD",
        bodyClass: "Coupe",
        color: "Silver",
        stockNumber: "C-2001",
        section: "Import",
        row: "18",
        space: null,
        conditionNotes: "Re-verified on lot",
        decodeSource: "vpic_live",
        clientIdempotencyKey: "clear-kept-key-1",
        photos: [],
      }),
    );

    expect(republished.livePublished).toBe(true);
    expect(republished.idempotent).toBe(false);

    const [row] = await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql<{
          last_seen_at: number;
          kept_last_seen_at: number | null;
          effective_last_seen_at: number;
        }>`SELECT v.last_seen_at::float8 AS last_seen_at,
            v.kept_last_seen_at::float8 AS kept_last_seen_at,
            (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at
          FROM inventory.vehicle v
          JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
          WHERE v.vin = '1HGCM82633A004352'`;
      }),
    );

    expect(row?.kept_last_seen_at).toBeNull();
    expect(row?.last_seen_at).toBeGreaterThanOrEqual(beforePublishMs);
    expect(row?.effective_last_seen_at).toBe(row?.last_seen_at);
  });

  test("computes anonymized local buyer demand without leaking PII", async () => {
    const demand = await db.runPromise(readLocalBuyerDemand(41.633, -87.633));

    expect(demand.buyersWithin50Mi).toBe(1);
    expect(demand.buyersWithin100Mi).toBe(2);
    expect(demand.activeAlertsWithin50Mi).toBe(1);
    expect(demand.activeAlertsWithin100Mi).toBe(2);
    expect(demand.topMakes).toEqual([
      { make: "Acura", count: 1 },
      { make: "Ford", count: 1 },
      { make: "Honda", count: 1 },
    ]);
  });

  test("reads authenticated workspace and prevents revoking the last active owner", async () => {
    const workspace = await db.runPromise(readYardOsWorkspace(admin, yardId));
    expect(workspace.authenticated).toBe(true);
    expect(workspace.selectedYard?.profile.id).toBe(yardId);
    expect(workspace.selectedYard?.members.length).toBe(2);
    expect(workspace.selectedYard?.demand.buyersWithin50Mi).toBe(1);

    const adminMembership = workspace.selectedYard?.members.find((m) => m.userId === admin.userId);
    expect(adminMembership).toBeDefined();

    if (adminMembership) {
      const revokeLastOwner = await db.runPromise(
        Effect.result(revokeYardMember(admin, { yardId, memberId: adminMembership.id })),
      );

      expect(Result.isFailure(revokeLastOwner)).toBe(true);
    }
  });
});
