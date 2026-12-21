# Pro / Flipper Tier & Parts-Puller Vertical Plan

## 1. Executive Summary

Junkyard Index currently monetizes consumers at $3/mo (Lite) and $7/mo (Full). Our PlanetScale production database (`junkyard-index-rewrite`) already holds **497,079 vehicles across 459 yards** (486,557 active) with **4,708 newly seen vehicles per day** (~38,016/week) and **99.62% valid 17-character VIN coverage**.

To break out of the $3 to $7/mo consumer ceiling, we are executing two parallel growth bets:

1. **Pro / Flipper Tier ($29 to $39/mo target ARPU):** Built for eBay/Marketplace parts resellers, mobile pullers, and independent auto shops who monetize arrival speed and VIN-level spec filtering.
2. **Parts-Puller Bounty / Request Vertical:** Captures structured demand from visitors already asking in our contact form for someone to pull and ship a specific part, and validates two-sided local puller supply before investing in escrow or payouts.

**Incremental infrastructure cost for Phase 1:** $0/mo (reuses existing PlanetScale Postgres, Cloudflare Workers, Nightmail, and PostHog). No live Stripe or Polar prices are created until Augie approves final pricing.

---

## 2. PlanetScale Data Edge Audit (Live Production Snapshot)

Audited directly against `inventory.vehicle`, `inventory.vin_decode_cache`, `search.vehicle`, `inventory.yard`, and anonymized aggregates of `alerts.saved_search`.

### 2.1 Inventory & Attribute Coverage

| Attribute | Count | % of 497,079 Vehicles | Current Status |
| --- | ---: | ---: | --- |
| Total indexed vehicles | 497,079 | 100.00% | 486,557 active (`missing_since_at IS NULL`) across 459 yards |
| Valid 17-char VIN | 495,190 | 99.62% | Decodable via NHTSA vPIC batch API |
| VIN decode cache match (`data IS NOT NULL`) | 491,172 | 98.81% | 55,582 cached patterns (53,884 with decoded JSON) |
| Vehicle photos (`image_url`) | 398,651 | 80.20% | Rendered on search cards |
| Trim (`inventory.vehicle.trim`) | 348,446 | 70.10% | Displayed on cards; searchable only via raw tokens, no facet |
| Arrival date (`available_date`) | 322,805 | 64.94% | **99.09% of self-service** (297,101 / 299,841) have known arrival dates |
| Yard row (`row`) | 311,279 | 62.62% | Displayed on cards for fast pull routing |
| **DriveType in `vin_decode_cache`** | **312,220** | **62.81%** | **Already decoded in DB, completely unused in `inventory.vehicle` & `search.vehicle`** |
| Color (`color`) | 256,066 | 51.51% | Indexed facet |
| **Series in `vin_decode_cache`** | **151,054** | **30.39%** | **Already decoded in DB, unused in search** |
| Engine (`inventory.vehicle.engine`) | 95,229 | 19.16% | Yard-only (Row52 36k, Pull-A-Part 35.4k, BYOT 4.9k); **not indexed in `search.vehicle`** |
| Transmission (`inventory.vehicle.transmission`) | 71,872 | 14.46% | Yard-only (Row52 36k, Pull-A-Part 28.1k); 4,518 explicit manual; **not indexed** |
| **Electrification in `vin_decode_cache`** | **8,244** | **1.66%** | **Hybrid/PHEV/EV donors; unused in search** |
| Body Style (`BodyClass`) | 0 | 0.00% | Unlocked to ~99% by one-time vPIC batch re-enrichment of the 55,582 cached patterns |

### 2.2 Hidden Data Edge Ready to Unlock

1. **DriveType is already sitting in PlanetScale for 312,220 vehicles (62.8%):**
   - `4x2`: 125,659
   - `4WD/4-Wheel Drive/4x4`: **89,219** (17.95%)
   - `FWD/Front-Wheel Drive`: 53,727
   - `AWD/All-Wheel Drive`: **33,891** (6.82%)
   - `RWD/Rear-Wheel Drive`: **7,045** (1.42%)
   - Total AWD/4WD/4x4 immediately unlockable without external API calls: **123,110 vehicles (24.77%)**.
2. **One-time free NHTSA vPIC re-enrichment takes ~1,112 batch requests:**
   - Because `inventory.vin_decode_cache` deduplicates 491,172 vehicles down to just **55,582 unique VIN patterns** (`v2:<pos1-8><pos10-11>[lowVol]:<year>`), calling NHTSA `DecodeVINValuesBatch` (50 patterns/request) fills `displacement_l`, `engine_cylinders`, `turbo`, `fuel_type`, `transmission_style`, and `body_class` across ~99% of inventory at $0 API cost.
   - This turns our 19% engine and 14% transmission coverage into ~95%+ VIN-decoded coverage nationwide, including PYP (74.5k vehicles) and Hollander (75.7k vehicles) which currently report 0% engine/transmission natively.
3. **Arrival Freshness Velocity:**
   - **Self-service:** 299,841 total, 4,342 first-seen in last 24h, 34,613 first-seen in last 7d (~4,945/day).
   - **Full-service:** 163,809 total, 224 first-seen in last 24h, 1,149 first-seen in last 7d.
   - **Both:** 33,240 total, 142 first-seen in last 24h, 2,249 first-seen in last 7d.
   - **Total freshness:** ~4,708 newly seen vehicles/day (~38,016/week) across 459 yards.

### 2.3 Highest-Margin Donor Niches in Current Live Inventory

| Donor Niche | Active Inventory | Why Flippers Pay $29 to $49/mo |
| --- | ---: | --- |
| **Truck / SUV / 4WD Drivetrains** | **65,617** truck/SUV donors (+ **123,110** AWD/4WD/4x4 in VIN cache) | Transfer cases, front diffs, locking hubs, tailgates, diesel/V8 modules. Top models: F-150 (13,335; 1,337 2015+), Silverado 1500 (7,201; 1,290 2015+), Explorer (6,589), Grand Cherokee (5,143), Tahoe (3,830), F-250/F-350 Super Duty (4,713 combined), Sierra 1500 (2,887 combined), Silverado 2500 (1,189), Tundra (1,103), Wrangler (1,079), 4Runner (986), Tacoma (964). 12,158 explicit V8/HD engines; 785 explicit diesels. |
| **2015+ Late-Model Electronics & Lighting** | **82,601** vehicles 2015+ (**32,379** 2018+, **16,235** 2020+, **7,523** 2022+) | LED/adaptive headlights ($300 to $900/pair), radar/ADAS sensors, blind-spot modules, infotainment head units, digital clusters. First puller to the yard wins the high-margin electronics before they get smashed or pulled. |
| **German & Luxury Modules / Headlights / ECUs** | **54,883** luxury/Euro donors (**7,498** are 2015+; **30,842** German) | BMW (9,158; 1,309 2015+), VW (9,653; 1,630 2015+), Mercedes-Benz (7,380; 960 2015+), Cadillac (7,326), Acura (5,778), Infiniti (5,240; 1,011 2015+), Lexus (4,647), Audi (4,204; 949 2015+), Volvo (3,442), Land Rover (1,467). High eBay resale velocity on OEM modules, amplifiers, xenon/LED lamps, and trim. |
| **Enthusiast / Performance / Manual Swaps** | **22,482** enthusiast donors + **4,518** explicit manuals (pre-vPIC backfill) | Mustang (2,610), Charger (2,530), Impreza (1,701), Camaro (1,100), Challenger (436), Corvette (271), GTI (255), WRX (214). Manual transmissions, LSD diffs, Brembo calipers, turbo plumbing, sport seats, and gauges disappear within 24 hours of yard drop. |
| **Hybrid / PHEV / EV Donors** | **8,244** electrified vehicles in VIN cache | HV battery packs/modules, inverters, ABS actuators, and hybrid-specific ECUs command $400 to $1,500+ on eBay. |

---

## 3. Pro / Flipper Tier Design ($29 to $39/mo)

### 3.1 Proposed Packaging & Pricing Ladder (Pending Augie Approval for Live Stripe Prices)

| Tier | Monthly | Annual | Target Segment | Key Differentiation |
| --- | ---: | ---: | --- | --- |
| Free | $0 | $0 | Casual DIYers | Unlimited search, first 24 results, year + radius filters |
| Lite | $3/mo | $30/yr | Regular DIYers | Full results, basic facets (make, color, state, yard, source), saved searches |
| Full | $7/mo | $60/yr | Active DIYers | Daily email + Discord alerts on saved searches |
| **Pro / Flipper** | **$39/mo** (or **$29/mo** founding offer) | **$349/yr** | eBay/Marketplace flippers, mobile pullers, independent shops | **VIN-decoded spec filters, instant yard-publish alerts + webhooks, 50+ bulk watchlists, CSV/JSON export, Fresh High-Value Arrivals feed** |

*Price sensitivity is directly measured on `/pro` (`$29/mo`, `$39/mo`, `$49/mo`, or unsure) before we lock live Stripe price IDs.*

### 3.2 Core Pro Capabilities & Technical Implementation Scope

1. **VIN-Decoded Spec Filters (PR #2):**
   - Expand `inventory.vin_decode_cache` schema to cache NHTSA vPIC `BodyClass`, `DisplacementL`, `EngineCylinders`, `Turbo`, `FuelTypePrimary`, and `TransmissionStyle` alongside existing `driveType`, `trim`, `series`, and `electrificationLevel`.
   - Add nullable columns on `inventory.vehicle` (`drive_type`, `body_style`, `fuel_type`, `engine_cylinders`, `displacement_l`, `is_turbo`, `transmission_style`) and project normalized filter columns + GIN/B-tree indexes onto `search.vehicle`.
   - Expose Pro-gated search facets on `/search`: **Trim**, **Drivetrain (AWD/4WD/RWD/FWD)**, **Transmission (Manual/Auto/CVT)**, **Engine / Displacement / Turbo / Diesel / Hybrid**, and **Body Style**.
2. **Instant Yard-Publish Alerts & Webhooks (PR #3):**
   - Trigger alert evaluation immediately at the end of each yard's `reconcileYardInventory` publication (instead of waiting for daily batch digests) for `pro` subscribers.
   - Add signed custom HTTPS webhook delivery (`POST` JSON payload with VIN, year/make/model/trim/drivetrain/engine, yard, row, photo URL, arrival timestamp) alongside instant Discord DM/channel webhook and priority email.
3. **Bulk Watchlists (50+ Saved Searches) & Preset Packs (PR #3):**
   - Raise saved search + alert quotas for Pro (e.g., up to 100 active watchlists) with bulk CSV/text import and one-click donor niche packs ("2015+ German Luxury", "4WD Diesel Trucks", "Manual Transmissions near me").
4. **CSV / JSON Export (PR #3):**
   - One-click export of filtered search results (up to 1,000 rows per export) including VIN, stock number, row/section/space, arrival date, trim, drivetrain, engine, transmission, yard contact, and photo URL for pull-list routing and eBay comp spreadsheets.
5. **Fresh High-Value Arrivals Feed (PR #3):**
   - Dedicated Pro view showing vehicles arrived in the last 24h to 48h within a user's radius that match high-margin signals (2015+ model year, luxury/German makes, AWD/4WD trucks, manual/turbo/V8/hybrid specs, photos present).

---

## 4. Parts-Puller Bounty / Request Vertical Design

### 4.1 Validated Problem
Visitors (including real contact-form inquiries from buyers like Rob and Mirtural) already land on Junkyard Index looking for someone to pull and ship a specific part from a donor vehicle we index. Today, `/contact` explicitly tells them we do not pull parts and bounces them back to `/search`.

### 4.2 Staged Validation (No Heavy Escrow Before Liquidity)

1. **Phase 1: Two-Sided Intake & Liquidity Measurement (Shipped in PR #1):**
   - Launch `/parts-puller` with two clear paths:
     - **Request a Part Pull:** Captures vehicle (year/make/model), part needed, destination ZIP, budget band (`Under $150`, `$150 to $350`, `$350 to $750`, `$750+`), shipping vs local pickup preference, optional reference VIN, and contact email.
     - **Join as a Local Puller:** Captures name, email, home ZIP, metro area, yards frequented, shipping capability, and vehicle/part specialties.
   - Add a direct link from the existing `/contact` part-seeker callout box to `/parts-puller` so inbound demand is captured structurally instead of lost.
   - Store all submissions in PlanetScale (`demand.part_pull_request`, `demand.puller_application`), alert Augie via Nightmail + ops webhook, and track weekly metro-level overlap between buyer ZIPs, live donor inventory, and puller ZIPs.
2. **Phase 2: Manual Concierge Pilot (Trigger: >= 10 pull requests/week OR >= 5 overlapping metros):**
   - Match incoming requests against live `search.vehicle` inventory within 50 miles of a registered puller.
   - Manually introduce buyer + local puller on a small test batch (10 to 20 pulls) to measure fulfillment rate, average part bounty ($100 to $400), shipping friction, and realistic platform take-rate (target 15% to 20%).
3. **Phase 3: Self-Serve Bounties & Escrow (Trigger: >= 30% concierge match-to-fulfillment rate):**
   - Add donor-card "Request a Pull" CTA pre-filled with VIN + yard + row.
   - Integrate Stripe Connect Express payouts with photo-proof release (puller uploads pulled-part + receipt photo + tracking number before payout releases).

---

## 5. Phased Execution Plan

- **PR #1 (This PR):**
  - Grounded PlanetScale audit & implementation plan (`docs/pro-flipper-and-parts-puller-plan.md`).
  - Expand-only Postgres migration `54_flipper_vertical_intake` (`demand.pro_waitlist`, `demand.part_pull_request`, `demand.puller_application`).
  - Typed Effect Schema validation, HMAC IP rate limiting (5/hr), Nightmail + ops webhook delivery, and Worker RPC routes (`/api/pro-waitlist`, `/api/part-pull-request`, `/api/puller-signup`).
  - Public Astro + React pages `/pro` and `/parts-puller`, plus funnel links on `/contact`, `/pricing` (preserving existing pricing cards and oracle parity), footer, and sitemap.
- **PR #2 (Next):**
  - Surface `drive_type`, `series`, `electrification_level` already cached in `inventory.vin_decode_cache` (312,220 vehicles immediately) plus vPIC batch re-enrichment script for `engine`, `transmission`, `turbo`, `fuel_type`, `body_class` across the 55,582 cached VIN patterns.
- **PR #3:**
  - Pro search filters, CSV/JSON export, Fresh High-Value Arrivals feed, and instant per-publication webhook/Discord/email alert delivery.
- **PR #4 (Post-Approval):**
  - Live Stripe/Polar `pro` tier entitlement activation once Augie approves final pricing.

---

## 6. Decisions Needed from Augie Before Live Billing / Outreach

1. **Pro Pricing Approval:** Confirm whether to launch Pro at **$39/mo ($349/yr)** with a **$29/mo founding rate** for waitlist members, or start directly at **$29/mo ($290/yr)**.
2. **Parts-Puller Concierge Pilot:** Confirm whether Augie wants immediate email/webhook forwarding of every part-pull request to `augie@junkyardindex.com` (wired by default when `JUNKYARD_PRODUCTION_WRITES=true`) and approve manual puller matching once we hit 5 overlapping metro requests.
