import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createYardOs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE SCHEMA IF NOT EXISTS yard_os`;

  yield* sql`CREATE TABLE IF NOT EXISTS yard_os.yard_profile (
    id text PRIMARY KEY,
    source text,
    location_code text,
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
    name text NOT NULL,
    service_type text NOT NULL CHECK (service_type IN ('self_service', 'full_service', 'both')),
    address text,
    city text NOT NULL,
    state text NOT NULL,
    postal_code text,
    lat double precision CHECK (lat BETWEEN -90 AND 90),
    lng double precision CHECK (lng BETWEEN -180 AND 180),
    phone text,
    website_url text,
    replaces_source text,
    replaces_location_code text,
    lot_config jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(lot_config) = 'object'),
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'preview', 'active', 'paused')),
    created_at timestamptz(3) NOT NULL DEFAULT now(),
    updated_at timestamptz(3) NOT NULL DEFAULT now(),
    CHECK ((source IS NULL) = (location_code IS NULL)),
    CHECK ((replaces_source IS NULL) = (replaces_location_code IS NULL)),
    FOREIGN KEY (source, location_code) REFERENCES inventory.yard(source, code)
  )`;

  yield* sql`CREATE TABLE IF NOT EXISTS yard_os.yard_membership (
    id text PRIMARY KEY,
    yard_id text NOT NULL REFERENCES yard_os.yard_profile(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('owner', 'manager', 'intake')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at timestamptz(3) NOT NULL DEFAULT now(),
    revoked_at timestamptz(3),
    UNIQUE (yard_id, user_id)
  )`;

  yield* sql`CREATE INDEX IF NOT EXISTS yard_membership_user_active
    ON yard_os.yard_membership (user_id)
    WHERE status = 'active'`;

  yield* sql`CREATE TABLE IF NOT EXISTS yard_os.yard_invite (
    id text PRIMARY KEY,
    yard_id text NOT NULL REFERENCES yard_os.yard_profile(id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
    role text NOT NULL CHECK (role IN ('owner', 'manager', 'intake')),
    email text,
    invited_by text NOT NULL REFERENCES auth."user"(id),
    expires_at timestamptz(3) NOT NULL,
    accepted_by text REFERENCES auth."user"(id),
    accepted_at timestamptz(3),
    revoked_at timestamptz(3),
    created_at timestamptz(3) NOT NULL DEFAULT now()
  )`;

  yield* sql`CREATE INDEX IF NOT EXISTS yard_invite_yard_created
    ON yard_os.yard_invite (yard_id, created_at DESC)`;

  yield* sql`CREATE TABLE IF NOT EXISTS yard_os.intake_vehicle (
    id text PRIMARY KEY,
    yard_id text NOT NULL REFERENCES yard_os.yard_profile(id) ON DELETE CASCADE,
    vin text COLLATE "C" NOT NULL,
    status text NOT NULL CHECK (status IN ('on_lot', 'crushed', 'removed')),
    year integer NOT NULL CHECK (year BETWEEN 1886 AND 2100),
    make text NOT NULL,
    model text NOT NULL,
    trim text,
    engine text,
    transmission text,
    drive_type text,
    body_class text,
    color text,
    stock_number text,
    section text,
    row_number text,
    space text,
    condition_notes text,
    decode_source text NOT NULL CHECK (decode_source IN ('vin_decode_cache', 'vpic_live', 'manual')),
    client_idempotency_key text NOT NULL,
    created_by text NOT NULL REFERENCES auth."user"(id),
    published_at timestamptz(3) NOT NULL DEFAULT now(),
    crushed_at timestamptz(3),
    updated_at timestamptz(3) NOT NULL DEFAULT now(),
    UNIQUE (yard_id, client_idempotency_key)
  )`;

  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS intake_vehicle_active_vin
    ON yard_os.intake_vehicle (yard_id, vin)
    WHERE status = 'on_lot'`;

  yield* sql`CREATE INDEX IF NOT EXISTS intake_vehicle_yard_status_published
    ON yard_os.intake_vehicle (yard_id, status, published_at DESC)`;

  yield* sql`CREATE TABLE IF NOT EXISTS yard_os.intake_photo (
    id text PRIMARY KEY,
    intake_vehicle_id text NOT NULL REFERENCES yard_os.intake_vehicle(id) ON DELETE CASCADE,
    yard_id text NOT NULL REFERENCES yard_os.yard_profile(id) ON DELETE CASCADE,
    sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    r2_key text NOT NULL,
    content_type text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 4000000),
    width integer CHECK (width > 0),
    height integer CHECK (height > 0),
    sort_order smallint NOT NULL CHECK (sort_order BETWEEN 0 AND 3),
    created_by text NOT NULL REFERENCES auth."user"(id),
    created_at timestamptz(3) NOT NULL DEFAULT now(),
    UNIQUE (intake_vehicle_id, sort_order)
  )`;

  yield* sql`CREATE TABLE IF NOT EXISTS yard_os.intake_event (
    id text PRIMARY KEY,
    yard_id text NOT NULL REFERENCES yard_os.yard_profile(id) ON DELETE CASCADE,
    intake_vehicle_id text NOT NULL REFERENCES yard_os.intake_vehicle(id) ON DELETE CASCADE,
    vin text COLLATE "C" NOT NULL,
    event_type text NOT NULL CHECK (
      event_type IN ('checked_in', 'updated', 'row_moved', 'photo_added', 'crushed', 'removed', 'restored')
    ),
    actor_user_id text NOT NULL REFERENCES auth."user"(id),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
    created_at timestamptz(3) NOT NULL DEFAULT now()
  )`;

  yield* sql`CREATE INDEX IF NOT EXISTS intake_event_yard_created
    ON yard_os.intake_event (yard_id, created_at DESC)`;
});
