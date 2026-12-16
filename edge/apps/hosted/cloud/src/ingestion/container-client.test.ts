import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { containerChunkRunner } from "./container-client.ts";

describe("container-client", () => {
  it("strips excess yard metadata properties before handing chunks to strict staging", async () => {
    const runner = containerChunkRunner(() =>
      Effect.succeed({
        status: 200,
        text: JSON.stringify({
          source: "pullsavewa",
          status: "complete",
          terminal: true,
          cursor: null,
          pagesProcessed: 1,
          raw: 0,
          processed: 0,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: [],
          yards: [
            {
              source: "pullsavewa",
              code: "mead",
              name: "Pull & Save - Mead",
              operator: null,
              address: "123 N Main St",
              city: "Mead",
              state: "WA",
              postalCode: "99021",
              lat: 47.76,
              lng: -117.35,
              websiteUrl: "https://pullandsave.com",
              phone: "509-555-0100",
              email: null,
              inventoryUrl: "https://pullandsave.com/mead-inventory/",
            },
          ],
          observedVins: [],
          errors: [],
        }),
      }),
    );

    const response = await Effect.runPromise(
      runner.runChunk({
        source: "pullsavewa",
        day: "2026-12-16",
        runId: "cf-pullsavewa-2026-12-16-1",
      }),
    );

    const [yard] = response.yards;

    if (!yard) throw new Error("Expected decoded yard");

    expect(Object.hasOwn(yard, "inventoryUrl")).toBe(false);
  });
});
