import { VANDERHAAGS_YARDS } from "./vanderhaags-yards";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "bun:test";
import { Effect, Either, Fiber, TestClock, TestContext } from "effect";
import { z } from "zod";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import {
  parseVanderHaagsPage,
  parseVanderHaagsDetail,
  VANDERHAAGS_CATALOG_PATH,
} from "./vanderhaags-catalog";
import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import { transformVanderHaagsDonor } from "./vanderhaags-transform";
import {
  VANDERHAAGS_MAX_CATALOG_RESYNCS,
  VanderHaagsCursorSchema,
  type VanderHaagsCursor,
} from "./vanderhaags-cursor";
import {
  streamVanderHaagsInventoryFromSource,
  type VanderHaagsStreamResult,
} from "./vanderhaags-connector";
import type { CanonicalVehicle } from "./types";

const fixture = (name: string) =>
  readFileSync(
    new URL("./fixtures/vanderhaags/" + name, import.meta.url),
    "utf8",
  );
const html = fixture("catalog.html");
const detail = fixture("26038856.html");
const donor = parseVanderHaagsPage(html, 1).donors[0];
if (!donor) throw new Error("Missing native Vander Haags fixture donor");
const nativeDonor = donor;

test("all five captured native catalog pages reconcile to 2,112 national and 287 Sioux Falls donors", () => {
  const pages = z
    .array(z.object({ page: z.number().int(), html: z.string() }))
    .parse(
      JSON.parse(
        gunzipSync(
          readFileSync(
            new URL(
              "./fixtures/vanderhaags/catalog-pages.json.gz",
              import.meta.url,
            ),
          ),
        ).toString("utf8"),
      ),
    );
  expect(pages.map((p) => p.page)).toEqual([1, 2, 3, 4, 5]);
  const catalogs = pages.map((p) => parseVanderHaagsPage(p.html, p.page));
  expect(catalogs.every((p) => p.total === 2112)).toBe(true);
  expect(catalogs.map((p) => p.donors.length)).toEqual([
    500, 500, 500, 500, 112,
  ]);
  const donors = catalogs.flatMap((p) => p.donors);
  expect(new Set(donors.map((d) => d.id)).size).toBe(2112);
  const selected = donors.filter((d) => d.yard === "Sioux Falls, SD");
  expect(selected).toHaveLength(287);
  expect(new Set(selected.map((d) => d.stock)).size).toBe(287);
});

test("native card, specifications, stock, yard and VIN produce a donor destination", () => {
  const fields = parseVanderHaagsDetail(detail, nativeDonor).fields;
  const result = transformVanderHaagsDonor(nativeDonor, fields, "available");
  expect(result).toMatchObject({
    status: "available",
    vehicle: {
      vin: "2NKHHM7X6HM164968",
      year: 2017,
      make: "Kenworth",
      model: "T370",
      locationCode: "sioux-falls",
      stateAbbr: "SD",
      stockNumber: "17KN110",
      detailsUrl: "https://www.vanderhaags.com/detailview.php?part=26038856",
      availableDate: null,
    },
  });
});

test("native omitted Price row closing tag remains valid HTML", () => {
  const omitted = detail.replace(/(<td>\$0\.00[^]*?<\/td>)\s*<\/tr>/, "$1");
  expect(parseVanderHaagsDetail(omitted, nativeDonor).fields.get("VIN:")).toBe(
    "2NKHHM7X6HM164968",
  );
});

test("longest published make preserves Western Star and pre-1981 serials", () => {
  for (const [id, title, stock, make, model] of [
    [
      "26074031",
      "2000 Western Star Trucks 4900EX Parts Unit: Truck Dsl Ta",
      "00WS028",
      "Western Star",
      "4900EX",
    ],
    [
      "25995129",
      "1978 Ottawa YT Parts Unit: Truck Dsl Sa",
      "78MI012",
      "Ottawa",
      "YT",
    ],
  ]) {
    if (!id || !title || !stock) throw new Error("Incomplete fixture identity");
    const page = fixture(id + ".html");
    const fields = parseVanderHaagsDetail(page, {
      ...nativeDonor,
      id,
      title,
      stock,
    }).fields;
    expect(
      transformVanderHaagsDonor(
        { ...nativeDonor, id, title, stock },
        fields,
        "available",
      ),
    ).toMatchObject({ status: "available", vehicle: { make, model } });
  }
});

test("invalid check digits and conflicting descriptions retain presence without publishing", () => {
  const fields = parseVanderHaagsDetail(detail, nativeDonor).fields;
  expect(
    transformVanderHaagsDonor(
      nativeDonor,
      new Map(fields).set("VIN:", "2NKHHM7X0HM164968"),
      "available",
    ),
  ).toEqual({ status: "rejected", vin: "2NKHHM7X0HM164968" });
  expect(
    transformVanderHaagsDonor(
      nativeDonor,
      new Map(fields).set("Vehicle Info:", "2017 Kenworth T800"),
      "available",
    ),
  ).toEqual({ status: "rejected", vin: "2NKHHM7X6HM164968" });
});

test("catalog rejects incomplete, repeated, wrong-scope and wrong-page responses", () => {
  for (const bad of [
    html.slice(0, -30),
    html.replace("recordcount=1", "recordcount=2"),
    html.replace("parts-unit", "equipment-parts-unit"),
    html.replace("page=1", "page=2"),
  ])
    expect(() => parseVanderHaagsPage(bad, 1)).toThrow();
  for (const bad of [
    detail.replace("26038856", "26038857"),
    detail.replace("Sioux Falls, SD", "Spencer, IA"),
    detail.replace("17KN110", "17KN111"),
    detail.slice(0, -30),
  ])
    expect(() => parseVanderHaagsDetail(bad, nativeDonor)).toThrow();
});

// Change only identity fields in the native captured markup for a bounded census.
const ids = Array.from({ length: 240 }, (_, i) => String(26038856 + i));
const vins = ids.map((_, i) => {
  const base = "2NKHHM7X6HM" + String(164968 + i);
  for (const digit of "0123456789X") {
    const candidate = base.slice(0, 8) + digit + base.slice(9);
    if (inventoryVinWithCheckDigit(candidate, "2017")) return candidate;
  }
  throw new Error("Unable to construct a fixture VIN");
});
const card = /<div class="item-card"[^]*?<\/div>\s*<\/span>/
  .exec(html)?.[0]
  .replace(/<\/span>$/, "");
if (!card) throw new Error("Missing native card fixture");
const nativeCard = card;
function catalogPageFromIndices(
  indices: readonly number[],
  customize?: (cardHtml: string, index: number) => string,
) {
  const cards = indices
    .map((index) => {
      const id = ids[index];
      if (!id) throw new Error("Missing fixture donor index: " + index);
      const rendered = nativeCard
        .replaceAll("26038856", id)
        .replaceAll("17KN110", "TEST" + index);
      return customize ? customize(rendered, index) : rendered;
    })
    .join("");
  return html
    .replace(nativeCard, cards)
    .replace("recordcount=1", "recordcount=" + indices.length);
}
function catalogPage(size = 96) {
  return catalogPageFromIndices(Array.from({ length: size }, (_, i) => i));
}
function detailPage(id: string, duplicate = false) {
  const index = ids.indexOf(id);
  return detail
    .replaceAll("26038856", id)
    .replaceAll("17KN110", "TEST" + index)
    .replaceAll("2NKHHM7X6HM164968", vins[duplicate ? 0 : index] ?? "");
}

test("checkpoints enumerate serially, resume without duplicate emissions, and fence completion", async () => {
  const requests: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  const source = {
    fetchPage: (path: string) => {
      requests.push(path);
      return Effect.succeed(
        path === VANDERHAAGS_CATALOG_PATH
          ? catalogPage()
          : detailPage(path.split("=")[1] ?? ""),
      );
    },
  };
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  for (let chunk = 0; chunk < 4; chunk++) {
    const result: VanderHaagsStreamResult = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (v) =>
            Effect.sync(() => {
              vehicles.push(...v);
            }),
        },
        source,
      ),
    );
    cursor = VanderHaagsCursorSchema.parse(result.cursor);
    expect(result.pagesProcessed).toBe(24);
    expect(result.count).toBe(chunk === 3 ? 96 : 0);
    expect(result.status).toBe(chunk === 3 ? "complete" : "paused");
  }
  expect(vehicles).toHaveLength(96);
  expect(new Set(vehicles.map((v) => v.vin)).size).toBe(96);
  // Opening catalog on chunk 1 and closing fence on chunk 4 only; intermediate
  // details chunks never re-enumerate the catalog.
  expect(requests.filter((p) => p === VANDERHAAGS_CATALOG_PATH)).toHaveLength(
    2,
  );
  expect(requests).toHaveLength(98);
});

test("duplicate VINs across checkpoints block reconciliation", async () => {
  const source = {
    fetchPage: (path: string) =>
      Effect.succeed(
        path === VANDERHAAGS_CATALOG_PATH
          ? catalogPage()
          : detailPage(path.split("=")[1] ?? "", true),
      ),
  };
  const options = {
    maxPages: 1,
    yards: [VANDERHAAGS_YARDS[0]],
    onBatch: () => Effect.void,
  };
  const first = await Effect.runPromise(
    streamVanderHaagsInventoryFromSource(options, source),
  );
  await expect(
    Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        { ...options, startCursor: first.cursor },
        source,
      ),
    ),
  ).rejects.toThrow("repeated VIN");
});

test("the Sioux Falls census floor blocks a reduced catalog before emission", async () => {
  let emitted = false;
  const source = { fetchPage: () => Effect.succeed(catalogPage(94)) };
  await expect(
    Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: () =>
            Effect.sync(() => {
              emitted = true;
            }),
        },
        source,
      ),
    ),
  ).rejects.toThrow("below 95 donors");
  expect(emitted).toBe(false);
});

test("cumulative rejection accounting survives checkpoints and blocks an unhealthy completion", async () => {
  const source = {
    fetchPage: (path: string) => {
      if (path === VANDERHAAGS_CATALOG_PATH)
        return Effect.succeed(catalogPage());
      const id = path.split("=")[1] ?? "";
      const page = detailPage(id);
      return Effect.succeed(
        ids.indexOf(id) < 11 ? page.replace(/2NKHHM7X[A-Z0-9]{9}/, "") : page,
      );
    },
  };
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  for (let chunk = 0; chunk < 3; chunk++) {
    const result: VanderHaagsStreamResult = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: () => Effect.void,
        },
        source,
      ),
    );
    cursor = result.cursor;
  }
  await expect(
    Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: () => Effect.void,
        },
        source,
      ),
    ),
  ).rejects.toThrow("10% rejected donor limit");
});

test("changed catalog that fails detail reconciliation or closing fence emits zero vehicles", async () => {
  let catalogRequests = 0;
  let emitted = 0;
  const source = {
    fetchPage: (path: string) => {
      if (path !== VANDERHAAGS_CATALOG_PATH)
        return Effect.succeed(detailPage(path.split("=")[1] ?? ""));
      catalogRequests++;
      // Stock changed in catalog while detail page still reports TEST0.
      return Effect.succeed(
        catalogRequests >= 2
          ? catalogPage().replace("TEST0", "CHANGED")
          : catalogPage(),
      );
    },
  };
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  for (let chunk = 0; chunk < 4; chunk++) {
    const result: VanderHaagsStreamResult = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (v) =>
            Effect.sync(() => {
              emitted += v.length;
            }),
        },
        source,
      ),
    );
    cursor = result.cursor;
    expect(result.status).toBe("paused");
  }
  // Chunk 4 saw the changed catalog after spending its 24-detail budget and
  // queued the changed donor for chunk 5; chunk 5 rejects the mismatched detail.
  await expect(
    Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (v) =>
            Effect.sync(() => {
              emitted += v.length;
            }),
        },
        source,
      ),
    ),
  ).rejects.toThrow("detail stock disagrees with catalog");
  expect(emitted).toBe(0);
});

const dayMs = 24 * 60 * 60 * 1000;
const censusNow = 20 * dayMs;
async function incrementalRun(options: {
  previousCursor?: unknown;
  size?: number;
  now?: () => number;
  catalog?: string;
  detail?: (id: string) => string;
}) {
  const requests: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  const observedVins: string[] = [];
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  while (cursor.phase !== "complete") {
    const result: VanderHaagsStreamResult = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          previousCursor: options.previousCursor,
          now: options.now ?? (() => censusNow),
          maxPages: 24,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (v) =>
            Effect.sync(() => {
              vehicles.push(...v);
            }),
        },
        {
          fetchPage: (path) => {
            requests.push(path);
            return Effect.succeed(
              path === VANDERHAAGS_CATALOG_PATH
                ? (options.catalog ?? catalogPage(options.size ?? 96))
                : (options.detail ?? detailPage)(path.split("=")[1] ?? ""),
            );
          },
        },
      ),
    );
    cursor = result.cursor;
    observedVins.push(...(result.observedVins ?? []));
  }
  return {
    cursor,
    observedVins,
    vehicles,
    requests,
    details: requests.filter((p) => p.startsWith("/detailview")),
  };
}

test("cold census reads every detail; known unchanged listings carry without HTTP details", async () => {
  const cold = await incrementalRun({});
  expect(cold.details).toHaveLength(96);
  const daily = await incrementalRun({ previousCursor: cold.cursor });
  expect(daily.details).toEqual([]);
  expect(daily.vehicles).toEqual(cold.vehicles);
  expect(daily.requests).toHaveLength(2); // Opening and closing catalog fences.
  expect(daily.cursor).toEqual(cold.cursor);
});

test("a new catalog listing fetches its detail while existing identities carry", async () => {
  const previous = await incrementalRun({ size: 95 });
  const next = await incrementalRun({ previousCursor: previous.cursor });
  expect(next.details).toEqual(["/detailview.php?part=" + ids[95]]);
  expect(next.vehicles).toHaveLength(96);
});

test("a removed listing drops from inventory and from persisted detail evidence", async () => {
  const previous = await incrementalRun({});
  const next = await incrementalRun({
    size: 95,
    previousCursor: previous.cursor,
  });
  expect(next.details).toEqual([]);
  expect(next.vehicles).toHaveLength(95);
  expect(next.vehicles.map((v) => v.vin)).not.toContain(vins[95]);
  expect(
    next.cursor.phase === "complete" && next.cursor.census?.entries,
  ).toHaveLength(95);
});

test("each next day re-verifies its rolling slice without refreshing carried read times", async () => {
  const previous = await incrementalRun({});
  const next = await incrementalRun({
    previousCursor: previous.cursor,
    now: () => censusNow + dayMs,
  });
  const due = ids.slice(0, 96).filter((_, index) => index % 30 === 21);
  expect(next.details).toEqual(due.map((id) => "/detailview.php?part=" + id));
  expect(next.vehicles).toEqual(previous.vehicles);
  if (next.cursor.phase !== "complete" || !next.cursor.census)
    throw new Error("Missing terminal census");
  expect(
    next.cursor.census.entries.filter((e) => e.readAt === censusNow + dayMs),
  ).toHaveLength(due.length);
  expect(
    next.cursor.census.entries.filter((e) => e.readAt === censusNow),
  ).toHaveLength(96 - due.length);
});

test("thirty-day evidence is due independently of its slice; corrupt and legacy history cold-fallback", async () => {
  const previous = await incrementalRun({});
  for (const history of [
    "corrupt",
    { source: "vanderhaags", phase: "complete" },
    previous.cursor,
  ]) {
    const next = await incrementalRun({
      previousCursor: history,
      now: () => censusNow + 30 * dayMs,
    });
    expect(next.details).toHaveLength(96);
  }
});

test("thirty daily slices re-verify every unchanged listing exactly once", async () => {
  const cold = await incrementalRun({});
  let cursor = cold.cursor;
  const reads: string[] = [];
  for (let day = 1; day <= 30; day++) {
    const next = await incrementalRun({
      previousCursor: cursor,
      now: () => censusNow + day * dayMs,
    });
    expect(next.details.length).toBeLessThanOrEqual(4);
    reads.push(...next.details);
    cursor = next.cursor;
  }
  expect(reads).toHaveLength(96);
  expect(new Set(reads).size).toBe(96);
});

test("overdue re-verification is capped at 100 across checkpoints and same-day runs, with oldest evidence first", async () => {
  const cold = await incrementalRun({ size: 240 });
  const overdueAt = censusNow + 30 * dayMs;
  const first = await incrementalRun({
    size: 240,
    previousCursor: cold.cursor,
    now: () => overdueAt,
  });
  expect(first.details).toHaveLength(100);
  expect(first.vehicles).toEqual(cold.vehicles);
  const repeat = await incrementalRun({
    size: 240,
    previousCursor: first.cursor,
    now: () => overdueAt,
  });
  expect(repeat.details).toEqual([]);
  const nextDay = await incrementalRun({
    size: 240,
    previousCursor: repeat.cursor,
    now: () => overdueAt + dayMs,
  });
  expect(nextDay.details).toHaveLength(100);
  expect(nextDay.details.every((path) => !first.details.includes(path))).toBe(
    true,
  );
  expect(nextDay.vehicles).toEqual(cold.vehicles);
});

test("new and changed identities fetch even after the day's re-verification cap is exhausted", async () => {
  const cold = await incrementalRun({ size: 239 });
  const overdueAt = censusNow + 30 * dayMs;
  const capped = await incrementalRun({
    size: 239,
    previousCursor: cold.cursor,
    now: () => overdueAt,
  });
  expect(capped.details).toHaveLength(100);
  const next = await incrementalRun({
    previousCursor: capped.cursor,
    now: () => overdueAt,
    catalog: catalogPage(240).replace(
      'itemprop="name">2017 Kenworth T370',
      'itemprop="name">2018 Kenworth T370',
    ),
  });
  expect(next.details).toEqual(
    [ids[0], ids[239]].map((id) => "/detailview.php?part=" + id),
  );
  expect(next.vehicles).toHaveLength(239);
});

test("changed catalog identity fetches details and does not reuse a conflicting cached description", async () => {
  const previous = await incrementalRun({});
  const changed = catalogPage().replace(
    'itemprop="name">2017 Kenworth T370',
    'itemprop="name">2018 Kenworth T370',
  );
  const next = await incrementalRun({
    previousCursor: previous.cursor,
    catalog: changed,
  });
  expect(next.details).toEqual(["/detailview.php?part=" + ids[0]]);
  expect(next.vehicles).toHaveLength(95);
});

test.each([
  { at: censusNow, resumeAt: censusNow + dayMs, reason: "deadline expired" },
  {
    at: censusNow + dayMs - 60_000,
    resumeAt: censusNow + dayMs + 60_000,
    reason: "UTC day changed",
  },
])(
  "an expired daily request window fails before requesting inventory: %#",
  async ({ at, resumeAt, reason }) => {
    const first = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          maxPages: 1,
          now: () => at,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: () => Effect.void,
        },
        {
          fetchPage: (path) =>
            Effect.succeed(
              path === VANDERHAAGS_CATALOG_PATH
                ? catalogPage()
                : detailPage(path.split("=")[1] ?? ""),
            ),
        },
      ),
    );
    let requests = 0;
    await expect(
      Effect.runPromise(
        streamVanderHaagsInventoryFromSource(
          {
            startCursor: first.cursor,
            now: () => resumeAt,
            yards: [VANDERHAAGS_YARDS[0]],
            onBatch: () => Effect.void,
          },
          {
            fetchPage: () => {
              requests++;
              return Effect.succeed("");
            },
          },
        ),
      ),
    ).rejects.toThrow(reason);
    expect(requests).toBe(0);
  },
);

test("empty quantity evidence is quarantined; another yard or multiple quantities still abort", () => {
  const empty = detail.replace(
    /(<table id="storequantity">)[^]*?<\/table>/,
    "$1<tr><th>Location</th><th>Quantity</th></tr></table>",
  );
  const parsed = parseVanderHaagsDetail(empty, nativeDonor);
  expect(parsed.availability).toBe("unavailable");
  expect(
    transformVanderHaagsDonor(nativeDonor, parsed.fields, parsed.availability),
  ).toEqual({ status: "rejected", vin: "2NKHHM7X6HM164968" });
  expect(
    parseVanderHaagsDetail(
      detail.replace("<td>1</td>", "<td>0</td>"),
      nativeDonor,
    ).availability,
  ).toBe("unavailable");
  for (const rows of [
    "<tr><td>Spencer, IA</td><td>1</td></tr>",
    "<tr><td>Sioux Falls, SD</td><td>2</td></tr>",
    "<tr><td>Sioux Falls, SD</td><td>1</td></tr><tr><td>Spencer, IA</td><td>1</td></tr>",
  ])
    expect(() =>
      parseVanderHaagsDetail(
        detail.replace(
          /(<table id="storequantity">)[^]*?<\/table>/,
          "$1<tr><th>Location</th><th>Quantity</th></tr>" + rows + "</table>",
        ),
        nativeDonor,
      ),
    ).toThrow("quantity or yard attribution changed");
});

test("carried unavailable listings retain presence evidence without becoming publishable", async () => {
  const previous = await incrementalRun({
    detail: (id) =>
      id === ids[0]
        ? detailPage(id).replace(
            /(<table id="storequantity">)[^]*?<\/table>/,
            "$1<tr><th>Location</th><th>Quantity</th></tr></table>",
          )
        : detailPage(id),
  });
  const next = await incrementalRun({ previousCursor: previous.cursor });
  expect(next.details).toEqual([]);
  expect(next.vehicles).toHaveLength(95);
  expect(next.observedVins).toEqual(["2NKHHM7X6HM164968"]);
});

test("a newly fetched VIN cannot duplicate an identity carried from the previous published census", async () => {
  const previous = await incrementalRun({ size: 95 });
  await expect(
    Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          previousCursor: previous.cursor,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: () => Effect.void,
        },
        {
          fetchPage: (path) =>
            Effect.succeed(
              path === VANDERHAAGS_CATALOG_PATH
                ? catalogPage()
                : detailPage(path.split("=")[1] ?? "", true),
            ),
        },
      ),
    ),
  ).rejects.toThrow("repeated VIN");
});

test("corrupted cached evidence cold-falls back instead of silently carrying altered identities", async () => {
  const previous = await incrementalRun({});
  const corrupt = structuredClone(previous.cursor);
  if (corrupt.phase !== "complete" || !corrupt.census?.entries[0])
    throw new Error("Missing census evidence");
  corrupt.census.entries[0].readAt--;
  expect(VanderHaagsCursorSchema.safeParse(corrupt).success).toBe(false);
  const next = await incrementalRun({ previousCursor: corrupt });
  expect(next.details).toHaveLength(96);
});

async function runVanderHaagsWithTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(Effect.either(effect));
      while (fiber.unsafePoll() === null) {
        yield* TestClock.adjust("1 second");
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
}

test("Vander Haags pauses with validated detail progress when chunk work exceeds soft budget", async () => {
  const outcome = await runVanderHaagsWithTestClock(
    streamVanderHaagsInventoryFromSource(
      {
        maxPages: 12,
        now: () => censusNow,
        yards: [VANDERHAAGS_YARDS[0]],
        onBatch: () => Effect.void,
      },
      {
        fetchPage: (path) =>
          Effect.sleep(
            path === VANDERHAAGS_CATALOG_PATH ? "100 seconds" : "50 seconds",
          ).pipe(
            Effect.as(
              path === VANDERHAAGS_CATALOG_PATH
                ? catalogPage()
                : detailPage(path.split("=")[1] ?? ""),
            ),
          ),
      },
    ).pipe(
      ProviderChunkClock.deadline({
        duration: "4 minutes",
        onTimeout: () =>
          new Error("Vander Haags checkpoint exceeded four minutes"),
      }),
    ),
  );
  if (Either.isLeft(outcome)) throw outcome.left;
  expect(outcome.right.status).toBe("paused");
  expect(outcome.right.pagesProcessed).toBe(2);
  expect(outcome.right.cursor.phase).toBe("details");
  if (outcome.right.cursor.phase === "details") {
    expect(outcome.right.cursor.offset).toBe(2);
  }
});

test("Vander Haags zero-progress hang still triggers the four-minute hard deadline", async () => {
  const outcome = await runVanderHaagsWithTestClock(
    streamVanderHaagsInventoryFromSource(
      {
        maxPages: 12,
        now: () => censusNow,
        yards: [VANDERHAAGS_YARDS[0]],
        onBatch: () => Effect.void,
      },
      {
        fetchPage: () =>
          Effect.sleep("5 minutes").pipe(Effect.as(catalogPage())),
      },
    ).pipe(
      ProviderChunkClock.deadline({
        duration: "4 minutes",
        onTimeout: () =>
          new Error("Vander Haags checkpoint exceeded four minutes"),
      }),
    ),
  );
  expect(Either.isLeft(outcome)).toBe(true);
  if (Either.isLeft(outcome)) {
    expect(String(outcome.left)).toContain(
      "Vander Haags checkpoint exceeded four minutes",
    );
  }
});

test("Vander Haags preserves validated chunk progress when a later detail fetch defers", async () => {
  let detailCalls = 0;
  const result = await Effect.runPromise(
    streamVanderHaagsInventoryFromSource(
      {
        maxPages: 12,
        now: () => censusNow,
        yards: [VANDERHAAGS_YARDS[0]],
        onBatch: () => Effect.void,
      },
      {
        fetchPage: (path) => {
          if (path === VANDERHAAGS_CATALOG_PATH)
            return Effect.succeed(catalogPage());
          detailCalls++;
          if (detailCalls === 2) {
            return Effect.fail(
              new ProviderNotReadyDeferred({
                provider: "Vander Haags",
                detail:
                  "Vander Haags inventory returned HTTP 500 on all 3 attempts.",
              }),
            );
          }
          return Effect.succeed(detailPage(path.split("=")[1] ?? ""));
        },
      },
    ),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(1);
  expect(result.cursor.phase).toBe("details");
  if (result.cursor.phase === "details") {
    expect(result.cursor.offset).toBe(1);
  }
});

test("Vander Haags bubbles a first-detail ProviderNotReadyDeferred so prior checkpoints stay intact", async () => {
  const outcome = await Effect.runPromise(
    streamVanderHaagsInventoryFromSource(
      {
        maxPages: 12,
        now: () => censusNow,
        yards: [VANDERHAAGS_YARDS[0]],
        onBatch: () => Effect.void,
      },
      {
        fetchPage: (path) =>
          path === VANDERHAAGS_CATALOG_PATH
            ? Effect.succeed(catalogPage())
            : Effect.fail(
                new ProviderNotReadyDeferred({
                  provider: "Vander Haags",
                  detail:
                    "Vander Haags inventory returned HTTP 500 on all 3 attempts.",
                }),
              ),
      },
    ).pipe(Effect.either),
  );
  expect(Either.isLeft(outcome)).toBe(true);
  if (Either.isLeft(outcome)) {
    expect(outcome.left).toBeInstanceOf(ProviderNotReadyDeferred);
    expect(ProviderChunkClock.isDeferral(outcome.left)).toBe(true);
  }
});

test("mid-crawl catalog additions, removals and updates keep unchanged donor details and converge cleanly", async () => {
  // Opening catalog: indices 0..95.
  // Closing catalog: new arrivals 96 and 97 prepended at top (order=new-salvage),
  // donor 5 removed, donor 10 updated to 2018 Kenworth T370 (with matching detail).
  const opening = catalogPageFromIndices(
    Array.from({ length: 96 }, (_, i) => i),
  );
  const updatedIndices = [
    96,
    97,
    ...Array.from({ length: 96 }, (_, i) => i).filter((i) => i !== 5),
  ];
  const updatedCatalog = catalogPageFromIndices(
    updatedIndices,
    (rendered, index) =>
      index === 10
        ? rendered.replace(
            'itemprop="name">2017 Kenworth T370',
            'itemprop="name">2018 Kenworth T370',
          )
        : rendered,
  );
  let catalogReads = 0;
  const detailRequests: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  let chunks = 0;
  while (cursor.phase !== "complete") {
    chunks++;
    const result: VanderHaagsStreamResult = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles.push(...batch);
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH) {
              catalogReads++;
              return Effect.succeed(
                catalogReads === 1 ? opening : updatedCatalog,
              );
            }
            detailRequests.push(path);
            const id = path.split("=")[1] ?? "";
            const base = detailPage(id);
            if (id === ids[10] && catalogReads >= 2) {
              return Effect.succeed(
                base
                  .replace(
                    "2017 Kenworth T370 Parts Unit",
                    "2018 Kenworth T370 Parts Unit",
                  )
                  .replace("2017 Kenworth T370", "2018 Kenworth T370"),
              );
            }
            return Effect.succeed(base);
          },
        },
      ),
    );
    cursor = VanderHaagsCursorSchema.parse(result.cursor);
    if (result.status === "paused") {
      expect(result.pagesProcessed).toBeGreaterThan(0);
      expect(result.count).toBe(0);
    }
  }
  expect(chunks).toBe(5);
  // Opening (C0), closing mismatch (C1), closing confirmation (C2).
  expect(catalogReads).toBe(3);
  // 96 original details + ONLY 3 new/changed details (96, 97, updated 10).
  expect(detailRequests).toHaveLength(99);
  expect(detailRequests.slice(96)).toEqual([
    "/detailview.php?part=" + ids[96],
    "/detailview.php?part=" + ids[97],
    "/detailview.php?part=" + ids[10],
  ]);
  const addedVin96 = vins[96];
  const addedVin97 = vins[97];
  if (!addedVin96 || !addedVin97) throw new Error("Missing fixture VINs");
  expect(vehicles).toHaveLength(97);
  expect(vehicles.map((v) => v.vin)).not.toContain(vins[5]);
  expect(vehicles.map((v) => v.vin)).toContain(addedVin96);
  expect(vehicles.map((v) => v.vin)).toContain(addedVin97);
  expect(vehicles.find((v) => v.vin === vins[10])?.year).toBe(2018);
  expect(cursor.phase === "complete" && cursor.census?.entries).toHaveLength(
    97,
  );
});

test("mid-crawl removal-only catalog change drops removed donors without refetching unchanged details", async () => {
  let catalogReads = 0;
  const detailRequests: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  while (cursor.phase !== "complete") {
    const result: VanderHaagsStreamResult = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles.push(...batch);
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH) {
              catalogReads++;
              return Effect.succeed(
                catalogReads === 1 ? catalogPage(96) : catalogPage(95),
              );
            }
            detailRequests.push(path);
            return Effect.succeed(detailPage(path.split("=")[1] ?? ""));
          },
        },
      ),
    );
    cursor = VanderHaagsCursorSchema.parse(result.cursor);
  }
  expect(catalogReads).toBe(3);
  expect(detailRequests).toHaveLength(96);
  expect(vehicles).toHaveLength(95);
  expect(vehicles.map((v) => v.vin)).not.toContain(vins[95]);
  expect(cursor.phase === "complete" && cursor.census?.entries).toHaveLength(
    95,
  );
});

test("continuously mutating catalog fails closed after bounded resync rounds without emitting", async () => {
  let catalogReads = 0;
  let emitted = 0;
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  const runChunk = () =>
    Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (batch) =>
            Effect.sync(() => {
              emitted += batch.length;
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH) {
              // Every closing read shifts the catalog window by one donor.
              const start = catalogReads;
              catalogReads++;
              return Effect.succeed(
                catalogPageFromIndices(
                  Array.from({ length: 96 }, (_, i) => start + i),
                ),
              );
            }
            return Effect.succeed(detailPage(path.split("=")[1] ?? ""));
          },
        },
      ),
    );
  let error: unknown;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const result = await runChunk();
      cursor = VanderHaagsCursorSchema.parse(result.cursor);
      if (cursor.phase === "complete") break;
    } catch (cause) {
      error = cause;
      break;
    }
  }
  expect(String(error)).toContain(
    `kept changing across ${VANDERHAAGS_MAX_CATALOG_RESYNCS} resync rounds`,
  );
  expect(emitted).toBe(0);
});

test("unsafe closing catalog below yard floor or with duplicate VIN fails closed without emitting", async () => {
  // Case 1: Closing catalog drops below Sioux Falls minimum inventory (94 < 95).
  let catalogReads = 0;
  let emitted = 0;
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  for (let chunk = 0; chunk < 3; chunk++) {
    const result: VanderHaagsStreamResult = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (b) =>
            Effect.sync(() => {
              emitted += b.length;
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH) {
              catalogReads++;
              return Effect.succeed(
                catalogReads === 1 ? catalogPage(96) : catalogPage(94),
              );
            }
            return Effect.succeed(detailPage(path.split("=")[1] ?? ""));
          },
        },
      ),
    );
    cursor = result.cursor;
  }
  await expect(
    Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (b) =>
            Effect.sync(() => {
              emitted += b.length;
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH) {
              catalogReads++;
              return Effect.succeed(catalogPage(94));
            }
            return Effect.succeed(detailPage(path.split("=")[1] ?? ""));
          },
        },
      ),
    ),
  ).rejects.toThrow("below 95 donors");
  expect(emitted).toBe(0);

  // Case 2: Newly arrived donor in closing catalog duplicates an already-read VIN.
  catalogReads = 0;
  cursor = { source: "vanderhaags", phase: "start" };
  const addedCatalog = catalogPageFromIndices([
    96,
    ...Array.from({ length: 96 }, (_, i) => i),
  ]);
  for (let chunk = 0; chunk < 4; chunk++) {
    const result: VanderHaagsStreamResult = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (b) =>
            Effect.sync(() => {
              emitted += b.length;
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH) {
              catalogReads++;
              return Effect.succeed(
                catalogReads === 1 ? catalogPage(96) : addedCatalog,
              );
            }
            const id = path.split("=")[1] ?? "";
            return Effect.succeed(detailPage(id, id === ids[96]));
          },
        },
      ),
    );
    cursor = result.cursor;
  }
  await expect(
    Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (b) =>
            Effect.sync(() => {
              emitted += b.length;
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH)
              return Effect.succeed(addedCatalog);
            const id = path.split("=")[1] ?? "";
            return Effect.succeed(detailPage(id, id === ids[96]));
          },
        },
      ),
    ),
  ).rejects.toThrow("repeated VIN");
  expect(emitted).toBe(0);
});

test("tampered details checkpoint snapshot fails cursor integrity validation", async () => {
  const first = await Effect.runPromise(
    streamVanderHaagsInventoryFromSource(
      {
        maxPages: 1,
        now: () => censusNow,
        yards: [VANDERHAAGS_YARDS[0]],
        onBatch: () => Effect.void,
      },
      {
        fetchPage: (path) =>
          Effect.succeed(
            path === VANDERHAAGS_CATALOG_PATH
              ? catalogPage()
              : detailPage(path.split("=")[1] ?? ""),
          ),
      },
    ),
  );
  expect(first.cursor.phase).toBe("details");
  if (first.cursor.phase !== "details") throw new Error("Expected details");
  const tampered = structuredClone(first.cursor);
  const target = tampered.donors[0];
  if (!target) throw new Error("Missing donor tuple");
  target[2] = "TAMPERED";
  expect(VanderHaagsCursorSchema.safeParse(tampered).success).toBe(false);
});

test("closing catalog deferral preserves detail progress made earlier in the same chunk", async () => {
  let catalogReads = 0;
  const vehicles: CanonicalVehicle[] = [];
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  for (let chunk = 0; chunk < 4; chunk++) {
    const result = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          maxPages: 24,
          now: () => censusNow,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (b) =>
            Effect.sync(() => {
              vehicles.push(...b);
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH) {
              catalogReads++;
              if (catalogReads === 2) {
                return Effect.fail(
                  new ProviderNotReadyDeferred({
                    provider: "Vander Haags",
                    detail: "Closing catalog HTTP 503",
                  }),
                );
              }
              return Effect.succeed(catalogPage());
            }
            return Effect.succeed(detailPage(path.split("=")[1] ?? ""));
          },
        },
      ),
    );
    cursor = VanderHaagsCursorSchema.parse(result.cursor);
    expect(result.status).toBe("paused");
    expect(result.pagesProcessed).toBe(24);
  }
  expect(cursor.phase).toBe("details");
  if (cursor.phase === "details") expect(cursor.offset).toBe(96);
  // Next chunk starts at offset 96, runs only closing catalog, and completes.
  const closingDetails: string[] = [];
  const final = await Effect.runPromise(
    streamVanderHaagsInventoryFromSource(
      {
        startCursor: cursor,
        maxPages: 24,
        now: () => censusNow,
        yards: [VANDERHAAGS_YARDS[0]],
        onBatch: (b) =>
          Effect.sync(() => {
            vehicles.push(...b);
          }),
      },
      {
        fetchPage: (path) => {
          if (path !== VANDERHAAGS_CATALOG_PATH) closingDetails.push(path);
          return Effect.succeed(
            path === VANDERHAAGS_CATALOG_PATH
              ? catalogPage()
              : detailPage(path.split("=")[1] ?? ""),
          );
        },
      },
    ),
  );
  expect(final.status).toBe("complete");
  expect(closingDetails).toEqual([]);
  expect(vehicles).toHaveLength(96);
});

test("daily incremental run with a mid-crawl arrival fetches only the scheduled slice plus the new donor", async () => {
  const cold = await incrementalRun({});
  const nextDay = censusNow + dayMs;
  const due = ids.slice(0, 96).filter((_, index) => index % 30 === 21);
  const withArrival = catalogPageFromIndices([
    96,
    ...Array.from({ length: 96 }, (_, i) => i),
  ]);
  let catalogReads = 0;
  const detailsRead: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  let cursor: VanderHaagsCursor = { source: "vanderhaags", phase: "start" };
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamVanderHaagsInventoryFromSource(
        {
          startCursor: cursor,
          previousCursor: cold.cursor,
          now: () => nextDay,
          maxPages: 2,
          yards: [VANDERHAAGS_YARDS[0]],
          onBatch: (b) =>
            Effect.sync(() => {
              vehicles.push(...b);
            }),
        },
        {
          fetchPage: (path) => {
            if (path === VANDERHAAGS_CATALOG_PATH) {
              catalogReads++;
              return Effect.succeed(
                catalogReads === 1 ? catalogPage(96) : withArrival,
              );
            }
            detailsRead.push(path);
            return Effect.succeed(detailPage(path.split("=")[1] ?? ""));
          },
        },
      ),
    );
    cursor = VanderHaagsCursorSchema.parse(result.cursor);
  }
  expect(catalogReads).toBe(3);
  expect(detailsRead).toEqual(
    [...due, ids[96]].map((id) => "/detailview.php?part=" + id),
  );
  expect(vehicles).toHaveLength(97);
});
