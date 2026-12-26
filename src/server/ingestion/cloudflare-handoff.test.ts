import { gzipSync } from "node:zlib";
import { describe, expect, it } from "bun:test";
import { tryReadCloudflareHandoff } from "./cloudflare-handoff";
import { DURABLE_SOURCE_DEFINITIONS } from "./durable-source";

describe("tryReadCloudflareHandoff", () => {
  const initialCursor = DURABLE_SOURCE_DEFINITIONS.wrenchapart.initialCursor;

  it("returns null without fetching when handoff is unconfigured", async () => {
    let called = false;
    const result = await tryReadCloudflareHandoff({
      cursor: initialCursor,
      day: "2026-12-13",
      config: null,
      fetchImpl: async () => {
        called = true;
        return new Response(null, { status: 200 });
      },
    });
    expect(result).toBeNull();
    expect(called).toBe(false);
  });

  it("returns null on 404 so Vercel falls back to direct crawling", async () => {
    const result = await tryReadCloudflareHandoff({
      cursor: initialCursor,
      day: "2026-12-13",
      config: { url: "https://handoff.example.com", key: "secret" },
      fetchImpl: async () => new Response(null, { status: 404 }),
    });
    expect(result).toBeNull();
  });

  it("returns a terminal FetchedDurableSourceChunk when Cloudflare accepted the day", async () => {
    let seenUrl = "";
    let seenAuth = "";

    const result = await tryReadCloudflareHandoff({
      cursor: initialCursor,
      day: "2026-12-13",
      config: { url: "https://handoff.example.com", key: "secret-key" },
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        seenUrl = String(input);
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        return Response.json({
          version: 1,
          source: "wrenchapart",
          day: "2026-12-13",
          runId: "cf-wrenchapart-2026-12-13-1",
          publishedAt: 1797138000000,
          terminalCursor: initialCursor,
          pagesProcessed: 1,
          vehiclesProcessed: 1,
          uniqueVehicles: 1,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: ["1HGCM82633A004352"],
        });
      },
    });

    expect(seenUrl).toBe(
      "https://handoff.example.com/handoff/2026-12-13/wrenchapart",
    );
    expect(seenAuth).toBe("Bearer secret-key");
    expect(result).not.toBeNull();
    expect(result?.status).toBe("complete");
    expect(result?.observedVins).toEqual(["1HGCM82633A004352"]);
    expect(result?.pagesProcessed).toBe(1);
  });

  it("rejects snapshots belonging to a different day or source", async () => {
    const result = await tryReadCloudflareHandoff({
      cursor: initialCursor,
      day: "2026-12-13",
      config: { url: "https://handoff.example.com", key: "secret-key" },
      fetchImpl: async () =>
        Response.json({
          version: 1,
          source: "wrenchapart",
          day: "2026-12-12",
          runId: "cf-wrenchapart-2026-12-12-1",
          publishedAt: 1797051600000,
          terminalCursor: initialCursor,
          pagesProcessed: 1,
          vehiclesProcessed: 1,
          uniqueVehicles: 1,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: [],
        }),
    });
    expect(result).toBeNull();
  });

  it("accepts non-JSON pair/scalar terminal cursors such as pullapart", async () => {
    const pullapartInitial = DURABLE_SOURCE_DEFINITIONS.pullapart.initialCursor;
    const result = await tryReadCloudflareHandoff({
      cursor: pullapartInitial,
      day: "2026-12-14",
      config: { url: "https://handoff.example.com", key: "secret-key" },
      fetchImpl: async () =>
        Response.json({
          version: 1,
          source: "pullapart",
          day: "2026-12-14",
          runId: "cf-pullapart-2026-12-14-1",
          publishedAt: 1797224400000,
          terminalCursor: { source: "pullapart", locationId: 35, makeId: 0 },
          pagesProcessed: 12,
          vehiclesProcessed: 1500,
          uniqueVehicles: 1500,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: [],
        }),
    });
    expect(result).not.toBeNull();
    expect(result?.cursor).toEqual({
      source: "pullapart",
      locationId: 35,
      makeId: 0,
    });
    expect(result?.status).toBe("complete");
    expect(result?.yardChecks).toEqual([]);
  });

  it("computes per-yard fetched checks from snapshot vehicles via YardCheckPolicy", async () => {
    const result = await tryReadCloudflareHandoff({
      cursor: initialCursor,
      day: "2026-12-14",
      config: { url: "https://handoff.example.com", key: "secret-key" },
      fetchImpl: async () =>
        Response.json({
          version: 1,
          source: "wrenchapart",
          day: "2026-12-14",
          runId: "cf-wrenchapart-2026-12-14-1",
          publishedAt: 1797224400000,
          terminalCursor: initialCursor,
          pagesProcessed: 1,
          vehiclesProcessed: 3,
          uniqueVehicles: 3,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [
            { locationCode: "TX-AUSTIN", vin: "1HGCM82633A004352" },
            { locationCode: "TX-AUSTIN", vin: "1HGCM82633A004353" },
            { locationCode: "TX-LUBBOCK", vin: "1HGCM82633A004354" },
          ],
          yards: [],
          observedVins: [
            "1HGCM82633A004352",
            "1HGCM82633A004353",
            "1HGCM82633A004354",
          ],
        }),
    });

    expect(result).not.toBeNull();
    expect(result?.yardChecks).toEqual([
      { locationCode: "TX-AUSTIN", outcome: "fetched" },
      { locationCode: "TX-LUBBOCK", outcome: "fetched" },
    ]);
  });

  it("unpacks gzip-packed terminalCursor values written by generalized packCursor", async () => {
    const packedTerminalCursor =
      "gzip:" + gzipSync(JSON.stringify(initialCursor)).toString("base64");
    const result = await tryReadCloudflareHandoff({
      cursor: initialCursor,
      day: "2026-12-26",
      config: { url: "https://handoff.example.com", key: "secret-key" },
      fetchImpl: async () =>
        Response.json({
          version: 1,
          source: "wrenchapart",
          day: "2026-12-26",
          runId: "cf-wrenchapart-2026-12-26-1",
          publishedAt: 1798250000000,
          terminalCursor: packedTerminalCursor,
          pagesProcessed: 1,
          vehiclesProcessed: 1,
          uniqueVehicles: 1,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: ["1HGCM82633A004352"],
        }),
    });

    expect(result).not.toBeNull();
    expect(result?.status).toBe("complete");
    expect(result?.cursor).toEqual(initialCursor);
  });
});
