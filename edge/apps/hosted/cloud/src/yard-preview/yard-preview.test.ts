import { expect, test } from "bun:test";
import { YardPreviewPayload } from "@junkyard-index/hosted-cloud-web/yard-preview";
import { Schema } from "effect";
import { readDocumentApi } from "../dashboard/document.ts";
import { isBuyerRead } from "../infrastructure/marketing-ingress.ts";
import { YardPreviewAudits } from "./audits.ts";
import { parseYardPreviewSlug } from "./response.ts";

test("parseYardPreviewSlug accepts canonical slugs and rejects malformed paths", () => {
  expect(parseYardPreviewSlug("/yard-preview/leblancs-auto-bennington", "/yard-preview/")).toBe(
    "leblancs-auto-bennington",
  );
  expect(parseYardPreviewSlug("/yard-preview/M-And-K-Used-Auto-Parts", "/yard-preview/")).toBe(
    "m-and-k-used-auto-parts",
  );
  expect(parseYardPreviewSlug("/yard-preview/", "/yard-preview/")).toBeNull();
  expect(parseYardPreviewSlug("/yard-preview/a/b", "/yard-preview/")).toBeNull();
  expect(parseYardPreviewSlug("/yard-preview/%ZZ", "/yard-preview/")).toBeNull();
  expect(parseYardPreviewSlug("/yard-preview/bad_slug!", "/yard-preview/")).toBeNull();
});

test("audited yard registry covers our top target yards with verified audit snapshots", () => {
  const slugs = YardPreviewAudits.slugs();
  expect(slugs.length).toBeGreaterThanOrEqual(5);

  for (const slug of [
    "leblancs-auto-bennington",
    "m-and-k-used-auto-parts-orange-city",
    "biloxi-auto-recycling",
    "conrads-auto-salvage-mondovi",
    "als-auto-salvage-st-louis",
  ]) {
    const audit = YardPreviewAudits.bySlug(slug);
    expect(audit).not.toBeNull();
    expect(audit?.auditedAt).toBe("2026-12-21");
    expect(audit?.httpsWorks).toBe(false);
  }

  expect(YardPreviewAudits.bySlug("nonexistent-yard-slug")).toBeNull();
});

test("YardPreviewPayload schema validates both not-found and ready payloads", () => {
  const notFound = Schema.decodeUnknownSync(YardPreviewPayload)({ kind: "not-found" });
  expect(notFound.kind).toBe("not-found");

  const audit = YardPreviewAudits.bySlug("biloxi-auto-recycling");

  const ready = Schema.decodeUnknownSync(YardPreviewPayload)({
    kind: "ready",
    yard: {
      slug: "biloxi-auto-recycling",
      source: "hollanderstores",
      code: "biloxiauto",
      name: "Biloxi Auto Recycling",
      city: "Biloxi",
      state: "MS",
      address: "13464 Scruggs Lane",
      postalCode: "39532",
      phone: "(228) 392-4980",
      service: "Full-service",
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Biloxi+Auto+Recycling",
      appleMapsUrl: "https://maps.apple.com/?q=Biloxi+Auto+Recycling",
      currentWebsiteUrl: "http://www.biloxiautorecycling.com/",
      feedWebsiteUrl: "https://biloxiauto.hollanderstores.com/",
      activeCount: 1439,
      photoCount: 1409,
      publishedAt: 1797765057591,
      jyiPath: "/junkyards/mississippi/biloxi-auto-recycling",
    },
    audit,
    topMakes: [{ make: "Ford", count: 210 }],
    vehicles: [
      {
        vin: "1FTEW1EG8JFA12345",
        year: 2018,
        make: "Ford",
        model: "F-150",
        trim: "XLT",
        engine: "3.5L V6",
        transmission: "Automatic",
        color: "Silver",
        stockNumber: "A1234",
        imageUrl: "https://d1vnbry5hm94g5.cloudfront.net/ZY/WD/DF/FG/I-T.jpg",
        section: null,
        row: null,
        space: null,
        addedAt: 1797500761,
        detailsUrl: "https://biloxiauto.hollanderstores.com/",
      },
    ],
    matchedCount: 1439,
    serverQueryMs: 18,
  });

  expect(ready.kind).toBe("ready");

  if (ready.kind === "ready") {
    expect(ready.yard.name).toBe("Biloxi Auto Recycling");
    expect(ready.audit?.httpsWorks).toBe(false);
  }
});

test("yard preview routes are allowed in buyer ingress and SSR preload API", async () => {
  expect(isBuyerRead("/yard-preview/biloxi-auto-recycling", new Set())).toBe(true);
  expect(isBuyerRead("/api/yard-preview/biloxi-auto-recycling", new Set())).toBe(true);

  const read = readDocumentApi(
    "https://preview.example",
    () => Promise.resolve(new Response("browse")),
    undefined,
    undefined,
    undefined,
    () => Promise.resolve(new Response('{"kind":"not-found"}')),
  );

  const res = await read("/api/dashboard/yard-preview", { method: "GET" });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe('{"kind":"not-found"}');

  const rejected = await read("/api/dashboard/yard-preview?q=ford", { method: "GET" });
  expect(rejected.status).toBe(404);
});
