import { expect, test } from "bun:test";
import type { SearchCard } from "@junkyard-index/inventory/search-card";
import { renderToStaticMarkup } from "react-dom/server";
import {
  nextPhotoStageOnError,
  photoPreviewUrl,
  resolveCompletedPhotoState,
  VehicleCard,
} from "./vehicle-card.tsx";

function makeCard(overrides: Partial<SearchCard> = {}): SearchCard {
  return {
    objectID: "card-1",
    source: "pyp",
    vin: "1GKS2EEF8BR388272",
    year: 2011,
    make: "GMC",
    model: "Yukon",
    sourceModel: "YUKON",
    color: "White",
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
    section: null,
    row: "718",
    space: null,
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-16" },
    _geoloc: { lat: 34.5362, lng: -117.2912 },
    ...overrides,
  };
}

test("direct-inventory cards render the VIN text itself as a copy button and keep clean 2-row actions", () => {
  const html = renderToStaticMarkup(
    <VehicleCard card={makeCard()} priority={false} origin={null} />,
  );

  expect(html).toContain('class="guest-vin"');
  expect(html).toContain(
    '<button type="button" class="guest-vin-copy" aria-label="Copy VIN 1GKS2EEF8BR388272" title="Click to copy VIN">1GKS2EEF8BR388272</button>',
  );
  expect(html).toContain("View inventory");
  expect(html).toContain("Request pull bounty");
  expect(html).not.toContain("<details");
  expect(html).not.toContain("How to find this vehicle");
});

test("manual-search cards replace the details block and full-width Copy VIN button with click-to-copy VIN and an info popover trigger", () => {
  const html = renderToStaticMarkup(
    <VehicleCard
      card={makeCard({
        objectID: "card-bigd",
        source: "bigd",
        vin: "1FADP3F29FL123456",
        detailsUrl: "https://bigdsalvage.com/inventory/",
        locationCode: "dallas",
        locationName: "Big D Pick &amp; Pull",
        locationCity: "Dallas",
        stateAbbr: "TX",
      })}
      priority={false}
      origin={null}
    />,
  );

  expect(html).toContain(
    '<button type="button" class="guest-vin-copy" aria-label="Copy VIN 1FADP3F29FL123456" title="Click to copy VIN">1FADP3F29FL123456</button>',
  );
  expect(html).toContain("Search provider inventory");
  expect(html).toContain('class="guest-destination-info-btn"');
  expect(html).toContain('aria-label="How to find this vehicle"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("Request pull bounty");
  expect(html).not.toContain("<details");
  expect(html).not.toContain("Search the inventory table by VIN");
});

test("unavailable destination cards keep uniform 2-row actions with click-to-copy VIN and the info popover trigger", () => {
  const html = renderToStaticMarkup(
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

  expect(html).toContain('aria-label="Copy VIN 1GKS2EEF8BR388272"');
  expect(html).toContain("Provider link unavailable");
  expect(html).toContain('aria-label="How to find this vehicle"');
  expect(html).toContain("Request pull bounty");
  expect(html).not.toContain("<details");
});

test("cards without a VIN render plain N/A without a copy button", () => {
  const html = renderToStaticMarkup(
    <VehicleCard card={makeCard({ vin: "   " })} priority={false} origin={null} />,
  );

  expect(html).toContain('<dd class="guest-vin">N/A</dd>');
  expect(html).not.toContain("guest-vin-copy");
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
    '<button type="button" class="guest-photo-trigger" aria-label="Inspect photo of 2011 GMC Yukon">',
  );
  expect(html).toContain("w=640&amp;h=320&amp;fit=cover&amp;we=&amp;q=75&amp;output=webp");
  expect(html).toContain("w=400&amp;h=200&amp;fit=cover&amp;we=&amp;q=75&amp;output=webp 400w,");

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
});

test("renders plain amber Last checked <Mon D> text when yardConfirmedAt is present and omits it on fresh cards", () => {
  const freshHtml = renderToStaticMarkup(
    <VehicleCard card={makeCard()} priority={false} origin={null} />,
  );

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
  expect(staleHtml).toContain("Last checked Dec 13");
  expect(staleHtml).not.toContain("guest-badge-stale");
  expect(staleHtml).not.toContain("Call before you go");
});
