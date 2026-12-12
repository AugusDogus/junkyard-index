import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  handoffKey,
  parseHandoffPath,
  readHandoffSnapshot,
  storeHandoffSnapshot,
  type HandoffBucket,
  type HandoffSnapshot,
} from "./handoff-store.ts";

function fakeBucket(): HandoffBucket {
  const objects = new Map<string, string>();

  return {
    put: (key, value) => {
      objects.set(key, value);

      return Effect.succeed(null);
    },
    get: (key) => {
      const value = objects.get(key);

      if (value === undefined) return Effect.succeed(null);

      return Effect.succeed({ text: () => Effect.succeed(value) });
    },
  };
}

describe("handoff-store", () => {
  it("parses valid /handoff/:day/:source paths and rejects malformed ones", () => {
    expect(parseHandoffPath("/handoff/2026-12-13/wrenchapart")).toEqual({
      day: "2026-12-13",
      source: "wrenchapart",
    });
    expect(parseHandoffPath("/handoff/2026-12-13/unknownsource")).toBeNull();
    expect(parseHandoffPath("/handoff/not-a-day/wrenchapart")).toBeNull();
    expect(parseHandoffPath("/status")).toBeNull();
  });

  it("stores and reads back a normalized handoff snapshot by day and source", async () => {
    const client = fakeBucket();

    const snapshot: HandoffSnapshot = {
      version: 1,
      source: "wrenchapart",
      day: "2026-12-13",
      runId: "cf-wrenchapart-2026-12-13-1",
      publishedAt: 1797138000000,
      terminalCursor: { source: "wrenchapart", done: true },
      pagesProcessed: 1,
      vehiclesProcessed: 1,
      uniqueVehicles: 1,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
      observedVins: ["1HGCM82633A004352"],
    };

    const digest = await Effect.runPromise(storeHandoffSnapshot(client, snapshot));
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(handoffKey("2026-12-13", "wrenchapart")).toBe("v1/2026-12-13/wrenchapart.json");

    const raw = await Effect.runPromise(readHandoffSnapshot(client, "2026-12-13", "wrenchapart"));

    if (raw === null) throw new Error("Expected stored handoff snapshot");

    expect(JSON.parse(raw)).toEqual(snapshot);

    const missing = await Effect.runPromise(readHandoffSnapshot(client, "2026-12-13", "row52"));
    expect(missing).toBeNull();
  });
});
