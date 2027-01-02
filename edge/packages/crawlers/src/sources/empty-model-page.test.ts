import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { inventoryVinWithCheckDigit } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import type { UrgMakeModelRow, UrgMakeModelState } from "../platforms/urg-make-model.ts";
import { replayRecordedRun } from "../testing/replay.ts";
import { ALLIED_SOURCE } from "./allied.ts";
import { AVIATION_SOURCE } from "./aviation.ts";
import { CENTRAL_SOURCE } from "./central.ts";
import { PRATT_SOURCE } from "./pratt.ts";
import { SCOTTS_SOURCE } from "./scotts.ts";

// Enough cars that a badge-10 empty page still clears the 95% badge floor.
const CARS = 200;
const PREMIUM_EMPTY = `<div class="aps-no-results__message"><p class="mb-0">No Results.. Try Browsing Our Parts Or Search Again</p></div>`;
const CLASSIC_EMPTY = `<h3>No Results Found. Try Browsing Our Parts Or Search Again</h3>`;
const BANNER = `<p>Some vehicles may not show parts available if we haven't parted them out yet.</p>`;

/** 2003 Honda Accord VINs with a correct check digit. */
const VINS = Array.from({ length: CARS }, (_, index) => {
  const serial = String(100001 + index);

  for (const check of "0123456789X") {
    const vin = inventoryVinWithCheckDigit(`1HGCM826${check}3A${serial}`, "2003");

    if (vin !== null) return vin;
  }

  throw new Error(`No check digit for serial ${serial}.`);
});

const stock = (index: number) => `26A${String(index + 100)}`;

function premiumCards(origin: string, images: string): string {
  const cards = VINS.map((vin, i) => {
    const id = stock(i);

    return `<div class="aps-la-card-wrapper"><div id="${id}" class="aps-la-card-premium"><img class="aps-la-img-premium" src="https://da8h1v3w8q6n5.cloudfront.net/${images}/images/${id}/${id}_1.jpg" /><a class="aps-la-card-link-premium" href="${origin}/used-parts/HONDA/ACCORD/${id}/2003"><h3 class="aps-la-title-premium">HONDA ACCORD</h3><p class="aps-la-subtitle-premium--vin">VIN: ${vin}</p><div class="aps-la-right-val-premium">2003</div><div class="aps-la-stat--stock"><div class="aps-la-stat-value">${id}</div></div></a></div></div>`;
  }).join("");

  return `<h1>Used HONDA ACCORD</h1>${BANNER}<div class="aps-la-grid">${cards}</div>`;
}

function classicCards(origin: string, images: string): string {
  const cards = VINS.map((vin, i) => {
    const id = stock(i);

    return `<div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/${images}/images/${id}/${id}_1.jpg" /></div><div class="car-details"><b>Stock:</b> ${id}<br/><b>Year:</b> 2003<br/><b>Make/Model:</b> HONDA ACCORD<br/><b>VIN:</b> ${vin}<br/></div><a href="${origin}/parts/HONDA/ACCORD/${id}/2003">See Parts</a><button data-vehicle="2003 HONDA ACCORD - VIN ${vin}">Inquire</button></div>`;
  }).join("");

  return `<div class="card-deck">${cards}</div>`;
}

interface Site {
  readonly name: string;
  readonly source: typeof CENTRAL_SOURCE;
  readonly urgid: string;
  readonly origin: string;
  /** Everything the document and owner guards require. */
  readonly chrome: string;
  readonly head?: string;
}

const PREMIUM: readonly Site[] = [
  {
    name: "central",
    source: CENTRAL_SOURCE,
    urgid: "DD15",
    origin: "https://centralautoliq.com",
    chrome: `<a href="tel:973-827-3696">Call</a><div>Central Auto Liquidators 245 Davis Road Franklin NJ 07416 On-Site</div>`,
  },
  {
    name: "aviation",
    source: AVIATION_SOURCE,
    urgid: "AZ30",
    origin: "https://aviationauto.com",
    chrome: `<a href="tel:520-574-1700">Call</a><div>Aviation Auto Salvage 5231 East Drexel Tucson, AZ 85706</div>`,
    head: `var apsFrontend={"makesBrowseUrl":"https://aviationauto.com/used-parts/makes/#aps-search-by-makes"};`,
  },
  {
    name: "scotts",
    source: SCOTTS_SOURCE,
    urgid: "CC68,XX00",
    origin: "https://hondapartsused.com",
    chrome: `<a href="tel:970-498-0662">Call</a><div>Scott's Used Parts 938 West Willox Lane Fort Collins CO 80524 full-service supplier of salvaged and used auto parts</div>`,
    head: `var apsFrontend = {"makesBrowseUrl":"https://hondapartsused.com/used-parts/makes/#aps-search-by-makes"};`,
  },
];

const CLASSIC: readonly Site[] = [
  {
    name: "pratt",
    source: PRATT_SOURCE,
    urgid: "AR18",
    origin: "https://prattsautosalvage.com",
    chrome: `<div>Pratt's Auto Salvage 170 Industrial Dr Hoxie AR 72433</div>`,
  },
  {
    name: "allied",
    source: ALLIED_SOURCE,
    urgid: "KK25",
    origin: "https://alliedautowrecking.com",
    chrome: `<div>Allied Auto Wrecking 32 Dustin Tavern Rd Weare NH 03281</div>`,
  },
];

function doc(site: Site, body: string, title = "Yard", urgid = site.urgid): string {
  return `<!doctype html><html><head><title>${title}</title><script>var urgid='${urgid}';${site.head ?? ""}</script></head><body>${site.chrome}${body}</body></html>`;
}

/** A native empty page that identifies itself as `model`'s page. */
function emptyPage(site: Site, model: string) {
  if (CLASSIC.includes(site)) {
    const heading = `Used HONDA ${model} - ${site.name === "pratt" ? "Pratt's Auto Salvage" : "Allied Auto Wrecking"}`;
    const h1 = site.name === "allied" ? `<h1>${heading}</h1>` : "";

    return doc(site, `${h1}<div id="iiscont">${CLASSIC_EMPTY}</div>`, heading);
  }

  return doc(
    site,
    `<a class="breadcrumb-item" href="${site.origin}/used-parts/HONDA/${model}/">${model}</a><div class="aps-parts-main" data-type="vehicles">${PREMIUM_EMPTY}</div>`,
  );
}

/** One make, one stocked model, and one badged model whose page is `soldOutPage`. */
function sitePages(site: Site, soldOutBadge: number, soldOutPage: string) {
  const { origin } = site;

  if (CLASSIC.includes(site)) {
    const title =
      site.name === "pratt"
        ? "Latest Arrivals | Pratt's Auto Salvage"
        : "Latest Vehicle Arrivals | Allied Auto Wrecking";

    const images = site.name === "pratt" ? "ar18" : "kk25";
    const cards = classicCards(origin, images);
    const heading = (model: string) => `<h1>Used HONDA ${model}</h1>`;

    return {
      [`${origin}/`]: doc(site, ""),
      [`${origin}/parts/${site.name === "pratt" ? "makes/" : ""}`]: doc(
        site,
        `<div id="iiscont"><div class="iisMakesMenu"><a href="${origin}/parts/HONDA">HONDA <span class="badge">${CARS + soldOutBadge}</span></a></div></div>`,
      ),
      [`${origin}/parts/HONDA`]: doc(
        site,
        `<div id="iiscont"><div id="menumodellist"><a href="${origin}/parts/HONDA/ACCORD/">ACCORD <span class="badge">${CARS}</span></a><a href="${origin}/parts/HONDA/CIVIC/">CIVIC <span class="badge">${soldOutBadge}</span></a></div></div>`,
      ),
      [`${origin}/latest-arrivals/`]: doc(site, cards, title),
      [`${origin}/parts/HONDA/ACCORD/`]: doc(
        site,
        `${heading("ACCORD")}<div id="iiscont">${cards}</div>`,
      ),
      [`${origin}/parts/HONDA/CIVIC/`]: soldOutPage,
    };
  }

  const images = { central: "dd15", aviation: "az30", scotts: "cc68" }[site.name] ?? "";

  const link = (path: string, label: string, count: number, kind: "make" | "model") =>
    `<a class="aps-${kind}-link" href="${origin}${path}"><span class="aps-make-link__label">${label}</span><span class="aps-make-link__count">${count}</span></a>`;

  const main = (type: string, body: string) =>
    `<div class="aps-parts-main" data-type="${type}">${body}</div>`;

  const makesPath = site.name === "central" ? "/used-parts/" : "/used-parts/makes/";

  return {
    ...(site.name === "aviation"
      ? {
          [`${origin}/contact/`]: doc(
            site,
            `<iframe src="https://maps.google.com/?q=Aviation%20Auto%20Salvage%20Recycle%205231%20E%20Drexel%20Rd%2C%20Tucson%2C%20AZ%2085706"></iframe>`,
          ),
          [`${origin}/`]: doc(
            site,
            `<h2>Latest Arrivals</h2><div class="aps-latest-arrivals"><p class="aps-la-no-results">No vehicles found.</p></div>`,
          ),
        }
      : {
          [`${origin}/`]: doc(
            site,
            site.name === "central" ? `<a href="${origin}/used-parts/">Browse</a>` : "",
          ),
        }),
    [`${origin}${makesPath}`]: doc(
      site,
      main("makes", link("/used-parts/HONDA", "HONDA", CARS + soldOutBadge, "make")),
    ),
    [`${origin}/used-parts/HONDA`]: doc(
      site,
      main(
        "models",
        link("/used-parts/HONDA/ACCORD", "ACCORD", CARS, "model") +
          link("/used-parts/HONDA/CIVIC", "CIVIC", soldOutBadge, "model"),
      ),
    ),
    [`${origin}/used-parts/HONDA/ACCORD`]: doc(
      site,
      `<a href="${origin}/used-parts/HONDA/ACCORD/">ACCORD</a>${main("vehicles", premiumCards(origin, images))}`,
    ),
    [`${origin}/used-parts/HONDA/CIVIC`]: soldOutPage,
  };
}

function crawl(site: Site, pages: Record<string, string>, minimumCount = CARS) {
  const { yards } = site.source;

  if (yards.kind !== "static") throw new Error("Expected a static yard.");

  return Effect.runPromise(
    replayRecordedRun<UrgMakeModelRow, UrgMakeModelState>({
      definition: {
        ...site.source,
        yards: {
          kind: "static",
          yards: yards.yards.map((yard) => ({ ...yard, initialMinimumCount: minimumCount })),
        },
      },
      recording: {
        source: site.source.source,
        day: "2026-12-29",
        runId: `${site.name}-empty-model`,
        pages: Object.entries(pages).map(([url, bodyText]) => ({
          envelope: {
            version: 1,
            source: site.source.source,
            day: "2026-12-29",
            runId: `${site.name}-empty-model`,
            request: { method: "GET", url },
            response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
          },
          bodyText,
        })),
      },
      priorState: { priorCountsByYard: new Map() },
    }),
  );
}

function heldReason(outcome: ChunkRunOutcome): string | null {
  if (!ChunkRunOutcome.$is("Failed")(outcome)) return null;

  const yard = outcome.outcomes[0];

  return yard !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yard) ? yard.reason : null;
}

describe.each([...PREMIUM, ...CLASSIC])("$name sold-out model page", (site) => {
  test("publishes the other models when a one-car model page is completely empty", async () => {
    const res = await crawl(site, sitePages(site, 1, emptyPage(site, "CIVIC")));

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(CARS);
  });

  test.each([2, 10])("holds the yard when a badge-%d model page is empty", async (badge) => {
    const res = await crawl(site, sitePages(site, badge, emptyPage(site, "CIVIC")));

    expect(heldReason(res.finalOutcome)).toBe("claimed-total-mismatch");
  });

  test("holds the yard on a mismatched, truncated, unowned or error model page", async () => {
    const valid = emptyPage(site, "CIVIC");

    const badPages = [
      emptyPage(site, "ACCORD"),
      valid.replace("</body></html>", ""),
      valid.replace(`var urgid='${site.urgid}'`, "var urgid='ZZ99'"),
      doc(site, `<div id="iiscont"><p>Database error. Please try again.</p></div>`),
    ];

    for (const page of badPages) {
      const res = await crawl(site, sitePages(site, 1, page));

      expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    }
  });

  test("holds the yard when a sold-out model leaves it under the minimum count", async () => {
    const res = await crawl(site, sitePages(site, 1, emptyPage(site, "CIVIC")), CARS + 1);

    expect(heldReason(res.finalOutcome)).toBe("below-minimum-floor");
  });
});
