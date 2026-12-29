# Yard OS: Mobile Scan-to-Web Intake PWA & First-Party Inventory Feed

## Purpose

Yard OS is Junkyard Index's vertical-integration wedge for independent salvage yards, starting with self-serve / U-Pull-It yards that have no online inventory (such as Circus Auto Parts in Riverdale, IL), stale or no-VIN lists (such as Route 14 Auto Parts in Woodstock, IL), or overpriced legacy DMS/website tools.

Instead of building a full DMV/NMVTIS/POS accounting suite on day one, Yard OS focuses on a fast, mobile-first **Scan-to-Web Intake PWA** that lets a yard worker check in a dropped donor vehicle in under 15 seconds:

1. Scan the 17-character VIN barcode (camera `BarcodeDetector` API with manual/paste fallback) and auto-decode Year, Make, Model, Trim, Engine, Transmission, and Drivetrain via Junkyard Index's VIN decode pipeline.
2. Snap 1 to 4 donor photos (compressed client-side to JPEG <= 1280px, ~150 KB, content-addressed via SHA-256 into the `donorPhotos` R2 bucket).
3. Enter Section and Row # (auto-remembered from the previous drop with +1/-1 row steppers) plus optional Stock #, Color, and condition notes.
4. Publish (or queue offline in the back lot and auto-sync on reconnect) to both:
   - the yard's hosted Junkyard Index storefront (coordinated with Yard Websites-as-a-Service), and
   - Junkyard Index's live `search.vehicle` index and paid buyer alert pipeline.
5. One-tap **Mark Crushed / Removed** when a vehicle leaves the lot, immediately clearing it from the storefront and search index while logging an `inventory.vehicle_departure` record.

---

## Grounding in `edge/`

All tables and services live in the `edge/` Cloudflare Workers + PlanetScale Postgres monorepo (`apps/hosted/cloud`):

- **Inventory & Search:** `inventory.yard`, `inventory.vehicle` (`PRIMARY KEY (vin)`), `inventory.vin_decode_cache`, `inventory.vehicle_departure`, `search.vehicle`, `search.facet_count`.
- **Photos:** `donorPhotos` R2 bucket (`apps/hosted/cloud/src/photos/bucket.ts`), SHA-256 content-addressed writes (`donor-photos/<sha256>`), served via `/api/inventory-photos/<sha256>`.
- **Auth:** Better Auth in `auth."user"`, `auth.session`, `auth.account`, verified by the `Account` worker (`apps/hosted/cloud/src/account.ts`).
- **Alerts:** `alerts.saved_search` and `alerts.inbox_check` scanning `search.vehicle` where `alert_eligible = true` (`apps/hosted/cloud/src/alert-inbox/`).
- **Web App:** TanStack Start + TanStack Router (`apps/hosted/cloud/web`), rendered via `Dashboard` worker and fronted by `Marketing` worker (`apps/hosted/cloud/src/marketing.ts`).

---

## Expand-Only Postgres Schema (`yard_os`)

All Yard OS state lives in a dedicated `yard_os` schema added via expand-only migrations in `apps/hosted/cloud/src/migrate.ts`. Existing `inventory.*`, `search.*`, `alerts.*`, and `auth.*` tables require **zero** column alterations, drops, or breaking changes.

### 1. Yard Profiles & Access Control

```sql
CREATE SCHEMA yard_os;

CREATE TABLE yard_os.yard_profile (
  id text PRIMARY KEY,
  -- Links to inventory.yard(source, code) once first-party publishing is enabled.
  -- Kept nullable while a yard is in draft/preview mode so demo/prospect yards
  -- never pollute live inventory.yard or search.vehicle.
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
  -- Optional link to an existing scraped yard that this first-party feed supersedes.
  replaces_source text,
  replaces_location_code text,
  -- Lot layout config (e.g. default sections like Domestic/Import/Trucks, row prefix).
  lot_config jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(lot_config) = 'object'),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'preview', 'active', 'paused')),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CHECK ((source IS NULL) = (location_code IS NULL)),
  FOREIGN KEY (source, location_code) REFERENCES inventory.yard(source, code)
);

CREATE TABLE yard_os.yard_membership (
  id text PRIMARY KEY,
  yard_id text NOT NULL REFERENCES yard_os.yard_profile(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'manager', 'intake')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  revoked_at timestamptz(3),
  UNIQUE (yard_id, user_id)
);

CREATE INDEX yard_membership_user_active
  ON yard_os.yard_membership (user_id)
  WHERE status = 'active';

CREATE TABLE yard_os.yard_invite (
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
);
```

### 2. First-Party Vehicle Intake, Photos & Lifecycle Audit

```sql
CREATE TABLE yard_os.intake_vehicle (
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
);

CREATE UNIQUE INDEX intake_vehicle_active_vin
  ON yard_os.intake_vehicle (yard_id, vin)
  WHERE status = 'on_lot';

CREATE INDEX intake_vehicle_yard_status_published
  ON yard_os.intake_vehicle (yard_id, status, published_at DESC);

CREATE TABLE yard_os.intake_photo (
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
);

CREATE TABLE yard_os.intake_event (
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
);
```

---

## Zero-Collision Publication into `inventory.*`, `search.*`, and `alerts.*`

### Dedicated First-Party Source (`yard_os`)

1. **No scraper staleness penalties:** In `edge/packages/inventory/src/source.ts`, when Phase 2 activates live publishing, `"yard_os"` is registered as a valid `IngestionSource` but excluded from `activeIngestionSources` (which tracks daily automated scrapers in `catalogVisibility`). A real-time first-party yard should never disappear from search because no batch crawler ran in the last 36 hours.
2. **Per-yard service type:** `YardService.resolve("yard_os", locationCode)` resolves from `yard_os.yard_profile.service_type` (defaulting to `self_service` for U-Pull-It yards).
3. **VIN collision safety:** Because `inventory.vehicle` enforces `PRIMARY KEY (vin)`, the single-vehicle publisher checks existing ownership inside the transaction:
   - If the VIN does not exist in `inventory.vehicle`, insert with `source = 'yard_os'`, `location_code = yard.location_code`, `first_sighting = 'arrival'`, `first_seen_at = nowMs`, `last_seen_at = nowMs`, `observed_arrival_at = nowMs`, and `image_url = '/api/inventory-photos/' || primaryPhotoSha256`.
   - If the VIN already exists under the same `(source, location_code)` or the yard's configured `(replaces_source, replaces_location_code)`, update it cleanly in place.
   - If the VIN exists under a different unrelated yard, return HTTP `409 Conflict` with an actionable message naming the conflict instead of overwriting scraped inventory.
4. **Immediate search + alert visibility:**
   - Inside the same transaction, invoke `projectSearchRows` scoped to the single VIN (`SELECT * FROM inventory.vehicle WHERE vin = $1`) so `search.vehicle` receives canonical `make_aliases`, `vin_tokens`, `search_tokens`, `words`, `card`, `known = 1`, `arrival_ts = nowMs`, `first_seen = nowMs`, and `alert_eligible = true`.
   - Refresh `search.facet_count` for `(source, location_code)` only.
   - Because `search.vehicle.alert_eligible = true` and `first_seen = nowMs`, the existing `alerts.inbox_check` window scan automatically matches paid subscribers' saved searches and delivers same-day Email and Discord alerts with zero changes to the alert delivery engine.
5. **One-tap Crush / Removal:**
   - Marks `yard_os.intake_vehicle.status = 'crushed'` and `crushed_at = now()`.
   - Inserts a row into `inventory.vehicle_departure` so historical arrival-to-crush turnaround metrics stay intact.
   - Deletes the VIN from `inventory.vehicle` (which cascades to `search.vehicle`) and refreshes `search.facet_count` for `(source, location_code)`.
6. **Complete Demo Isolation:**
   - `/yard-os/demo` is strictly sandboxed in browser storage (`localStorage`) plus the read-only `GET /api/yard-os/vin-decode` endpoint. It never writes to `inventory.*`, `search.*`, `alerts.*`, or R2.

### Decide before launch

- **A crawl lists a car the owner has taken over.** Today the crawl takes the car back at its next save, because `yard_os` has no rank in `sourcePriorityRank`. Decide whether the owner's yard should keep it.
- **An owner's yard has no page.** Its cars are in search and alerts at once, but the yard directory leaves `yard_os` out: no yard page, and no place in yard counts or sitemaps. Decide what its page shows before listing it (`unlistedSource` in `publication/directory.ts`).

---

## VIN Decode Pipeline (`GET /api/yard-os/vin-decode`)

1. Normalize input (trim, uppercase, strip spaces/hyphens) and validate 17-character modern VIN (`^[A-HJ-NPR-Z0-9]{17}$`, rejecting `I`, `O`, `Q`).
2. Compute ISO 3779 check-digit validity (position 9) and infer model year from position 10 (disambiguated cleanly by position 7 numeric vs alpha per NHTSA 30-year cycle rules).
3. Compute the `PublishedVehicle.pattern(vin, year)` cache key and query `inventory.vin_decode_cache` (read-only) for fast hit metadata.
4. Query NHTSA vPIC (`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/{vin}?format=json`, 6s timeout) for full donor specs needed by yard workers and parts buyers:
   - `Make`, `Model`, `ModelYear`, `Trim`, `Series`, `Series2`
   - `DisplacementL` + `EngineCylinders` + `EngineConfiguration` + `FuelTypePrimary` -> normalized `engine` (e.g. `2.4L I4`, `5.0L V8`, `3.5L V6`)
   - `TransmissionSpeeds` + `TransmissionStyle` -> concise `transmission` (e.g. `6-Speed Automatic`, `5-Speed Manual`, `CVT`)
   - `DriveType`, `BodyClass`, `FuelTypePrimary`
5. Canonicalize Make/Model/Engine through `@junkyard-index/inventory` (`normalizeCanonicalMake`, `ConsumerBrand.resolve`, `ConsumerModel.resolve`, `VehicleEngine.normalize`, `VehicleName.modelName`) so first-party listings match Junkyard Index search filters with 100% consistency.
6. If vPIC is slow or unreachable, gracefully fall back to `inventory.vin_decode_cache` (when present) or return a structured error allowing manual entry without blocking intake.

---

## Local Buyer Demand Snapshot

To show yard owners immediate value (both inside the authenticated Yard OS dashboard and on Yard Websites-as-a-Service previews), a read-only aggregate endpoint computes anonymized demand around `(yard.lat, yard.lng)`:

- **Active local buyers:** count of `auth."user"` rows whose saved `location_lat`/`location_lng` fall within 50 mi and 100 mi (bounding box + Haversine filter).
- **Active local alerts:** count of `alerts.saved_search` rows with `email_alerts_enabled` or `discord_alerts_enabled` targeting coordinates within 50 mi / 100 mi of the yard (plus nationwide model alerts).
- **Top requested makes/models:** top 5 makes/models extracted from local `alerts.saved_search.filters` JSON.
- **Privacy rule:** strictly aggregate counts and make/model labels; zero user IDs, emails, ZIP codes, or individual saved-search text exposed.

---

## Coordination with Yard Websites-as-a-Service

Yard OS and Yard Websites-as-a-Service share the same yard identity (`yard_os.yard_profile.slug` and `inventory.yard`):

- **Indexed yards with outdated websites:** Yard Websites-as-a-Service generates a fast hosted storefront from existing crawled data, and offers Yard OS as an optional free/bundled mobile check-in upgrade for real-time Row # updates and fresher photos.
- **Offline or no-VIN yards (e.g., Circus Auto Parts, Route 14 Auto Parts):** Yard OS is the entry point: the yard worker scans cars on their phone in 15 seconds, which immediately populates both their new hosted website and Junkyard Index's nationwide search + alerts.
- **Shared demo entry:** Yard Site previews link directly to `/yard-os/demo?yard=<slug>` so a yard owner reviewing their website preview can immediately try scanning a VIN on their phone and watch the car appear on their storefront.

---

## Rollout Plan & Monthly Cost Impact

- **PR #1 (this sprint, $0/mo incremental spend):**
  - Architecture & expand-only schema specification (`docs/yard-os-architecture.md`).
  - Read-only live VIN decode API (`GET /api/yard-os/vin-decode`) backed by `inventory.vin_decode_cache` + NHTSA vPIC + `@junkyard-index/inventory` normalization.
  - Installable mobile-first PWA prototype (`/yard-os/demo`, `noindex, nofollow`, `/yard-os/manifest.webmanifest`) with camera barcode scanner, client-side JPEG compression + SHA-256 hashing, Row/Section intake, offline draft queue, one-tap Crush/Remove, and live Yard Storefront + Junkyard Index card preview.
- **PR #2 (Production Schema & Auth-Gated First-Party Publishing, ~$0/mo incremental spend within existing Workers Paid + PS-10 + R2):**
  - Apply expand-only `yard_os` Postgres migration.
  - Add operator membership/invite flows, authenticated R2 photo upload, single-vehicle publisher into `inventory.vehicle` + `search.vehicle`, and real Local Buyer Demand aggregate queries.
- **PR #3 (Pilot Onboarding & Yard Site Integration):**
  - Onboard 1 to 2 pilot independent yards (e.g., Circus Auto Parts / Route 14 Auto Parts) after Augie approves outreach and pricing.
