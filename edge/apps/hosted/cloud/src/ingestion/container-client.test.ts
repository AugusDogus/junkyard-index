import { describe, expect, it } from "bun:test";
import { Cause, Effect, Exit } from "effect";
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

  it("labels HTTP worker non-2xx errors with cf-placement and upstream cf-ray instead of Container", async () => {
    const runner = containerChunkRunner(() =>
      Effect.succeed({
        status: 500,
        text: JSON.stringify({
          error:
            "Harry's request/body https://wegotused.com/contact/: received HTTP403 (server=cloudflare, x-sucuri-id=15002, x-sucuri-block=GEO02).",
        }),
        runnerLabel: "HTTP worker",
        placement: "remote-IAD",
        upstreamCfRay: "a6f705ef2ca1a6be-IAD",
      }),
    );

    const exit = await Effect.runPromiseExit(
      runner.runChunk({
        source: "harrys",
        day: "2026-12-25",
        runId: "cf-harrys-2026-12-25-1",
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);

    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      const message = error instanceof Error ? error.message : String(error);

      expect(message).toContain(
        "HTTP worker (cf-placement=remote-IAD, upstream-cf-ray=a6f705ef2ca1a6be-IAD) returned HTTP 500:",
      );
      expect(message).not.toContain("Container returned HTTP");
    }
  });

  it("annotates deferred HTTP worker blocked-response errors with cf-placement without duplicating an existing cf-ray", async () => {
    const runner = containerChunkRunner(() =>
      Effect.succeed({
        status: 200,
        text: JSON.stringify({
          source: "ewepullet",
          status: "paused",
          terminal: false,
          cursor: null,
          pagesProcessed: 0,
          raw: 0,
          processed: 0,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: [],
          yards: [],
          observedVins: [],
          errors: [
            "Nordstrom's Ewe Pullet is not ready to be read: inventory page 1 returned HTTP 403 (server=cloudflare, cf-ray=a6f6c5cfd8ce8e9a-FRA).",
          ],
          retryAfterMs: 300_000,
        }),
        runnerLabel: "HTTP worker",
        placement: "remote-IAD",
        upstreamCfRay: "a6f6c5cfd8ce8e9a-FRA",
      }),
    );

    const response = await Effect.runPromise(
      runner.runChunk({
        source: "ewepullet",
        day: "2026-12-25",
        runId: "cf-ewepullet-2026-12-25-1",
      }),
    );

    expect(response.errors).toEqual([
      "Nordstrom's Ewe Pullet is not ready to be read: inventory page 1 returned HTTP 403 (server=cloudflare, cf-ray=a6f6c5cfd8ce8e9a-FRA). [HTTP worker: cf-placement=remote-IAD]",
    ]);
  });

  it("preserves Container error prefix for IngestionContainer failures", async () => {
    const runner = containerChunkRunner(() =>
      Effect.succeed({
        status: 503,
        text: "NoContainerInstanceError",
      }),
    );

    const exit = await Effect.runPromiseExit(
      runner.runChunk({
        source: "row52",
        day: "2026-12-25",
        runId: "cf-row52-2026-12-25-1",
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);

    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      const message = error instanceof Error ? error.message : String(error);

      expect(message).toBe("Container returned HTTP 503: NoContainerInstanceError");
    }
  });
});
