import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Expand-only demand capture tables for the Pro/Flipper tier waitlist and the
// two-sided Parts-Puller vertical pilot.
export const createDemandIntake = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA demand`;

  yield* sql`CREATE TABLE demand.pro_waitlist (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    received_at timestamptz NOT NULL DEFAULT now(),
    user_id text REFERENCES auth."user"(id) ON DELETE SET NULL,
    email text NOT NULL CHECK (length(email) BETWEEN 3 AND 320),
    role text NOT NULL CHECK (role IN ('parts_flipper', 'mobile_puller', 'auto_shop', 'enthusiast', 'other')),
    target_price text NOT NULL CHECK (target_price IN ('29_mo', '39_mo', '49_mo', 'unsure')),
    top_feature text NOT NULL CHECK (top_feature IN ('vin_filters', 'instant_alerts', 'bulk_watchlists', 'csv_export', 'high_value_feed')),
    donor_focus text CHECK (donor_focus IS NULL OR length(donor_focus) <= 300),
    source_page text NOT NULL CHECK (source_page IN ('pro', 'pricing', 'search')),
    rate_key text NOT NULL
  )`;

  yield* sql`CREATE INDEX pro_waitlist_rate_window ON demand.pro_waitlist (rate_key, received_at)`;
  yield* sql`CREATE INDEX pro_waitlist_received ON demand.pro_waitlist (received_at DESC)`;

  yield* sql`CREATE TABLE demand.part_pull_request (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    received_at timestamptz NOT NULL DEFAULT now(),
    user_id text REFERENCES auth."user"(id) ON DELETE SET NULL,
    requester_name text NOT NULL CHECK (length(requester_name) BETWEEN 1 AND 100),
    requester_email text NOT NULL CHECK (length(requester_email) BETWEEN 3 AND 320),
    vehicle_summary text NOT NULL CHECK (length(vehicle_summary) BETWEEN 3 AND 200),
    part_needed text NOT NULL CHECK (length(part_needed) BETWEEN 3 AND 500),
    destination_zip text NOT NULL CHECK (destination_zip ~ '^[0-9]{5}$'),
    budget_range text NOT NULL CHECK (budget_range IN ('under_150', '150_350', '350_750', '750_plus', 'unsure')),
    delivery_preference text NOT NULL CHECK (delivery_preference IN ('ship_to_me', 'local_pickup', 'either')),
    reference_vin text CHECK (reference_vin IS NULL OR length(reference_vin) <= 32),
    notes text CHECK (notes IS NULL OR length(notes) <= 1500),
    rate_key text NOT NULL
  )`;

  yield* sql`CREATE INDEX part_pull_rate_window ON demand.part_pull_request (rate_key, received_at)`;
  yield* sql`CREATE INDEX part_pull_zip_received ON demand.part_pull_request (destination_zip, received_at DESC)`;

  yield* sql`CREATE TABLE demand.puller_application (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    received_at timestamptz NOT NULL DEFAULT now(),
    user_id text REFERENCES auth."user"(id) ON DELETE SET NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    email text NOT NULL CHECK (length(email) BETWEEN 3 AND 320),
    home_zip text NOT NULL CHECK (home_zip ~ '^[0-9]{5}$'),
    metro_area text NOT NULL CHECK (length(metro_area) BETWEEN 2 AND 120),
    frequent_yards text NOT NULL CHECK (length(frequent_yards) BETWEEN 2 AND 500),
    can_ship boolean NOT NULL DEFAULT true,
    specialties text CHECK (specialties IS NULL OR length(specialties) <= 500),
    rate_key text NOT NULL
  )`;

  yield* sql`CREATE INDEX puller_app_rate_window ON demand.puller_application (rate_key, received_at)`;
  yield* sql`CREATE INDEX puller_app_zip_received ON demand.puller_application (home_zip, received_at DESC)`;
});
