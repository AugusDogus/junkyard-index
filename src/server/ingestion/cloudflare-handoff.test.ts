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

    expect(seenUrl).toBe("https://handoff.example.com/handoff/2026-12-13/wrenchapart");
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
});
