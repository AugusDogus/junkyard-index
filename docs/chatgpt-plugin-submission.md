# ChatGPT Apps & Plugin Directory Submission Packet

This packet contains every review-ready detail needed to submit **Junkyard Index** to the OpenAI ChatGPT Apps / Plugin Directory (`platform.openai.com/plugins`).

---

## 1. Directory Listing Metadata (SEO-Tuned for Mid-Conversation Discovery)

- **App / Plugin Name:** `Junkyard Index`
- **Short Subtitle (under 60 chars):** `Live salvage yard & u-pull-it car inventory search`
- **Category:** Automotive / Shopping / Local Search
- **Publisher Legal Name:** `whisp labs LLC` (matches `/privacy` and `/terms`)
- **Website URL:** `https://junkyardindex.com`
- **Privacy Policy URL:** `https://junkyardindex.com/privacy`
- **Terms of Service URL:** `https://junkyardindex.com/terms`
- **Support / Contact URL:** `https://junkyardindex.com/contact`

### Short Description (Directory Card)
> Search live u-pull-it and pull-a-part salvage yard inventory across 450+ junkyards in the US and Canada. Find donor vehicles by year, make, model, ZIP code, drivetrain, transmission, or VIN.

### Long Description (Directory Detail Page)
> Junkyard Index helps DIY mechanics, restorers, and auto shops find donor vehicles at local salvage yards without checking dozens of separate yard websites.
>
> Search more than 497,000 live vehicles across 450+ self-service and full-service yards (including Pick-n-Pull, Pull-A-Part, LKQ Pick Your Part, Wrench-A-Part, iPull-uPull, and regional salvage yards):
> - **Salvage yard car search:** Find donor vehicles by year, make, model, ZIP code, radius, drivetrain, transmission, engine, or trim with yard row numbers, arrival dates, and photos.
> - **Junkyard near me finder:** Locate nearby u-pull-it and full-service salvage yards with live vehicle counts, addresses, chains, and driving distances.
> - **Live yard inventory snapshots:** Browse the newest vehicles and top makes in stock at any specific salvage yard.
> - **VIN decode and donor matching:** Decode any 17-character VIN into factory Year, Make, Model, Trim, Drivetrain, Engine, and Transmission specs and see how many matching donor vehicles are currently in salvage yards.
>
> All tools are read-only and anonymous. No account or sign-in is required to search inventory.

---

## 2. Branding & Icon Assets

All production assets are hosted on `https://junkyardindex.com`:

- **App Icon (PNG, 180x180):** `https://junkyardindex.com/apple-icon.png` (source: `edge/apps/marketing/public/apple-icon.png`)
- **Favicon (SVG):** `https://junkyardindex.com/favicon.svg` (source: `edge/apps/marketing/public/favicon.svg`)
- **Small Icon (PNG, 48x48):** `https://junkyardindex.com/icon.png` (source: `edge/apps/marketing/public/icon.png`)
- **OpenGraph / Feature Card (PNG):** `https://junkyardindex.com/opengraph-image` (source: `edge/apps/marketing/public/social-card.png`)

*(Note: If OpenAI requires a 512x512 square PNG upload in the Developer Portal, export `edge/apps/marketing/public/favicon.svg` at 512x512 PNG before uploading.)*

---

## 3. Remote MCP Server Configuration

- **Transport:** MCP Streamable HTTP (`POST` JSON-RPC 2.0, stateless `GET` returns `405 Method Not Allowed`)
- **Production Endpoint URL:** `https://junkyardindex.com/mcp`
- **Protocol Versions Supported:** `2025-06-18` (default), `2025-03-26`, `2024-11-05`
- **Authentication:** `None` (anonymous, read-only public catalog)
- **Interactive UI Widgets (MCP Apps):**
  - `ui://junkyard-index/vehicle-results.html` (`text/html;profile=mcp-app`)
  - `ui://junkyard-index/yard-directory.html` (`text/html;profile=mcp-app`)
  - `ui://junkyard-index/vin-decode.html` (`text/html;profile=mcp-app`)
- **Widget CSP Domains:** `resourceDomains: ["https://junkyardindex.com"]`, `connectDomains: []`
- **UTM Attribution on Outbound Links:** `utm_source=chatgpt&utm_medium=mcp_plugin&utm_campaign=<tool_name>`
  - View on Junkyard Index (`/search` & `/junkyards/...`)
  - Set Arrival Alert (7-day free trial) (`/pricing`)
  - Post a Part Bounty (`/bounties`)
  - eBay Motors fallback when 0 donor vehicles match

---

## 4. Neutral Copy & Safety Audit

| Check | Status | Details |
| --- | --- | --- |
| Read-only anonymous access | Pass | Zero OAuth friction; no login or test account required. |
| MCP tool annotations | Pass | Every tool sets `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`. |
| Neutral directory wording | Pass | Uses natural car-part user phrases (`junkyard near me`, `u-pull-it`, `donor vehicle`, `VIN decode`); zero developer jargon (`CLI`, `run`, `execute`, `API`). |
| Anti-scraping & abuse controls | Pass | Per-IP rate limits (120 general / 30 tool calls per minute -> HTTP `429` + `Retry-After`), 32 KiB max body, hard cap of 20 results per call, zero `page`/`offset` parameters, strict schema rejecting unknown properties. |
| Privacy & PII | Pass | Zero user PII in MCP responses or telemetry (`$ip: null`, `$process_person_profile: false` in PostHog). |
| Legal links | Pass | Live HTTPS pages at `/privacy` and `/terms` (whisp labs LLC). |
| AI search crawler visibility | Pass | `robots.txt` explicitly allows `OAI-SearchBot`, `ChatGPT-User`, `Claude-SearchBot`, `ClaudeBot`, and `PerplexityBot` on public inventory and guide pages; `/llms.txt` lists all MCP tools and AEO pages. |

---

## 5. Deterministic Review Test Prompts (8 Prompts)

These prompts target high-volume common vehicles, major US metros, and a standard Honda VIN so they remain deterministic and reliable throughout OpenAI's 2 to 4 week review window.

1. **Common vehicle near a major California ZIP**
   - **Prompt:** `Find Honda Civic donor cars at junkyards within 100 miles of ZIP 95215.`
   - **Expected tool:** `search_salvage_vehicles` (`make: "Honda"`, `model: "Civic"`, `zip: "95215"`, `radius_miles: 100`)
   - **Expected output:** Returns live Honda Civic listings with yard name, city/state, distance in miles, row number, arrival date, interactive vehicle cards (`ui://junkyard-index/vehicle-results.html`), and UTM-tagged links to Junkyard Index, arrival alerts (`/pricing`), and `/bounties`.

2. **Spec-filtered salvage vehicle search (drivetrain + engine)**
   - **Prompt:** `Search salvage yards for 4WD Ford F-150 trucks with a V8 engine.`
   - **Expected tool:** `search_salvage_vehicles` (`make: "Ford"`, `model: "F-150"`, `drivetrain: "4WD"`, `engine: "V8+"`)
   - **Expected output:** Returns live 4WD V8 F-150 donor matches across tracked yards with row numbers and arrival dates.

3. **Zero-match graceful fallback**
   - **Prompt:** `Are there any Bugatti Chiron donor vehicles in salvage yards right now?`
   - **Expected tool:** `search_salvage_vehicles` (`make: "Bugatti"`, `model: "Chiron"`)
   - **Expected output:** Clean 0-match response offering an Arrival Alert link (`/pricing`), Part Bounty link (`/bounties`), and eBay Motors parts fallback URL without errors.

4. **Junkyards near me by ZIP code**
   - **Prompt:** `What u-pull-it junkyards are within 75 miles of ZIP 75201?`
   - **Expected tool:** `find_nearby_junkyards` (`zip: "75201"`, `radius_miles: 75`, `yard_type: "self_service"`)
   - **Expected output:** Returns nearby Dallas-Fort Worth self-service salvage yards with live vehicle counts, street addresses, chains, distances, and yard links (`ui://junkyard-index/yard-directory.html`).

5. **Junkyards by state**
   - **Prompt:** `List the largest salvage yards tracked in Ohio.`
   - **Expected tool:** `find_nearby_junkyards` (`state: "OH"`)
   - **Expected output:** Returns Ohio salvage yards sorted by live vehicle count with city, address, service type, and Junkyard Index yard URLs.

6. **Specific yard inventory lookup**
   - **Prompt:** `Show me the newest Toyota vehicles at Pick-n-Pull Stockton.`
   - **Expected tool:** `get_yard_inventory` (`yard: "Pick-n-Pull Stockton"`, `make: "Toyota"`)
   - **Expected output:** Returns Pick-n-Pull Stockton's live Toyota inventory snapshot, top makes in stock, row numbers, and full yard link.

7. **17-character VIN decode with live donor matching**
   - **Prompt:** `Decode VIN 1HGCM82633A004352 and tell me how many matching donor cars are in junkyards.`
   - **Expected tool:** `decode_salvage_vin` (`vin: "1HGCM82633A004352"`)
   - **Expected output:** Decodes the 2003 Honda Accord specs (year, make, model, trim, engine, transmission, drivetrain) and reports live matching donor vehicle counts with sample donors (`ui://junkyard-index/vin-decode.html`).

8. **Invalid input validation**
   - **Prompt:** `Decode VIN 12345.`
   - **Expected tool:** `decode_salvage_vin` (`vin: "12345"`)
   - **Expected output:** Returns a clean, actionable validation message asking for a 17-character VIN (excluding I, O, and Q), with zero stack traces or server errors.

---

## 6. Domain Verification (`/.well-known/openai-apps-challenge`)

OpenAI requires proving ownership of `junkyardindex.com` before submitting to the ChatGPT Apps directory.

The `Marketing` Cloudflare Worker already serves `GET https://junkyardindex.com/.well-known/openai-apps-challenge` directly from the optional Cloudflare secret `JUNKYARD_OPENAI_APPS_CHALLENGE`:

1. Copy the challenge token shown in the OpenAI Developer Portal (`platform.openai.com/plugins`).
2. Add `JUNKYARD_OPENAI_APPS_CHALLENGE` to the production deploy secrets for `personalCloudflare` (`acc_a42ed0be-1263-4fce-a2d2-4e32fd33e98e`) and deploy `main` (or set the secret on the production Marketing Worker).
3. Verify it returns HTTP `200` with `text/plain` and the exact token:
   ```sh
   curl -i https://junkyardindex.com/.well-known/openai-apps-challenge
   ```
4. Click **Verify Domain** in the OpenAI Developer Portal.

---

## 7. Step-by-Step Submission Checklist for Augie

1. **Confirm production `/mcp` health** (after `main` deploys):
   ```sh
   curl -sS -X POST https://junkyardindex.com/mcp \
     -H 'content-type: application/json' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools[].name'
   ```
   Expected output:
   - `search_salvage_vehicles`
   - `find_nearby_junkyards`
   - `get_yard_inventory`
   - `decode_salvage_vin`
2. **Complete OpenAI Organization / Publisher Verification** in the OpenAI Platform Dashboard under `whisp labs LLC`.
3. **Create a new App / Plugin draft** at `https://platform.openai.com/plugins`:
   - MCP Server URL: `https://junkyardindex.com/mcp`
   - Authentication: **No authentication (public read-only)**
   - Paste the name, subtitle, short/long descriptions, privacy/terms URLs, and 512x512 icon from Sections 1 and 2.
4. **Complete domain verification** using Section 6 (`/.well-known/openai-apps-challenge`).
5. **Test in ChatGPT Developer Mode** with all 8 prompts from Section 5, confirming the MCP Apps cards render and outbound buttons carry `utm_source=chatgpt&utm_medium=mcp_plugin`.
6. **Submit for OpenAI Directory Review** (expect 2 to 4 weeks; monitor `/mcp` status and PostHog project `319305` for reviewer traffic tagged `mcp_request` and `ai_crawler_hit`).
