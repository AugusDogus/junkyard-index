import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createInventory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE SCHEMA inventory`;
  yield* sql`CREATE TABLE inventory.yard (
    source text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    operator text,
    address text,
    city text NOT NULL,
    state text NOT NULL,
    postal_code text,
    lat double precision CHECK (lat BETWEEN -90 AND 90),
    lng double precision CHECK (lng BETWEEN -180 AND 180),
    website_url text,
    phone text,
    email text,
    updated_at bigint NOT NULL,
    PRIMARY KEY (source, code)
  )`;
  yield* sql`CREATE TABLE inventory.vehicle (
    vin text COLLATE "C" PRIMARY KEY,
    source text NOT NULL,
    year integer NOT NULL,
    make text NOT NULL,
    model text NOT NULL,
    color text,
    stock_number text,
    image_url text,
    available_date text,
    location_code text NOT NULL,
    location_name text NOT NULL,
    state text NOT NULL,
    state_abbr text NOT NULL,
    lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
    lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
    section text,
    "row" text,
    space text,
    details_url text,
    parts_url text,
    prices_url text,
    engine text,
    trim text,
    transmission text,
    first_seen_at bigint NOT NULL,
    last_seen_at bigint NOT NULL CHECK (last_seen_at >= first_seen_at),
    missing_since_at bigint,
    missing_run_count integer CHECK (missing_run_count >= 0),
    location_city text NOT NULL DEFAULT 'Unknown',
    observed_arrival_at bigint,
    source_make text,
    source_model text,
    first_sighting text NOT NULL DEFAULT 'arrival' CHECK (first_sighting IN ('yard_backfill','arrival')),
    FOREIGN KEY (source, location_code) REFERENCES inventory.yard(source, code)
  )`;
  yield* sql`CREATE INDEX vehicle_yard_vin ON inventory.vehicle (source, location_code, vin)`;
  yield* sql`CREATE TABLE inventory.seed (
    singleton boolean PRIMARY KEY CHECK (singleton),
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    yards integer NOT NULL CHECK (yards > 0),
    vehicles integer NOT NULL CHECK (vehicles >= 0),
    loaded_at timestamptz NOT NULL DEFAULT now()
  )`;
});
