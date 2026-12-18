import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { z } from "zod";
import { VehicleDestination } from "~/lib/vehicle-destination";
import { YardService } from "~/lib/yard-service";
import { resolveYardWebsite } from "~/lib/yard-website";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import { IPullUPullCaProviderError } from "./ipullupullca-client";
import { streamIPullUPullCaInventory } from "./ipullupullca-connector";
import { IPullUPullCaCursor } from "./ipullupullca-cursor";
import {
  parseIPullUPullCaDirectory,
  parseIPullUPullCaMakePage,
} from "./ipullupullca-parser";
import {
  ipullupullcaSnapshot,
  validateIPullUPullCaSnapshot,
} from "./ipullupullca-transform";
import {
  IPULLUPULLCA_CATALOG,
  IPULLUPULLCA_MINIMUM,
  IPULLUPULLCA_YARD,
} from "./ipullupullca-yard-metadata";

const samples = z
  .record(z.string())
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL(
            "./ipullupullca-test-fixtures/samples.json.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );

const fixture = (name: string) => {
  const raw = samples[name];
  if (raw === undefined) throw new Error("Missing offline fixture " + name);
  return raw;
};

const directory = () => parseIPullUPullCaDirectory(fixture("directory"));
const ford = () =>
  parseIPullUPullCaMakePage(fixture("FORD"), "FORD", directory().models.FORD);

describe("iPull-uPull Canada Edmonton native connector", () => {
  test("parses the Edmonton directory and make fragments, stripping Fresh Set spans and placeholder SVGs", () => {
    const dir = directory();
    expect(dir.makes).toHaveLength(39);
    expect(dir.makes).toContain("FORD");
    expect(dir.makes).toContain("MERCEDES-BENZ");

    const fordPage = ford();
    expect(fordPage.records.length).toBeGreaterThan(150);
    expect(fordPage.records.some((r) => /Fresh Set/i.test(r.row))).toBe(false);
    expect(fordPage.records.every((r) => /^\d+$/.test(r.row))).toBe(true);
    expect(
      fordPage.records.some((r) =>
        r.imageUrl.startsWith(
          "https://ipullupullcanada.ca/wp-content/uploads/inventory/",
        ),
      ),
    ).toBe(true);
    // Cache-busting query string is stripped from real photo URLs.
    expect(fordPage.records.some((r) => r.imageUrl.includes("?"))).toBe(false);

    // coming-soon.svg placeholder yields empty imageUrl (transformed to null).
    const amcPage = parseIPullUPullCaMakePage(
      fixture("AMC"),
      "AMC",
      dir.models.AMC,
    );
    expect(amcPage.records).toHaveLength(1);
    expect(amcPage.records[0]?.imageUrl).toBe("");

    // Multi-word / hyphenated make parses cleanly.
    const mbPage = parseIPullUPullCaMakePage(
      fixture("MERCEDES-BENZ"),
      "MERCEDES-BENZ",
      dir.models["MERCEDES-BENZ"],
    );
    expect(mbPage.records.length).toBeGreaterThan(0);

    // Fail-closed directory guards.
    for (const badDir of [
      fixture("directory").replaceAll("</html>", ""),
      fixture("directory").replaceAll("(780) 930-5622", "(000) 000-0000"),
      fixture("directory").replace('value="1213"', 'value="9999"'),
      fixture("directory").replace(/Edmonton\s*=\s*\{[^\r\n]+\};/, ""),
    ])
      expect(() => parseIPullUPullCaDirectory(badDir)).toThrow();

    // Fail-closed make fragment guards.
    for (const badMake of [
      "",
      '<p class="notes"><strong>Sorry</strong> - No Results Found.</p>',
      fixture("FORD").replace("<th>Row</th>", "<th>Lane</th>"),
      fixture("FORD").replace("<td>Edmonton</td>", "<td>Calgary</td>"),
      fixture("FORD").replace("<td>FORD</td>", "<td>TOYOTA</td>"),
      fixture("FORD").replace(
        "</table>",
        '</table><a rel="next" href="?page=2">Next</a>',
      ),
    ])
      expect(() =>
        parseIPullUPullCaMakePage(badMake, "FORD", dir.models.FORD),
      ).toThrow();
    expect(() =>
      parseIPullUPullCaMakePage(fixture("FORD"), "CHEVROLET"),
    ).toThrow();
  });

  test("rejects malformed VINs without guessing, handles placeholders, and enforces floor and ratios", () => {
    const dir = directory();
    const chevy = parseIPullUPullCaMakePage(
      fixture("CHEVROLET"),
      "CHEVROLET",
      dir.models.CHEVROLET,
    );
    const chevySnap = ipullupullcaSnapshot(chevy.records);
    expect(chevySnap.accounting.recordsRejected).toBeGreaterThanOrEqual(5);
    expect(chevySnap.accounting.recordsExcluded).toBe(0);

    const sample = ford().records.find((r) => r.imageUrl.length > 0);
    if (!sample) throw new Error("Missing photo-bearing fixture donor");

    const single = ipullupullcaSnapshot([sample]);
    expect(single.vehicles).toHaveLength(1);
    expect(single.vehicles[0]).toMatchObject({
      source: "ipullupullca",
      locationCode: "edmonton",
      locationName: "iPull-uPull - Edmonton",
      locationCity: "Edmonton",
      state: "Alberta",
      stateAbbr: "AB",
      stockNumber: sample.stock,
      row: sample.row,
      availableDate: sample.date,
      imageUrl: sample.imageUrl,
      detailsUrl: IPULLUPULLCA_CATALOG,
      color: null,
    });

    const optional = ipullupullcaSnapshot([
      { ...sample, stock: "", row: "", date: "invalid", imageUrl: "" },
    ]);
    expect(optional.vehicles[0]).toMatchObject({
      stockNumber: null,
      row: null,
      availableDate: null,
      imageUrl: null,
    });

    // Repeated-character VIN rejected.
    expect(
      ipullupullcaSnapshot([{ ...sample, vin: "11111111111111111" }]).accounting
        .recordsRejected,
    ).toBe(1);

    // Conflicting VIN claim rejected and VIN preserved in observedVins.
    expect(
      ipullupullcaSnapshot([sample, { ...sample, model: "DIFFERENT" }]),
    ).toMatchObject({
      vehicles: [],
      accounting: { recordsRejected: 2 },
      observedVins: [sample.vin],
    });

    // Duplicate VIN keeps newest date deterministically.
    const dup = ipullupullcaSnapshot([
      { ...sample, date: "2026-10-01", stock: "EDM000001" },
      { ...sample, date: "2026-12-15", stock: "EDM000002" },
    ]);
    expect(dup.vehicles).toHaveLength(1);
    expect(dup.vehicles[0]?.availableDate).toBe("2026-12-15");
    expect(dup.accounting.duplicateVehicles).toBe(1);

    expect(() => validateIPullUPullCaSnapshot(single)).toThrow("floor");
  });

  test("streams multi-chunk directory -> fetching -> complete end-to-end and enforces checkpoint integrity", async () => {
    const dir = directory();
    // Build a trimmed 3-make directory HTML using real FORD, CHEVROLET, DODGE (> 370 accepted vehicles).
    const trimmedMap = {
      FORD: dir.models.FORD,
      CHEVROLET: dir.models.CHEVROLET,
      DODGE: dir.models.DODGE,
    };
    const trimmedDirHtml = fixture("directory").replace(
      /Edmonton\s*=\s*\{[^\r\n]+\};/,
      `Edmonton = ${JSON.stringify(trimmedMap)};`,
    );

    const fetchedMakes: string[] = [];
    const emittedBatches: number[] = [];
    const emittedYards: string[] = [];

    // Chunk 1 (maxPages: 2): fetches directory + FORD -> pauses with validated checkpoint.
    const chunk1 = await Effect.runPromise(
      streamIPullUPullCaInventory({
        maxPages: 2,
        readDirectory: () => Effect.succeed(trimmedDirHtml),
        readMakePage: (make) => {
          fetchedMakes.push(make);
          return Effect.succeed(fixture(make));
        },
        onBatch: (v) =>
          Effect.sync(() => {
            emittedBatches.push(v.length);
          }),
        onYards: (y) =>
          Effect.sync(() => {
            emittedYards.push(...y.map((yard) => yard.code));
          }),
      }),
    );

    expect(chunk1.status).toBe("paused");
    expect(chunk1.pagesProcessed).toBe(2);
    expect(chunk1.count).toBe(0);
    expect(fetchedMakes).toEqual(["FORD"]);
    expect(emittedBatches).toEqual([]);

    // Round-trip cursor through wire format.
    const wire1 = IPullUPullCaCursor.serialize(chunk1.cursor);
    const restored1 = IPullUPullCaCursor.fromWire(wire1);
    expect(restored1).toEqual(chunk1.cursor);

    // Chunk 2: mid-chunk ProviderNotReadyDeferred after CHEVROLET preserves CHEVROLET progress.
    let dodgeAttempts = 0;
    const chunk2 = await Effect.runPromise(
      streamIPullUPullCaInventory({
        startCursor: restored1,
        maxPages: 2,
        readDirectory: () => {
          throw new Error("Directory already fetched");
        },
        readMakePage: (make) => {
          if (make === "DODGE" && dodgeAttempts++ === 0) {
            return Effect.fail(
              new ProviderNotReadyDeferred({
                provider: "iPull-uPull Canada",
                detail: "Transient 503 on DODGE",
              }),
            );
          }
          fetchedMakes.push(make);
          return Effect.succeed(fixture(make));
        },
        onBatch: (v) =>
          Effect.sync(() => {
            emittedBatches.push(v.length);
          }),
      }),
    );
    expect(chunk2.status).toBe("paused");
    expect(chunk2.pagesProcessed).toBe(1);
    expect(chunk2.warnings).toHaveLength(1);
    expect(fetchedMakes).toEqual(["FORD", "CHEVROLET"]);

    // Initial-request deferral (pagesProcessed === 0) propagates ProviderNotReadyDeferred for cooldown.
    const deferred = await Effect.runPromise(
      streamIPullUPullCaInventory({
        startCursor: chunk2.cursor,
        maxPages: 2,
        readMakePage: () =>
          Effect.fail(
            new ProviderNotReadyDeferred({
              provider: "iPull-uPull Canada",
              detail: "HTTP 429",
            }),
          ),
        onBatch: () => Effect.void,
      }).pipe(Effect.either),
    );
    expect(deferred._tag).toBe("Left");
    if (deferred._tag === "Left") {
      expect(deferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    }

    // Chunk 3: fetches DODGE -> validates >= 370 floor, emits yard + vehicles, transitions to complete.
    const chunk3 = await Effect.runPromise(
      streamIPullUPullCaInventory({
        startCursor: chunk2.cursor,
        maxPages: 2,
        readMakePage: (make) => {
          fetchedMakes.push(make);
          return Effect.succeed(fixture(make));
        },
        onBatch: (v) =>
          Effect.sync(() => {
            emittedBatches.push(v.length);
          }),
        onYards: (y) =>
          Effect.sync(() => {
            emittedYards.push(...y.map((yard) => yard.code));
          }),
      }),
    );

    expect(chunk3.status).toBe("complete");
    expect(chunk3.cursor.phase).toBe("complete");
    expect(chunk3.count).toBeGreaterThanOrEqual(IPULLUPULLCA_MINIMUM);
    expect(emittedBatches).toEqual([chunk3.count]);
    expect(emittedYards).toEqual(["edmonton"]);
    expect(fetchedMakes).toEqual(["FORD", "CHEVROLET", "DODGE"]);

    // Checkpoint tampering and size bounds.
    expect(() =>
      IPullUPullCaCursor.fromWire(wire1.replace('"FORD"', '"CHEVROLET"')),
    ).toThrow();
    expect(() =>
      IPullUPullCaCursor.fromWire(" ".repeat(8 * 1024 * 1024 + 1)),
    ).toThrow("8 MiB");

    // Non-deferral error fails the chunk cleanly without emitting.
    const failed = await Effect.runPromise(
      streamIPullUPullCaInventory({
        maxPages: 1,
        readDirectory: () =>
          Effect.fail(new IPullUPullCaProviderError("offline", "boom")),
        onBatch: () => Effect.dieMessage("Should not emit"),
      }).pipe(Effect.either),
    );
    expect(failed._tag).toBe("Left");
  });

  test("complete checkpoint never requests inventory twice", async () => {
    const cursor = IPullUPullCaCursor.checkpoint({
      ...IPullUPullCaCursor.initial(),
      phase: "complete",
    });
    const result = await Effect.runPromise(
      streamIPullUPullCaInventory({
        startCursor: cursor,
        readDirectory: () => {
          throw new Error("No network allowed");
        },
        readMakePage: () => {
          throw new Error("No network allowed");
        },
        onBatch: () => Effect.dieMessage("Already complete"),
      }),
    );
    expect(result.status).toBe("complete");
    expect(result.pagesProcessed).toBe(0);
  });

  test("resolves manual-search destination, self-service classification, and yard website", () => {
    expect(
      VehicleDestination.resolve({
        source: "ipullupullca",
        detailsUrl: IPULLUPULLCA_CATALOG,
      }),
    ).toEqual({
      kind: "manual-search",
      href: IPULLUPULLCA_CATALOG,
      label: "Search provider inventory",
      explanation:
        "Select the vehicle make on the Edmonton inventory page, then match its VIN, stock number and yard row.",
    });
    expect(YardService.resolve("ipullupullca", IPULLUPULLCA_YARD.code)).toEqual(
      {
        kind: "self_service",
      },
    );
    expect(resolveYardWebsite(IPULLUPULLCA_YARD)).toEqual({
      kind: "yard",
      href: "https://ipullupullcanada.ca/edmonton/",
    });
  });
});
