import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { SearchCard } from "@junkyard-index/inventory/search-card";
import { BuyerEvent } from "@junkyard-index/marketing/buyer-events";
import { Schema } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import {
  nextPhotoStageOnError,
  photoPreviewUrl,
  recordListingClick,
  resolveCompletedPhotoState,
  VehicleCard,
} from "./vehicle-card.tsx";

const FIXED_NOW = new Date("2026-12-24T12:00:00Z");

beforeEach(() => {
  setSystemTime(FIXED_NOW);
});

afterEach(() => {
  setSystemTime();
});

function makeCard(overrides: Partial<SearchCard> = {}): SearchCard {
  return {
    objectID: "card-1",
    source: "pyp",
    vin: "1GKS2EEF8BR388272",
    year: 2011,
    make: "GMC",
    model: "Yukon",
    sourceModel: "YUKON",
    color: "GRAY",
    trim: "Denali",
    transmission: "Automatic",
    engine: "6.2L V8",
    imageUrl: null,
    stockNumber: "1287-72546",
    detailsUrl: "https://www.lkqpickyourpart.com/inventory/victorville-1287/2011-gmc-yukon/",
    locationCode: "1287",
    locationName: "Pick Your Part - Victorville",
    locationCity: "Victorville",
    stateAbbr: "CA",
    section: "Domestic",
    row: "A 21",
    space: "5",
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-16" },
    _geoloc: { lat: 34.5362, lng: -117.2912 },
    ...overrides,
  };
}

test("direct-inventory cards render calm typography, deduplicated yard, bold lot position, specs, IDs, and horizontal actions", () => {
  const html = renderToStaticMarkup(
    <VehicleCard card={makeCard()} priority={false} origin={{ lat: 34.5362, lng: -117.2912 }} />,
  );

  // No stock pill on photo
  expect(html).not.toContain("guest-photo-stock");

  // Clickable title with lighter trim opening the same destination as the primary button
  expect(html).toContain('class="guest-card-title-link"');
  expect(html).toContain(
    'href="https://www.lkqpickyourpart.com/inventory/victorville-1287/2011-gmc-yukon/" target="_blank" rel="noopener noreferrer" class="guest-card-title-link"',
  );
  expect(html).toContain('2011 GMC Yukon <span class="guest-card-trim">Denali</span></a></h3>');

  // Yard and city deduplicated with distance
  expect(html).toContain("Pick Your Part Victorville, CA");
  expect(html).not.toContain("Victorville, Victorville");
  expect(html).toContain("0 mi");

  // Bold lot position without pill
  expect(html).toContain('<p class="guest-card-location">Section Domestic, Row A 21, Space 5</p>');
  expect(html).not.toContain("guest-badge");

  // Muted spec line with fixed color and no redundant listed as note
  expect(html).toContain("Gray, 6.2L V8, Automatic, Self-service");
  expect(html).not.toContain("listed as ");

  // Single short date line (omits current year 2026)
  expect(html).toContain('<p class="guest-card-date">Available Dec 16</p>');

  // VIN copy button and SR-labelled stock number
  expect(html).toContain('class="guest-vin"');
  expect(html).toContain(
    '<button type="button" class="guest-vin-copy" aria-label="Copy VIN 1GKS2EEF8BR388272" title="Click to copy VIN">1GKS2EEF8BR388272</button>',
  );
  expect(html).toContain('<span class="guest-sr">Stock number </span>1287-72546');

  // Outlined yard listing button + quiet Request a pull link
  expect(html).toContain("View yard listing");
  expect(html).toContain("Request a pull");
  expect(html).not.toContain("<details");
  expect(html).not.toContain("How to find this vehicle");
});

test("manual-search cards preserve resolver label, How to find this vehicle popover, and click-to-copy VIN", () => {
  const html = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        objectID: "card-bigd",
        source: "bigd",
        vin: "1FADP3F29FL123456",
        detailsUrl: "https://bigdsalvage.com/inventory/",
        locationCode: "dallas",
        locationName: "Big D Pick & Pull",
        locationCity: "Dallas",
        stateAbbr: "TX",
        section: null,
        row: null,
        space: null,
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(html).toContain(
    '<button type="button" class="guest-vin-copy" aria-label="Copy VIN 1FADP3F29FL123456" title="Click to copy VIN">1FADP3F29FL123456</button>',
  );
  expect(html).toContain("Big D Pick &amp; Pull, Dallas, TX");
  expect(html).not.toContain("guest-card-location");
  expect(html).toContain(">Search yard site</a>");
  expect(html).toContain(
    "Search the inventory table by VIN, then match the year, make, model and yard row.",
  );
  expect(html).toContain('class="guest-destination-info-btn"');
  expect(html).toContain('aria-label="How to find this vehicle"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("Request a pull");
  expect(html).not.toContain("<details");
});

test("preserves View matching inventory and Provider link unavailable resolver labels", () => {
  const matchingHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        source: "ipullupull",
        detailsUrl: "https://ipullupull.com/inventory/search?make=GMC",
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(matchingHtml).toContain("View matching inventory");
  expect(matchingHtml).not.toContain("View yard listing");

  const unavailableHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        objectID: "card-unavailable",
        source: "vinplus",
        detailsUrl: "https://vinplus.texnrewards.com/parts/u-pull-auto-parts-pocatello",
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(unavailableHtml).toContain('aria-label="Copy VIN 1GKS2EEF8BR388272"');
  expect(unavailableHtml).toContain("Provider link unavailable");
  expect(unavailableHtml).toContain('aria-label="How to find this vehicle"');
  expect(unavailableHtml).toContain("Request a pull");
  expect(unavailableHtml).not.toContain("<details");
});

test("shows Yard model only when it adds info beyond title and omits full-service disclaimer", () => {
  const distinctHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        source: "urgiis",
        locationCode: "norbs",
        locationName: "Norb's Auto Salvage",
        locationCity: "Denmark",
        stateAbbr: "WI",
        make: "Chevrolet",
        model: "S10",
        trim: null,
        sourceModel: "S10/S15/SONOMA",
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(distinctHtml).toContain("listed as S10/S15/SONOMA");
  expect(distinctHtml).toContain("Full-service");
  expect(distinctHtml).not.toContain("Parts may already be pulled. Call the yard.");
});

test("cards without a VIN omit the copy button and label stock cleanly", () => {
  const html = renderToStaticMarkup(
    <VehicleCard card={makeCard({ vin: "   " })} priority={false} origin={null} />,
  );

  expect(html).not.toContain("guest-vin-copy");
  expect(html).not.toContain("guest-vin");
  expect(html).toContain('Stock <span class="guest-sr">number </span>1287-72546');

  const noIdsHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({ vin: "   ", stockNumber: null })}
      priority={false}
      origin={null}
    />,
  );

  expect(noIdsHtml).not.toContain("guest-card-ids");
});

test("U-Pull And Save photos bypass wsrv on SSR instead of proxying through a 403-blocked relay", () => {
  const imageUrl =
    "https://static.u-pullandsave.com/medium/e4af84da-bc26-4805-a2c6-11149a321d16.jpg";

  const html = renderToStaticMarkup(
    <VehicleCard card={makeCard({ imageUrl })} priority origin={null} />,
  );

  expect(html).toContain(`src="${imageUrl}"`);
  expect(html).not.toContain("https://wsrv.nl/");
});

test("reconciles already-completed photos after SSR hydration, including pre-hydration load failures", () => {
  expect(resolveCompletedPhotoState(null, "proxy", true)).toBeNull();
  expect(
    resolveCompletedPhotoState({ complete: false, naturalWidth: 0 }, "proxy", true),
  ).toBeNull();
  expect(resolveCompletedPhotoState({ complete: true, naturalWidth: 640 }, "proxy", true)).toEqual({
    loaded: true,
    stage: "proxy",
  });
  expect(resolveCompletedPhotoState({ complete: true, naturalWidth: 0 }, "proxy", true)).toEqual({
    loaded: false,
    stage: "direct",
  });
  expect(resolveCompletedPhotoState({ complete: true, naturalWidth: 0 }, "direct", true)).toEqual({
    loaded: false,
    stage: "missing",
  });
  expect(resolveCompletedPhotoState({ complete: true, naturalWidth: 0 }, "proxy", false)).toEqual({
    loaded: false,
    stage: "missing",
  });
  expect(nextPhotoStageOnError("proxy", true)).toBe("direct");
  expect(nextPhotoStageOnError("direct", true)).toBe("missing");
  expect(nextPhotoStageOnError("direct", false)).toBe("missing");
});

test("vehicle photos render an accessible lightbox trigger button and build high-res preview URLs", () => {
  const imageUrl = "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_26965068.jpg";

  const html = renderToStaticMarkup(
    <VehicleCard card={makeCard({ imageUrl })} priority={false} origin={null} />,
  );

  expect(html).toContain(
    '<button type="button" class="guest-photo-trigger" aria-label="Inspect photo of 2011 GMC Yukon Denali">',
  );
  expect(html).toContain("w=640&amp;h=320&amp;fit=cover&amp;we=&amp;q=75&amp;output=webp");
  expect(html).toContain("w=400&amp;h=200&amp;fit=cover&amp;we=&amp;q=75&amp;output=webp 400w,");
  expect(html).not.toContain("guest-photo-stock");

  const noPhotoHtml = renderToStaticMarkup(
    <VehicleCard card={makeCard({ imageUrl: null })} priority={false} origin={null} />,
  );

  expect(noPhotoHtml).not.toContain("guest-photo-trigger");

  expect(photoPreviewUrl(imageUrl, 1400, 85)).toBe(
    "https://wsrv.nl/?url=https%3A%2F%2Fcdn.pypapps.com%2Fcarbuy%2FCAR-FRONT-LEFT_26965068.jpg&w=1400&we=&q=85&output=webp",
  );
  expect(
    photoPreviewUrl(
      "https://static.u-pullandsave.com/medium/e4af84da-bc26-4805-a2c6-11149a321d16.jpg",
      1400,
      85,
    ),
  ).toBeNull();
  expect(
    photoPreviewUrl(
      "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_27096093_front_left_corner.jpg?w=500&h=500",
      1400,
      85,
    ),
  ).toBeNull();
  expect(
    photoPreviewUrl(
      "https://cdn.row52.com/images/e6349138-ba05-49c5-a699-2f2dd899375f.JPG",
      1400,
      85,
    ),
  ).toBeNull();
});

test("renders one date line: Available, plain amber Last checked, or Missing since", () => {
  const freshHtml = renderToStaticMarkup(
    <VehicleCard card={makeCard()} priority={false} origin={null} />,
  );

  expect(freshHtml).toContain('<p class="guest-card-date">Available Dec 16</p>');
  expect(freshHtml).not.toContain("Last checked");
  expect(freshHtml).not.toContain("guest-card-stale");

  const staleHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        source: "urgiis",
        locationCode: "norbs",
        locationName: "Norb's Auto Salvage",
        yardConfirmedAt: Date.UTC(2026, 11, 13, 12, 13, 17),
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(staleHtml).toContain("guest-card-stale");
  expect(staleHtml).toContain(">Last checked Dec 13</p>");
  expect(staleHtml).not.toContain("Available Dec 16");
  expect(staleHtml).not.toContain("Call before you go");

  const missingHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        isMissing: true,
        missingSinceAt: Math.floor(Date.UTC(2026, 11, 20) / 1000),
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(missingHtml).toContain("guest-card-missing");
  expect(missingHtml).toContain(">Missing since Dec 20</p>");
  expect(missingHtml).not.toContain("Available Dec 16");

  setSystemTime(new Date("2027-01-01T00:00:00Z"));

  const priorYearHtml = renderToStaticMarkup(
    <VehicleCard card={makeCard()} priority={false} origin={null} />,
  );

  expect(priorYearHtml).toContain('<p class="guest-card-date">Available Dec 16, 2026</p>');
});

test("card title opens the same destination as the button when available and stays plain text when unavailable", () => {
  const manualHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        source: "bigd",
        detailsUrl: "https://bigdsalvage.com/inventory/",
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(manualHtml).toContain(
    'href="https://bigdsalvage.com/inventory/" target="_blank" rel="noopener noreferrer" class="guest-card-title-link"',
  );

  const unavailableHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        source: "pyp",
        detailsUrl: null,
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(unavailableHtml).not.toContain("guest-card-title-link");
  expect(unavailableHtml).toContain(
    '<h3 class="guest-card-title">2011 GMC Yukon <span class="guest-card-trim">Denali</span></h3>',
  );
});

test("recordListingClick dispatches vehicle_listing_clicked with the clicked element and destination kind", () => {
  const dispatched: unknown[] = [];

  const originalWindow = globalThis.window;

  const stubWindow = {
    dispatchEvent(event: Event) {
      if (event instanceof CustomEvent) dispatched.push(event.detail);

      return true;
    },
  };

  Object.defineProperty(globalThis, "window", {
    value: stubWindow,
    configurable: true,
    writable: true,
  });

  try {
    recordListingClick("title", "inventory");
    recordListingClick("button", "manual-search");
  } finally {
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  }

  expect(dispatched).toEqual([
    {
      event: "vehicle_listing_clicked",
      properties: { element: "title", destination_kind: "inventory" },
    },
    {
      event: "vehicle_listing_clicked",
      properties: { element: "button", destination_kind: "manual-search" },
    },
  ]);

  const decode = Schema.decodeUnknownSync(BuyerEvent, { onExcessProperty: "error" });

  for (const payload of dispatched) {
    const decoded = decode(payload);
    expect(decoded.event).toBe("vehicle_listing_clicked");
  }
});

test("a car without a photo shows its drawing, or the plain label when the page has none", () => {
  const drawn = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({ bodyType: "suv", drawing: "suv" })}
      priority={false}
      origin={null}
    />,
  );

  expect(drawn).toContain(
    'aria-label="No photo from the yard. Drawing of a gray SUV, not the actual vehicle."',
  );
  expect(drawn).toContain('href="#si-suv"');

  // With Save-Data the search leaves drawings out.
  const plain = renderToStaticMarkup(
    <VehicleCard card={makeCard()} priority={false} origin={null} />,
  );

  expect(plain).toContain("<span>No photo</span>");
  expect(plain).not.toContain("si-tile");
});

test("URG model-page fallback cards link to the model page, show stock, and render the stock-lookup info tip", () => {
  const fallbackHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        objectID: "card-tilghmans",
        source: "urgiis",
        locationCode: "tilghmans",
        locationName: "Tilghman's Auto Parts II",
        locationCity: "Williamstown",
        stateAbbr: "NJ",
        year: 2017,
        make: "Acura",
        model: "ILX",
        trim: null,
        stockNumber: "UI0212",
        detailsUrl: "https://tilghmansautoparts.com/used-parts/ACURA/ILX/UI0212/2017",
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(fallbackHtml).toContain(
    'href="https://tilghmansautoparts.com/used-parts/ACURA/ILX/#UI0212"',
  );
  expect(fallbackHtml).not.toContain("/UI0212/2017");
  expect(fallbackHtml).toContain('<span class="guest-sr">Stock number </span>UI0212');
  expect(fallbackHtml).toContain(">View model list</a>");
  expect(fallbackHtml).toContain('class="guest-destination-info-btn"');
  expect(fallbackHtml).toContain('aria-label="How to find this vehicle"');
  expect(fallbackHtml).toContain(
    "Opens this yard&#x27;s model list. Look for stock #UI0212 on the page.",
  );

  const directHtml = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        objectID: "card-eagle",
        source: "urgiis",
        locationCode: "eagle-martinsburg",
        locationName: "Eagle Auto Parts",
        locationCity: "Martinsburg",
        stateAbbr: "WV",
        year: 2018,
        make: "Ford",
        model: "F-150",
        trim: null,
        stockNumber: "GI7681",
        detailsUrl: "https://eagleautopart.com/parts/FORD/FORD_F150_PICKUP/GI7681/2018",
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(directHtml).toContain(
    'href="https://eagleautopart.com/parts/FORD/FORD_F150_PICKUP/GI7681/2018"',
  );
  expect(directHtml).toContain(">View yard listing</a>");
  expect(directHtml).not.toContain("guest-destination-info-btn");
});

test("VIN-less card keys StandIn on objectID, shows stock number, and never leaks ~nv1:", () => {
  const first = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        objectID: "~nv1:upullitne:omaha:000000026776:g1",
        vin: "",
        stockNumber: "000000026776",
        bodyType: null,
        drawing: "covered",
      })}
      priority={false}
      origin={null}
    />,
  );

  const second = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        objectID: "~nv1:upullitne:omaha:000000026777:g1",
        vin: "",
        stockNumber: "000000026777",
        bodyType: null,
        drawing: "covered",
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(first).toContain("000000026776");
  expect(first).toContain('href="#si-covered"');
  expect(first).not.toContain("~nv1:");
  expect(first).not.toContain("guest-vin");
  expect(first).not.toContain("vin=");
  expect(first).not.toBe(second);
});
