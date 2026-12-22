import type { YardOsDemandSnapshot } from "@junkyard-index/hosted-cloud-web/yard-os";
import { milesBetween } from "@junkyard-index/inventory/distance";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { SavedSearchFilters } from "@junkyard-index/search/saved-search";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

const UserCoordRow = Schema.Array(
  Schema.Struct({
    lat: Schema.Number,
    lng: Schema.Number,
  }),
);

const AlertDemandRow = Schema.Array(
  Schema.Struct({
    filters: Schema.String,
    user_lat: Schema.NullOr(Schema.Number),
    user_lng: Schema.NullOr(Schema.Number),
  }),
);

const decodeFilters = Schema.decodeUnknownOption(Schema.fromJsonString(SavedSearchFilters));

const LAT_BOUND_DEG = 1.5; // ~103 miles north/south
const MAX_LNG_BOUND_DEG = 3.0; // generous longitude bounding box up to ~60 deg N

/**
 * Compute an anonymized local buyer demand snapshot around a yard's coordinates.
 * Exposes ONLY aggregate counts and top requested makes; never returns user IDs,
 * emails, ZIP codes, or individual saved-search criteria.
 */
export const readLocalBuyerDemand = Effect.fnUntraced(function* (
  lat: number | null,
  lng: number | null,
): Effect.fn.Return<YardOsDemandSnapshot, never, SqlClient.SqlClient> {
  const nowMs = yield* Clock.currentTimeMillis;
  const computedAt = new Date(nowMs).toISOString();

  if (lat === null || lng === null) {
    return {
      buyersWithin50Mi: 0,
      buyersWithin100Mi: 0,
      activeAlertsWithin50Mi: 0,
      activeAlertsWithin100Mi: 0,
      topMakes: [],
      computedAt,
    };
  }

  const sql = yield* SqlClient.SqlClient;
  const yardPoint = { lat, lng };
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const lngDelta = Math.min(MAX_LNG_BOUND_DEG, LAT_BOUND_DEG / cosLat);

  const [userRows, alertRows] = yield* Effect.all(
    [
      sql`
        SELECT location_lat::double precision AS lat, location_lng::double precision AS lng
        FROM auth."user"
        WHERE location_lat BETWEEN ${lat - LAT_BOUND_DEG} AND ${lat + LAT_BOUND_DEG}
          AND location_lng BETWEEN ${lng - lngDelta} AND ${lng + lngDelta}
          AND lower(coalesce(email, '')) NOT LIKE 'qa-%@junkyardindex.com'
      `.pipe(Effect.option),
      sql`
        SELECT s.filters,
          u.location_lat::double precision AS user_lat,
          u.location_lng::double precision AS user_lng
        FROM alerts.saved_search s
        JOIN auth."user" u ON u.id = s.user_id
        WHERE (s.email_alerts_enabled OR s.discord_alerts_enabled)
          AND s.alert_quarantined_at IS NULL
          AND lower(coalesce(u.email, '')) NOT LIKE 'qa-%@junkyardindex.com'
        LIMIT 5000
      `.pipe(Effect.option),
    ],
    { concurrency: "unbounded" },
  );

  let buyersWithin50Mi = 0;
  let buyersWithin100Mi = 0;

  if (Option.isSome(userRows)) {
    const parsedUsers = Schema.decodeUnknownOption(UserCoordRow)(userRows.value);

    if (Option.isSome(parsedUsers)) {
      for (const row of parsedUsers.value) {
        const miles = milesBetween(yardPoint, { lat: row.lat, lng: row.lng });

        if (miles <= 100) {
          buyersWithin100Mi += 1;

          if (miles <= 50) buyersWithin50Mi += 1;
        }
      }
    }
  }

  let activeAlertsWithin50Mi = 0;
  let activeAlertsWithin100Mi = 0;
  const makeCounts = new Map<string, number>();

  if (Option.isSome(alertRows)) {
    const parsedAlerts = Schema.decodeUnknownOption(AlertDemandRow)(alertRows.value);

    if (Option.isSome(parsedAlerts)) {
      for (const row of parsedAlerts.value) {
        const filters = decodeFilters(row.filters);

        const searchLat = Option.isSome(filters)
          ? (filters.value.near?.lat ?? row.user_lat)
          : row.user_lat;

        const searchLng = Option.isSome(filters)
          ? (filters.value.near?.lng ?? row.user_lng)
          : row.user_lng;

        if (searchLat === null || searchLng === null) continue;

        const miles = milesBetween(yardPoint, { lat: searchLat, lng: searchLng });

        if (miles > 100) continue;

        activeAlertsWithin100Mi += 1;

        if (miles <= 50) activeAlertsWithin50Mi += 1;

        if (Option.isSome(filters) && filters.value.makes) {
          for (const rawMake of filters.value.makes) {
            const canonical = normalizeCanonicalMake(rawMake);

            if (canonical === "Other") continue;

            makeCounts.set(canonical, (makeCounts.get(canonical) ?? 0) + 1);
          }
        }
      }
    }
  }

  const topMakes = [...makeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([make, count]) => ({ make, count }));

  return {
    buyersWithin50Mi,
    buyersWithin100Mi,
    activeAlertsWithin50Mi,
    activeAlertsWithin100Mi,
    topMakes,
    computedAt,
  };
});
