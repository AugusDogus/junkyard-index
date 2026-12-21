import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Expand-only schema for the authenticated Parts-Puller Bounty Board and
// Stripe Connect Express middleman payout/escrow state machine.
export const createBountyBoard = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA IF NOT EXISTS bounties`;

  yield* sql`CREATE TABLE IF NOT EXISTS bounties.puller_profile (
    user_id text PRIMARY KEY REFERENCES auth."user"(id) ON DELETE CASCADE,
    display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
    home_zip text NOT NULL CHECK (home_zip ~ '^[0-9]{5}$'),
    metro_area text NOT NULL CHECK (length(metro_area) BETWEEN 2 AND 120),
    state_abbr text CHECK (state_abbr IS NULL OR length(state_abbr) = 2),
    lat double precision,
    lng double precision,
    frequent_yards text NOT NULL CHECK (length(frequent_yards) BETWEEN 2 AND 500),
    can_ship boolean NOT NULL DEFAULT true,
    specialties text CHECK (specialties IS NULL OR length(specialties) <= 500),
    stripe_account_id text UNIQUE,
    payout_status text NOT NULL DEFAULT 'not_started'
      CHECK (payout_status IN ('not_started', 'pending', 'enabled', 'restricted')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`;

  yield* sql`CREATE TABLE IF NOT EXISTS bounties.bounty (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    buyer_user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    buyer_display_name text NOT NULL CHECK (length(buyer_display_name) BETWEEN 1 AND 80),
    status text NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'claimed', 'pulled', 'shipped', 'completed', 'cancelled')),
    part_name text NOT NULL CHECK (length(part_name) BETWEEN 3 AND 200),
    part_number text CHECK (part_number IS NULL OR length(part_number) <= 80),
    year_min integer NOT NULL CHECK (year_min BETWEEN 1950 AND 2030),
    year_max integer NOT NULL CHECK (year_max BETWEEN 1950 AND 2030 AND year_max >= year_min),
    make text NOT NULL CHECK (length(make) BETWEEN 1 AND 80),
    model text NOT NULL CHECK (length(model) BETWEEN 1 AND 120),
    trim text CHECK (trim IS NULL OR length(trim) <= 80),
    color text CHECK (color IS NULL OR length(color) <= 60),
    reference_vin text CHECK (reference_vin IS NULL OR length(reference_vin) <= 32),
    preferred_yard text CHECK (preferred_yard IS NULL OR length(preferred_yard) <= 160),
    notes text CHECK (notes IS NULL OR length(notes) <= 1500),
    destination_zip text NOT NULL CHECK (destination_zip ~ '^[0-9]{5}$'),
    destination_city text,
    destination_state text,
    destination_lat double precision,
    destination_lng double precision,
    delivery_preference text NOT NULL DEFAULT 'ship_to_me'
      CHECK (delivery_preference IN ('ship_to_me', 'local_pickup', 'either')),
    bounty_cents integer NOT NULL CHECK (bounty_cents BETWEEN 2500 AND 500000),
    shipping_cents integer NOT NULL DEFAULT 0 CHECK (shipping_cents BETWEEN 0 AND 200000),
    platform_fee_bps integer NOT NULL DEFAULT 1500 CHECK (platform_fee_bps BETWEEN 0 AND 3000),
    platform_fee_cents integer NOT NULL CHECK (platform_fee_cents >= 0),
    escrow_status text NOT NULL DEFAULT 'unfunded'
      CHECK (escrow_status IN ('unfunded', 'checkout_pending', 'funded_held', 'ready_for_payout', 'payout_released', 'refunded')),
    stripe_payment_intent_id text,
    stripe_transfer_id text,
    claimed_by_user_id text REFERENCES auth."user"(id) ON DELETE SET NULL,
    claimed_by_name text,
    accepted_offer_id uuid,
    claimed_at timestamptz,
    proof_photo_url text,
    proof_notes text CHECK (proof_notes IS NULL OR length(proof_notes) <= 1000),
    pulled_at timestamptz,
    shipping_carrier text CHECK (shipping_carrier IS NULL OR length(shipping_carrier) <= 60),
    tracking_number text CHECK (tracking_number IS NULL OR length(tracking_number) <= 120),
    shipped_at timestamptz,
    completed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`;

  yield* sql`CREATE INDEX IF NOT EXISTS bounty_status_created ON bounties.bounty (status, created_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS bounty_state_status ON bounties.bounty (destination_state, status, created_at DESC) WHERE destination_state IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS bounty_make_status ON bounties.bounty (lower(make), status, created_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS bounty_buyer ON bounties.bounty (buyer_user_id, created_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS bounty_puller ON bounties.bounty (claimed_by_user_id, created_at DESC) WHERE claimed_by_user_id IS NOT NULL`;

  yield* sql`CREATE TABLE IF NOT EXISTS bounties.offer (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bounty_id uuid NOT NULL REFERENCES bounties.bounty(id) ON DELETE CASCADE,
    puller_user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    puller_display_name text NOT NULL CHECK (length(puller_display_name) BETWEEN 1 AND 80),
    offer_cents integer NOT NULL CHECK (offer_cents BETWEEN 2500 AND 500000),
    shipping_cents integer NOT NULL DEFAULT 0 CHECK (shipping_cents BETWEEN 0 AND 200000),
    yard_name text NOT NULL CHECK (length(yard_name) BETWEEN 2 AND 160),
    eta_days integer NOT NULL CHECK (eta_days BETWEEN 1 AND 30),
    message text CHECK (message IS NULL OR length(message) <= 1000),
    status text NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn')),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (bounty_id, puller_user_id)
  )`;

  yield* sql`CREATE INDEX IF NOT EXISTS bounty_offer_lookup ON bounties.offer (bounty_id, status, created_at ASC)`;
});
