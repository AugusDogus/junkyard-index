import {
  YardOsVin,
  type CrushVehicleInput,
  type MoveVehicleRowInput,
  type PublishVehicleInput,
  type RestoreVehicleInput,
  type YardOsLiveVehicle,
  type YardOsPhotoRef,
} from "@junkyard-index/hosted-cloud-web/yard-os";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import { VehicleEngine } from "@junkyard-index/inventory/vehicle-engine";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { photoPrefix } from "../photos/donor-photo.ts";
import { refreshYardFacets } from "../publication/reconcile-yard.ts";
import { projectSearchRows, refreshDefaultCount } from "../search/publish.ts";

export class YardOsPublishError extends Schema.TaggedError<YardOsPublishError>()(
  "YardOsPublishError",
  {
    status: Schema.Literals([400, 403, 404, 409, 503]),
    message: Schema.String,
  },
) {}

const YardRow = Schema.Struct({
  id: Schema.String,
  source: Schema.NullOr(Schema.String),
  location_code: Schema.NullOr(Schema.String),
  slug: Schema.String,
  name: Schema.String,
  service_type: Schema.Literals(["self_service", "full_service", "both"]),
  address: Schema.NullOr(Schema.String),
  city: Schema.String,
  state: Schema.String,
  postal_code: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
  phone: Schema.NullOr(Schema.String),
  website_url: Schema.NullOr(Schema.String),
  replaces_source: Schema.NullOr(Schema.String),
  replaces_location_code: Schema.NullOr(Schema.String),
  status: Schema.Literals(["draft", "preview", "active", "paused"]),
});

type YardRecord = typeof YardRow.Type;

const IntakeVehicleRow = Schema.Struct({
  id: Schema.String,
  yard_id: Schema.String,
  vin: Schema.String,
  status: Schema.Literals(["on_lot", "crushed", "removed"]),
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  drive_type: Schema.NullOr(Schema.String),
  body_class: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stock_number: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  row_number: Schema.NullOr(Schema.String),
  space: Schema.NullOr(Schema.String),
  condition_notes: Schema.NullOr(Schema.String),
  decode_source: Schema.Literals(["vin_decode_cache", "vpic_live", "manual"]),
  published_at: Schema.String,
  crushed_at: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
});

const IntakePhotoRow = Schema.Struct({
  id: Schema.String,
  intake_vehicle_id: Schema.String,
  sha256: Schema.String,
  content_type: Schema.Literals(["image/jpeg", "image/png", "image/webp"]),
  bytes: Schema.Int,
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  sort_order: Schema.Int,
});

const ExistingInventoryOwner = Schema.Array(
  Schema.Struct({
    source: Schema.String,
    location_code: Schema.String,
    location_name: Schema.String,
    first_seen_at: Schema.NumberFromString,
  }),
);

const DepartureSourceRow = Schema.Array(
  Schema.Struct({
    vin: Schema.String,
    source: Schema.String,
    location_code: Schema.String,
    year: Schema.Int,
    make: Schema.String,
    model: Schema.String,
    available_date: Schema.NullOr(Schema.String),
    first_seen_at: Schema.NumberFromString,
    first_sighting: Schema.String,
  }),
);

function mapPhotoRow(row: typeof IntakePhotoRow.Type): YardOsPhotoRef {
  return {
    id: row.id,
    sha256: row.sha256,
    url: photoPrefix + row.sha256,
    contentType: row.content_type,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    sortOrder: row.sort_order,
  };
}

function mapVehicleRow(
  row: typeof IntakeVehicleRow.Type,
  photos: readonly YardOsPhotoRef[],
): YardOsLiveVehicle {
  return {
    id: row.id,
    yardId: row.yard_id,
    vin: row.vin,
    status: row.status,
    year: row.year,
    make: row.make,
    model: row.model,
    trim: row.trim,
    engine: row.engine,
    transmission: row.transmission,
    driveType: row.drive_type,
    bodyClass: row.body_class,
    color: row.color,
    stockNumber: row.stock_number,
    section: row.section,
    row: row.row_number,
    space: row.space,
    conditionNotes: row.condition_notes,
    decodeSource: row.decode_source,
    publishedAt: row.published_at,
    crushedAt: row.crushed_at,
    updatedAt: row.updated_at,
    photos: [...photos],
  };
}

const loadVehicleWithPhotos = Effect.fnUntraced(function* (vehicleId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [vehicleRows, photoRows] = yield* Effect.all(
    [
      sql`
        SELECT id, yard_id, vin, status, year, make, model, trim, engine, transmission,
          drive_type, body_class, color, stock_number, section, row_number, space,
          condition_notes, decode_source,
          published_at::text AS published_at,
          crushed_at::text AS crushed_at,
          updated_at::text AS updated_at
        FROM yard_os.intake_vehicle
        WHERE id = ${vehicleId}
      `,
      sql`
        SELECT id, intake_vehicle_id, sha256, content_type, bytes, width, height, sort_order
        FROM yard_os.intake_photo
        WHERE intake_vehicle_id = ${vehicleId}
        ORDER BY sort_order ASC
      `,
    ],
    { concurrency: "unbounded" },
  );

  const parsedVehicles = Schema.decodeUnknownOption(Schema.Array(IntakeVehicleRow))(vehicleRows);
  const parsedPhotos = Schema.decodeUnknownOption(Schema.Array(IntakePhotoRow))(photoRows);
  const vehicle = Option.isSome(parsedVehicles) ? parsedVehicles.value[0] : undefined;

  if (!vehicle) {
    return yield* new YardOsPublishError({
      status: 404,
      message: "Vehicle record could not be loaded after write.",
    });
  }

  const photos = Option.isSome(parsedPhotos) ? parsedPhotos.value.map(mapPhotoRow) : [];

  return mapVehicleRow(vehicle, photos);
});

const loadYardRecord = Effect.fnUntraced(function* (yardId: string) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`
    SELECT id, source, location_code, slug, name, service_type, address, city, state,
      postal_code, lat::double precision AS lat, lng::double precision AS lng, phone,
      website_url, replaces_source, replaces_location_code, status
    FROM yard_os.yard_profile
    WHERE id = ${yardId}
  `;

  const parsed = Schema.decodeUnknownOption(Schema.Array(YardRow))(rows);
  const yard = Option.isSome(parsed) ? parsed.value[0] : undefined;

  if (!yard) {
    return yield* new YardOsPublishError({
      status: 404,
      message: "Yard profile not found.",
    });
  }

  return yard;
});

function canPublishLive(yard: YardRecord): yard is YardRecord & {
  readonly source: "yard_os";
  readonly location_code: string;
  readonly lat: number;
  readonly lng: number;
} {
  return (
    yard.status === "active" &&
    yard.source === "yard_os" &&
    yard.location_code !== null &&
    yard.lat !== null &&
    yard.lng !== null
  );
}

const syncVehicleToSearchIndex = Effect.fnUntraced(function* (
  yard: YardRecord & {
    readonly source: "yard_os";
    readonly location_code: string;
    readonly lat: number;
    readonly lng: number;
  },
  vehicle: YardOsLiveVehicle,
  nowMs: number,
) {
  const sql = yield* SqlClient.SqlClient;

  const existingRows = yield* sql`
    SELECT source, location_code, location_name, first_seen_at::text AS first_seen_at
    FROM inventory.vehicle
    WHERE vin = ${vehicle.vin}
    FOR UPDATE
  `;

  const existing = Option.getOrElse(
    Schema.decodeUnknownOption(ExistingInventoryOwner)(existingRows),
    () => [],
  )[0];

  let replacedYard: { readonly source: string; readonly code: string } | null = null;
  let firstSeenAt = nowMs;

  if (existing) {
    const ownedBySameYard =
      existing.source === yard.source && existing.location_code === yard.location_code;

    const ownedByReplacedYard =
      yard.replaces_source !== null &&
      yard.replaces_location_code !== null &&
      existing.source === yard.replaces_source &&
      existing.location_code === yard.replaces_location_code;

    if (!ownedBySameYard && !ownedByReplacedYard) {
      return yield* new YardOsPublishError({
        status: 409,
        message: `VIN ${vehicle.vin} is currently listed under ${existing.location_name} (${existing.source}). First-party publishing refused to overwrite another yard's live vehicle.`,
      });
    }

    firstSeenAt = Math.min(existing.first_seen_at, nowMs);

    if (ownedByReplacedYard) {
      replacedYard = { source: existing.source, code: existing.location_code };
    }
  }

  const region = Region.fromAbbr(yard.state);
  const stateAbbr = region ? region.abbr : yard.state.toUpperCase();
  const stateName = region ? region.name : stateAbbr;
  const availableDate = new Date(nowMs).toISOString().slice(0, 10);
  const primaryPhotoUrl = vehicle.photos[0]?.url ?? null;

  yield* sql`
    INSERT INTO inventory.yard (
      source, code, name, operator, address, city, state, postal_code, lat, lng,
      website_url, phone, email, updated_at
    ) VALUES (
      ${yard.source}, ${yard.location_code}, ${yard.name}, ${yard.name}, ${yard.address},
      ${yard.city}, ${stateAbbr}, ${yard.postal_code}, ${yard.lat}, ${yard.lng},
      ${yard.website_url}, ${yard.phone}, NULL, ${nowMs}
    )
    ON CONFLICT (source, code) DO UPDATE SET
      name = excluded.name,
      address = excluded.address,
      city = excluded.city,
      state = excluded.state,
      postal_code = excluded.postal_code,
      lat = excluded.lat,
      lng = excluded.lng,
      website_url = excluded.website_url,
      phone = excluded.phone,
      updated_at = excluded.updated_at
  `;

  yield* sql`
    INSERT INTO inventory.vehicle (
      vin, source, year, make, model, color, stock_number, image_url, available_date,
      location_code, location_name, state, state_abbr, lat, lng, section, "row", space,
      details_url, parts_url, prices_url, engine, trim, transmission, drive_type,
      first_seen_at, last_seen_at, missing_since_at, missing_run_count,
      location_city, observed_arrival_at, source_make, source_model, first_sighting
    ) VALUES (
      ${vehicle.vin}, ${yard.source}, ${vehicle.year}, ${vehicle.make}, ${vehicle.model},
      ${vehicle.color}, ${vehicle.stockNumber}, ${primaryPhotoUrl}, ${availableDate},
      ${yard.location_code}, ${yard.name}, ${stateName}, ${stateAbbr}, ${yard.lat}, ${yard.lng},
      ${vehicle.section}, ${vehicle.row}, ${vehicle.space},
      ${yard.website_url}, NULL, NULL, ${vehicle.engine}, ${vehicle.trim}, ${vehicle.transmission},
      ${vehicle.driveType},
      ${firstSeenAt}, ${nowMs}, NULL, 0,
      ${yard.city}, ${nowMs}, ${vehicle.make}, ${vehicle.model}, 'arrival'
    )
    ON CONFLICT (vin) DO UPDATE SET
      source = excluded.source,
      year = excluded.year,
      make = excluded.make,
      model = excluded.model,
      color = excluded.color,
      stock_number = excluded.stock_number,
      image_url = excluded.image_url,
      available_date = excluded.available_date,
      location_code = excluded.location_code,
      location_name = excluded.location_name,
      state = excluded.state,
      state_abbr = excluded.state_abbr,
      lat = excluded.lat,
      lng = excluded.lng,
      section = excluded.section,
      "row" = excluded."row",
      space = excluded.space,
      details_url = excluded.details_url,
      engine = excluded.engine,
      trim = excluded.trim,
      transmission = excluded.transmission,
      drive_type = excluded.drive_type,
      last_seen_at = excluded.last_seen_at,
      kept_last_seen_at = NULL,
      missing_since_at = NULL,
      missing_run_count = 0,
      location_city = excluded.location_city,
      source_make = excluded.source_make,
      source_model = excluded.source_model
  `;

  yield* sql`DELETE FROM search.vehicle WHERE vin = ${vehicle.vin}`;

  const projected = yield* projectSearchRows(
    sql`(SELECT * FROM inventory.vehicle WHERE vin = ${vehicle.vin}) AS v`,
  ).pipe(
    Effect.mapError(
      (err) =>
        new YardOsPublishError({
          status: 503,
          message: err.message,
        }),
    ),
  );

  if (projected !== 1) {
    return yield* new YardOsPublishError({
      status: 503,
      message: `Search projection failed for VIN ${vehicle.vin}. The transaction was rolled back.`,
    });
  }

  const changedYards = replacedYard
    ? [{ source: yard.source, code: yard.location_code }, replacedYard]
    : [{ source: yard.source, code: yard.location_code }];

  yield* refreshYardFacets(changedYards).pipe(
    Effect.mapError(
      (err) =>
        new YardOsPublishError({
          status: 503,
          message: err.message,
        }),
    ),
  );

  yield* refreshDefaultCount.pipe(Effect.ignore);
});

const removeVehicleFromSearchIndex = Effect.fnUntraced(function* (
  yard: YardRecord & {
    readonly source: "yard_os";
    readonly location_code: string;
    readonly lat: number;
    readonly lng: number;
  },
  vin: string,
  nowMs: number,
) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`
    SELECT vin, source, location_code, year, make, model, available_date,
      first_seen_at::text AS first_seen_at, first_sighting
    FROM inventory.vehicle
    WHERE vin = ${vin} AND source = ${yard.source} AND location_code = ${yard.location_code}
    FOR UPDATE
  `;

  const existing = Option.getOrElse(
    Schema.decodeUnknownOption(DepartureSourceRow)(rows),
    () => [],
  )[0];

  if (!existing) return;

  yield* sql`
    INSERT INTO inventory.vehicle_departure (
      vin, source, location_code, year, make, model, available_date,
      first_seen_at, first_sighting, departed_at, recorded_at
    ) VALUES (
      ${existing.vin}, ${existing.source}, ${existing.location_code}, ${existing.year},
      ${existing.make}, ${existing.model}, ${existing.available_date},
      ${existing.first_seen_at}, ${existing.first_sighting}, ${nowMs}, ${nowMs}
    )
    ON CONFLICT (vin, departed_at) DO NOTHING
  `;

  yield* sql`DELETE FROM inventory.vehicle WHERE vin = ${vin} AND source = ${yard.source} AND location_code = ${yard.location_code}`;

  yield* refreshYardFacets([{ source: yard.source, code: yard.location_code }]).pipe(
    Effect.mapError(
      (err) =>
        new YardOsPublishError({
          status: 503,
          message: err.message,
        }),
    ),
  );

  yield* refreshDefaultCount.pipe(Effect.ignore);
});

export const publishYardOsVehicle = Effect.fnUntraced(function* (
  actorUserId: string,
  input: PublishVehicleInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const vin = YardOsVin.normalize(input.vin);

  if (!YardOsVin.isValidFormat(vin)) {
    return yield* new YardOsPublishError({
      status: 400,
      message: "Enter a valid 17-character VIN before publishing.",
    });
  }

  const canonicalMake = normalizeCanonicalMake(input.make);
  const make = canonicalMake === "Other" ? VehicleName.display(input.make.trim()) : canonicalMake;
  const model = VehicleName.display(VehicleName.modelName(make, input.model.trim()));
  const engine = VehicleEngine.normalize(input.engine);
  const row = input.row.trim();
  const section = input.section?.trim() || null;
  const space = input.space?.trim() || null;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const yard = yield* loadYardRecord(input.yardId);

      // Idempotency guard for offline-resilient client queue retries
      const idempotentRows = yield* sql`
        SELECT id FROM yard_os.intake_vehicle
        WHERE yard_id = ${yard.id} AND client_idempotency_key = ${input.clientIdempotencyKey}
        LIMIT 1
      `;

      const existingId = Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ id: Schema.String })))(
          idempotentRows,
        ),
        () => [],
      )[0]?.id;

      if (existingId) {
        const vehicle = yield* loadVehicleWithPhotos(existingId);

        return { vehicle, livePublished: canPublishLive(yard), idempotent: true };
      }

      const activeVinRows = yield* sql`
        SELECT id FROM yard_os.intake_vehicle
        WHERE yard_id = ${yard.id} AND vin = ${vin} AND status = 'on_lot'
        LIMIT 1
      `;

      const activeId = Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ id: Schema.String })))(
          activeVinRows,
        ),
        () => [],
      )[0]?.id;

      const vehicleId = activeId ?? crypto.randomUUID();
      const nowIso = new Date(nowMs).toISOString();

      if (activeId) {
        yield* sql`
          UPDATE yard_os.intake_vehicle
          SET year = ${input.year},
            make = ${make},
            model = ${model},
            trim = ${input.trim?.trim() || null},
            engine = ${engine},
            transmission = ${input.transmission?.trim() || null},
            drive_type = ${input.driveType?.trim() || null},
            body_class = ${input.bodyClass?.trim() || null},
            color = ${input.color?.trim() || null},
            stock_number = ${input.stockNumber?.trim() || null},
            section = ${section},
            row_number = ${row},
            space = ${space},
            condition_notes = ${input.conditionNotes?.trim() || null},
            decode_source = ${input.decodeSource},
            updated_at = ${nowIso}::timestamptz
          WHERE id = ${activeId}
        `;
      } else {
        yield* sql`
          INSERT INTO yard_os.intake_vehicle (
            id, yard_id, vin, status, year, make, model, trim, engine, transmission,
            drive_type, body_class, color, stock_number, section, row_number, space,
            condition_notes, decode_source, client_idempotency_key, created_by,
            published_at, updated_at
          ) VALUES (
            ${vehicleId}, ${yard.id}, ${vin}, 'on_lot', ${input.year}, ${make}, ${model},
            ${input.trim?.trim() || null}, ${engine}, ${input.transmission?.trim() || null},
            ${input.driveType?.trim() || null}, ${input.bodyClass?.trim() || null},
            ${input.color?.trim() || null}, ${input.stockNumber?.trim() || null},
            ${section}, ${row}, ${space}, ${input.conditionNotes?.trim() || null},
            ${input.decodeSource}, ${input.clientIdempotencyKey}, ${actorUserId},
            ${nowIso}::timestamptz, ${nowIso}::timestamptz
          )
        `;
      }

      if (input.photos.length > 0) {
        yield* sql`DELETE FROM yard_os.intake_photo WHERE intake_vehicle_id = ${vehicleId}`;

        for (let index = 0; index < input.photos.length; index += 1) {
          const photo = input.photos[index];

          if (!photo) continue;

          yield* sql`
            INSERT INTO yard_os.intake_photo (
              id, intake_vehicle_id, yard_id, sha256, r2_key, content_type,
              bytes, width, height, sort_order, created_by, created_at
            ) VALUES (
              ${crypto.randomUUID()}, ${vehicleId}, ${yard.id}, ${photo.sha256},
              ${"donor-photos/" + photo.sha256}, ${photo.contentType},
              ${photo.bytes}, ${photo.width}, ${photo.height}, ${index},
              ${actorUserId}, ${nowIso}::timestamptz
            )
          `;
        }
      }

      const eventPayload = JSON.stringify({
        row,
        section,
        photos: input.photos.length,
        decodeSource: input.decodeSource,
      });

      yield* sql`
        INSERT INTO yard_os.intake_event (
          id, yard_id, intake_vehicle_id, vin, event_type, actor_user_id, payload, created_at
        ) VALUES (
          ${crypto.randomUUID()}, ${yard.id}, ${vehicleId}, ${vin},
          ${activeId ? "updated" : "checked_in"}, ${actorUserId},
          ${eventPayload}::jsonb, ${nowIso}::timestamptz
        )
      `;

      const vehicle = yield* loadVehicleWithPhotos(vehicleId);
      const livePublished = canPublishLive(yard);

      if (livePublished) {
        yield* syncVehicleToSearchIndex(yard, vehicle, nowMs);
      }

      return { vehicle, livePublished, idempotent: false };
    }),
  );
});

export const moveYardOsVehicleRow = Effect.fnUntraced(function* (
  actorUserId: string,
  input: MoveVehicleRowInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const nowIso = new Date(nowMs).toISOString();
  const nextRow = input.row.trim();
  const nextSection = input.section?.trim() || null;
  const nextSpace = input.space?.trim() || null;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const yard = yield* loadYardRecord(input.yardId);

      const updated = yield* sql`
        UPDATE yard_os.intake_vehicle
        SET section = ${nextSection},
          row_number = ${nextRow},
          space = ${nextSpace},
          updated_at = ${nowIso}::timestamptz
        WHERE id = ${input.vehicleId} AND yard_id = ${yard.id} AND status = 'on_lot'
        RETURNING vin
      `;

      const vin = Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ vin: Schema.String })))(updated),
        () => [],
      )[0]?.vin;

      if (!vin) {
        return yield* new YardOsPublishError({
          status: 404,
          message: "Active lot vehicle not found for this yard.",
        });
      }

      yield* sql`
        INSERT INTO yard_os.intake_event (
          id, yard_id, intake_vehicle_id, vin, event_type, actor_user_id, payload, created_at
        ) VALUES (
          ${crypto.randomUUID()}, ${yard.id}, ${input.vehicleId}, ${vin}, 'row_moved',
          ${actorUserId}, ${JSON.stringify({ row: nextRow, section: nextSection, space: nextSpace })}::jsonb,
          ${nowIso}::timestamptz
        )
      `;

      const vehicle = yield* loadVehicleWithPhotos(input.vehicleId);

      if (canPublishLive(yard)) {
        yield* syncVehicleToSearchIndex(yard, vehicle, nowMs);
      }

      return vehicle;
    }),
  );
});

export const crushYardOsVehicle = Effect.fnUntraced(function* (
  actorUserId: string,
  input: CrushVehicleInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const nowIso = new Date(nowMs).toISOString();

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const yard = yield* loadYardRecord(input.yardId);

      const updated = yield* sql`
        UPDATE yard_os.intake_vehicle
        SET status = ${input.reason},
          crushed_at = ${nowIso}::timestamptz,
          updated_at = ${nowIso}::timestamptz
        WHERE id = ${input.vehicleId} AND yard_id = ${yard.id} AND status = 'on_lot'
        RETURNING vin
      `;

      const vin = Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ vin: Schema.String })))(updated),
        () => [],
      )[0]?.vin;

      if (!vin) {
        return yield* new YardOsPublishError({
          status: 404,
          message: "Active lot vehicle not found for this yard.",
        });
      }

      yield* sql`
        INSERT INTO yard_os.intake_event (
          id, yard_id, intake_vehicle_id, vin, event_type, actor_user_id, payload, created_at
        ) VALUES (
          ${crypto.randomUUID()}, ${yard.id}, ${input.vehicleId}, ${vin}, ${input.reason},
          ${actorUserId}, '{}'::jsonb, ${nowIso}::timestamptz
        )
      `;

      if (canPublishLive(yard)) {
        yield* removeVehicleFromSearchIndex(yard, vin, nowMs);
      }

      return yield* loadVehicleWithPhotos(input.vehicleId);
    }),
  );
});

export const restoreYardOsVehicle = Effect.fnUntraced(function* (
  actorUserId: string,
  input: RestoreVehicleInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const nowIso = new Date(nowMs).toISOString();

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const yard = yield* loadYardRecord(input.yardId);

      const updated = yield* sql`
        UPDATE yard_os.intake_vehicle
        SET status = 'on_lot',
          crushed_at = NULL,
          updated_at = ${nowIso}::timestamptz
        WHERE id = ${input.vehicleId} AND yard_id = ${yard.id} AND status IN ('crushed', 'removed')
        RETURNING vin
      `;

      const vin = Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ vin: Schema.String })))(updated),
        () => [],
      )[0]?.vin;

      if (!vin) {
        return yield* new YardOsPublishError({
          status: 404,
          message: "Crushed or removed vehicle not found for this yard.",
        });
      }

      yield* sql`
        INSERT INTO yard_os.intake_event (
          id, yard_id, intake_vehicle_id, vin, event_type, actor_user_id, payload, created_at
        ) VALUES (
          ${crypto.randomUUID()}, ${yard.id}, ${input.vehicleId}, ${vin}, 'restored',
          ${actorUserId}, '{}'::jsonb, ${nowIso}::timestamptz
        )
      `;

      const vehicle = yield* loadVehicleWithPhotos(input.vehicleId);

      if (canPublishLive(yard)) {
        yield* syncVehicleToSearchIndex(yard, vehicle, nowMs);
      }

      return vehicle;
    }),
  );
});
