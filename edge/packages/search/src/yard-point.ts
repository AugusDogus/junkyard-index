import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Publication rewrites only the vehicles that changed, so after a location
// correction one yard can have vehicles at two points.
export const createYardPoints = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE search.yard_point (
    source text NOT NULL, location_code text NOT NULL, service text NOT NULL,
    lat double precision NOT NULL, lng double precision NOT NULL,
    vehicles integer NOT NULL CHECK (vehicles >= 0),
    PRIMARY KEY (source, location_code, service, lat, lng)
  )`;

  const points = (vehicles: string) => sql`SELECT source, location_code, service,
      (card #>> '{_geoloc,lat}')::float8 AS lat, (card #>> '{_geoloc,lng}')::float8 AS lng,
      count(*)::int AS vehicles
    FROM ${sql.literal(vehicles)} GROUP BY 1,2,3,4,5`;

  // Triggers keep the counts exact for every writer, including foreign key
  // cascades and Workers deployed before this table existed.
  yield* sql`CREATE FUNCTION search.count_yard_points() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'TRUNCATE' THEN
        DELETE FROM search.yard_point;
        RETURN NULL;
      END IF;
      IF TG_OP <> 'INSERT' THEN
        UPDATE search.yard_point p SET vehicles = p.vehicles - r.vehicles
          FROM (${points("removed")}) r
          WHERE (p.source, p.location_code, p.service, p.lat, p.lng)
            = (r.source, r.location_code, r.service, r.lat, r.lng);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        INSERT INTO search.yard_point AS p ${points("added")}
          ON CONFLICT (source, location_code, service, lat, lng)
          DO UPDATE SET vehicles = p.vehicles + excluded.vehicles;
      END IF;
      RETURN NULL;
    END $$`;

  // Creating the first trigger blocks writers until this transaction commits,
  // so the backfill below counts exactly the rows the triggers have not seen.
  yield* sql`CREATE TRIGGER yard_points_inserted AFTER INSERT ON search.vehicle
    REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION search.count_yard_points()`;
  yield* sql`CREATE TRIGGER yard_points_updated AFTER UPDATE ON search.vehicle
    REFERENCING OLD TABLE AS removed NEW TABLE AS added
    FOR EACH STATEMENT EXECUTE FUNCTION search.count_yard_points()`;
  yield* sql`CREATE TRIGGER yard_points_deleted AFTER DELETE ON search.vehicle
    REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION search.count_yard_points()`;
  yield* sql`CREATE TRIGGER yard_points_truncated AFTER TRUNCATE ON search.vehicle
    FOR EACH STATEMENT EXECUTE FUNCTION search.count_yard_points()`;

  yield* sql`INSERT INTO search.yard_point ${points("search.vehicle")}`;
  yield* sql`ANALYZE search.yard_point`;
});
